/*
 * Cross-surface conversation memory + user pairing — the "holistic chat".
 *
 * Identity model (context is split per user):
 *   - Web: each browser mints a persistent anonymous id → thread `web-<id>`.
 *   - Teams: each sender is keyed by AAD object id → thread `teams-<aad>`.
 *   - Pairing joins them: the dock issues a short-lived code (/api/pair); the
 *     user sends `pair <code>` to the Teams bot; from then on that Teams user
 *     resolves to the SAME `web-<id>` thread — one conversation, two surfaces.
 *
 * Backend: Azure Blob Storage with the identity of the app. Every write names
 * the version (ETag) that it replaces, so calls that overlap lose nothing.
 * Without a storage address the memory of the process is used, but never in
 * production. Paths are salted hashes so keys aren't guessable. Chat memory is
 * an enhancement: every failure degrades to "no history", never to a failed
 * answer.
 */
import { createHash, randomInt } from "node:crypto";
import { text } from "node:stream/consumers";
import { BlobServiceClient, type ContainerClient } from "@azure/storage-blob";
import type { ModelMessage } from "ai";
import { appCredential } from "../azure-credential";

export type StoredMsg = {
  role: "user" | "assistant";
  text: string;
  surface: "web" | "teams";
  /** When the question arrived. Its answer has the same time. */
  at: number;
  /** Only for questions from the web chat: the ID that the window gave them. */
  id?: string;
};

const CAP = 20;
const PAIR_TTL_MS = 10 * 60_000;

/** One storage call, both tries together. */
const CALL_TIMEOUT_MS = 3_000;
const CONFLICT_RETRIES = 3;

/* ── storage: Azure, or the memory of this process ─────────────────── */

/** Both versions follow the same rules. A thrown error means that the call failed. */
interface JsonStore {
  /** Null when there is no such file. */
  read(path: string, signal: AbortSignal): Promise<{ body: string; etag: string } | null>;
  /**
   * Replaces the version `etag`, or creates the file when `etag` is null.
   * Returns the new ETag, or null when the file is not in that state any more.
   */
  write(path: string, body: string, etag: string | null, signal: AbortSignal): Promise<string | null>;
  /** True only for the call that deleted this version. */
  remove(path: string, etag: string, signal: AbortSignal): Promise<boolean>;
}

const localFiles = new Map<string, { body: string; etag: string }>();
let localVersions = 0;

const localStore: JsonStore = {
  async read(path) {
    return localFiles.get(path) ?? null;
  },
  async write(path, body, etag) {
    if ((localFiles.get(path)?.etag ?? null) !== etag) return null;
    const file = { body, etag: String(++localVersions) };
    localFiles.set(path, file);
    return file.etag;
  },
  async remove(path, etag) {
    return localFiles.get(path)?.etag === etag && localFiles.delete(path);
  },
};

/**
 * The status is not enough: 404 can also mean a missing container, 409 and 412
 * can also mean a lock. So only these error codes of the service count.
 */
function hasCode(error: unknown, ...codes: string[]): boolean {
  return codes.includes(String((error as { code?: unknown } | null)?.code));
}

function azureStore(container: ContainerClient): JsonStore {
  return {
    async read(path, abortSignal) {
      try {
        const file = await container
          .getBlobClient(path)
          .download(0, undefined, { abortSignal, maxRetryRequests: 1 });
        return { body: await text(file.readableStreamBody!), etag: file.etag! };
      } catch (e) {
        if (hasCode(e, "BlobNotFound")) return null;
        throw e;
      }
    },
    async write(path, body, etag, abortSignal) {
      try {
        const written = await container
          .getBlockBlobClient(path)
          .upload(body, Buffer.byteLength(body), {
            abortSignal,
            conditions: etag === null ? { ifNoneMatch: "*" } : { ifMatch: etag },
            blobHTTPHeaders: { blobContentType: "application/json" },
          });
        return written.etag!;
      } catch (e) {
        if (hasCode(e, "ConditionNotMet", "BlobAlreadyExists")) return null;
        throw e;
      }
    },
    async remove(path, etag, abortSignal) {
      try {
        await container.getBlobClient(path).delete({ abortSignal, conditions: { ifMatch: etag } });
        return true;
      } catch (e) {
        if (hasCode(e, "ConditionNotMet", "BlobNotFound")) return false;
        throw e;
      }
    },
  };
}

let azure: JsonStore | undefined;
let settingsLogged = false;

