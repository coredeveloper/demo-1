/*
 * Checks for the Teams bot: who may send messages, the bot's own sign-in,
 * exactly one final message for every question, and new tries when Teams
 * refuses it for a moment or does not answer, or the sign-in fails. Run with:
 *   pnpm exec tsx scripts/checks/teams.check.ts
 * Exits 1 when a check fails. Nothing here reaches the network.
 */
import assert from "node:assert/strict";
import { existsSync, readFileSync } from "node:fs";
import Module, { createRequire } from "node:module";
import { setTimeout as sleep } from "node:timers/promises";
import { format } from "node:util";
import {
  ClientAssertionCredential,
  ClientSecretCredential,
  ManagedIdentityCredential,
} from "@azure/identity";
import { streamText, type TextStreamPart, type ToolSet } from "ai";
import { MockLanguageModelV4 } from "ai/test";
import { createLocalJWKSet, exportJWK, generateKeyPair, SignJWT } from "jose";
import { AgentTimeoutError, finishMessage, userMessageFor } from "../../src/lib/agent/errors";
import { userTag } from "../../src/lib/client-ip";
import { runAnswer } from "../../src/lib/teams/run";
import { botConfigured, connectorToken } from "../../src/lib/teams/token";
import { validateTeamsRequest } from "../../src/lib/teams/validate";

const BOT = "00000000-0000-4000-8000-0000000000b0";
const TENANT = "00000000-0000-4000-8000-0000000000c0";
const OTHER = "00000000-0000-4000-8000-0000000000ff";
const USER = "00000000-0000-4000-8000-0000000000a0";
const NAME = "Test Person";
const QUESTION = "Which facility is due next?";
const CONVERSATION = "conversation-1";
const SERVICE_URL = "https://connector.example/teams/";
const ISSUER = "https://api.botframework.com";
const KEYS_URL = "https://login.botframework.com/v1/.well-known/keys";

const TIMEOUT_TEXT = userMessageFor(new AgentTimeoutError("test"));
const COST_ERROR = {
  statusCode: 403,
  message: "LLM cost quota is exceeded. Try again in 30 minutes and 36 seconds.",
};
const COST_TEXT = userMessageFor(COST_ERROR);
const ONE_SENTENCE = /^[A-Z][^.!?]{20,}\.$/;

let failures = 0;
async function check(name: string, run: () => void | Promise<void>) {
  try {
    await run();
    console.log(`  ✓ ${name}`);
  } catch (e) {
    failures++;
    console.error(`  ✗ ${name}\n${e instanceof Error ? e.message : e}`);
  }
}

/** Everything the code under test logged. */
const logs: string[] = [];
async function quietly<T>(run: () => Promise<T>): Promise<T> {
  const real = { ...console };
  const keep = (...parts: unknown[]) => void logs.push(format(...parts));
  Object.assign(console, { log: keep, info: keep, warn: keep, error: keep });
  try {
    return await run();
  } finally {
    Object.assign(console, real);
  }
}

/* ── who may send messages ─────────────────────────────────────────── */

async function testKeys() {
  const teams = await generateKeyPair("RS256");
  const webchat = await generateKeyPair("RS256");
  const stranger = await generateKeyPair("RS256");
  const jwks = {
    keys: [
      { ...(await exportJWK(teams.publicKey)), kid: "teams", use: "sig", endorsements: ["msteams"] },
      { ...(await exportJWK(webchat.publicKey)), kid: "webchat", use: "sig", endorsements: ["webchat"] },
    ],
  };
  return { teams, webchat, stranger, jwks };
}
type Keys = Awaited<ReturnType<typeof testKeys>>;

type TokenChanges = {
  issuer?: string;
  audience?: string;
  serviceurl?: string;
  expiresIn?: number;
  signer?: "teams" | "webchat" | "stranger";
  kid?: string;
};
async function bearer(keys: Keys, changes: TokenChanges = {}): Promise<string> {
  const now = Math.floor(Date.now() / 1000);
  const signer = changes.signer ?? "teams";
  const token = await new SignJWT({ serviceurl: changes.serviceurl ?? SERVICE_URL })
    .setProtectedHeader({ alg: "RS256", kid: changes.kid ?? signer })
    .setIssuer(changes.issuer ?? ISSUER)
    .setAudience(changes.audience ?? BOT)
    .setExpirationTime(now + (changes.expiresIn ?? 600))
    .sign(keys[signer].privateKey);
  return `Bearer ${token}`;
}

const message = (text: string, changes: object = {}) => ({
  type: "message",
  text,
  channelId: "msteams",
  serviceUrl: SERVICE_URL,
  channelData: { tenant: { id: TENANT } },
  conversation: { id: CONVERSATION, conversationType: "personal", tenantId: TENANT },
  from: { id: "29:test-user", name: NAME, aadObjectId: USER },
  recipient: { id: "28:test-bot" },
  ...changes,
});

