/*
 * Checks for chat memory, pairing and the daily limit, without Azure: the real
 * storage SDK talks to a local server that answers like Blob Storage. Run with:
 *   pnpm exec tsx scripts/checks/storage.check.ts
 * Exits 1 when a check fails.
 */
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import http from "node:http";
import https from "node:https";
import type { AddressInfo } from "node:net";
import { text } from "node:stream/consumers";
import { mock } from "node:test";
import { setTimeout as sleep } from "node:timers/promises";
import { ManagedIdentityCredential } from "@azure/identity";
import { BlobServiceClient, RestError } from "@azure/storage-blob";
import { DailyLimitError, takeModelCall } from "../../src/lib/agent/budget";
import {
  appendThread,
  createPairCode,
  getPairInfoForWeb,
  loadThread,
  resolvePairCode,
  resolveTeamsThreadKey,
  savePairing,
  type StoredMsg,
} from "../../src/lib/agent/memory";
import { warmUp } from "../../src/lib/warm-up";

/* ── a local server with the rules and error codes of Blob Storage ─── */

const HOST = "check.blob.example";
const TOKEN = "check-token";

type Mode = "normal" | "down" | "forbidden" | "no-container" | "silent";
let mode: Mode = "normal";
/** Paths look like /agent-memory/chat/<hash>.json */
const files = new Map<string, { body: string; etag: string }>();
/** One entry per request, for example "PUT chat 412". */
let requests: string[] = [];
let etagCount = 0;
let losePutAnswer = false;
let refusePuts = 0;
/** So many writes are stored, but never answered. */
let silentPuts = 0;
/** Requests of these kinds get no access, for example "PUT rmap". */
let refusedKinds: string[] = [];

/** Holds requests of one kind back until `size` of them have arrived, so that they overlap for sure. */
let meeting: { method: string; size: number; go: (() => void)[] } | undefined;
async function meet(method: string | undefined) {
  if (meeting?.method !== method) return;
  const { size, go } = meeting!;
  await new Promise<void>((resolve) => {
    go.push(resolve);
    if (go.length < size) return;
    meeting = undefined;
    for (const next of go) next();
  });
}

const store = (path: string, value: unknown) => {
  const file = { body: JSON.stringify(value), etag: `"0x${++etagCount}"` };
  files.set(path, file);
  return file;
};

const server = http.createServer(async (req, res) => {
  const body = await text(req);
  const path = new URL(req.url ?? "/", "http://local").pathname;
  const kind = `${req.method} ${path.split("/")[2]}`;
  const send = (status: number, headers: http.OutgoingHttpHeaders = {}, content = "") => {
    requests.push(`${kind} ${status}`);
    res.writeHead(status, { "content-length": Buffer.byteLength(content), ...headers });
    res.end(content);
  };
  const refuse = (status: number, code: string) =>
    send(
      status,
      { "content-type": "application/xml", "x-ms-error-code": code },
      `<?xml version="1.0" encoding="utf-8"?><Error><Code>${code}</Code><Message>secret-detail</Message></Error>`,
    );

  if (mode === "silent") return void requests.push(`${kind} silent`);
  if (mode === "down") return refuse(503, "ServerBusy");
  if (mode === "forbidden" || refusedKinds.includes(kind)) return refuse(403, "AuthorizationPermissionMismatch");
  if (mode === "no-container") return refuse(404, "ContainerNotFound");
  if (req.headers.authorization !== `Bearer ${TOKEN}`) return refuse(401, "NoAuthenticationInformation");
  await meet(req.method);

  const file = files.get(path);
  const ifMatch = req.headers["if-match"];
  if (req.method === "GET") {
    if (!file) return refuse(404, "BlobNotFound");
    return send(200, { "content-type": "application/json", etag: file.etag }, file.body);
  }
  // Stricter than Azure: a change without a condition could overwrite a newer file.
  if (!ifMatch && req.headers["if-none-match"] !== "*") return refuse(400, "ConditionMissing");
  if (req.method === "DELETE") {
    if (!file) return refuse(404, "BlobNotFound");
    if (file.etag !== ifMatch) return refuse(412, "ConditionNotMet");
    files.delete(path);
    return send(202);
  }
  if (refusePuts > 0) {
    refusePuts--;
    return refuse(409, "BlobAlreadyExists");
  }
  if (!ifMatch && file) return refuse(409, "BlobAlreadyExists");
  if (ifMatch && file?.etag !== ifMatch) return refuse(412, "ConditionNotMet");
  const { etag } = store(path, JSON.parse(body));
  if (silentPuts > 0) {
    silentPuts--;
    return void requests.push(`${kind} stored, silent`);
  }
  if (losePutAnswer) {
    losePutAnswer = false;
    requests.push(`${kind} lost`);
    return void req.socket.destroy();
  }
  send(201, { etag });
});