/** Null when production lacks a setting. Its files must never have guessable paths. */
function currentStore(): JsonStore | null {
  const url = process.env.AZURE_STORAGE_ACCOUNT_URL;
  if (process.env.NODE_ENV === "production") {
    const missing = ["AZURE_STORAGE_ACCOUNT_URL", "MEMORY_PATH_SALT", "AZURE_CLIENT_ID"].filter(
      (name) => !process.env[name],
    );
    if (missing.length > 0) {
      if (!settingsLogged) {
        settingsLogged = true;
        console.error(`storage is off, so there is no chat memory and no pairing. Not set: ${missing.join(", ")}`);
      }
      return null;
    }
  }
  if (!url) return localStore;
  azure ??= azureStore(
    new BlobServiceClient(url, appCredential(), {
      retryOptions: { maxTries: 2 },
    }).getContainerClient(process.env.AZURE_STORAGE_CONTAINER || "agent-memory"),
  );
  return azure;
}

type Failed = { state: "failed" };

/** Never throws. Ends after CALL_TIMEOUT_MS, also when the sign-in hangs, which ignores the signal. */
async function storageCall<T>(
  action: "read" | "write" | "delete",
  path: string,
  run: (store: JsonStore, signal: AbortSignal) => Promise<T>,
): Promise<T | Failed> {
  const stop = new AbortController();
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    const store = currentStore();
    if (!store) return { state: "failed" };
    const timeout = new Promise<never>((_, reject) => {
      timer = setTimeout(() => {
        reject(new DOMException("no answer from storage", "TimeoutError"));
        stop.abort();
      }, CALL_TIMEOUT_MS);
    });
    return await Promise.race([run(store, stop.signal), timeout]);
  } catch (e) {
    // Without the message: it can contain addresses, IDs or parts of a chat.
    const { name, code, statusCode } = e as { name?: string; code?: unknown; statusCode?: number };
    const reason = statusCode ? `${statusCode} ${code}` : typeof code === "string" ? code : name;
    console.error(`storage ${action} failed (${path.split("/")[0]}): ${reason}`);
    return { state: "failed" };
  } finally {
    clearTimeout(timer);
  }
}

/* readJson, writeJson and deleteJson are exported for budget.ts only. */

export function readJson<T>(
  path: string,
): Promise<{ state: "ok"; value: T; etag: string } | { state: "missing" } | Failed> {
  return storageCall("read", path, async (store, signal) => {
    const file = await store.read(path, signal);
    if (!file) return { state: "missing" as const };
    return { state: "ok" as const, value: JSON.parse(file.body) as T, etag: file.etag };
  });
}

/** `etag` is the version that was read, or null when the file was missing. */
export function writeJson(
  path: string,
  value: unknown,
  etag: string | null,
): Promise<{ state: "ok"; etag: string } | { state: "conflict" } | Failed> {
  return storageCall("write", path, async (store, signal) => {
    const written = await store.write(path, JSON.stringify(value), etag, signal);
    return written === null ? { state: "conflict" as const } : { state: "ok" as const, etag: written };
  });
}

/** `conflict`: another call changed or deleted this version first. */
export function deleteJson(
  path: string,
  etag: string,
): Promise<{ state: "ok" } | { state: "conflict" } | Failed> {
  return storageCall("delete", path, async (store, signal) => ({
    state: (await store.remove(path, etag, signal)) ? ("ok" as const) : ("conflict" as const),
  }));
}

/** Reads, changes and writes a file. After a failed read nothing is written. False = not stored. */
async function updateJson<T>(path: string, change: (current: T | null) => T): Promise<boolean> {
  for (let i = 0; i <= CONFLICT_RETRIES; i++) {
    const file = await readJson<T>(path);
    if (file.state === "failed") return false;
    const [current, etag] = file.state === "ok" ? [file.value, file.etag] : [null, null];
    const written = await writeJson(path, change(current), etag);
    if (written.state !== "conflict") return written.state === "ok";
  }
  console.error(`storage write failed (${path.split("/")[0]}): other calls were faster ${CONFLICT_RETRIES + 1} times`);
  return false;
}

function hashed(prefix: string, key: string): string {
  const salt = process.env.MEMORY_PATH_SALT ?? "ph-demo-salt";
  const hash = createHash("sha256").update(`${prefix}:${key}:${salt}`).digest("hex").slice(0, 32);
  return `${prefix}/${hash}.json`;
}

/* ── conversation threads ──────────────────────────────────────────── */

type Thread = { messages?: StoredMsg[] };

const messagesOf = (thread: Thread | null): StoredMsg[] =>
  Array.isArray(thread?.messages) ? thread.messages : [];

export async function loadThread(threadKey: string): Promise<StoredMsg[]> {
  const file = await readJson<Thread>(hashed("chat", threadKey));
  return file.state === "ok" ? messagesOf(file.value) : [];
}

