/*
 * POST /api/messages — the Microsoft Teams bridge.
 *
 * Registered as the bot's messaging endpoint. Teams delivers activities here;
 * we validate the Bot Framework JWT, ack with 200 immediately (Teams times out
 * at ~10–15 s), and run the agent in after(), replying through the Bot
 * Connector REST API — streamed in 1:1 chats.
 *
 * Config: BOT_CLIENT_ID and BOT_TENANT_ID, and AZURE_CLIENT_ID for the bot's
 * own sign-in (see src/lib/teams/token.ts). Until they're set, POST answers 503.
 */
import { after, NextResponse } from "next/server";
import { buildAgent } from "@/lib/agent/agent";
import {
  appendThread,
  loadThread,
  resolvePairCode,
  resolveTeamsThreadKey,
  savePairing,
  toModelMessages,
} from "@/lib/agent/memory";
import { userTag } from "@/lib/client-ip";
import { rateLimited } from "@/lib/rate-limit";
import { readBody } from "@/lib/read-body";
import { sendActivity, TeamsStreamer } from "@/lib/teams/connector";
import { describeError, runAnswer } from "@/lib/teams/run";
import { botConfigured, botSignsIn } from "@/lib/teams/token";
import { validateTeamsRequest } from "@/lib/teams/validate";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

// On a restart the server waits for after(), but App Service stops it after
// 120 seconds. The rest is for the final message.
const RUN_LIMIT_MS = 110_000;

const MAX_BODY_BYTES = 256 * 1024;

// Long enough for both events of one "Add", short enough for a real second "Add".
const WELCOME_PAUSE_MS = 10_000;

type TeamsActivity = {
  type?: string;
  text?: string;
  serviceUrl?: string;
  channelId?: string;
  channelData?: { tenant?: { id?: string } };
  conversation?: { id?: string; conversationType?: string; tenantId?: string };
  from?: { id?: string; name?: string; aadObjectId?: string };
  recipient?: { id?: string; name?: string };
  action?: string;
  membersAdded?: { id?: string }[];
  membersRemoved?: { id?: string }[];
  entities?: { type?: string; text?: string; mentioned?: { id?: string } }[];
  attachments?: unknown[];
  value?: unknown;
};

const WELCOME = [
  "**PruittHealth AI Insight Assistant** — grounded answers over the demo's survey and financial datasets (illustrative data). Try:",
  "- _What open surveys does Fleming Island have?_",
  "- _What grade is the infection-control citation?_",
  "- _Draft a POC for F0880_",
  "- _Which states have the highest survey citation risk?_",
  "- _Break down operating margin by service line_",
  "",
  "_Tip: in the dashboard's assistant, choose **Pair with Teams** and send me the code — your web and Teams chats become one conversation._",
].join("\n");

/**
 * Remove only the BOT's own @mention (matched via mention entities against
 * recipient.id) and unwrap any remaining <at> tags so user mentions keep
 * their names instead of being deleted.
 */
function cleanText(activity: TeamsActivity): string {
  let text = activity.text ?? "";
  for (const e of activity.entities ?? []) {
    if (e.type === "mention" && e.text && e.mentioned?.id === activity.recipient?.id) {
      text = text.replace(e.text, "");
    }
  }
  return text
    .replace(/<\/?at>/g, "")
    .replace(/\s+/g, " ")
    .trim();
}

/** One line without text, names or IDs. */
function log(event: "activity" | "welcome", details?: { type?: string; action?: string }) {
  console.log(JSON.stringify({ event, surface: "teams", ...details }));
}

const botAdded = ({ membersAdded, recipient }: TeamsActivity) =>
  Boolean(membersAdded?.some((m) => m.id && m.id === recipient?.id));

/**
 * Teams reports "Add" with both events. After an earlier removal it can be the
 * installationUpdate alone, so each of them can bring the welcome text.
 */
const reportsAdd = (activity: TeamsActivity) =>
  activity.type === "installationUpdate"
    ? activity.action === "add"
    : activity.type === "conversationUpdate" && botAdded(activity);

/** For the log: what an installationUpdate or a conversationUpdate reports. */
function whatHappened(activity: TeamsActivity): string | undefined {
  if (activity.type === "installationUpdate") return activity.action;
  if (activity.type !== "conversationUpdate") return undefined;
  if (botAdded(activity)) return "bot-added";
  if (activity.membersAdded?.length) return "member-added";
  return activity.membersRemoved?.length ? "member-removed" : "other";
}

/** Starts after the response. Must be called while the request is handled. */
function runInBackground(work: () => Promise<unknown>) {
  after(() => work().catch((e) => console.error("teams background task failed:", describeError(e))));
}

/** For each chat, when its last welcome text arrived. Rejected if it did not arrive. */
const welcomes = new Map<string, Promise<number>>();

/**
 * Sends one welcome text for both events of one "Add". The second event waits for
 * the text of the first one and sends its own only if that did not arrive.
 */
function welcome(serviceUrl: string, conversationId: string): Promise<number> {
  const receivedAt = Date.now();
  const earlier = welcomes.get(conversationId);
  const send = async () => {
    const arrivedAt = (await earlier?.catch(() => 0)) ?? 0;
    if (receivedAt < arrivedAt + WELCOME_PAUSE_MS) return arrivedAt;
    await sendActivity(serviceUrl, conversationId, { type: "message", text: WELCOME });
    log("welcome");
    return Date.now();
  };
  const arrival = send();
  welcomes.set(conversationId, arrival);
  return arrival;
}

