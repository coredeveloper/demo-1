/*
 * Inbound auth for /api/messages — validates the Bot Framework JWT that the
 * Bot Connector attaches to every activity it delivers.
 *
 * Checks (per the Bot Connector authentication spec):
 *   issuer   https://api.botframework.com
 *   audience the bot's Microsoft App ID (BOT_CLIENT_ID)
 *   signing  JWKS advertised by login.botframework.com's OpenID config
 *   claim    serviceurl must equal the activity's serviceUrl
 *   channel  msteams only, and the signing key must be endorsed for it
 *   tenant   BOT_TENANT_ID only
 *
 * The activity itself is not signed. Issuer, audience and signature show that
 * the Bot Connector sent it to this bot, serviceurl and endorsement tie it to
 * Teams. The tenant is what Teams reports, no claim repeats it.
 */
import {
  createRemoteJWKSet,
  errors,
  jwtVerify,
  type JSONWebKeySet,
  type JWTVerifyGetKey,
} from "jose";

const OPENID_CONFIG_URL =
  "https://login.botframework.com/v1/.well-known/openidconfiguration";
const FALLBACK_JWKS_URL = "https://login.botframework.com/v1/.well-known/keys";
const ISSUER = "https://api.botframework.com";
const CHANNEL = "msteams";

let jwks: ReturnType<typeof createRemoteJWKSet> | null = null;

async function getJwks() {
  if (jwks) return jwks;
  let jwksUri = FALLBACK_JWKS_URL;
  try {
    const res = await fetch(OPENID_CONFIG_URL);
    if (res.ok) {
      const config = (await res.json()) as { jwks_uri?: string };
      if (config.jwks_uri) jwksUri = config.jwks_uri;
    }
  } catch {
    /* fall back to the conventional keys URL */
  }
  jwks = createRemoteJWKSet(new URL(jwksUri));
  return jwks;
}

const normalizeUrl = (u: string) => u.replace(/\/+$/, "").toLowerCase();

/** Every Bot Framework key lists the channels whose activities it may sign. */
function endorsedForTeams(keys: JWTVerifyGetKey, kid: string | undefined): boolean {
  const { jwks: read } = keys as { jwks?: () => JSONWebKeySet | undefined };
  const key = read?.()?.keys.find((k) => k.kid === kid) as { endorsements?: string[] } | undefined;
  return key?.endorsements?.includes(CHANNEL) ?? false;
}

/** The reason goes into the log. The messages of jose can quote the token, and anyone can write one. */
function describeTokenError(error: unknown): string {
  if (error instanceof errors.JWTClaimValidationFailed || error instanceof errors.JWTExpired) {
    return `${error.code} ${error.claim}`;
  }
  return error instanceof errors.JOSEError ? error.code : "the token could not be checked";
}

export type ValidationResult = { ok: true } | { ok: false; reason: string };

export async function validateTeamsRequest(
  authHeader: string | null,
  activity: {
    serviceUrl?: string;
    channelId?: string;
    channelData?: { tenant?: { id?: string } };
    conversation?: { tenantId?: string };
  },
  keys?: JWTVerifyGetKey,
): Promise<ValidationResult> {
  const { BOT_CLIENT_ID, BOT_TENANT_ID } = process.env;
  if (!BOT_CLIENT_ID || !BOT_TENANT_ID) {
    return { ok: false, reason: "BOT_CLIENT_ID or BOT_TENANT_ID is not configured" };
  }
  if (!authHeader?.startsWith("Bearer ")) {
    return { ok: false, reason: "missing bearer token" };
  }
  const token = authHeader.slice("Bearer ".length).trim();

  try {
    const keySet = keys ?? (await getJwks());
    const { payload, protectedHeader } = await jwtVerify(token, keySet, {
      issuer: ISSUER,
      audience: BOT_CLIENT_ID,
      algorithms: ["RS256"],
      clockTolerance: 300,
    });

    // Fail closed: the serviceUrl the reply will be POSTed to (with a bearer
    // token attached) must be https and must match the signed claim.
    const claimUrl = payload.serviceurl as string | undefined;
    if (!claimUrl || !activity.serviceUrl) {
      return { ok: false, reason: "serviceUrl claim or activity.serviceUrl missing" };
    }
    if (!activity.serviceUrl.startsWith("https://")) {
      return { ok: false, reason: "serviceUrl must be https" };
    }
    if (normalizeUrl(claimUrl) !== normalizeUrl(activity.serviceUrl)) {
      return { ok: false, reason: "serviceUrl claim mismatch" };
    }

    if (activity.channelId !== CHANNEL) {
      return { ok: false, reason: "wrong channel" };
    }
    if (!endorsedForTeams(keySet, protectedHeader.kid)) {
      return { ok: false, reason: "signing key is not endorsed for the channel" };
    }
    // Teams sends the tenant in one or both places. All that are there must match.
    const tenants = [activity.channelData?.tenant?.id, activity.conversation?.tenantId].filter(Boolean);
    const expected = BOT_TENANT_ID.toLowerCase();
    if (!tenants.length || tenants.some((id) => id?.toLowerCase() !== expected)) {
      return { ok: false, reason: "wrong or missing tenant" };
    }
    return { ok: true };
  } catch (e) {
    return { ok: false, reason: describeTokenError(e) };
  }
}
