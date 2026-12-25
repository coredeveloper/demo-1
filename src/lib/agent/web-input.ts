/*
 * Input and output of the web chat. Stub: behaves like the code that the
 * routes and the chat window have today.
 */
import type { UIMessage, UIMessageChunk } from "ai";

export function isWebId(raw: unknown): raw is string {
  return typeof raw === "string" && /^[a-zA-Z0-9-]{8,64}$/.test(raw);
}

export function isWebThreadKey(raw: unknown): raw is string {
  return typeof raw === "string" && /^[a-zA-Z0-9_-]{3,64}$/.test(raw);
}

export function cleanMessages(raw: unknown): UIMessage[] {
  return Array.isArray(raw) ? raw : [];
}

export function withClearErrors(
  source: ReadableStream<UIMessageChunk>,
): ReadableStream<UIMessageChunk> {
  return source;
}

export function shownError(text: string): string {
  return text;
}