async function checkValidation(keys: Keys) {
  const keySet = createLocalJWKSet(keys.jwks);
  const validate = (header: string | null, activity = message(QUESTION)) =>
    validateTeamsRequest(header, activity, keySet);

  await check("a correct token is accepted", async () => {
    assert.deepEqual(await validate(await bearer(keys)), { ok: true });
  });
  await check("the tenant may be in the conversation only", async () => {
    const activity = message(QUESTION, { channelData: undefined });
    assert.deepEqual(await validate(await bearer(keys), activity), { ok: true });
  });

  // Every case differs from the accepted one in exactly one point.
  const refused: [name: string, reason: RegExp, token: TokenChanges | null, activity?: object][] = [
    ["a missing token", /bearer/, null],
    ["a wrong key", /^ERR_JWS_SIGNATURE_VERIFICATION_FAILED$/, { signer: "stranger", kid: "teams" }],
    ["an unknown key", /^ERR_JWKS_NO_MATCHING_KEY$/, { signer: "stranger" }],
    ["a wrong audience", /^ERR_JWT_CLAIM_VALIDATION_FAILED aud$/, { audience: OTHER }],
    ["a wrong issuer", /^ERR_JWT_CLAIM_VALIDATION_FAILED iss$/, { issuer: "https://issuer.example" }],
    ["an expired token", /^ERR_JWT_EXPIRED exp$/, { expiresIn: -600 }],
    ["a token for another serviceUrl", /serviceUrl/, { serviceurl: "https://other.example/" }],
    ["another serviceUrl in the activity", /serviceUrl/, {}, { serviceUrl: "https://other.example/" }],
    ["a missing serviceUrl", /serviceUrl/, {}, { serviceUrl: undefined }],
    ["a wrong channel", /channel/, {}, { channelId: "webchat" }],
    ["a missing channel", /channel/, {}, { channelId: undefined }],
    ["a signing key of another channel", /channel/, { signer: "webchat" }],
    ["a wrong tenant", /tenant/, {}, { channelData: { tenant: { id: OTHER } } }],
    [
      "a wrong tenant in the conversation",
      /tenant/,
      {},
      { conversation: { id: CONVERSATION, conversationType: "personal", tenantId: OTHER } },
    ],
    [
      "a missing tenant",
      /tenant/,
      {},
      { channelData: {}, conversation: { id: CONVERSATION, conversationType: "personal" } },
    ],
  ];
  for (const [name, reason, token, changes] of refused) {
    await check(`${name} is refused`, async () => {
      const header = token && (await bearer(keys, token));
      const verdict = await validate(header, message(QUESTION, changes));
      assert.equal(verdict.ok, false);
      assert.match(verdict.ok ? "" : verdict.reason, reason);
    });
  }
}

/* ── sign-in of the bot ────────────────────────────────────────────── */

const identityScopes: string[] = [];
const signIns: { tenantId?: string; scope: string; assertion?: string }[] = [];
/** Who asked for each token. A credential keeps its token, so only a new one gets a new token. */
const credentials: unknown[] = [];
let entraError: Error | null = null;
/** The results of the next sign-ins: null is a token, "late" one after 300 ms. After them, entraError counts. */
const entraTurns: (Error | "late" | null)[] = [];

/** Replaces only the calls to Microsoft Entra ID and to the identity endpoint. */
function fakeEntra() {
  const token = (value: string) => ({ token: value, expiresOnTimestamp: Date.now() + 3_600_000 });
  ManagedIdentityCredential.prototype.getToken = async (scope) => {
    identityScopes.push(String(scope));
    return token("identity-token");
  };
  ClientAssertionCredential.prototype.getToken = async function (scope) {
    const { tenantId, getAssertion } = this as unknown as {
      tenantId: string;
      getAssertion: () => Promise<string>;
    };
    credentials.push(this);
    signIns.push({ tenantId, scope: String(scope), assertion: await getAssertion() });
    const error = entraTurns.length > 0 ? entraTurns.shift() : entraError;
    if (error === "late") await sleep(300);
    else if (error) throw error;
    return token("bot-token");
  };
  ClientSecretCredential.prototype.getToken = async (scope) => {
    signIns.push({ scope: String(scope) });
    return token("secret-token");
  };
}

/** What the credential throws when Entra ID refuses: the text names tenant and identity. */
const refusal = () => {
  const text = `Description: AADSTS700213: No matching record for subject '${USER}' in '${TENANT}'`;
  const cause = Object.assign(new Error(`invalid_client: ${text}`), {
    name: "ServerError",
    errorCode: "invalid_client",
    status: 401,
  });
  return Object.assign(new Error(cause.message, { cause }), { name: "AuthenticationRequiredError" });
};

async function atTime<T>(offsetMs: number, run: () => Promise<T>): Promise<T> {
  const realNow = Date.now;
  Date.now = () => realNow() + offsetMs;
  try {
    return await run();
  } finally {
    Date.now = realNow;
  }
}

async function checkSignIn() {
  await check("the bot is configured with an identity or a secret", () => {
    assert.equal(botConfigured(), true, "identity");
    delete process.env.AZURE_CLIENT_ID;
    assert.equal(botConfigured(), false, "neither");
    process.env.BOT_CLIENT_SECRET = "test-secret";
    assert.equal(botConfigured(), true, "secret");
    delete process.env.BOT_CLIENT_SECRET;
    process.env.AZURE_CLIENT_ID = OTHER;
    delete process.env.BOT_TENANT_ID;
    assert.equal(botConfigured(), false, "no tenant");
    process.env.BOT_TENANT_ID = TENANT;
  });

  await check("a refused sign-in names its codes but no ID, and the next request asks again", async () => {
    entraTurns.push(refusal());
    const attempt = () => quietly(() => connectorToken().catch((e: Error) => e.message));
    const reason = await attempt();
    for (const code of [/401/, /invalid_client/, /AADSTS700213/]) assert.match(reason, code);
    assert.ok(!reason.includes(TENANT) && !reason.includes(USER), "the reason names an ID");
    assert.equal(await attempt(), "bot-token");
  });

  await check("the token of the managed identity signs the bot in", async () => {
    signIns.length = 0;
    identityScopes.length = 0;
    const tokens = await Promise.all([connectorToken(), connectorToken()]);
    assert.deepEqual(tokens, ["bot-token", "bot-token"]);
    assert.deepEqual(identityScopes, ["api://AzureADTokenExchange/.default"]);
    assert.deepEqual(signIns, [
      {
        tenantId: TENANT,
        scope: "https://api.botframework.com/.default",
        assertion: "identity-token",
      },
    ]);
  });

  await check("a client secret is used only when it is set", async () => {
    process.env.BOT_CLIENT_SECRET = "test-secret";
    try {
      const file = load.resolve("../../src/lib/teams/token");
      const loaded = load.cache[file];
      delete load.cache[file];
      const fresh = load(file) as typeof import("../../src/lib/teams/token");
      load.cache[file] = loaded;
      assert.equal(await fresh.connectorToken(), "secret-token");
    } finally {
      delete process.env.BOT_CLIENT_SECRET;
    }
  });
}

