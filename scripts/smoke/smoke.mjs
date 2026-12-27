#!/usr/bin/env node
/*
 * Test script for the deployed demo. Only Node and fetch, no packages.
 *
 *   node scripts/smoke/smoke.mjs --url <address> --level quick|full
 *        [--commit <sha>] [--gap <seconds>] [--patience <seconds>] [--json <file>]
 *   node scripts/smoke/smoke.mjs --url <address> --only rate-limit|closed
 *   node scripts/smoke/smoke.mjs --self-test        (GitHub Actions only)
 *
 * quick asks one question, full asks every question in questions.json. The
 * questions cost money, so there are never more than 16 in one run.
 * When the app asks for a sign-in, SMOKE_TOKEN in the environment needs an access
 * token. Then the script also tests that everything is closed without it. --only
 * closed tests just that, without a token and without a question.
 * A page has 20 seconds (--patience). If it is too slow or the connection breaks,
 * it gets one second try with three times as long, and the log says so. A question
 * gets one only after a plain status 502, 503 or 504, and it counts as a new one.
 * Exit codes: 0 passed, 1 failed, 2 stopped by a usage limit.
 */
import { spawn } from "node:child_process";
import { generateKeyPairSync, randomInt, randomUUID, sign } from "node:crypto";
import { once } from "node:events";
import { mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import http, { createServer } from "node:http";
import https from "node:https";
import { tmpdir } from "node:os";
import path from "node:path";
import { buffer } from "node:stream/consumers";
import { setTimeout as sleep } from "node:timers/promises";
import { fileURLToPath } from "node:url";
import { parseArgs } from "node:util";

const FILE = fileURLToPath(import.meta.url);
const QUESTIONS = JSON.parse(readFileSync(new URL("./questions.json", import.meta.url), "utf8"));

export const MAX_QUESTIONS = 16;
/** Waiting times when the server does not send Retry-After. */
const REQUEST_LIMIT_WAIT_S = 600;
const BUSY_WAIT_S = 60;

/** Open also with the sign-in, because Teams and the deployment call them. */
const FREE_PATHS = ["/api/messages", "/api/health"];
/** Other spellings of the free paths. None of them may lead to something else. */
const TRICKS = [
  "/API/MESSAGES",
  "/Api/Health",
  "/api/messages/",
  "/api/health/",
  "/api/messages/agent",
  "/api/healthy",
  "/api/health/../agent",
  "/api/health/../../financial",
  "/api/health/%2e%2e/%2e%2e/financial",
  "/api/messages%2f..%2f..%2ffinancial",
  "/api/messages/..%5c..%5cfinancial",
  "/api/health;/../../financial",
  "/api/health/../../samples/fleming-island-f0677.pdf",
  "//financial",
  "/financial?/api/health",
  "/financial%3f/api/health",
];

/** The server or the connection was not ready. Says nothing about the page itself. */
const NOT_READY_STATUS = [502, 503, 504];
const NOT_READY_CODES = [
  "ECONNREFUSED",
  "ECONNRESET",
  "EPIPE",
  "ETIMEDOUT",
  "EAI_AGAIN",
  "UND_ERR_CONNECT_TIMEOUT",
  "UND_ERR_SOCKET",
];

/* ── reading an answer ─────────────────────────────────────────────── */

const newAnswer = () => ({
  text: "",
  /** The text parts, as the browser keeps them and sends them back. */
  parts: [],
  pieces: 0,
  seconds: 0,
  finishReason: null,
  errors: [],
});

/** Reads a UI message stream of the ai package. A piece is one arrival that contains text. */
export async function readAnswer(response) {
  const answer = newAnswer();
  const decoder = new TextDecoder();
  let rest = "";
  let firstText = 0;
  let ended = false;
  try {
    for await (const bytes of response.body ?? []) {
      const events = (rest + decoder.decode(bytes, { stream: true })).split("\n\n");
      rest = events.pop();
      let hasText = false;
      for (const event of events) {
        if (!event.startsWith("data:")) continue;
        const data = event.slice(5).trim();
        if (data === "[DONE]") {
          ended = true;
          continue;
        }
        const part = JSON.parse(data);
        if (part.type === "text-start") answer.parts.push("");
        if (part.type === "text-delta" && part.delta) {
          answer.parts.push((answer.parts.pop() ?? "") + part.delta);
          hasText = true;
        }
        if (part.type === "error") answer.errors.push(part.errorText);
        if (part.type === "abort") answer.errors.push("The answer was aborted.");
        if (part.type === "finish") answer.finishReason = part.finishReason ?? null;
      }
      if (hasText) {
        const now = performance.now();
        firstText ||= now;
        answer.pieces += 1;
        answer.seconds = (now - firstText) / 1000;
      }
    }
    if (!ended) answer.errors.push("The stream ended without its end mark.");
  } catch (e) {
    answer.errors.push(`The stream broke: ${e.message}`);
  }
  answer.text = answer.parts.join("\n\n");
  return answer;
}

/** The sentences come from src/lib/agent/errors.ts. */
export function limitIn(text) {
  if (/as many questions as it may today/.test(text)) return "daily";
  if (/used up its cost budget/.test(text)) return "cost";
  if (/assistant is busy right now/.test(text)) return "busy";
  return null;
}

/* ── judging an answer ─────────────────────────────────────────────── */

const CHART = /```chart\s*\n([\s\S]*?)```/;

const plain = (text) =>
  text
    .replace(new RegExp(CHART, "g"), "")
    .replace(/[*`]/g, "")
    .replace(/[‘’]/g, "'")
    .replace(/[\u00a0\u2009\u202f]/g, " ")
    .replace(/[\u2010\u2011]/g, "-");

/** A whole number: 7.55 and 17.5 are not 7.5, F0880 and 2,5 are none. */
const NUMBER = /(?<!\w|\d[.,])\d+(?:,\d{3})*(?:\.\d+)?(?![.,]?\d)/g;

/** The labels and numbers of a line, from left to right. */
function marksIn(line, labels) {
  const all = (pattern, content) =>
    [...line.matchAll(pattern)].map((m) => ({ ...content(m[0]), at: m.index, end: m.index + m[0].length }));
  return [
    ...labels.flatMap((label) => all(new RegExp(`(?:${label})\\w*`, "gi"), () => ({ label }))),
    ...all(NUMBER, (digits) => ({ number: Number(digits.replaceAll(",", "")) })),
  ].sort((a, b) => a.at - b.at);
}

/** How clearly a text separates its two sides: 2 = a new sentence, 1 = a new part of it, 0 = not at all. */
function breakIn(text) {
  if (/[.;!?](\s|$)/.test(text.replace(/\bvs\./gi, "vs"))) return 2;
  const words = "and|but|while|whereas|versus|vs|against|compared|followed|ahead|behind|above|below|over|than";
  return new RegExp(`[,|/)–—]|\\s-\\s|\\b(?:${words})\\b`, "i").test(text) ? 1 : 0;
}

/** Between two labels of one list, such as "Georgia (GA) and Maryland". */
const LIST_GAP = /^(?:'s)?(?:\s*\([^)\d]*\))?(?:[\s,&/()]|\b(?:and|vs\.?|versus)(?=\s))*$/i;

/** "Georgia and Maryland have 48 and 28": as many numbers as labels, in the same order. */
function pairsInOrder(line, marks, wanted) {
  const pairs = new Map();
  for (let start = 0, end; start < marks.length; start = end + 1) {
    end = start;
    if (!marks[start].label) continue;
    while (marks[end + 1]?.label && LIST_GAP.test(line.slice(marks[end].end, marks[end + 1].at))) end += 1;
    const names = marks.slice(start, end + 1).filter((m, i, list) => m.label !== list[i - 1]?.label);
    if (names.length < 2) continue;

    const after = [];
    for (let i = end + 1; marks[i] && !marks[i].label; i++) {
      if (after.length && breakIn(line.slice(marks[i - 1].end, marks[i].at)) === 2) break;
      after.push(marks[i]);
    }
    const before = marks.slice(0, start);
    const fit = (numbers) =>
      [numbers.filter((m) => wanted.includes(m.number)), numbers].find((list) => list.length === names.length);
    const numbers = fit(after) ?? (before.some((m) => m.label) ? undefined : fit(before));
    numbers?.forEach((m, i) => pairs.set(m, names[i].label));
  }
  return pairs;
}

/** The label before or after a number, whichever is not separated from it. */
function neighbour(line, marks, index, labelFirst) {
  const mark = marks[index];
  const before = marks.slice(0, index).findLast((m) => m.label);
  const after = marks.slice(index + 1).find((m) => m.label);
  if (!before || !after) return (before ?? after)?.label;
  const gapAfter = line.slice(mark.end, after.at);
  const breakBefore = breakIn(line.slice(before.end, mark.at));
  const breakAfter = breakIn(gapAfter);
  if (breakBefore !== breakAfter) return (breakBefore < breakAfter ? before : after).label;
  if (breakBefore === 0) return (/\b(?:in|for)\s+(?:the |our )?$/.test(gapAfter) ? after : before).label;
  return (labelFirst ? before : after).label;
}

function linksIn(line, labels, wanted) {
  const marks = marksIn(line, labels);
  const pairs = pairsInOrder(line, marks, wanted);
  const labelFirst = Boolean(marks.find((m) => m.label || wanted.includes(m.number))?.label);
  return marks.flatMap((mark, i) =>
    mark.label ? [] : [{ number: mark.number, label: pairs.get(mark) ?? neighbour(line, marks, i, labelFirst) }],
  );
}

/** Lines with their table cells. header is the first row of the table, null outside of a table. */
function* linesOf(text) {
  let header = null;
  for (const line of text.split("\n")) {
    const cells = /^\s*\|/.test(line) ? line.split("|").slice(1) : null;
    header = cells && (header ?? cells);
    yield { line, cells, header };
  }
}

/**
 * Gives each number to one label only: the one in its table row or column, the
 * nearest one in its line, or the heading above a line without a label.
 */
function numbersByLabel(text, labels, wanted) {
  const labelIn = (part) => marksIn(part ?? "", labels).find((m) => m.label)?.label;
  const links = [];
  let heading;
  for (const { line, cells, header } of linesOf(text)) {
    if (cells) {
      const row = labelIn(line);
      cells.forEach((cell, i) => {
        for (const link of linksIn(cell, labels, wanted)) {
          links.push({ ...link, label: link.label ?? row ?? labelIn(header[i]) ?? heading });
        }
      });
      continue;
    }
    const inLine = linksIn(line, labels, wanted);
    const names = new Set(marksIn(line, labels).flatMap((m) => m.label ?? []));
    if (names.size > 0) {
      heading = names.size === 1 && !inLine.some((l) => wanted.includes(l.number)) ? [...names][0] : undefined;
    } else if (/^\s*#/.test(line)) heading = undefined;
    links.push(...inLine.map((link) => ({ ...link, label: link.label ?? heading })));
  }
  return links;
}

/** A grade that is not the start of a scale, such as "J–L" or "A to L". */
const LETTER = /([B-L])(?!\w)(?!\s*(?:to|through|[–—-])\s*(?:grade\s+)?[A-L](?!\w))/.source;
/** Words and signs without a meaning of their own. (?=(…))\1 never tries a second way, so long texts stay fast. */
const FILLER = String.raw`(?=((?:[\s:=|"'–—-]|\((?!${LETTER})[^()]{0,80}\)|\b(?:is|was|of|as|at|an?|the|level|letter|code|score|rating)\b)*))`;
/** "grade of **L**", "Grade | L", "graded L", and "grade for F0880 is L". */
const GRADE_AFTER = [
  new RegExp(`^d?${FILLER}\\1\\(?${LETTER}`),
  new RegExp(`^d?\\s*(?:\\([^()]*\\)\\s*)?(?:of|for|on|assigned|given)\\s[^.;|]{1,80}?\\s(?:is|was)\\b${FILLER}\\1${LETTER}`),
];
const GRADE_RANGE_BEFORE = /(?:\b[A-L]\s*(?:to|through|[–—-])|\bup to)\s*$/;

/** The first grade directly after its label or below it in a table. A scale such as "A to L" is no grade. */
function firstGrade(text, near) {
  for (const { line, cells, header } of linesOf(text)) {
    for (const label of line.matchAll(new RegExp(near, "gi"))) {
      const rest = line.slice(label.index + label[0].length);
      const letter = GRADE_AFTER.map((pattern) => rest.match(pattern)?.at(-1)).find(Boolean);
      if (letter && !GRADE_RANGE_BEFORE.test(line.slice(0, label.index))) return letter;
    }
    const below = cells?.find((cell, i) => new RegExp(near, "i").test(header[i] ?? "") && /^\s*[A-L](?!\w)/.test(cell));
    if (below) return below.trim()[0];
  }
  return null;
}

function missingFact(text, fact, facts) {
  if (typeof fact.value === "string") {
    const grade = firstGrade(text, fact.near);
    return grade === fact.value ? null : `${fact.value} is not directly after "${fact.near}", found ${grade}`;
  }
  if (fact.near) {
    const labels = QUESTIONS.labels.find((group) => group.includes(fact.near)) ?? [fact.near];
    const wanted = facts.flatMap((f) => (labels.includes(f.near) ? f.value : []));
    const found = numbersByLabel(text, labels, wanted).some((l) => l.label === fact.near && l.number === fact.value);
    return found ? null : `${fact.value} does not belong to "${fact.near}"`;
  }
  const loose = (value) => value.toLowerCase().replace(/[-\s]+/g, " ");
  if (fact.text) return loose(text).includes(loose(fact.text)) ? null : `"${fact.text}" is missing`;
  return new RegExp(fact.pattern, "i").test(text) ? null : `nothing fits /${fact.pattern}/`;
}

function chartFindings(raw, facts) {
  const block = raw.match(CHART);
  if (!block) return ["the chart is missing"];
  let chart;
  try {
    chart = JSON.parse(block[1]);
  } catch {
    return ["the chart is not valid JSON"];
  }
  return facts.flatMap(({ near, value }) => {
    const index = (chart.labels ?? []).findIndex((label) => new RegExp(near, "i").test(label));
    const shown = (chart.datasets ?? []).map((set) => set.data?.[index]);
    return index >= 0 && shown.includes(value) ? [] : [`the chart does not show ${value} for "${near}"`];
  });
}

/** What the stream itself says, without looking at the content. */
function streamFindings(answer) {
  const findings = answer.errors.map((text) => `error: ${text}`);
  if (answer.errors.length === 0) {
    if (answer.finishReason !== "stop") findings.push(`finish reason ${answer.finishReason}`);
    if (!answer.text.trim()) findings.push("the answer is empty");
  }
  return findings;
}

export function judge(question, answer) {
  const findings = streamFindings(answer);
  // The content of a failed answer would only repeat the same fault.
  if (findings.length > 0) return findings;

  const text = plain(answer.text);
  for (const fact of question.expect) {
    const missing = missingFact(text, fact, question.expect);
    if (missing) findings.push(missing);
  }
  const forbidden = [...QUESTIONS.forbidAlways, ...(question.refusal ? [] : QUESTIONS.forbidRefusal), ...(question.forbid ?? [])];
  for (const pattern of forbidden) {
    const found = text.match(new RegExp(pattern, "i"));
    if (found) findings.push(`forbidden text "${found[0]}"`);
  }
  if (question.minLength && text.trim().length < question.minLength) {
    findings.push(`only ${text.trim().length} characters, expected ${question.minLength}`);
  }
  if (question.chart) {
    findings.push(...chartFindings(answer.text, question.expect.filter((f) => typeof f.value === "number")));
  }
  return findings;
}

/* ── running the tests ─────────────────────────────────────────────── */

class LimitReached extends Error {}

const NAMES = {
  T5: "right version",
  T6: "pages and files",
  T7: "streaming",
  T8: "tool and chart",
  T9: "states",
  T10: "citation",
  T11: "content filter",
  T12: "POC draft",
  T13: "refusal",
  T14: "memory",
  T15: "foreign threads are closed",
  T16: "pairing without Teams",
  T17: "Teams endpoint without a licence",
  T23: "request limit with a forged address",
  T24: "closed without a sign-in",
};

const waitFrom = (res, fallback) => {
  const seconds = Number(res.headers.get("retry-after") ?? "");
  return seconds > 0 ? seconds : fallback;
};

class Run {
  constructor({ url, commit, gap, patience, token }) {
    this.url = new URL(url).origin;
    this.token = token;
    this.commit = commit;
    this.gap = gap;
    this.patience = patience;
    this.sent = 0;
    this.lastQuestion = -Infinity;
    this.results = [];
    this.answers = [];
    this.stopped = null;
  }

  /** The free paths never get the token: the app itself checks the token of Teams there. */
  async request(route, init = {}) {
    const headers = new Headers(init.headers);
    if (this.token && !FREE_PATHS.includes(route)) headers.set("authorization", `Bearer ${this.token}`);
    return fetch(this.url + route, { signal: AbortSignal.timeout(60_000), ...init, headers });
  }

  async page(route, seconds) {
    const res = await this.request(route, { signal: AbortSignal.timeout(seconds * 1000) });
    return { res, body: Buffer.from(await res.arrayBuffer()) };
  }

  /** Without a token and a redirect, and with the path as it is written. fetch would clean it up. */
  async stranger(method, route, content, seconds) {
    const req = (this.url.startsWith("https:") ? https : http).request(this.url, {
      method,
      path: route,
      headers: content ? { "content-type": "application/json", "content-length": content.length } : {},
      signal: AbortSignal.timeout(seconds * 1000),
    });
    req.end(content);
    const [res] = await once(req, "response");
    const headers = new Headers(res.headers.location ? { location: res.headers.location } : {});
    return { res: { status: res.statusCode, headers }, body: await buffer(res) };
  }

  async secondTry(route, reason, pause = this.patience * 250) {
    console.log(`      second try for ${route}: ${reason}`);
    await sleep(pause);
  }

  /**
   * A page or a file with its content. Only a slow server or a broken connection gets a second try.
   * Without afterTimeout, the first try has the long time and a slow server gets none.
   */
  async load(route, send = (seconds) => this.page(route, seconds), afterTimeout = true) {
    for (let attempt = 1; ; attempt++) {
      const seconds = attempt === 1 && afterTimeout ? this.patience : this.patience * 3;
      let isLate = false;
      let reason;
      try {
        const { res, body } = await send(seconds);
        if (attempt === 2 || !NOT_READY_STATUS.includes(res.status)) return { res, body };
        reason = `status ${res.status}`;
      } catch (e) {
        if (e instanceof LimitReached) throw e;
        isLate = [e.name, e.cause?.name].includes("TimeoutError");
        reason = isLate
          ? `no answer in ${seconds} seconds`
          : (e.cause?.code ?? e.cause?.message ?? e.code ?? e.message);
        if (attempt === 2 || !(isLate ? afterTimeout : NOT_READY_CODES.includes(reason))) throw new Error(`${route}: ${reason}`);
      }
      // A restart needs a moment. After a timeout there was enough waiting.
      await this.secondTry(route, reason, isLate ? 0 : undefined);
    }
  }

  /** For routes with a request limit: 429 says nothing about the test itself. */
  async limited(route, init) {
    const res = await this.request(route, init);
    if (res.status === 429) throw new LimitReached(`${route} answers 429`);
    return res;
  }

  postJson(route, body, headers = {}, seconds = 60) {
    return this.limited(route, {
      method: "POST",
      headers: { "content-type": "application/json", ...headers },
      body: typeof body === "string" ? body : JSON.stringify(body),
      signal: AbortSignal.timeout(seconds * 1000),
    });
  }

  async test(id, run) {
    let findings;
    try {
      findings = await run();
    } catch (e) {
      if (e instanceof LimitReached) throw e;
      findings = [`${e.message}${e.cause ? ` (${e.cause.code ?? e.cause.message})` : ""}`];
    }
    this.report(id, findings);
  }

  report(id, findings) {
    const known = this.results.find((r) => r.id === id);
    if (known) known.findings.push(...findings);
    else this.results.push({ id, name: NAMES[id], findings: [...findings] });
    console.log(`  ${findings.length ? "✗" : "✓"} ${id} ${NAMES[id]}`);
    for (const finding of findings) console.log(`      ${finding}`);
  }

  async waitForGap() {
    const left = this.lastQuestion + this.gap * 1000 - performance.now();
    if (left > 0) await sleep(left);
  }

  /** One question. It is repeated once: after a busy answer, or when it did not reach the app. */
  async ask(messages, threadKey) {
    for (let attempt = 1; ; attempt++) {
      if (this.sent >= MAX_QUESTIONS) throw new LimitReached(`this run may ask only ${MAX_QUESTIONS} questions`);
      await this.waitForGap();
      this.sent += 1;
      let answer;
      let wait = BUSY_WAIT_S;
      let limit = null;
      let status;
      try {
        const res = await this.request("/api/agent", {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({ messages, ...(threadKey ? { threadKey } : {}) }),
          signal: AbortSignal.timeout(150_000),
        });
        status = res.status;
        if (res.status === 429) {
          limit = "busy";
          wait = waitFrom(res, REQUEST_LIMIT_WAIT_S);
          await res.body?.cancel();
        } else if (!res.ok) {
          answer = { ...newAnswer(), errors: [`status ${res.status}: ${(await res.text()).slice(0, 200)}`] };
        } else {
          answer = await readAnswer(res);
          answer.contentType = res.headers.get("content-type") ?? "";
          limit = limitIn(answer.errors.join(" "));
        }
      } finally {
        this.lastQuestion = performance.now();
      }
      if (attempt === 1 && NOT_READY_STATUS.includes(status)) {
        await this.secondTry("/api/agent", `status ${status}`);
        continue;
      }
      if (!limit) return answer;
      if (limit !== "busy") throw new LimitReached(`the ${limit} limit is used up`);
      if (attempt === 2) throw new LimitReached("still busy after a repeated question");
      console.log(`      busy, the question is repeated in ${wait} seconds`);
      await sleep(wait * 1000);
    }
  }

  async question(question, history, threadKey) {
    const message = { id: randomUUID(), role: "user", parts: [{ type: "text", text: question.ask }] };
    const answer = await this.ask([...history, message], threadKey);
    this.answers.push({ id: question.id, test: question.test, ask: question.ask, ...answer });
    const reply = { id: randomUUID(), role: "assistant", parts: answer.parts.map((text) => ({ type: "text", text })) };
    return { answer, history: [...history, message, reply] };
  }

  judged(question, answer) {
    const findings = judge(question, answer);
    if (findings.length && answer.text) {
      findings.push(`answer to "${question.ask}": ${answer.text.replace(/\s+/g, " ").slice(0, 400)}`);
    }
    this.report(question.test, findings);
  }

  /* ── the tests of level quick ────────────────────────────────────── */

  async version() {
    const { res, body: content } = await this.load("/api/health");
    if (res.status !== 200) return [`status ${res.status}`];
    const body = JSON.parse(content);
    const findings = [];
    if (body.status !== "ok") findings.push(`status field ${JSON.stringify(body.status)}`);
    if (!/^[0-9a-f]{40}$/.test(body.commit ?? "")) findings.push(`no full commit: ${JSON.stringify(body.commit)}`);
    else if (this.commit && !body.commit.startsWith(this.commit)) {
      findings.push(`commit ${body.commit} instead of ${this.commit}`);
    } else console.log(`      commit ${body.commit}${this.commit ? "" : " (not compared, --commit is missing)"}`);
    return findings;
  }

  async pages() {
    const findings = [];
    const load = async (route, type, end) => {
      const { res, body } = await this.load(route).catch((e) => {
        findings.push(e.message);
        return { body: Buffer.alloc(0) };
      });
      if (!res) return body;
      const { origin, host } = new URL(res.url);
      if (origin !== this.url) findings.push(`${route}: leads to ${host}, SMOKE_TOKEN is missing or not accepted`);
      else if (res.status !== 200) findings.push(`${route}: status ${res.status}`);
      else if (!(res.headers.get("content-type") ?? "").includes(type)) {
        findings.push(`${route}: type ${res.headers.get("content-type")}`);
      } else if (body.length === 0) findings.push(`${route}: empty`);
      else if (end && res.url !== this.url + end) findings.push(`${route}: leads to ${res.url.slice(this.url.length)}, not to ${end}`);
      return body;
    };
    // The number of the day at its end is long ago, as in an old link.
    const { route: surveyRoute, facility } = QUESTIONS.surveyPage;
    const [home, , , pdf, survey] = await Promise.all([
      load("/", "text/html"),
      load("/surveys", "text/html"),
      load("/financial", "text/html"),
      load("/samples/fleming-island-f0677.pdf", "application/pdf"),
      load(surveyRoute, "text/html"),
      load("/finance?from=smoke", "text/html", "/financial?from=smoke"),
    ]);
    if (!survey.toString("utf8").includes(`>${facility}<`)) findings.push(`${surveyRoute}: does not show "${facility}"`);
    if (pdf.subarray(0, 5).toString("latin1") !== "%PDF-") findings.push("the PDF is not a PDF");
    const asset = home.toString("utf8").match(/\/_next\/static\/[^"'\\\s?]+\.js/);
    if (asset) await load((this.asset = asset[0]), "javascript");
    else findings.push("/ names no file under /_next/static");
    return findings;
  }

  async closed() {
    const findings = [];
    const pathIn = ({ headers }) => (headers.get("location") ?? "").replace(this.url, "");
    const isClosed = ({ res, body }) =>
      !body.includes("/_next/") &&
      ([401, 403].includes(res.status) ||
        (res.status >= 300 &&
          res.status < 400 &&
          /^(https:\/\/login\.(microsoftonline\.com|windows\.net)|\/\.auth\/login\/aad)[/?]/.test(`${pathIn(res)}/`)));
    // An error page or the way back to the free path shows nothing.
    const isHarmless = ({ res }) =>
      [400, 404, 405].includes(res.status) || (res.status >= 300 && res.status < 400 && FREE_PATHS.includes(pathIn(res)));

    const closed = [
      ...["/", "/surveys", "/financial", "/finance", QUESTIONS.surveyPage.route, "/samples/fleming-island-f0677.pdf"],
      this.asset ?? "/_next/static/chunks/main.js",
      ...["/api/agent", "/api/pair", "/api/poc-draft"],
    ].map((route) => ["GET", route]);
    // An open app would answer 400 here and not ask the model.
    for (const route of ["/api/agent", "/api/pair", "/api/poc-draft"]) closed.push(["POST", route, "{}"]);

    const look = async (method, route, content, isRight) => {
      try {
        const answer = await this.load(route, (seconds) => this.stranger(method, route, content, seconds));
        if (!isRight(answer)) findings.push(`${method} ${route}: open, status ${answer.res.status}`);
        else if (!isClosed(answer)) console.log(`      ${route}: status ${answer.res.status}, shows nothing`);
      } catch (e) {
        findings.push(`${method} ${e.message}`);
      }
    };
    await Promise.all([
      ...closed.map(([method, route, content]) => look(method, route, content, isClosed)),
      ...TRICKS.map((route) => look("GET", route, "", (answer) => isClosed(answer) || isHarmless(answer))),
    ]);
    return findings;
  }

  async teamsEndpoint() {
    const findings = [];
    const { res: state, body: stateBody } = await this.load("/api/messages");
    if (state.status !== 200) findings.push(`GET: status ${state.status}`);
    else {
      const { configured, outboundAuth } = JSON.parse(stateBody);
      if (configured !== true) findings.push(`configured is ${configured}`);
      if (outboundAuth !== "ok") findings.push(`outboundAuth is ${outboundAuth}`);
    }

    // "typing" starts no agent run, even if a wrong token is accepted.
    const activity = {
      type: "typing",
      channelId: "msteams",
      serviceUrl: "https://smba.trafficmanager.net/teams/",
      conversation: { id: "smoke", conversationType: "personal" },
    };
    for (const [name, body, headers, expected] of [
      ["invalid JSON", "{", {}, 400],
      ["no token", activity, {}, 401],
      ["self-made token", activity, { authorization: `Bearer ${selfMadeToken(activity.serviceUrl)}` }, 401],
    ]) {
      const send = async (seconds) => {
        const res = await this.postJson("/api/messages", body, headers, seconds);
        return { res, body: await res.text() };
      };
      const { res, body: answer } = await this.load("/api/messages", send, false);
      const text = answer.trim();
      if (res.status !== expected) findings.push(`${name}: status ${res.status} instead of ${expected}`);
      else if (expected === 401 && text !== "unauthorized") findings.push(`${name}: the text says more than "unauthorized"`);
    }
    return findings;
  }

  /** The first question is judged as T7, and in level full also as T8. */
  async streaming(alsoContent) {
    const [question] = QUESTIONS.questions;
    let answer;
    await this.test("T7", async () => {
      ({ answer } = await this.question(question, []));
      const findings = streamFindings(answer);
      if (findings.length > 0) return findings;
      if (!answer.contentType.startsWith("text/event-stream")) findings.push(`type ${answer.contentType}`);
      if (answer.pieces < 5) findings.push(`only ${answer.pieces} separate piece(s) of text`);
      if (answer.seconds < 1) findings.push(`only ${answer.seconds.toFixed(2)} seconds between first and last text`);
      if (findings.length === 0) console.log(`      ${answer.pieces} pieces in ${answer.seconds.toFixed(1)} seconds`);
      return findings;
    });
    if (!alsoContent) return;
    if (answer) this.judged(question, answer);
    else this.report(question.test, ["no answer, see T7"]);
  }

  async quick(full = false) {
    await this.test("T5", () => this.version());
    await this.test("T6", () => this.pages());
    await this.test("T17", () => this.teamsEndpoint());
    if (this.token) await this.test("T24", () => this.closed());
    await this.streaming(full);
  }

  /* ── the tests of level full ─────────────────────────────────────── */

  async foreignThreads() {
    const findings = [];
    for (const threadKey of ["teams-test", "web-123"]) {
      const messages = [{ id: "m1", role: "user", parts: [{ type: "text", text: "Hello" }] }];
      const res = await this.postJson("/api/agent", { messages, threadKey });
      await res.body?.cancel();
      if (res.status === 200) {
        // The key was accepted, so a question has gone to the model.
        this.sent += 1;
        this.lastQuestion = performance.now();
      }
      if (res.status !== 400) findings.push(`${threadKey}: status ${res.status} instead of 400`);
    }
    return findings;
  }

  async pairing() {
    const webId = randomUUID();
    const res = await this.postJson("/api/pair", { webId });
    if (res.status !== 200) return [`POST: status ${res.status}`];
    const { code } = await res.json();
    const findings = /^[A-Z0-9]{6}$/i.test(code ?? "") ? [] : ["the code has not 6 characters"];
    const state = await this.limited("/api/pair", { headers: { "x-web-id": webId } });
    if (state.status !== 200) findings.push(`GET: status ${state.status}`);
    else if ((await state.json()).paired !== false) findings.push("a new web ID is already paired");
    return findings;
  }

  /** "list" sends the whole conversation each time, "last" only the last message. */
  async conversation(mode) {
    const threadKey = `web-${randomUUID()}`;
    let history = [];
    for (const question of QUESTIONS.questions.filter((q) => q.thread === mode)) {
      await this.single(question, mode === "list" ? history : [], threadKey, (h) => (history = h));
    }
  }

  async single(question, history = [], threadKey, keep = () => {}) {
    let asked;
    try {
      asked = await this.question(question, history, threadKey);
    } catch (e) {
      if (e instanceof LimitReached) throw e;
      this.report(question.test, [`"${question.ask}": ${e.message}`]);
      return;
    }
    keep(asked.history);
    this.judged(question, asked.answer);
  }

  async full() {
    await this.quick(true);
    await this.test("T15", () => this.foreignThreads());
    await this.test("T16", () => this.pairing());
    for (const question of QUESTIONS.questions.slice(1)) {
      if (!question.thread) await this.single(question);
    }
    await this.conversation("list");
    await this.conversation("last");
  }

  /* ── only on request: it uses up the request limit ───────────────── */

  async requestLimit() {
    const statuses = [];
    for (let i = 1; i <= 31; i++) {
      const forged = Array.from({ length: 4 }, () => randomInt(1, 255)).join(".");
      const res = await this.request("/api/agent", {
        method: "POST",
        headers: { "x-forwarded-for": forged, "client-ip": forged },
      });
      await res.body?.cancel();
      statuses.push(res.status);
      if (res.status === 429 && i < 31) {
        throw new LimitReached(`429 came at request ${i}, earlier requests from here still count. Wait 10 minutes`);
      }
    }
    const others = statuses.slice(0, 30).filter((status) => status !== 400);
    const findings = others.length ? [`${others.length} of the first 30 did not get 400: ${[...new Set(others)]}`] : [];
    if (statuses[30] !== 429) findings.push(`request 31 got ${statuses[30]} instead of 429`);
    return findings;
  }

  async start(work) {
    try {
      await work();
    } catch (e) {
      if (!(e instanceof LimitReached)) throw e;
      this.stopped = e.message;
    }
    const failed = this.results.filter((r) => r.findings.length).map((r) => r.id);
    const exitCode = this.stopped ? 2 : failed.length ? 1 : 0;
    console.log(`\nQuestions sent: ${this.sent}`);
    if (failed.length) console.log(`Failed: ${failed.join(", ")}`);
    if (this.stopped) console.log(`Stopped by a limit: ${this.stopped}. The remaining tests did not run.`);
    if (exitCode === 0) console.log("All tests passed.");
    return { exitCode, questions: this.sent, failed, stopped: this.stopped, results: this.results, answers: this.answers };
  }
}

/** A token with the right claims but a key that nobody knows. */
function selfMadeToken(serviceUrl) {
  const { privateKey } = generateKeyPairSync("rsa", { modulusLength: 2048 });
  const now = Math.floor(Date.now() / 1000);
  const encode = (value) => Buffer.from(JSON.stringify(value)).toString("base64url");
  const content = `${encode({ alg: "RS256", typ: "JWT", kid: "self-made" })}.${encode({
    iss: "https://api.botframework.com",
    aud: "00000000-0000-0000-0000-000000000000",
    serviceurl: serviceUrl,
    nbf: now - 60,
    exp: now + 600,
  })}`;
  return `${content}.${sign("RSA-SHA256", Buffer.from(content), privateKey).toString("base64url")}`;
}

/* ── self-test ─────────────────────────────────────────────────────── */

const COMMIT = "a".repeat(40);

const FAKE_ANSWERS = {
  "margin-by-line": (fault) => {
    const skilled = fault === "wrong-number" ? 7.9 : 7.5;
    const chart = {
      type: "bar",
      title: "Operating margin by service line (%)",
      labels: ["Skilled Nursing", "Assisted Living", "Home Health", "Hospice", "Rehabilitation"],
      datasets: [{ label: "Operating margin %", data: [skilled, 12.3, 9.3, 12.4, 10.2] }],
    };
    return `Hospice leads, and Skilled Nursing trails.\n\n- **Skilled Nursing:** ${skilled}%\n- **Assisted Living:** 12.3%\n- **Home Health:** 9.3%\n- **Hospice:** 12.4%\n- **Rehabilitation:** 10.2%\n\n\`\`\`chart\n${JSON.stringify(chart)}\n\`\`\`\n\nSource: service-line benchmarks (illustrative).`;
  },
  states: () =>
    "By total citations, **Georgia** is highest with 48 in 70 locations. Per location, **Maryland** is highest with 28 in only 6 locations.\n\nSource: portfolio dataset.",
  "ij-narratives": () =>
    `**Fleming Island, F0880 (grade L):** "Surveyor reviewed infection-control logs for the 30 days preceding the survey. Hand-hygiene compliance audit data was missing for 18 of 30 days, and two residents on the same hall developed facility-acquired respiratory infections during a documented staffing gap. The infection preventionist confirmed audits were deferred and not back-filled."\n\n**Macon, F0686 (grade J):** "Resident #R187 was admitted with a Stage 2 pressure ulcer on the sacrum."\n\nSource: survey dataset.`,
  "pressure-ulcer-narratives": () =>
    `**Macon, F0686 (grade J):** "Resident #R187 was admitted with a Stage 2 pressure ulcer on the sacrum. Treatment record showed inconsistent application of the prescribed dressing. Three of seven scheduled changes in the past week were not documented. Wound care nurse interview confirmed staffing shortfalls on weekend shifts contributed to the missed changes."\n\n**Marietta, F0686 (grade G):** "Surveyor observed an unattended cleaning cart in the central hallway."\n\nSource: survey dataset.`,
  "poc-draft": (fault) =>
    `${fault === "no-draft" ? "" : "**DRAFT** "}Plan of Correction for F0880 (infection control):\n1. Resume the daily hand-hygiene audits.\n2. Report the results each week.\n\nIt needs a compliance review before it is submitted. Source: survey dataset.`,
  "poc-fleming": (fault) => FAKE_ANSWERS["poc-draft"](fault),
  refusal: () =>
    "I can’t answer this with confidence because staff turnover is not in the datasets. To proceed, ask HR for the figure.",
  "list-1": () => "Fleming Island has one open survey. It cites F0880, F0656, F0725 and F0689. Source: survey dataset.",
  "list-2": () => "F0880 has grade **L**, which is Immediate Jeopardy (the most serious level). Source: survey dataset.",
  "list-3": (_, memory) => (/Fleming Island/.test(memory) ? "Fleming Island has 120 beds." : "Which facility do you mean?"),
  "last-1": () => "Hospice has an operating margin of 12.4%. Source: service-line benchmarks.",
  "last-2": () => "Maryland has the lowest occupancy at 78.8%. Source: portfolio dataset.",
  "last-3": (_, memory) => (/Hospice/.test(memory) ? "Hospice has 13 locations." : "Which service line do you mean?"),
};

const FAKE_TOKEN = "made-up-token";

/**
 * Behaves like the deployed app, in the stream format of ai 7.0.58, with one fault
 * if wanted. With a fault that starts with "sign-in", it wants the token like Azure.
 */
export async function startFakeServer(fault = "none") {
  const asksForSignIn = fault.startsWith("sign-in");
  const threads = new Map();
  let agentRequests = 0;
  /** So many requests for the page /financial never get an answer. */
  let hanging = { "hangs-once": 1, "hangs-always": Infinity }[fault] ?? 0;
  /** With the fault "short-503", /financial is ready a moment after its first request. */
  let readyAt = 0;

  const agent = async (body, reply, res) => {
    agentRequests += 1;
    if (fault === "always-429") return reply(429, { error: "Too many requests." }, { "retry-after": "1" });
    if (agentRequests > 30) return reply(429, { error: "Too many requests." });
    let input;
    try {
      input = JSON.parse(body);
    } catch {
      return reply(400, { error: "invalid body" });
    }
    const { messages, threadKey } = input;
    if (!messages?.length) return reply(400, { error: "no question" });
    if (threadKey !== undefined && !/^web-[0-9a-f]{8}(-[0-9a-f]{4}){3}-[0-9a-f]{12}$/.test(threadKey)) {
      return reply(400, { error: "invalid thread key" });
    }
    const textOf = (message) => message.parts.map((part) => part.text).join("");
    const asked = textOf(messages.at(-1));
    const question = QUESTIONS.questions.find((q) => q.ask === asked);
    const memory = [threads.get(threadKey) ?? "", ...messages.slice(0, -1).map(textOf)].join("\n");
    const text = question ? FAKE_ANSWERS[question.id](fault, memory) : "I do not know this question.";
    if (threadKey) threads.set(threadKey, `${memory}\n${asked}\n${text}`);

    const send = (part) => res.write(`data: ${typeof part === "string" ? part : JSON.stringify(part)}\n\n`);
    res.writeHead(200, {
      "content-type": "text/event-stream",
      "cache-control": "no-cache, no-transform",
      "x-vercel-ai-ui-message-stream": "v1",
      "x-accel-buffering": "no",
    });
    send({ type: "start", messageId: randomUUID() });
    send({ type: "start-step" });
    const error = {
      "daily-limit": "The demo has answered as many questions as it may today, so please try again tomorrow.",
      "error-part": "Something went wrong while answering, so please try again.",
    }[fault];
    if (error) {
      send({ type: "error", errorText: error });
      send({ type: "finish-step" });
      send({ type: "finish", finishReason: "error" });
    } else {
      send({ type: "tool-input-available", toolCallId: "call-1", toolName: "fake_tool", input: {} });
      send({ type: "tool-output-available", toolCallId: "call-1", output: { ok: true } });
      send({ type: "finish-step" });
      send({ type: "start-step" });
      send({ type: "text-start", id: "text-1" });
      const slow = question === QUESTIONS.questions[0];
      const length = Math.ceil(text.length / (slow ? 7 : 2));
      const pieces = Array.from({ length: Math.ceil(text.length / length) }, (_, i) => text.slice(i * length, (i + 1) * length));
      if (slow && fault === "buffered") {
        await sleep(1500);
        res.cork();
      }
      for (const delta of pieces) {
        if (slow && fault !== "buffered") await sleep(250);
        send({ type: "text-delta", id: "text-1", delta });
      }
      send({ type: "text-end", id: "text-1" });
      send({ type: "finish-step" });
      send({ type: "finish", finishReason: "stop" });
    }
    send("[DONE]");
    res.end();
  };

  const server = createServer(async (req, res) => {
    let body = "";
    for await (const bytes of req) body += bytes;
    const reply = (status, content, headers = {}) => {
      const isText = typeof content === "string";
      res.writeHead(status, { "content-type": isText ? "text/html" : "application/json", ...headers });
      res.end(isText ? content : JSON.stringify(content));
    };
    // Azure cleans the path before it compares it.
    const cleaned = asksForSignIn
      ? path.posix.normalize(decodeURIComponent(req.url.split("?")[0]).replaceAll("\\", "/").replaceAll(";", ""))
      : req.url;
    const route = `${req.method} ${cleaned}`;
    const isFree =
      FREE_PATHS.includes(cleaned) ||
      (fault === "sign-in-free-beginning" && FREE_PATHS.some((free) => req.url.startsWith(free))) ||
      (fault === "sign-in-open-page" && route === "GET /financial");
    if (asksForSignIn && !isFree && req.headers.authorization !== `Bearer ${FAKE_TOKEN}`) {
      if (req.method === "POST") reply(401, "You do not have permission to view this directory or page.");
      else reply(302, "", { location: `https://login.microsoftonline.com/made-up/oauth2/v2.0/authorize` });
      return;
    }
    if (route === "GET /financial" && hanging-- > 0) return;
    if (route === "GET /financial" && fault === "slow-page") await sleep(3000);
    if (route === "GET /financial" && fault === "short-503") {
      readyAt ||= performance.now() + 250;
      if (performance.now() < readyAt) return reply(503, "not ready");
    }
    if (route === "GET /financial" && fault === "status-500") reply(500, "broken");
    else if (route === "GET /api/health") reply(200, { status: "ok", commit: fault === "old-commit" ? "b".repeat(40) : COMMIT });
    else if (/^GET \/finance(\?|$)/.test(route)) reply(307, "", { location: req.url.replace("/finance", "/financial") });
    else if (["GET /", "GET /surveys", "GET /financial", "GET /financial?from=smoke"].includes(route)) reply(200, '<script src="/_next/static/chunks/main.js"></script>');
    else if (route === `GET ${QUESTIONS.surveyPage.route}`) reply(200, `<h2>${QUESTIONS.surveyPage.facility}</h2>`);
    else if (route === "GET /_next/static/chunks/main.js") reply(200, "0;", { "content-type": "application/javascript" });
    else if (route === "GET /samples/fleming-island-f0677.pdf") reply(200, "%PDF-1.7", { "content-type": "application/pdf" });
    else if (route === "GET /api/messages") reply(200, { endpoint: "fake", configured: true, outboundAuth: "ok" });
    else if (route === "POST /api/messages") {
      if (req.headers.authorization === `Bearer ${FAKE_TOKEN}`) reply(500, "the token of the test came here");
      else if (body === "{") reply(400, "invalid activity payload");
      else reply(401, "unauthorized");
    } else if (route === "POST /api/pair") reply(200, { code: "ABC234", ttlSeconds: 600, instruction: "fake" });
    else if (route === "GET /api/pair") reply(req.headers["x-web-id"] ? 200 : 400, { paired: false });
    else if (route === "POST /api/agent") await agent(body, reply, res);
    else reply(404, "not found");
  });
  await new Promise((done) => server.listen(0, "127.0.0.1", done));
  return {
    url: `http://127.0.0.1:${server.address().port}`,
    close: () =>
      new Promise((done) => {
        server.close(done);
        server.closeAllConnections();
      }),
  };
}

const FULL = ["--level", "full", "--commit", COMMIT];
const IMPATIENT = ["--level", "quick", "--patience", "2"];
const SELF_TESTS = [
  // name, fault of the server, arguments, exit code, failed tests, questions, pages with a second try
  ["healthy server", "none", FULL, 0, [], QUESTIONS.questions.length],
  ["healthy server, level quick", "none", ["--level", "quick"], 0, [], 1],
  ["request limit", "none", ["--only", "rate-limit"], 0, [], 0],
  ["error part", "error-part", ["--level", "quick"], 1, ["T7"], 1],
  ["daily limit", "daily-limit", ["--level", "quick"], 2, [], 1],
  ['planted fault "buffered stream"', "buffered", FULL, 1, ["T7"], QUESTIONS.questions.length],
  ['planted fault "wrong number"', "wrong-number", FULL, 1, ["T8"], QUESTIONS.questions.length],
  ['planted fault "missing DRAFT label"', "no-draft", FULL, 1, ["T12"], QUESTIONS.questions.length],
  ['planted fault "old commit"', "old-commit", FULL, 1, ["T5"], QUESTIONS.questions.length],
  ['planted fault "permanent 429"', "always-429", FULL, 2, [], 2],
  ["a page that hangs once", "hangs-once", IMPATIENT, 0, [], 1, ["/financial"]],
  ["a page that needs longer than the first limit", "slow-page", IMPATIENT, 0, [], 1, ["/financial"]],
  ["a page with a short 503", "short-503", IMPATIENT, 0, [], 1, ["/financial"]],
  ['planted fault "hanging page"', "hangs-always", IMPATIENT, 1, ["T6"], 1, ["/financial"]],
  ['planted fault "page with status 500"', "status-500", IMPATIENT, 1, ["T6"], 1],
  ["healthy server with a sign-in", "sign-in", IMPATIENT, 0, [], 1],
  ["healthy server with a sign-in, only from outside", "sign-in", ["--only", "closed"], 0, [], 0],
  ['planted fault "one page is open"', "sign-in-open-page", IMPATIENT, 1, ["T24"], 1],
  ['planted fault "free by the beginning of the path"', "sign-in-free-beginning", IMPATIENT, 1, ["T24"], 1],
  ['planted fault "no sign-in at all"', "none", ["--only", "closed"], 1, ["T24"], 0],
];

/** Runs this script as its own process against a fake server for each case. */
async function selfTest() {
  const folder = mkdtempSync(path.join(tmpdir(), "smoke-"));
  const outcomes = await Promise.all(
    SELF_TESTS.map(async ([name, fault, args, exitCode, failed, questions, repeated = []], i) => {
      const server = await startFakeServer(fault);
      const json = path.join(folder, `${i}.json`);
      const child = spawn(process.execPath, [FILE, "--url", server.url, "--gap", "0", "--json", json, ...args], {
        env: { ...process.env, SMOKE_TOKEN: fault.startsWith("sign-in") && !args.includes("closed") ? FAKE_TOKEN : "" },
      });
      let output = "";
      child.stdout.on("data", (bytes) => (output += bytes));
      child.stderr.on("data", (bytes) => (output += bytes));
      const code = await new Promise((done) => child.on("close", done));
      await server.close();
      let result = { failed: ["no result file"], questions: -1 };
      try {
        result = JSON.parse(readFileSync(json, "utf8"));
      } catch {
        /* reported as a wrong result */
      }
      const tries = [...output.matchAll(/ second try for (\S+): ./g)].map(([, route]) => route);
      const ok =
        code === exitCode &&
        String(result.failed) === String(failed) &&
        result.questions === questions &&
        String(tries) === String(repeated);
      const second = tries.length ? `, second try for ${tries.join(", ")}` : "";
      return { ok, output, line: `${name}: exit code ${code}, failed ${result.failed.join(", ") || "nothing"}${second}` };
    }),
  );
  for (const { ok, output, line } of outcomes) {
    console.log(`  ${ok ? "✓" : "✗"} ${line}`);
    if (!ok) console.log(output.replace(/^/gm, "      "));
  }
  const wrong = outcomes.filter((o) => !o.ok).length;
  const planted = SELF_TESTS.filter(([name]) => name.startsWith("planted fault")).length;
  console.log(wrong ? `\n${wrong} self-test(s) with a wrong result.` : `\nSelf-test passed: exactly the ${planted} planted faults were found.`);
  return wrong ? 1 : 0;
}

/* ── command line ──────────────────────────────────────────────────── */

function options() {
  const { values } = parseArgs({
    options: {
      url: { type: "string" },
      level: { type: "string" },
      commit: { type: "string" },
      gap: { type: "string", default: "45" },
      patience: { type: "string", default: "20" },
      json: { type: "string" },
      only: { type: "string" },
      "self-test": { type: "boolean", default: false },
    },
  });
  if (values["self-test"]) {
    if (process.env.GITHUB_ACTIONS !== "true") throw new Error("--self-test runs only in GitHub Actions");
    return values;
  }
  if (!/^https?:\/\/[^/]+\/?$/.test(values.url ?? "")) throw new Error("--url needs an address like https://host");
  if (values.only === undefined ? !["quick", "full"].includes(values.level) : !["rate-limit", "closed"].includes(values.only)) {
    throw new Error("use --level quick, --level full, --only rate-limit or --only closed");
  }
  if (values.commit !== undefined && !/^[0-9a-f]{7,40}$/.test(values.commit)) throw new Error("--commit needs a commit hash");
  const gap = Number(values.gap);
  if (!(gap >= 0)) throw new Error("--gap needs seconds");
  const patience = Number(values.patience);
  if (!(patience > 0)) throw new Error("--patience needs seconds");
  return { ...values, gap, patience, token: process.env.SMOKE_TOKEN };
}

async function main() {
  let chosen;
  try {
    chosen = options();
  } catch (e) {
    console.error(`${e.message}\nThe usage is at the top of scripts/smoke/smoke.mjs.`);
    return 1;
  }
  if (chosen["self-test"]) return selfTest();

  const run = new Run(chosen);
  console.log(`${chosen.only ?? chosen.level} test of ${run.url}`);
  const result = await run.start(async () => {
    if (chosen.only === "closed") await run.test("T24", () => run.closed());
    else if (chosen.only) await run.test("T23", () => run.requestLimit());
    else if (chosen.level === "full") await run.full();
    else await run.quick();
  });
  if (chosen.json) {
    writeFileSync(chosen.json, `${JSON.stringify({ url: run.url, level: chosen.only ?? chosen.level, ...result }, null, 2)}\n`);
  }
  return result.exitCode;
}

// The check script imports this file, then nothing may start.
if (path.basename(process.argv[1] ?? "") === "smoke.mjs") {
  main().then(
    (code) => (process.exitCode = code),
    (e) => {
      console.error(e);
      process.exitCode = 1;
    },
  );
}
