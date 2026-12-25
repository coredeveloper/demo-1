/*
 * One run of the agent, turned into exactly one final Teams message.
 */
import type { TextStreamPart, ToolSet } from "ai";
import {
  AgentTimeoutError,
  errorKind,
  finishMessage,
  NO_TEXT_MESSAGE,
  userMessageFor,
} from "@/lib/agent/errors";
import { stripChartFences, type TeamsStreamer } from "./connector";

/** For logs. SDK errors carry the whole request with the conversation, so never log the error itself. */
export function describeError(error: unknown): string {
  const { name, message, statusCode, code } = (error ?? {}) as Record<string, unknown>;
  const details = [name, statusCode ?? code, name === "Error" && message];
  return [errorKind(error), ...details].filter(Boolean).join(" ");
}

export async function runAnswer<TOOLS extends ToolSet>(
  stream: AsyncIterable<TextStreamPart<TOOLS>>,
  streamer: Pick<TeamsStreamer, "update" | "finish">,
  store: (answer: string) => Promise<void>,
): Promise<void> {
  let full = "";
  let problem: string | null;
  try {
    let reason: string | undefined;
    // Most errors and every abort arrive as parts, and the stream then ends normally.
    for await (const part of stream) {
      if (part.type === "text-delta") {
        full += part.text;
        await streamer.update(full);
      } else if (part.type === "error") {
        throw part.error;
      } else if (part.type === "abort") {
        throw new AgentTimeoutError("the run reached its time limit");
      } else if (part.type === "finish") {
        reason = part.finishReason;
      }
    }
    problem = finishMessage(reason) ?? (full.trim() ? null : NO_TEXT_MESSAGE);
  } catch (e) {
    console.error("agent run failed:", describeError(e));
    problem = userMessageFor(e);
  }

  // The sentence follows the text so far, because Teams refuses a stream that
  // no longer contains the text it already shows.
  const answer = stripChartFences(problem ? `${full}\n\n${problem}` : full);
  try {
    await streamer.finish(answer);
  } catch (e) {
    console.error("teams reply failed:", describeError(e));
    await streamer.finish(userMessageFor(e));
    return;
  }
  if (!problem) await store(answer);
}
