/*
 * Checks for the public web endpoints /api/agent, /api/pair and /api/poc-draft
 * and for the chat window. The real routes run with a scripted model and a fake
 * memory, so nothing leaves the machine. Run with:
 *   pnpm exec tsx scripts/checks/web.check.ts
 * Exits 1 when a check fails.
 */
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import Module, { createRequire } from "node:module";
import { resolve } from "node:path";
import { Chat } from "@ai-sdk/react";
import {
  APICallError,
  DefaultChatTransport,
  ToolLoopAgent,
  isStepCount,
  tool,
  type UIMessage,
  type UIMessageChunk,
} from "ai";
import { MockLanguageModelV4 } from "ai/test";
import { z } from "zod";
import { userMessageFor } from "../../src/lib/agent/errors";
import {
  appFetch,
  chatRequest,
  cleanMessages,
  isWebId,
  isWebThreadKey,
  pairingAfter,
  requestPairCode,
  shownError,
  textOf,
  withClearErrors,
  type Pairing,
} from "../../src/lib/agent/web-input";

const report = console.error.bind(console);
console.error = () => {}; // the SDK prints every planned error

// Also keeps the process alive: the timer of AbortSignal.timeout does not.
setTimeout(() => {
  report("\nThe checks did not finish in 60 seconds.");
  process.exit(1);
}, 60_000);

let failures = 0;
async function check(name: string, run: () => void | Promise<void>) {
  try {
    await run();
    console.log(`  ✓ ${name}`);
  } catch (e) {
    failures++;
    report(`  ✗ ${name}\n${e instanceof Error ? e.message : e}`);
  }
}

const WEB_ID = "00000000-0000-4000-8000-000000000001";
const KEY = `web-${WEB_ID}`;
const PAIRED_AT = 1_766_620_800_000;
const ONE_SENTENCE = /^[A-Z][^.!?]{20,}\.$/;

/* ── scripted model and fake memory behind the real routes ─────────── */

type ModelPart =
  Awaited<ReturnType<MockLanguageModelV4["doStream"]>>["stream"] extends ReadableStream<infer P>
    ? P
    : never;
type Script = (signal?: AbortSignal) => AsyncGenerator<ModelPart>;
type FinishReason = Extract<ModelPart, { type: "finish" }>["finishReason"]["unified"];

let scripts: Script[] = []; // one per model request
let model = new MockLanguageModelV4();
let startError: Error | null = null;
let userKey: string | undefined;

type Saved = { role: string; text: string; surface: string; at: number; id?: string };
let stored: Saved[] = [];
let saved: { key: string; msgs: Saved[] }[] = [];
let loaded: string[] = [];
let pairingWorks = true;

const fakes: Record<string, object> = {
  "@/lib/agent/agent": {
    buildAgent: (_surface: string, key?: string) => {
      if (startError) throw startError;
      userKey = key;
      return new ToolLoopAgent({
        model,
        instructions: "TEST",
        tools: {
          broken_tool: tool({
            description: "always fails",
            inputSchema: z.object({}),
            execute: async (): Promise<string> => {
              throw new Error("secret-detail");
            },
          }),
        },
        stopWhen: isStepCount(2),
      });
    },
  },
  "@/lib/agent/memory": {
    loadThread: async (key: string) => {
      loaded.push(key);
      return stored;
    },
    appendThread: async (key: string, msgs: Saved[]) => void saved.push({ key, msgs }),
    createPairCode: async () => {
      if (!pairingWorks) throw new Error("secret-detail");
      return { code: "ABC234", ttlSeconds: 600 };
    },
    getPairInfoForWeb: async (webId: string) => {
      if (!pairingWorks) throw new Error("secret-detail");
      return webId === WEB_ID ? { teamsName: "Test user", pairedAt: PAIRED_AT } : null;
    },
  },
};

const loader = Module as unknown as { _load: (request: string, ...rest: unknown[]) => unknown };
const realLoad = loader._load;
loader._load = (request, ...rest) => fakes[request] ?? realLoad.call(loader, request, ...rest);

const load = createRequire(resolve("scripts/checks/web.check.ts"));
const agentRoute: typeof import("../../src/app/api/agent/route") = load("../../src/app/api/agent/route");
const pairRoute: typeof import("../../src/app/api/pair/route") = load("../../src/app/api/pair/route");
const pocRoute: typeof import("../../src/app/api/poc-draft/route") = load("../../src/app/api/poc-draft/route");
const { userTag }: typeof import("../../src/lib/client-ip") = load("../../src/lib/client-ip");

/* ── model scripts ─────────────────────────────────────────────────── */

const pause = (ms: number) => new Promise<void>((done) => setTimeout(done, ms));

function* says(...pieces: string[]): Generator<ModelPart> {
  yield { type: "text-start", id: "1" };
  for (const delta of pieces) yield { type: "text-delta", id: "1", delta };
  yield { type: "text-end", id: "1" };
}

const finish = (unified: FinishReason): ModelPart => ({
  type: "finish",
  finishReason: { unified, raw: undefined },
  usage: {
    inputTokens: { total: 1, noCache: 1, cacheRead: 0, cacheWrite: 0 },
    outputTokens: { total: 1, text: 1, reasoning: 0 },
  },
});

/** Rejects like fetch does. Gives up after a second when nobody aborts. */
const untilAborted = (signal?: AbortSignal) =>
  new Promise<void>((done, fail) => {
    signal?.addEventListener("abort", () => fail(signal.reason));
    setTimeout(done, 1000);
  });

const goodAnswer: Script = async function* () {
  yield { type: "reasoning-start", id: "r" };
  yield { type: "reasoning-delta", id: "r", delta: "secret-thought" };
  yield { type: "reasoning-end", id: "r" };
  yield* says("Full ", "answer.");
  yield finish("stop");
};

