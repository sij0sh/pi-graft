import type {
  ExtensionContext,
  SessionBeforeCompactEvent,
  SessionBeforeCompactResult,
} from "@earendil-works/pi-coding-agent";
import type { SpliceConfig } from "./config.ts";
import { loadLineageEntries } from "./lineage.ts";
import { renderCheckpoint } from "./render.ts";
import { isEmptyReduced, reduceGraftEntries } from "./schema.ts";

/**
 * `session_before_compact` zero-LLM overflow shim: returns a deterministic
 * summary rendered from the latest saved background checkpoint (`renderCheckpoint`).
 * Makes zero LLM calls; returns `undefined` when the ledger is empty or stale
 * (non-overflow) so Pi's native compactor handles cold-start edge cases.
 */

export const COMPACTION_PRODUCER = "pi-graft";

export function buildLedgerCompaction(
  event: Pick<SessionBeforeCompactEvent, "preparation" | "branchEntries" | "customInstructions" | "reason">,
  sessionFile: string | undefined,
  config: Pick<SpliceConfig, "maxLineageDepth" | "compactMaxUncoveredRounds">,
): SessionBeforeCompactResult | undefined {
  const loaded = loadLineageEntries(sessionFile, event.branchEntries, {
    maxLineageDepth: config.maxLineageDepth,
  });
  if (loaded.entries.length === 0) return undefined;
  const reduced = reduceGraftEntries(loaded.entries.map((e) => e.data));
  if (isEmptyReduced(reduced)) return undefined;
  if (loaded.uncoveredRounds > config.compactMaxUncoveredRounds && event.reason !== "overflow") return undefined;

  return {
    compaction: {
      summary: renderCheckpoint(reduced, "compact", {
        focus: event.customInstructions,
        uncoveredRounds: loaded.uncoveredRounds,
      }),
      firstKeptEntryId: event.preparation.firstKeptEntryId,
      tokensBefore: event.preparation.tokensBefore,
      details: {
        producer: COMPACTION_PRODUCER,
        coverage_end_id: loaded.lastCoverageEndId,
        uncovered_rounds: loaded.uncoveredRounds,
        reason: event.reason,
      },
    },
  };
}

/** Event-handler wrapper: never throws; any failure defers to native compaction. */
export async function handleBeforeCompact(
  event: SessionBeforeCompactEvent,
  ctx: ExtensionContext,
  loadConfig: () => Promise<SpliceConfig>,
): Promise<SessionBeforeCompactResult | undefined> {
  try {
    if (event.signal?.aborted) return undefined;
    const config = await loadConfig();
    if (!config.enabled || event.signal?.aborted) return undefined;
    const result = buildLedgerCompaction(event, ctx.sessionManager.getSessionFile?.(), config);
    if (result && !event.signal?.aborted) {
      try {
        ctx.ui.notify(`pi-graft: checkpoint compaction (${event.reason})`, "info");
      } catch {
        // notify is best-effort
      }
    }
    return event.signal?.aborted ? undefined : result;
  } catch {
    return undefined;
  }
}
