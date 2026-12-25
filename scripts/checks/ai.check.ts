/*
 * Checks for the model client: what the agent sends to the gateway, how it
 * signs in, counts, retries and reports errors, and what it logs. The network
 * is faked. The answers have the event format of the OpenAI Responses API that
 * @ai-sdk/openai reads. Run with:
 *   pnpm exec tsx scripts/checks/ai.check.ts
 * Exits 1 when a check fails.
 */
import assert from "node:assert/strict";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { format } from "node:util";
import { buildAgent } from "../../src/lib/agent/agent";
import { DailyLimitError } from "../../src/lib/agent/budget";
import { errorKind, type AgentErrorKind } from "../../src/lib/agent/errors";
import type { ModelTest } from "../../src/lib/agent/model";

// Stays 1 when the script ends early, for example because a stream never ends.
process.exitCode = 1;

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

const GATEWAY = "https://gateway.example/default/models/openai/v1";
const FOUNDRY = "https://foundry.openai.azure.com/openai";
const SCOPE = "https://ai.gateway.azure.com/.default";
const USER = "0123456789abcdef";
const TOKEN = "fake-token";
const QUESTION = "What is the operating margin of skilled nursing?";
const ANSWER = "Skilled Nursing has an operating margin of 7.5%.";
const COST = "0.000368000";

const COST_LIMIT = {
  statusCode: 403,
  message: "LLM cost quota is exceeded. Try again in 30 minutes and 36 seconds.",
};
const TOKEN_LIMIT = { statusCode: 429, message: "Token limit is exceeded. Try again in 3 seconds." };

/* ── fake answers ──────────────────────────────────────────────────── */

type StreamEvent = { type: string; [field: string]: unknown };

const sse = (events: StreamEvent[], headers: Record<string, string> = {}) =>
  new Response(
    events
      .map((e, i) => `event: ${e.type}\ndata: ${JSON.stringify({ ...e, sequence_number: i })}\n\n`)
      .join(""),
    { headers: { "content-type": "text/event-stream", ...headers } },
  );

const refusal = (body: { statusCode: number }, headers: Record<string, string> = {}) =>
  new Response(JSON.stringify(body), {
    status: body.statusCode,
    headers: { "content-type": "application/json", ...headers },
  });

const begin = (id: string): StreamEvent[] => {
  const response = { id, object: "response", created_at: 1_766_620_800, model: "gpt-5.4", status: "in_progress" };
  return [
    { type: "response.created", response },
    { type: "response.in_progress", response },
  ];
};

const completed = (input: number, cached: number, output: number, reasoning: number): StreamEvent => ({
  type: "response.completed",
  response: {
    incomplete_details: null,
    usage: {
      input_tokens: input,
      input_tokens_details: { cached_tokens: cached },
      output_tokens: output,
      output_tokens_details: { reasoning_tokens: reasoning },
      total_tokens: input + output,
    },
  },
});

/** The model thinks and then asks for a tool. The reasoning is encrypted and has no summary. */
const toolStep = (n = 1) => {
  const reasoning = { type: "reasoning", id: `rs_${n}`, summary: [] };
  const call = { type: "function_call", id: `fc_${n}`, call_id: `call_${n}`, name: "get_service_line_benchmarks" };
  const args = JSON.stringify({ service_line: "Skilled Nursing" });
  return sse(
    [
      ...begin(`resp_tool_${n}`),
      { type: "response.output_item.added", output_index: 0, item: { ...reasoning, encrypted_content: "early" } },
      { type: "response.output_item.done", output_index: 0, item: { ...reasoning, encrypted_content: `sealed-${n}` } },
      { type: "response.output_item.added", output_index: 1, item: { ...call, arguments: "", status: "in_progress" } },
      { type: "response.function_call_arguments.delta", item_id: call.id, output_index: 1, delta: args },
      { type: "response.function_call_arguments.done", item_id: call.id, output_index: 1, arguments: args },
      { type: "response.output_item.done", output_index: 1, item: { ...call, arguments: args, status: "completed" } },
      completed(1000, 400, 50, 30),
    ],
    { "x-ratelimit-remaining-tokens": "98765", "x-cost-per-day-consumed": COST },
  );
};

const message = { type: "message", id: "msg_1", role: "assistant" };
const textStart = (text: string): StreamEvent[] => [
  ...begin("resp_text"),
  { type: "response.output_item.added", output_index: 0, item: { ...message, status: "in_progress", content: [] } },
  { type: "response.output_text.delta", item_id: message.id, output_index: 0, content_index: 0, delta: text },
];
const textStep = () =>
  sse([
    ...textStart(ANSWER.slice(0, 20)),
    { type: "response.output_text.delta", item_id: message.id, output_index: 0, content_index: 0, delta: ANSWER.slice(20) },
    { type: "response.output_text.done", item_id: message.id, output_index: 0, content_index: 0, text: ANSWER },
    { type: "response.output_item.done", output_index: 0, item: { ...message, status: "completed", content: [] } },
    completed(1200, 1000, 80, 10),
  ]);

