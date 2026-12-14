import { rmSync } from "node:fs";
import { SessionManager } from "@earendil-works/pi-coding-agent";
import type { compileSplicedFork, SpliceBuildInput, SpliceBuildResult } from "./assemble.ts";
import { passesAlignedShrinkage } from "./guards.ts";
import { lastMessageEntryId } from "./lineage.ts";
import {
  ENTRY_CUSTOM_TYPE,
  ENTRY_SCHEMA_VERSION,
  type GraftEntry,
  type ReducedGraft,
  SEED_PRODUCER,
} from "./schema.ts";

/**
 * Appends the ledger watermark (and session name) to a compiled fork so the
 * ledger's first delta window starts after the synthetic prefix + spliced
 * tail instead of re-annotating them as uncovered (and as human-authored).
 */
export function seedFork(
  forkPath: string,
  sessionDir: string,
  reduced: ReducedGraft,
  meta: { gitHead: string | null; dirtyFiles: string[]; sessionName?: string },
): void {
  const manager = SessionManager.open(forkPath, sessionDir);
  const coverageEndId = lastMessageEntryId(manager.getBranch());
  if (!coverageEndId) return;
  // Hints are consumed by this fork; never carried forward in the seed.
  const { recover_hints: _consumed, ...carried } = reduced;
  const seed: GraftEntry = {
    schema_version: ENTRY_SCHEMA_VERSION,
    coverage_start_id: null,
    coverage_end_id: coverageEndId,
    has_human_turn: false,
    git_head: meta.gitHead,
    dirty_files: meta.dirtyFiles,
    producer_model: SEED_PRODUCER,
    ...structuredClone(carried),
  };
  manager.appendCustomEntry(ENTRY_CUSTOM_TYPE, seed);
  const name = meta.sessionName?.trim();
  if (name) manager.appendSessionInfo(name);
}

export interface ForkGate {
  /** Ledger carries no usable state: only a native summary can justify the fork. */
  emptyLedger: boolean;
  /** A summarizer is available to run (pre-compile fail-closed check). */
  hasSummarizer: boolean;
  currentTokens: number | null;
  shrinkageRatio: number;
  /** Apply the aligned-shrinkage gate (automatic triggers only; manual always forks). */
  applyShrinkage: boolean;
}

export type ForkGateOutcome =
  | { result: SpliceBuildResult }
  | { skip: "empty_ledger" | "no_shrinkage"; result?: SpliceBuildResult };

/**
 * Shared post-compile gating for the in-process splice and the detached
 * shutdown worker: fail closed on an empty ledger without an ok native
 * summary, and on insufficient shrinkage. Skipped forks are removed here.
 */
export async function compileAndGateFork(
  input: SpliceBuildInput,
  gate: ForkGate,
  compile: typeof compileSplicedFork,
): Promise<ForkGateOutcome> {
  if (gate.emptyLedger && !gate.hasSummarizer) return { skip: "empty_ledger" };
  const result = await compile(input);
  if (gate.emptyLedger && result.nativeSummary?.status !== "ok") {
    rmSync(result.fork, { force: true });
    return { skip: "empty_ledger", result };
  }
  if (
    gate.applyShrinkage &&
    !passesAlignedShrinkage(gate.currentTokens, result.parentApproxTokens, result.approxTokens, gate.shrinkageRatio)
  ) {
    rmSync(result.fork, { force: true });
    return { skip: "no_shrinkage", result };
  }
  return { result };
}