/** Sends every https request of this process to the local server. */
function redirectHttps() {
  const { port } = server.address() as AddressInfo;
  const request = (options: https.RequestOptions, done: (res: http.IncomingMessage) => void) =>
    http.request({ ...options, agent: false, protocol: "http:", hostname: "127.0.0.1", port }, done);
  Object.assign(https, { request });
}

const signIn = async () => ({ token: TOKEN, expiresOnTimestamp: Date.now() + 3_600_000 });
ManagedIdentityCredential.prototype.getToken = signIn;

/* ── helpers ───────────────────────────────────────────────────────── */

const AZURE = {
  NODE_ENV: "production",
  AZURE_STORAGE_ACCOUNT_URL: `https://${HOST}/`,
  AZURE_STORAGE_CONTAINER: "agent-memory",
  AZURE_CLIENT_ID: "check-client",
  MEMORY_PATH_SALT: "check-salt",
};
const LOCAL = { NODE_ENV: "test" };

function applySettings(settings: Record<string, string>) {
  for (const name of [...Object.keys(AZURE), "MODEL_CALLS_PER_DAY"]) delete process.env[name];
  Object.assign(process.env, settings);
}

let failures = 0;
async function check(name: string, settings: Record<string, string>, run: () => Promise<void>) {
  applySettings(settings);
  mode = "normal";
  files.clear();
  requests = [];
  meeting = undefined;
  losePutAnswer = false;
  refusePuts = 0;
  silentPuts = 0;
  refusedKinds = [];
  try {
    await run();
    console.log(`  ✓ ${name}`);
  } catch (e) {
    failures++;
    console.error(`  ✗ ${name}\n${e instanceof Error ? e.message : e}`);
  }
}

const count = (entry: string) => requests.filter((r) => r === entry).length;
const puts = () => requests.filter((r) => r.startsWith("PUT")).length;
const newThread = () => `web-${randomUUID()}`;
const msg = (content: string, at = 1): StoredMsg => ({ role: "user", text: content, surface: "web", at });
const texts = async (threadKey: string) => (await loadThread(threadKey)).map((m) => m.text);

/** The error lines that were logged during `run`. */
async function errorLines(run: () => Promise<unknown>): Promise<string[]> {
  const realError = console.error;
  const lines: string[] = [];
  console.error = (...parts: unknown[]) => void lines.push(parts.join(" "));
  try {
    await run();
  } finally {
    console.error = realError;
  }
  return lines;
}

async function failureOf(work: Promise<unknown>): Promise<RestError> {
  const result = await work.then(
    () => undefined,
    (e: unknown) => e,
  );
  assert.ok(result, "the call must fail");
  return result as RestError;
}

/** How many of `n` model requests at the same time are allowed. Every other one must get DailyLimitError. */
async function allowed(n: number): Promise<number> {
  const results = await Promise.allSettled(Array.from({ length: n }, () => takeModelCall()));
  const refused = results.filter((r) => r.status === "rejected");
  for (const r of refused) assert.ok(r.reason instanceof DailyLimitError, String(r.reason));
  return n - refused.length;
}

