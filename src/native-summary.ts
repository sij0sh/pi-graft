import type { Api, Model } from "@earendil-works/pi-ai";
import { generateSummaryWithUsage, type SessionEntry } from "@earendil-works/pi-coding-agent";
import type { NativeSummaryMode } from "./config.ts";
import { findSeedEndIndex } from "./schema.ts";

/**
 * Pi native compaction summary for the fork brief (`Earlier context:`).
 * Same summarizer and prompt Pi's `/compact` uses (bench: PC 91% early-detail
 * recall vs 63% for the ledger-only brief), run over the parent's live span
 * minus the tail that is spliced verbatim anyway.
 */

type SummaryMessages = Parameters<typeof generateSummaryWithUsage>[0];
type StreamFn = NonNullable<Parameters<typeof generateSummaryWithUsage>[9]>;

export interface NativeSummaryRequest {
  messages: SummaryMessages;
  previousSummary?: string;
  /** Output cap (tokens); the text is clipped at ~4 chars/token. */
  maxTokens: number;
  signal?: AbortSignal;
}

export interface NativeSummaryResult {
  text: string;
  /** Characters before clipping. */
  rawChars: number;
  clipped: boolean;
}

export type NativeSummarizer = (req: NativeSummaryRequest) => Promise<NativeSummaryResult>;

const FOCUS = (maxTokens: number): string =>
  `Keep the whole summary under ~${Math.floor(maxTokens * 0.8)} tokens. Preserve the opening brief, goals, constraints, and all specifics: ` +
  `causes of bugs/incidents (ids, counts), rationale and numeric thresholds behind decisions, decisions about files not ` +
  `currently being edited, every file the session changed, and every test/verification command with its result (e.g. "npm test → 62/62"). ` +
  `Do not number or label decisions (no D1/D2 ids); state each decision with its rationale.`;

