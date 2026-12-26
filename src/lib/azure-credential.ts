/*
 * Sign-in of the app to Azure with its managed identity — no keys, no secret.
 */
import { ManagedIdentityCredential } from "@azure/identity";

/**
 * The credential remembers its tokens. The start of the server and the routes are
 * separate bundles with their own copy of this file, so they share it here.
 */
const shared = globalThis as typeof globalThis & { appCredential?: ManagedIdentityCredential };

/** Created on first use, because `next build` runs without settings. */
export function appCredential(): ManagedIdentityCredential {
  if (!shared.appCredential) {
    const clientId = process.env.AZURE_CLIENT_ID;
    if (!clientId) throw new Error("AZURE_CLIENT_ID is not set");
    shared.appCredential = new ManagedIdentityCredential({ clientId });
  }
  return shared.appCredential;
}

export async function tokenFor(scope: string): Promise<string> {
  const result = await appCredential().getToken(scope);
  if (!result?.token) throw new Error(`no token returned for ${scope}`);
  return result.token;
}
