/*
 * Checks for the survey dates on a server that runs for days, and for the fonts
 * of the design. The clock is fake. Run with:
 *   pnpm exec tsx scripts/checks/surveys.check.ts
 * Exits 1 when a check fails.
 */
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { readFileSync, readdirSync } from "node:fs";
import Module, { createRequire } from "node:module";
import { resolve } from "node:path";
import { mock } from "node:test";
import { renderToStaticMarkup } from "react-dom/server";
import type { IjItem } from "../../src/components/dashboard/dashboard-kpis";
import type { Survey } from "../../src/lib/types";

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

const sha256 = (data: string | Buffer) => createHash("sha256").update(data).digest("hex");

/* ── the clock ─────────────────────────────────────────────────────── */

const DAY_MS = 86_400_000;
const START = Date.UTC(2026, 11, 30, 12);
mock.timers.enable({ apis: ["Date"], now: START });
/** Day 0 is the day on which the server starts. */
const setDay = (day: number) => mock.timers.setTime(START + day * DAY_MS);

const daysAgo = (days: number) => {
  const date = new Date();
  date.setDate(date.getDate() - days);
  date.setHours(0, 0, 0, 0);
  return date.toISOString();
};
/** The newest survey is always two days old. */
const newestId = () => `survey-fleming-island-25-${Math.floor(Date.parse(daysAgo(2)) / DAY_MS)}`;

/* ── load the app after the clock is set, with fake fonts ──────────── */

type LocalFont = {
  src: { path: string; weight: string }[];
  variable: string;
  style: string;
  display: string;
  preload?: boolean;
  fallback?: string[];
  declarations: { prop: string; value: string }[];
};
const localFonts: LocalFont[] = [];
const googleFont = ({ variable }: { variable: string }) => ({ variable });

const fakes: Record<string, object> = {
  "next/font/local": {
    __esModule: true,
    default: (font: LocalFont) => {
      localFonts.push(font);
      return { variable: font.variable };
    },
  },
  "next/font/google": { Public_Sans: googleFont, Fraunces: googleFont, JetBrains_Mono: googleFont },
};
const loader = Module as unknown as { _load: (request: string, ...rest: unknown[]) => unknown };
const realLoad = loader._load;
loader._load = (request, ...rest) =>
  request.endsWith(".css") ? {} : (fakes[request] ?? realLoad.call(loader, request, ...rest));

process.env.AI_BASE_URL = "https://gateway.example/openai/v1";
process.env.AI_TOKEN_SCOPE = "https://gateway.example/.default";

const load = createRequire(resolve("scripts/checks/surveys.check.ts"));
const data: typeof import("../../src/lib/mock-data") = load("../../src/lib/mock-data");
const { buildAgent }: typeof import("../../src/lib/agent/agent") = load("../../src/lib/agent/agent");
const startPage: typeof import("../../src/app/(survey)/page") = load("../../src/app/(survey)/page");
const { RecentSurveys }: typeof import("../../src/components/dashboard/recent-surveys") = load(
  "../../src/components/dashboard/recent-surveys",
);

/* ── helpers ───────────────────────────────────────────────────────── */

type ToolAnswer = {
  surveyDate: string;
  surveys: { surveyId: string; surveyDate: string }[];
  deficiencies: { narrative: string }[];
  scopeSeverityGrade: string;
};
type Tools = Record<string, { execute: (input: object, options: object) => Promise<ToolAnswer> }>;

/** The tools of one question. Every question gets its own agent. */
function newQuestion() {
  const tools = buildAgent("web").tools as unknown as Tools;
  return (name: string, input: object = {}) => tools[name].execute(input, {});
}

const allSurveys = () => data.FACILITIES.flatMap((f) => data.surveysByFacility(f.id));

const DATES = ["surveyDate", "pocDueDate", "date", "targetCompletionDate"];
/** Everything of a survey that must not depend on the day. */
const withoutDates = (survey: Survey) =>
  JSON.stringify(survey, (key, value) => {
    if (DATES.includes(key)) return undefined;
    return key === "id" ? String(value).replace(/^(survey-.+)-\d+$/, "$1") : value;
  });

/** Changes only when the demo data or the answers of the survey tools change. */
async function fingerprint(): Promise<string> {
  const ask = newQuestion();
  const answers = [
    await ask("list_surveys"),
    await ask("list_surveys", { status: "all", limit: 30 }),
    await ask("search_surveys", { ftag: "F0880" }),
    await ask("search_surveys", { state: "FL", dueWithinDays: 10 }),
    await ask("survey_stats"),
  ];
  for (const { id } of data.FACILITIES) answers.push(await ask("get_facility", { query: id }));
  for (const { id } of data.SURVEYS) {
    answers.push(await ask("get_survey", { surveyId: id }));
    answers.push(await ask("draft_poc", { surveyId: id }));
  }
  return sha256(JSON.stringify([data.SURVEYS, answers]));
}