/** Each check of the counter gets its own day. */
let day = Date.UTC(2030, 0, 15, 12);
const DAY_MS = 86_400_000;
const nextDay = () => mock.timers.setTime((day += DAY_MS));
const usageFile = () => `/agent-memory/usage/${new Date().toISOString().slice(0, 10)}.json`;
const savedCalls = () => JSON.parse(files.get(usageFile())?.body ?? "{}").calls;

/* ── what the installed SDK reports ────────────────────────────────── */

async function sdkChecks() {
  const container = new BlobServiceClient(
    `https://${HOST}/`,
    new ManagedIdentityCredential({ clientId: "check-client" }),
    { retryOptions: { maxTries: 2 } },
  ).getContainerClient("agent-memory");
  const blob = container.getBlockBlobClient("sdk/file.json");
  const facts = (e: RestError) => [e.name, e.statusCode, e.code];

  await check("SDK: missing file, missing container", AZURE, async () => {
    assert.deepEqual(facts(await failureOf(blob.download())), ["RestError", 404, "BlobNotFound"]);
    mode = "no-container";
    assert.deepEqual(facts(await failureOf(blob.download())), ["RestError", 404, "ContainerNotFound"]);
  });
  await check("SDK: changed ETag, existing file, second delete", AZURE, async () => {
    const { etag } = await blob.upload("{}", 2, { conditions: { ifNoneMatch: "*" } });
    const exists = await failureOf(blob.upload("{}", 2, { conditions: { ifNoneMatch: "*" } }));
    assert.deepEqual(facts(exists), ["RestError", 409, "BlobAlreadyExists"]);
    const changed = await failureOf(blob.upload("{}", 2, { conditions: { ifMatch: '"old"' } }));
    assert.deepEqual(facts(changed), ["RestError", 412, "ConditionNotMet"]);
    await blob.delete({ conditions: { ifMatch: etag } });
    const gone = await failureOf(blob.delete({ conditions: { ifMatch: etag } }));
    assert.deepEqual(facts(gone), ["RestError", 404, "BlobNotFound"]);
  });
  await check("SDK: cancelled call is an AbortError without status", AZURE, async () => {
    mode = "silent";
    const error = await failureOf(blob.download(0, undefined, { abortSignal: AbortSignal.timeout(100) }));
    assert.deepEqual(facts(error), ["AbortError", undefined, undefined]);
    assert.ok(!(error instanceof RestError));
  });
}

/* ── chat memory and pairing ───────────────────────────────────────── */

