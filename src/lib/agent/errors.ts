/*
 * Errors of an agent run, turned into sentences that users may see.
 *
 * No imports: browser code may load this file. DailyLimitError is therefore
 * recognised by its field `kind`.
 */
export type AgentErrorKind =
  | "daily-limit"
  | "cost-limit"
  | "busy"
  | "timeout"
  | "blocked-text"
  | "unknown";

export class AgentTimeoutError extends Error {
  name = "AgentTimeoutError";
}

const COST_LIMIT_TEXT = "LLM cost quota is exceeded";
const TIMEOUT_NAMES = ["AgentTimeoutError", "AbortError", "TimeoutError", "ResponseAborted"];

type Fields = Record<string, unknown>;

function parseBody(body: unknown): unknown {
  if (typeof body !== "string") return undefined;
  try {
    return JSON.parse(body);
  } catch {
    return undefined;
  }
}

/**
 * The error and the objects inside it that can carry a code or a message. The
 * gateway body has no OpenAI shape, so the SDK keeps it only in `responseBody`.
 * Errors inside a stream are plain objects with `error` or `response.error`.
 */
function layers(error: unknown, found: Fields[] = []): Fields[] {
  if (typeof error !== "object" || error === null) return found;
  const fields = error as Fields;
  if (found.includes(fields)) return found;
  found.push(fields);
  const inside = [parseBody(fields.responseBody), fields.data, fields.error, fields.response, fields.cause];
  for (const inner of inside) layers(inner, found);
  return found;
}

const loggedRefusals = new WeakSet<object>();

/** Null when the error says nothing that we know. */
function knownKind(error: unknown): AgentErrorKind | null {
  const all = layers(error);
  const hasStatus = (status: number) => all.some((e) => Number(e.statusCode ?? e.code) === status);
  const hasCode = (code: string) => all.some((e) => e.code === code);

  if (all.some((e) => e.kind === "daily-limit")) return "daily-limit";
  if (hasCode("content_filter")) return "blocked-text";
  if (hasStatus(403)) {
    if (all.some((e) => `${e.message} ${e.responseBody}`.includes(COST_LIMIT_TEXT))) return "cost-limit";
    if (!loggedRefusals.has(all[0])) {
      loggedRefusals.add(all[0]);
      console.error("model request refused with 403: check the role of the app identity on the gateway");
    }
    return "unknown";
  }
  if (hasStatus(429) || hasCode("rate_limit_exceeded")) return "busy";
  if (all.some((e) => TIMEOUT_NAMES.includes(String(e.name)))) return "timeout";
  return null;
}

export function errorKind(error: unknown): AgentErrorKind {
  // RetryError: the last attempt decides, earlier ones only if it says nothing.
  const attempts = (error as { errors?: unknown } | null | undefined)?.errors;
  for (const attempt of Array.isArray(attempts) ? [...attempts].reverse() : []) {
    const kind = knownKind(attempt);
    if (kind) return kind;
  }
  return knownKind(error) ?? "unknown";
}

const MESSAGES: Record<AgentErrorKind, string> = {
  "daily-limit": "The demo has answered as many questions as it may today, so please try again tomorrow.",
  "cost-limit": "The demo has used up its cost budget for now, so please try again later.",
  busy: "The assistant is busy right now, so please try again in a minute.",
  timeout: "The answer took too long and was stopped, so please try again or ask a shorter question.",
  "blocked-text": "The content filter blocked this request, so please rephrase the question.",
  unknown: "Something went wrong while answering, so please try again.",
};

/** Safe for users, no internal details. */
export function userMessageFor(error: unknown): string {
  return MESSAGES[errorKind(error)];
}

/** For an answer that finished normally but has no text. */
export const NO_TEXT_MESSAGE =
  "The assistant ended without an answer, so please try again or ask in another way.";

/** One sentence when the model did not finish its answer normally, otherwise null. */
export function finishMessage(reason: string | undefined): string | null {
  switch (reason) {
    case "stop":
      return null;
    case "length":
      return "The answer was cut off because it reached the maximum length.";
    case "content-filter":
      return "The content filter stopped this answer, so please rephrase the question.";
    case "tool-calls":
      return "The assistant used all its steps before it had an answer, so please ask a narrower question.";
    case "error":
      return "The answer stopped because of an error, so please try again.";
    default:
      return "The answer ended early, so please try again.";
  }
}

/** True for the two sentences about the content filter. */
export function isFilterMessage(sentence: string): boolean {
  return sentence === MESSAGES["blocked-text"] || sentence === finishMessage("content-filter");
}
