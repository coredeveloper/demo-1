/*
 * /api/pair — links a browser (web id) to a Teams user.
 *
 * POST { webId } → { code, ttlSeconds }   The dock shows the code; the user
 *                                          sends `pair <code>` to the Teams bot.
 * GET  x-web-id: <web id> → { paired, teamsName?, pairedAt? }  The dock polls
 *                                          this while waiting. A header, because
 *                                          addresses end up in access logs.
 */
import { NextResponse } from "next/server";
import { createPairCode, getPairInfoForWeb } from "@/lib/agent/memory";
import { isWebId } from "@/lib/agent/web-input";
import { clientIp } from "@/lib/client-ip";
import { rateLimited } from "@/lib/rate-limit";
import { readBody } from "@/lib/read-body";

export const runtime = "nodejs";

const WINDOW_MS = 10 * 60_000;
const MAX_CODES = 10;
/** The dock asks every 4 seconds while it shows a code. */
const MAX_STATE_REQUESTS = 300;
const MAX_BODY_BYTES = 16 * 1024;

const notAvailable = () =>
  NextResponse.json(
    { error: "Pairing is not available right now — try again in a few minutes." },
    { status: 503 },
  );

export async function POST(req: Request) {
  if (rateLimited("pair", clientIp(req), MAX_CODES, WINDOW_MS)) {
    return NextResponse.json(
      { error: "Too many pairing codes — try again in a few minutes." },
      { status: 429 },
    );
  }

  const { json, tooLarge } = await readBody(req, MAX_BODY_BYTES);
  if (tooLarge) return tooLarge;
  const webId = (json as { webId?: unknown } | null | undefined)?.webId;
  if (!isWebId(webId)) {
    return NextResponse.json({ error: "POST { webId }" }, { status: 400 });
  }

  try {
    const { code, ttlSeconds } = await createPairCode(webId);
    return NextResponse.json({
      code,
      ttlSeconds,
      instruction: `In Microsoft Teams, send the bot: pair ${code}`,
    });
  } catch (error) {
    console.error("pair code was not stored:", error instanceof Error ? error.name : typeof error);
    return notAvailable();
  }
}

export async function GET(req: Request) {
  if (rateLimited("pair", `state ${clientIp(req)}`, MAX_STATE_REQUESTS, WINDOW_MS)) {
    return NextResponse.json(
      { error: "Too many requests — try again in a few minutes." },
      { status: 429 },
    );
  }

  const webId = req.headers.get("x-web-id");
  if (!isWebId(webId)) {
    return NextResponse.json({ error: "GET with header x-web-id" }, { status: 400 });
  }
  try {
    const info = await getPairInfoForWeb(webId);
    return NextResponse.json(
      info
        ? { paired: true, teamsName: info.teamsName, pairedAt: info.pairedAt }
        : { paired: false },
    );
  } catch {
    return notAvailable(); // the reason is in the log already
  }
}
