/*
 * Checks for the shared server helpers: client address, request limit, log
 * tags and the texts for failed or incomplete answers. Also checks that the web
 * server and network packages have their security fixes. Run with:
 *   pnpm exec tsx scripts/checks/base.check.ts
 * Exits 1 when a check fails.
 */
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { APICallError, RetryError } from "ai";
import { DailyLimitError } from "../../src/lib/agent/budget";
import {
  AgentTimeoutError,
  errorKind,
  finishMessage,
  userMessageFor,
  type AgentErrorKind,
} from "../../src/lib/agent/errors";
import { clientIp, userTag } from "../../src/lib/client-ip";
import { rateLimited } from "../../src/lib/rate-limit";

let failures = 0;
function check(name: string, run: () => void) {
  try {
    run();
    console.log(`  ✓ ${name}`);
  } catch (e) {
    failures++;
    console.error(`  ✗ ${name}\n${e instanceof Error ? e.message : e}`);
  }
}

/* ── client address ────────────────────────────────────────────────── */

const ipFrom = (forwarded?: string, azure?: string) =>
  clientIp(
    new Request("https://demo.example/", {
      headers: {
        ...(forwarded === undefined ? {} : { "x-forwarded-for": forwarded }),
        ...(azure === undefined ? {} : { "client-ip": azure }),
      },
    }),
  );

check("a forged first X-Forwarded-For entry is ignored", () => {
  assert.equal(ipFrom("198.51.100.1, 203.0.113.7:51234"), "203.0.113.7");
  assert.equal(ipFrom("198.51.100.1,198.51.100.2,203.0.113.7"), "203.0.113.7");
});
check("behind the sign-in, Client-IP still tells the visitors apart", () => {
  // The sign-in adds its own address, or puts it in the place of the list.
  for (const forwarded of ["203.0.113.7:51234, 169.254.130.1", "169.254.130.1", undefined]) {
    assert.equal(ipFrom(forwarded, "203.0.113.7:51234"), "203.0.113.7", `for ${forwarded}`);
    assert.equal(ipFrom(forwarded, "[2001:db8:1:2::1]:51234"), "2001:db8:1:2::/64", `for ${forwarded}`);
  }
});
check("IPv4 with a port loses the port", () => {
  assert.equal(ipFrom("203.0.113.7:443"), "203.0.113.7");
});
check("all addresses of one /64 network are one caller, in every spelling", () => {
  const spellings = [
    "2001:db8:1:2::1",
    "[2001:db8:1:2::1]",
    "[2001:db8:1:2::1]:51234",
    "2001:DB8:1:2:ffff:ffff:ffff:ffff",
    "2001:0db8:0001:0002:0000:0000:0000:0001",
  ];
  for (const address of spellings) assert.equal(ipFrom(address), "2001:db8:1:2::/64", `for ${address}`);
  assert.equal(ipFrom("2001:db8:1:3::1"), "2001:db8:1:3::/64", "the next network");
  assert.equal(ipFrom("2001:db8::1"), "2001:db8::/64");
  assert.equal(ipFrom("1:0:0:4:5:6:7:8"), "1:0:0:4::/64");
  assert.equal(ipFrom("fe80::1%eth0"), "fe80::/64");
  assert.equal(ipFrom("::1"), "::/64");
});
check("an IPv4 address written as IPv6 counts as the IPv4 address", () => {
  for (const address of ["::ffff:203.0.113.7", "[::ffff:203.0.113.7]:443", "::FFFF:cb00:7107", "0:0:0:0:0:ffff:cb00:7107"]) {
    assert.equal(ipFrom(address), "203.0.113.7", `for ${address}`);
  }
});
check("a missing or invalid address is unknown", () => {
  const invalid = ["", "garbage", "999.1.1.1", "203.0.113.7:port", "[garbage]:443", "203.0.113.7, "];
  assert.equal(ipFrom(), "unknown");
  for (const value of invalid) assert.equal(ipFrom(value), "unknown", `for "${value}"`);
});

/* ── request limit ─────────────────────────────────────────────────── */

check("request 31 is refused until the window has passed", () => {
  const realNow = Date.now;
  let now = realNow();
  Date.now = () => now;
  try {
    const ask = (key: string) => rateLimited("agent", key, 30, 600_000);
    for (let i = 1; i <= 30; i++) assert.equal(ask("203.0.113.7"), false, `request ${i}`);
    assert.equal(ask("203.0.113.7"), true, "request 31");
    assert.equal(ask("203.0.113.8"), false, "another address");
    assert.equal(rateLimited("pair", "203.0.113.7", 10, 600_000), false, "another bucket");
    now += 599_999;
    assert.equal(ask("203.0.113.7"), true, "just before the end of the window");
    now += 1;
    assert.equal(ask("203.0.113.7"), false, "after the window");
  } finally {
    Date.now = realNow;
  }
});

/* ── log tags ──────────────────────────────────────────────────────── */

check("userTag is stable and does not contain the value", () => {
  for (const value of ["203.0.113.7", "00000000-0000-4000-8000-000000000001"]) {
    assert.match(userTag(value), /^[0-9a-f]{16}$/);
    assert.equal(userTag(value), userTag(value));
    assert.ok(!userTag(value).includes(value));
  }
  assert.notEqual(userTag("203.0.113.7"), userTag("203.0.113.8"));
});

