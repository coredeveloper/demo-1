/*
 * Checks the joined web chat: the real route /api/agent with the real agent,
 * daily limit, chat memory and browser client. Only the network and the sign-in
 * are replaced: a local server answers like Blob Storage, and a fake fetch like
 * the model.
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
import { mock } from "node:test";
import { setImmediate as nextTurn } from "node:timers/promises";
import { Chat } from "@ai-sdk/react";
import { ManagedIdentityCredential } from "@azure/identity";
import { DefaultChatTransport, type UIMessage } from "ai";
import { POST } from "../../src/app/api/agent/route";
import { DailyLimitError } from "../../src/lib/agent/budget";
import { userMessageFor } from "../../src/lib/agent/errors";
import { appendThread, type StoredMsg } from "../../src/lib/agent/memory";
import { chatRequest, cleanMessages, joinChats, newQuestion, textOf } from "../../src/lib/agent/web-input";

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

/** The clock of the server only moves when a check moves it, so the order of all times is known. */
let now = Date.UTC(2030, 0, 15, 12);
mock.timers.enable({ apis: ["Date"], now });
const later = (seconds: number) => mock.timers.setTime((now += seconds * 1_000));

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

/** The events of the OpenAI Responses API for one short answer. `isCut`: it reached the maximum length. */
function modelAnswer(answer: string, isCut: boolean): Response {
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
    isCut
      ? { type: "response.incomplete", response: { incomplete_details: { reason: "max_output_tokens" }, usage } }
      : { type: "response.completed", response: { incomplete_details: null, usage } },
  ];
  return new Response(
    events.map((e, i) => `event: ${e.type}\ndata: ${JSON.stringify({ ...e, sequence_number: i })}\n\n`).join(""),
    { headers: { "content-type": "text/event-stream" } },
  );
}

/** What Azure sends when it refuses a request, for example with the code of the content filter. */
const refusal = (code: string) =>
  Response.json(
    { error: { message: "The request was refused.", type: null, param: "prompt", code, status: 400 } },
    { status: 400 },
  );

type Ending = "complete" | "late" | "cut" | "failed" | "filtered";
/** For the next model request only. */
let ending: Ending = "complete";
/** Exists while a late answer waits for it. */
let finishLate: (() => void) | undefined;

const newestAnswer = () => `Answer number ${modelRequests.length}.`;

globalThis.fetch = (async (_url: unknown, init?: RequestInit) => {
  modelRequests.push(JSON.parse(String(init?.body)));
  const current = ending;
  const answer = newestAnswer();
  ending = "complete";
  if (current === "filtered") return refusal("content_filter");
  if (current === "failed") return refusal("invalid_prompt");
  if (current === "late") await new Promise<void>((resolve) => (finishLate = resolve));
  return modelAnswer(answer, current === "cut");
}) as typeof fetch;

/** What the model got, without the system prompt. */
const conversation = ({ input }: ModelRequest): Message[] =>
  input
    .filter((item) => item.role === "user" || item.role === "assistant")
    .map(({ role = "", content }): Message => [
      role,
      typeof content === "string" ? content : content.map((part) => part.text).join(""),
    ]);

/* ── one question without the browser client, so without a time ────── */

let addresses = 0;
const freshAddress = () => `192.0.2.${++addresses}`;

const withId = ([role, content]: Message, i: number) => ({
  id: String(i),
  role,
  parts: [{ type: "text", text: content }],
});
const withoutId = ([role, content]: Message) => ({ role, content });