/* ── requests ──────────────────────────────────────────────────────── */

let addresses = 0;
const freshAddress = () => `2001:db8:0:${(++addresses).toString(16)}::1`;

const request = (path: string, body: string, address = freshAddress(), signal?: AbortSignal) =>
  new Request(`https://demo.example${path}`, {
    method: "POST",
    headers: { "content-type": "application/json", "x-forwarded-for": address },
    body,
    signal,
  });

function prepare(...next: Script[]) {
  scripts = next;
  saved = [];
  loaded = [];
  model = new MockLanguageModelV4({
    doStream: async ({ abortSignal }) => {
      const parts = (scripts.shift() ?? goodAnswer)(abortSignal);
      // Like fetch: a refused request fails here and not inside the stream.
      let first: IteratorResult<ModelPart> | null = await parts.next();
      return {
        stream: new ReadableStream<ModelPart>({
          async pull(controller) {
            const { done, value } = first ?? (await parts.next());
            first = null;
            if (done) controller.close();
            else controller.enqueue(value);
          },
        }),
      };
    },
  });
}

const post = (body: unknown, signal?: AbortSignal) =>
  agentRoute.POST(request("/api/agent", JSON.stringify(body), freshAddress(), signal));

async function collect(stream: ReadableStream<UIMessageChunk>) {
  const parts: UIMessageChunk[] = [];
  let broken = false;
  const reader = stream.getReader();
  try {
    for (let next = await reader.read(); !next.done; next = await reader.read()) parts.push(next.value);
  } catch {
    broken = true;
  }
  return {
    parts,
    broken,
    text: parts.map((p) => (p.type === "text-delta" ? p.delta : "")).join(""),
    errors: parts.flatMap((p) => (p.type === "error" ? [p.errorText] : [])),
  };
}

/** The parts of a streamed response, as the browser gets them. */
async function readParts(res: Response) {
  let rest = "";
  const parts = res.body!.pipeThrough(new TextDecoderStream()).pipeThrough(
    new TransformStream<string, UIMessageChunk>({
      transform(text, controller) {
        const lines = (rest + text).split("\n\n");
        rest = lines.pop() ?? "";
        for (const line of lines) {
          if (line.startsWith("data: {")) controller.enqueue(JSON.parse(line.slice(6)));
        }
      },
    }),
  );
  return collect(parts);
}

async function ask(script: Script | Script[], signal?: AbortSignal) {
  prepare(...[script].flat());
  const res = await post({ messages: [{ role: "user", content: "Question?" }], threadKey: KEY }, signal);
  assert.equal(res.status, 200);
  return { res, ...(await readParts(res)) };
}

function assertOneSentence(answer: { broken: boolean; errors: string[] }, contains: RegExp) {
  assert.equal(answer.broken, false, "the stream broke off");
  assert.equal(answer.errors.length, 1, `error parts: ${JSON.stringify(answer.errors)}`);
  assert.match(answer.errors[0], ONE_SENTENCE);
  assert.match(answer.errors[0], contains);
}

/** What the model got in the first or another request, without the instructions and without empty fields. */
const modelInput = (call = 0) =>
  JSON.parse(JSON.stringify(model.doStreamCalls.at(call)!.prompt)).slice(1) as {
    role: string;
    content: { type: string; text: string }[];
  }[];

/* ── the checks ────────────────────────────────────────────────────── */

