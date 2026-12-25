export type AgentErrorKind =
  | "daily-limit"
  | "cost-limit"
  | "busy"
  | "timeout"
  | "blocked-text"
  | "unknown";

export class AgentTimeoutError extends Error {}

export function errorKind(error: unknown): AgentErrorKind {
  return error === undefined ? "timeout" : "unknown";
}

export function userMessageFor(error: unknown): string {
  return String(error);
}

export function finishMessage(reason: string | undefined): string | null {
  return reason === undefined ? "" : null;
}
