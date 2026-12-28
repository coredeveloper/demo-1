/*
 * Outbound auth for Bot Connector replies — without a client secret.
 *
 * The app's managed identity gets a token for the token exchange audience.
 * That token is the client assertion of the bot's app registration, which
 * trusts this identity (federated credential). BOT_CLIENT_SECRET is only a
 * fallback.
 *
 * Single-tenant bots MUST request tokens from the tenant-specific endpoint —
 * the common botframework.com endpoint yields tokens the Connector rejects
 * with 401.
 */
import {
  ClientAssertionCredential,
  ClientSecretCredential,
  type TokenCredential,
} from "@azure/identity";
import { tokenFor } from "@/lib/azure-credential";

const EXCHANGE_SCOPE = "api://AzureADTokenExchange/.default";
const CONNECTOR_SCOPE = "https://api.botframework.com/.default";
const FAILURE_PAUSE_MS = 60_000;
const REQUEST_LIMIT_MS = 15_000;

export function botConfigured(): boolean {
  const { BOT_CLIENT_ID, BOT_TENANT_ID, BOT_CLIENT_SECRET, AZURE_CLIENT_ID } = process.env;
  return Boolean(BOT_CLIENT_ID && BOT_TENANT_ID && (AZURE_CLIENT_ID || BOT_CLIENT_SECRET));
}

function botCredential(): TokenCredential {
  const { BOT_CLIENT_ID, BOT_TENANT_ID, BOT_CLIENT_SECRET } = process.env;
  if (!BOT_CLIENT_ID || !BOT_TENANT_ID) throw new Error("BOT_CLIENT_ID or BOT_TENANT_ID is not set");
  return BOT_CLIENT_SECRET
    ? new ClientSecretCredential(BOT_TENANT_ID, BOT_CLIENT_ID, BOT_CLIENT_SECRET)
    : new ClientAssertionCredential(BOT_TENANT_ID, BOT_CLIENT_ID, () => tokenFor(EXCHANGE_SCOPE));
}

/** Names, status and codes only: the full reply names the tenant, the app and the identity. */
function describeSignInError(error: unknown): string {
  const found = new Set<unknown>();
  let next = error;
  for (let depth = 0; next && depth < 5; depth++) {
    const { name, message, status, errorCode, code, cause } = next as Record<string, unknown>;
    const entraCode = String(message).match(/AADSTS\d+/)?.[0];
    for (const detail of [name, status, errorCode, code, entraCode]) if (detail) found.add(detail);
    next = cause;
  }
  return [...found].join(", ");
}

/** The credentials have no time limit, and all messages wait for the same request. A late answer is ignored. */
function inTime<T>(request: Promise<T>): Promise<T> {
  const limit = AbortSignal.timeout(REQUEST_LIMIT_MS);
  const end = new Promise<never>((_, reject) => {
    limit.addEventListener("abort", () => reject(limit.reason));
  });
  return Promise.race([request, end]);
}

let credential: TokenCredential | undefined;
let pending: Promise<string> | undefined;
let pausedUntil = 0;

async function requestToken(renew: boolean): Promise<string> {
  try {
    const asked = renew || !credential ? botCredential() : credential;
    // The credential keeps the token until shortly before it expires.
    const result = await inTime(asked.getToken(CONNECTOR_SCOPE));
    if (!result?.token) throw new Error("no token returned");
    credential = asked;
    pausedUntil = 0;
    return result.token;
  } catch (e) {
    throw new Error(`connector token request failed (${describeSignInError(e)})`);
  }
}

/**
 * The caller logs a failure. `renew` is for a token that Teams refused: only a new
 * credential asks for a new one, and it replaces the old one when it has a token.
 */
export async function connectorToken(renew = false): Promise<string> {
  pending ??= requestToken(renew).finally(() => {
    pending = undefined;
  });
  return pending;
}

/** For GET /api/messages. Everyone can call it, so it repeats a failure for 60 seconds. */
export async function botSignsIn(): Promise<boolean> {
  if (Date.now() < pausedUntil) return false;
  try {
    await connectorToken();
    return true;
  } catch (e) {
    // One line, also if several requests waited for the same sign-in.
    if (Date.now() >= pausedUntil) console.error((e as Error).message);
    pausedUntil = Date.now() + FAILURE_PAUSE_MS;
    return false;
  }
}
