/*
 * Who sent a request — for request limits, and as a tag that is safe to log.
 */
import { createHmac, randomBytes } from "node:crypto";
import { isIP } from "node:net";

/**
 * The address that Azure App Service saw. It appends this address to
 * X-Forwarded-For, so only the last entry can be trusted. Earlier entries come
 * from the caller.
 */
export function clientIp(req: Request): string {
  const last = req.headers.get("x-forwarded-for")?.split(",").at(-1)?.trim() ?? "";
  // "203.0.113.7:51234" or "[2001:db8::1]:51234"
  const match = last.match(/^\[(.+)\](?::\d+)?$/) ?? last.match(/^([\d.]+):\d+$/);
  const address = match ? match[1] : last;
  return isIP(address) ? address : "unknown";
}

const tagKey = randomBytes(32);

/** Stands for an address or user ID in logs. Differs after every restart, so it cannot be looked up. */
export function userTag(value: string): string {
  return createHmac("sha256", tagKey).update(value).digest("hex").slice(0, 16);
}
