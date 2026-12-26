"use client";

/*
 * AgentDock — LIVE. The same brain as Microsoft Teams: useChat → /api/agent
 * (all 12 tools, cite-or-refuse). Renders markdown-lite, tables, ```chart
 * fences (recharts), and source chips from the actual tool calls.
 *
 * Identity & context: each browser mints a persistent anonymous id, so every
 * user gets their own conversation thread (`web-<id>`). "Pair with Teams"
 * issues a one-time code (/api/pair); sending `pair <code>` to the Teams bot
 * joins that user's Teams chat to this browser's thread — one conversation,
 * two surfaces.
 */
import { Fragment, useEffect, useMemo, useRef, useState } from "react";
import { usePathname } from "next/navigation";
import { useChat } from "@ai-sdk/react";
import { DefaultChatTransport } from "ai";
import type { UIMessage } from "ai";
import { Check, ExternalLink, Link2, Send, Sparkles, X } from "lucide-react";
import { userMessageFor } from "@/lib/agent/errors";
import {
  appFetch,
  chatRequest,
  isWebId,
  newQuestion,
  pairingAfter,
  requestPairCode,
  shownError,
  type Pairing,
} from "@/lib/agent/web-input";
import { cn } from "@/lib/utils";
import { ChartBlock, parseChartSpec } from "./chart-block";
import { useFinPersona } from "./persona-provider";

const WEB_ID_KEY = "ph-web-user";
const CODE_TTL_MS = 10 * 60_000;

// Empty while the Teams app has no install link, then the button is hidden.
const TEAMS_INSTALL_URL = process.env.NEXT_PUBLIC_TEAMS_INSTALL_URL;

const SEED =
  "I'm the PruittHealth AI Insight Assistant. I answer from the platform's finance and survey data and cite every source — or I refuse if I can't ground the answer. Same brain as the Teams bot — pair the two and this conversation continues there.";

const SUGGESTIONS = [
  "Chart operating margin by service line",
  "Show the survey citation trend by category",
  "Which states carry the most survey citation risk?",
  "Draft a POC for the infection-control citation at Fleming Island",
];

const MODE_BY_PATH: [string, string][] = [
  ["/financial/insights", "Finance"],
  ["/financial/survey-risk", "Survey"],
  ["/financial/alerts", "Admin"],
  ["/financial/platform", "Admin"],
];

function useWebId(): string | null {
  const [webId, setWebId] = useState<string | null>(null);
  useEffect(() => {
    try {
      let id = window.localStorage.getItem(WEB_ID_KEY);
      if (!isWebId(id)) {
        id = crypto.randomUUID();
        window.localStorage.setItem(WEB_ID_KEY, id);
      }
      setWebId(id);
    } catch {
      setWebId(crypto.randomUUID()); // private mode: per-tab identity
    }
  }, []);
  return webId;
}

export function AgentDock() {
  const webId = useWebId();
  if (!webId) return null;
  return <Dock webId={webId} />;
}

