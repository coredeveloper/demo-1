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

let credential: TokenCredential | undefined;
let pending: Promise<string> | undefined;
let failure: { error: Error; until: number } | undefined;

async function requestToken(): Promise<string> {
  try {
    credential ??= botCredential();
    // The credential keeps the token until shortly before it expires.
    const result = await credential.getToken(CONNECTOR_SCOPE);
    if (!result?.token) throw new Error("no token returned");
    failure = undefined;
    return result.token;
  } catch (e) {
    const error = new Error(`connector token request failed (${describeSignInError(e)})`);
    console.error(error.message);
    failure = { error, until: Date.now() + FAILURE_PAUSE_MS };
    throw error;
  }
}

/**
 * Repeats a failure for 60 seconds, because everyone can call GET /api/messages.
 * `renew` is for a token that Teams refused: only a new credential asks for a new one.
 */
export async function connectorToken(renew = false): Promise<string> {
  if (failure && Date.now() < failure.until) throw failure.error;
  if (renew) credential = undefined;
  pending ??= requestToken().finally(() => {
    pending = undefined;
  });
  return pending;
}
