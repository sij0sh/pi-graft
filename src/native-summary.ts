import type { Api, Model } from "@earendil-works/pi-ai";
import { generateSummaryWithUsage, type SessionEntry } from "@earendil-works/pi-coding-agent";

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
  `Keep the whole summary under ~${maxTokens} tokens. Preserve exactly, with their specifics: causes of bugs/incidents ` +
  `(ids, counts), rationale and thresholds behind decisions, decisions about files not currently being edited, ` +
  `every file the session changed, and every test/verification command with its result (e.g. "npm test → 62/62").`;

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
    return clipSummary(text, req.maxTokens);
  };
}

/**
 * Input span for the summary: message entries after the latest compaction
 * (its summary rides as `previousSummary`), minus the last `dropTail`
 * messages that the fork replays verbatim.
 */
export function nativeSummaryInput(
  branch: readonly SessionEntry[],
  dropTail: number,
): { messages: SummaryMessages; previousSummary?: string } {
  let start = 0;
  let previousSummary: string | undefined;
  for (let i = branch.length - 1; i >= 0; i -= 1) {
    const e = branch[i]!;
    if (e.type !== "compaction") continue;
    const c = e as { firstKeptEntryId?: string; summary?: string };
    const kept = c.firstKeptEntryId ? branch.findIndex((x) => x.id === c.firstKeptEntryId) : -1;
    start = kept >= 0 ? kept : i + 1;
    if (typeof c.summary === "string" && c.summary.trim()) previousSummary = c.summary;
    break;
  }
  const msgs = branch
    .slice(start)
    .filter((e) => e.type === "message")
    .map((e) => (e as { message: unknown }).message);
  const kept = dropTail > 0 ? msgs.slice(0, Math.max(0, msgs.length - dropTail)) : msgs;
  return { messages: kept as SummaryMessages, ...(previousSummary ? { previousSummary } : {}) };
}