async function memoryChecks(where: string, settings: Record<string, string>) {
  await check(`${where}: two messages at the same time are both kept`, settings, async () => {
    const key = newThread();
    if (settings === AZURE) meeting = { method: "GET", size: 2, go: [] };
    await Promise.all([appendThread(key, [msg("first")]), appendThread(key, [msg("second")])]);
    assert.deepEqual((await texts(key)).sort(), ["first", "second"]);
    if (settings === AZURE) assert.equal(count("PUT chat 409"), 1, "the two writes must have collided");

    if (settings === AZURE) meeting = { method: "GET", size: 2, go: [] };
    await Promise.all([appendThread(key, [msg("third")]), appendThread(key, [msg("fourth")])]);
    assert.deepEqual((await texts(key)).sort(), ["first", "fourth", "second", "third"]);
    if (settings === AZURE) assert.equal(count("PUT chat 412"), 1, "the two writes must have collided");
  });

  await check(`${where}: a thread keeps its last 20 messages in order`, settings, async () => {
    const key = newThread();
    for (let i = 1; i <= 11; i++) await appendThread(key, [msg(`q${i}`, i), msg(`a${i}`, i)]);
    const kept = await texts(key);
    assert.equal(kept.length, 20);
    assert.deepEqual([kept[0], kept[19]], ["q2", "a11"]);
    assert.deepEqual(await texts(newThread()), []);
  });

  await check(`${where}: a late answer gets the place of its question, or none in a full thread`, settings, async () => {
    const key = newThread();
    for (const at of [1, 3, 2]) await appendThread(key, [msg(`q${at}`, at)]);
    assert.deepEqual(await texts(key), ["q1", "q2", "q3"]);
    for (let at = 4; at <= 20; at++) await appendThread(key, [msg(`q${at}`, at)]);
    await appendThread(key, [msg("q0", 0)]);
    const kept = await texts(key);
    assert.deepEqual([kept.length, kept[0], kept[19]], [20, "q1", "q20"]);
  });

  await check(`${where}: two uses of one code at the same time give one web ID`, settings, async () => {
    const { code, ttlSeconds } = await createPairCode("web-id-1");
    assert.match(code, /^[A-Z2-9]{6}$/);
    assert.equal(ttlSeconds, 600);
    if (settings === AZURE) meeting = { method: "GET", size: 2, go: [] };
    const uses = await Promise.all([resolvePairCode(code), resolvePairCode(code.toLowerCase())]);
    assert.deepEqual(uses.filter(Boolean), ["web-id-1"]);
    assert.equal(await resolvePairCode(code), null, "a third use");
  });

  await check(`${where}: a code expires after 10 minutes`, settings, async () => {
    const { code } = await createPairCode("web-id-2");
    mock.timers.setTime(day + 600_001);
    assert.equal(await resolvePairCode(code), null);
    mock.timers.setTime(day);
  });

  await check(`${where}: pairing joins the Teams user to the web thread`, settings, async () => {
    const user = randomUUID();
    const webId = randomUUID();
    assert.equal(await resolveTeamsThreadKey(user), `teams-${user}`);
    assert.equal(await getPairInfoForWeb(webId), null);
    await savePairing(user, "earlier-web-id", "First name");
    await savePairing(user, webId, "Second name");
    assert.equal(await resolveTeamsThreadKey(user), `web-${webId}`);
    assert.equal((await getPairInfoForWeb(webId))?.teamsName, "Second name");
    if (settings === AZURE) assert.equal(files.size, 2, "files in storage");
  });

  await check(`${where}: a browser without a link loses its label, but keeps that of another user`, settings, async () => {
    const [userA, userB, first, second] = Array.from({ length: 4 }, () => randomUUID());
    const label = async (webId: string) => (await getPairInfoForWeb(webId))?.teamsName;
    await savePairing(userA, first, "User A");
    mock.timers.setTime(day + 1_000);
    await savePairing(userB, first, "User B");
    mock.timers.setTime(day + 2_000);
    await savePairing(userA, second, "User A");
    assert.deepEqual([await label(first), await label(second)], ["User B", "User A"], "user A has left");
    mock.timers.setTime(day + 3_000);
    await savePairing(userB, second, "User B");
    assert.deepEqual([await label(first), await label(second)], [undefined, "User B"], "both have left");
    await savePairing(userB, second, "User B");
    assert.equal(await label(second), "User B", "the same browser again");
    mock.timers.setTime(day);
  });
}

