/*
 * Signs in to Azure and reads one file from storage before the first request. The
 * first sign-in of a fresh server takes longer than memory.ts waits for storage, so
 * without this the first question after a restart would lose its conversation.
 */
import { loadThread } from "./agent/memory";
import { tokenFor } from "./azure-credential";

const STORAGE_SCOPE = "https://storage.azure.com/.default";
/** App Service waits 230 seconds for a new server. */
const LIMIT_MS = 20_000;

/** Ends after `limitMs` at the latest and never fails. The log has one line with the result. */
export async function warmUp(limitMs = LIMIT_MS): Promise<void> {
  if (!process.env.AZURE_CLIENT_ID) return; // no Azure, for example on a PC
  const start = Date.now();
  const result = { storage: "no answer", model: "no answer" };
  const signIn = async (service: keyof typeof result, scope: string) => {
    try {
      await tokenFor(scope);
      result[service] = "ok";
    } catch (error) {
      result[service] = error instanceof Error ? error.name : "failed";
    }
  };

  let timer: ReturnType<typeof setTimeout> | undefined;
  await Promise.race([
    Promise.all([
      // There is no such thread. The read has its own limit and logs its own errors.
      signIn("storage", STORAGE_SCOPE).then(() => loadThread("start")),
      signIn("model", process.env.AI_TOKEN_SCOPE ?? ""),
    ]),
    new Promise((resolve) => {
      timer = setTimeout(resolve, limitMs);
    }),
  ]);
  clearTimeout(timer);
  console.log(JSON.stringify({ event: "sign-in", ...result, ms: Date.now() - start }));
}