function Dock({ webId }: { webId: string }) {
  const { persona } = useFinPersona();
  const path = usePathname();
  const [open, setOpen] = useState(false);
  const [input, setInput] = useState("");
  const listRef = useRef<HTMLDivElement>(null);
  const inputRef = useRef<HTMLTextAreaElement>(null);

  const transport = useMemo(
    () =>
      new DefaultChatTransport({
        api: "/api/agent",
        body: { threadKey: `web-${webId}` },
        fetch: appFetch,
        prepareSendMessagesRequest: chatRequest,
      }),
    [webId],
  );
  const { messages, sendMessage, status, error } = useChat({ transport });
  const busy = status === "submitted" || status === "streaming";

  const mode = MODE_BY_PATH.find(([p]) => path.startsWith(p))?.[1] ?? persona.mode;

  useEffect(() => {
    listRef.current?.scrollTo({ top: listRef.current.scrollHeight });
  }, [messages, open, status]);

  useEffect(() => {
    if (!open) return;
    const onKey = (e: KeyboardEvent) => e.key === "Escape" && setOpen(false);
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [open]);

  useEffect(() => {
    const onOpen = (e: Event) => {
      setOpen(true);
      const question = (e as CustomEvent<{ question?: string }>).detail?.question;
      if (question) {
        // Busy → prefill so nothing races the in-flight run; idle → send now.
        if (status === "submitted" || status === "streaming") setInput(question);
        else void sendMessage(newQuestion(question));
      }
      setTimeout(() => inputRef.current?.focus(), 300);
    };
    window.addEventListener("ph-open-dock", onOpen);
    return () => window.removeEventListener("ph-open-dock", onOpen);
  }, [status, sendMessage]);

  /** False when nothing was sent. */
  const ask = (text: string) => {
    const q = text.trim();
    if (!q || busy) return false;
    void sendMessage(newQuestion(q));
    return true;
  };

  const send = () => {
    if (ask(input)) setInput("");
    inputRef.current?.focus();
  };

  return (
    <>
      <button
        type="button"
        onClick={() => setOpen((o) => !o)}
        className="fixed bottom-5 right-5 z-40 inline-flex items-center gap-2 rounded-full bg-ph-primary px-4 py-2.5 text-sm font-medium text-white shadow-lg transition-colors hover:bg-ph-primary-dark"
      >
        <Sparkles className="h-4 w-4" strokeWidth={1.8} />
        Ask the Assistant
      </button>

      <aside
        aria-hidden={!open}
        className={cn(
          "fixed inset-y-0 right-0 z-50 flex w-full max-w-[420px] flex-col border-l border-ph-gray-200 bg-ph-paper shadow-2xl transition-transform duration-300",
          open ? "translate-x-0" : "translate-x-full",
        )}
      >
        <header className="flex items-center gap-2.5 border-b border-ph-gray-200 px-4 py-3">
          <span className="grid h-8 w-8 place-items-center rounded-lg bg-ph-primary text-white">
            <Sparkles className="h-4 w-4" strokeWidth={1.8} />
          </span>
          <div className="min-w-0 flex-1">
            <div className="flex items-center gap-2">
              <span className="text-sm font-semibold text-ph-ink">AI Insight Assistant</span>
              <span className="rounded-full bg-ph-primary-soft px-2 py-0.5 text-[10px] font-semibold text-ph-primary">
                {mode}
              </span>
            </div>
            <div className="text-[10.5px] text-ph-gray-500">
              Source-grounded · cite-or-refuse · audit-logged
            </div>
          </div>
          {TEAMS_INSTALL_URL && (
            <a
              href={TEAMS_INSTALL_URL}
              target="_blank"
              rel="noreferrer"
              title="Open the bot in Microsoft Teams"
              className="inline-flex items-center gap-1 rounded-md border border-ph-gray-200 px-2 py-1 text-[10.5px] font-medium text-ph-gray-700 hover:border-ph-primary hover:text-ph-primary"
            >
              Teams <ExternalLink className="h-3 w-3" />
            </a>
          )}
          <button
            type="button"
            onClick={() => setOpen(false)}
            aria-label="Close assistant"
            className="rounded p-1 text-ph-gray-400 hover:bg-ph-gray-100 hover:text-ph-ink"
          >
            <X className="h-4 w-4" />
          </button>
        </header>

        <div ref={listRef} className="flex-1 overflow-y-auto px-4 py-4 flex flex-col gap-3">
          <AssistantBubble>
            <p dangerouslySetInnerHTML={{ __html: mdLite(SEED) }} />
          </AssistantBubble>
          {messages.map((m) => (
            <MessageView key={m.id} message={m} />
          ))}
          {status === "submitted" && (
            <AssistantBubble>
              <span className="inline-flex gap-1">
                <Dot delay={0} /> <Dot delay={150} /> <Dot delay={300} />
              </span>
            </AssistantBubble>
          )}
          {status === "error" && (
            <AssistantBubble>
              <span className="text-ph-burgundy">
                {/* A text of the server is a plain Error. Others come from the browser or the SDK. */}
                {error?.name === "Error" ? shownError(error.message) : userMessageFor(error)}
              </span>
            </AssistantBubble>
          )}
        </div>

        <div className="border-t border-ph-gray-200 px-4 pt-3 pb-4">
          <PairRow webId={webId} dockOpen={open} />
          <div className="mb-2.5 flex flex-wrap gap-1.5">
            {SUGGESTIONS.map((s) => (
              <button
                key={s}
                type="button"
                disabled={busy}
                onClick={() => ask(s)}
                className="rounded-full border border-ph-gray-200 bg-ph-gray-50 px-2.5 py-1 text-[11px] text-ph-gray-700 hover:border-ph-primary hover:text-ph-primary disabled:opacity-50"
              >
                {s}
              </button>
            ))}
          </div>
          <div className="flex items-end gap-2">
            <textarea
              ref={inputRef}
              value={input}
              onChange={(e) => setInput(e.target.value)}
              onKeyDown={(e) => {
                if (e.key === "Enter" && !e.shiftKey) {
                  e.preventDefault();
                  send();
                }
              }}
              rows={1}
              placeholder="Ask a question…"
              className="max-h-28 flex-1 resize-none rounded-lg border border-ph-gray-200 bg-ph-paper px-3 py-2 text-sm outline-none focus:border-ph-primary"
            />
            <button
              type="button"
              onClick={send}
              disabled={busy}
              aria-label="Send"
              className="grid h-9 w-9 shrink-0 place-items-center rounded-lg bg-ph-primary text-white hover:bg-ph-primary-dark disabled:opacity-50"
            >
              <Send className="h-4 w-4" strokeWidth={1.8} />
            </button>
          </div>
          <p className="mt-2 text-[10px] leading-snug text-ph-gray-400">
            Every reply cites sources &amp; refresh metadata · interactions are audit-logged · demo
            data is illustrative · your context is private to this browser until you pair it
          </p>
        </div>
      </aside>
    </>
  );
}

/* ── pairing row: link this browser's thread to a Teams user ───────── */

function PairRow({ webId, dockOpen }: { webId: string; dockOpen: boolean }) {
  const [pairing, setPairing] = useState<Pairing>({});
  const [requesting, setRequesting] = useState(false);
  const { link, code, error } = pairing;

  // Check pairing state when the dock opens; poll while a code is showing.
  useEffect(() => {
    if (!dockOpen) return;
    let stop = false;
    const check = async () => {
      try {
        const res = await appFetch("/api/pair", { headers: { "x-web-id": webId } });
        const answer = await res.json();
        if (stop) return;
        // 401: the sign-in has ended.
        if (res.status === 401) setPairing((before) => ({ ...before, error: answer.error }));
        else setPairing((before) => pairingAfter(before, answer));
      } catch {
        /* transient */
      }
    };
    void check();
    const timer = code ? setInterval(check, 4000) : null;
    return () => {
      stop = true;
      if (timer) clearInterval(timer);
    };
  }, [dockOpen, code, webId]);

  // An old code disappears, and the button for a new one comes back.
  useEffect(() => {
    if (!code) return;
    const timer = setTimeout(
      () => setPairing((before) => ({ ...before, code: undefined })),
      CODE_TTL_MS,
    );
    return () => clearTimeout(timer);
  }, [code]);

  const requestCode = async () => {
    setRequesting(true);
    const answer = await requestPairCode(webId);
    setPairing(({ link, code }) => ({ link, code, ...answer }));
    setRequesting(false);
  };

  // Also shown next to a code: the bot asks for a fresh one when it could not save the link.
  const pairButton = (
    <>
      <button
        type="button"
        onClick={requestCode}
        disabled={requesting}
        className="inline-flex items-center gap-1 rounded-md border border-ph-gray-200 px-2 py-1 font-medium text-ph-gray-700 hover:border-ph-primary hover:text-ph-primary disabled:opacity-50"
      >
        <Link2 className="h-3 w-3" />{" "}
        {code ? "New code" : link ? "Pair with Teams again" : "Pair with Teams"}
      </button>
      {error && <span className="text-ph-burgundy">{error}</span>}
    </>
  );

  // The Teams chat can be linked to another browser by now, so a new code stays possible.
  if (link && !code) {
    return (
      <div className="mb-2.5 flex flex-wrap items-center gap-1.5 text-[10.5px] text-[#2E7D5B]">
        <Check className="h-3 w-3" /> Linked to <strong>{link.teamsName}</strong> in Teams — one
        conversation across both. {pairButton}
      </div>
    );
  }

  return (
    <div className="mb-2.5 flex flex-wrap items-center gap-2 text-[10.5px] text-ph-gray-500">
      {code && (
        <>
          In Teams, send the bot:{" "}
          <code className="rounded bg-ph-primary-soft px-1.5 py-0.5 font-semibold text-ph-primary">
            pair {code}
          </code>
          <span className="text-ph-gray-400">(single-use · expires in 10 min)</span>
        </>
      )}
      {pairButton}
    </div>
  );
}

/* ── message rendering ─────────────────────────────────────────────── */

function MessageView({ message }: { message: UIMessage }) {
  if (message.role === "user") {
    const text = message.parts
      .map((p) => (p.type === "text" ? p.text : ""))
      .join("");
    return (
      <div className="flex gap-2 flex-row-reverse">
        <Avatar kind="user" />
        <div className="max-w-[85%] rounded-xl rounded-tr-sm bg-ph-primary-soft px-3 py-2 text-[12.5px] leading-relaxed text-ph-ink whitespace-pre-wrap">
          {text}
        </div>
      </div>
    );
  }

  // A question that the content filter refused leaves an answer with nothing to show.
  if (message.parts.every((p) => p.type === "step-start")) return null;

  const tools = message.parts
    .filter((p) => p.type.startsWith("tool-") || p.type === "dynamic-tool")
    .map((p) => p.type.replace(/^tool-/, "") as string);

  return (
    <AssistantBubble tools={[...new Set(tools)]}>
      {message.parts.map((part, i) =>
        part.type === "text" ? <RichText key={i} text={part.text} /> : null,
      )}
    </AssistantBubble>
  );
}

type Table = {
  kind: "table";
  /** Moves a table inside a list to the right. */
  step: string;
  aligns: string[];
  head: string[];
  rows: string[][];
};
type Segment = { kind: "text" | "chart"; value: string } | { kind: "divider" } | Table;

/** Splits ```chart fences, tables and divider lines out of the text; the rest → md-lite. */
export function RichText({ text }: { text: string }) {
  const segments = useMemo(() => {
    const out: Segment[] = [];
    const re = /```chart\s*([\s\S]*?)```/g;
    let last = 0;
    let m: RegExpExecArray | null;
    while ((m = re.exec(text)) !== null) {
      if (m.index > last) out.push(...blocksOf(text.slice(last, m.index)));
      out.push({ kind: "chart", value: m[1] });
      last = m.index + m[0].length;
    }
    // An unterminated trailing fence (mid-stream) becomes a placeholder.
    const rest = text.slice(last);
    const open = rest.indexOf("```chart");
    if (open >= 0) {
      if (open > 0) out.push(...blocksOf(rest.slice(0, open)));
      out.push({ kind: "text", value: "*▤ building chart…*" });
    } else if (rest) {
      out.push(...blocksOf(rest));
    }
    return out;
  }, [text]);

  return (
    <>
      {segments.map((seg, i) => {
        if (seg.kind === "chart") {
          const spec = parseChartSpec(seg.value);
          return spec ? (
            <ChartBlock key={i} spec={spec} />
          ) : (
            <pre key={i} className="mt-1 overflow-x-auto rounded bg-ph-gray-100 p-2 text-[10.5px]">
              {seg.value}
            </pre>
          );
        }
        if (seg.kind === "table") return <TableBlock key={i} table={seg} />;
        if (seg.kind === "divider") return <hr key={i} className="my-3 border-ph-gray-200" />;
        return <p key={i} dangerouslySetInnerHTML={{ __html: mdLite(seg.value) }} />;
      })}
    </>
  );
}

/** The steps by which lists, quotes, tables and indented text move to the right. */
const STEPS = ["", "pl-3", "pl-6", "pl-9", "pl-12"];

/** A line that is a heading, a quote, a bullet or indented becomes a block. Null for all others. */
function blockLite(line: string): string | null {
  const [, indent, mark, rest] = /^([ \t]*)(#{1,6} |&gt;(?: |$)|[-*•] )?([^]*)$/.exec(line)!;
  const text = rest.trim();
  const level = Math.min(Math.floor(indent.length / 2), 3);
  if (!mark) return text && level ? `<span class='block ${STEPS[level]}'>${text}</span>` : null;
  if (mark.startsWith("#")) return `<span class='block font-semibold text-ph-ink'>${text}</span>`;
  if (mark.startsWith("&")) {
    const quote = blockLite(text) ?? (text || "<br/>");
    return `<span class='block ${STEPS[level]}'><span class='block border-l-2 border-ph-gray-200 pl-2'>${quote}</span></span>`;
  }
  return `<span class='block ${STEPS[level + 1]}'>• ${text}</span>`;
}

/** A line with only ---, *** or ___. */
const DIVIDER = /^([-*_])(?:[ \t]*\1){2,}$/;
/** The second line of a table, such as |---|:--:|---:| */
const MARKS = /^\|?\s*:?-+:?\s*(?:\|\s*:?-+:?\s*)*\|?$/;

const hasPipe = (line: string) => line.replaceAll("\\|", "").includes("|");

/** The cells of a line. \| is a sign in a cell and not the end of it. */
const cellsOf = (line: string) =>
  line
    .trim()
    .replaceAll("\\|", "\0")
    .replace(/^\||\|$/g, "")
    .split("|")
    .map((cell) => cell.trim().replaceAll("\0", "|"));

/** The last cell of a text can still arrive. Then its bold text gets its end here. */
function closeBold(cell: string): string {
  if (cell.split("**").length % 2 === 1) return cell;
  const open = cell.replace(/\*+$/, "");
  return open && `${open}**`;
}

/**
 * The table that starts in this line, and the line after it. Null when none does.
 * At the end of a text its second line can still arrive. Then it counts as one
 * too, so that nobody sees the signs of a table that is not complete yet.
 */
function tableAt(lines: string[], at: number) {
  // "1. | Name | Value |": the table starts in the line of a list item.
  const [, item = "", header] = /^(\s*(?:\d+[.)]|[-*•])\s+(?=\|))?([^]*)$/.exec(lines[at])!;
  if (!hasPipe(header)) return null;
  const startsWithPipe = /^\s*\|/.test(header);
  const marks = lines[at + 1]?.trim() ?? "";
  const isComplete = marks.includes("|") && MARKS.test(marks);
  const isArriving =
    at + 2 >= lines.length &&
    (marks === ""
      ? /^\s*\|(?:\s|$)/.test(header)
      : /^[\s|:-]+$/.test(marks) && marks.includes("|") && (startsWithPipe || marks.includes("-")));
  if (!isComplete && !isArriving) return null;

  let end = at + 2;
  // Text directly below the table is not a part of it.
  while (end < lines.length && hasPipe(lines[end]) && (!startsWithPipe || /^\s*\|/.test(lines[end]))) end++;
  const head = cellsOf(header);
  const rows = lines
    .slice(at + 2, end)
    // Some tables have a second line of marks, for example before the total.
    .filter((line) => !/^[\s|:-]*-{3}[\s|:-]*$/.test(line))
    .map(cellsOf)
    .filter((cells) => cells.some(Boolean));
  if (end >= lines.length) {
    const last = rows.at(-1) ?? head;
    last.push(closeBold(last.pop()!));
  }
  // A row can have more cells than the header. All of them stay visible.
  const width = Math.max(head.length, ...rows.map((cells) => cells.length));
  const fill = (cells: string[]) => [...cells, ...Array<string>(width - cells.length).fill("")];
  const alignOf = (mark = "") => (/^:-+:$/.test(mark) ? "text-center" : /-:$/.test(mark) ? "text-right" : "text-left");
  const marked = cellsOf(marks);
  const level = Math.min(Math.floor(/^\s*/.exec(lines[at])![0].length / 2), 3);
  const table: Table = {
    kind: "table",
    step: STEPS[item ? level + 1 : level],
    aligns: fill([]).map((_, i) => alignOf(marked[i])),
    head: fill(head),
    rows: rows.map(fill),
  };
  return { item, table, end };
}

/** Splits tables and divider lines out of the text. A text without them stays one piece. */
function blocksOf(text: string): Segment[] {
  const lines = text.split("\n");
  const out: Segment[] = [];
  let rest: string[] = [];
  let isPlain = true;
  const flush = () => {
    if (rest.some((line) => line.trim())) out.push({ kind: "text", value: rest.join("\n") });
    rest = [];
  };
  for (let i = 0; i < lines.length; ) {
    const isDivider = DIVIDER.test(lines[i].trim());
    const found = isDivider ? null : tableAt(lines, i);
    if (!isDivider && !found) {
      rest.push(lines[i++]);
      continue;
    }
    isPlain = false;
    if (found?.item) rest.push(found.item);
    flush();
    if (!found) out.push({ kind: "divider" });
    else if ([found.table.head, ...found.table.rows].flat().some(Boolean)) out.push(found.table);
    i = found?.end ?? i + 1;
    // Tables and dividers have their own space, so the empty line after them is not shown.
    if (lines[i]?.trim() === "") i++;
  }
  if (isPlain) return [{ kind: "text", value: text }];
  flush();
  return out;
}

/** As wide as its text needs. A wide one scrolls inside the message, with the arrow keys too. */
function TableBlock({ table: { step, aligns, head, rows } }: { table: Table }) {
  return (
    <div className={cn("my-2", step)}>
      <div
        role="region"
        aria-label="Table"
        tabIndex={0}
        className="overflow-x-auto overscroll-x-contain rounded-lg border border-ph-gray-200 bg-ph-paper outline-none focus-visible:border-ph-primary"
      >
        <table className="min-w-full text-[11.5px] leading-snug">
          <thead className="bg-ph-gray-100 text-ph-ink">
            <tr>
              {head.map((cell, i) => (
                <th
                  key={i}
                  scope="col"
                  className={cn("px-2 py-1.5 align-bottom font-semibold", aligns[i])}
                  dangerouslySetInnerHTML={{ __html: inlineLite(cell) }}
                />
              ))}
            </tr>
          </thead>
          <tbody>
            {rows.map((cells, r) => (
              <tr key={r} className="border-t border-ph-gray-200">
                {cells.map((cell, i) => (
                  <td
                    key={i}
                    className={cn("px-2 py-1.5 align-top", aligns[i])}
                    dangerouslySetInnerHTML={{ __html: inlineLite(cell) }}
                  />
                ))}
              </tr>
            ))}
          </tbody>
        </table>
      </div>
    </div>
  );
}

/** Escapes first, then bold / italic / inline code. */
function inlineLite(raw: string): string {
  const escaped = raw
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;");
  return escaped
    .replace(/\*\*([^*]+)\*\*/g, "<strong class='text-ph-primary'>$1</strong>")
    .replace(/(^|\s)\*([^*\n]+)\*(?=\s|[.,;:!?]|$)/g, "$1<em>$2</em>")
    .replace(/`([^`]+)`/g, "<code class='rounded bg-ph-gray-100 px-1 text-[11px]'>$1</code>");
}

/** Minimal, escape-first markdown: the formats above / headings / quotes / nested bullets / breaks. */
function mdLite(raw: string): string {
  return inlineLite(raw)
    .split("\n")
    // A block ends its line itself.
    .map((line, i, { length }) => blockLite(line) ?? (i < length - 1 ? `${line}<br/>` : line))
    .join("");
}

function AssistantBubble({
  children,
  tools = [],
}: {
  children: React.ReactNode;
  tools?: string[];
}) {
  return (
    <div className="flex gap-2">
      <Avatar kind="ai" />
      <div className="max-w-[88%] min-w-0 rounded-xl rounded-tl-sm border border-ph-gray-200 bg-ph-gray-50 px-3 py-2 text-[12.5px] leading-relaxed text-ph-gray-700">
        {children}
        {tools.length > 0 && (
          <div className="mt-2 flex flex-wrap items-center gap-1 border-t border-dotted border-ph-gray-200 pt-1.5">
            <span className="text-[9px] uppercase tracking-wide font-semibold text-ph-gray-400">
              Sources
            </span>
            {tools.map((t) => (
              <Fragment key={t}>
                <span className="rounded-full bg-ph-primary-soft px-1.5 py-0.5 text-[9.5px] font-semibold text-ph-primary">
                  {t}
                </span>
              </Fragment>
            ))}
          </div>
        )}
      </div>
    </div>
  );
}

function Avatar({ kind }: { kind: "ai" | "user" }) {
  return (
    <span
      className={cn(
        "grid h-6 w-6 shrink-0 place-items-center rounded-md text-[10px] font-bold",
        kind === "user" ? "bg-ph-gray-200 text-ph-gray-700" : "bg-ph-primary text-white",
      )}
    >
      {kind === "user" ? "U" : "AI"}
    </span>
  );
}

function Dot({ delay }: { delay: number }) {
  return (
    <span
      className="h-1.5 w-1.5 animate-bounce rounded-full bg-ph-gray-400"
      style={{ animationDelay: `${delay}ms` }}
    />
  );
}
