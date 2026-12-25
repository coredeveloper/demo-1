/*
 * One run of the agent, sent to Teams. Stub: still the loop of messages/route.ts.
 */
import type { TextStreamPart, ToolSet } from "ai";
import { stripChartFences, type TeamsStreamer } from "./connector";

export async function runAnswer<TOOLS extends ToolSet>(
  stream: AsyncIterable<TextStreamPart<TOOLS>>,
  streamer: Pick<TeamsStreamer, "update" | "finish">,
  store: (answer: string) => Promise<void>,
): Promise<void> {
  try {
    let full = "";
    for await (const part of stream) {
      if (part.type === "text-delta") {
        full += part.text;
        await streamer.update(full);
      } else if (part.type === "error") {
        throw part.error instanceof Error ? part.error : new Error(String(part.error));
      }
    }
    const finalText = stripChartFences(full);
    await streamer.finish(finalText);
    await store(finalText);
  } catch (e) {
    console.error("agent run failed:", e);
    await streamer
      .finish("Something went wrong running the agent. The details are in the server logs.")
      .catch((err) => console.error("error reply failed:", err));
  }
}
