/*
 * /api/pair — links a browser (web id) to a Teams user.
 *
 * POST { webId } → { code, ttlSeconds }   The dock shows the code; the user
 *                                          sends `pair <code>` to the Teams bot.
 * GET  x-web-id: <web id> → { paired, teamsName? }  The dock polls this while
 *                                          waiting. A header, because addresses
 *                                          end up in access logs.
 */
import { NextResponse } from "next/server";
import { createPairCode, getPairInfoForWeb } from "@/lib/agent/memory";
import { isWebId } from "@/lib/agent/web-input";
import { clientIp } from "@/lib/client-ip";
import { rateLimited } from "@/lib/rate-limit";

export const runtime = "nodejs";

const RATE_LIMIT = { windowMs: 10 * 60_000, max: 10 };

export async function POST(req: Request) {
  if (rateLimited("pair", clientIp(req), RATE_LIMIT.max, RATE_LIMIT.windowMs)) {
    return NextResponse.json(
      { error: "Too many pairing codes — try again in a few minutes." },
      { status: 429 },
    );
  }

  let body: { webId?: unknown } | null = null;
  try {
    body = await req.json();
  } catch {
    /* handled below */
  }
  const webId = body?.webId;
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
    return NextResponse.json(
      { error: "Pairing is not available right now — try again in a few minutes." },
      { status: 503 },
    );
  }
}

export async function GET(req: Request) {
  const webId = req.headers.get("x-web-id");
  if (!isWebId(webId)) {
    return NextResponse.json({ error: "GET with header x-web-id" }, { status: 400 });
  }
  const info = await getPairInfoForWeb(webId);
  return NextResponse.json(
    info ? { paired: true, teamsName: info.teamsName } : { paired: false },
  );
}