/** Links this Teams user to the browser that shows the code. Returns the reply. */
async function pair(code: string, userId: string, name?: string): Promise<string> {
  try {
    const webId = await resolvePairCode(code);
    if (!webId) {
      return "That pairing code isn't valid anymore — codes are single-use and expire after 10 minutes. Generate a fresh one from the dashboard's assistant and try again.";
    }
    await savePairing(userId, webId, name);
    // Somebody else could have sent this code to the user.
    return "✅ **Linked.** Whoever uses the browser with this code can now see this chat, and you can continue it there. Not your own browser? Then choose **Pair with Teams** in your own browser and send me that code. After that, the other browser gets nothing new.";
  } catch (e) {
    console.error("teams pairing failed:", describeError(e));
    return "The new link could not be saved. Generate a fresh code from the dashboard's assistant and try again.";
  }
}

async function handleMessage(activity: TeamsActivity) {
  const receivedAt = Date.now();
  const serviceUrl = activity.serviceUrl;
  const conversationId = activity.conversation?.id;
  if (!serviceUrl || !conversationId) return;

  const personal = activity.conversation?.conversationType === "personal";
  const streamer = new TeamsStreamer(serviceUrl, conversationId, personal);
  const userId = activity.from?.aadObjectId ?? activity.from?.id ?? "anonymous";
  if (rateLimited("teams", userId, 20, 10 * 60_000)) {
    await streamer.finish(
      "You have sent many messages in a short time, so please try again in about ten minutes.",
    );
    return;
  }

  const text = cleanText(activity);
  if (!text) {
    // Card submits and attachment-only posts arrive with empty text — don't
    // greet them with the welcome blurb.
    if (activity.value != null || (activity.attachments?.length ?? 0) > 0) {
      await streamer.finish(
        "I work with text questions in this demo — try asking about a survey, an F-tag, or a financial metric.",
      );
      return;
    }
    await streamer.finish(WELCOME);
    log("welcome");
    return;
  }

  // `pair <code>` — deterministic command, no LLM: links this Teams user to a
  // web-dock browser so both surfaces share one conversation thread.
  const pairMatch = text.match(/^pair\s+([a-zA-Z0-9]{6})$/i);
  if (pairMatch) {
    await streamer.finish(await pair(pairMatch[1], userId, activity.from?.name));
    return;
  }

  // Nobody waits for the typing sign, so it cannot delay or stop the answer.
  sendActivity(serviceUrl, conversationId, { type: "typing" }).catch((e) =>
    console.error("teams typing sign failed:", describeError(e)),
  );

  // A generator, so that a failure before the stream starts gets the same reply.
  let threadKey = "";
  async function* answerParts() {
    const abortSignal = AbortSignal.timeout(RUN_LIMIT_MS);
    const agent = buildAgent("teams", userTag(userId));

    // Cross-surface memory: the paired web thread when one exists, else this
    // Teams user's own thread — context is split per user.
    threadKey = await resolveTeamsThreadKey(activity.from?.aadObjectId, activity.from?.id);
    const history = await loadThread(threadKey);
    const result = await agent.stream({
      messages: [...toModelMessages(history), { role: "user", content: text }],
      abortSignal,
    });
    yield* result.fullStream;
  }
  await runAnswer(answerParts(), streamer, (answer) =>
    appendThread(threadKey, [
      { role: "user", text, surface: "teams", at: receivedAt },
      { role: "assistant", text: answer, surface: "teams", at: receivedAt },
    ]),
  );
}

export async function POST(req: Request) {
  const { json, tooLarge } = await readBody(req, MAX_BODY_BYTES);
  if (tooLarge) return tooLarge;
  const activity = json as TeamsActivity | null | undefined;
  if (typeof activity !== "object" || activity === null) {
    return new Response("invalid activity payload", { status: 400 });
  }

  if (!botConfigured()) return new Response("bot not configured", { status: 503 });
  const verdict = await validateTeamsRequest(req.headers.get("authorization"), activity);
  if (!verdict.ok) {
    console.warn("teams request refused:", verdict.reason);
    return new Response("unauthorized", { status: 401 });
  }
  log("activity", { type: activity.type, action: whatHappened(activity) });

  if (activity.type === "message") {
    runInBackground(() => handleMessage(activity));
    return new Response(null, { status: 200 });
  }

  if (reportsAdd(activity) && activity.serviceUrl && activity.conversation?.id) {
    const { serviceUrl } = activity;
    const conversationId = activity.conversation.id;
    runInBackground(() => welcome(serviceUrl, conversationId));
    return new Response(null, { status: 200 });
  }

  // Other activity types (typing, reactions…) — ack only.
  return new Response(null, { status: 200 });
}

export async function GET() {
  const configured = botConfigured();
  const outboundAuth = !configured ? "not-configured" : (await botSignsIn()) ? "ok" : "failed";
  return NextResponse.json({
    endpoint: "Microsoft Teams bot messaging endpoint",
    configured,
    outboundAuth,
  });
}
