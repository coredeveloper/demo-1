/*
 * POST /api/agent — the web surface of the agentic layer.
 *
 * Speaks the AI SDK UI message stream protocol (consumed by useChat), but also
 * accepts plain { role, content } messages so it stays curl-testable. The same
 * agent serves Microsoft Teams via /api/messages — and with a threadKey the
 * two surfaces share one conversation (see src/lib/agent/memory.ts).
 *
 * Abuse guards (this is a public endpoint driving a paid model):
 * - only role and text of the client's messages are used, never its system
 *   messages, tool results or provider data;
 * - only `web-<uuid>` is a thread key, so no Teams conversation can be opened;
 * - a request limit per address, checked before the body is read;
 * - a size limit for the body;
 * - if AGENT_API_KEY is set, a matching bearer token is required (off by
 *   default so the open demo keeps working). The daily limit for model requests
 *   and the cost limit of the gateway are the backstop for everything else.
 */
import { createAgentUIStream, createUIMessageStreamResponse, type UIMessageChunk } from "ai";
import { NextResponse } from "next/server";
import { buildAgent } from "@/lib/agent/agent";
import { userMessageFor } from "@/lib/agent/errors";
import { appendThread, loadThread } from "@/lib/agent/memory";
import {
  cleanMessages,
  cutText,
  isWebThreadKey,
  textMessage,
  textOf,
  withClearErrors,
} from "@/lib/agent/web-input";
import { clientIp, userTag } from "@/lib/client-ip";
import { rateLimited } from "@/lib/rate-limit";
import { readBody } from "@/lib/read-body";

export const runtime = "nodejs";

const RATE_LIMIT = { windowMs: 10 * 60_000, max: 30 };
const MAX_BODY_BYTES = 1024 * 1024;
const RUN_LIMIT_MS = 120_000;

export async function POST(req: Request) {
  if (process.env.AGENT_API_KEY) {
    if (req.headers.get("authorization") !== `Bearer ${process.env.AGENT_API_KEY}`) {
      return NextResponse.json({ error: "unauthorized" }, { status: 401 });
    }
  }

  const ip = clientIp(req);
  if (rateLimited("agent", ip, RATE_LIMIT.max, RATE_LIMIT.windowMs)) {
    return NextResponse.json(
      { error: "Rate limit exceeded — try again in a few minutes." },
      { status: 429 },
    );
  }

  const { json, tooLarge } = await readBody(req, MAX_BODY_BYTES);
  if (tooLarge) return tooLarge;
  const body = json as { messages?: unknown; threadKey?: unknown } | null | undefined;
  const clientMessages = cleanMessages(body?.messages);
  const question = clientMessages.at(-1);
  // After an assistant message the SDK would continue, and we would store, a text of the client.
  if (question?.role !== "user") {
    return NextResponse.json(
      { error: 'POST { messages: [{ role: "user", content: "..." }], threadKey? }' },
      { status: 400 },
    );
  }
  const threadKey = body?.threadKey;
  if (threadKey !== undefined && !isWebThreadKey(threadKey)) {
    return NextResponse.json({ error: "threadKey must be web-<uuid>" }, { status: 400 });
  }

  // Cross-surface memory: prepend the stored thread (minus turns the client
  // already carries) so a conversation started in Teams continues here.
  const stored = threadKey ? await loadThread(threadKey) : [];
  const clientTexts = new Set(clientMessages.map(textOf));
  const history = stored
    .filter((m) => !clientTexts.has(cutText(m.text)))
    .map((m, i) => textMessage(`h-${i}`, m.role, m.text));

  let failed = false;
  const run = async (): Promise<ReadableStream<UIMessageChunk>> =>
    createAgentUIStream({
      agent: buildAgent("web", userTag(ip)),
      uiMessages: [...history, ...clientMessages],
      abortSignal: req.signal,
      timeout: RUN_LIMIT_MS,
      sendReasoning: false,
      onError: userMessageFor,
      // Sees every part. onEnd does not tell that there was an error, and one
      // bad piece in the middle can still be followed by a normal finish.
      messageMetadata: ({ part }) => {
        if (part.type === "error") failed = true;
        return undefined;
      },
      onEnd: async ({ isAborted, finishReason, responseMessage }) => {
        const answer = textOf(responseMessage);
        if (!threadKey || failed || isAborted || finishReason !== "stop" || !answer) return;
        const now = Date.now();
        await appendThread(threadKey, [
          { role: "user", text: textOf(question), surface: "web", at: now },
          { role: "assistant", text: answer, surface: "web", at: now },
        ]);
      },
    });

  const answer = await run().catch((error) => {
    console.error("web answer could not start:", error instanceof Error ? error.message : typeof error);
    return new ReadableStream<UIMessageChunk>({ start: (controller) => controller.error(error) });
  });
  return createUIMessageStreamResponse({
    stream: withClearErrors(answer),
    // no-transform keeps proxies and the compression of Next.js from holding pieces back.
    headers: { "cache-control": "no-cache, no-transform" },
  });
}

export function GET() {
  return NextResponse.json({
    usage:
      'POST { messages: [{ role: "user", content: "..." }], threadKey? } → AI SDK UI message stream',
    surfaces: { web: "/api/agent", teams: "/api/messages" },
    memory: "threadKey joins the conversation across web and Teams (see src/lib/agent/memory.ts)",
    tools: [
      "list_surveys", "search_surveys", "get_survey", "get_facility", "survey_stats", "draft_poc",
      "get_portfolio_summary", "get_state_summary", "get_service_line_benchmarks",
      "get_citation_taxonomy", "get_location", "search_locations",
    ],
  });
}