/* ── errors of an agent run ────────────────────────────────────────── */

/** What the SDK throws for an HTTP error. Without an OpenAI-shaped body the message is only the status text. */
const httpError = (statusCode: number, body: unknown, message = "status text") =>
  new APICallError({
    message,
    url: "https://gateway.example/responses",
    requestBodyValues: { input: "content_filter" },
    statusCode,
    responseBody: typeof body === "string" ? body : JSON.stringify(body),
  });
const retried = (...errors: unknown[]) =>
  new RetryError({ message: "Failed after retries", reason: "maxRetriesExceeded", errors });

const costLimit = httpError(403, {
  statusCode: 403,
  message: "LLM cost quota is exceeded. Try again in 30 minutes and 36 seconds.",
});
const missingRole = httpError(403, { statusCode: 403, message: "secret-detail" });
const tooMany = httpError(429, { statusCode: 429, message: "Token limit is exceeded." });
const blocked = httpError(400, { error: { code: "content_filter", message: "filtered" } });

const cases: [name: string, error: unknown, kind: AgentErrorKind][] = [
  ["DailyLimitError", new DailyLimitError(), "daily-limit"],
  ["DailyLimitError after a retry", retried(tooMany, new DailyLimitError()), "daily-limit"],
  ["403 of the cost limit", costLimit, "cost-limit"],
  ["403 of the cost limit after a retry", retried(tooMany, costLimit), "cost-limit"],
  ["429", tooMany, "busy"],
  ["429 after three attempts", retried(tooMany, tooMany, tooMany), "busy"],
  ["429 before a server error", retried(tooMany, httpError(500, "")), "busy"],
  ["rate limit inside the stream", { code: "rate_limit_exceeded", message: "slow down" }, "busy"],
  ["AgentTimeoutError", new AgentTimeoutError("too slow"), "timeout"],
  ["AbortError", new DOMException("aborted", "AbortError"), "timeout"],
  ["TimeoutError of AbortSignal.timeout", new DOMException("timed out", "TimeoutError"), "timeout"],
  ["content filter as HTTP error", blocked, "blocked-text"],
  ["content filter as plain object", { code: "content_filter", message: "x" }, "blocked-text"],
  [
    "content filter as error event",
    { type: "error", sequence_number: 3, error: { code: "content_filter", message: "x" } },
    "blocked-text",
  ],
  [
    "content filter as failed response",
    { type: "response.failed", response: { error: { code: "content_filter", message: "x" } } },
    "blocked-text",
  ],
  ["server error", httpError(500, "content_filter"), "unknown"],
  ["other error", new Error("boom"), "unknown"],
  ["text", "content_filter", "unknown"],
  ["nothing", undefined, "unknown"],
];
for (const [name, error, kind] of cases) {
  check(`${name} is ${kind}`, () => assert.equal(errorKind(error), kind));
}

check("any other 403 is unknown and logged once, without its details", () => {
  const realError = console.error;
  const lines: string[] = [];
  console.error = (...parts: unknown[]) => void lines.push(parts.join(" "));
  try {
    assert.equal(errorKind(missingRole), "unknown");
    assert.equal(errorKind(retried(tooMany, missingRole)), "unknown");
    userMessageFor(missingRole);
  } finally {
    console.error = realError;
  }
  assert.equal(lines.length, 1);
  assert.match(lines[0], /403/);
  assert.doesNotMatch(lines[0], /secret-detail|gateway\.example/);
});

/* ── texts for users ───────────────────────────────────────────────── */

const ONE_SENTENCE = /^[A-Z][^.!?]{20,}\.$/;

check("every kind has its own clear sentence without details", () => {
  const byKind = new Map(cases.map(([, error, kind]) => [kind, userMessageFor(error)]));
  assert.equal(byKind.size, 6);
  assert.equal(new Set(byKind.values()).size, 6);
  for (const text of byKind.values()) assert.match(text, ONE_SENTENCE);
  assert.doesNotMatch(userMessageFor(new Error("boom")), /boom/);
});
check("finishMessage is null only for stop", () => {
  assert.equal(finishMessage("stop"), null);
  for (const reason of ["length", "content-filter", "tool-calls", "error", "other", undefined]) {
    assert.match(finishMessage(reason) ?? "null", ONE_SENTENCE, `for ${reason}`);
  }
});

/* ── packages ──────────────────────────────────────────────────────── */

// These versions have a fix for every advisory that was public on 2026-12-25.
for (const [name, fixed] of [["next", "16.5.2"], ["sharp", "0.35.5"], ["undici", "7.30.5"]]) {
  check(`${name} is not older than ${fixed}`, () => {
    const { version } = JSON.parse(readFileSync(`node_modules/${name}/package.json`, "utf8")) as { version: string };
    assert.ok(version.localeCompare(fixed, "en", { numeric: true }) >= 0, `installed is ${version}`);
  });
}

console.log(failures === 0 ? "\nAll checks passed." : `\n${failures} check(s) failed.`);
process.exit(failures === 0 ? 0 : 1);
