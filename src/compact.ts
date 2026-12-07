import type {
  ExtensionContext,
  SessionBeforeCompactEvent,
  SessionBeforeCompactResult,
} from "@earendil-works/pi-coding-agent";
import type { SpliceConfig } from "./config.ts";
import { loadLineageEntries, type LineageEntries } from "./lineage.ts";
import { reduceGraftEntries, type ReducedGraft } from "./schema.ts";
import { renderLedgerSummary } from "./render.ts";

/**
 * `session_before_compact` takeover: replaces Pi's LLM summarizer with a
 * deterministic summary rendered from the `pi-graft.v1` ledger. When the
 * ledger is behind (and this is not an overflow), one cache-warm extraction
 * refreshes it first; overflow never makes an LLM call.
 * Pi keeps its own cut point (`firstKeptEntryId`), so the recent verbatim
 * span survives exactly as with native compaction. Returns `undefined` to
 * defer to native compaction when the ledger has nothing useful.
 */

export const COMPACTION_PRODUCER = "pi-graft";

export interface LedgerCompactionDetails {
  producer: typeof COMPACTION_PRODUCER;
  coverage_end_id: string | null;
  uncovered_rounds: number;
  reason: SessionBeforeCompactEvent["reason"];
}

export function isEmptyReduced(reduced: ReducedGraft): boolean {
  const rs = reduced.rolling_state;
  return (
    !rs.goal.trim() &&
    !rs.next_step.trim() &&
    rs.completed.length === 0 &&
    rs.in_progress.length === 0 &&
    rs.open_issues.length === 0 &&
    reduced.decisions.length === 0 &&
    reduced.invariants.length === 0 &&
    reduced.pitfalls.length === 0 &&
    reduced.dead_ends.length === 0
  );
}

export function buildLedgerCompaction(
  event: Pick<SessionBeforeCompactEvent, "preparation" | "branchEntries" | "customInstructions" | "reason">,
  sessionFile: string | undefined,
  config: Pick<SpliceConfig, "compactTakeover" | "compactMaxUncoveredRounds" | "maxLineageDepth">,
  /** Lineage already loaded for `event.branchEntries` (skips a second S1..Sn parse). */
  preloaded?: LineageEntries,
): SessionBeforeCompactResult | undefined {
  if (config.compactTakeover !== "ledger") return undefined;
  const loaded =
    preloaded ??
    loadLineageEntries(sessionFile, event.branchEntries, {
      maxLineageDepth: config.maxLineageDepth,
    });
  if (loaded.entries.length === 0) return undefined;
  const reduced = reduceGraftEntries(loaded.entries.map((e) => e.data));
  if (isEmptyReduced(reduced)) return undefined;

  // Stale ledger: native summarizer sees more than we do. Overflow recovery
  // still takes the ledger path (no LLM call that could itself overflow).
  const stale = loaded.uncoveredRounds > config.compactMaxUncoveredRounds;
  if (stale && event.reason !== "overflow") return undefined;

  const { preparation } = event;
  const summary = renderLedgerSummary(reduced, {
    focus: event.customInstructions,
    fileOps: preparation.fileOps,
    uncoveredRounds: loaded.uncoveredRounds,
  });
  const details: LedgerCompactionDetails = {
    producer: COMPACTION_PRODUCER,
    coverage_end_id: loaded.lastCoverageEndId,
    uncovered_rounds: loaded.uncoveredRounds,
    reason: event.reason,
  };
  return {
    compaction: {
      summary,
      firstKeptEntryId: preparation.firstKeptEntryId,
      tokensBefore: preparation.tokensBefore,
      details,
    },
  };
}

/** Event-handler wrapper: never throws; any failure defers to native compaction. */
export async function handleBeforeCompact(
  event: SessionBeforeCompactEvent,
  ctx: ExtensionContext,
  loadConfig: () => Promise<SpliceConfig>,
  /** Cache-warm ledger refresh (record step); resolves once any entry is appended. */
  refresh?: (signal: AbortSignal | undefined) => Promise<unknown>,
): Promise<SessionBeforeCompactResult | undefined> {
  try {
    if (event.signal?.aborted) return undefined;
    const config = await loadConfig();
    if (!config.enabled || config.compactTakeover !== "ledger" || event.signal?.aborted) return undefined;
    const sessionFile = ctx.sessionManager.getSessionFile?.();
    let current = event;
    let preloaded: LineageEntries | undefined;
    if (refresh && event.reason !== "overflow") {
      const before = loadLineageEntries(sessionFile, event.branchEntries, { maxLineageDepth: config.maxLineageDepth });
      if (before.uncoveredRounds > 0) {
        await refresh(event.signal);
        if (event.signal?.aborted) return undefined;
        current = { ...event, branchEntries: ctx.sessionManager.getBranch() };
      } else {
        preloaded = before;
      }
    }
    const result = buildLedgerCompaction(current, sessionFile, config, preloaded);
    if (result && !event.signal?.aborted) {
      try {
        ctx.ui.notify(`pi-graft: ledger compaction (${event.reason})`, "info");
      } catch {
        // notify is best-effort
      }
    }
    return event.signal?.aborted ? undefined : result;
  } catch {
    return undefined;
  }
}
