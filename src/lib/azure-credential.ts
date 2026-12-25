/*
 * Sign-in of the app to Azure with its managed identity — no keys, no secret.
 */
import { ManagedIdentityCredential } from "@azure/identity";

let credential: ManagedIdentityCredential | undefined;

/** Created on first use, because `next build` runs without settings. */
export function appCredential(): ManagedIdentityCredential {
  if (!credential) {
    const clientId = process.env.AZURE_CLIENT_ID;
    if (!clientId) throw new Error("AZURE_CLIENT_ID is not set");
    credential = new ManagedIdentityCredential({ clientId });
  }
  return credential;
}

export async function tokenFor(scope: string): Promise<string> {
  const result = await appCredential().getToken(scope);
  if (!result?.token) throw new Error(`no token returned for ${scope}`);
  return result.token;
}
