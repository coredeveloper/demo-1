/*
 * Checks the joined web chat: the real route /api/agent with the real agent,
 * daily limit and chat memory. Only the network and the sign-in are replaced:
 * a local server answers like Blob Storage, and a fake fetch like the model.
 * Run with:
 *   pnpm exec tsx scripts/checks/joined.check.ts
 * Exits 1 when a check fails.
 */
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import http from "node:http";
import https from "node:https";
import type { AddressInfo } from "node:net";
import { text } from "node:stream/consumers";
import { ManagedIdentityCredential } from "@azure/identity";
import { POST } from "../../src/app/api/agent/route";
import { DailyLimitError } from "../../src/lib/agent/budget";
import { userMessageFor } from "../../src/lib/agent/errors";

const report = console.log.bind(console);
console.log = console.error = () => {}; // the log lines of the app

setTimeout(() => {
  report("\nThe checks did not finish in 60 seconds.");
  process.exit(1);
}, 60_000);

let failures = 0;
async function check(name: string, run: () => Promise<void>) {
  try {
    await run();
    report(`  ✓ ${name}`);
  } catch (e) {
    failures++;
    report(`  ✗ ${name}\n${e instanceof Error ? e.message : e}`);
  }
}

Object.assign(process.env, {
  NODE_ENV: "production",
  AI_BASE_URL: "https://gateway.example/default/models/openai/v1",
  AI_TOKEN_SCOPE: "https://gateway.example/.default",
  AZURE_CLIENT_ID: "check-client",
  AZURE_STORAGE_ACCOUNT_URL: "https://check.blob.example/",
  AZURE_STORAGE_CONTAINER: "agent-memory",
  MEMORY_PATH_SALT: "check-salt",
});
const signIn = async () => ({ token: "check-token", expiresOnTimestamp: Date.now() + 3_600_000 });
ManagedIdentityCredential.prototype.getToken = signIn;

/* ── storage ───────────────────────────────────────────────────────── */

const files = new Map<string, { body: string; etag: string }>();
let versions = 0;

const storage = http.createServer(async (req, res) => {
  const body = await text(req);
  const path = new URL(req.url ?? "/", "http://local").pathname;
  const file = files.get(path);
  const send = (status: number, headers: http.OutgoingHttpHeaders, content = "") => {
    res.writeHead(status, { "content-length": Buffer.byteLength(content), ...headers });
    res.end(content);
  };
  const refuse = (status: number, code: string) =>
    send(
      status,
      { "content-type": "application/xml", "x-ms-error-code": code },
      `<?xml version="1.0" encoding="utf-8"?><Error><Code>${code}</Code><Message>refused</Message></Error>`,
    );

  if (req.method === "GET") {
    if (!file) return refuse(404, "BlobNotFound");
    return send(200, { "content-type": "application/json", etag: file.etag }, file.body);
  }
  if (req.headers["if-match"] !== file?.etag) return refuse(412, "ConditionNotMet");
  const etag = `"0x${++versions}"`;
  files.set(path, { body, etag });
  send(201, { etag });
});

/** Sends every https request of this process to the local server. The model uses fetch and not https. */
function redirectHttps() {
  const { port } = storage.address() as AddressInfo;
  const request = (options: https.RequestOptions, done: (res: http.IncomingMessage) => void) =>
    http.request({ ...options, agent: false, protocol: "http:", hostname: "127.0.0.1", port }, done);
  Object.assign(https, { request });
}

type Message = [role: string, text: string];

const storedChats = (): Message[][] =>
  [...files]
    .filter(([path]) => path.startsWith("/agent-memory/chat/"))
    .map(([, { body }]) => {
      const { messages } = JSON.parse(body) as { messages: { role: string; text: string }[] };
      return messages.map((m): Message => [m.role, m.text]);
    });

/* ── model ─────────────────────────────────────────────────────────── */

type ModelRequest = { input: { role?: string; content: string | { text: string }[] }[] };
const modelRequests: ModelRequest[] = [];