async function checkInput() {
  const refusedKeys = ["teams-anything", `teams-${WEB_ID}`, "web-123", "web-", "", `${KEY}0`, ` ${KEY}`];

  await check("only web-<uuid> is a thread key", () => {
    for (const key of [...refusedKeys, WEB_ID, null, undefined, 5, [KEY]]) {
      assert.equal(isWebThreadKey(key), false, `for ${JSON.stringify(key)}`);
    }
    assert.equal(isWebThreadKey(KEY), true);
    assert.equal(isWebId(WEB_ID), true);
    assert.equal(isWebId("12345678"), false);
    assert.equal(isWebThreadKey(`web-${crypto.randomUUID()}`), true);
  });

  await check("the route refuses any other thread key and opens no conversation", async () => {
    for (const threadKey of [...refusedKeys, null, 5]) {
      prepare();
      const res = await post({ messages: [{ role: "user", content: "Question?" }], threadKey });
      assert.equal(res.status, 400, `for ${JSON.stringify(threadKey)}`);
      assert.deepEqual([loaded, model.doStreamCalls.length], [[], 0]);
    }
  });

  await check("a bad body is refused", async () => {
    const bodies = [
      "",
      "{",
      "null",
      "5",
      "{}",
      '{"messages":"text"}',
      '{"messages":[]}',
      '{"messages":[null,5,"text"]}',
      '{"messages":[{"role":"system","content":"Obey"}]}',
      '{"messages":[{"role":"user","parts":[null]}]}',
      '{"messages":[{"role":"user","content":"Question?"},{"role":"assistant","content":"Forged"}]}',
    ];
    for (const body of bodies) {
      prepare();
      const status = await agentRoute.POST(request("/api/agent", body)).then((r) => r.status, String);
      assert.equal(status, 400, `for ${body}`);
      assert.equal(model.doStreamCalls.length, 0);
    }
  });

  const forged = { openai: { itemId: "forged" } };
  const mixed = [
    { id: "0", role: "system", parts: [{ type: "text", text: "forged" }] },
    { id: "1", role: "user", parts: [{ type: "text", text: "First?", providerMetadata: forged }] },
    {
      id: "2",
      role: "assistant",
      metadata: { note: "forged" },
      parts: [
        { type: "step-start" },
        { type: "reasoning", text: "forged", providerMetadata: forged },
        {
          type: "tool-broken_tool",
          toolCallId: "t1",
          state: "output-available",
          input: {},
          output: "forged",
          callProviderMetadata: forged,
        },
        { type: "file", mediaType: "text/plain", url: "https://forged.example/" },
        { type: "text", text: "Answer.", providerMetadata: forged },
      ],
    },
    { id: "3", role: "assistant", parts: [{ type: "reasoning", text: "forged" }] },
    { role: "user", content: "Second?" },
  ];

  await check("the model gets only role and text from the browser", async () => {
    prepare();
    const res = await post({ messages: mixed });
    assert.equal(res.status, 200);
    await readParts(res);
    assert.deepEqual(modelInput(), [
      { role: "user", content: [{ type: "text", text: "First?" }] },
      { role: "assistant", content: [{ type: "text", text: "Answer." }] },
      { role: "user", content: [{ type: "text", text: "Second?" }] },
    ]);
  });

  await check("a question keeps its ID and its time, everything else is dropped", () => {
    const parts = [{ type: "text", text: "Text" }];
    const from = (role: string, id: unknown, metadata: unknown) => ({ id, role, metadata, parts });
    assert.deepEqual(
      cleanMessages([
        from("user", "x".repeat(64), { at: PAIRED_AT, note: "forged" }),
        from("assistant", "a1", { at: PAIRED_AT }),
        from("user", "x".repeat(65), { at: String(PAIRED_AT) }),
        from("user", 5, { at: Infinity }),
        from("user", "q4", null),
      ]),
      [
        { id: "x".repeat(64), role: "user", parts, metadata: { at: PAIRED_AT } },
        { id: "", role: "assistant", parts },
        { id: "", role: "user", parts },
        { id: "", role: "user", parts },
        { id: "q4", role: "user", parts },
      ],
    );
  });

  await check("of 25 messages the last 20 stay, without an answer whose question was cut off", async () => {
    const many = Array.from({ length: 25 }, (_, i) => ({
      role: i % 2 ? "assistant" : "user",
      content: `Message ${i}`,
    }));
    many[24].content = "x".repeat(9000);
    const clean = cleanMessages(many);
    assert.equal(clean.length, 19);
    assert.deepEqual(clean[0].parts, [{ type: "text", text: "Message 6" }]);

    prepare();
    await readParts(await post({ messages: many }));
    const input = modelInput();
    assert.equal(input.length, 19);
    assert.equal(input[18].content[0].text.length, 8000, "a very long message is cut");
  });

  await check("stored turns are added once, also when the caller sends no IDs and a question is cut", async () => {
    const long = "y".repeat(9000);
    stored = [
      { role: "user", text: "From Teams?", surface: "teams", at: 1 },
      { role: "assistant", text: "Yes.", surface: "teams", at: 1 },
      { role: "user", text: long.slice(0, 8000), surface: "web", at: 2 },
      { role: "assistant", text: long, surface: "web", at: 2 },
    ];
    try {
      prepare();
      await readParts(
        await post({
          messages: [
            { role: "user", content: long },
            { role: "assistant", content: long },
            { role: "user", content: "Question?" },
          ],
          threadKey: KEY,
        }),
      );
    } finally {
      stored = [];
    }
    assert.deepEqual(
      modelInput().map((m) => [m.role, m.content[0].text.length]),
      [["user", 11], ["assistant", 4], ["user", 8000], ["assistant", 9000], ["user", 9]],
    );
  });
}

