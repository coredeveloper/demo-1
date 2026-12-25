/*
 * Daily limit for model requests (MODEL_CALLS_PER_DAY), one small file per UTC
 * day in the same storage as the chat memory.
 *
 * takeModelCall() runs before every model request, so it must be fast: calls at
 * the same time share one write, and the known ETag saves the read. When
 * storage fails, this process counts alone and adds its calls to the file later.
 */
import { readJson, writeJson } from "./memory";

export class DailyLimitError extends Error {
  readonly kind = "daily-limit" as const;
}

const DEFAULT_LIMIT = 250;
const CONFLICT_RETRIES = 3;
/** After a failure nobody waits for storage for this long. */
const STORAGE_PAUSE_MS = 60_000;

/** A missing or unreadable setting must not mean "no limit". */
function dailyLimit(): number {
  const value = process.env.MODEL_CALLS_PER_DAY ?? "";
  return /^\d+$/.test(value) ? Number(value) : DEFAULT_LIMIT;
}

let day = "";
/** Calls in the file of this day, as last seen. */
let saved = 0;
/** Calls that were allowed while storage failed. */
let unsaved = 0;
/** Version of the file. Null = there is none, undefined = read it first. */
let etag: string | null | undefined;
let pausedUntil = 0;

/** Counts up to `calls` requests and returns how many are allowed. Never runs twice at the same time. */
async function count(calls: number): Promise<number> {
  const today = new Date().toISOString().slice(0, 10);
  if (day !== today) {
    day = today;
    saved = 0;
    unsaved = 0;
    etag = undefined;
  }
  const path = `usage/${day}.json`;
  const left = () => Math.max(0, Math.min(calls, dailyLimit() - saved - unsaved));

  for (let i = 0; i <= CONFLICT_RETRIES && Date.now() >= pausedUntil; i++) {
    if (etag === undefined) {
      const file = await readJson<{ calls?: number } | null>(path);
      if (file.state === "failed") {
        pausedUntil = Date.now() + STORAGE_PAUSE_MS;
        break;
      }
      saved = file.state === "ok" ? Number(file.value?.calls) || 0 : 0;
      etag = file.state === "ok" ? file.etag : null;
    }
    const allowed = left();
    if (allowed + unsaved === 0) return 0;
    const total = saved + unsaved + allowed;
    const written = await writeJson(path, { calls: total }, etag);
    if (written.state === "ok") {
      saved = total;
      unsaved = 0;
      etag = written.etag;
      return allowed;
    }
    // Another process was faster, or nobody knows whether the write arrived.
    etag = undefined;
    if (written.state === "failed") pausedUntil = Date.now() + STORAGE_PAUSE_MS;
  }

  const allowed = left();
  unsaved += allowed;
  return allowed;
}

type Batch = { calls: number; allowed: Promise<number> };
let nextBatch: Batch | undefined;
let lastBatch: Promise<unknown> = Promise.resolve();

/** Counts one model request for the current UTC day. Throws DailyLimitError when none are left. */
export async function takeModelCall(): Promise<void> {
  if (!nextBatch) {
    // Collects calls until the batch before it is done, then counts them together.
    const batch: Batch = {
      calls: 0,
      allowed: lastBatch.then(() => {
        nextBatch = undefined;
        return count(batch.calls);
      }),
    };
    nextBatch = batch;
    lastBatch = batch.allowed;
  }
  const { allowed } = nextBatch;
  const place = ++nextBatch.calls;
  if (place > (await allowed)) throw new DailyLimitError("the daily limit of model requests is used up");
}