/** The events of the OpenAI Responses API for one short answer. */
function modelAnswer(answer: string): Response {
  const response = { id: "resp_1", object: "response", created_at: 1_766_620_800, model: "gpt-5.4", status: "in_progress" };
  const item = { type: "message", id: "msg_1", role: "assistant" };
  const usage = {
    input_tokens: 10,
    input_tokens_details: { cached_tokens: 0 },
    output_tokens: 5,
    output_tokens_details: { reasoning_tokens: 0 },
    total_tokens: 15,
  };
  const events = [
    { type: "response.created", response },
    { type: "response.output_item.added", output_index: 0, item: { ...item, status: "in_progress", content: [] } },
    { type: "response.output_text.delta", item_id: item.id, output_index: 0, content_index: 0, delta: answer },
    { type: "response.output_text.done", item_id: item.id, output_index: 0, content_index: 0, text: answer },
    { type: "response.output_item.done", output_index: 0, item: { ...item, status: "completed", content: [] } },
    { type: "response.completed", response: { incomplete_details: null, usage } },
  ];
  return new Response(
    events.map((e, i) => `event: ${e.type}\ndata: ${JSON.stringify({ ...e, sequence_number: i })}\n\n`).join(""),
    { headers: { "content-type": "text/event-stream" } },
  );
}

globalThis.fetch = (async (_url: unknown, init?: RequestInit) => {
  modelRequests.push(JSON.parse(String(init?.body)));
  return modelAnswer(`Answer number ${modelRequests.length}.`);
}) as typeof fetch;

/** What the model got, without the system prompt. */
const conversation = ({ input }: ModelRequest): Message[] =>
  input
    .filter((item) => item.role === "user" || item.role === "assistant")
    .map(({ role = "", content }): Message => [
      role,
      typeof content === "string" ? content : content.map((part) => part.text).join(""),
    ]);

/* ── one question ──────────────────────────────────────────────────── */

const uiMessage = ([role, content]: Message, i: number) => ({
  id: String(i),
  role,
  parts: [{ type: "text", text: content }],
});

async function ask(threadKey: string, messages: Message[]) {
  const res = await POST(
    new Request("https://demo.example/api/agent", {
      method: "POST",
      headers: { "content-type": "application/json", "x-forwarded-for": "192.0.2.1" },
      body: JSON.stringify({ threadKey, messages: messages.map(uiMessage) }),
    }),
  );
  assert.equal(res.status, 200);
  const parts = (await res.text())
    .split("\n")
    .filter((line) => line.startsWith("data: {"))
    .map((line) => JSON.parse(line.slice(6)) as { type: string; delta?: string; errorText?: string });
  return {
    text: parts.map((part) => (part.type === "text-delta" ? part.delta : "")).join(""),
    errors: parts.flatMap((part) => (part.type === "error" ? [part.errorText] : [])),
  };
}

const QUESTION: Message = ["user", "What is the first question?"];
const FOLLOW_UP: Message = ["user", "And what is the second one?"];

async function main() {
  await new Promise<void>((resolve) => storage.listen(0, "127.0.0.1", resolve));
  redirectHttps();

  await check("one request a day: the second question gets the daily limit sentence and sends nothing", async () => {
    process.env.MODEL_CALLS_PER_DAY = "1";
    const thread = `web-${randomUUID()}`;
    const answer: Message = ["assistant", "Answer number 1."];
    assert.deepEqual(await ask(thread, [QUESTION]), { text: answer[1], errors: [] });
    assert.deepEqual(storedChats(), [[QUESTION, answer]], "stored after the first answer");

    const second = await ask(thread, [FOLLOW_UP]);
    assert.equal(modelRequests.length, 1, "model requests that left the app");
    assert.deepEqual(second, { text: "", errors: [userMessageFor(new DailyLimitError("used up"))] });
    assert.deepEqual(storedChats(), [[QUESTION, answer]], "stored after the refused question");
  });

  for (const sends of ["only the new message", "the whole chat"]) {
    await check(`when the browser sends ${sends}, the model gets the first question and answer once`, async () => {
      process.env.MODEL_CALLS_PER_DAY = "100";
      const thread = `web-${randomUUID()}`;
      const first = await ask(thread, [QUESTION]);
      assert.deepEqual(first.errors, []);
      const answer: Message = ["assistant", first.text];
      const messages = sends === "the whole chat" ? [QUESTION, answer, FOLLOW_UP] : [FOLLOW_UP];
      assert.deepEqual((await ask(thread, messages)).errors, []);
      assert.deepEqual(conversation(modelRequests.at(-1)!), [QUESTION, answer, FOLLOW_UP]);
    });
  }

  report(failures === 0 ? "\nAll checks passed." : `\n${failures} check(s) failed.`);
}

main().then(
  () => process.exit(failures === 0 ? 0 : 1),
  (e) => {
    report("The check script stopped early:", e);
    process.exit(1);
  },
);