async function failureChecks() {
  await check("paths in storage do not show the thread key and depend on the salt", AZURE, async () => {
    const key = newThread();
    await appendThread(key, [msg("hello")]);
    applySettings({ ...AZURE, MEMORY_PATH_SALT: "other-salt" });
    assert.deepEqual(await texts(key), []);
    await appendThread(key, [msg("hello")]);
    assert.equal(files.size, 2);
    for (const path of files.keys()) assert.match(path, /^\/agent-memory\/chat\/[0-9a-f]{32}\.json$/);
  });

  await check("after a failed read nothing is written and nothing is lost", AZURE, async () => {
    const key = newThread();
    await appendThread(key, [msg("old")]);
    assert.equal(files.size, 1, "the conversation must be in storage first");
    requests = [];
    const lines = await errorLines(async () => {
      for (const bad of ["down", "forbidden", "no-container"] as const) {
        mode = bad;
        await appendThread(key, [msg("new")]);
        assert.deepEqual(await texts(key), []);
      }
    });
    assert.equal(puts(), 0, `writes after a failed read: ${requests}`);
    assert.equal(count("GET chat 503"), 4, "two calls with two tries each");
    assert.equal(count("GET chat 403"), 2, "no second try when access is refused");
    assert.equal(lines.length, 6);
    for (const line of lines) assert.doesNotMatch(line, new RegExp(`${key}|${HOST}|${TOKEN}|secret-detail`));
    mode = "normal";
    assert.deepEqual(await texts(key), ["old"]);
  });

  await check("an unreadable file is a failed read, not an empty conversation", AZURE, async () => {
    const key = newThread();
    await appendThread(key, [msg("old")]);
    const [path] = files.keys();
    files.set(path, { body: '{"messages":[{"text":"private', etag: '"broken"' });
    const lines = await errorLines(() => appendThread(key, [msg("new")]));
    assert.equal(files.get(path)?.etag, '"broken"', "the file must stay as it is");
    assert.equal(lines.length, 1);
    assert.doesNotMatch(lines[0], /private/);
  });

  await check("a write whose answer got lost is stored once", AZURE, async () => {
    const key = newThread();
    await appendThread(key, [msg("one", 1)]);
    losePutAnswer = true;
    await appendThread(key, [msg("two", 2)]);
    assert.equal(count("PUT chat lost"), 1);
    assert.equal(count("PUT chat 412"), 1, "the SDK must have sent it again");
    assert.deepEqual(await texts(key), ["one", "two"]);
  });

  await check("a write gives up after three more tries in conflict", AZURE, async () => {
    refusePuts = 100;
    const lines = await errorLines(() => appendThread(newThread(), [msg("new")]));
    assert.equal(count("PUT chat 409"), 4);
    assert.equal(lines.length, 1);
  });

  await check("a code that is in use is not overwritten", AZURE, async () => {
    refusePuts = 1;
    const { code } = await createPairCode("web-id-3");
    assert.deepEqual(requests, ["PUT pair 409", "PUT pair 201"]);
    assert.equal(await resolvePairCode(code), "web-id-3");
  });

  await check("createPairCode and savePairing throw when nothing was stored", AZURE, async () => {
    mode = "down";
    await errorLines(async () => {
      await assert.rejects(createPairCode("web-id-4"));
      await assert.rejects(savePairing("teams-user", "web-id-4"));
      assert.equal(await resolvePairCode("ABCDEF"), null);
      assert.equal(await resolveTeamsThreadKey("teams-user"), "teams-teams-user");
    });
    assert.equal(count("PUT map 201"), 0);
  });

  await check("a label that cannot be read is an error, not a browser without a link", AZURE, async () => {
    await savePairing("teams-user", "web-id-9");
    mode = "down";
    await errorLines(() => assert.rejects(getPairInfoForWeb("web-id-9")));
  });

  await check("a pairing that is reported as failed leaves the old link", AZURE, async () => {
    await savePairing("teams-user", "old-web-id");
    for (const kind of ["PUT rmap", "PUT map"]) {
      refusedKinds = [kind];
      await errorLines(() => assert.rejects(savePairing("teams-user", "new-web-id")));
      assert.equal(count(`${kind} 403`), 1, `${kind} must have been refused`);
      assert.equal(await resolveTeamsThreadKey("teams-user"), "web-old-web-id", `after a refused ${kind}`);
    }
  });

  await check("a pairing that is reported as failed leaves the label of the browser as it was", AZURE, async () => {
    refusedKinds = ["PUT map"];
    await errorLines(() => assert.rejects(savePairing("user-b", "web-id-7", "User B")));
    assert.equal(count("PUT rmap 201"), 1, "the new label must have been written first");
    assert.equal(await getPairInfoForWeb("web-id-7"), null, "a browser that had no label");

    refusedKinds = [];
    await savePairing("user-a", "web-id-7", "User A");
    const label = await getPairInfoForWeb("web-id-7");
    assert.equal(label?.teamsName, "User A");
    for (const answer of ["arrives", "gets lost"]) {
      mock.timers.setTime(Date.now() + 1_000);
      refusedKinds = ["PUT map"];
      losePutAnswer = answer === "gets lost"; // of the write of the new label
      await errorLines(() => assert.rejects(savePairing("user-b", "web-id-7", "User B")));
      assert.deepEqual(await getPairInfoForWeb("web-id-7"), label, `the answer to the first write ${answer}`);
    }
    assert.equal(count("PUT rmap lost"), 1);
    mock.timers.setTime(day);
  });

  await check("a write of a label that is stored but not answered leaves the label as it was", AZURE, async () => {
    await savePairing("user-a", "web-id-11", "User A");
    const label = await getPairInfoForWeb("web-id-11");
    mock.timers.setTime(Date.now() + 1_000);
    silentPuts = 2;
    await errorLines(() =>
      Promise.all(["web-id-10", "web-id-11"].map((webId) => assert.rejects(savePairing("user-b", webId, "User B")))),
    );
    mock.timers.setTime(day);
    assert.equal(count("PUT rmap stored, silent"), 2, "both new labels must have been written");
    assert.equal(await getPairInfoForWeb("web-id-10"), null, "a browser that had no label");
    assert.deepEqual(await getPairInfoForWeb("web-id-11"), label, "a browser that had one");
  });

  await check("a label that cannot be put back changes nothing for the caller", AZURE, async () => {
    refusedKinds = ["PUT map", "DELETE rmap"];
    await errorLines(() =>
      assert.rejects(savePairing("teams-user", "web-id-8"), { message: "the pairing was not stored" }),
    );
    assert.equal(count("DELETE rmap 403"), 1, "the removal must have been refused");
  });

  await check("a label that cannot be removed does not fail the pairing", AZURE, async () => {
    await savePairing("teams-user", "old-web-id");
    refusedKinds = ["DELETE rmap"];
    await errorLines(() => savePairing("teams-user", "new-web-id"));
    assert.equal(count("DELETE rmap 403"), 1, "the removal must have been refused");
    assert.equal(await resolveTeamsThreadKey("teams-user"), "web-new-web-id");
  });

  await check("a silent storage or sign-in is given up after about 3 seconds", AZURE, async () => {
    const seconds = async (run: () => Promise<unknown>) => {
      const start = performance.now();
      await run();
      return (performance.now() - start) / 1000;
    };
    await errorLines(async () => {
      mode = "silent";
      const storage = await seconds(() =>
        Promise.all([
          loadThread(newThread()).then((thread) => assert.deepEqual(thread, [])),
          appendThread(newThread(), [msg("new")]),
          assert.rejects(createPairCode("web-id-5")),
        ]),
      );
      assert.ok(storage > 2.5 && storage < 4.5, `storage took ${storage} s`);
      assert.equal(count("GET chat silent"), 2, "each call must have reached the storage");

      // The token has expired, and the identity service does not answer.
      mode = "normal";
      let release = () => {};
      ManagedIdentityCredential.prototype.getToken = () =>
        new Promise((resolve) => (release = () => void signIn().then(resolve)));
      mock.timers.setTime(day + 2 * 3_600_000);
      const identity = await seconds(() => loadThread(newThread()));
      assert.ok(identity > 2.5 && identity < 4.5, `sign-in took ${identity} s`);
      ManagedIdentityCredential.prototype.getToken = signIn;
      release();
    });
    const key = newThread();
    await appendThread(key, [msg("again")]);
    assert.deepEqual(await texts(key), ["again"], "works again afterwards");
  });

  await check("production without a setting: no memory, no crash, one error line", AZURE, async () => {
    for (const name of ["MEMORY_PATH_SALT", "AZURE_STORAGE_ACCOUNT_URL"]) {
      applySettings(AZURE);
      delete process.env[name];
      const key = newThread();
      const lines = await errorLines(async () => {
        await appendThread(key, [msg("new")]);
        assert.deepEqual(await texts(key), []);
        await assert.rejects(createPairCode("web-id-6"));
        await assert.rejects(savePairing("teams-user", "web-id-6"));
        nextDay();
        process.env.MODEL_CALLS_PER_DAY = "3";
        assert.deepEqual([await allowed(3), await allowed(1)], [3, 0], "the limit still holds");
      });
      // Logged once in this process, by the first call that needs the setting.
      assert.equal(lines.length, name === "MEMORY_PATH_SALT" ? 1 : 0, lines.join("\n"));
      if (lines[0]) assert.match(lines[0], /MEMORY_PATH_SALT/);
    }
    assert.deepEqual(requests, [], "storage must not be used");
  });
}

