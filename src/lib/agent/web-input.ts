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
const MAX_ID_CHARS = 64;

/** Only questions have an ID and the time when they were sent. An answer belongs to the question before it. */
type ChatMessage = UIMessage<{ at?: number }>;

export function textOf({ parts, content }: { parts?: unknown; content?: unknown }): string {
  const text = Array.isArray(parts)
    ? parts.map((p) => (p?.type === "text" && typeof p.text === "string" ? p.text : "")).join("")
    : content;
  return typeof text === "string" ? text.trim() : "";
}

function cutText(text: string): string {
  return text.trim().slice(0, MAX_CHARS).trimEnd();
}

/** Without an ID it is "", because the SDK wants a text there. */
function textMessage(role: "user" | "assistant", text: string, id = ""): ChatMessage {
  return { id, role, parts: [{ type: "text", text }] };
}

/**
 * Builds new messages from role and text, and from ID and time of a question,
 * for UI messages and for plain { role, content }. System messages, tool results,
 * reasoning and provider data from a browser could be forged, so they are dropped.
 */
export function cleanMessages(raw: unknown): ChatMessage[] {
  if (!Array.isArray(raw)) return [];
  const messages = raw
    .flatMap((m): ChatMessage[] => {
      if (m?.role !== "user" && m?.role !== "assistant") return [];
      const text = cutText(textOf(m));
      if (!text) return [];
      if (m.role === "assistant") return [textMessage(m.role, text)];
      const id = typeof m.id === "string" && m.id.length <= MAX_ID_CHARS ? m.id : "";
      const at = m.metadata?.at;
      return [{ ...textMessage(m.role, text, id), ...(Number.isFinite(at) && { metadata: { at } }) }];
    })
    .slice(-MAX_MESSAGES);
  // The question of these answers was cut off.
  while (messages[0]?.role === "assistant") messages.shift();
  return messages;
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

/** For sendMessage in the chat window. The time gives the question its place in joinChats. */
export function newQuestion(text: string) {
  return { text, metadata: { at: Date.now() } };
}

/**
 * What the chat window sends: only what cleanMessages would keep on the server.
 * Tool results would make a long chat larger than the size limit of the route.
 */
export function chatRequest({ body, messages }: { body?: object; messages: UIMessage[] }): { body: object } {
  return { body: { ...body, messages: cleanMessages(withoutBlocked(messages)) } };
}

/**
 * One conversation from the stored thread and the messages of the window, sorted
 * by time, because both can have messages that the other one does not have. A
 * stored question is left out of the window messages, together with its answer.
 * The clock of a browser can be wrong, so the difference to the server is added to
 * all window times. A slow request makes it look larger than it is. So it is the
 * smallest one of all questions whose arrival is known.
 */
export function joinChats(stored: StoredMsg[], fromWindow: ChatMessage[], receivedAt: number): UIMessage[] {
  let clockError = receivedAt - (fromWindow.at(-1)?.metadata?.at ?? receivedAt);
  for (const { id, at } of stored) {
    const sentAt = id && fromWindow.find((m) => m.id === id)?.metadata?.at;
    if (sentAt) clockError = Math.min(clockError, at - sentAt);
  }
  const chat = stored.map((m) => ({ at: m.at, message: textMessage(m.role, m.text) }));
  let at = receivedAt;
  let isStored = false;
  for (const message of fromWindow.slice(0, -1)) {
    if (message.role === "user") {
      const { id, metadata } = message;
      at = metadata?.at === undefined ? receivedAt : metadata.at + clockError;
      isStored = stored.some(
        (m) => m.role === "user" && m.surface === "web" && (id ? m.id === id : m.text === textOf(message)),
      );
    }
    if (!isStored) chat.push({ at, message });
  }
  chat.sort((a, b) => a.at - b.at);
  return [...chat.map(({ message }) => message), ...fromWindow.slice(-1)];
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

const SIGN_IN_ENDED = "Your sign-in has ended. Reload the page to sign in again.";

/**
 * `fetch` for the routes of this app. After the end of a sign-in, App Service
 * answers with 401 or with a redirect to Microsoft, which the browser would
 * block without a reason. Stopped here, such a redirect has the status 0.
 */
export const appFetch: typeof fetch = async (input, init) => {
  const res = await fetch(input, { ...init, redirect: "manual" });
  return [0, 302, 401].includes(res.status)
    ? Response.json({ error: SIGN_IN_ENDED }, { status: 401 })
    : res;
};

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
  // The Teams chat is linked to another browser now.
  if (answer.paired === false) return { ...before, link: null };
  if (!answer.paired) return before; // an error reply
  const link = { teamsName: answer.teamsName ?? "Teams", pairedAt: answer.pairedAt ?? 0 };
  // A linked browser can show a code too. Only a new link means that the code was used.
  const isUsed = before.link !== undefined && before.link?.pairedAt !== link.pairedAt;
  return isUsed ? { link } : { ...before, link };
}

/** A new pairing code, or the sentence that tells the user why there is none. */
export async function requestPairCode(webId: string): Promise<Pick<Pairing, "code" | "error">> {
  try {
    const res = await appFetch("/api/pair", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ webId }),
    });
    const text = await res.text();
    return res.ok ? { code: JSON.parse(text).code } : { error: shownError(text) };
  } catch (error) {
    return { error: userMessageFor(error) };
  }
}
