/*
 * What the web chat accepts from a browser and what it sends back.
 *
 * The chat window loads this file too: type imports and errors.ts only.
 */
import type { UIMessage, UIMessageChunk } from "ai";
import {
  AgentTimeoutError,
  finishMessage,
  isFilterMessage,
  NO_TEXT_MESSAGE,
  userMessageFor,
} from "./errors";
import type { StoredMsg } from "./memory";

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

function cutText(text: string): string {
  return text.trim().slice(0, MAX_CHARS).trimEnd();
}

function textMessage(id: string, role: "user" | "assistant", text: string): UIMessage {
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

/** The mark that withClearErrors puts on an answer. Only the chat window reads it. */
const BLOCKED = { blocked: true };

const isBlocked = ({ metadata }: UIMessage) =>
  (metadata as Partial<typeof BLOCKED> | undefined)?.blocked === true;

/**
 * Leaves out every question that the content filter blocked, with its partial
 * answer. The filter checks the whole request, so the old text could block all
 * following questions too. Unanswered questions directly before it were in the
 * same request and may be the reason, so they go as well.
 */
function withoutBlocked(messages: UIMessage[]): UIMessage[] {
  const kept: UIMessage[] = [];
  for (const message of messages) {
    if (!isBlocked(message)) kept.push(message);
    else while (kept.at(-1)?.role === "user") kept.pop();
  }
  return kept;
}

/**
 * What the chat window sends: only what cleanMessages would keep on the server.
 * Tool results would make a long chat larger than the size limit of the route.
 */
export function chatRequest({ body, messages }: { body?: object; messages: UIMessage[] }): { body: object } {
  return { body: { ...body, messages: cleanMessages(withoutBlocked(messages)) } };
}

/**
 * One conversation from the stored thread and the messages of the window, both
 * at most MAX_MESSAGES long. The thread keeps its order, because it can have
 * newer messages from Teams. What only the window has (failed questions, partial
 * answers) stays behind the window message before it. The new question is last.
 */
export function joinChats(stored: StoredMsg[], fromWindow: UIMessage[]): UIMessage[] {
  const groups = new Map<number, UIMessage[]>(); // by place in the stored thread
  const unplaced: UIMessage[] = [];
  let group = unplaced;
  for (const message of fromWindow.slice(0, -1)) {
    const text = textOf(message);
    const place = stored.findIndex(
      (m, i) => !groups.has(i) && m.surface === "web" && m.role === message.role && cutText(m.text) === text,
    );
    if (place < 0) {
      group.push(message);
    } else {
      group = [...unplaced.splice(0), message];
      groups.set(place, group);
    }
  }
  const thread = stored.flatMap((m, i) => groups.get(i) ?? [textMessage(`h-${i}`, m.role, m.text)]);

  // Only when both have nothing in common. An answered question is stored, so when
  // it is missing in a full thread, it is older than all messages there.
  const isOlder = stored.length >= MAX_MESSAGES && unplaced.some((m) => m.role === "assistant");
  const earlier = isOlder ? [...unplaced, ...thread] : [...thread, ...unplaced];
  return [...earlier, ...fromWindow.slice(-1)];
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
 * the text it has, so the mark for the content filter comes before it.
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
          if (isFilterMessage(errorText)) {
            controller.enqueue({ type: "message-metadata", messageMetadata: BLOCKED });
          }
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

/* ── pairing row of the window ─────────────────────────────────────── */

export type Pairing = {
  /** Null: this browser is not linked. Missing: the server has not told yet. */
  link?: { teamsName: string; pairedAt: number } | null;
  code?: string;
  error?: string;
};

/** What the row knows after an answer of GET /api/pair. */
export function pairingAfter(
  before: Pairing,
  answer: { paired?: boolean; teamsName?: string; pairedAt?: number },
): Pairing {
  if (answer.paired === false) return { ...before, link: null };
  if (!answer.paired) return before;
  const link = { teamsName: answer.teamsName ?? "Teams", pairedAt: answer.pairedAt ?? 0 };
  return { ...before, link, code: before.link ? before.code : undefined };
}

export async function requestPairCode(webId: string): Promise<Pick<Pairing, "code" | "error">> {
  const res = await fetch("/api/pair", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ webId }),
  });
  const { code } = (await res.json()) as { code?: string };
  return code ? { code } : {};
}
