/*
 * Who sent a request — for request limits, and as a tag that is safe to log.
 */
import { createHmac, randomBytes } from "node:crypto";
import { isIP } from "node:net";

/**
 * The /64 network of an IPv6 address, because one caller usually owns all
 * addresses in it. An IPv4 address written as IPv6 counts as the IPv4 address.
 */
function ipv6Caller(address: string): string {
  // The URL parser has one normal form for every spelling. It does not know zones like %eth0.
  const normal = (ipv6: string) => new URL(`http://[${ipv6}]`).hostname.slice(1, -1);
  const [start, end] = normal(address.split("%")[0])
    .split("::")
    .map((side) => side.split(":").filter(Boolean));
  const groups = end ? [...start, ...Array(8 - start.length - end.length).fill("0"), ...end] : start;
  if (groups.slice(0, 6).join(":") === "0:0:0:0:0:ffff") {
    const bytes = groups.slice(6).flatMap((group) => [parseInt(group, 16) >> 8, parseInt(group, 16) & 255]);
    return bytes.join(".");
  }
  return `${normal(`${groups.slice(0, 4).join(":")}::`)}/64`;
}

/**
 * The address that Azure App Service saw, for IPv6 its network. App Service
 * always overwrites Client-IP. It also appends the address to X-Forwarded-For,
 * but the sign-in in front of the app can add its own address there. Without
 * Client-IP only the last entry can be trusted, earlier ones come from the caller.
 */
export function clientIp(req: Request): string {
  const forwarded = req.headers.get("x-forwarded-for")?.split(",").at(-1);
  const last = (req.headers.get("client-ip") ?? forwarded ?? "").trim();
  // "203.0.113.7:51234" or "[2001:db8::1]:51234"
  const match = last.match(/^\[(.+)\](?::\d+)?$/) ?? last.match(/^([\d.]+):\d+$/);
  const address = match ? match[1] : last;
  if (isIP(address) === 6) return ipv6Caller(address);
  return isIP(address) ? address : "unknown";
}

const tagKey = randomBytes(32);

/** Stands for an address or user ID in logs. Differs after every restart, so it cannot be looked up. */
export function userTag(value: string): string {
  return createHmac("sha256", tagKey).update(value).digest("hex").slice(0, 16);
}
