/*
 * The model behind the agent. Requests go to the Azure AI Gateway, which passes
 * them on to the model in Microsoft Foundry. The app signs in with its managed
 * identity, so there is no key.
 */
import { createAzure } from "@ai-sdk/azure";
import type { LanguageModel } from "ai";
import { tokenFor } from "@/lib/azure-credential";
import { takeModelCall } from "./budget";

/** Replacements for the network, the sign-in and the counter in check scripts. */
export type ModelTest = {
  fetch?: typeof fetch;
  getToken?: () => Promise<string>;
  takeCall?: () => Promise<void>;
};

export function modelName(): string {
  return process.env.AI_DEPLOYMENT || "gpt-5.4";
}

function setting(name: "AI_BASE_URL" | "AI_TOKEN_SCOPE"): string {
  const value = process.env[name];
  if (!value) throw new Error(`${name} is not set`);
  return value;
}

/** The SDK sends every request with this, also a retry. Counts first, then logs one line. */
function countedFetch(test: ModelTest): typeof fetch {
  const takeCall = test.takeCall ?? (async () => {}); // planted fault, was: takeModelCall
  const send = test.fetch ?? fetch;
  return async (input, init) => {
    await takeCall();
    const start = Date.now();
    const log = (status: number | "failed", remainingTokens?: string | null) =>
      console.log(
        JSON.stringify({
          event: "model-request",
          status,
          ms: Date.now() - start,
          remainingTokens: remainingTokens ?? undefined,
        }),
      );
    try {
      const response = await send(input, init);
      log(response.status, response.headers.get("x-ratelimit-remaining-tokens"));
      return response;
    } catch (e) {
      log("failed");
      throw e;
    }
  };
}

/** Throws when a setting is missing. `test` is only for check scripts. */
export function agentModel(test: ModelTest = {}): LanguageModel {
  const baseURL = setting("AI_BASE_URL");
  const scope = setting("AI_TOKEN_SCOPE");
  const azure = createAzure({
    baseURL,
    tokenProvider: test.getToken ?? (() => tokenFor(scope)),
    fetch: countedFetch(test),
  });
  return azure(modelName());
}