async function ask(
  threadKey: string,
  messages: Message[],
  format: (message: Message, i: number) => object = withId,
) {
  const res = await POST(
    new Request("https://demo.example/api/agent", {
      method: "POST",
      headers: { "content-type": "application/json", "x-forwarded-for": freshAddress() },
      body: JSON.stringify({ threadKey, messages: messages.map(format) }),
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
const FAILED: Message = ["user", "Did this question fail?"];

const storeFromTeams = (thread: string, messages: Message[]) =>
  appendThread(
    thread,
    messages.map(([role, content]) => ({
      role: role as StoredMsg["role"],
      text: content,
      surface: "teams",
      at: Date.now(),
    })),
  );
const inTeams = (question: string): Message[] => [["user", question], ["assistant", `Teams: ${question}`]];

/* ── a chat with the real browser client, shared with Teams ────────── */

/** How long a request from the window is on its way. */
let requestSeconds = 0;

const openWindow = (threadKey: string) =>
  new Chat<UIMessage>({
    transport: new DefaultChatTransport({
      api: "https://demo.example/api/agent",
      body: { threadKey },
      prepareSendMessagesRequest: chatRequest,
      fetch: (url, init) => {
        later(requestSeconds);
        const headers = new Headers(init?.headers);
        headers.set("x-forwarded-for", freshAddress());
        return POST(new Request(url, { ...init, headers }));
      },
    }),
  });

type Step = { on: "web" | "Teams"; question: string; ends: Ending } | "reload";
const web = (question: string, ends: Ending = "complete"): Step => ({ on: "web", question, ends });
const teams = (question: string): Step => ({ on: "Teams", question, ends: "complete" });

/**
 * After these steps, the next model request must have every question in the order
 * in which it was asked, with its answer behind it. A late answer ends after all steps.
 * `pause` is the time before each step, `lastRequest` how long the next request
 * is on its way, both in seconds.
 */
async function play(steps: Step[], { pause = 10, lastRequest = 0 } = {}) {
  const thread = `web-${randomUUID()}`;
  let chat = openWindow(thread);
  const send = (text: string) => {
    mock.timers.setTime(now - 45 * 60_000); // the clock of this browser is slow
    const question = newQuestion(text);
    mock.timers.setTime(now);
    return chat.sendMessage(question);
  };

  const happened: Message[] = [];
  let late: Promise<void> | undefined;
  for (const step of steps) {
    later(pause);
    if (step === "reload") {
      chat = openWindow(thread);
    } else if (step.on === "Teams") {
      await storeFromTeams(thread, inTeams(step.question));
      happened.push(...inTeams(step.question));
    } else if (step.ends === "late") {
      ending = step.ends;
      late = send(step.question);
      while (!finishLate) await nextTurn();
      happened.push(["user", step.question], ["assistant", newestAnswer()]);
    } else {
      ending = step.ends;
      await send(step.question);
      assert.equal(chat.status, step.ends === "complete" ? "ready" : "error", step.question);
      happened.push(["user", step.question]);
      if (step.ends !== "failed") happened.push(["assistant", newestAnswer()]);
    }
  }
  later(pause);
  finishLate?.();
  finishLate = undefined;
  await late;
  later(pause);
  requestSeconds = lastRequest;
  await send(FOLLOW_UP[1]);
  requestSeconds = 0;
  assert.equal(chat.status, "ready");
  assert.deepEqual(conversation(modelRequests.at(-1)!), [...happened, FOLLOW_UP]);
}

/* ── random chats, only joinChats ──────────────────────────────────── */

const CHATS = 3_000;
const QUICK_MS = 900;
let seed = 7;
const random = () => (seed = (seed * 48_271) % 2_147_483_647) / 2_147_483_647;

/** One question with its answer. All times are times of the server. */
type Exchange = Pick<StoredMsg, "surface"> & {
  id: string;
  question: string;
  answer: string;
  /** What the window has of the answer. */
  shown: string;
  sentAt: number;
  receivedAt: number;
  /** When the answer ended and was stored. Infinity: never. */
  storedAt: number;
};

/**
 * What joinChats makes of a random chat, and all that is stored or in the window,
 * in the order in which it was asked. Answers can overlap: Teams takes several
 * questions at the same time, and a window that is opened again does not wait for
 * the answer to an old question.
 */
function randomChat(): { got: string; want: string } {
  const [reloads, inTeamsToo, breaks] = [0.2 * random(), 0.7 * random(), 0.4 * random()];
  const clockError = (random() - 0.5) * 2 * 3_600_000;
  let time = 1_766_620_800_000;
  let freeAt = 0; // until then the window waits for an answer
  const happened: Exchange[] = [];
  let inWindow: Exchange[] = [];

  const ask = (surface: Exchange["surface"]): Exchange => {
    const n = happened.length;
    const isWhole = surface === "teams" || random() >= breaks;
    const sentAt = time;
    // The way to the server. Nothing else happens while a slow request is on it.
    const receivedAt = sentAt + (surface === "web" && random() < 0.2 ? 10_000 : QUICK_MS) * random();
    if (surface === "web") time = receivedAt;
    const endsAt = receivedAt + 1_000 + 60_000 * random();
    const answer = random() < 0.3 ? "The same answer." : `Answer ${n}.`;
    if (surface === "web") freeAt = isWhole ? endsAt : time + (endsAt - time) * random();
    const exchange = {
      surface,
      id: `question-${n}`,
      question: random() < 0.5 ? `Suggestion ${Math.floor(3 * random())}?` : `Question ${n}?`,
      answer,
      shown: isWhole ? answer : random() < 0.5 ? "Half an" : "",
      sentAt,
      receivedAt,
      storedAt: isWhole || random() < 0.5 ? endsAt : Infinity, // the server can finish what the window lost
    };
    happened.push(exchange);
    return exchange;
  };

  for (let steps = 1 + Math.floor(30 * random()); steps > 0; steps--) {
    time += 1_000 + 30_000 * random();
    const kind = random();
    if (kind < reloads) {
      inWindow = [];
      freeAt = 0;
    } else if (kind < reloads + inTeamsToo) {
      ask("teams");
    } else {
      time = Math.max(time, freeAt);
      inWindow.push(ask("web"));
    }
  }
  time = Math.max(time, freeAt) + 1_000;
  const stored = happened.filter(({ storedAt }) => storedAt <= time).slice(-10);
  const newest = Object.assign(ask("web"), { shown: "" });

  const messages = [...inWindow, newest].flatMap((exchange) => {
    const { id, question, shown, sentAt } = exchange;
    const part = (text: string) => ({ parts: [{ type: "text", text }] });
    return [
      { exchange, role: "user", id, metadata: { at: sentAt + clockError }, ...part(question) },
      ...(shown ? [{ exchange, role: "assistant", id: `answer-${id}`, ...part(shown) }] : []),
    ];
  });
  const sent = messages.slice(-20).flatMap(({ exchange, role }) => (role === "user" ? [exchange] : []));

  // The clock of the browser is only known when one of the requests was quick.
  const isQuick = (e: Exchange) => stored.includes(e) && e.receivedAt - e.sentAt < QUICK_MS;
  if (!sent.some(isQuick)) newest.receivedAt = newest.sentAt + QUICK_MS * random();

  const joined = joinChats(
    stored.flatMap(({ surface, id, question, answer, receivedAt: at }): StoredMsg[] => [
      { role: "user", text: question, surface, at, ...(surface === "web" && { id }) },
      { role: "assistant", text: answer, surface, at },
    ]),
    cleanMessages(messages),
    newest.receivedAt,
  );
  const textsOf = (exchange: Exchange) => {
    if (stored.includes(exchange)) return [exchange.question, exchange.answer];
    if (!sent.includes(exchange)) return [];
    return exchange.shown ? [exchange.question, exchange.shown] : [exchange.question];
  };
  return { got: joined.map(textOf).join(" | "), want: happened.flatMap(textsOf).join(" | ") };
}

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

  process.env.MODEL_CALLS_PER_DAY = "100";

  for (const sends of ["only the new message", "the whole chat", "the whole chat without IDs"]) {
    await check(`when a caller sends ${sends}, the model gets the first question and answer once`, async () => {
      const thread = `web-${randomUUID()}`;
      const format = sends.endsWith("without IDs") ? withoutId : withId;
      const first = await ask(thread, [QUESTION], format);
      assert.deepEqual(first.errors, []);
      const answer: Message = ["assistant", first.text];
      const messages = sends === "only the new message" ? [FOLLOW_UP] : [QUESTION, answer, FOLLOW_UP];
      assert.deepEqual((await ask(thread, messages, format)).errors, []);
      assert.deepEqual(conversation(modelRequests.at(-1)!), [QUESTION, answer, FOLLOW_UP]);
    });
  }

  const tenTimes = <T>(step: (n: number) => T) => Array.from({ length: 10 }, (_, i) => step(i));
  const chats: [name: string, steps: Step[]][] = [
    ["newer messages from Teams come behind the older ones of the open window", [web("Old?"), teams("New?")]],
    [
      "a failed question and a partial answer stay behind the window message before them",
      [web("Old?"), web("Failed?", "failed"), web("Cut?", "cut"), teams("New?")],
    ],
    [
      "a failed question stays before the window message behind it",
      [web("Failed?", "failed"), web("Old?"), teams("New?")],
    ],
    ["a failed question stays behind older messages from Teams", [web("Old?"), teams("New?"), web("Failed?", "failed")]],
    ["the same question in Teams keeps its own place", [web("Same?"), teams("Same?")]],
    [
      "a question that was asked four times keeps all its places",
      [web("Same?"), web("Same?", "failed"), teams("Same?"), web("Same?")],
    ],
    [
      "a question that dropped out of a full thread stays before the messages from Teams",
      [web("Old?"), ...tenTimes((n) => teams(`Teams ${n}?`))],
    ],
    [
      "in an empty window, a cut answer stays behind the full thread",
      [...tenTimes((n) => web(`Old ${n}?`)), "reload", web("Cut?", "cut")],
    ],
    [
      "an old answer that ends after a newer one stays before it",
      [web("Old?", "late"), "reload", web("New?")],
    ],
    ["an answer that ends after newer messages from Teams stays before them", [web("Old?", "late"), teams("New?")]],
  ];
  for (const [name, steps] of chats) await check(name, () => play(steps));

  await check("a failed question stays before the next one, also when the request after them needs 5 seconds", () =>
    play([web("Failed?", "failed"), web("Next?")], { pause: 2, lastRequest: 5 }),
  );

  await check(`${CHATS} random chats with slow requests and answers that overlap: every question is in the order in which it was asked`, async () => {
    const startedAt = performance.now();
    const wrong = Array.from({ length: CHATS }, randomChat).filter(({ got, want }) => got !== want);
    const seconds = (performance.now() - startedAt) / 1000;
    const [first] = wrong;
    assert.equal(wrong.length, 0, `${wrong.length} are wrong, for example\n  ${first?.got}\ninstead of\n  ${first?.want}`);
    assert.ok(seconds < 2, `took ${seconds} s`);
  });

  await check("a question without a time comes behind older messages from Teams", async () => {
    const thread = `web-${randomUUID()}`;
    await storeFromTeams(thread, inTeams("Old?"));
    assert.deepEqual((await ask(thread, [FAILED, FOLLOW_UP])).errors, []);
    assert.deepEqual(conversation(modelRequests.at(-1)!), [...inTeams("Old?"), FAILED, FOLLOW_UP]);
  });

  await check("the browser does not send a question again that the content filter refused", async () => {
    const chat = openWindow(`web-${randomUUID()}`);
    ending = "filtered";
    await chat.sendMessage({ text: QUESTION[1] });
    assert.equal(chat.error?.message, userMessageFor({ code: "content_filter" }));
    assert.deepEqual(conversation(modelRequests.at(-1)!), [QUESTION]);
    await chat.sendMessage({ text: FOLLOW_UP[1] });
    assert.equal(chat.error, undefined);
    assert.deepEqual(conversation(modelRequests.at(-1)!), [FOLLOW_UP]);
  });

  report(failures === 0 ? "\nAll checks passed." : `\n${failures} check(s) failed.`);
}

main().then(
  () => process.exit(failures === 0 ? 0 : 1),
  (e) => {
    report("The check script stopped early:", e);
    process.exit(1);
  },
);
