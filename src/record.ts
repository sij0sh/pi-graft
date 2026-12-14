import { mkdirSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import { cacheRatio, type RecordOutcome, type RecordReason } from "./commands.ts";
import { type GraftConfig, type ModelConfig, type ModelPair, resolveBackgroundModel } from "./config.ts";
import {
  type CompletionInterface,
  clampUsage,
  type ExtractResult,
  extractState,
  reconcileWireMessages,
} from "./extract.ts";
import type { GitRunner } from "./git.ts";
import { hasUnresolvedToolCalls, uncoveredWindow } from "./lineage.ts";
import { safe } from "./normalize.ts";
import { buildRefIndex, ENTRY_CUSTOM_TYPE, findLatestEntry, refIndexToRows, type StoredGraftEntry } from "./schema.ts";
import { isPidAlive } from "./sidecar.ts";
import type { WorkerExtractJob, WorkerJob } from "./spawn.ts";
import { isContextStale } from "./switch.ts";

/**
 * Record step (extract → append) plus detached-worker record freezing.
 * `index.ts` owns session state transitions and event wiring; this module
 * owns the extraction runs against a shared `RecordState`.
 */

export interface RecordState {
  extractInFlight: Promise<RecordOutcome> | null;
  extractAbort: AbortController | null;
  lastFailedLeafId: string | null;
  /** Highest mid-session band (percent floor) already recorded. */
  recordedMidBand: number;
  /** Last detached record worker: one at a time, never twice for one leaf. */
  recordWorker: { pid: number | undefined; leafId: string } | null;
  consecutiveWorkerFailures: number;
  workerFailureNotified: boolean;
}

export function createRecordState(): RecordState {
  return {
    extractInFlight: null,
    extractAbort: null,
    lastFailedLeafId: null,
    recordedMidBand: 0,
    recordWorker: null,
    consecutiveWorkerFailures: 0,
    workerFailureNotified: false,
  };
}

export function resetRecordState(state: RecordState): void {
  state.extractAbort?.abort();
  state.extractAbort = null;
  state.extractInFlight = null;
  state.lastFailedLeafId = null;
  state.recordWorker = null;
  state.consecutiveWorkerFailures = 0;
  state.workerFailureNotified = false;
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
  absorb(ctx: ExtensionContext): number;
  inheritedEntry(ctx: ExtensionContext): Promise<StoredGraftEntry | undefined>;
  /** Session generation counter; a run started under an older generation is stale. */
  getGeneration(): number;
  wireSnapshot(): unknown[] | undefined;
  resolveCompletion(ctx: ExtensionContext): CompletionInterface;
  gitRunner?: GitRunner;
  /** Detached worker launcher; `null`/absent keeps background records in-process. */
  spawnWorker?: ((job: WorkerJob) => number | undefined) | null;
  getPiDefaults(pi: ExtensionAPI): ModelPair | undefined;
  /** Invalid-config warning already reported once per session. */
  configErrorReported(): boolean;
  markConfigErrorReported(): void;
}

export function createRecordRunner(env: RecordEnv) {
  const { pi, state, getConfig, notify, absorb, inheritedEntry } = env;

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
    absorb(ctx);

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
    const role = resolveBackgroundModel(config.models, "extract");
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
          `[pi-graft] extract ${JSON.stringify({ reason, status: result.status, usage: result.usage, coldRisk: result.coldRisk, error: result.error })}`,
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

  // ---------------------------------------------------------------- detached worker jobs

  const noExtract = (config: GraftConfig, budgetMs: number): WorkerExtractJob => ({
    enabled: false,
    maxTokens: config.extract.maxTokens,
    wireMessages: [],
    coldRisk: false,
    coverageStartId: null,
    coverageEndId: null,
    rounds: 0,
    hasHumanTurn: false,
    budgetMs,
  });

  /** Freezes the extraction half of a job (same inputs as `runRecord`). */
  const freezeExtract = async (
    ctx: ExtensionContext,
    config: GraftConfig,
    budgetMs: number,
  ): Promise<WorkerExtractJob> => {
    const off = noExtract(config, budgetMs);
    const role = resolveBackgroundModel(config.models, "builder");
    const session = safe(() => ctx.model);
    if (!config.extract.enabled || (!session && !role)) return off;
    const branch = ctx.sessionManager.getBranch();
    if (hasUnresolvedToolCalls(branch)) return off;
    const latestOnBranch = findLatestEntry(branch);
    const window = uncoveredWindow(branch, latestOnBranch);
    if (!window.coverageEndId) return off;
    const previous = latestOnBranch ?? (await inheritedEntry(ctx));
    if (safe(() => isContextStale(ctx)) !== false) return off;
    const { messages, coldRisk } = reconcileWireMessages(
      env.wireSnapshot() as never,
      ctx.sessionManager.buildSessionProjection().messages,
    );
    const settings = safe(() => pi.getSettings()) as { thinkingBudgets?: Record<string, unknown> } | undefined;
    const usage = safe(() => ctx.getContextUsage());
    const sessionThinking = ctx.thinkingLevel ?? safe(() => pi.getThinkingLevel());
    // Configured builder/background model: fail loud in the worker, no fallback.
    // Inherited session model: one Pi-default fallback for extension-registered providers.
    const piDefaults = safe(() => env.getPiDefaults(pi));
    const target = role
      ? {
          provider: role.provider,
          modelId: role.id,
          isolated: differsFromSession(ctx, role),
          thinkingLevel: role.thinkingLevel ?? sessionThinking,
        }
      : session && {
          provider: session.provider,
          modelId: session.id,
          ...(piDefaults && (piDefaults.provider !== session.provider || piDefaults.id !== session.id)
            ? { fallbackModel: { provider: piDefaults.provider, modelId: piDefaults.id } }
            : {}),
          thinkingLevel: sessionThinking,
        };
    if (!target) return off;
    return {
      enabled: true,
      ...target,
      ...("isolated" in target && target.isolated ? {} : { thinkingBudgets: settings?.thinkingBudgets }),
      maxTokens: config.extract.maxTokens,
      wireMessages: messages as unknown[],
      coldRisk,
      previous,
      coverageStartId: window.coverageStartId,
      coverageEndId: window.coverageEndId,
      rounds: window.rounds,
      hasHumanTurn: window.hasHumanTurn,
      usage: usage ? { tokens: usage.tokens ?? null, contextWindow: usage.contextWindow } : undefined,
      budgetMs,
      refs: refIndexToRows(buildRefIndex(branch)),
      builder: config.extract.workerBuilder,
      maxLineageDepth: config.splice.maxLineageDepth,
    };
  };

  const jobBase = (ctx: ExtensionContext, sessionFile: string) => ({
    version: 1 as const,
    parentPid: process.pid,
    cwd: ctx.cwd,
    sessionFile,
    sessionDir: dirname(sessionFile),
    sessionId: ctx.sessionManager.getSessionId(),
    sessionName: safe(() => ctx.sessionManager.getSessionName?.()),
  });

  /** Background record in a detached worker; false = caller runs it in-process. */
  const spawnRecord = async (ctx: ExtensionContext, config: GraftConfig, budgetMs: number): Promise<boolean> => {
    if (!env.spawnWorker) return false;
    const sessionFile = safe(() => ctx.sessionManager.getSessionFile?.());
    if (!sessionFile) return false;
    if (state.extractInFlight) return true;
    if (state.recordWorker?.pid !== undefined && isPidAlive(state.recordWorker.pid)) return true;
    const extract = await freezeExtract(ctx, config, budgetMs);
    if (!extract.enabled || !extract.coverageEndId) return true;
    if (state.recordWorker?.leafId === extract.coverageEndId || state.lastFailedLeafId === extract.coverageEndId)
      return true;
    if (safe(() => isContextStale(ctx)) !== false) return true;
    const pid = safe(() => env.spawnWorker!({ ...jobBase(ctx, sessionFile), mode: "record", extract }));
    state.recordWorker = { pid, leafId: extract.coverageEndId };
    return true;
  };

  return { runRecord, freezeExtract, noExtract, spawnRecord, jobBase };
}
