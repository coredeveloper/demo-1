/*
 * Next.js calls register() before the server answers its first request, and App
 * Service sends visitors to a new server only after it has answered.
 */
export async function register() {
  // This file is also built for the edge runtime, which has no Node modules.
  if (process.env.NEXT_RUNTIME === "nodejs") {
    try {
      const { warmUp } = await import("@/lib/warm-up");
      await warmUp();
    } catch (error) {
      // An error here would stop the server, which also works without this step.
      console.error("the sign-in at the start failed:", error instanceof Error ? error.name : typeof error);
    }
  }
}