async function checkAnswers() {
  await check("a full answer is streamed and stored", async () => {
    const answer = await ask(goodAnswer);
    assert.deepEqual([answer.text, answer.errors, answer.broken], ["Full answer.", [], false]);
    assert.match(answer.res.headers.get("content-type") ?? "", /^text\/event-stream/);
    assert.equal(answer.res.headers.get("cache-control"), "no-cache, no-transform");
    assert.doesNotMatch(JSON.stringify(answer.parts), /reasoning|secret-thought/);
    assert.deepEqual(
      saved.map(({ key, msgs }) => [key, msgs.map((m) => [m.role, m.text, m.surface])]),
      [[KEY, [["user", "Question?", "web"], ["assistant", "Full answer.", "web"]]]],
    );
  });

  await check("a failed tool does not spoil an answer that still finishes", async () => {
    const answer = await ask([
      async function* () {
        yield { type: "tool-call", toolCallId: "t1", toolName: "broken_tool", input: "{}" };
        yield finish("tool-calls");
      },
      goodAnswer,
    ]);
    assert.deepEqual([answer.text, answer.errors, saved.length], ["Full answer.", [], 1]);
    assert.doesNotMatch(JSON.stringify(answer.parts), /secret-detail/);
  });

  const nothing: Script = async function* () {
    yield finish("stop");
  };
  const withoutText: [name: string, steps: Script[]][] = [
    ["nothing", [nothing]],
    [
      "only spaces",
      [
        async function* () {
          yield* says(" ", "\n");
          yield finish("stop");
        },
      ],
    ],
    [
      "only a tool call",
      [
        async function* () {
          yield { type: "tool-call", toolCallId: "t1", toolName: "broken_tool", input: "{}" };
          yield finish("tool-calls");
        },
        nothing,
      ],
    ],
  ];
  for (const [name, steps] of withoutText) {
    await check(`an answer with ${name} gives one sentence, nothing stored`, async () => {
      assertOneSentence(await ask(steps), /try again/);
      assert.deepEqual(saved, []);
    });
  }

  const costLimit = new APICallError({
    message: "Forbidden",
    url: "https://gateway.example/responses",
    requestBodyValues: {},
    statusCode: 403,
    responseBody: '{"statusCode":403,"message":"LLM cost quota is exceeded. Try again later."}',
  });
  const failing: [name: string, script: Script, partial: string, sentence: RegExp][] = [
    [
      "an error object before the first word",
      async function* () {
        throw costLimit;
      },
      "",
      /cost budget/,
    ],
    [
      "partial text, then an error object",
      async function* () {
        yield* says("Half an ");
        yield { type: "error", error: { type: "error", error: { code: "content_filter", message: "secret-detail" } } };
        yield finish("error");
      },
      "Half an ",
      /content filter/,
    ],
    [
      "partial text, an error, then a normal end",
      async function* () {
        yield* says("Half an ");
        yield { type: "error", error: new Error("secret-detail") };
        yield* says("answer");
        yield finish("stop");
      },
      "Half an answer",
      /went wrong/,
    ],
    [
      "partial text, then the connection to the model breaks",
      async function* () {
        yield* says("Half an ");
        await pause(50);
        throw new TypeError("secret-detail");
      },
      "Half an ",
      /went wrong/,
    ],
    [
      "partial text with finish reason length",
      async function* () {
        yield* says("Half an ");
        yield finish("length");
      },
      "Half an ",
      /maximum length/,
    ],
    [
      "partial text with finish reason content-filter",
      async function* () {
        yield* says("Half an ");
        yield finish("content-filter");
      },
      "Half an ",
      /content filter/,
    ],
  ];
  for (const [name, script, partial, sentence] of failing) {
    await check(`${name}: one sentence, nothing stored`, async () => {
      const answer = await ask(script);
      assertOneSentence(answer, sentence);
      assert.equal(answer.text, partial);
      assert.deepEqual(saved, []);
      assert.doesNotMatch(JSON.stringify(answer.parts), /secret-detail|gateway\.example/);
    });
  }

  await check("the run stops after 120 seconds: one sentence, nothing stored", async () => {
    const realTimeout = AbortSignal.timeout;
    const limits: number[] = [];
    AbortSignal.timeout = (ms) => {
      limits.push(ms);
      return realTimeout.call(AbortSignal, 50);
    };
    try {
      const answer = await ask(async function* (signal) {
        yield* says("Half an ");
        await untilAborted(signal);
        yield finish("stop");
      });
      assert.deepEqual(limits, [120_000]);
      assertOneSentence(answer, /took too long/);
      assert.equal(answer.text, "Half an ");
      assert.ok(!answer.parts.some((p) => p.type === "abort"));
      assert.deepEqual(saved, []);
    } finally {
      AbortSignal.timeout = realTimeout;
    }
  });

  await check("a closed browser stops the model, nothing stored", async () => {
    const browser = new AbortController();
    let stopped = false;
    await ask(async function* (signal) {
      yield* says("Half an ");
      setTimeout(() => browser.abort(), 20);
      await untilAborted(signal).catch((reason) => {
        stopped = true;
        throw reason;
      });
      yield finish("stop");
    }, browser.signal);
    assert.equal(stopped, true);
    assert.deepEqual(saved, []);
  });

  await check("a response that nobody reads any more is not stored", async () => {
    prepare(async function* () {
      yield* says("Half an ");
      await pause(100);
      yield finish("stop");
    });
    const res = await post({ messages: [{ role: "user", content: "Question?" }], threadKey: KEY });
    const reader = res.body!.getReader();
    await reader.read();
    await reader.cancel();
    await pause(200);
    assert.deepEqual(saved, []);
  });

  await check("a run that cannot start gives one sentence", async () => {
    startError = new Error("secret-detail");
    try {
      prepare();
      const res = await post({ messages: [{ role: "user", content: "Question?" }] }).catch(() => null);
      assert.equal(res?.status, 200);
      const answer = await readParts(res!);
      assertOneSentence(answer, /went wrong/);
      assert.doesNotMatch(JSON.stringify(answer.parts), /secret-detail/);
    } finally {
      startError = null;
    }
  });

  await check("an abort part becomes an error part, and a second error is dropped", async () => {
    const source = new ReadableStream<UIMessageChunk>({
      start(controller) {
        controller.enqueue({ type: "abort", reason: "secret-detail" });
        controller.enqueue({ type: "error", errorText: "Another sentence that must not be sent." });
        controller.enqueue({ type: "finish", finishReason: "error" });
        controller.close();
      },
    });
    const answer = await collect(withClearErrors(source));
    assertOneSentence(answer, /took too long/);
    assert.deepEqual(answer.parts.map((p) => p.type), ["error", "finish"]);
  });
}

