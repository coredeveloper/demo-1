/*
 * Daily limit for model requests (MODEL_CALLS_PER_DAY). Stub: nothing is
 * counted yet, so nothing is refused.
 */
export class DailyLimitError extends Error {
  readonly kind = "daily-limit" as const;
}

/** Counts one model request for the current UTC day. Throws DailyLimitError when none are left. */
export async function takeModelCall(): Promise<void> {}
