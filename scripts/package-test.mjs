#!/usr/bin/env node
/*
 * Test of the package before it is deployed: unpacks app.zip into a new folder,
 * starts the server there like App Service does and asks it for pages and
 * answers. A local fake plays the managed identity and the gateway. Storage is
 * not reachable. Also checks that the server has signed in before its first
 * answer. Needs Node and unzip, no packages.
 *
 *   node scripts/package-test.mjs --zip <file> --commit <sha>     (GitHub Actions only)
 *
 * unpack, startFakes, startApp and QUESTIONS are also for tests in a browser.
 * Exit codes: 0 passed, 1 failed. Takes at most a minute.
 */
import assert from "node:assert/strict";
import { execFileSync, spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import { once } from "node:events";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import http from "node:http";
import { tmpdir } from "node:os";
import path from "node:path";
import { json } from "node:stream/consumers";
import { setTimeout as sleep } from "node:timers/promises";
import { parseArgs } from "node:util";
import { readAnswer } from "./smoke/smoke.mjs";

const START_LIMIT_MS = 30_000;
const TEST_LIMIT_MS = 55_000;
const LOG_LINES = 30;

/* ── the fake identity and gateway ─────────────────────────────────── */

/** The gateway answers these questions in its own way, and every other one like `text`. */
export const QUESTIONS = {
  text: "Which facilities need attention first?",
  chart: "Chart operating margin by service line",
  refused: "Is this question refused by the content filter?",
  slow: "Explain all open surveys slowly",
};

const CHART = {
  type: "bar",
  title: "Operating margin by service line (%)",
  labels: ["Skilled Nursing", "Assisted Living", "Home Health", "Hospice", "Rehabilitation"],
  datasets: [{ label: "Operating margin %", data: [7.5, 12.3, 9.3, 12.4, 10.2] }],
  source: "Service-line benchmarks · illustrative",
};

export const ANSWERS = {
  text: "**Fleming Island** needs attention first, because its open survey has an Immediate Jeopardy citation.\n\n- F0880, infection control, grade L\n- The plan of correction is still a draft\n\nSource: survey dataset, illustrative.",
  chart: `Hospice has the highest operating margin and Skilled Nursing the lowest.\n\n\`\`\`chart\n${JSON.stringify(CHART)}\n\`\`\`\n\nSource: service-line benchmarks, illustrative.`,
  slow: "This answer takes its time. The first facility has one open survey with four citations. The second one has two open surveys, and both plans of correction are drafts. Source: survey dataset, illustrative.",
};

const PIECE = /[\s\S]{1,12}/g;
const PAUSE_MS = { text: 120, chart: 60, slow: 450 };

const IDENTITY_HEADER = "made-up-identity-header";
const TOKEN = "made-up-token-for-";
const SCOPE = "https://ai.gateway.azure.com/.default";
const RESPONSES_PATH = "/default/models/openai/v1/responses";
const SIGN_IN_MS = 1_000;
/** What the server needs a token for before its first answer: the gateway and storage. */
const SIGN_INS = "https://ai.gateway.azure.com https://storage.azure.com";

/** The settings of the web app (infra/main.json). All values are made up. */
const SETTINGS = {
  HOSTNAME: "0.0.0.0",
  AI_TOKEN_SCOPE: SCOPE,
  AI_DEPLOYMENT: "gpt-5.4",
  AI_MAX_OUTPUT_TOKENS: "8000",
  AI_REASONING_EFFORT: "low",
  MODEL_CALLS_PER_DAY: "600",
  AZURE_CLIENT_ID: "00000000-0000-4000-8000-000000000001",
  AZURE_STORAGE_ACCOUNT_URL: "https://127.0.0.1:1/", // nobody listens there
  AZURE_STORAGE_CONTAINER: "agent-memory",
  MEMORY_PATH_SALT: "made-up-path-salt",
  BOT_CLIENT_ID: "00000000-0000-4000-8000-000000000002",
  BOT_TENANT_ID: "00000000-0000-4000-8000-000000000003",
};

/** The managed identity of App Service, as @azure/msal-node asks it. */
function identityReply(req, { searchParams }) {
  const wrong = [
    req.headers["x-identity-header"] !== IDENTITY_HEADER && "header",
    searchParams.get("api-version") !== "2019-08-01" && "api-version",
    searchParams.get("client_id") !== SETTINGS.AZURE_CLIENT_ID && "client_id",
    !searchParams.get("resource") && "resource",
  ].filter(Boolean);
  if (wrong.length > 0) return { refusal: `token request with a wrong ${wrong.join(", ")}` };
  const resource = searchParams.get("resource");
  return {
    access_token: TOKEN + resource,
    client_id: SETTINGS.AZURE_CLIENT_ID,
    expires_on: String(Math.floor(Date.now() / 1000) + 3600),
    resource,
    token_type: "Bearer",
  };
}

const textOf = ({ content }) =>
  typeof content === "string" ? content : (content ?? []).map((part) => part.text ?? "").join("");

/** Sends the events of the OpenAI Responses API, the text in pieces. */
async function streamEvents(res, output, pauseMs) {
  let number = 0;
  const send = (type, fields) =>
    res.write(`event: ${type}\ndata: ${JSON.stringify({ type, sequence_number: number++, ...fields })}\n\n`);
  const response = {
    id: `resp_${randomUUID()}`,
    object: "response",
    created_at: Math.floor(Date.now() / 1000),
    model: SETTINGS.AI_DEPLOYMENT,
  };
  const usage = {
    input_tokens: 10,
    input_tokens_details: { cached_tokens: 0 },
    output_tokens: 5,
    output_tokens_details: { reasoning_tokens: 0 },
    total_tokens: 15,
  };

  res.writeHead(200, { "content-type": "text/event-stream" });
  send("response.created", { response: { ...response, status: "in_progress" } });
  if (typeof output === "string") {
    const item = { type: "message", id: `msg_${randomUUID()}`, role: "assistant" };
    const place = { item_id: item.id, output_index: 0, content_index: 0 };
    send("response.output_item.added", { output_index: 0, item: { ...item, status: "in_progress", content: [] } });
    for (const delta of output.match(PIECE)) {
      if (res.destroyed) return;
      send("response.output_text.delta", { ...place, delta });
      await sleep(pauseMs);
    }
    send("response.output_text.done", { ...place, text: output });
    send("response.output_item.done", { output_index: 0, item: { ...item, status: "completed", content: [] } });
  } else {
    const item = { type: "function_call", id: `fc_${randomUUID()}`, call_id: `call_${randomUUID()}`, name: output.tool };
    const args = "{}";
    send("response.output_item.added", { output_index: 0, item: { ...item, status: "in_progress", arguments: "" } });
    send("response.function_call_arguments.delta", { item_id: item.id, output_index: 0, delta: args });
    send("response.function_call_arguments.done", { item_id: item.id, output_index: 0, arguments: args });
    send("response.output_item.done", { output_index: 0, item: { ...item, status: "completed", arguments: args } });
  }
  send("response.completed", { response: { ...response, status: "completed", incomplete_details: null, usage } });
  res.end();
}

/**
 * Starts the fake on a free port. `settings` lead the app to it, `modelRequests`
 * are the bodies that the gateway got, `signIns` the services for which it gave a
 * token, `refusals` say what was wrong in a request.
 */
export async function startFakes() {
  const modelRequests = [];
  const signIns = [];
  const refusals = [];

  const server = http.createServer(async (req, res) => {
    const reply = (status, body) => {
      res.writeHead(status, { "content-type": "application/json" });
      res.end(JSON.stringify(body));
    };
    const refuse = (status, reason) => {
      refusals.push(reason);
      reply(status, { statusCode: status, message: "refused by the fake" });
    };

    const url = new URL(req.url, "http://fake");
    if (req.method === "GET" && url.pathname === "/msi/token") {
      const { refusal, ...token } = identityReply(req, url);
      if (refusal) return refuse(400, refusal);
      await sleep(SIGN_IN_MS);
      signIns.push(token.resource);
      return reply(200, token);
    }
    if (req.method !== "POST" || url.pathname !== RESPONSES_PATH) {
      return refuse(404, `unknown address ${req.method} ${url.pathname}`);
    }
    if (req.headers.authorization !== `Bearer ${TOKEN}${SCOPE.replace("/.default", "")}`) {
      return refuse(401, "model request without the right token");
    }

    const body = await json(req);
    modelRequests.push(body);
    const isQuestion = (item) => item.role === "user";
    // The real filter checks the whole request too, not only the new question.
    if (body.input.some((item) => isQuestion(item) && textOf(item).includes(QUESTIONS.refused))) {
      return reply(400, {
        error: { message: "The response was filtered.", type: null, param: "prompt", code: "content_filter", status: 400 },
      });
    }
    const last = body.input.findLastIndex(isQuestion);
    const asked = textOf(body.input[last] ?? {}).trim();
    const kind = Object.keys(ANSWERS).find((name) => QUESTIONS[name] === asked) ?? "text";
    const hasToolResult = body.input.slice(last).some((item) => item.type === "function_call_output");
    const output = kind === "chart" && !hasToolResult ? { tool: "get_service_line_benchmarks" } : ANSWERS[kind];
    await streamEvents(res, output, PAUSE_MS[kind]);
  });

  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  const url = `http://127.0.0.1:${server.address().port}`;
  return {
    settings: {
      ...SETTINGS,
      AI_BASE_URL: url + RESPONSES_PATH.replace("/responses", ""),
      IDENTITY_ENDPOINT: `${url}/msi/token`,
      IDENTITY_HEADER,
    },
    modelRequests,
    signIns,
    refusals,
    stop() {
      server.close();
      server.closeAllConnections();
    },
  };
}

/* ── the server of the package ─────────────────────────────────────── */

/** Into a new folder outside the repository, so that no package of the repository can help out. */
export function unpack(zip) {
  const folder = mkdtempSync(path.join(tmpdir(), "package-test-"));
  execFileSync("unzip", ["-q", zip, "-d", folder]);
  return folder;
}

async function freePort() {
  const server = http.createServer().listen(0, "127.0.0.1");
  await once(server, "listening");
  const { port } = server.address();
  server.close();
  await once(server, "close");
  return port;
}

/** Starts server.js with these settings only. Wait for /api/health before the first request. */
export async function startApp(folder, settings) {
  const port = await freePort();
  const child = spawn(process.execPath, ["server.js"], {
    cwd: folder,
    env: { PATH: process.env.PATH, HOME: process.env.HOME, PORT: String(port), ...settings },
    stdio: ["ignore", "pipe", "pipe"],
  });
  process.once("exit", () => child.kill("SIGKILL"));

  let output = "";
  let ended = null;
  for (const stream of [child.stdout, child.stderr]) {
    stream.setEncoding("utf8").on("data", (text) => (output += text));
  }
  child.once("error", (e) => (ended ??= e.message));
  child.once("exit", (code, signal) => (ended ??= `exit code ${code ?? signal}`));

  // The short values are harmless and common words, for example "low".
  const hidden = Object.entries({ ...settings, "access token": TOKEN }).filter(([, value]) => value.length > 10);
  return {
    url: `http://127.0.0.1:${port}`,
    /** Null while the server runs. */
    ended: () => ended,
    /** Names of the settings whose value is in the log. */
    settingsInLog: () => hidden.filter(([, value]) => output.includes(value)).map(([name]) => name),
    /** The last lines of the log, without the values of settings. */
    logTail() {
      const text = hidden.reduce((rest, [name, value]) => rest.replaceAll(value, `<${name}>`), output);
      return text.trimEnd().split("\n").slice(-LOG_LINES);
    },
    async stop() {
      if (ended) return;
      const exit = once(child, "exit");
      child.kill("SIGKILL");
      await exit;
    },
  };
}

/* ── the points of the test ────────────────────────────────────────── */

function same(actual, expected, what) {
  assert.ok(actual === expected, `${what} is ${JSON.stringify(actual)} instead of ${JSON.stringify(expected)}`);
}

const assertRunning = (app) => assert.ok(!app.ended(), `the server ended: ${app.ended()}`);

async function showsCommit(app, commit) {
  const end = Date.now() + START_LIMIT_MS;
  let last = "no answer";
  while (Date.now() < end) {
    assertRunning(app);
    const res = await fetch(`${app.url}/api/health`, { signal: AbortSignal.timeout(5_000) }).catch(() => null);
    if (res?.status === 200) {
      same((await res.json()).commit, commit, "the commit");
      return;
    }
    if (res) last = `status ${res.status}`;
    await sleep(250);
  }
  assert.fail(`not ready after ${START_LIMIT_MS / 1000} seconds: ${last}`);
}

async function showsPages(app) {
  const load = async (route, type) => {
    const res = await fetch(app.url + route, { signal: AbortSignal.timeout(20_000) });
    const body = Buffer.from(await res.arrayBuffer()).toString("latin1");
    same(res.status, 200, `the status of ${route}`);
    const contentType = res.headers.get("content-type");
    assert.ok(contentType?.includes(type), `the type of ${route} is ${contentType}`);
    assert.ok(body.length > 0, `${route} is empty`);
    return body;
  };
  // The number of the day at the end of this ID is long ago.
  const { surveyPage } = JSON.parse(readFileSync(new URL("./smoke/questions.json", import.meta.url), "utf8"));
  const [home, survey, pdf] = await Promise.all([
    load("/", "text/html"),
    load(surveyPage.route, "text/html"),
    load("/samples/fleming-island-f0677.pdf", "application/pdf"),
    load("/surveys", "text/html"),
    load("/financial", "text/html"),
  ]);
  assert.ok(survey.includes(`>${surveyPage.facility}<`), `${surveyPage.route} does not show ${surveyPage.facility}`);
  assert.ok(pdf.startsWith("%PDF-"), "the PDF is not a PDF");
  for (const rest of ["?from=test", "/insights?from=test"]) {
    const res = await fetch(`${app.url}/finance${rest}`, { redirect: "manual", signal: AbortSignal.timeout(20_000) });
    same(`${res.status} ${res.headers.get("location")}`, `307 /financial${rest}`, `the answer of /finance${rest}`);
  }
  const asset = home.match(/\/_next\/static\/[^"'\\\s?]+\.js/);
  assert.ok(asset, "/ names no file under /_next/static");
  await load(asset[0], "javascript");
}

/** One question like from the chat window. Not with fetch, which would hide a compressed answer. */
async function ask(app, text) {
  const req = http.request(`${app.url}/api/agent`, {
    method: "POST",
    agent: false,
    headers: { "content-type": "application/json", "accept-encoding": "gzip, deflate, br, zstd" },
  });
  req.end(
    JSON.stringify({
      threadKey: `web-${randomUUID()}`,
      messages: [{ id: randomUUID(), role: "user", parts: [{ type: "text", text }] }],
    }),
  );
  const [res] = await once(req, "response");
  const encoding = res.headers["content-encoding"];
  if (res.statusCode !== 200 || encoding) {
    res.destroy();
    same(res.statusCode, 200, "the status of /api/agent");
    assert.fail(`the answer has content-encoding ${encoding}`);
  }
  assert.ok(res.headers["content-type"]?.startsWith("text/event-stream"), `the type is ${res.headers["content-type"]}`);
  return readAnswer({ body: res });
}

function assertAnswer(answer, expected) {
  same(answer.errors.join(" "), "", "the error in the answer");
  same(answer.text, expected, "the text");
  same(answer.finishReason, "stop", "the finish reason");
}

async function streams(app) {
  const answer = await ask(app, QUESTIONS.text);
  assertAnswer(answer, ANSWERS.text);
  const { pieces, seconds } = answer;
  assert.ok(pieces >= 5 && seconds >= 1, `the text came in ${pieces} piece(s) over ${seconds.toFixed(2)} seconds`);
  return `${pieces} pieces in ${seconds.toFixed(1)} seconds`;
}

async function answersInOtherWays(app) {
  const [chart, refused, slow] = await Promise.all(
    [QUESTIONS.chart, QUESTIONS.refused, QUESTIONS.slow].map((question) => ask(app, question)),
  );
  assertAnswer(chart, ANSWERS.chart);
  assertAnswer(slow, ANSWERS.slow);
  same(refused.text, "", "the text after a refused question");
  same(refused.errors.length, 1, "the number of errors after a refused question");
  assert.match(refused.errors[0], /^The content filter blocked this request/);
}

async function survivesLargeBody(app) {
  const req = http.request(`${app.url}/api/agent`, {
    method: "POST",
    agent: false,
    headers: { "content-type": "application/json", "transfer-encoding": "chunked" },
  });
  const caller = new Promise((resolve) => {
    req.once("response", (res) => {
      res.on("error", () => {}).resume();
      resolve(res.statusCode);
    });
    req.on("error", (e) => resolve(`a closed connection (${e.code})`));
  });
  req.end(Buffer.alloc(8 * 1024 * 1024, "x"));
  const seen = await Promise.race([caller, sleep(10_000, "nothing for 10 seconds")]);
  req.destroy();
  assert.ok(seen === 413 || String(seen).startsWith("a closed connection"), `the caller sees ${seen}`);

  assertRunning(app);
  const res = await fetch(`${app.url}/api/health`, { signal: AbortSignal.timeout(5_000) });
  same(res.status, 200, "the status of /api/health afterwards");
  return `the caller sees ${seen}`;
}

async function test(zip, commit) {
  const folder = unpack(zip);
  const fakes = await startFakes();
  const app = await startApp(folder, fakes.settings);
  let failures = 0;
  const running = new Set();

  const showLog = () => {
    for (const refusal of new Set(fakes.refusals)) console.log(`      the fake refused: ${refusal}`);
    console.log("\nLast lines of the server log:");
    // The prefix keeps GitHub from reading commands in the log.
    for (const line of app.logTail()) console.log(`    | ${line}`);
  };
  const timer = setTimeout(() => {
    console.log(`::error::the test of the package did not finish in ${TEST_LIMIT_MS / 1000} seconds: ${[...running].join(", ")}`);
    showLog();
    process.exit(1);
  }, TEST_LIMIT_MS);

  const point = async (name, run) => {
    running.add(name);
    try {
      const note = await run();
      console.log(`  ✓ ${name}${note ? `: ${note}` : ""}`);
    } catch (e) {
      failures++;
      const reason = `${e.message}${e.cause ? ` (${e.cause.code ?? e.cause.message})` : ""}`;
      console.log(`  ✗ ${name}\n${reason.replace(/^/gm, "      ")}`);
      console.log(`::error::test of the package failed: ${name}: ${reason.split("\n")[0]}`);
    }
    running.delete(name);
  };

  await point("the server starts and shows its commit", () => showsCommit(app, commit));
  if (failures === 0) {
    const signedIn = () => same(fakes.signIns.toSorted().join(" "), SIGN_INS, "the list of sign-ins");
    await point("the server has signed in before its first answer", signedIn);
    await point("pages and files", () => showsPages(app));
    await Promise.all([
      point("an answer arrives piece by piece and not compressed", () => streams(app)),
      point("tool with chart, content filter, slow answer", () => answersInOtherWays(app)),
    ]);
    // The routes and the start are separate bundles. A second sign-in means that they do not share it.
    await point("no question needed another sign-in", signedIn);
    await point("the server still answers after a body that is too large", () => survivesLargeBody(app));
    await point("the server log contains no settings", () => same(app.settingsInLog().join(", "), "", "the setting in the log"));
  }

  clearTimeout(timer);
  await app.stop();
  fakes.stop();
  rmSync(folder, { recursive: true, force: true });
  if (failures > 0) showLog();
  console.log(failures === 0 ? "\nThe package works." : `\n${failures} point(s) failed.`);
  return failures === 0 ? 0 : 1;
}

async function main() {
  const { zip, commit } = parseArgs({ options: { zip: { type: "string" }, commit: { type: "string" } } }).values;
  if (!zip || !/^[0-9a-f]{40}$/.test(commit ?? "")) {
    console.error("The usage is at the top of scripts/package-test.mjs.");
    return 1;
  }
  return test(zip, commit);
}

// Other scripts import this file, then nothing may start.
if (path.basename(process.argv[1] ?? "") === "package-test.mjs") {
  main().then(
    (code) => process.exit(code),
    (e) => {
      console.error(e);
      process.exit(1);
    },
  );
}
