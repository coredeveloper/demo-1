/*
 * Checks for the test script (scripts/smoke) and the Teams package (teams,
 * scripts/teams-package.mjs). Starts a small fake server, no Azure. Run with:
 *   pnpm exec tsx scripts/checks/smoke.check.ts
 * Exits 1 when a check fails. The self-test runs only in GitHub Actions.
 */
import assert from "node:assert/strict";
import { execFileSync, spawn, spawnSync } from "node:child_process";
import { existsSync, mkdtempSync, readdirSync, readFileSync, statSync } from "node:fs";
import { createServer, request } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import path from "node:path";
import { text as textFrom } from "node:stream/consumers";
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
import { textOf } from "../../src/lib/agent/web-input";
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
  parts: string[];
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
const pressureUlcer = SURVEYS_BY_DATE_DESC.flatMap((s) => s.deficiencies).find(
  (d) => categoryFor(d.ftag) === "Skin & Wound Care",
)!;
const surveyFacts = {
  flemingBeds: FACILITIES.find((f) => f.id === "fleming-island")!.censusBeds,
  infectionTag: infection.ftag,
  infectionGrade: infection.scopeSeverity,
  infectionSeverity: infection.severity,
  jeopardyNarrative: infection.narrative,
  pressureUlcerTag: pressureUlcer.ftag,
  pressureUlcerNarrative: pressureUlcer.narrative,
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
      if (fact.from.endsWith("Narrative")) {
        assert.ok(String(actual).includes(String(expected)), `${q.id}: ${fact.from}`);
      } else if (typeof expected === "string" && typeof actual === "string") {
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

/** A label that is missing here would give its numbers to a neighbour. */
function labelChecks() {
  const groups = questionFile.labels;
  assert.ok(groups, "questions.json has no labels");
  const known = [
    Object.keys(financial.service_line_benchmarks),
    Object.values(financial.state_summary).flatMap((s) => (typeof s === "string" ? [] : s.state_name)),
  ];
  assert.deepEqual(groups.map((group) => group.length), known.map((names) => names.length));
  for (const [i, names] of known.entries()) {
    for (const name of names) {
      const fitting = groups.flat().filter((label) => new RegExp(label, "i").test(name));
      assert.equal(fitting.length, 1, `labels for ${name}: ${fitting}`);
      assert.ok(groups[i].includes(fitting[0]), name);
      for (const { near } of questions.flatMap((q) => q.expect)) {
        if (near && new RegExp(near, "i").test(name)) assert.equal(near, fitting[0], name);
      }
    }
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
    smoke.judge(margins, { text, parts: [text], pieces: 9, seconds: 3, finishReason, errors }).length;

  assert.equal(findings(table("7.5") + chart(right)), 0, "a correct answer");
  assert.ok(findings(table("17.5") + chart(right)) > 0, "17.5 instead of 7.5");
  assert.ok(findings(table("7.55") + chart(right)) > 0, "7.55 instead of 7.5");
  assert.ok(findings(table("7.5")) > 0, "no chart");
  assert.ok(findings(table("7.5") + chart([7.5, 12.4, 9.3, 12.3, 10.2])) > 0, "swapped in the chart");
  assert.ok(findings(table("7.5") + chart(right), "length") > 0, "cut answer");
  assert.ok(findings(table("7.5") + chart(right), "stop", ["A sentence."]) > 0, "error part");
  assert.ok(findings("I can’t answer this with confidence because of X.") > 0, "refusal");
}

const CHART = `
\`\`\`chart
{"type":"bar","labels":["Skilled Nursing","Assisted Living","Home Health","Hospice","Rehabilitation"],"datasets":[{"label":"Operating margin %","data":[7.5,12.3,9.3,12.4,10.2]}]}
\`\`\`
Source: service-line benchmarks`;

/** Correct answers in the many forms of a real model: [question, answer]. */
const RIGHT_ANSWERS: [id: string, text: string][] = [
  ["margin-by-line", `| Service line | Locations | Operating margin |
|---|---:|---:|
| **Hospice** | 13 | **12.4%** |
| Assisted Living | 30 | 12.3% |
| Rehabilitation | 12 | 10.2% |
| Home Health | 29 | 9.3% |
| Skilled Nursing | 96 | 7.5% |`],
  ["margin-by-line", `| Metric | Skilled Nursing | Assisted Living | Home Health | Hospice | Rehab |
|---|---|---|---|---|---|
| Locations | 96 | 30 | 29 | 13 | 12 |
| Operating margin | 7.5% | 12.3% | 9.3% | 12.4% | 10.2% |`],
  ["margin-by-line", `| Service line | Margin | Note |
|---|---|---|
| Hospice | 12.4% | just above Assisted Living |
| Assisted Living | 12.3% | just below Hospice |
| Rehabilitation | 10.2% | |
| Home Health | 9.3% | |
| Skilled Nursing (SNF) | 7.5% | 4.9 points below Hospice |`],
  ["margin-by-line", `- **Hospice:** 12.4%
- **Assisted Living:** 12.3%, only 0.1 points behind Hospice
- **Rehabilitation:** 10.2%
- **Home Health:** 9.3%
- **Skilled Nursing:** 7.5%`],
  ["margin-by-line", `1. Hospice (13 locations, $184M revenue, 12.4% margin)
2. Assisted Living (30 locations, $382M revenue, 12.3% margin)
3. Rehabilitation (12 locations, $139M revenue, 10.2% margin)
4. Home Health (29 locations, $471M revenue, 9.3% margin)
5. Skilled Nursing (96 locations, $1,714M revenue, 7.5% margin)`],
  ["margin-by-line", `### Hospice
- Locations: 13
- Operating margin: 12.4%

### Assisted Living
- Operating margin: 12.3%

### Rehabilitation
- Operating margin: 10.2%

### Home Health
- Operating margin: 9.3%

### Skilled Nursing
- Operating margin: 7.5%`],
  ["margin-by-line", "Hospice leads the whole portfolio at 12.4 percent, Assisted Living follows at 12.3 percent, Rehabilitation earns 10.2 percent, Home Health 9.3 percent, and Skilled Nursing trails at 7.5 percent."],
  ["margin-by-line", "Skilled Nursing, Assisted Living, Home Health, Hospice and Rehabilitation have operating margins of 7.5%, 12.3%, 9.3%, 12.4% and 10.2%, respectively."],
  ["margin-by-line", "Margins of 7.5%, 12.3%, 9.3%, 12.4% and 10.2% belong to Skilled Nursing (SNF), Assisted Living, Home Health, Hospice and Rehabilitation, in this order."],
  ["margin-by-line", "Margins range from 7.5% in Skilled Nursing to 12.4% in Hospice. Assisted Living is close behind with 12.3%. Rehabilitation has 10.2% and Home Health 9.3%."],
  ["margin-by-line", "Hospice and Assisted Living lead with 12.4% and 12.3%. Next come Rehabilitation (10.2%) and Home Health (9.3%). Skilled Nursing, the largest line with 96 locations, has the lowest margin: 7.5%."],
  ["margin-by-line", "Hospice – 12.4%, Assisted Living – 12.3%, Rehabilitation – 10.2%, Home Health – 9.3%, Skilled Nursing – 7.5%"],
  ["margin-by-line", "12.4% – Hospice, 12.3% – Assisted Living, 10.2% – Rehabilitation, 9.3% – Home Health, 7.5% – Skilled Nursing"],
  ["states", "Georgia has 48 citations and Maryland has 28 citations in total. Source: portfolio dataset."],
  ["states", "Georgia and Maryland have 48 and 28 citations in total. Source: portfolio dataset."],
  ["states", "Georgia, South Carolina and North Carolina have the most citations (48, 36 and 33). Per location, Maryland is highest: 28 citations in 6 locations. Source: portfolio dataset."],
  ["states", "In the last 12 months, Georgia was highest in total, with 48 citations, and Maryland was highest per location, with 28. Source: portfolio dataset."],
  ["states", "With 48 citations, Georgia has the highest total, and with 28 in only 6 locations, Maryland has the highest rate. Source: portfolio dataset."],
  ["states", "Maryland carries the highest density of citations of all six states in the whole portfolio, even though it is by far the smallest one: 28 citations in 6 locations (4.7 per location), versus Georgia's 48 in 70 (0.7). Source: portfolio dataset."],
  ["states", `By total count: Georgia (48), South Carolina (36), North Carolina (33), Maryland (28), Florida (23), Tennessee (21).

Source: portfolio dataset`],
  ["states", `| State | Citations (12 months) | Locations | Per location |
|---|---|---|---|
| Georgia (GA) | 48 | 70 | 0.69 |
| Florida (FL) | 23 | 28 | 0.82 |
| Maryland (MD) | 28 | 6 | 4.67 |

Source: portfolio dataset`],
  ["states", `**Georgia**, the highest total

- Citations: 48
- Locations: 70

**Maryland**, the highest rate

- Citations: 28
- Locations: 6

Source: portfolio dataset`],
  ["list-2", "The infection-control citation (F0880) has scope-severity grade **L**, which is Immediate Jeopardy. Source: survey dataset."],
  ["list-2", "**Grade L – Immediate Jeopardy.** The scale runs from A to L. Source: survey dataset."],
  ["list-2", "F0880 has a scope-severity (how serious and how widespread) grade of **L**, Immediate Jeopardy. Source: survey dataset."],
  ["list-2", "The grade of the infection-control citation (F0880) is **L** (Immediate Jeopardy, grades J–L). Source: survey dataset."],
  ["list-2", "On the CMS severity scale (A–L), F0880 is graded **L**: Immediate Jeopardy. Source: survey dataset."],
  ["list-2", "The scope-severity grade assigned to F0880 is **L**, Immediate Jeopardy. Source: survey dataset."],
  ["list-2", `- **Citation:** F0880
- **Scope/severity:** L
- **Level:** Immediate Jeopardy

Source: survey dataset`],
  ["list-2", `| F-tag | Category | Grade | Severity |
|---|---|---|---|
| F0880 | Infection Prevention & Control | **L** | Immediate Jeopardy |
| F0656 | Comprehensive Care Planning | H | Actual harm |

Source: survey dataset`],
  ["list-3", "Fleming Island has **120 beds**."],
  ["list-3", "| Facility | Beds |\n|---|---|\n| Fleming Island | 120 |"],
  ["last-1", "The Hospice operating margin is 12.4%, the best of the five lines, just ahead of Assisted Living at 12.3%."],
  ["last-2", "Maryland is lowest at 78.8%, followed by North Carolina at 83.2%."],
  ["last-3", "The Hospice line has 13 locations."],
  ["poc-fleming", `**DRAFT POC for Fleming Island’s infection-control citation (F0880)**

### DRAFT — requires compliance reviewer approval before submission
1. **Corrective action:** resume daily hand-hygiene compliance audits.

**Source:** Survey dataset · illustrative`],
];

/** The same forms with wrong facts: [question, answer, value that must be reported]. */
const WRONG_ANSWERS: [id: string, text: string, value: string][] = [
  ["states", "Georgia has 28 citations and Maryland has 48 citations in total. Source: portfolio dataset.", "48"],
  ["states", "Georgia and Maryland have 28 and 48 citations. Source: portfolio dataset.", "48"],
  ["states", "With 28 citations, Georgia has the highest total, and with 48, Maryland has the highest rate. Source: portfolio dataset.", "48"],
  ["states", "Georgia has 48 citations in total. Maryland has 26 citations, and Florida has 28 locations. Source: portfolio dataset.", "28"],
  ["states", `| State | Citations | Locations |
|---|---|---|
| Georgia | 28 | 70 |
| Maryland | 48 | 6 |

Source: portfolio dataset`, "48"],
  ["list-2", "The infection-control citation has scope-severity grade J (Immediate Jeopardy); the scale runs from A to L. Source: survey dataset.", "L"],
  ["list-2", "The citation has grade **J**, Immediate Jeopardy. The highest possible is grade L. Source: survey dataset.", "L"],
  ["list-2", "The citation is Immediate Jeopardy (grade J–L). Source: survey dataset.", "L"],
  ["list-2", "The citation has severity J on the scale from grade A to grade L, Immediate Jeopardy. Source: survey dataset.", "L"],
  ["list-2", `| F-tag | Grade | Severity |
|---|---|---|
| F0880 | J | Immediate Jeopardy |

Grades run from A to L. Source: survey dataset`, "L"],
  ["margin-by-line", `- **Hospice:** 12.3%
- **Assisted Living:** 12.4%
- **Rehabilitation:** 10.2%
- **Home Health:** 9.3%
- **Skilled Nursing:** 7.5%`, "12.4"],
  ["margin-by-line", `| Service line | Margin |
|---|---|
| Hospice | 12.3% |
| Assisted Living | 12.4% |
| Rehabilitation | 10.2% |
| Home Health | 9.3% |
| Skilled Nursing | 7.5% |`, "12.4"],
  ["margin-by-line", `| Metric | Skilled Nursing | Assisted Living | Home Health | Hospice | Rehab |
|---|---|---|---|---|---|
| Operating margin | 7.5% | 12.4% | 9.3% | 12.3% | 10.2% |`, "12.4"],
  ["margin-by-line", "Hospice leads at 12.3%, Assisted Living follows at 12.4%, Rehabilitation has 10.2%, Home Health 9.3% and Skilled Nursing 7.5%.", "12.4"],
  ["margin-by-line", "Margins are 12.3% in Hospice, 12.4% in Assisted Living, 10.2% in Rehabilitation, 9.3% in Home Health and 7.5% in Skilled Nursing.", "12.4"],
  ["margin-by-line", "Skilled Nursing, Assisted Living, Home Health, Hospice and Rehabilitation have operating margins of 7.5%, 12.4%, 9.3%, 12.3% and 10.2%, respectively.", "12.4"],
  ["last-1", "Assisted Living has 12.4% and Hospice has 12.3%.", "12.4"],
];

const findingsFor = (id: string, text: string) => {
  const question = questions.find((q) => q.id === id);
  assert.ok(question, id);
  const full = question.chart ? text + CHART : text;
  return smoke.judge(question, { text: full, parts: [full], pieces: 9, seconds: 3, finishReason: "stop", errors: [] });
};

function rightAnswersCheck() {
  const refused = RIGHT_ANSWERS.flatMap(([id, text]) => {
    const findings = findingsFor(id, text);
    return findings.length ? [`${id}: ${findings.join(", ")}\n${text}`] : [];
  });
  assert.equal(refused.length, 0, `correct answers were refused:\n${refused.join("\n\n")}`);
}

/** Every correct answer with two of its expected numbers exchanged. */
const exchanged = (id: string, text: string): [id: string, text: string, value: string][] => {
  const values = questions.find((q) => q.id === id)!.expect.flatMap((f) => (typeof f.value === "number" ? `${f.value}` : []));
  return values.flatMap((a, i) =>
    values.slice(i + 1).map((b): [string, string, string] => [
      id,
      text.replace(/\d+(\.\d+)?/g, (number) => (number === a ? b : number === b ? a : number)),
      a,
    ]),
  );
};

function wrongAnswersCheck() {
  const swapped = RIGHT_ANSWERS.flatMap(([id, text]) => exchanged(id, text));
  assert.ok(swapped.length > 100, `${swapped.length} answers with exchanged numbers`);
  const accepted = [...WRONG_ANSWERS, ...swapped].flatMap(([id, text, value]) =>
    findingsFor(id, text).some((finding) => finding.startsWith(`${value} `)) ? [] : [`${id}, ${value}: ${text}`],
  );
  assert.equal(accepted.length, 0, `wrong answers were accepted:\n${accepted.join("\n\n")}`);
}

/* ── a whole run against a server of this check ────────────────────── */

type Outcome = {
  exitCode: number;
  questions: number;
  failed: string[];
  results: { id: string; findings: string[] }[];
  output: string;
};

async function runSmoke(url: string, level: string, token = ""): Promise<Outcome> {
  const json = path.join(mkdtempSync(path.join(tmpdir(), "smoke-check-")), "result.json");
  // With this patience the pause before a second try is half a second.
  const args = ["--url", url, "--level", level, "--gap", "0", "--patience", "2", "--json", json];
  // Not spawnSync: it would stop the server of this process.
  const child = spawn(process.execPath, [inRoot("scripts/smoke/smoke.mjs"), ...args], {
    timeout: 60_000,
    env: { ...process.env, SMOKE_TOKEN: token },
  });
  let output = "";
  child.stdout.on("data", (bytes) => (output += bytes));
  child.stderr.on("data", (bytes) => (output += bytes));
  await new Promise((done) => child.on("close", done));
  assert.ok(existsSync(json), output);
  return { ...JSON.parse(readFileSync(json, "utf8")), output };
}

/** Without an answer the connection breaks. */
async function runAgainst(level: string, answer: (route: string, body: string) => Response | null): Promise<Outcome> {
  const server = createServer(async (req, res) => {
    let body = "";
    for await (const bytes of req) body += bytes;
    const reply = answer(`${req.method} ${req.url}`, body);
    if (!reply) return req.socket.destroy();
    res.writeHead(reply.status, Object.fromEntries(reply.headers));
    res.end(Buffer.from(await reply.arrayBuffer()));
  });
  await new Promise<void>((done) => server.listen(0, "127.0.0.1", done));
  const url = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  try {
    return await runSmoke(url, level);
  } finally {
    server.closeAllConnections();
    server.close();
  }
}

/** The browser sends the text parts back as it got them, for example those before and after a tool call. */
async function partsCheck() {
  const sent = ["I look this up.", "Fleming Island has one open survey."];
  const text = (id: string, delta: string): UIMessageChunk[] => [
    { type: "text-start", id },
    { type: "text-delta", id, delta },
    { type: "text-end", id },
  ];
  const requests: { threadKey?: string; messages: { role: string; parts: { type: string; text: string }[] }[] }[] = [];
  await runAgainst("full", (route, body) => {
    if (route !== "POST /api/agent") return new Response("not found", { status: 404 });
    requests.push(JSON.parse(body));
    return streamOf([
      { type: "start" },
      ...text("t1", sent[0]),
      ...text("t2", sent[1]),
      { type: "finish", finishReason: "stop" },
    ]);
  });
  const replies = requests.flatMap((r) => r.messages.filter((m) => m.role === "assistant"));
  assert.equal(replies.length, 3, "1 answer goes back with the second question of the list, 2 with the third");
  for (const reply of replies) {
    // The server finds a stored answer again only by its exact text.
    assert.equal(textOf(reply), sent.join(""), "text that the server reads from the answer");
    assert.deepEqual(reply.parts, sent.map((part) => ({ type: "text", text: part })));
  }
}

async function surveyPageCheck() {
  const html = (text: string) => new Response(text, { headers: { "content-type": "text/html" } });
  const findingsOf = async (page: (facility: string) => Response) => {
    const surveys: string[] = [];
    const { results } = await runAgainst("quick", (route) => {
      const [, facilityId] = route.match(/^GET \/surveys\/survey-([a-z-]+)-\d+-\d+$/) ?? [];
      if (facilityId) {
        surveys.push(route.replace("GET /surveys/", ""));
        return page(FACILITIES.find((f) => f.id === facilityId)?.name ?? "unknown");
      }
      return route === "GET /surveys" ? html("all surveys") : new Response("not found", { status: 404 });
    });
    const t6 = results.find((r) => r.id === "T6");
    assert.ok(t6, "T6 did not run");
    return { surveys, findings: t6.findings.filter((finding) => finding.includes("/surveys/")) };
  };

  const right = await findingsOf((facility) => html(`<h2 class="title">${facility}</h2>`));
  assert.equal(right.surveys.length, 1, "T6 opens one survey page");
  const [opened] = right.surveys;
  const withoutDay = (id: string) => id.replace(/\d+$/, "");
  assert.ok(SURVEYS.some((s) => withoutDay(s.id) === withoutDay(opened)), `${opened} is no survey`);
  assert.ok(!SURVEYS.some((s) => s.id === opened), `${opened} has the day of today`);
  assert.deepEqual(right.findings, []);

  const missing = await findingsOf(() => new Response("not found", { status: 404 }));
  assert.notEqual(missing.findings.length, 0, "a survey page with status 404 is accepted");
  const other = await findingsOf(() => html("<h2>This page could not be found.</h2>"));
  assert.notEqual(other.findings.length, 0, "a survey page without the name of the facility is accepted");
}

/** A slow start of the app is no fault, but every other wrong answer is one at once. */
async function secondTryCheck() {
  const status = (code: number) => new Response("not ready", { status: code });
  const page = (type: string, text: string) => new Response(text, { headers: { "content-type": type } });
  const pdf = "GET /samples/fleming-island-f0677.pdf";
  // The answers one after another. The last one stays.
  const plan: Record<string, (() => Response | null)[]> = {
    "GET /": [() => status(504)],
    "GET /surveys": [() => status(503), () => page("text/html", "all surveys")],
    "GET /financial": [() => status(500), () => page("text/html", "finance")],
    [pdf]: [() => null, () => page("application/pdf", "%PDF-1.7")],
    "GET /api/messages": [() => status(502), () => Response.json({ configured: true, outboundAuth: "ok" })],
    // Neither a wrong status nor a wrong text is hidden by the first answer.
    "GET /api/health": [() => status(503), () => status(500)],
    "POST /api/messages": [() => null, () => status(400), () => status(502), () => status(200), () => status(504), () => status(401)],
    "POST /api/agent": [() => status(503), () => status(500)],
  };
  const requests: Record<string, number> = {};
  const { results, output } = await runAgainst("quick", (route) => {
    const answers = plan[route];
    if (!answers) return status(404);
    requests[route] = (requests[route] ?? 0) + 1;
    return answers[Math.min(requests[route], answers.length) - 1]();
  });
  assert.deepEqual(requests, {
    "GET /": 2,
    "GET /surveys": 2,
    "GET /financial": 1,
    [pdf]: 2,
    "GET /api/messages": 2,
    "GET /api/health": 2,
    "POST /api/messages": 6,
    "POST /api/agent": 2,
  });
  const findings = (id: string) => results.find((r) => r.id === id)?.findings.join("\n") ?? "";
  assert.match(findings("T6"), /^\/: status 504$/m);
  assert.match(findings("T6"), /^\/financial: status 500$/m);
  assert.doesNotMatch(findings("T6"), /^\/surveys: |pdf/im);
  assert.equal(findings("T5"), "status 500");
  assert.equal(findings("T17"), 'no token: status 200 instead of 401\nself-made token: the text says more than "unauthorized"');
  assert.equal(findings("T7"), "error: status 500: not ready");
  const lines = [...output.matchAll(/^ +second try for (\S+): (.+)$/gm)].map(([, route, reason]) => `${route}: ${reason}`);
  const withStatus = lines.filter((l) => l.includes(": status")).sort();
  assert.deepEqual(withStatus, [
    "/: status 504",
    "/api/agent: status 503",
    "/api/health: status 503",
    "/api/messages: status 502",
    "/api/messages: status 502",
    "/api/messages: status 504",
    "/surveys: status 503",
  ]);
  // The PDF and the first POST request: the connection broke.
  assert.equal(lines.length, withStatus.length + 2, output);
}

/** The model may have worked already, so these questions are not repeated. */
async function noSecondQuestionCheck() {
  for (const [name, answer] of [
    ["a broken connection", () => null],
    ["an answer that has started", () => streamOf([{ type: "start" }, { type: "error", errorText: "status 503" }])],
  ] as [string, () => Response | null][]) {
    let asked = 0;
    const { questions: sent, failed } = await runAgainst("quick", (route) => {
      if (route !== "POST /api/agent") return new Response("not found", { status: 404 });
      asked += 1;
      return answer();
    });
    assert.deepEqual([asked, sent], [1, 1], name);
    assert.ok(failed.includes("T7"), name);
  }
}

/** Level quick against the fake server behind a door that answers with 503 as long as isDown says so. */
async function runWithOutage(fault: string, isDown: (position: string) => boolean) {
  const app = await smoke.startFakeServer(fault);
  const counts: Record<string, number> = {};
  let asked = 0;
  const door = createServer(async (req, res) => {
    const body = await textFrom(req);
    const name = `${req.method} ${req.url}`;
    counts[name] = (counts[name] ?? 0) + 1;
    if (name === "POST /api/agent" && body.includes('"messages"')) asked += 1;
    if (isDown(`${name}, number ${counts[name]}`)) return res.writeHead(503).end("not ready");
    // Not fetch: it would clean up the path.
    const { method, headers } = req;
    const passed = request(app.url, { path: req.url, method, headers }, (answer) => {
      res.writeHead(answer.statusCode!, answer.headers);
      answer.pipe(res);
    });
    passed.on("error", () => res.destroy());
    passed.end(body);
  });
  await new Promise<void>((done) => door.listen(0, "127.0.0.1", done));
  try {
    const url = `http://127.0.0.1:${(door.address() as AddressInfo).port}`;
    const outcome = await runSmoke(url, "quick", fault === "sign-in" ? "made-up-token" : "");
    const positions = Object.entries(counts).flatMap(([name, count]) =>
      Array.from({ length: count }, (_, i) => `${name}, number ${i + 1}`),
    );
    const secondTries = [...outcome.output.matchAll(/^ +second try for /gm)].length;
    return { ...outcome, asked, positions, secondTries };
  } finally {
    door.closeAllConnections();
    door.close();
    await app.close();
  }
}

async function outageCheck(fault: string, tests: string[]) {
  const healthy = await runWithOutage(fault, () => false);
  assert.deepEqual([healthy.exitCode, healthy.secondTries], [0, 0], healthy.output);
  assert.deepEqual(healthy.results.map((r) => r.id), tests);

  const red: string[] = [];
  const waiting = [...healthy.positions];
  const work = async () => {
    for (let position = waiting.shift(); position; position = waiting.shift()) {
      const run = await runWithOutage(fault, (now) => now === position);
      const isRight = run.exitCode === 0 && run.secondTries === 1 && run.questions === run.asked;
      if (!isRight) red.push(`${position}: failed ${run.failed}, ${run.secondTries} second tries, ${run.questions} of ${run.asked} questions counted`);
    }
  };
  const [staysDown] = await Promise.all([runWithOutage(fault, () => true), ...Array.from({ length: 16 }, work)]);
  assert.deepEqual(red, [], `one 503 of ${healthy.positions.length} makes the run red`);

  const { exitCode, failed, questions: sent, asked } = staysDown;
  assert.deepEqual([exitCode, failed, sent, asked], [1, tests, 2, 2], "a 503 that stays");
}

/** Without the token, a redirect to the sign-in page of Microsoft must not look like a page of the app. */
async function foreignPageCheck() {
  const foreign = createServer((_, res) => res.writeHead(200, { "content-type": "text/html" }).end("Sign in"));
  await new Promise<void>((done) => foreign.listen(0, "127.0.0.1", done));
  const location = `http://127.0.0.1:${(foreign.address() as AddressInfo).port}/`;
  try {
    const { results } = await runAgainst("quick", (route) =>
      route.startsWith("GET /api/") ? new Response("not found", { status: 404 }) : new Response(null, { status: 302, headers: { location } }),
    );
    const findings = results.find((r) => r.id === "T6")?.findings ?? [];
    for (const route of ["/", "/surveys", "/financial"]) {
      assert.ok(findings.some((f) => f.startsWith(`${route}: leads to 127.0.0.1`)), `${route}\n${findings.join("\n")}`);
    }
    assert.ok(!results.some((r) => r.id === "T24"), "T24 runs only with a token");
  } finally {
    foreign.closeAllConnections();
    foreign.close();
  }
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
      "hanging page: exit code 1, failed T6, second try for /financial",
      "page with status 500: exit code 1, failed T6",
      "one page is open: exit code 1, failed T24",
      "free by the beginning of the path: exit code 1, failed T24",
      "no sign-in at all: exit code 1, failed T24",
    ],
    output,
  );
  assert.match(output, /^ {2}✓ healthy server: exit code 0, failed nothing$/m);
  assert.match(output, /^ {2}✓ healthy server with a sign-in: exit code 0, failed nothing$/m);
  assert.match(output, /^ {2}✓ healthy server with a sign-in, only from outside: exit code 0, failed nothing$/m);
  for (const name of ["a page that hangs once", "a page that needs longer than the first limit", "a page with a short 503"]) {
    assert.match(output, new RegExp(`^ {2}✓ ${name}: exit code 0, failed nothing, second try for /financial$`, "m"));
  }
  assert.equal(run.status, 0, output);
}

/* ── Teams package ─────────────────────────────────────────────────── */

const template = () => readFileSync(inRoot("teams/manifest.template.json"), "utf8");
const manifestWithoutId = () => JSON.parse(template().replaceAll("{{BOT_ID}}", NO_ID));

type Load = (url: string, init?: RequestInit) => Promise<Response>;

async function officialSchema(load: Load, print: (line: string) => void): Promise<Record<string, unknown> | null> {
  for (let attempt = 1; ; attempt++) {
    try {
      const res = await load(SCHEMA_URL, { signal: AbortSignal.timeout(15_000) });
      assert.equal(res.status, 200, "status of the schema");
      return (await res.json()) as Record<string, unknown>;
    } catch (e) {
      if (attempt < 3) continue;
      print(`::warning::the Teams manifest was not compared with the official schema, it could not be loaded: ${e}`);
      return null;
    }
  }
}

async function manifestCheck(load: Load = fetch, print: (line: string) => void = console.log) {
  const manifest = manifestWithoutId();
  const schema = await officialSchema(load, print);
  // Without the web site of Microsoft only this comparison is missing. A deployment must not depend on it.
  if (schema) {
    // It says draft-04 but uses "const", so it is read with the newer rules.
    delete schema.$schema;
    const validate = new Ajv({ allErrors: true, unknownFormats: "ignore" }).compile(schema);
    assert.ok(validate(manifest), JSON.stringify(validate.errors, null, 2));
    assert.ok(!validate({ ...manifest, manifestVersion: "1.29" }), "the schema accepts everything");
  }

  assert.equal(manifest.$schema, SCHEMA_URL);
  assert.equal(manifest.bots.length, 1);
  assert.equal(manifest.bots[0].botId, NO_ID);
  assert.deepEqual(manifest.bots[0].scopes, ["personal"]);
  for (const list of manifest.bots[0].commandLists ?? []) assert.deepEqual(list.scopes, ["personal"]);
  for (const other of ["configurableTabs", "staticTabs", "composeExtensions"]) {
    assert.equal(manifest[other], undefined, other);
  }
}

async function schemaOutageCheck() {
  for (const [name, answer] of [
    ["no connection", () => Promise.reject(new Error("fetch failed"))],
    ["status 503", () => Promise.resolve(new Response("busy", { status: 503 }))],
    ["a page instead of the schema", () => Promise.resolve(new Response("<html></html>"))],
  ] as [string, () => Promise<Response>][]) {
    let tries = 0;
    const lines: string[] = [];
    const load = () => {
      tries += 1;
      return answer();
    };
    await assert.doesNotReject(manifestCheck(load, (line) => lines.push(line)), `${name} fails the check`);
    assert.equal(tries, 3, `tries with ${name}`);
    assert.equal(lines.length, 1, name);
    assert.match(lines[0], /^::warning::/, name);
  }
  const strict = () => Promise.resolve(Response.json({ required: ["not-in-the-manifest"] }));
  await assert.rejects(manifestCheck(strict), /not-in-the-manifest/, "a loaded schema is not strict any more");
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
  await check("the labels of the questions are complete", labelChecks);
  await check("the reader understands the stream of the ai package", readerCheck);
  await check("the fake server streams in the format of the ai package", fakeStreamCheck);
  await check("the sentences of the usage limits are recognised", limitCheck);
  await check("wrong, cut and refused answers are found", judgeCheck);
  await check("correct answers in many forms are accepted", rightAnswersCheck);
  await check("swapped numbers and a wrong grade in the text are found", wrongAnswersCheck);
  await check("the text parts of an answer go back as separate parts", partsCheck);
  await check("T6 opens a survey page with an ID from another day", surveyPageCheck);
  // Mostly waiting, so at the same time.
  await Promise.all([
    check("a server that is not ready gets one second try, a wrong answer gets none", secondTryCheck),
    check("a question is not repeated after a broken connection or a started answer", noSecondQuestionCheck),
    check("one 503 at any request leaves the run green, one that stays does not", () =>
      outageCheck("none", ["T5", "T6", "T17", "T7"])),
    check("the same with a sign-in", () => outageCheck("sign-in", ["T5", "T6", "T17", "T24", "T7"])),
  ]);
  await check("a page that leads to a sign-in elsewhere is not accepted as a page", foreignPageCheck);
  await check("the self-test finds exactly the ten planted faults", selfTestCheck);
  await check("the Teams manifest fits the official schema 1.30, personal chat only", () => manifestCheck());
  await check("without the official schema there is a warning, with it the check is strict", schemaOutageCheck);
  await check("the icons have the right sizes", iconCheck);
  await check("the Teams package is complete, stays outside and hides the ID", packageCheck);
  await check("no app ID is in teams and scripts", idCheck);

  console.log(failures === 0 ? "\nAll checks passed." : `\n${failures} check(s) failed.`);
  process.exit(failures === 0 ? 0 : 1);
}

void main();