const DECISION_LABEL =
  /^(\s*(?:[-*+]|\d+\.|#{1,6})\s+)(\*\*)?D\d+(\*\*)?(?:\s*\([a-z ]{1,20}\))?(\*\*)?\s*[:.—–-]\s+/gm;

/** Strips summarizer-invented decision ids (`- **D4** (new): `, `### D4: `): the ledger alone owns D# ids. */
export function stripDecisionIds(text: string): string {
  // `**D4: text**`: bold opened before the id and not closed in the label → keep it open.
  return text.replace(DECISION_LABEL, (_m, prefix: string, open?: string, close1?: string, close2?: string) =>
    open && !close1 && !close2 ? `${prefix}**` : prefix,
  );
}

/** Clips at ~4 chars/token on a line boundary. */
export function clipSummary(text: string, maxTokens: number): NativeSummaryResult {
  const trimmed = text.trim();
  const maxChars = Math.max(200, maxTokens * 4);
  if (trimmed.length <= maxChars) return { text: trimmed, rawChars: trimmed.length, clipped: false };
  const cut = trimmed.slice(0, maxChars);
  const nl = cut.lastIndexOf("\n");
  return {
    text: `${(nl > maxChars / 2 ? cut.slice(0, nl) : cut).trimEnd()}\n…`,
    rawChars: trimmed.length,
    clipped: true,
  };
}

export interface NativeSummarizerDeps {
  model: Model<Api>;
  /** Auth-aware stream (`modelRegistry.streamSimple`). */
  streamSimple: StreamFn;
  thinkingLevel?: string;
}

export function createNativeSummarizer(deps: NativeSummarizerDeps): NativeSummarizer {
  return async (req) => {
    const thinking = deps.thinkingLevel && deps.thinkingLevel !== "off" ? deps.thinkingLevel : undefined;
    const { text } = await generateSummaryWithUsage(
      req.messages,
      deps.model,
      undefined,
      undefined,
      undefined,
      req.signal,
      FOCUS(req.maxTokens),
      req.previousSummary,
      thinking as never,
      deps.streamSimple,
    );
    if (!text.trim()) throw new Error("native summary was empty");
    return clipSummary(stripDecisionIds(text), req.maxTokens);
  };
}

type TailMessageKey = { role?: unknown; timestamp?: unknown; toolCallId?: unknown; content?: unknown };

function assistantFingerprint(content: unknown): string | undefined {
  if (!Array.isArray(content)) return undefined;
  const parts: string[] = [];
  for (const b of content as Array<Record<string, unknown>>) {
    if (b?.type === "text" && typeof b.text === "string" && b.text) parts.push(`t:${b.text}`);
    else if (b?.type === "toolCall" && typeof b.id === "string") parts.push(`c:${b.id}`);
  }
  return parts.length > 0 ? parts.join("|") : undefined;
}

function sameTailMessage(a: TailMessageKey, b: TailMessageKey): boolean {
  if (a.role !== b.role) return false;
  if (a.role === "toolResult" && (a.toolCallId !== undefined || b.toolCallId !== undefined)) {
    return a.toolCallId === b.toolCallId;
  }
  if (a.timestamp === undefined || a.timestamp !== b.timestamp) return false;
  // Distinguish retcon's synthetic bridgeUser from a real user turn even when timestamps collide.
  if (a.role === "user" && a.content !== undefined && b.content !== undefined) {
    return JSON.stringify(a.content) === JSON.stringify(b.content);
  }
  // Distinguish retcon's synthetic closing assistant turn and different steps when timestamps collide.
  if (a.role === "assistant") {
    const fa = assistantFingerprint(a.content);
    const fb = assistantFingerprint(b.content);
    if (fa !== undefined && fb !== undefined) return fa === fb;
  }
  return true;
}

/**
 * How many trailing messages of `rawTail` actually survived `retcon.prepareTail`.
 * Walks backwards from the end of `rawTail` to find the earliest real message
 * present in `preparedTail` (ignoring synthetic bridge/closing turns), so the
 * native summary covers everything trimmed away with zero gap.
 */
export function survivingTailDropCount(
  rawTail: readonly TailMessageKey[],
  preparedTail: readonly TailMessageKey[],
): number {
  if (rawTail.length === 0 || preparedTail.length === 0) return 0;
  let cursor = rawTail.length - 1;
  let earliest = -1;
  for (let j = preparedTail.length - 1; j >= 0 && cursor >= 0; j -= 1) {
    const kept = preparedTail[j]!;
    for (let i = cursor; i >= 0; i -= 1) {
      if (sameTailMessage(rawTail[i]!, kept)) {
        earliest = i;
        cursor = i - 1;
        break;
      }
    }
  }
  if (earliest >= 0) return rawTail.length - earliest;
  return Math.min(rawTail.length, preparedTail.length);
}

function messageRole(msg: unknown): string | undefined {
  return msg && typeof msg === "object" && typeof (msg as { role?: unknown }).role === "string"
    ? (msg as { role: string }).role
    : undefined;
}

function messageText(msg: unknown): string {
  if (!msg || typeof msg !== "object") return "";
  const content = (msg as { content?: unknown }).content;
  if (typeof content === "string") return content;
  if (!Array.isArray(content)) return "";
  return content
    .filter(
      (b): b is { type: "text"; text: string } =>
        Boolean(b) &&
        typeof b === "object" &&
        (b as { type?: unknown }).type === "text" &&
        typeof (b as { text?: unknown }).text === "string",
    )
    .map((b) => b.text)
    .join("\n");
}

function hasSeedEntry(entries: readonly SessionEntry[]): boolean {
  return findSeedEndIndex(entries as never) > 0;
}

/** Span after the latest compaction: start index, plus its summary as `previousSummary` when present. */
export function activeCompactionSpan(branch: readonly SessionEntry[]): {
  start: number;
  previousSummary?: string;
} {
  for (let i = branch.length - 1; i >= 0; i -= 1) {
    const e = branch[i]!;
    if (e.type !== "compaction") continue;
    const c = e as { firstKeptEntryId?: string; summary?: string };
    const kept = c.firstKeptEntryId ? branch.findIndex((x) => x.id === c.firstKeptEntryId) : -1;
    return {
      start: kept >= 0 ? kept : i + 1,
      ...(typeof c.summary === "string" && c.summary.trim() ? { previousSummary: c.summary } : {}),
    };
  }
  return { start: 0 };
}

export interface NativeSummaryInput {
  mode: NativeSummaryMode;
  maxTokens: number;
  /** Uncovered rounds past the last ledger entry that make the ledger stale. */
  staleRounds: number;
  /** Absent: no model to summarize with (mode then has no effect). */
  summarize?: NativeSummarizer;
  signal?: AbortSignal;
}

export interface NativeSummaryOutcome {
  reason: "always" | "empty_ledger" | "stale_ledger";
  status: "ok" | "failed" | "unavailable";
  chars?: number;
  rawChars?: number;
  clipped?: boolean;
  error?: string;
}

/** Why (if at all) this fork wants a native summary. */
export function nativeSummaryReason(
  mode: NativeSummaryMode,
  ledger: { entries: number; empty: boolean; uncoveredRounds: number },
  staleRounds: number,
): NativeSummaryOutcome["reason"] | undefined {
  if (mode === "off") return undefined;
  if (mode === "always") return "always";
  if (ledger.entries === 0 || ledger.empty) return "empty_ledger";
  if (ledger.uncoveredRounds > staleRounds) return "stale_ledger";
  return undefined;
}

/**
 * Input span for the summary: message entries after the latest compaction
 * (its summary rides as `previousSummary`), minus the last `dropTail`
 * messages that the fork replays verbatim.
 *
 * On a forked session without a subsequent compaction, Turn 1's opening brief
 * is promoted into `previousSummary` (activating Pi's update-summary prompt)
 * and retcon's synthetic orientation reads before the next user turn are skipped.
 */
export function nativeSummaryInput(
  branch: readonly SessionEntry[],
  dropTail: number,
): { messages: SummaryMessages; previousSummary?: string } {
  const { start, previousSummary } = activeCompactionSpan(branch);
  const slice = branch.slice(start);
  const msgs = slice.filter((e) => e.type === "message").map((e) => (e as { message: unknown }).message);

  if (!previousSummary && hasSeedEntry(slice) && msgs.length > 0 && messageRole(msgs[0]) === "user") {
    const openingBrief = messageText(msgs[0]).trim();
    let nextUserIdx = -1;
    for (let i = 1; i < msgs.length; i += 1) {
      if (messageRole(msgs[i]) === "user") {
        nextUserIdx = i;
        break;
      }
    }
    if (openingBrief && nextUserIdx > 0) {
      const liveMsgs = msgs.slice(nextUserIdx);
      const kept = dropTail > 0 ? liveMsgs.slice(0, Math.max(0, liveMsgs.length - dropTail)) : liveMsgs;
      if (kept.length > 0) {
        return { messages: kept as SummaryMessages, previousSummary: openingBrief };
      }
    }
  }

  const kept = dropTail > 0 ? msgs.slice(0, Math.max(0, msgs.length - dropTail)) : msgs;
  return { messages: kept as SummaryMessages, ...(previousSummary ? { previousSummary } : {}) };
}