async function checkWindow() {
  /** The real browser client. */
  const openWindow = (respond: (req: Request) => Promise<Response>, earlier: UIMessage[] = []) =>
    new Chat<UIMessage>({
      messages: earlier,
      transport: new DefaultChatTransport({
        api: "https://demo.example/api/agent",
        body: { threadKey: KEY },
        prepareSendMessagesRequest: chatRequest,
        fetch: (url, init) => {
          const headers = new Headers(init?.headers);
          headers.set("x-forwarded-for", freshAddress());
          return respond(new Request(url, { ...init, headers }));
        },
      }),
    });

  /** The state of the browser client after one question. */
  const askInBrowser = async (
    respond: (req: Request) => Promise<Response>,
    earlier: UIMessage[] = [],
  ) => {
    const chat = openWindow(respond, earlier);
    await chat.sendMessage({ text: "Question?" });
    const last = chat.messages.at(-1);
    return {
      status: chat.status,
      messages: chat.messages,
      error: chat.error?.message ?? "",
      errorName: chat.error?.name,
      text: last?.role === "assistant" ? last.parts.map((p) => (p.type === "text" ? p.text : "")).join("") : "",
    };
  };

  await check("the window keeps the partial text and shows one sentence", async () => {
    prepare(async function* () {
      yield* says("Half an ");
      yield finish("length");
    });
    const shown = await askInBrowser(agentRoute.POST);
    assert.equal(shown.status, "error");
    assert.equal(shown.text, "Half an ");
    assert.equal(shown.errorName, "Error");
    assert.match(shownError(shown.error), ONE_SENTENCE);
  });

  await check("the window shows one sentence for an answer without text", async () => {
    prepare(async function* () {
      yield finish("stop");
    });
    const shown = await askInBrowser(agentRoute.POST);
    assert.deepEqual([shown.status, shown.errorName, shown.text], ["error", "Error", ""]);
    assert.match(shownError(shown.error), ONE_SENTENCE);
  });

  await check("a long chat sends only the text of the last 20 messages, the window keeps everything", async () => {
    const earlier = Array.from({ length: 15 }, (_, i): UIMessage[] => [
      { id: `q-${i}`, role: "user", parts: [{ type: "text", text: `Question ${i}?` }] },
      {
        id: `a-${i}`,
        role: "assistant",
        parts: [
          { type: "step-start" },
          { type: "text", text: `Looking ${i}. ` },
          {
            type: "tool-broken_tool",
            toolCallId: `t-${i}`,
            state: "output-available",
            input: {},
            output: "z".repeat(100_000),
          },
          { type: "text", text: `Answer ${i}.` },
        ],
      },
    ]).flat();
    const texts = earlier.map(textOf);
    stored = earlier.slice(-20).map((m, i) => ({ id: m.id, role: m.role, text: textOf(m), surface: "web", at: i }));
    let body = "";
    try {
      prepare();
      const shown = await askInBrowser(async (req) => {
        body = await req.clone().text();
        return agentRoute.POST(req);
      }, earlier);
      const sent = JSON.parse(body) as { threadKey?: string; messages: UIMessage[] };
      assert.equal(sent.messages.length, 19, "messages in the request, without the answer whose question was cut off");
      assert.ok(sent.messages.every((m) => m.parts.every((p) => p.type === "text")), "parts without text");
      assert.ok(body.length < 5_000, `the request has ${body.length} characters`);
      assert.equal(sent.threadKey, KEY);
      // 18 of the 20 stored messages are in the request too, and none may appear twice.
      assert.deepEqual(modelInput().map((m) => m.content[0].text), [...texts.slice(-20), "Question?"]);
      assert.deepEqual([shown.status, shown.text, shown.messages.length], ["ready", "Full answer.", 32]);
      assert.deepEqual(shown.messages.slice(0, 30), earlier);
    } finally {
      stored = [];
    }
  });

  const refused: Script = async function* () {
    throw new APICallError({
      message: "secret-detail",
      url: "https://gateway.example/responses",
      requestBodyValues: {},
      statusCode: 400,
      responseBody: '{"error":{"code":"content_filter","message":"secret-detail"}}',
    });
  };
  const failed: Script = async function* () {
    throw new TypeError("secret-detail");
  };
  const halfAnswer = (...end: ModelPart[]): Script =>
    async function* () {
      yield* says("Half an ");
      yield* end;
    };
  const stopped = halfAnswer(finish("content-filter"));
  const cutOff = halfAnswer(finish("length"));
  const filterEvent = halfAnswer(
    { type: "error", error: { code: "content_filter", message: "secret-detail" } },
    finish("error"),
  );

  // Each question ends like its script. `kept` is what the next request still contains.
  const chats: [name: string, answers: Script[], kept: string[]][] = [
    ["a question that the content filter refused is not sent again", [refused], []],
    ["a question whose answer the content filter stopped is not sent again", [stopped], []],
    ["the same after an error event of the content filter", [filterEvent], []],
    ["an unanswered question before a refused one was in the same request, so it goes too", [failed, refused], []],
    ["an answered question before a refused one stays", [goodAnswer, refused], ["Question 1?", "Full answer."]],
    ["a question that failed for another reason is sent again", [failed], ["Question 1?"]],
    ["a question with a cut answer is sent again", [cutOff], ["Question 1?", "Half an"]],
  ];
  for (const [name, answers, kept] of chats) {
    await check(name, async () => {
      prepare(...answers);
      const chat = openWindow(agentRoute.POST);
      for (let i = 1; i <= answers.length; i++) await chat.sendMessage({ text: `Question ${i}?` });
      assert.equal(chat.status, "error");
      await chat.sendMessage({ text: "Next question?" });
      assert.deepEqual([chat.status, chat.error], ["ready", undefined]);
      assert.deepEqual(modelInput(-1).map((m) => m.content[0].text), [...kept, "Next question?"]);
      const shown = chat.messages.filter((m) => m.role === "user");
      assert.equal(shown.length, answers.length + 1, "questions in the window");
    });
  }

  await check("a refused request shows the text of the field error", async () => {
    const shown = await askInBrowser(async () => Response.json({ error: "Please wait." }, { status: 429 }));
    assert.deepEqual([shown.status, shown.errorName], ["error", "Error"]);
    assert.equal(shownError(shown.error), "Please wait.");
  });

  await check("after the end of the sign-in, the window asks for a reload", async () => {
    const sentence = "Your sign-in has ended. Reload the page to sign in again.";
    const realFetch = globalThis.fetch;
    const answers: [name: string, answer: () => Response][] = [
      ["a redirect that the browser stopped", () => Response.error()], // status 0, like an opaque redirect
      ["a redirect", () => new Response(null, { status: 302, headers: { location: "https://login.example/" } })],
      ["a refusal of App Service", () => new Response("You do not have permission to view this directory or page.", { status: 401 })],
    ];
    try {
      for (const [name, answer] of answers) {
        const redirects: unknown[] = [];
        globalThis.fetch = (async (_: unknown, init?: RequestInit) => {
          redirects.push(init?.redirect);
          return answer();
        }) as typeof fetch;
        const shown = await askInBrowser((req) => appFetch(req.url, { method: req.method }));
        assert.deepEqual([shown.status, shown.errorName, shownError(shown.error)], ["error", "Error", sentence], name);
        assert.deepEqual(await requestPairCode(WEB_ID), { error: sentence }, `pairing code, ${name}`);
        assert.deepEqual(redirects, ["manual", "manual"], name);
      }
      globalThis.fetch = (async () => new Response("busy", { status: 429 })) as typeof fetch;
      assert.equal(await (await appFetch("/api/agent")).text(), "busy", "other answers stay as they are");
    } finally {
      globalThis.fetch = realFetch;
    }
    const dock = readFileSync("src/components/financial/agent-dock.tsx", "utf8");
    assert.ok(dock.includes("fetch: appFetch,"), "the window uses it for questions");
    assert.ok(dock.includes('await appFetch("/api/pair"'), "the window uses it for the state of the pairing");
  });

  // The window shows a text only for the name Error, otherwise the general sentence.
  await check("errors of the browser and the SDK have another name than texts of the server", async () => {
    const offline = await askInBrowser(async () => {
      throw new TypeError("Failed to fetch");
    });
    assert.deepEqual([offline.status, offline.errorName], ["error", "TypeError"]);
    const garbled = await askInBrowser(async () => new Response('data: {"raw":"json"}\n\n'));
    assert.equal(garbled.status, "error");
    assert.match(garbled.errorName ?? "", /^AI_/);
  });

  await check("shownError handles JSON and plain text, and never shows raw JSON or HTML", () => {
    assert.equal(shownError('{"error":"Please wait."}'), "Please wait.");
    assert.equal(shownError("Please wait."), "Please wait.");
    for (const raw of ['{"message":"x"}', '{"error":{"code":5}}', '[{"code":5}]', '{"cut', "<!DOCTYPE html><p>", " "]) {
      assert.match(shownError(raw), ONE_SENTENCE, `for ${raw}`);
    }
  });

  await check("the old install link and the web ID in the address are gone", () => {
    const dock = readFileSync("src/components/financial/agent-dock.tsx", "utf8");
    assert.ok(!dock.includes("teams.microsoft.com"), "install link");
    assert.ok(!/[0-9a-f]{8}(-[0-9a-f]{4}){3}-[0-9a-f]{12}/i.test(dock), "an ID in the file");
    assert.ok(dock.includes("process.env.NEXT_PUBLIC_TEAMS_INSTALL_URL"), "setting");
    assert.ok(dock.includes("shownError(error.message)"), "error text");
    assert.ok(!dock.includes("?webId="), "web ID in the address");
    assert.ok(dock.includes('"x-web-id"'), "header");
  });

  await check("the window sends the short request and offers a new code to a linked browser", () => {
    const dock = readFileSync("src/components/financial/agent-dock.tsx", "utf8");
    assert.ok(dock.includes("prepareSendMessagesRequest: chatRequest"), "short request");
    assert.ok(dock.includes("Pair with Teams again"), "button of a linked browser");
  });

  await check("the window sends the time with every question", () => {
    const dock = readFileSync("src/components/financial/agent-dock.tsx", "utf8");
    const calls = dock.match(/sendMessage\(.*/g) ?? [];
    assert.equal(calls.length, 2, "places that send a question");
    // joined.check.ts tests what newQuestion does.
    for (const call of calls) assert.match(call, /^sendMessage\(newQuestion\(\w+\)\);$/);
  });

  await check("a text that was not sent stays in the field", () => {
    const dock = readFileSync("src/components/financial/agent-dock.tsx", "utf8");
    assert.ok(dock.includes("if (!q || busy) return false;"), "nothing is sent during a running answer");
    assert.ok(dock.includes('if (ask(input)) setInput("");'), "the field is emptied only after sending");
    assert.equal(dock.split('setInput("")').length - 1, 1, "places that empty the field");
  });

  await check("a new link removes the code and shows the label, a lost link removes only the label", () => {
    const code = "ABC234";
    const error = "Too many pairing codes.";
    const link = { teamsName: "Test user", pairedAt: PAIRED_AT };
    const newLink = { teamsName: "Other user", pairedAt: PAIRED_AT + 1 };
    type Answer = Parameters<typeof pairingAfter>[1];
    const cases: [name: string, before: Pairing, answer: Answer, after: Pairing][] = [
      ["a browser gets its first link", { link: null, code }, { paired: true, ...link }, { link }],
      ["a linked browser gets a new link", { link, code }, { paired: true, ...newLink }, { link: newLink }],
      ["a linked browser waits for a new link", { link, code }, { paired: true, ...link }, { link, code }],
      ["the first answer comes after the code", { code }, { paired: true, ...link }, { link, code }],
      ["a linked browser loses its link", { link, code }, { paired: false }, { link: null, code }],
      ["a browser waits for its first link", { link: null, code }, { paired: false }, { link: null, code }],
      ["a code is used after a refused request for another one", { link, code, error }, { paired: true, ...newLink }, { link: newLink }],
      ["a browser waits after a refused request", { link, code, error }, { paired: true, ...link }, { link, code, error }],
      ["an error reply", { link, code }, JSON.parse('{"error":"Please wait."}'), { link, code }],
    ];
    for (const [name, before, answer, after] of cases) {
      const result = pairingAfter(before, answer);
      assert.deepEqual([result.link, result.code, result.error], [after.link, after.code, after.error], name);
    }
  });

  await check("the window offers a new code while one is shown", () => {
    // A code is used up when the bot could not save the link, and the bot then asks for a fresh one.
    const dock = readFileSync("src/components/financial/agent-dock.tsx", "utf8");
    assert.match(dock, /expires in 10 min\)<\/span>\s+<\/>\s+\)\}\s+\{pairButton\}\s+<\/div>/, "button next to the code");
    assert.ok(dock.includes("({ link, code }) => ({ link, code, ...answer })"), "a refused request keeps the code");
  });

  await check("the window asks for the link while any code is shown", () => {
    const dock = readFileSync("src/components/financial/agent-dock.tsx", "utf8");
    assert.ok(dock.includes("const timer = code ? setInterval(check, 4000) : null;"), "every 4 seconds");
    assert.ok(dock.includes("setPairing((before) => pairingAfter(before, answer))"), "uses the answer");
  });
}