/** The properties of the first element that has the property `name`. */
function propsWith(name: string, node: unknown): Record<string, unknown> | undefined {
  if (Array.isArray(node)) {
    for (const child of node) {
      const found = propsWith(name, child);
      if (found) return found;
    }
    return undefined;
  }
  const { props } = (node ?? {}) as { props?: Record<string, unknown> };
  return !props || name in props ? props : propsWith(name, props.children);
}

/* ── survey dates ──────────────────────────────────────────────────── */

async function checkSurveys() {
  console.log(`  surveys and tool answers on day 0: ${await fingerprint()}`);

  await check("a link from another day or time zone opens the same survey", () => {
    assert.equal(data.SURVEYS.length, 30);
    for (const survey of data.SURVEYS) {
      for (const days of [-40, -1, 1, 40]) {
        const id = survey.id.replace(/\d+$/, (day) => String(Number(day) + days));
        assert.equal(data.getSurvey(id)?.id, survey.id, `for ${id}`);
      }
    }
  });

  await check("get_survey returns every narrative whole, and there is nothing to ask for a second time", async () => {
    const narratives = (list: { narrative: string }[]) => list.map(({ narrative }) => narrative);
    const ask = newQuestion();
    for (const { id, deficiencies } of data.SURVEYS) {
      const answer = await ask("get_survey", { surveyId: id });
      assert.deepEqual(narratives(answer.deficiencies), narratives(deficiencies), id);
    }
    const { inputSchema, description } = buildAgent("web").tools.get_survey;
    assert.deepEqual(Object.keys((inputSchema as unknown as { shape: object }).shape), ["surveyId"]);
    assert.doesNotMatch(String(description), /includeNarratives/);
  });

  await check("an unknown facility or number has no survey", () => {
    const ids = [
      "survey-unknown-25-20815",
      "survey-fleming-island-24-20815",
      "survey-fleming-island-99-20815",
      "survey-fleming-island-25",
      "survey-fleming-island-25-x",
      "survey-fleming-island",
      "fleming-island",
      "-1",
      "",
    ];
    for (const id of ids) assert.equal(data.getSurvey(id), undefined, `for "${id}"`);
  });

  await check("a server that has run for days shows the surveys of today, and only the dates move", () => {
    setDay(0);
    const first = allSurveys();
    const copy = structuredClone(first);
    const kpis = data.dashboardKpis();
    for (const day of [1, 2, 45]) {
      setDay(day);
      const today = allSurveys();
      const newest = today.reduce((a, b) => (a.surveyDate > b.surveyDate ? a : b));
      assert.deepEqual([newest.id, newest.surveyDate], [newestId(), daysAgo(2)], `newest survey on day ${day}`);
      assert.deepEqual(data.dashboardKpis(), kpis, `numbers of the start page on day ${day}`);
      assert.deepEqual(today.map(withoutDates), first.map(withoutDates), `content on day ${day}`);
    }
    assert.deepEqual(first, copy, "the list of day 0 must not change, somebody may still use it");
  });

  await check("a question gets the dates of the day on which it starts, until its end", async () => {
    const facility = "fleming-island";
    setDay(0);
    const oldId = newestId();
    setDay(1);
    const ask = newQuestion();
    const list = await ask("list_surveys", { facility });
    assert.equal(list.surveys[0].surveyDate, daysAgo(2), "list_surveys");
    const found = await ask("search_surveys", { ftag: "F0880", dueWithinDays: 9 });
    assert.equal(found.surveys[0].surveyId, newestId(), "search_surveys");
    assert.equal((await ask("get_survey", { surveyId: oldId })).surveyDate, daysAgo(2), "get_survey");
    const { surveys } = await ask("get_facility", { query: facility });
    assert.equal(surveys.at(-1)?.surveyDate, daysAgo(2), "get_facility");
    assert.equal((await ask("draft_poc", { surveyId: oldId })).scopeSeverityGrade, "L", "draft_poc");

    setDay(2);
    const next = await newQuestion()("list_surveys", { facility });
    assert.equal(next.surveys[0].surveyDate, daysAgo(2), "the next question");
    assert.deepEqual(await ask("list_surveys", { facility }), list, "the question that still runs");
    const detail = await ask("get_survey", { surveyId: list.surveys[0].surveyId });
    assert.equal(detail.surveyDate, list.surveys[0].surveyDate, "the question that still runs");
  });

  await check("the start page is made for each request and not during the build", () => {
    assert.equal(startPage.dynamic, "force-dynamic");
  });

  await check("the list of recent surveys finds the current day by itself", () => {
    setDay(3); // nothing has asked for the surveys of this day yet
    const link = /href="\/surveys\/(survey-[^"]+)"/.exec(renderToStaticMarkup(RecentSurveys()))?.[1];
    assert.equal(link, newestId());
  });

  await check("the start page shows the surveys of today", () => {
    setDay(0);
    renderToStaticMarkup(startPage.default());
    setDay(1);
    const html = renderToStaticMarkup(startPage.default());
    const links = [...html.matchAll(/href="\/surveys\/([^"]+)"/g)].map((m) => m[1]);
    assert.equal(links.length, 6);
    assert.equal(links[0], newestId(), "the first of the recent surveys");
    const items = propsWith("ijItems", startPage.default())?.ijItems as IjItem[];
    const due = new Date(Date.parse(daysAgo(2)) + 10 * DAY_MS).toISOString();
    assert.equal(items.find((item) => item.surveyId === newestId())?.dueDate, due, "the action plan");
  });
}

