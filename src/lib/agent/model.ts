/*
 * The model behind the agent. Stub: agentModel() still returns the Vercel AI
 * Gateway model string of agent.ts, until the Azure client replaces it.
 */
import type { LanguageModel } from "ai";

/** Replacements for the network, the sign-in and the counter in check scripts. */
export type ModelTest = {
  fetch?: typeof fetch;
  getToken?: () => Promise<string>;
  takeCall?: () => Promise<void>;
};

export function modelName(): string {
  return process.env.AI_DEPLOYMENT ?? "gpt-5.6-terra";
}

// eslint-disable-next-line @typescript-eslint/no-unused-vars -- used by the real client
export function agentModel(test?: ModelTest): LanguageModel {
  return process.env.AGENT_MODEL ?? "anthropic/claude-sonnet-5";
}
