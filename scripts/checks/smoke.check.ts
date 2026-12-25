/*
 * Checks for the test script (scripts/smoke) and the Teams package (teams,
 * scripts/teams-package.mjs). Starts a small fake server, no Azure. Run with:
 *   pnpm exec tsx scripts/checks/smoke.check.ts
 * Exits 1 when a check fails. The self-test runs only in GitHub Actions.
 */
import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { existsSync, mkdtempSync, readdirSync, readFileSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import {
  createUIMessageStreamResponse,
  parseJsonEventStream,
  uiMessageChunkSchema,
  type UIMessageChunk,
} from "ai";
// Comes with eslint. The schema of Microsoft needs a validator, and no package may be added.
import Ajv from "ajv";
import { AgentTimeoutError, userMessageFor } from "../../src/lib/agent/errors";
import { DailyLimitError } from "../../src/lib/agent/budget";
import financial from "../../src/lib/financial-data.json";
import { FACILITIES, SURVEYS, SURVEYS_BY_DATE_DESC, categoryFor } from "../../src/lib/mock-data";
import questionFile from "../smoke/questions.json";
import * as smokeModule from "../smoke/smoke.mjs";

type Fact = { near?: string; value?: number | string; text?: string; pattern?: string; from?: string };
type Question = {
  id: string;
  test: string;
  ask: string;
  thread?: "list" | "last";
  expect: Fact[];
  forbid?: string[];
  chart?: boolean;
  refusal?: boolean;
  minLength?: number;
};
type Answer = {
  text: string;
  pieces: number;
  seconds: number;
  finishReason: string | null;
  errors: string[];
};
const smoke = smokeModule as unknown as {
  MAX_QUESTIONS: number;
  readAnswer(res: Response): Promise<Answer>;
  judge(question: Question, answer: Answer): string[];
  limitIn(text: string): "busy" | "daily" | "cost" | null;
  startFakeServer(fault?: string): Promise<{ url: string; close(): Promise<void> }>;
};
const questions = questionFile.questions as unknown as Question[];

const ROOT = path.resolve(__dirname, "../..");
const inRoot = (...parts: string[]) => path.join(ROOT, ...parts);
const NO_ID = "00000000-0000-0000-0000-000000000000";
const SCHEMA_URL =
  "https://developer.microsoft.com/json-schemas/teams/v1.30/MicrosoftTeams.schema.json";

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

/* ── expected facts ────────────────────────────────────────────────── */

const newestFleming = SURVEYS_BY_DATE_DESC.find((s) => s.facilityId === "fleming-island")!;
const infection = newestFleming.deficiencies.find(
  (d) => categoryFor(d.ftag) === "Infection Prevention & Control",
)!;
const surveyFacts = {
  flemingBeds: FACILITIES.find((f) => f.id === "fleming-island")!.censusBeds,
  infectionTag: infection.ftag,
  infectionGrade: infection.scopeSeverity,
  infectionSeverity: infection.severity,
};
const valueAt = (from: string): unknown =>
  from
    .split(".")
    .reduce<unknown>((o, key) => (o as Record<string, unknown> | undefined)?.[key], {
      ...financial,
      survey: surveyFacts,
    });

function questionChecks() {
  assert.ok(questions.length > 0 && questions.length <= 16, `${questions.length} questions`);
  assert.equal(smoke.MAX_QUESTIONS, 16);
  assert.equal(new Set(questions.map((q) => q.id)).size, questions.length, "ids are unique");
  const tests = new Set(questions.map((q) => q.test));
  assert.deepEqual([...tests].sort(), ["T10", "T11", "T12", "T13", "T14", "T8", "T9"]);
  for (const mode of ["list", "last"]) {
    assert.equal(questions.filter((q) => q.thread === mode).length, 3, `thread "${mode}"`);
  }
}

function factChecks() {
  const seen = new Map<string, unknown>();
  for (const q of questions) {
    for (const fact of q.expect) {
      if (fact.value !== undefined) assert.ok(fact.from, `${q.id}: ${fact.value} names no source`);
      if (!fact.from) continue;
      const expected = fact.value ?? fact.text;
      const actual = valueAt(fact.from);
      if (typeof expected === "string" && typeof actual === "string") {
        assert.equal(expected.toLowerCase(), actual.toLowerCase(), `${q.id}: ${fact.from}`);
      } else {
        assert.equal(expected, actual, `${q.id}: ${fact.from}`);
      }
      seen.set(fact.from, expected);
    }
  }
  // The facts of the test plan, so that none of them can disappear unnoticed.
  const planned: Record<string, unknown> = {
    "service_line_benchmarks.Skilled Nursing.operating_margin_pct": 7.5,
    "service_line_benchmarks.Assisted Living.operating_margin_pct": 12.3,
    "service_line_benchmarks.Home Health.operating_margin_pct": 9.3,
    "service_line_benchmarks.Hospice.operating_margin_pct": 12.4,
    "service_line_benchmarks.Rehabilitation.operating_margin_pct": 10.2,
    "state_summary.GA.citations_12m": 48,
    "state_summary.MD.citations_12m": 28,
    "survey.infectionTag": "F0880",
    "survey.infectionGrade": "L",
    "survey.infectionSeverity": "Immediate Jeopardy",
  };
  for (const [from, value] of Object.entries(planned)) {
    assert.equal(seen.get(from), value, `planned fact ${from}`);
  }
}

/* ── stream format of the ai package ───────────────────────────────── */

const streamOf = (parts: UIMessageChunk[]) =>
  createUIMessageStreamResponse({
    stream: new ReadableStream({
      start(controller) {
        for (const part of parts) controller.enqueue(part);
        controller.close();
      },
    }),
  });

async function readerCheck() {
  const good = await smoke.readAnswer(
    streamOf([
      { type: "start", messageId: "m1" },
      { type: "start-step" },
      { type: "tool-input-available", toolCallId: "c1", toolName: "get_facility", input: {} },
      { type: "tool-output-available", toolCallId: "c1", output: { note: "not part of the text" } },
      { type: "finish-step" },
      { type: "start-step" },
      { type: "text-start", id: "t1" },
      { type: "text-delta", id: "t1", delta: "Größe\n\n" },
      { type: "text-delta", id: "t1", delta: "data: 7.5%" },
      { type: "text-end", id: "t1" },
      { type: "finish-step" },
      { type: "finish", finishReason: "stop" },
    ]),
  );
  assert.equal(good.text, "Größe\n\ndata: 7.5%");
  assert.equal(good.finishReason, "stop");
  assert.deepEqual(good.errors, []);

  const broken = await smoke.readAnswer(
    streamOf([
      { type: "start" },
      { type: "error", errorText: "A clear sentence." },
      { type: "finish", finishReason: "error" },
    ]),
  );
  assert.deepEqual(broken.errors, ["A clear sentence."]);
  assert.equal(broken.finishReason, "error");
}

async function fakeStreamCheck() {
  const reference = streamOf([]);
  for (const [fault, wanted] of [
    ["none", "text-delta"],
    ["daily-limit", "error"],
  ]) {
    const server = await smoke.startFakeServer(fault);
    try {
      const res = await fetch(`${server.url}/api/agent`, {
        method: "POST",
        body: JSON.stringify({
          messages: [{ id: "m1", role: "user", parts: [{ type: "text", text: questions[0]?.ask }] }],
        }),
      });
      assert.equal(res.status, 200);
      for (const header of ["content-type", "x-vercel-ai-ui-message-stream"]) {
        assert.equal(res.headers.get(header), reference.headers.get(header), header);
      }
      const types: string[] = [];
      const parts = parseJsonEventStream({ stream: res.body!, schema: uiMessageChunkSchema });
      const reader = parts.getReader();
      for (let next = await reader.read(); !next.done; next = await reader.read()) {
        assert.ok(next.value.success, "a part does not fit the schema of the ai package");
        types.push(next.value.value.type);
      }
      assert.ok(types.includes(wanted), `${fault}: ${wanted} in ${types.join(", ")}`);
      assert.equal(types[0], "start");
      assert.equal(types.at(-1), "finish");
    } finally {
      await server.close();
    }
  }
}

function limitCheck() {
  const cases: [error: unknown, limit: string | null][] = [
    [new DailyLimitError(), "daily"],
    [{ statusCode: 403, message: "LLM cost quota is exceeded. Try again in 3 minutes." }, "cost"],
    [{ statusCode: 429 }, "busy"],
    [new AgentTimeoutError("too slow"), null],
    [{ code: "content_filter" }, null],
    [new Error("boom"), null],
  ];
  for (const [error, limit] of cases) {
    const text = userMessageFor(error);
    assert.equal(smoke.limitIn(text), limit, text);
  }
}

/* ── judging an answer ─────────────────────────────────────────────── */

function judgeCheck() {
  const margins = questions.find((q) => q.test === "T8");
  assert.ok(margins, "no question for T8");
  const table = (skilled: string) => `| Line | Locations | Margin |
|---|---|---|
| **Skilled Nursing** | 96 | **${skilled}%** |
| Assisted Living | 30 | 12.3% |
| Home Health | 29 | 9.3% |
| Hospice | 13 | 12.4% |
| Rehabilitation | 12 | 10.2% |

Source: service-line benchmarks`;
  const chart = (data: number[]) =>
    "\n```chart\n" +
    JSON.stringify({
      type: "bar",
      labels: ["Skilled Nursing", "Assisted Living", "Home Health", "Hospice", "Rehabilitation"],
      datasets: [{ label: "Operating margin %", data }],
    }) +
    "\n```\n";
  const right = [7.5, 12.3, 9.3, 12.4, 10.2];
  const findings = (text: string, finishReason = "stop", errors: string[] = []) =>
    smoke.judge(margins, { text, pieces: 9, seconds: 3, finishReason, errors }).length;

  assert.equal(findings(table("7.5") + chart(right)), 0, "a correct answer");
  assert.ok(findings(table("17.5") + chart(right)) > 0, "17.5 instead of 7.5");
  assert.ok(findings(table("7.55") + chart(right)) > 0, "7.55 instead of 7.5");
  assert.ok(findings(table("7.5")) > 0, "no chart");
  assert.ok(findings(table("7.5") + chart([7.5, 12.4, 9.3, 12.3, 10.2])) > 0, "swapped in the chart");
  assert.ok(findings(table("7.5") + chart(right), "length") > 0, "cut answer");
  assert.ok(findings(table("7.5") + chart(right), "stop", ["A sentence."]) > 0, "error part");
  assert.ok(findings("I can’t answer this with confidence because of X.") > 0, "refusal");
}

function selfTestCheck() {
  const run = spawnSync(process.execPath, [inRoot("scripts/smoke/smoke.mjs"), "--self-test"], {
    encoding: "utf8",
    timeout: 120_000,
  });
  const output = `${run.stdout}${run.stderr}`;
  const planted = [...output.matchAll(/^ {2}✓ planted fault "([^"]+)": (.+)$/gm)];
  assert.deepEqual(
    planted.map(([, name, result]) => `${name}: ${result}`),
    [
      "buffered stream: exit code 1, failed T7",
      "wrong number: exit code 1, failed T8",
      "missing DRAFT label: exit code 1, failed T12",
      "old commit: exit code 1, failed T5",
      "permanent 429: exit code 2, failed nothing",
    ],
    output,
  );
  assert.match(output, /^ {2}✓ healthy server: exit code 0, failed nothing$/m);
  assert.equal(run.status, 0, output);
}

/* ── Teams package ─────────────────────────────────────────────────── */

const template = () => readFileSync(inRoot("teams/manifest.template.json"), "utf8");
const manifestWithoutId = () => JSON.parse(template().replaceAll("{{BOT_ID}}", NO_ID));

async function officialSchema(): Promise<Record<string, unknown>> {
  for (let attempt = 1; ; attempt++) {
    try {
      const res = await fetch(SCHEMA_URL, { signal: AbortSignal.timeout(15_000) });
      assert.equal(res.status, 200, "status of the schema");
      return (await res.json()) as Record<string, unknown>;
    } catch (e) {
      if (attempt === 3) throw new Error(`the official schema could not be loaded: ${e}`);
    }
  }
}

async function manifestCheck() {
  const schema = await officialSchema();
  // It says draft-04 but uses "const", so it is read with the newer rules.
  delete schema.$schema;
  const validate = new Ajv({ allErrors: true, unknownFormats: "ignore" }).compile(schema);
  const manifest = manifestWithoutId();
  assert.ok(validate(manifest), JSON.stringify(validate.errors, null, 2));
  assert.ok(!validate({ ...manifest, manifestVersion: "1.29" }), "the schema accepts everything");

  assert.equal(manifest.$schema, SCHEMA_URL);
  assert.equal(manifest.bots.length, 1);
  assert.equal(manifest.bots[0].botId, NO_ID);
  assert.deepEqual(manifest.bots[0].scopes, ["personal"]);
  for (const list of manifest.bots[0].commandLists ?? []) assert.deepEqual(list.scopes, ["personal"]);
  for (const other of ["configurableTabs", "staticTabs", "composeExtensions"]) {
    assert.equal(manifest[other], undefined, other);
  }
}

function iconCheck() {
  for (const [file, size] of [["color.png", 192], ["outline.png", 32]] as const) {
    assert.ok(existsSync(inRoot("teams", file)), `teams/${file} is missing`);
    const png = readFileSync(inRoot("teams", file));
    assert.equal(png.subarray(1, 4).toString("latin1"), "PNG", file);
    assert.deepEqual([png.readUInt32BE(16), png.readUInt32BE(20)], [size, size], file);
  }
}

function packageCheck() {
  const botId = "00000000-0000-4000-8000-00000000abcd";
  const build = (folder: string, id?: string) => {
    const env = { ...process.env };
    delete env.BOT_CLIENT_ID;
    if (id !== undefined) env.BOT_CLIENT_ID = id;
    const run = spawnSync(process.execPath, [inRoot("scripts/teams-package.mjs"), folder], {
      encoding: "utf8",
      env,
    });
    return { status: run.status, output: `${run.stdout}${run.stderr}` };
  };
  const outside = mkdtempSync(path.join(tmpdir(), "teams-package-"));

  const good = build(outside, botId);
  assert.equal(good.status, 0, good.output);
  assert.ok(!good.output.includes(botId), "the bot ID is printed");
  const zips = readdirSync(outside);
  assert.equal(zips.length, 1);
  const zip = path.join(outside, zips[0]);
  execFileSync("unzip", ["-tq", zip]);
  const names = execFileSync("unzip", ["-Z1", zip], { encoding: "utf8" }).trim().split("\n");
  assert.deepEqual(names.sort(), ["color.png", "manifest.json", "outline.png"]);
  const manifest = JSON.parse(execFileSync("unzip", ["-p", zip, "manifest.json"], { encoding: "utf8" }));
  assert.equal(manifest.bots[0].botId, botId);
  assert.ok(!JSON.stringify(manifest).includes("{{"), "a placeholder is left");
  assert.deepEqual(execFileSync("unzip", ["-p", zip, "color.png"]), readFileSync(inRoot("teams/color.png")));

  for (const folder of [ROOT, inRoot("teams"), inRoot("scripts/out/new"), "teams"]) {
    const refused = build(folder, botId);
    assert.equal(refused.status, 1, `${folder} is accepted`);
    assert.match(refused.output, /inside a repository/);
  }
  const empty = mkdtempSync(path.join(tmpdir(), "teams-package-"));
  for (const id of [undefined, "", "not-an-id", NO_ID]) {
    const refused = build(empty, id);
    assert.equal(refused.status, 1, `ID "${id}" is accepted`);
    assert.match(refused.output, /BOT_CLIENT_ID/);
  }
  assert.deepEqual(readdirSync(empty), []);
  assert.ok(!existsSync(inRoot("scripts/out/new")));
}

function idCheck() {
  const files = ["teams", "scripts"].flatMap((folder) =>
    readdirSync(inRoot(folder), { recursive: true, encoding: "utf8" })
      .map((name) => path.join(folder, name))
      .filter((name) => statSync(inRoot(name)).isFile()),
  );
  assert.ok(files.length >= 8, files.join(", "));
  const found = files.filter((name) =>
    [...readFileSync(inRoot(name), "latin1").matchAll(/[0-9a-f]{8}(-[0-9a-f]{4}){3}-[0-9a-f]{12}/gi)].some(
      ([id]) => !id.startsWith("00000000-0000-"),
    ),
  );
  assert.deepEqual(found, [], "files with an ID");
  assert.match(template(), /"botId": "\{\{BOT_ID\}\}"/);
}

async function main() {
  await check("the questions cover the test plan and stay within 16", questionChecks);
  await check("the expected facts equal the data files", factChecks);
  await check("the reader understands the stream of the ai package", readerCheck);
  await check("the fake server streams in the format of the ai package", fakeStreamCheck);
  await check("the sentences of the usage limits are recognised", limitCheck);
  await check("wrong, cut and refused answers are found", judgeCheck);
  await check("the self-test finds exactly the five planted faults", selfTestCheck);
  await check("the Teams manifest fits the official schema 1.30, personal chat only", manifestCheck);
  await check("the icons have the right sizes", iconCheck);
  await check("the Teams package is complete, stays outside and hides the ID", packageCheck);
  await check("no app ID is in teams and scripts", idCheck);

  // TEMPORARY: facts to choose the questions from.
  for (const s of SURVEYS_BY_DATE_DESC) {
    if (s.facilityId === "fleming-island" || s.deficiencies.some((d) => d.severity === "Immediate jeopardy" || d.ftag === "F0686"))
      console.log(s.facilityId, s.pocStatus, s.deficiencies.map((d) => `${d.ftag} ${d.scopeSeverity} "${d.narrative.slice(0, 60)}"`).join(" | "));
  }
  console.log(SURVEYS.length, "surveys");

  console.log(failures === 0 ? "\nAll checks passed." : `\n${failures} check(s) failed.`);
  process.exit(failures === 0 ? 0 : 1);
}

void main();
