/*
 * What the web chat accepts from a browser and what it sends back.
 *
 * The chat window loads this file too: type imports and errors.ts only.
 */
import type { UIMessage, UIMessageChunk } from "ai";
import { AgentTimeoutError, finishMessage, NO_TEXT_MESSAGE, userMessageFor } from "./errors";

const UUID = /^[0-9a-f]{8}(-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i;

/** The ID that a browser gives itself with crypto.randomUUID(). */
export function isWebId(raw: unknown): raw is string {
  return typeof raw === "string" && UUID.test(raw);
}

/** Only `web-<uuid>`: a key like `teams-<id>` would open the conversation of another person. */
export function isWebThreadKey(raw: unknown): raw is string {
  return typeof raw === "string" && raw.startsWith("web-") && isWebId(raw.slice(4));
}

/* ── messages from the browser ─────────────────────────────────────── */

const MAX_MESSAGES = 20;
const MAX_CHARS = 8000;

export function textOf({ parts, content }: { parts?: unknown; content?: unknown }): string {
  const text = Array.isArray(parts)
    ? parts.map((p) => (p?.type === "text" && typeof p.text === "string" ? p.text : "")).join("")
    : content;
  return typeof text === "string" ? text.trim() : "";
}

export function cutText(text: string): string {
  return text.trim().slice(0, MAX_CHARS).trimEnd();
}

export function textMessage(id: string, role: "user" | "assistant", text: string): UIMessage {
  return { id, role, parts: [{ type: "text", text }] };
}

/**
 * Builds new messages from role and text, for UI messages and for plain
 * { role, content }. System messages, tool results, reasoning and provider data
 * from a browser could be forged, so they are dropped.
 */
export function cleanMessages(raw: unknown): UIMessage[] {
  if (!Array.isArray(raw)) return [];
  return raw
    .flatMap((m, i) => {
      if (m?.role !== "user" && m?.role !== "assistant") return [];
      const text = cutText(textOf(m));
      return text ? [textMessage(`m-${i}`, m.role, text)] : [];
    })
    .slice(-MAX_MESSAGES);
}

/**
 * What the chat window sends: only what cleanMessages would keep on the server.
 * Tool results would make a long chat larger than the size limit of the route.
 */
export function chatRequest({ body, messages }: { body?: object; messages: UIMessage[] }): { body: object } {
  return { body: { ...body, messages: cleanMessages(messages) } };
}

/* ── answer to the browser ─────────────────────────────────────────── */

/** When the connection to the model breaks, the SDK breaks its own stream and sends no error part. */
function breakAsErrorPart(source: ReadableStream<UIMessageChunk>): ReadableStream<UIMessageChunk> {
  const reader = source.getReader();
  return new ReadableStream<UIMessageChunk>({
    async pull(controller) {
      let next;
      try {
        next = await reader.read();
      } catch (error) {
        console.error("answer stream broke:", error instanceof Error ? error.name : typeof error);
        controller.enqueue({ type: "error", errorText: userMessageFor(error) });
        controller.close();
        return;
      }
      if (next.done) controller.close();
      else controller.enqueue(next.value);
    },
    cancel: (reason) => reader.cancel(reason),
  });
}

function errorIn(part: UIMessageChunk): string | null {
  if (part.type === "error") return part.errorText;
  if (part.type === "abort") return userMessageFor(new AgentTimeoutError());
  return part.type === "finish" ? finishMessage(part.finishReason) : null;
}

/**
 * Gives every answer that did not finish normally or has no text exactly one
 * `error` part with a clear sentence. The browser stops reading there and keeps
 * the text it has.
 */
export function withClearErrors(
  source: ReadableStream<UIMessageChunk>,
): ReadableStream<UIMessageChunk> {
  let errorSent = false;
  let hasText = false;
  return breakAsErrorPart(source).pipeThrough(
    new TransformStream<UIMessageChunk, UIMessageChunk>({
      transform(part, controller) {
        if (part.type === "text-delta" && part.delta.trim()) hasText = true;
        const errorText = errorIn(part) ?? (part.type === "finish" && !hasText ? NO_TEXT_MESSAGE : null);
        if (errorText && !errorSent) {
          controller.enqueue({ type: "error", errorText });
          errorSent = true;
        }
        if (part.type !== "error" && part.type !== "abort") controller.enqueue(part);
      },
    }),
  );
}

/**
 * The sentence for the chat window. A refused request arrives as the JSON text
 * `{"error":"…"}`. Other JSON or an HTML page of the platform is not for users.
 */
export function shownError(text: string): string {
  try {
    const { error } = JSON.parse(text);
    if (typeof error === "string") return error;
  } catch {
    /* plain text */
  }
  return /^\s*([[{<]|$)/.test(text) ? userMessageFor(undefined) : text;
}
