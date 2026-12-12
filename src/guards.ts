/**
 * Pure, testable auto-trigger guards. All Pi SDK access stays in index.ts;
 * this module decides only, so the anti-loop state machine is unit-covered.
 */

export type TriggerKind = "manual" | "idle" | "shutdown" | "mid_session";

/** Per-trigger overrides; unset fields fall back to the flat thresholds. */
export interface TriggerGate {
  enabled?: boolean;
  thresholdPercent?: number;
  /** Absolute token floor, ANDed with the percent threshold. */
  minimumTokens?: number;
  minRoundsSinceFork?: number;
}

export interface TriggerThresholds {
  /** Idle + shutdown fallback threshold. */
  idleThresholdPercent: number;
  midSessionThresholdPercent: number;
  minRoundsSinceFork: number;
  shrinkageRatio: number;
  suppressedBypassTokens: number;
  onIdle?: TriggerGate;
  onShutdown?: TriggerGate;
  onMidSession?: TriggerGate;
}

function gateFor(kind: TriggerKind, t: TriggerThresholds): TriggerGate | undefined {
  if (kind === "idle") return t.onIdle;
  if (kind === "shutdown") return t.onShutdown;
  if (kind === "mid_session") return t.onMidSession;
  return undefined;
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
  const gate = gateFor(kind, thresholds);
  if (gate?.enabled === false) return { fire: false, reason: "trigger_disabled" };
  if (kind !== "manual" && snap.failedAtLeafId === snap.leafId) {
    return { fire: false, reason: "backoff_same_leaf" };
  }
  if (kind !== "manual" && snap.newRoundsSinceFork < (gate?.minRoundsSinceFork ?? thresholds.minRoundsSinceFork)) {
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
  if (kind === "manual") return { fire: true, reason: "gates_passed" };
  const flat = kind === "mid_session" ? thresholds.midSessionThresholdPercent : thresholds.idleThresholdPercent;
  const percent = gate?.thresholdPercent ?? flat;
  if (snap.percent === null || snap.percent < percent) {
    return { fire: false, reason: `below_${kind}_threshold` };
  }
  const floor = gate?.minimumTokens ?? 0;
  if (floor > 0 && (snap.tokens === null || snap.tokens < floor)) {
    return { fire: false, reason: "below_minimum_tokens" };
  }
  return { fire: true, reason: "gates_passed" };
}

/** Post-compile net-shrinkage gate: the fork must earn its switch. */
export function passesShrinkage(currentTokens: number | null, compiledTokens: number, ratio: number): boolean {
  if (currentTokens === null || currentTokens <= 0) return true;
  return compiledTokens < currentTokens * ratio;
}

/** Cap on the system-prompt + tool-schema overhead inferred from (provider tokens - approx tokens). */
export const MAX_SYSTEM_OVERHEAD_TOKENS = 25_000;

/**
 * Shrink gate on one clock: provider `currentTokens` include system prompt +
 * tool schemas that retcon's `approxTokens` omit. Compare the parent's active
 * span (retcon clock) + that overhead against the fork + the same overhead.
 * Falls back to the raw gate when the parent span is unknown.
 */
export function passesAlignedShrinkage(
  currentTokens: number | null,
  parentApproxTokens: number | undefined,
  compiledTokens: number,
  ratio: number,
): boolean {
  if (parentApproxTokens === undefined || parentApproxTokens <= 0) {
    return passesShrinkage(currentTokens, compiledTokens, ratio);
  }
  const overhead =
    currentTokens !== null ? Math.max(0, Math.min(MAX_SYSTEM_OVERHEAD_TOKENS, currentTokens - parentApproxTokens)) : 0;
  return passesShrinkage(parentApproxTokens + overhead, compiledTokens + overhead, ratio);
}

/** Token floor that lifts a prior no-shrinkage suppression. */
export function nextSuppressionFloor(currentTokens: number, bypassTokens: number): number {
  return currentTokens + bypassTokens;
}
