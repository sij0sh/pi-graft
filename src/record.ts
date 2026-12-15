import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import type { GraftConfig, ModelConfig } from "./config.ts";
import {
  type CompletionInterface,
  clampUsage,
  type ExtractResult,
  type ExtractUsage,
  extractState,
} from "./extract.ts";
import type { GitRunner } from "./git.ts";
import { hasUnresolvedToolCalls, uncoveredWindow } from "./lineage.ts";
import { isContextStale, safe } from "./normalize.ts";
import { buildRefIndex, ENTRY_CUSTOM_TYPE, findLatestEntry, type GraftEntry, type StoredGraftEntry } from "./schema.ts";

export type RecordReason = "manual" | "splice" | "compact" | "idle" | "mid_session" | "shutdown";

export type RecordOutcome =
  | { status: "appended"; entry: GraftEntry; usage?: ExtractUsage; coldRisk?: boolean }
  | { status: "skipped"; reason: string; error?: string };

export function cacheRatio(usage: ExtractUsage | undefined): string {
  if (!usage) return "cache n/a";
  const total = usage.input + usage.cacheRead + usage.cacheWrite;
  return total > 0 ? `cache ${Math.round((usage.cacheRead / total) * 100)}%` : "cache n/a";
}

/**
 * Record step (extract → append).
 * `index.ts` owns session state transitions and event wiring; this module
 * owns the extraction runs against a shared `RecordState`.
 */

export interface RecordState {
  extractInFlight: Promise<RecordOutcome> | null;
  extractAbort: AbortController | null;
  lastFailedLeafId: string | null;
  /** Highest mid-session band (percent floor) already recorded. */
  recordedMidBand: number;
}

export function createRecordState(): RecordState {
  return {
    extractInFlight: null,
    extractAbort: null,
    lastFailedLeafId: null,
    recordedMidBand: 0,
  };
}

export function resetRecordState(state: RecordState): void {
  state.extractAbort?.abort();
  state.extractAbort = null;
  state.extractInFlight = null;
  state.lastFailedLeafId = null;
  state.recordedMidBand = 0;
}

/** Floor of the 10-point usage band `percent` falls in. */
export function midBand(percent: number): number {
  return Math.floor(percent / 10) * 10;
}

function abortedPromise(signal: AbortSignal): Promise<void> {
  if (signal.aborted) return Promise.resolve();
  return new Promise((resolve) => signal.addEventListener("abort", () => resolve(), { once: true }));
}

/** True when `model` is not the live session model (no shared KV prefix). */
export function differsFromSession(
  ctx: Pick<ExtensionContext, "model">,
  model: { provider: string; id: string },
): boolean {
  const session = safe(() => ctx.model);
  return !session || session.provider !== model.provider || session.id !== model.id;
}

/** Configured role model in the live registry; `undefined` = not found (fail loud, never bill the session model). */
export function findConfiguredModel(ctx: ExtensionContext, role: ModelConfig) {
  return safe(() => ctx.modelRegistry.find(role.provider, role.id));
}

/** Opt-in payload dumps for cache-parity debugging (`PI_GRAFT_DEBUG_DIR`). */
export function debugDump(kind: string, payload: unknown): void {
  const dir = process.env.PI_GRAFT_DEBUG_DIR;
  if (!dir) return;
  try {
    mkdirSync(dir, { recursive: true });
    writeFileSync(join(dir, `${Date.now()}-${process.pid}-${kind}.json`), JSON.stringify(payload, null, 1));
  } catch {
    // debug only
  }
}

export interface RecordEnv {
  pi: ExtensionAPI;
  state: RecordState;
  getConfig(ctx: ExtensionContext): Promise<GraftConfig>;
  notify(ctx: ExtensionContext, text: string, level: "info" | "warning" | "error"): void;
  inheritedEntry(ctx: ExtensionContext): Promise<StoredGraftEntry | undefined>;
  /** Session generation counter; a run started under an older generation is stale. */
  getGeneration(): number;
  wireSnapshot(): unknown[] | undefined;
  resolveCompletion(ctx: ExtensionContext): CompletionInterface;
  gitRunner?: GitRunner;
  /** Invalid-config warning already reported once per session. */
  configErrorReported(): boolean;
  markConfigErrorReported(): void;
}

