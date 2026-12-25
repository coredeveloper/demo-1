/*
 * Request limits per caller, in the memory of the one app instance.
 */
type Hits = { count: number; resetAt: number };

const buckets = {
  agent: new Map<string, Hits>(),
  pair: new Map<string, Hits>(),
  teams: new Map<string, Hits>(),
};

/** Counts one request. True means: refuse it. */
export function rateLimited(
  bucket: "agent" | "pair" | "teams",
  key: string,
  max: number,
  windowMs: number,
): boolean {
  const entries = buckets[bucket];
  const now = Date.now();
  for (const [k, entry] of entries) {
    if (now >= entry.resetAt) entries.delete(k);
  }
  const hits = entries.get(key) ?? { count: 0, resetAt: now + windowMs };
  hits.count += 1;
  entries.set(key, hits);
  return hits.count > max;
}