export async function appendThread(threadKey: string, msgs: StoredMsg[]): Promise<void> {
  await updateJson<Thread>(hashed("chat", threadKey), (thread) => {
    const stored = messagesOf(thread);
    // When the answer to a write gets lost, the SDK sends it again and sees a
    // conflict with itself. Its messages are already stored then.
    const isNew = (m: StoredMsg) =>
      !stored.some((s) => s.at === m.at && s.role === m.role && s.text === m.text);
    // An answer can end after the one to a newer question.
    const messages = [...stored, ...msgs.filter(isNew)].sort((a, b) => a.at - b.at);
    return { messages: messages.slice(-CAP) };
  });
}

export function toModelMessages(stored: StoredMsg[]): ModelMessage[] {
  return stored.map((m) => ({ role: m.role, content: m.text }));
}

/* ── pairing: web browser ↔ Teams user ─────────────────────────────── */

type PairCode = { webId: string; expiresAt: number };
type TeamsMapping = { webId: string; pairedAt: number };
type WebPairInfo = { teamsName: string; pairedAt: number };

const CODE_ALPHABET = "ABCDEFGHJKMNPQRSTUVWXYZ23456789"; // no easy-to-confuse chars

/** Throws when the code was not stored. */
export async function createPairCode(webId: string): Promise<{ code: string; ttlSeconds: number }> {
  for (let i = 0; i <= CONFLICT_RETRIES; i++) {
    let code = "";
    for (let j = 0; j < 6; j++) code += CODE_ALPHABET[randomInt(CODE_ALPHABET.length)];
    const entry: PairCode = { webId, expiresAt: Date.now() + PAIR_TTL_MS };
    const written = await writeJson(hashed("pair", code), entry, null);
    if (written.state === "ok") return { code, ttlSeconds: PAIR_TTL_MS / 1000 };
    if (written.state === "failed") break;
    // conflict: this code is in use, so take another one
  }
  throw new Error("the pairing code was not stored");
}

/** Resolve and consume a pairing code (single-use, 10-minute expiry). */
export async function resolvePairCode(code: string): Promise<string | null> {
  const path = hashed("pair", code.toUpperCase());
  const entry = await readJson<PairCode>(path);
  if (entry.state !== "ok") return null;
  // Of several calls at the same time, only the one that deleted the code may use it.
  const deleted = await deleteJson(path, entry.etag);
  if (deleted.state !== "ok" || Date.now() > entry.value.expiresAt) return null;
  return entry.value.webId;
}

/**
 * Throws when the pairing was not stored. The link is written last, so a
 * refused write never leaves a new link that the user was not told about.
 * The browser then gets its earlier label back.
 */
export async function savePairing(
  teamsUserId: string,
  webId: string,
  teamsName?: string,
): Promise<void> {
  const pairedAt = Date.now();
  const newLink: TeamsMapping = { webId, pairedAt };
  // After a lost answer the file already has the new value, so keep the one before it.
  let earlierLabel = null as WebPairInfo | null;
  let earlierLink = null as TeamsMapping | null;
  const hasLabel = await updateJson<WebPairInfo>(hashed("rmap", webId), (label) => {
    if (label?.pairedAt !== pairedAt) earlierLabel = label;
    return { teamsName: teamsName ?? "Teams user", pairedAt };
  });
  const hasLink =
    hasLabel &&
    (await updateJson<TeamsMapping>(hashed("map", teamsUserId), (link) => {
      if (link?.webId !== webId) earlierLink = link;
      return newLink;
    }));
  if (!hasLink) {
    // Also when the label counts as not written: only the answer can be lost.
    await removeLabel(newLink, earlierLabel);
    throw new Error("the pairing was not stored");
  }
  if (earlierLink) await removeLabel(earlierLink);
}

/**
 * The browser of this link is not linked any more, unless another Teams user
 * paired it later. `earlier` is the label to put back.
 */
async function removeLabel(link: TeamsMapping, earlier: WebPairInfo | null = null): Promise<void> {
  const path = hashed("rmap", link.webId);
  const label = await readJson<WebPairInfo>(path);
  if (label.state !== "ok" || label.value.pairedAt !== link.pairedAt) return;
  if (earlier) await writeJson(path, earlier, label.etag);
  else await deleteJson(path, label.etag);
}

/** What the dock shows once its browser id has been paired from Teams. Throws when the read failed. */
export async function getPairInfoForWeb(webId: string): Promise<WebPairInfo | null> {
  const info = await readJson<WebPairInfo>(hashed("rmap", webId));
  if (info.state === "failed") throw new Error("the pairing was not read");
  return info.state === "ok" ? info.value : null;
}

/** Thread key for a Teams sender — the paired web thread when one exists. */
export async function resolveTeamsThreadKey(
  aadObjectId?: string,
  fallbackId?: string,
): Promise<string> {
  const id = aadObjectId ?? fallbackId ?? "anonymous";
  const mapping = await readJson<TeamsMapping>(hashed("map", id));
  return mapping.state === "ok" ? `web-${mapping.value.webId}` : `teams-${id}`;
}