/* ── daily limit ───────────────────────────────────────────────────── */

async function budgetChecks(where: string, settings: Record<string, string>) {
  await check(`${where}: with a limit of 3 call 4 is refused, the next UTC day starts at zero`, settings, async () => {
    nextDay();
    process.env.MODEL_CALLS_PER_DAY = "3";
    for (let i = 1; i <= 3; i++) assert.equal(await allowed(1), 1, `call ${i}`);
    assert.equal(await allowed(1), 0, "call 4");
    mock.timers.setTime(Date.parse(new Date().toISOString().slice(0, 10)) + DAY_MS - 1);
    assert.equal(await allowed(1), 0, "last millisecond of the day");
    mock.timers.setTime(Date.now() + 1);
    assert.equal(await allowed(4), 3, "first calls of the next day");
    nextDay();
  });

  await check(`${where}: a limit of 0 refuses call 1`, settings, async () => {
    nextDay();
    process.env.MODEL_CALLS_PER_DAY = "0";
    assert.equal(await allowed(1), 0);
  });

  await check(`${where}: a missing or unreadable limit is not "no limit"`, settings, async () => {
    for (const value of [undefined, "", "many", "-1"]) {
      nextDay();
      if (value === undefined) delete process.env.MODEL_CALLS_PER_DAY;
      else process.env.MODEL_CALLS_PER_DAY = value;
      assert.equal(await allowed(300), 250, `for ${value}`);
    }
  });
}