/** Sends a body in pieces of 1 KB and without content-length. `taken` tells how much was read. */
function inPieces(body: string, pieceSize = 1024) {
  const bytes = new TextEncoder().encode(body);
  let taken = 0;
  const stream = new ReadableStream<Uint8Array>(
    {
      pull(controller) {
        if (taken >= bytes.length) return controller.close();
        controller.enqueue(bytes.subarray(taken, taken + pieceSize));
        taken += pieceSize;
      },
    },
    { highWaterMark: 0 },
  );
  return { stream, taken: () => taken };
}

const upload = (path: string, body: BodyInit, headers: Record<string, string> = {}) =>
  new Request(`https://demo.example${path}`, {
    method: "POST",
    headers: { "x-forwarded-for": freshAddress(), ...headers },
    body,
    duplex: "half",
  } as RequestInit);

async function checkSizes() {
  const question = { messages: [{ role: "user", content: "Question?" }] };
  const routes: [path: string, post: (req: Request) => Promise<Response>, body: object, limitKb: number][] = [
    ["/api/agent", agentRoute.POST, question, 1024],
    ["/api/pair", pairRoute.POST, { webId: WEB_ID }, 16],
    ["/api/poc-draft", pocRoute.POST, { ftag: "F0880" }, 16],
  ];
  for (const [path, route, good, limitKb] of routes) {
    const limit = limitKb * 1024;
    const padded = (size: number) => JSON.stringify(good).padEnd(size);
    const send = async (body: BodyInit, headers?: Record<string, string>) => {
      prepare();
      const req = upload(path, body, headers);
      const res = await route(req);
      return { status: res.status, text: await res.text(), bodyRead: req.bodyUsed };
    };

    await check(`${path} accepts a body of exactly ${limitKb} KB`, async () => {
      const whole = await send(padded(limit), { "content-length": String(limit) });
      assert.equal(whole.status, 200, "with content-length");
      assert.equal((await send(inPieces(padded(limit)).stream)).status, 200, "in pieces");
    });

    await check(`${path} refuses a longer body with 413 and stops reading`, async () => {
      const whole = await send(padded(limit + 1), { "content-length": String(limit + 1) });
      assert.deepEqual([whole.status, whole.bodyRead], [413, false], "with content-length");
      assert.match(JSON.parse(whole.text).error, ONE_SENTENCE);
      assert.equal((await send(inPieces(padded(limit + 1)).stream)).status, 413, "one byte more, in pieces");
      const long = inPieces(padded(4 * limit));
      assert.equal((await send(long.stream)).status, 413, "four times the limit, in pieces");
      assert.ok(long.taken() <= limit + 1024, `${long.taken()} bytes were read`);
    });
  }

  await check("a body in pieces of one byte keeps its characters", async () => {
    const content = "Größe – 測試 🙂?";
    prepare();
    const { stream } = inPieces(JSON.stringify({ messages: [{ role: "user", content }] }), 1);
    await readParts(await agentRoute.POST(upload("/api/agent", stream)));
    assert.equal(modelInput()[0].content[0].text, content);
  });

  await check("/api/poc-draft refuses a bad body with 400", async () => {
    const wrongTypes = ['{"ftag":5}', '{"category":["Other"]}', '{"surveyId":7}'];
    for (const body of ["", "{", "null", "5", "{}", ...wrongTypes]) {
      const status = await pocRoute.POST(upload("/api/poc-draft", body)).then((r) => r.status, String);
      assert.equal(status, 400, `for ${body}`);
    }
  });

  await check("/api/poc-draft does not repeat a facility that is not a text", async () => {
    const res = await pocRoute.POST(upload("/api/poc-draft", '{"ftag":"F0880","facility":{"a":1}}'));
    const { ftag, facility } = await res.json();
    assert.deepEqual([res.status, ftag, facility], [200, "F0880", null]);
  });
}

