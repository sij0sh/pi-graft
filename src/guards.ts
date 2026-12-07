/**
 * Pure, testable auto-trigger guards. All Pi SDK access stays in index.ts;
 * this module decides only, so the anti-loop state machine is unit-covered.
 */

export type TriggerKind = "manual" | "idle" | "shutdown" | "mid_session";

export interface TriggerThresholds {
  idleThresholdPercent: number;
  midSessionThresholdPercent: number;
  minRoundsSinceFork: number;
  shrinkageRatio: number;
  suppressedBypassTokens: number;
}

export interface TriggerSnapshot {
  percent: number | null;
  tokens: number | null;
  newRoundsSinceFork: number;
  suppressedUntilTokens?: number;
  leafId: string;
  failedAtLeafId?: string;
}

export interface TriggerDecision {
  fire: boolean;
  reason: string;
}

/** Pre-compile gates: fresh-fork immunity, per-leaf backoff, suppression window. */
export function checkPreconditions(
  kind: TriggerKind,
  snap: TriggerSnapshot,
  thresholds: TriggerThresholds,
): TriggerDecision {
  if (kind !== "manual" && snap.failedAtLeafId === snap.leafId) {
    return { fire: false, reason: "backoff_same_leaf" };
  }
  if (kind !== "manual" && snap.newRoundsSinceFork < thresholds.minRoundsSinceFork) {
    return { fire: false, reason: "fresh_fork_immunity" };
  }
  if (
    kind !== "manual" &&
    snap.suppressedUntilTokens !== undefined &&
    snap.tokens !== null &&
    snap.tokens < snap.suppressedUntilTokens
  ) {
    return { fire: false, reason: "suppressed_no_shrinkage" };
  }
  if (kind === "idle" || kind === "shutdown") {
    if (snap.percent === null || snap.percent < thresholds.idleThresholdPercent) {
      return { fire: false, reason: "below_idle_threshold" };
    }
  }
  if (kind === "mid_session") {
    if (snap.percent === null || snap.percent < thresholds.midSessionThresholdPercent) {
      return { fire: false, reason: "below_mid_session_threshold" };
    }
  }
  return { fire: true, reason: "gates_passed" };
}

/** Post-compile net-shrinkage gate: the fork must earn its switch. */
export function passesShrinkage(
  currentTokens: number | null,
  compiledTokens: number,
  ratio: number,
): boolean {
  if (currentTokens === null || currentTokens <= 0) return true;
  return compiledTokens < currentTokens * ratio;
}

/** Token floor that lifts a prior no-shrinkage suppression. */
export function nextSuppressionFloor(currentTokens: number, bypassTokens: number): number {
  return currentTokens + bypassTokens;
}