export function createRecordRunner(env: RecordEnv) {
  const { pi, state, getConfig, notify, inheritedEntry } = env;

  const runRecord = async (
    ctx: ExtensionContext,
    reason: RecordReason,
    opts: { force?: boolean; signal?: AbortSignal; budgetMs?: number } = {},
  ): Promise<RecordOutcome> => {
    const manual = reason !== "idle" && reason !== "mid_session";
    let config: GraftConfig;
    try {
      config = await getConfig(ctx);
    } catch (error) {
      if (manual || !env.configErrorReported()) {
        env.markConfigErrorReported();
        notify(ctx, `pi-graft: invalid config (${error instanceof Error ? error.message : String(error)})`, "warning");
      }
      return { status: "skipped", reason: "invalid_config" };
    }
    if (!config.extract.enabled) return { status: "skipped", reason: "disabled" };

    // The budget covers waiting on an in-flight extraction plus this one.
    const budget = opts.budgetMs ? AbortSignal.timeout(opts.budgetMs) : undefined;
    while (state.extractInFlight) {
      if (!manual) return { status: "skipped", reason: "in_flight" };
      const pending = state.extractInFlight;
      // Budgeted (shutdown): this record supersedes the background one.
      if (budget) state.extractAbort?.abort();
      const settled = pending.catch(() => undefined);
      await (budget ? Promise.race([settled, abortedPromise(budget)]) : settled);
      if (budget?.aborted) return { status: "skipped", reason: "budget_exceeded" };
      if (state.extractInFlight === pending) break;
    }
    if (safe(() => isContextStale(ctx)) !== false) return { status: "skipped", reason: "stale_context" };

    const branch = ctx.sessionManager.getBranch();
    if (hasUnresolvedToolCalls(branch)) return { status: "skipped", reason: "tool_in_flight" };
    const latestOnBranch = findLatestEntry(branch);
    const previous = latestOnBranch ?? (await inheritedEntry(ctx));
    let window = uncoveredWindow(branch, latestOnBranch);
    if (!window.coverageEndId) {
      if (!opts.force) return { status: "skipped", reason: "up_to_date" };
      window = uncoveredWindow(branch, undefined);
      if (!window.coverageEndId) return { status: "skipped", reason: "empty_session" };
    }
    if (!manual && state.lastFailedLeafId === window.coverageEndId) {
      return { status: "skipped", reason: "backoff_same_leaf" };
    }
    if (safe(() => isContextStale(ctx)) !== false) return { status: "skipped", reason: "stale_context" };

    const runGeneration = env.getGeneration();
    const sessionId = ctx.sessionManager.getSessionId();
    const abort = new AbortController();
    state.extractAbort = abort;
    const signals = [abort.signal];
    if (opts.signal) signals.push(opts.signal);
    if (budget) signals.push(budget);

    const sessionThinking = ctx.thinkingLevel ?? safe(() => pi.getThinkingLevel());
    const role = config.extract.model;
    const target = role ? findConfiguredModel(ctx, role) : ctx.model;
    const crossModel = Boolean(role && target && differsFromSession(ctx, target));

    const task = (async (): Promise<RecordOutcome> => {
      let result: ExtractResult;
      if (role && !target) {
        result = { status: "failed", error: `model_not_found (${role.provider}/${role.id}, configured)` };
      } else
        try {
          const settings = safe(() => pi.getSettings()) as { thinkingBudgets?: unknown } | undefined;
          const usage = safe(() => ctx.getContextUsage()) ?? undefined;
          result = await extractState({
            cwd: ctx.cwd,
            model: target,
            thinkingLevel: role?.thinkingLevel ?? sessionThinking,
            sessionId,
            crossModel,
            projection: ctx.sessionManager.buildSessionProjection().messages,
            snapshot: env.wireSnapshot() as never,
            previous,
            window,
            usage: crossModel && target ? clampUsage(usage, target) : usage,
            config: config.extract,
            completion: env.resolveCompletion(ctx),
            thinkingBudgets: settings?.thinkingBudgets as never,
            gitRunner: env.gitRunner,
            signal: AbortSignal.any(signals),
            force: opts.force,
            refIndex: buildRefIndex(branch),
            ...(process.env.PI_GRAFT_DEBUG_DIR ? { onPayload: (p: unknown) => debugDump("extract", p) } : {}),
          });
        } catch (error) {
          result = { status: "failed", error: error instanceof Error ? error.message : String(error) };
        }
      if (process.env.PI_GRAFT_DEBUG) {
        console.error(
          `[pi-graft] extract ${JSON.stringify({ reason, status: result.status, usage: result.usage, coldRisk: result.coldRisk, refs: result.refs, error: result.error })}`,
        );
      }
      if (result.status !== "appended" || !result.entry) {
        if (result.status === "failed") state.lastFailedLeafId = window.coverageEndId;
        if (result.status === "failed" && manual)
          notify(ctx, `pi-graft: extraction failed (${result.error})`, "warning");
        return { status: "skipped", reason: result.status, error: result.error };
      }
      // The session may have moved on while the model replied.
      if (abort.signal.aborted || runGeneration !== env.getGeneration() || safe(() => isContextStale(ctx)) !== false) {
        return { status: "skipped", reason: "stale_context" };
      }
      if (ctx.sessionManager.getSessionId() !== sessionId) return { status: "skipped", reason: "stale_context" };
      if (!ctx.sessionManager.getBranch().some((e) => e.id === result.entry!.coverage_end_id)) {
        return { status: "skipped", reason: "branch_moved" };
      }
      pi.appendEntry(ENTRY_CUSTOM_TYPE, result.entry);
      state.lastFailedLeafId = null;
      const percent = safe(() => ctx.getContextUsage())?.percent;
      if (typeof percent === "number") state.recordedMidBand = Math.max(state.recordedMidBand, midBand(percent));
      if (config.extract.notifyOnExtract && !manual) {
        notify(ctx, `pi-graft: recorded (${reason}; ${cacheRatio(result.usage)})`, "info");
      }
      if (result.coldRisk && !crossModel)
        notify(ctx, "pi-graft: extraction prefix could not be anchored (cache:cold-risk)", "warning");
      return { status: "appended", entry: result.entry, usage: result.usage, coldRisk: result.coldRisk };
    })();

    state.extractInFlight = task;
    try {
      return await task;
    } finally {
      if (state.extractInFlight === task) {
        state.extractInFlight = null;
        state.extractAbort = null;
      }
    }
  };

  return { runRecord };
}