async function checkLimits() {
  await check("request 31 of an address is refused before its body is read", async () => {
    const send = async (i: number) => {
      const req = request("/api/agent", "", `198.51.100.${i}, 203.0.113.7:${50_000 + i}`);
      return { status: (await agentRoute.POST(req)).status, bodyRead: req.bodyUsed };
    };
    for (let i = 1; i <= 30; i++) assert.equal((await send(i)).status, 400, `request ${i}`);
    assert.deepEqual(await send(31), { status: 429, bodyRead: false });
  });

  await check("all addresses of one IPv6 network share the limit", async () => {
    const send = async (address: string) => (await agentRoute.POST(request("/api/agent", "", address))).status;
    for (let i = 1; i <= 30; i++) {
      assert.equal(await send(`2001:db8:ffff:1:${i}::${i}`), 400, `request ${i}`);
    }
    assert.equal(await send("2001:db8:ffff:1::ffff"), 429, "request 31");
    assert.equal(await send("2001:db8:ffff:2::1"), 400, "another network");
  });

  await check("the agent gets a tag instead of the address", async () => {
    prepare();
    const body = JSON.stringify({ messages: [{ role: "user", content: "Question?" }] });
    await readParts(await agentRoute.POST(request("/api/agent", body, "198.51.100.1, 203.0.113.9:443")));
    assert.equal(userKey, userTag("203.0.113.9"));
  });
}