/* ── one run, one final message ────────────────────────────────────── */

type Part = TextStreamPart<ToolSet>;
const part = (value: object) => value as Part;
const text = (value: string) => part({ type: "text-delta", id: "1", text: value });
const finish = (finishReason: string) => part({ type: "finish", finishReason });
async function* streamOf(...parts: (Part | Error)[]) {
  for (const next of parts) {
    if (next instanceof Error) throw next;
    yield next;
  }
}

type Outcome = { updates: string[]; finals: string[]; stored: string[] };
async function run(
  stream: AsyncIterable<Part>,
  options: { failedFinals?: number; storeFails?: boolean; onUpdate?: () => void } = {},
): Promise<Outcome> {
  const outcome: Outcome = { updates: [], finals: [], stored: [] };
  let failedFinals = options.failedFinals ?? 0;
  const streamer = {
    update: async (value: string) => {
      outcome.updates.push(value);
      options.onUpdate?.();
    },
    finish: async (value: string) => {
      if (failedFinals-- > 0) throw new Error("sendActivity failed (413)");
      outcome.finals.push(value);
    },
  };
  const store = async (value: string) => {
    if (options.storeFails) throw new Error("not stored");
    outcome.stored.push(value);
  };
  await quietly(() => runAnswer(stream, streamer, store).catch(() => {}));
  return outcome;
}