/* ── one run of the agent ──────────────────────────────────────────── */

type Body = {
  model: string;
  store?: boolean;
  include?: string[];
  reasoning?: Record<string, unknown>;
  max_output_tokens?: number;
  tools: { name: string; strict?: boolean }[];
  input: { type?: string; role?: string; [field: string]: unknown }[];
};
type LogLine = { event?: string; [field: string]: unknown };

const CONSOLE = ["log", "info", "warn", "error"] as const;
const everyLine: string[] = [];

async function ask(answers: Response[], options: { takeCall?: () => Promise<void>; ownToken?: boolean } = {}) {
  const trace: string[] = [];
  const sent: { url: string; method?: string; headers: Headers; body: Body }[] = [];
  const test: ModelTest = {
    getToken: options.ownToken ? undefined : async () => TOKEN,
    takeCall: async () => {
      trace.push("count");
      await options.takeCall?.();
    },
    fetch: async (input, init) => {
      trace.push("send");
      sent.push({
        url: String(input),
        method: init?.method,
        headers: new Headers(init?.headers),
        body: JSON.parse(String(init?.body)),
      });
      return answers.shift() ?? new Response("no answer left", { status: 400 });
    },
  };

  const real = CONSOLE.map((name) => console[name]);
  const lines: string[] = [];
  for (const name of CONSOLE) console[name] = (...parts: unknown[]) => void lines.push(format(...parts));
  let text = "";
  const errors: unknown[] = [];
  try {
    const result = await buildAgent("web", USER, test).stream({
      messages: [{ role: "user", content: QUESTION }],
    });
    for await (const part of result.stream) {
      if (part.type === "text-delta") text += part.text;
      if (part.type === "error") errors.push(part.error);
    }
  } finally {
    CONSOLE.forEach((name, i) => (console[name] = real[i]));
    everyLine.push(...lines);
  }

  const logged = (event: string) =>
    lines
      .filter((line) => line.startsWith("{"))
      .map((line) => JSON.parse(line) as LogLine)
      .filter((line) => line.event === event);
  return { trace, sent, text, errors, lines, logged };
}