/* ── fonts ─────────────────────────────────────────────────────────── */

const FONTS = "src/app/fonts";
/**
 * SHA-256 of the list that the check below makes, for the fonts that Google
 * delivered on 2026-12-25. It was made from the CSS and the files of that build.
 */
const FACES = "3eb0831199876ab0237ca25e0136aa8c9d29d4422ca857ed55afa28b72df7096";

/** `U+0000-00FF, U+0131` becomes `0-ff,131`. */
const shortRange = (range: string) =>
  range.replace(/U\+|\s/g, "").replace(/[0-9A-F]+/gi, (hex) => parseInt(hex, 16).toString(16));

async function checkFonts() {
  await check("no build needs the font server of Google", () => {
    const files = readdirSync("src", { recursive: true, encoding: "utf8" });
    const users = files.filter(
      (file) => /\.tsx?$/.test(file) && readFileSync(`src/${file}`, "utf8").includes("next/font/google"),
    );
    assert.deepEqual(users, []);
  });

  await check("files, weights, axes, character ranges and fallback sizes of the fonts are the known ones", () => {
    const layout: typeof import("../../src/app/layout") = load("../../src/app/layout");
    const html = renderToStaticMarkup(layout.default({ children: "text" }));
    assert.ok(localFonts.length > 0, "the layout loads no local font");
    const classes = /<html[^>]* class="([^"]*)"/.exec(html)?.[1].split(" ") ?? [];
    for (const variable of ["--font-public-sans", "--font-fraunces", "--font-jetbrains-mono"]) {
      assert.ok(classes.includes(variable), `<html> does not define ${variable}`);
    }

    // The build names a family after its constant, which the fake font does not see.
    const source = readFileSync(`${FONTS}/index.ts`, "utf8");
    const names = [...source.matchAll(/^const (\w+) = localFont\(/gm)].map((m) => m[1]);
    assert.equal(names.length, localFonts.length);

    const faces = localFonts.flatMap(({ src, style, display, declarations }, i) => {
      const declared = (prop: string) => declarations.find((d) => d.prop === prop)?.value;
      const family = declared("font-family") ?? names[i];
      const range = shortRange(declared("unicode-range") ?? "");
      return src.map(({ path, weight }) =>
        [family, weight, style, display, range, sha256(readFileSync(`${FONTS}/${path}`))].join(" "),
      );
    });
    const css = readFileSync(`${FONTS}/fallbacks.css`, "utf8");
    const fallbacks = [...css.matchAll(/@font-face \{([^}]+)\}/g)].map(([, face]) =>
      [...face.matchAll(/: (?:local\()?"?([^";)%]+)/g)].map((m) => m[1]).join(" "),
    );
    const list = [...faces.sort(), ...fallbacks.sort()].join("\n");
    assert.equal(sha256(list), FACES, `other fonts than before:\n${list}`);

    const mainFonts = names.filter((_, i) => localFonts[i].preload !== false);
    assert.deepEqual(mainFonts, ["publicSans", "fraunces", "jetbrainsMono"], "preloaded fonts");
    const used = localFonts.flatMap(({ fallback = [] }) => fallback);
    assert.deepEqual(used, ["Public Sans Fallback", "Fraunces Fallback", "JetBrains Mono Fallback"]);
    assert.equal(readdirSync(FONTS).filter((file) => file.endsWith("-OFL.txt")).length, 3, "licence texts");
  });
}

async function main() {
  await checkSurveys();
  await checkFonts();
  console.log(failures === 0 ? "\nAll checks passed." : `\n${failures} check(s) failed.`);
}

main().then(
  () => process.exit(failures === 0 ? 0 : 1),
  (e) => {
    console.error("The check script stopped early:", e);
    process.exit(1);
  },
);