async function budgetStorageChecks() {
  await check("10 calls at the same time need one write and no second try", AZURE, async () => {
    nextDay();
    process.env.MODEL_CALLS_PER_DAY = "17";
    assert.equal(await allowed(10), 10);
    assert.deepEqual(requests, ["GET usage 404", "PUT usage 201"]);
    assert.equal(savedCalls(), 10);
    requests = [];
    assert.equal(await allowed(10), 7);
    assert.deepEqual(requests, ["PUT usage 201"], "the known ETag saves the read");
    assert.equal(savedCalls(), 17);
    requests = [];
    assert.equal(await allowed(10), 0);
    assert.deepEqual(requests, [], "a used up limit needs no storage");
  });

  await check("calls of another process and from before a restart count too", AZURE, async () => {
    nextDay();
    process.env.MODEL_CALLS_PER_DAY = "10";
    store(usageFile(), { calls: 4 });
    assert.equal(await allowed(1), 1);
    assert.equal(savedCalls(), 5);
    store(usageFile(), { calls: 8 });
    assert.equal(await allowed(3), 2);
    assert.equal(count("PUT usage 412"), 1);
    assert.equal(savedCalls(), 10);
  });

  for (const bad of ["down", "silent"] as const) {
    await check(`the limit of 3 holds while storage is ${bad}, and the calls are saved later`, AZURE, async () => {
      nextDay();
      process.env.MODEL_CALLS_PER_DAY = "3";
      assert.equal(await allowed(1), 1);
      mode = bad;
      requests = [];
      const start = performance.now();
      const lines = await errorLines(async () => {
        assert.equal(await allowed(1), 1, "call 2");
        assert.equal(await allowed(1), 1, "call 3");
        assert.equal(await allowed(1), 0, "call 4");
      });
      const seconds = (performance.now() - start) / 1000;
      assert.ok(seconds < 4.5, `only the first call may wait for storage, took ${seconds} s`);
      assert.equal(lines.length, 1);
      assert.ok(puts() <= 2, `tries: ${requests}`);

      mode = "normal";
      process.env.MODEL_CALLS_PER_DAY = "5";
      mock.timers.setTime(Date.now() + 61_000);
      assert.equal(await allowed(3), 2, "after the storage is back");
      assert.equal(savedCalls(), 5);
    });
  }

  await check("the limit of 3 holds when storage never worked that day", AZURE, async () => {
    nextDay();
    process.env.MODEL_CALLS_PER_DAY = "3";
    mode = "down";
    await errorLines(async () => {
      assert.equal(await allowed(5), 3);
      assert.equal(await allowed(1), 0);
      nextDay();
      assert.equal(await allowed(4), 3, "next UTC day");
    });
  });
}

