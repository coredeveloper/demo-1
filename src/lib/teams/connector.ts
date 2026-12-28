/*
 * Bot Connector REST helpers — replies and streamed responses.
 *
 * Replies are separate outbound POSTs to the activity's serviceUrl (never the
 * HTTP response body), which is what lets /api/messages ack within Teams'
 * 10–15 s window and keep working in after().
 *
 * Streaming (GA, 1:1 personal chats only): `typing` activities carrying
 * streaminfo entities with cumulative text, ≥1 s apart, closed by a final
 * `message` activity — hard cap 10 minutes end-to-end. Channels fall back to a
 * single plain message.
 */
import { connectorToken } from "./token";

type Activity = Record<string, unknown>;

const STREAM_THROTTLE_MS = 1200;

// 401 and 403 are not on Microsoft's list, but a new bot can get them for its first replies.
const RETRY_STATUS = [401, 403, 412, 429, 502, 503, 504];
const RETRY_WAITS_MS = [1000, 2000, 4000];
const LONGEST_WAIT_MS = 10_000;
const REQUEST_LIMIT_MS = 15_000;

/**
 * Sends a `message` up to four times if Teams refuses it for a moment or the bot
 * gets no token. If Teams took it but the reply is lost or late, it can arrive twice,
 * which is better than not at all. The parts of a stream get one try, because the
 * next part has their text too.
 */
export async function sendActivity(
  serviceUrl: string,
  conversationId: string,
  activity: Activity,
): Promise<string | undefined> {
  const url = `${serviceUrl.replace(/\/+$/, "")}/v3/conversations/${encodeURIComponent(
    conversationId,
  )}/activities`;
  const waits = activity.type === "message" ? RETRY_WAITS_MS : [];
  let newToken = false;
  for (let tries = 0; ; tries++) {
    const token: string | Error = await connectorToken(newToken).catch((e: Error) => e);
    const res: Response | null =
      token instanceof Error
        ? null
        : await fetch(url, {
            method: "POST",
            headers: {
              "content-type": "application/json",
              authorization: `Bearer ${token}`,
            },
            body: JSON.stringify(activity),
            signal: AbortSignal.timeout(REQUEST_LIMIT_MS),
          }).catch(() => null);
    if (res?.ok) {
      const json = (await res.json().catch(() => ({}))) as { id?: string };
      return json.id;
    }

    const reply = (await res?.json().catch(() => null)) as {
      error?: { code?: unknown; message?: unknown };
    } | null;
    // For the end of a stream a 403 is final: finish() then sends a normal message.
    const streamRefused = res?.status === 403 && Boolean(activity.entities);
    // An earlier try did arrive, only its reply was lost.
    if (streamRefused && tries > 0 && /already completed/.test(String(reply?.error?.message))) return;

    // This text goes into the logs, and the message of the reply can name people and IDs.
    const code = String(reply?.error?.code ?? "").replace(/\W/g, "");
    const reason =
      token instanceof Error
        ? token.message
        : [res?.status ?? "no reply", code].filter(Boolean).join(" ");
    const momentary = !res || (RETRY_STATUS.includes(res.status) && !streamRefused);
    if (!momentary || tries === waits.length) throw new Error(`sendActivity failed (${reason})`);
    console.warn(`teams message is sent again: sendActivity failed (${reason})`);
    const named = Number(res?.headers.get("retry-after")) * 1000;
    const wait = named > 0 ? Math.min(named, LONGEST_WAIT_MS) : waits[tries];
    await new Promise((r) => setTimeout(r, wait));
    // Without a token, the next try asks in the same way again.
    if (typeof token === "string") newToken = res?.status === 401;
  }
}

/** Charts are a web-surface feature — strip any fence the model emits anyway. */
export function stripChartFences(text: string): string {
  return text
    .replace(/```chart[\s\S]*?```/g, "_(chart available on the dashboard)_")
    .trim();
}

export class TeamsStreamer {
  private seq = 1;
  private streamId: string | undefined;
  private lastSentAt = 0;
  private sending = false;

  constructor(
    private serviceUrl: string,
    private conversationId: string,
    private personal: boolean,
  ) {}

  /** Throttled cumulative-text streaming update (personal chats only). */
  async update(cumulativeText: string): Promise<void> {
    // The final text is trimmed, and Teams wants to find every part in it.
    const text = cumulativeText.trim();
    if (!text || !this.personal || this.sending) return;
    if (Date.now() - this.lastSentAt < STREAM_THROTTLE_MS) return;
    this.sending = true;
    try {
      // The opening chunk of a stream must carry streamSequence 1, so the
      // sequence is committed only after a successful send — a failed first
      // chunk would otherwise strand the stream (seq 2 with no streamId).
      const seq = this.streamId ? this.seq : 1;
      const id = await sendActivity(this.serviceUrl, this.conversationId, {
        type: "typing",
        text,
        entities: [
          {
            type: "streaminfo",
            streamType: "streaming",
            streamSequence: seq,
            ...(this.streamId ? { streamId: this.streamId } : {}),
          },
        ],
      });
      if (!this.streamId && id) this.streamId = id;
      this.seq = seq + 1;
    } catch (e) {
      // Streaming is best-effort — the final message still lands.
      console.error("teams stream update failed:", e);
    } finally {
      // Counted from the end: after a slow part, much text waits, and each word would be a new part.
      this.lastSentAt = Date.now();
      this.sending = false;
    }
  }

  /**
   * Send the final message. The stream-closing post shares the ~1 rps
   * streaming throttle, so wait out the remaining window first; if it still
   * fails (429 race, expired stream past the time cap), the full text is
   * re-sent as a plain message so the answer is never lost.
   */
  async finish(text: string): Promise<void> {
    if (this.personal && this.streamId) {
      const wait = STREAM_THROTTLE_MS - (Date.now() - this.lastSentAt);
      if (wait > 0) await new Promise((r) => setTimeout(r, wait));
      try {
        await sendActivity(this.serviceUrl, this.conversationId, {
          type: "message",
          text,
          entities: [
            { type: "streaminfo", streamType: "final", streamId: this.streamId },
          ],
        });
        return;
      } catch (e) {
        console.error("teams stream finish failed, falling back to plain message:", e);
      }
    }
    await sendActivity(this.serviceUrl, this.conversationId, {
      type: "message",
      text,
    });
  }
}
