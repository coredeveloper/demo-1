/*
 * The agentic layer — ONE agent, both toolsets, two surfaces.
 *
 * Model calls go through the Azure AI Gateway with the identity of the app
 * (see model.ts). The model and its limits are app settings: AI_DEPLOYMENT,
 * AI_REASONING_EFFORT and AI_MAX_OUTPUT_TOKENS.
 */
import type { OpenAILanguageModelResponsesOptions } from "@ai-sdk/azure";
import { ToolLoopAgent, isStepCount, type LanguageModelUsage } from "ai";
import { currentSurveys } from "@/lib/mock-data";
import { errorKind } from "./errors";
import { agentModel, modelName, type ModelTest } from "./model";
import { systemPrompt, type Surface } from "./system-prompt";
import { surveyTools } from "./tools-survey";
import { financialTools } from "./tools-financial";

/**
 * Without `strict: false` the model service makes optional fields required, and
 * the model fills them with 0 or "".
 */
function notStrict<T extends Record<string, object>>(tools: T): T {
  const copy: Record<string, object> = {};
  for (const [name, tool] of Object.entries(tools)) copy[name] = { ...tool, strict: false };
  return copy as T;
}

/**
 * Build one agent per answer: it measures the time of that answer. `userKey` is
 * a userTag and only goes into the log. `test` is only for check scripts.
 */
export function buildAgent(surface: Surface, userKey?: string, test?: ModelTest) {
  const tools = notStrict({ ...surveyTools(currentSurveys()), ...financialTools });
  let startedAt = Date.now();
  let failed = false;

  // streamText accepts onError, but the settings type of the agent does not list
  // it. Without it the SDK prints the whole error, with request and headers.
  const errorLog = {
    onError: ({ error }: { error: unknown }) => {
      failed = true;
      const name = error instanceof Error ? error.name : "stream error";
      console.error(
        JSON.stringify({ event: "answer-error", surface, user: userKey, kind: errorKind(error), name }),
      );
    },
  };

  return new ToolLoopAgent({
    ...errorLog,
    model: agentModel(test),
    instructions: systemPrompt(surface),
    tools,
    stopWhen: isStepCount(8),
    maxOutputTokens: Number(process.env.AI_MAX_OUTPUT_TOKENS) || 8000,
    maxRetries: 1,
    providerOptions: {
      azure: {
        // The model service keeps no answer, so every step sends the whole conversation.
        store: false,
        reasoningEffort: process.env.AI_REASONING_EFFORT || "low",
        // Without the null the SDK asks for detailed summaries.
        reasoningSummary: null,
      } satisfies OpenAILanguageModelResponsesOptions,
    },
    onStart: () => {
      startedAt = Date.now();
    },
    onEnd: ({ steps, finishReason }) => {
      // Not the total of the SDK: it is empty when a later step failed.
      const sum = (tokens: (usage: LanguageModelUsage) => number | undefined) =>
        steps.reduce((total, step) => total + (tokens(step.usage) ?? 0), 0);
      console.log(
        JSON.stringify({
          event: "answer",
          surface,
          user: userKey,
          model: modelName(),
          steps: steps.length,
          inputTokens: sum((usage) => usage.inputTokens),
          cachedTokens: sum((usage) => usage.inputTokenDetails.cacheReadTokens),
          outputTokens: sum((usage) => usage.outputTokens),
          reasoningTokens: sum((usage) => usage.outputTokenDetails.reasoningTokens),
          ms: Date.now() - startedAt,
          finishReason: failed ? "error" : finishReason,
        }),
      );
    },
  });
}