async function main() {
  /* ── settings ────────────────────────────────────────────────────── */

  for (const name of Object.keys(process.env)) if (name.startsWith("AI_")) delete process.env[name];

  await check("without AI_BASE_URL the agent says what is missing", () => {
    assert.throws(() => buildAgent("web"), /AI_BASE_URL is not set/);
  });

  process.env.AI_BASE_URL = GATEWAY;
  process.env.AI_TOKEN_SCOPE = SCOPE;

  /* ── the request ─────────────────────────────────────────────────── */

  await check("the request goes to the gateway with the token", async () => {
    const { sent, text, errors } = await ask([textStep()]);
    assert.equal(sent.length, 1, "number of requests");
    assert.equal(sent[0].method, "POST");
    assert.equal(sent[0].url, `${GATEWAY}/responses`);
    assert.equal(sent[0].headers.get("authorization"), `Bearer ${TOKEN}`);
    assert.equal(sent[0].headers.get("api-key"), null);
    assert.deepEqual(errors, []);
    assert.equal(text, ANSWER);
  });
  await check("the answer is not stored", async () => {
    const { sent } = await ask([textStep()]);
    assert.equal(sent[0]?.body.store, false);
  });
  await check("model, effort and length are the agreed ones, without a reasoning summary", async () => {
    const { sent } = await ask([textStep()]);
    assert.equal(sent[0]?.body.model, "gpt-5.4");
    assert.deepEqual(sent[0].body.reasoning, { effort: "low" });
    assert.equal(sent[0].body.max_output_tokens, 8000);
  });
  await check("the settings change model, effort and length", async () => {
    Object.assign(process.env, { AI_DEPLOYMENT: "gpt-5.9", AI_REASONING_EFFORT: "medium", AI_MAX_OUTPUT_TOKENS: "4000" });
    try {
      const { sent } = await ask([textStep()]);
      assert.equal(sent[0]?.body.model, "gpt-5.9");
      assert.deepEqual(sent[0].body.reasoning, { effort: "medium" });
      assert.equal(sent[0].body.max_output_tokens, 4000);
    } finally {
      for (const name of ["AI_DEPLOYMENT", "AI_REASONING_EFFORT", "AI_MAX_OUTPUT_TOKENS"]) delete process.env[name];
    }
  });
  await check("the request has the prompt and 12 tools, and nothing about the user", async () => {
    const { sent } = await ask([textStep()]);
    const [request] = sent;
    assert.ok(request, "one request");
    const expected = ["include", "input", "max_output_tokens", "model", "reasoning", "store", "stream", "tool_choice", "tools"];
    assert.deepEqual(Object.keys(request.body).sort(), expected);
    assert.equal(request.body.tools.length, 12);
    assert.deepEqual(request.body.input.map((item) => item.role), ["developer", "user"]);
    assert.ok(!JSON.stringify([request.body, ...request.headers]).includes(USER));
  });
  await check("all 12 tools are sent with strict false, so optional fields stay optional", async () => {
    const { sent } = await ask([textStep()]);
    const tools = sent[0]?.body.tools ?? [];
    assert.equal(tools.length, 12);
    const others = tools.filter((tool) => tool.strict !== false).map((tool) => tool.name);
    assert.deepEqual(others, [], "tools without strict: false");
  });
  await check("the direct Foundry address gets exactly one /v1", async () => {
    process.env.AI_BASE_URL = FOUNDRY;
    try {
      const { sent } = await ask([textStep()]);
      const url = new URL(sent[0]?.url ?? "https://none.example");
      assert.equal(url.origin + url.pathname, `${FOUNDRY}/v1/responses`);
    } finally {
      process.env.AI_BASE_URL = GATEWAY;
    }
  });

  /* ── tools ───────────────────────────────────────────────────────── */

  await check("a tool round trip sends everything again and refers to nothing stored", async () => {
    const { sent, text, errors, trace } = await ask([toolStep(), textStep()]);
    assert.deepEqual(errors, []);
    assert.equal(text, ANSWER);
    assert.deepEqual(trace, ["count", "send", "count", "send"]);
    assert.deepEqual(sent[0].body.include, ["reasoning.encrypted_content"]);

    const { input, ...second } = sent[1].body;
    assert.equal(second.store, false);
    assert.ok(!("previous_response_id" in second) && !("conversation" in second));
    assert.deepEqual(
      input.map((item) => item.type ?? item.role),
      ["developer", "user", "reasoning", "function_call", "function_call_output"],
    );
    assert.deepEqual(input[2], { type: "reasoning", id: "rs_1", encrypted_content: "sealed-1", summary: [] });
    assert.equal(input[3].call_id, "call_1");
    assert.equal(input[4].call_id, "call_1");
    assert.match(String(input[4].output), /"operating_margin_pct":7\.5/);
  });
  await check("the agent stops after 8 steps", async () => {
    const { sent, logged } = await ask(Array.from({ length: 9 }, (_, i) => toolStep(i + 1)));
    assert.equal(sent.length, 8);
    assert.equal(logged("answer")[0]?.finishReason, "tool-calls");
  });

  /* ── refused requests ────────────────────────────────────────────── */

  await check("the token limit is retried once, and the retry is counted", async () => {
    const { trace, text, errors } = await ask([refusal(TOKEN_LIMIT, { "retry-after-ms": "1" }), textStep()]);
    assert.deepEqual(trace, ["count", "send", "count", "send"]);
    assert.deepEqual(errors, []);
    assert.equal(text, ANSWER);
  });
  await check("the token limit twice is busy, without a third request", async () => {
    const again = () => refusal(TOKEN_LIMIT, { "retry-after-ms": "1" });
    const { trace, errors } = await ask([again(), again(), textStep()]);
    assert.deepEqual(trace, ["count", "send", "count", "send"]);
    assert.deepEqual(errors.map(errorKind), ["busy"]);
  });
  await check("the cost limit is cost-limit, without a retry", async () => {
    const { trace, errors } = await ask([refusal(COST_LIMIT), textStep()]);
    assert.deepEqual(trace, ["count", "send"]);
    assert.deepEqual(errors.map(errorKind), ["cost-limit"]);
  });
  await check("a used-up daily limit is daily-limit and sends nothing", async () => {
    const takeCall = async () => {
      throw new DailyLimitError("no requests left");
    };
    const { trace, errors } = await ask([textStep()], { takeCall });
    assert.deepEqual(trace, ["count"]);
    assert.deepEqual(errors.map(errorKind), ["daily-limit"]);
  });
  await check("a daily limit that ends before the retry is daily-limit", async () => {
    let left = 1;
    const takeCall = async () => {
      if (left-- === 0) throw new DailyLimitError("no requests left");
    };
    const { trace, errors } = await ask([refusal(TOKEN_LIMIT, { "retry-after-ms": "1" }), textStep()], { takeCall });
    assert.deepEqual(trace, ["count", "send", "count"]);
    assert.deepEqual(errors.map(errorKind), ["daily-limit"]);
  });

  /* ── errors in the middle of a stream ────────────────────────────── */

  const broken: [name: string, event: StreamEvent, kind: AgentErrorKind][] = [
    [
      "an error event",
      { type: "error", error: { type: "tokens", code: "rate_limit_exceeded", message: "slow down" } },
      "busy",
    ],
    ["an error event without an inner object", { type: "error", code: "content_filter", message: "filtered" }, "blocked-text"],
    [
      "a failed response",
      { type: "response.failed", response: { error: { code: "rate_limit_exceeded", message: "slow down" } } },
      "busy",
    ],
  ];
  for (const [name, event, kind] of broken) {
    await check(`${name} in the middle of a stream is ${kind}, without a retry`, async () => {
      const { trace, text, errors, logged } = await ask([sse([...textStart("Half an "), event]), textStep()]);
      assert.deepEqual(trace, ["count", "send"]);
      assert.equal(text, "Half an ");
      assert.deepEqual(errors.map(errorKind), [kind]);
      assert.equal(logged("answer")[0]?.finishReason, "error");
    });
  }

  /* ── sign-in ─────────────────────────────────────────────────────── */

  await check("the identity of the app signs in for AI_TOKEN_SCOPE", async () => {
    const asked: URLSearchParams[] = [];
    // Stands for the identity service that App Service runs next to the app.
    const server = createServer((req, res) => {
      asked.push(new URL(req.url ?? "", "http://localhost").searchParams);
      const expires_on = String(Math.floor(Date.now() / 1000) + 3600);
      res.setHeader("content-type", "application/json");
      res.end(JSON.stringify({ access_token: "identity-token", expires_on, token_type: "Bearer" }));
    });
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    process.env.AZURE_CLIENT_ID = "app-identity";
    process.env.IDENTITY_ENDPOINT = `http://127.0.0.1:${(server.address() as AddressInfo).port}/token`;
    process.env.IDENTITY_HEADER = "local";
    try {
      const { sent, errors } = await ask([textStep()], { ownToken: true });
      assert.deepEqual(errors, []);
      assert.equal(sent[0]?.headers.get("authorization"), "Bearer identity-token");
      assert.equal(asked[0].get("resource"), SCOPE.replace("/.default", ""));
      assert.equal(asked[0].get("client_id"), "app-identity");
    } finally {
      server.close();
    }
  });

  /* ── log lines ───────────────────────────────────────────────────── */

  await check("a good answer logs one line per request and one for the answer", async () => {
    const { lines, logged } = await ask([toolStep(), textStep()]);
    assert.equal(lines.length, 3, lines.join("\n"));

    const [first, second] = logged("model-request");
    assert.deepEqual({ ...first, ms: 0 }, { event: "model-request", status: 200, ms: 0, remainingTokens: "98765" });
    assert.deepEqual({ ...second, ms: 0 }, { event: "model-request", status: 200, ms: 0 });

    const [answer] = logged("answer");
    for (const line of [first, second, answer]) assert.equal(typeof line?.ms, "number");
    assert.deepEqual(
      { ...answer, ms: 0 },
      {
        event: "answer",
        surface: "web",
        user: USER,
        model: "gpt-5.4",
        steps: 2,
        inputTokens: 2200,
        cachedTokens: 1400,
        outputTokens: 130,
        reasoningTokens: 40,
        ms: 0,
        finishReason: "stop",
      },
    );
  });
  await check("an answer that fails in its second step still logs the tokens of the first", async () => {
    const { errors, logged } = await ask([toolStep(), refusal(COST_LIMIT)]);
    assert.deepEqual(errors.map(errorKind), ["cost-limit"]);
    assert.deepEqual(logged("model-request").map((line) => line.status), [200, 403]);
    assert.deepEqual(logged("answer-error").map((line) => line.kind), ["cost-limit"]);
    const answers = logged("answer").map(({ steps, inputTokens, finishReason }) => ({ steps, inputTokens, finishReason }));
    assert.deepEqual(answers, [{ steps: 1, inputTokens: 1000, finishReason: "error" }]);
  });
  await check("no line contains a question, an answer, a token, an address or a cost", () => {
    assert.ok(everyLine.length > 20, `only ${everyLine.length} lines`);
    const secrets = [QUESTION, "Skilled Nursing", "Half an", "sealed-", TOKEN, "identity-token", "gateway.example", COST];
    for (const line of everyLine) {
      for (const secret of secrets) assert.ok(!line.includes(secret), `"${secret}" is in: ${line.slice(0, 200)}`);
    }
  });

  console.log(failures === 0 ? "\nAll checks passed." : `\n${failures} check(s) failed.`);
  process.exit(failures === 0 ? 0 : 1);
}

void main();
