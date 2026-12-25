/*
 * GET /api/health — shows that the server runs and which commit it runs.
 * Calls neither the model nor storage.
 */
import { NextResponse } from "next/server";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

export function GET() {
  return NextResponse.json({ status: "ok", commit: process.env.APP_COMMIT });
}