async function checkRun() {
  await check("a finished answer is sent once and stored", async () => {
    const { updates, finals, stored } = await run(streamOf(text("Two "), text("surveys"), finish("stop")));
    assert.deepEqual(updates, ["Two ", "Two surveys"]);
    assert.deepEqual(finals, ["Two surveys"]);
    assert.deepEqual(stored, ["Two surveys"]);
  });
  await check("a chart block is not sent", async () => {
    const { finals } = await run(streamOf(text("See:\n```chart\n{}\n```"), finish("stop")));
    assert.equal(finals.length, 1);
    assert.doesNotMatch(finals[0], /```/);
  });

  const failed: [name: string, stream: () => AsyncIterable<Part>, sentence: string][] = [
    ["an abort part gives the timeout sentence", () => streamOf(part({ type: "abort" })), TIMEOUT_TEXT],
    [
      "a cost-limit error object gives the cost sentence",
      () => streamOf(part({ type: "error", error: COST_ERROR })),
      COST_TEXT,
    ],
    [
      "a daily-limit error gives its sentence",
      () => streamOf(part({ type: "error", error: Object.assign(new Error(), { kind: "daily-limit" }) })),
      userMessageFor({ kind: "daily-limit" }),
    ],
    [
      "a broken stream gives the general sentence",
      () => streamOf(new Error("secret-detail")),
      userMessageFor(new Error()),
    ],
    ["an answer without a finish part gives a sentence", () => streamOf(), finishMessage(undefined) ?? ""],
    ...["length", "content-filter", "tool-calls", "error", "other"].map(
      (reason): [string, () => AsyncIterable<Part>, string] => [
        `finish reason ${reason} gives its sentence`,
        () => streamOf(finish(reason)),
        finishMessage(reason) ?? "",
      ],
    ),
  ];
  for (const [name, stream, sentence] of failed) {
    await check(`${name}, nothing is stored`, async () => {
      const bare = await run(stream());
      assert.deepEqual(bare.finals, [sentence]);
      assert.deepEqual(bare.stored, []);
      // Teams refuses a final text that does not contain the streamed text.
      const partial = await run(
        (async function* () {
          yield text("Half an ");
          yield* stream();
        })(),
      );
      assert.deepEqual(partial.finals, [`Half an \n\n${sentence}`]);
      assert.deepEqual(partial.stored, []);
    });
  }

  await check("an answer without text is one clear sentence and is not stored", async () => {
    for (const parts of [[], [text(" \n")]]) {
      const { finals, stored } = await run(streamOf(...parts, finish("stop")));
      assert.equal(finals.length, 1);
      assert.match(finals[0], ONE_SENTENCE);
      assert.deepEqual(stored, []);
    }
  });
  await check("a failed store does not send a second message", async () => {
    const { finals } = await run(streamOf(text("Answer"), finish("stop")), { storeFails: true });
    assert.deepEqual(finals, ["Answer"]);
  });
  await check("an answer that cannot be sent is replaced by a short sentence", async () => {
    const { finals, stored } = await run(streamOf(text("Answer"), finish("stop")), { failedFinals: 1 });
    assert.deepEqual(finals, [userMessageFor(new Error())]);
    assert.deepEqual(stored, []);
  });
  await check("a time limit in the real SDK stream gives the timeout sentence", async () => {
    const limit = new AbortController();
    const model = new MockLanguageModelV4({
      doStream: async ({ abortSignal }) => ({
        stream: new ReadableStream({
          start(controller) {
            controller.enqueue({ type: "stream-start", warnings: [] });
            controller.enqueue({ type: "text-start", id: "1" });
            controller.enqueue({ type: "text-delta", id: "1", delta: "Half" });
            abortSignal?.addEventListener("abort", () => controller.error(abortSignal.reason));
          },
        }),
      }),
    });
    const { fullStream } = streamText({ model, prompt: QUESTION, abortSignal: limit.signal });
    const { finals, stored } = await run(fullStream as AsyncIterable<Part>, {
      onUpdate: () => limit.abort(new DOMException("timed out", "TimeoutError")),
    });
    assert.deepEqual(finals, [`Half\n\n${TIMEOUT_TEXT}`]);
    assert.deepEqual(stored, []);
  });
}

/* ── the endpoint ──────────────────────────────────────────────────── */

const load = createRequire(__filename);
function fakeModule(path: string, exports: object) {
  const file = load.resolve(path);
  const fake = new Module(file);
  fake.exports = exports;
  fake.loaded = true;
  load.cache[file] = fake;
}

type Post = {
  url: string;
  authorization: string | null;
  type: string;
  text?: string;
  entities?: { streamType: string }[];
};
const posts: Post[] = [];
type Reply = Response | Promise<Response> | null;
const accept = (): Reply => null;
/** What the Bot Connector answers instead of its usual reply. An error is a broken connection. */
type Answer = (post: Post, signal?: AbortSignal | null) => Reply;
let connectorReply: Answer = accept;
/** Bot Framework keys and the Bot Connector. Every other address is an error. */
function fakeNetwork(keys: Keys) {
  globalThis.fetch = async (input, init) => {
    const url = input instanceof Request ? input.url : String(input);
    if (url.endsWith("/.well-known/openidconfiguration")) return Response.json({ jwks_uri: KEYS_URL });
    if (url === KEYS_URL) return Response.json(keys.jwks);
    if (!url.startsWith(SERVICE_URL)) throw new Error("unexpected request");
    const body = JSON.parse(String(init?.body)) as Pick<Post, "type" | "text" | "entities">;
    const post = { url, authorization: new Headers(init?.headers).get("authorization"), ...body };
    posts.push(post);
    return connectorReply(post, init?.signal) ?? Response.json({ id: "stream-1" });
  };
}

/** The waits that the code under test asked for, in milliseconds. They end at once. */
const waits: number[] = [];
async function withoutWaiting<T>(run: () => Promise<T>): Promise<T> {
  const real = globalThis.setTimeout;
  const atOnce = (done: () => void, ms = 0) => {
    waits.push(ms);
    return real(done, 0);
  };
  Object.assign(globalThis, { setTimeout: atOnce });
  try {
    return await run();
  } finally {
    globalThis.setTimeout = real;
  }
}

async function checkEndpoint(keys: Keys) {
  const tasks: (() => Promise<void>)[] = [];
  fakeModule("next/server", {
    ...load("next/server"),
    after: (task: () => Promise<void>) => void tasks.push(task),
  });

  const agentUsers: (string | undefined)[] = [];
  let agentSignal: AbortSignal | undefined;
  const fullAnswer = (): AsyncIterable<Part> => streamOf(text("Answer"), finish("stop"));
  let agentStream = fullAnswer;
  let buildError: unknown = null;
  let agentMessages: unknown;
  fakeModule("../../src/lib/agent/agent", {
    buildAgent: (_surface: string, userKey?: string) => {
      agentUsers.push(userKey);
      if (buildError) throw buildError;
      return {
        stream: async (options: { abortSignal?: AbortSignal; messages: unknown }) => {
          agentSignal = options.abortSignal;
          agentMessages = options.messages;
          return { fullStream: agentStream() };
        },
      };
    },
  });

  const stored: { role: string; text: string; at: number }[] = [];
  const earlier = [
    { role: "user", text: "Which surveys are open?", surface: "teams", at: 1 },
    { role: "assistant", text: "Two surveys.", surface: "teams", at: 2 },
  ];
  const loadedFrom: string[] = [];
  const storedIn: string[] = [];
  let webId: string | null = "web-id";
  let pairingFails = false;
  const pairedWith = new Map<string, string>();
  const { toModelMessages } = load("../../src/lib/agent/memory") as typeof import("../../src/lib/agent/memory");
  fakeModule("../../src/lib/agent/memory", {
    loadThread: async (key: string) => {
      loadedFrom.push(key);
      return earlier;
    },
    appendThread: async (key: string, messages: typeof stored) => {
      storedIn.push(key);
      stored.push(...messages);
    },
    toModelMessages,
    resolveTeamsThreadKey: async (userId: string) =>
      pairedWith.has(userId) ? `web-${pairedWith.get(userId)}` : "teams-thread",
    resolvePairCode: async () => webId,
    savePairing: async (userId: string, id: string) => {
      if (pairingFails) throw new Error("not stored");
      pairedWith.set(userId, id);
    },
  });

  const limits = new Map<AbortSignal, number>();
  const realTimeout = AbortSignal.timeout.bind(AbortSignal);
  AbortSignal.timeout = (ms) => {
    const signal = realTimeout(ms);
    limits.set(signal, ms);
    return signal;
  };

  const route = load("../../src/app/api/messages/route") as typeof import("../../src/app/api/messages/route");
  const post = (body: string, authorization?: string) =>
    quietly(() =>
      route.POST(
        new Request("https://demo.example/api/messages", {
          method: "POST",
          headers: authorization ? { authorization } : {},
          body,
        }),
      ),
    );
  /** Sends one signed activity and runs the background work as the server would. */
  async function send(activity: object) {
    posts.length = tasks.length = stored.length = loadedFrom.length = storedIn.length = waits.length = 0;
    const response = await post(JSON.stringify(activity), await bearer(keys));
    const sentBefore = posts.length;
    const scheduled = tasks.length;
    await quietly(() =>
      withoutWaiting(async () => {
        for (const task of tasks.splice(0)) await task();
      }),
    );
    const finals = posts.filter((p) => p.type === "message").map((p) => p.text ?? "");
    return { status: response.status, body: await response.text(), sentBefore, scheduled, finals };
  }

  await check("GET shows whether the bot can sign in", async () => {
    const get = async (offsetMs = 0) => {
      const { endpoint, ...rest } = await (await quietly(() => atTime(offsetMs, async () => route.GET()))).json();
      assert.equal(typeof endpoint, "string");
      return rest;
    };
    assert.deepEqual(await get(), { configured: true, outboundAuth: "ok" });
    entraError = refusal();
    assert.deepEqual(await get(), { configured: true, outboundAuth: "failed" });
    entraError = null;
    assert.deepEqual(await get(61_000), { configured: true, outboundAuth: "ok" });
    delete process.env.AZURE_CLIENT_ID;
    assert.deepEqual(await get(), { configured: false, outboundAuth: "not-configured" });
    assert.equal((await post(JSON.stringify(message(QUESTION)))).status, 503);
    process.env.AZURE_CLIENT_ID = OTHER;
  });
  await check("GET repeats a failed sign-in for 60 seconds with one log line, messages do not wait", async () => {
    const state = async () => (await (await route.GET()).json()).outboundAuth;
    entraError = refusal();
    signIns.length = 0;
    const first = logs.length;
    const states = await quietly(async () => [
      ...(await Promise.all([state(), state()])),
      await atTime(59_000, state),
    ]);
    entraError = null;
    assert.deepEqual(states, ["failed", "failed", "failed"]);
    assert.deepEqual([signIns.length, logs.length - first], [1, 1], "sign-ins and log lines");
    assert.equal(await quietly(state), "failed");
    assert.equal((await send(message(""))).finals.length, 1);
    assert.equal(await quietly(state), "ok", "after a message got a token");
  });
  await check("POST refuses invalid JSON with 400", async () => {
    for (const body of ["{", "null", "1"]) assert.equal((await post(body)).status, 400, body);
  });
  await check("POST refuses a missing or wrong token with 401 and no reason", async () => {
    const wrong = await bearer(keys, { audience: OTHER });
    for (const header of [undefined, "Bearer self-made", wrong]) {
      const response = await post(JSON.stringify(message(QUESTION)), header);
      assert.equal(response.status, 401);
      assert.equal(await response.text(), "unauthorized");
    }
    assert.equal(tasks.length, 0, "background work");
  });
  await check("a body of more than 256 KB is refused before the token is checked", async () => {
    const padded = (size: number) => JSON.stringify(message(QUESTION)).padEnd(size);
    assert.equal((await post(padded(256 * 1024))).status, 401, "exactly the limit");
    const response = await post(padded(256 * 1024 + 1));
    assert.equal(response.status, 413);
    assert.match((await response.json()).error, ONE_SENTENCE);
  });
  await check("a token cannot write its own lines into the log", async () => {
    const encode = (value: object) => Buffer.from(JSON.stringify(value)).toString("base64url");
    const crit = ['x\n{"event":"answer","user":"forged"}\n'];
    const token = `${encode({ alg: "RS256", kid: "teams", crit })}.${encode({})}.${encode({})}`;
    const first = logs.length;
    assert.equal((await post(JSON.stringify(message(QUESTION)), `Bearer ${token}`)).status, 401);
    assert.deepEqual(logs.slice(first), ["teams request refused: ERR_JOSE_NOT_SUPPORTED"]);
  });
  await check("a question is acknowledged first and answered once", async () => {
    const result = await send(message(QUESTION));
    assert.deepEqual(result, { status: 200, body: "", sentBefore: 0, scheduled: 1, finals: ["Answer"] });
    assert.ok(posts.every((p) => p.authorization === "Bearer bot-token"));
    assert.deepEqual(stored.map((m) => [m.role, m.text]), [["user", QUESTION], ["assistant", "Answer"]]);
    assert.deepEqual(agentUsers.splice(0), [userTag(USER)]);
    assert.equal(agentSignal && limits.get(agentSignal), 110_000);
  });
  await check("the stored messages come before the new question", async () => {
    await send(message(QUESTION));
    assert.deepEqual(agentMessages, [
      { role: "user", content: "Which surveys are open?" },
      { role: "assistant", content: "Two surveys." },
      { role: "user", content: QUESTION },
    ]);
  });
  await check("loading and storing use the resolved thread", async () => {
    await send(message(QUESTION));
    assert.deepEqual({ loadedFrom, storedIn }, { loadedFrom: ["teams-thread"], storedIn: ["teams-thread"] });
  });
  await check("question and answer are stored with the time of the question", async () => {
    const realNow = Date.now;
    const now = realNow();
    Date.now = () => now;
    agentStream = async function* () {
      yield text("Answer");
      Date.now = () => now + 60_000;
      yield finish("stop");
    };
    try {
      await send(message(QUESTION));
    } finally {
      Date.now = realNow;
      agentStream = fullAnswer;
    }
    assert.deepEqual(stored.map(({ at }) => at - now), [0, 0]);
  });
  await check("a refusal by Teams is logged with its status and code only", async () => {
    const details = `User ${USER} is not in ${TENANT}`;
    const error = { code: "BotNotInConversationRoster\n{}", message: details };
    connectorReply = () => Response.json({ error }, { status: 403 });
    const first = logs.length;
    await send(message(QUESTION));
    connectorReply = accept;
    const lines = logs.slice(first).filter((line) => !line.startsWith("{"));
    assert.ok(lines.length > 0, "nothing was logged");
    for (const line of lines) {
      assert.ok(!line.includes(USER) && !line.includes(TENANT), "a log line has an ID of the reply");
      assert.match(line, /sendActivity failed \(403 BotNotInConversationRoster\)/);
    }
  });
  await check("a run that fails before the stream starts gives the same error reply", async () => {
    buildError = COST_ERROR;
    const { finals } = await send(message(QUESTION));
    buildError = null;
    assert.deepEqual(finals, [COST_TEXT]);
    assert.deepEqual(stored, []);
  });
  await check("a run that is stopped halfway gives one final message", async () => {
    agentStream = () => streamOf(text("Half"), part({ type: "abort" }));
    const { finals } = await send(message(QUESTION));
    agentStream = fullAnswer;
    assert.deepEqual(finals, [`Half\n\n${TIMEOUT_TEXT}`]);
    assert.deepEqual(stored, []);
  });
  await check("the user hears whether the pairing was saved", async () => {
    const linked = await send(message("pair ABC234"));
    assert.equal(linked.finals.length, 1);
    assert.match(linked.finals[0], /Linked/);
    assert.match(linked.finals[0], /the browser with this code can now see this chat/);
    assert.match(linked.finals[0], /choose \*\*Pair with Teams\*\* in your own browser and send me that code/);
    pairingFails = true;
    const failedPairing = await send(message("pair ABC234"));
    assert.equal(failedPairing.finals.length, 1);
    assert.match(failedPairing.finals[0], /could not be saved/);
    webId = null;
    const expired = await send(message("pair ABC234"));
    assert.equal(expired.finals.length, 1);
    assert.match(expired.finals[0], /isn't valid anymore/);
  });
  await check("after a second pairing the first browser gets nothing new", async () => {
    pairingFails = false;
    for (webId of ["first", "second"]) {
      await send(message("pair ABC234"));
      await send(message(QUESTION));
      assert.deepEqual({ loadedFrom, storedIn }, { loadedFrom: [`web-${webId}`], storedIn: [`web-${webId}`] });
    }
  });
  let chats = 0;
  /** "Add" in a new chat, because the bot greets once if Teams reports it twice. */
  const added = (changes: object = { type: "conversationUpdate", membersAdded: [{ id: "28:test-bot" }] }) =>
    message("", { conversation: { id: `${CONVERSATION}-${++chats}`, conversationType: "personal" }, ...changes });
  const installed = { type: "installationUpdate", action: "add" };
  await check("the bot greets once when it is added", async () => {
    const { status, scheduled, finals } = await send(added());
    assert.deepEqual([status, scheduled, finals.length], [200, 1, 1]);
    assert.match(finals[0], /Insight Assistant/);
  });
  await check("the bot greets once for each time it is added, whichever event reports it", async () => {
    const update = added();
    const install = { ...update, membersAdded: undefined, ...installed };
    for (const [offsetMs, first, second] of [[0, install, update], [11_000, update, install]] as const) {
      const greetings = await atTime(offsetMs, async () => [await send(first), await send(second)]);
      assert.deepEqual(greetings.map(({ status, finals }) => [status, finals.length]), [[200, 1], [200, 0]]);
    }
    for (const action of ["remove", "upgrade"]) {
      assert.deepEqual((await send(added({ ...installed, action }))).finals, [], action);
    }
  });

  /** Reports one "Add" twice. The second event comes offsetMs later, while Teams handles the first try of the text. */
  async function addedTwice(offsetMs: number, ...replies: Answer[]) {
    const first = added();
    const realNow = Date.now;
    let second: Promise<void> | undefined;
    connectorReply = async (sentText, signal) => {
      const reply = replies.shift();
      if (!second) {
        const token = await bearer(keys);
        Date.now = () => realNow() + offsetMs;
        await post(JSON.stringify({ ...first, membersAdded: undefined, ...installed }), token);
        second = Promise.all(tasks.splice(0).map((task) => task())).then(() => {});
      }
      return (await reply?.(sentText, signal)) ?? Response.json({ id: "message-1" });
    };
    try {
      await quietly(() =>
        withoutWaiting(async () => {
          await send(first);
          await second;
        }),
      );
    } finally {
      Date.now = realNow;
      connectorReply = accept;
    }
    return posts.length;
  }
  await check("a second event during the first try greets only if the first text fails for good", async () => {
    const refusedText: Answer = () => Response.json({}, { status: 400 });
    const later: Answer = () => Response.json({}, { status: 503 });
    assert.equal(await addedTwice(0), 1, "the first text arrives");
    assert.equal(await addedTwice(0, later, later), 3, "the first text arrives at its third try");
    assert.equal(await addedTwice(12_000, later), 2, "the first text arrives late");
    assert.equal(await addedTwice(0, refusedText), 2, "the first text is refused");
    assert.equal(await addedTwice(0, later, later, later, later, later), 6, "both texts need new tries");
  });
  await check("a second event after a failed welcome text greets, a third one does not", async () => {
    const event = added();
    connectorReply = () => Response.json({}, { status: 400 });
    await send(event);
    connectorReply = accept;
    assert.deepEqual([(await send(event)).finals.length, (await send(event)).finals.length], [1, 0]);
  });

  let users = 0;
  /** A question of a new user, so that the limit per user does not count it. */
  const question = () => message(QUESTION, { from: { id: `29:user-${++users}`, name: NAME } });
  const refusedWith = (status: number, headers?: HeadersInit) => () =>
    Response.json({ error: { code: "Test" } }, { status, headers });
  const broken = () => {
    throw new TypeError("fetch failed");
  };
  /** Gives the replies one after the other to the posts that match, then the usual reply. */
  const inTurn = (matches: (post: Post) => boolean, ...replies: Answer[]): Answer => {
    return (post, signal) => (matches(post) ? (replies.shift()?.(post, signal) ?? null) : null);
  };
  /** The time limits that ended a request without an answer, in milliseconds. */
  const ended: number[] = [];
  const silent: Answer = (_post, signal) => {
    const limit = signal && limits.get(signal);
    if (!limit) throw new Error("this request would wait without a time limit");
    ended.push(limit);
    throw new DOMException("timed out", "TimeoutError");
  };
  /** The posts in short: "typing", "message", or the stream type for a part of a stream. */
  const sent = () => posts.map((p) => p.entities?.[0].streamType ?? p.type);
  const isMessage = (post: Post) => post.type === "message";
  const isFinal = (post: Post) => post.entities?.[0].streamType === "final";

  const momentary: [name: string, reply: () => Reply][] = [
    ...[401, 403, 412, 429, 502, 503, 504].map((status): [string, () => Reply] => [
      `a message refused with ${status}`,
      refusedWith(status),
    ]),
    ["a message with a broken connection", broken],
  ];
  for (const [name, reply] of momentary) {
    await check(`${name} is sent again after 1, 2 and 4 seconds, then no more`, async () => {
      connectorReply = inTurn(isMessage, reply);
      await send(added());
      assert.deepEqual([sent(), waits], [["message", "message"], [1000]]);
      connectorReply = reply;
      await send(added());
      connectorReply = accept;
      assert.deepEqual([sent(), waits], [Array(4).fill("message"), [1000, 2000, 4000]]);
    });
  }
  await check("a message refused for good is not sent again", async () => {
    for (const status of [400, 404, 413, 500]) {
      connectorReply = refusedWith(status);
      await send(added());
      connectorReply = accept;
      assert.deepEqual(sent(), ["message"], String(status));
    }
  });
  await check("the wait is the one that Teams names, at most 10 seconds", async () => {
    const replies = ["3", "60", "soon"].map((value) => refusedWith(429, { "retry-after": value }));
    connectorReply = inTurn(isMessage, ...replies);
    await send(added());
    connectorReply = accept;
    assert.deepEqual(waits, [3000, 10_000, 4000]);
  });
  await check("only a 401 asks for a new token", async () => {
    for (const [status, different] of [[401, 2], [503, 1]]) {
      credentials.length = 0;
      connectorReply = inTurn(isMessage, refusedWith(status));
      await send(added());
      connectorReply = accept;
      assert.equal(new Set(credentials).size, different, String(status));
    }
  });
  await check("a failed sign-in counts like no reply, with one log line for each try", async () => {
    const run = async (activity: object, ...turns: (Error | null)[]) => {
      entraTurns.push(...turns);
      signIns.length = 0;
      const first = logs.length;
      await send(activity);
      return logs.slice(first).filter((line) => line.includes("connector token request failed")).length;
    };
    assert.equal(await run(added(), refusal()), 1);
    assert.deepEqual([sent(), waits], [["message"], [1000]]);
    entraError = refusal();
    const lines = await run(added());
    entraError = null;
    assert.deepEqual([lines, signIns.length, sent(), waits], [4, 4, [], [1000, 2000, 4000]]);
  });
  await check("a sign-in that fails for the typing sign or for a part does not stop the answer", async () => {
    for (const turns of [[refusal()], [null, refusal()], [refusal(), refusal(), refusal()]]) {
      entraTurns.push(...turns);
      const { finals } = await send(question());
      assert.deepEqual([finals, entraTurns.length], [["Answer"], 0]);
      assert.equal(stored.length, 2, "stored messages");
    }
  });
  await check("a part of a growing answer asks for a token only once", async () => {
    entraTurns.push(null, refusal());
    signIns.length = 0;
    await send(question());
    assert.deepEqual([sent(), signIns.length, waits], [["typing", "message"], 3, []]);
  });
  await check("a sign-in without an answer counts as failed after 15 seconds and does not hold up the answer", async () => {
    // The credential does not get the limit, so only the waiting itself can end. Here it ends after 20 ms.
    const recorded = AbortSignal.timeout;
    AbortSignal.timeout = (ms) => recorded(ms === 15_000 ? 20 : ms);
    const run = async (activity: object, ...turns: "late"[]) => {
      entraTurns.push(...turns);
      const first = logs.length;
      const { finals } = await send(activity);
      const ends = logs.slice(first).filter((line) => /token request failed \(TimeoutError/.test(line));
      return { finals, ends: ends.length, waits: [...waits] };
    };
    try {
      // The typing sign and the first part share one sign-in, the final message asks again.
      assert.deepEqual(await run(question(), "late"), { finals: ["Answer"], ends: 2, waits: [] });
      const { finals, ...tries } = await run(added(), "late", "late");
      assert.deepEqual([finals.length, tries], [1, { ends: 2, waits: [1000, 2000] }]);
    } finally {
      AbortSignal.timeout = recorded;
    }
  });
  await check("after a 401 the old credential stays until a new one has a token", async () => {
    connectorReply = inTurn(isMessage, refusedWith(401));
    credentials.length = 0;
    entraTurns.push(null, refusal());
    await send(added());
    const [old, failed, renewed] = credentials;
    assert.deepEqual([sent(), waits], [["message", "message"], [1000, 2000]]);
    assert.equal(new Set([old, failed, renewed]).size, 3, "each try after the 401 asks with a new credential");
    connectorReply = inTurn(isMessage, refusedWith(401));
    entraTurns.push(null, refusal(), refusal(), refusal());
    await send(added());
    connectorReply = accept;
    credentials.length = 0;
    await send(added());
    assert.ok(credentials.length === 1 && credentials[0] === renewed, "the last one that had a token");
  });
  await check("a refused part of a growing answer is not sent again", async () => {
    connectorReply = inTurn((p) => p.entities?.[0].streamType === "streaming", refusedWith(503));
    await send(question());
    connectorReply = accept;
    assert.deepEqual(sent(), ["typing", "streaming", "message"]);
  });
  await check("the end of a stream is sent again, but after a 403 the answer is a normal message", async () => {
    connectorReply = inTurn(isMessage, refusedWith(503));
    await send(question());
    assert.deepEqual(sent(), ["typing", "streaming", "final", "final"]);
    connectorReply = inTurn(isMessage, refusedWith(403), refusedWith(403));
    const { finals } = await send(question());
    connectorReply = accept;
    assert.deepEqual(sent(), ["typing", "streaming", "final", "message", "message"]);
    assert.deepEqual(finals, ["Answer", "Answer", "Answer"]);
  });
  await check("an end of a stream that arrived although its reply was lost is not shown twice", async () => {
    const completed = { message: "Content stream is not allowed on an already completed streamed message" };
    const error = { code: "ContentStreamNotAllowed", ...completed };
    connectorReply = inTurn(isFinal, refusedWith(504), () => Response.json({ error }, { status: 403 }));
    await send(question());
    connectorReply = accept;
    assert.deepEqual(sent(), ["typing", "streaming", "final", "final"]);
    assert.equal(stored.length, 2, "stored messages");
  });
  await check("a request without an answer ends after 15 seconds, and the answer still arrives", async () => {
    const isPart = (post: Post) => post.entities?.[0].streamType === "streaming";
    const cases: [matches: (post: Post) => boolean, posts: string[]][] = [
      [isPart, ["typing", "streaming", "message"]],
      [isFinal, ["typing", "streaming", "final", "final"]],
      [(post) => post.type === "typing" && !post.entities, ["typing", "streaming", "final"]],
    ];
    for (const [matches, expected] of cases) {
      ended.length = 0;
      connectorReply = inTurn(matches, silent);
      const { finals } = await send(question());
      connectorReply = accept;
      assert.deepEqual([sent(), ended, finals.at(-1)], [expected, [15_000], "Answer"]);
    }
  });
  await check("text that came in during a slow part does not cause one more part for each word", async () => {
    const realNow = Date.now;
    let slowParts = 0;
    agentStream = () => streamOf(text("One "), text("two "), text("three"), finish("stop"));
    connectorReply = (post) => {
      if (post.entities?.[0].streamType !== "streaming") return null;
      const late = ++slowParts * 15_000;
      Date.now = () => realNow() + late;
      return null;
    };
    try {
      await send(question());
    } finally {
      Date.now = realNow;
      agentStream = fullAnswer;
      connectorReply = accept;
    }
    assert.deepEqual(sent(), ["typing", "streaming", "final"]);
  });
  await check("a typing sign comes first, and the answer does not depend on it", async () => {
    await send(question());
    const { url, authorization, ...sign } = posts[0];
    assert.deepEqual([url, authorization], [posts[1].url, "Bearer bot-token"]);
    assert.deepEqual(sign, { type: "typing" });
    const first = logs.length;
    connectorReply = inTurn((p) => p.type === "typing" && !p.entities, refusedWith(503));
    const refused = await send(question());
    assert.deepEqual([sent(), refused.finals], [["typing", "streaming", "final"], ["Answer"]]);
    assert.ok(logs.slice(first).some((line) => /typing.*sendActivity failed \(503 Test\)/.test(line)), "no log line");
    connectorReply = inTurn((p) => p.type === "typing" && !p.entities, () => new Promise(() => {}));
    const unanswered = await send(question());
    connectorReply = accept;
    assert.deepEqual(unanswered.finals, ["Answer"]);
  });
  await check("the final text contains every part before it, and no part is empty", async () => {
    agentStream = () => streamOf(text("\n"), text("Two \n"), text("surveys\n"), finish("stop"));
    await send(question());
    agentStream = fullAnswer;
    assert.deepEqual(posts.slice(1).map((p) => p.text), ["Two", "Two \nsurveys"]);
  });
  await check("the log has one line for each accepted activity and each welcome text", async () => {
    const lines = async (activity: object) => {
      const first = logs.length;
      await send(activity);
      return logs.slice(first).filter((line) => line.startsWith("{")).map((line) => JSON.parse(line));
    };
    const accepted = (type: string, action?: string) => ({
      event: "activity",
      surface: "teams",
      type,
      ...(action && { action }),
    });
    const update = (changes: object) => message("", { type: "conversationUpdate", ...changes });
    const welcome = { event: "welcome", surface: "teams" };
    assert.deepEqual(await lines(question()), [accepted("message")]);
    assert.deepEqual(await lines(message("", { from: question().from })), [accepted("message"), welcome]);
    assert.deepEqual(await lines(added()), [accepted("conversationUpdate", "bot-added"), welcome]);
    const others = [{ id: "29:other" }];
    assert.deepEqual(await lines(update({ membersAdded: others })), [accepted("conversationUpdate", "member-added")]);
    assert.deepEqual(await lines(update({ membersRemoved: others })), [
      accepted("conversationUpdate", "member-removed"),
    ]);
    assert.deepEqual(await lines(update({})), [accepted("conversationUpdate", "other")]);
    assert.deepEqual(await lines(added(installed)), [accepted("installationUpdate", "add"), welcome]);
    connectorReply = refusedWith(403);
    const refused = await lines(added());
    connectorReply = accept;
    assert.deepEqual(refused, [accepted("conversationUpdate", "bot-added")], "a welcome text that was not sent");
  });
  await check("message 21 of one user is refused with a sentence, other users are not", async () => {
    const from = (aadObjectId: string) => message("", { from: { id: "29:other", name: NAME, aadObjectId } });
    const [welcome] = (await send(from(OTHER))).finals;
    assert.match(welcome, /Insight Assistant/);
    for (let i = 2; i <= 20; i++) assert.deepEqual((await send(from(OTHER))).finals, [welcome], `message ${i}`);
    const { finals } = await send(from(OTHER));
    assert.equal(finals.length, 1);
    assert.match(finals[0], /try again/);
    assert.deepEqual((await send(from(BOT))).finals, [welcome]);
  });
}

/* ── logs and leftovers ────────────────────────────────────────────── */

async function checkLeftovers() {
  await check("no log line has a name, an ID, a token or message text", () => {
    assert.ok(logs.length > 0, "nothing was logged");
    const secrets = [NAME, USER, OTHER, TENANT, BOT, CONVERSATION, QUESTION, "Half", "-token", "eyJ"];
    for (const line of logs) {
      for (const secret of secrets) assert.ok(!line.includes(secret), `found "${secret}" in: ${line}`);
    }
  });
  await check("the switch without token checks and the old host are gone", () => {
    const old = /TEAMS_SKIP[_]AUTH|wait[U]ntil|verce[l]/i;
    const files = [
      "src/app/api/messages/route.ts",
      ...["token", "validate", "connector", "run"].map((name) => `src/lib/teams/${name}.ts`),
      "scripts/checks/teams.check.ts",
    ];
    for (const file of files) assert.ok(!old.test(readFileSync(file, "utf8")), file);
    assert.ok(!existsSync("src/lib/teams/skip-auth.ts"), "skip-auth.ts exists");
  });
}

async function main() {
  delete process.env.BOT_CLIENT_SECRET;
  process.env.BOT_CLIENT_ID = BOT;
  process.env.BOT_TENANT_ID = TENANT;
  process.env.AZURE_CLIENT_ID = OTHER;
  const keys = await testKeys();
  fakeNetwork(keys);
  fakeEntra();
  await checkValidation(keys);
  await checkSignIn();
  await checkRun();
  await checkEndpoint(keys);
  await checkLeftovers();
}

// A promise that never settles would end the process early, so only the last line may set 0.
process.exitCode = 1;
main().then(
  () => {
    console.log(failures === 0 ? "\nAll checks passed." : `\n${failures} check(s) failed.`);
    process.exit(failures === 0 ? 0 : 1);
  },
  (e) => {
    console.error(e);
    process.exit(1);
  },
);