/* ── the start of the server ───────────────────────────────────────── */

async function startChecks() {
  /** Runs warmUp and returns the line that it writes into the log. */
  const start = async (limitMs?: number) => {
    const log = mock.method(console, "log", () => {});
    try {
      await warmUp(limitMs);
    } finally {
      log.mock.restore();
    }
    return String(log.mock.calls[0]?.arguments[0]);
  };

  await check("a first sign-in of 4 seconds does not cost the first question its memory", AZURE, async () => {
    nextDay(); // all tokens have expired
    // Like the real one, which keeps its token.
    let token: ReturnType<typeof signIn> | undefined;
    ManagedIdentityCredential.prototype.getToken = () => (token ??= sleep(4_000).then(signIn));
    try {
      const line = await start();
      await assert.doesNotReject(getPairInfoForWeb("web-id-7"), "the first read of a question");
      assert.match(line, /"storage":"ok","model":"ok"/);
      assert.deepEqual(requests, ["GET chat 404", "GET rmap 404"]);
    } finally {
      ManagedIdentityCredential.prototype.getToken = signIn;
    }
  });

  await check("a sign-in or storage that fails or hangs does not stop the start", AZURE, async () => {
    const cases: [getToken: () => ReturnType<typeof signIn>, line: RegExp][] = [
      [async () => assert.fail("no identity"), /"storage":"AssertionError","model":"AssertionError"/],
      [() => new Promise(() => {}), /"storage":"no answer","model":"no answer"/],
    ];
    try {
      for (const [getToken, expected] of cases) {
        nextDay();
        ManagedIdentityCredential.prototype.getToken = getToken;
        await errorLines(async () => assert.match(await start(500), expected));
      }
    } finally {
      ManagedIdentityCredential.prototype.getToken = signIn;
    }
    nextDay();
    mode = "down";
    await errorLines(async () => assert.match(await start(), /"storage":"ok","model":"ok"/));
  });
}

async function main() {
  mock.timers.enable({ apis: ["Date"], now: day });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  redirectHttps();

  await sdkChecks();
  for (const [where, settings] of [["in memory", LOCAL], ["in Azure", AZURE]] as const) {
    await memoryChecks(where, settings);
    await budgetChecks(where, settings);
  }
  await failureChecks();
  await budgetStorageChecks();
  await startChecks();
}

main().then(
  () => {
    console.log(failures === 0 ? "\nAll checks passed." : `\n${failures} check(s) failed.`);
    process.exit(failures === 0 ? 0 : 1);
  },
  (e) => {
    console.error("The check script stopped early:", e);
    process.exit(1);
  },
);