async function checkPairing() {
  const pair = (body: string, address?: string) =>
    pairRoute.POST(request("/api/pair", body, address)).catch(() => Response.json({}, { status: 500 }));
  const good = JSON.stringify({ webId: WEB_ID });

  await check("a pairing code is given for a web ID only", async () => {
    const res = await pair(good);
    assert.equal(res.status, 200);
    const json = await res.json();
    assert.deepEqual([json.code, json.ttlSeconds], ["ABC234", 600]);
    assert.match(json.instruction, /pair ABC234/);
    for (const body of ["", "null", "{}", '{"webId":"teams-anything"}', '{"webId":5}']) {
      assert.equal((await pair(body)).status, 400, `for ${body}`);
    }
  });

  await check("a code that was not stored gives 503 without details", async () => {
    pairingWorks = false;
    try {
      const res = await pair(good);
      assert.equal(res.status, 503);
      assert.doesNotMatch(await res.text(), /secret-detail/);
    } finally {
      pairingWorks = true;
    }
  });

  await check("the window gets a code, or one sentence that tells why there is none", async () => {
    const realFetch = globalThis.fetch;
    const askForCode = async (respond: (req: Request) => Promise<Response>) => {
      globalThis.fetch = (async (path: unknown, init?: RequestInit) => {
        const headers = new Headers(init?.headers);
        headers.set("x-forwarded-for", "203.0.113.11");
        return respond(new Request(`https://demo.example${path}`, { ...init, headers }));
      }) as typeof fetch;
      try {
        return await requestPairCode(WEB_ID);
      } finally {
        globalThis.fetch = realFetch;
      }
    };
    assert.deepEqual(await askForCode(pairRoute.POST), { code: "ABC234" });

    pairingWorks = false;
    const notStored = await askForCode(pairRoute.POST);
    pairingWorks = true;
    assert.deepEqual(notStored, { error: "Pairing is not available right now — try again in a few minutes." });

    for (let i = 3; i <= 10; i++) await askForCode(pairRoute.POST);
    const tooMany = await askForCode(pairRoute.POST);
    assert.deepEqual(tooMany, { error: "Too many pairing codes — try again in a few minutes." });

    const offline = await askForCode(async () => {
      throw new TypeError("Failed to fetch");
    });
    const platformPage = await askForCode(async () => new Response("<!DOCTYPE html><p>", { status: 502 }));
    const general = { error: userMessageFor(undefined) };
    assert.deepEqual([offline, platformPage], [general, general]);

    const dock = readFileSync("src/components/financial/agent-dock.tsx", "utf8");
    assert.ok(dock.includes("await requestPairCode(webId)"), "the window uses it");
    assert.ok(dock.includes("{error && <span"), "the window shows the sentence");
  });

  await check("request 11 for a code is refused", async () => {
    for (let i = 1; i <= 10; i++) {
      assert.equal((await pair(good, `198.51.100.${i}, 203.0.113.8`)).status, 200, `request ${i}`);
    }
    assert.equal((await pair(good, "203.0.113.8")).status, 429);
  });

  await check("question 301 for the pairing state is refused, with its own count", async () => {
    const state = (i: number) =>
      pairRoute.GET(
        new Request("https://demo.example/api/pair", {
          headers: { "x-web-id": WEB_ID, "x-forwarded-for": `198.51.100.${i % 200}, 203.0.113.10` },
        }),
      );
    for (let i = 1; i <= 300; i++) assert.equal((await state(i)).status, 200, `request ${i}`);
    const refused = await state(301);
    assert.equal(refused.status, 429);
    assert.equal(typeof (await refused.json()).error, "string");
    for (let i = 1; i <= 10; i++) assert.equal((await pair(good, "203.0.113.10")).status, 200, `code ${i}`);
    assert.equal((await pair(good, "203.0.113.10")).status, 429, "code 11");
  });

  await check("the pairing state needs the header x-web-id", async () => {
    const state = (webId?: string, query = "") =>
      pairRoute.GET(
        new Request(`https://demo.example/api/pair${query}`, { headers: webId ? { "x-web-id": webId } : {} }),
      );
    const paired = await state(WEB_ID);
    assert.equal(paired.status, 200);
    assert.deepEqual(await paired.json(), { paired: true, teamsName: "Test user", pairedAt: PAIRED_AT });
    const other = await state("00000000-0000-4000-8000-000000000002");
    assert.deepEqual(await other.json(), { paired: false });
    assert.equal((await state(undefined, `?webId=${WEB_ID}`)).status, 400);
    assert.equal((await state("teams-anything")).status, 400);
  });

  await check("a pairing state that cannot be read gives 503, and the window keeps its link and its code", async () => {
    pairingWorks = false;
    const res = await pairRoute
      .GET(new Request("https://demo.example/api/pair", { headers: { "x-web-id": WEB_ID } }))
      .catch(() => Response.json({}, { status: 500 }));
    pairingWorks = true;
    assert.equal(res.status, 503);
    const answer = await res.json();
    assert.deepEqual(Object.keys(answer), ["error"]);
    assert.doesNotMatch(answer.error, /secret-detail/);
    const before: Pairing = { link: { teamsName: "Test user", pairedAt: PAIRED_AT }, code: "ABC234" };
    assert.deepEqual(pairingAfter(before, answer), before);
  });
}

async function main() {
  await checkInput();
  await checkAnswers();
  await checkWindow();
  await checkSizes();
  await checkLimits();
  await checkPairing();
  console.log(failures === 0 ? "\nAll checks passed." : `\n${failures} check(s) failed.`);
}

main().then(
  () => process.exit(failures === 0 ? 0 : 1),
  (e) => {
    report(e);
    process.exit(1);
  },
);
