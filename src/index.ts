import { mkdirSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import { compileSplicedFork } from "./assemble.ts";
import { AUTO_DISPATCH_ARG, cacheRatio, type RecordOutcome, type RecordReason, registerCommands } from "./commands.ts";
import { handleBeforeCompact } from "./compact.ts";
import {
  loadConfig as defaultLoadConfig,
  type GraftConfig,
  type ModelConfig,
  type ModelPair,
  type ModelsConfig,
  resolveBackgroundModel,
  workerFallbackModels,
} from "./config.ts";
import {
  type CompletionInterface,
  clampUsage,
  createRegistryCompletion,
  type ExtractResult,
  extractState,
  reconcileWireMessages,
} from "./extract.ts";
import type { GitRunner } from "./git.ts";
import { findLatestParentEntry, hasUnresolvedToolCalls, type LineageFileReader, uncoveredWindow } from "./lineage.ts";
import { createNativeSummarizer, type NativeSummarizer } from "./native-summary.ts";
import { buildRefIndex, ENTRY_CUSTOM_TYPE, findLatestEntry, refIndexToRows, type StoredGraftEntry } from "./schema.ts";
import { absorbSidecar, clearWorkerFailure, consumeWorkerFailure, isPidAlive } from "./sidecar.ts";
import { spawnDetachedWorker, WORKER_ENV, type WorkerExtractJob, type WorkerJob } from "./spawn.ts";
import { createSpliceRunner, defaultGetPiDefaults, type SpliceState, safe } from "./splice.ts";
import { isContextStale, switchToFork } from "./switch.ts";

/**
 * pi-graft: one pipeline — extract → record → compile → switch.
 *
 *  - extract: cache-warm side call over the live, unmodified prefix
 *    (`extract.ts`), awaited directly; never after retcon touches history.
 *  - record:  `pi-graft.v2` CustomEntry appended on the parent session.
 *  - compile: retcon synthetic fork from the folded lineage (`assemble.ts`).
 *  - switch:  Pi `switchSession` onto the fork (`switch.ts`).
 *
 * Record-only checkpoints run on idle / mid-session thresholds so an overflow
 * compaction can use a recent entry without making an LLM call. Those, and
 * the shutdown splice, run in a detached worker (`spawn.ts` → `worker.ts`):
 * the parent only freezes a job; results come back via a sidecar the parent
 * absorbs (`sidecar.ts`) or, after Pi exits, inline in the closed `.jsonl`.
 * Interactive paths (/annotate, /splice, compaction) stay in-process.
 */

/** Provider prefix caches typically expire after ~5 min idle. */
export const CACHE_WARM_MS = 270_000;
/** Detached: builder agent (≤70%) + one-shot fallback. */
const RECORD_WORKER_BUDGET_MS = 240_000;
const SHUTDOWN_WORKER_BUDGET_MS = 25_000;

export interface GraftDependencies {
  loadConfig?: (ctx: ExtensionContext) => Promise<GraftConfig>;
  createCompletion?: (ctx: ExtensionContext) => CompletionInterface;
  compile?: typeof compileSplicedFork;
  switchToFork?: typeof switchToFork;
  getPiDefaults?: (pi: ExtensionAPI) => ModelPair | undefined;
  gitRunner?: GitRunner;
  lineageReader?: LineageFileReader;
  now?: () => number;
  /**
   * Detached worker launcher. `null` keeps background records and shutdown
   * in-process. Default: real worker, unless `createCompletion` is injected
   * (a worker cannot use an in-memory completion).
   */
  spawnWorker?: ((job: WorkerJob) => number | undefined) | null;
  /** Automatic splice outcome sink. Default: `graft-jobs/splice.log`. */
  logSplice?: (event: Record<string, unknown>) => void;
  /** Bound on waiting for an aborted run before a mid-session splice gives up. */
  autoWaitIdleMs?: number;
  /**
   * Native summarizer for the fork brief. `null` disables it. Default: Pi's
   * summarizer on `models.summary` → `models.background` → the session
   * model, unless `createCompletion` is injected.
   */
  createSummarizer?: ((ctx: ExtensionContext) => NativeSummarizer | undefined) | null;
}

/** True when `model` is not the live session model (no shared KV prefix). */
function differsFromSession(ctx: Pick<ExtensionContext, "model">, model: { provider: string; id: string }): boolean {
  const session = safe(() => ctx.model);
  return !session || session.provider !== model.provider || session.id !== model.id;
}

/** Configured role model in the live registry; `undefined` = not found (fail loud, never bill the session model). */
function findConfiguredModel(ctx: ExtensionContext, role: ModelConfig) {
  return safe(() => ctx.modelRegistry.find(role.provider, role.id));
}

function defaultCreateSummarizer(pi: ExtensionAPI, getModels: () => ModelsConfig | undefined) {
  return (ctx: ExtensionContext): NativeSummarizer | undefined => {
    const role = resolveBackgroundModel(getModels(), "summary");
    const streamSimple: Parameters<typeof createNativeSummarizer>[0]["streamSimple"] = (m, c, o) =>
      ctx.modelRegistry.streamSimple(m, c, o);
    const sessionThinking = ctx.thinkingLevel ?? pi.getThinkingLevel();
    if (role) {
      const model = findConfiguredModel(ctx, role);
      if (!model) {
        // Explicit model missing: surface as a failed summary (logged), never a silent session-model call.
        return async () => {
          throw new Error(`model_not_found (${role.provider}/${role.id}, configured)`);
        };
      }
      return createNativeSummarizer({ model, streamSimple, thinkingLevel: role.thinkingLevel ?? sessionThinking });
    }
    const model = ctx.model;
    if (!model || model.api === "pi-virtual") return undefined;
    return createNativeSummarizer({ model, streamSimple, thinkingLevel: sessionThinking });
  };
}

/** Opt-in payload dumps for cache-parity debugging (`PI_GRAFT_DEBUG_DIR`). */
function debugDump(kind: string, payload: unknown): void {
  const dir = process.env.PI_GRAFT_DEBUG_DIR;
  if (!dir) return;
  try {
    mkdirSync(dir, { recursive: true });
    writeFileSync(join(dir, `${Date.now()}-${process.pid}-${kind}.json`), JSON.stringify(payload, null, 1));
  } catch {
    // debug only
  }
}

export { workerFallbackModels };

/** Floor of the 10-point usage band `percent` falls in. */
function midBand(percent: number): number {
  return Math.floor(percent / 10) * 10;
}

function abortedPromise(signal: AbortSignal): Promise<void> {
  if (signal.aborted) return Promise.resolve();
  return new Promise((resolve) => signal.addEventListener("abort", () => resolve(), { once: true }));
}

export function createGraftExtension(deps: GraftDependencies = {}) {
  const resolveConfig = deps.loadConfig ?? defaultLoadConfig;
  const resolveCompletion = deps.createCompletion ?? createRegistryCompletion;
  const compile = deps.compile ?? compileSplicedFork;
  const switchFork = deps.switchToFork ?? switchToFork;
  const getPiDefaults = deps.getPiDefaults ?? defaultGetPiDefaults;
  const now = deps.now ?? Date.now;
  const spawnWorker =
    deps.spawnWorker !== undefined ? deps.spawnWorker : deps.createCompletion ? null : spawnDetachedWorker;
  const summarizerDep =
    deps.createSummarizer !== undefined ? deps.createSummarizer : deps.createCompletion ? null : undefined;

  return function piGraft(pi: ExtensionAPI): void {
    // Never mount inside our own detached worker (no recursive spawns).
    if (process.env[WORKER_ENV] === "1") return;

    // ---- per-session state ----
    let configPromise: Promise<GraftConfig> | undefined;
    /** Last resolved config (sync access for the summarizer factory; gates await config first). */
    let loadedConfig: GraftConfig | undefined;
    let configErrorReported = false;
    let deprecationsReported = false;
    let generation = 0;
    /** Last request transcript as sent (after other extensions' transforms). */
    let wireSnapshot: unknown[] | undefined;
    let inherited: { sid: string; promise: Promise<StoredGraftEntry | undefined> } | undefined;
    let extractInFlight: Promise<RecordOutcome> | null = null;
    let extractAbort: AbortController | null = null;
    let lastFailedLeafId: string | null = null;
    /** Highest mid-session band (percent floor) already recorded. */
    let recordedMidBand = 0;
    /** Last `context_with_system` (≈ provider request) time: cache-TTL gate. */
    let lastProviderCallAt: number | undefined;
    /** Last detached record worker: one at a time, never twice for one leaf. */
    let recordWorker: { pid: number | undefined; leafId: string } | null = null;
    let consecutiveWorkerFailures = 0;
    let workerFailureNotified = false;
    const createSummarizer =
      summarizerDep === null ? undefined : (summarizerDep ?? defaultCreateSummarizer(pi, () => loadedConfig?.models));

    const splice: SpliceState = {
      spliceInFlight: false,
      autoSpliceActive: false,
      newRoundsSinceFork: 0,
      suppressedUntilTokens: undefined,
      failedAtLeafId: undefined,
      shrinkageNotified: false,
      pendingAutoSplice: undefined,
      autoDispatchNotified: false,
      consecutiveAutoFailures: 0,
      autoFailureNotified: false,
    };

    /** Usage-derived thresholds: stale once the context shrinks (fork or compaction). */
    const resetThresholds = (): void => {
      recordedMidBand = 0;
      wireSnapshot = undefined;
      splice.suppressedUntilTokens = undefined;
      splice.shrinkageNotified = false;
    };

    const resetSession = (): void => {
      generation += 1;
      extractAbort?.abort();
      extractAbort = null;
      extractInFlight = null;
      lastFailedLeafId = null;
      recordWorker = null;
      consecutiveWorkerFailures = 0;
      workerFailureNotified = false;
      resetThresholds();
      splice.spliceInFlight = false;
      splice.autoSpliceActive = false;
      splice.newRoundsSinceFork = 0;
      splice.failedAtLeafId = undefined;
      splice.pendingAutoSplice = undefined;
      splice.consecutiveAutoFailures = 0;
      splice.autoFailureNotified = false;
    };

    const getConfig = (ctx: ExtensionContext): Promise<GraftConfig> => {
      if (!configPromise) {
        configPromise = resolveConfig(ctx);
        configPromise.catch(() => {
          configPromise = undefined;
        });
      }
      return configPromise.then((cfg) => {
        loadedConfig = cfg;
        if (!deprecationsReported && cfg.deprecations.length > 0) {
          deprecationsReported = true;
          safe(() => ctx.ui.notify(`pi-graft: ${cfg.deprecations.join("; ")}`, "warning"));
        }
        return cfg;
      });
    };

    const notify = (ctx: ExtensionContext, text: string, level: "info" | "warning" | "error"): void => {
      safe(() => {
        if (!isContextStale(ctx)) ctx.ui.notify(text, level);
      });
    };

    const inheritedEntry = (ctx: ExtensionContext): Promise<StoredGraftEntry | undefined> => {
      const sid = safe(() => (isContextStale(ctx) ? undefined : ctx.sessionManager.getSessionId()));
      if (!sid) return Promise.resolve(undefined);
      if (inherited?.sid === sid) return inherited.promise;
      const header = safe(() => ctx.sessionManager.getHeader?.() ?? null);
      const promise = findLatestParentEntry(header as never, deps.lineageReader).catch(() => undefined);
      inherited = { sid, promise };
      return promise;
    };

    /** Folds finished detached-worker records into the live session. */
    const absorb = (ctx: ExtensionContext): number =>
      safe(() => {
        if (isContextStale(ctx)) return 0;
        const file = ctx.sessionManager.getSessionFile?.();
        const absorbed = absorbSidecar(file, ctx.sessionManager.getBranch(), {
          appendEntry: (type, data) => pi.appendEntry(type, data),
        });
        if (absorbed > 0) {
          lastFailedLeafId = null;
          consecutiveWorkerFailures = 0;
          workerFailureNotified = false;
          clearWorkerFailure(file);
          const percent = safe(() => ctx.getContextUsage())?.percent;
          if (typeof percent === "number") recordedMidBand = Math.max(recordedMidBand, midBand(percent));
        }
        return absorbed;
      }) ?? 0;

    const cacheCold = (): boolean => lastProviderCallAt === undefined || now() - lastProviderCallAt > CACHE_WARM_MS;

    /** Detached-worker extraction target differs from the session model (session KV cache irrelevant). */
    const workerIsolated = (ctx: ExtensionContext, config: GraftConfig): boolean => {
      const role = resolveBackgroundModel(config.models, "builder");
      return Boolean(role && differsFromSession(ctx, role));
    };
    /** In-process extraction target differs from the session model. */
    const inProcessIsolated = (ctx: ExtensionContext, config: GraftConfig): boolean => {
      const role = resolveBackgroundModel(config.models, "extract");
      return Boolean(role && differsFromSession(ctx, role));
    };

    // ---------------------------------------------------------------- record step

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
        if (manual || !configErrorReported) {
          configErrorReported = true;
          notify(
            ctx,
            `pi-graft: invalid config (${error instanceof Error ? error.message : String(error)})`,
            "warning",
          );
        }
        return { status: "skipped", reason: "invalid_config" };
      }
      if (!config.extract.enabled) return { status: "skipped", reason: "disabled" };

      // The budget covers waiting on an in-flight extraction plus this one.
      const budget = opts.budgetMs ? AbortSignal.timeout(opts.budgetMs) : undefined;
      while (extractInFlight) {
        if (!manual) return { status: "skipped", reason: "in_flight" };
        const pending = extractInFlight;
        // Budgeted (shutdown): this record supersedes the background one.
        if (budget) extractAbort?.abort();
        const settled = pending.catch(() => undefined);
        await (budget ? Promise.race([settled, abortedPromise(budget)]) : settled);
        if (budget?.aborted) return { status: "skipped", reason: "budget_exceeded" };
        if (extractInFlight === pending) break;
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
      if (!manual && lastFailedLeafId === window.coverageEndId) {
        return { status: "skipped", reason: "backoff_same_leaf" };
      }
      if (safe(() => isContextStale(ctx)) !== false) return { status: "skipped", reason: "stale_context" };

      const runGeneration = generation;
      const sessionId = ctx.sessionManager.getSessionId();
      const abort = new AbortController();
      extractAbort = abort;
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
              snapshot: wireSnapshot as never,
              previous,
              window,
              usage: crossModel && target ? clampUsage(usage, target) : usage,
              config: config.extract,
              completion: resolveCompletion(ctx),
              thinkingBudgets: settings?.thinkingBudgets as never,
              gitRunner: deps.gitRunner,
              signal: AbortSignal.any(signals),
              force: opts.force,
              refIndex: buildRefIndex(branch),
              ...(process.env.PI_GRAFT_DEBUG_DIR ? { onPayload: (p: unknown) => debugDump("extract", p) } : {}),
            });
          } catch (error) {
            result = { status: "failed", error: error instanceof Error ? error.message : String(error) };
          }
        if (process.env.PI_GRAFT_DEBUG) {
          // Opt-in telemetry for cache verification (`pi -p` drops UI notices).
          console.error(
            `[pi-graft] extract ${JSON.stringify({ reason, status: result.status, usage: result.usage, coldRisk: result.coldRisk, error: result.error })}`,
          );
        }
        if (result.status !== "appended" || !result.entry) {
          if (result.status === "failed") lastFailedLeafId = window.coverageEndId;
          if (result.status === "failed" && manual)
            notify(ctx, `pi-graft: extraction failed (${result.error})`, "warning");
          return { status: "skipped", reason: result.status, error: result.error };
        }
        // The session may have moved on while the model replied.
        if (abort.signal.aborted || runGeneration !== generation || safe(() => isContextStale(ctx)) !== false) {
          return { status: "skipped", reason: "stale_context" };
        }
        if (ctx.sessionManager.getSessionId() !== sessionId) return { status: "skipped", reason: "stale_context" };
        if (!ctx.sessionManager.getBranch().some((e) => e.id === result.entry!.coverage_end_id)) {
          return { status: "skipped", reason: "branch_moved" };
        }
        pi.appendEntry(ENTRY_CUSTOM_TYPE, result.entry);
        lastFailedLeafId = null;
        // Any record satisfies the current mid-session band (no redundant
        // extraction one turn after an idle or /annotate record).
        const percent = safe(() => ctx.getContextUsage())?.percent;
        if (typeof percent === "number") recordedMidBand = Math.max(recordedMidBand, midBand(percent));
        if (config.extract.notifyOnExtract && !manual) {
          notify(ctx, `pi-graft: recorded (${reason}; ${cacheRatio(result.usage)})`, "info");
        }
        if (result.coldRisk && !crossModel)
          notify(ctx, "pi-graft: extraction prefix could not be anchored (cache:cold-risk)", "warning");
        return { status: "appended", entry: result.entry, usage: result.usage, coldRisk: result.coldRisk };
      })();

      extractInFlight = task;
      try {
        return await task;
      } finally {
        if (extractInFlight === task) {
          extractInFlight = null;
          extractAbort = null;
        }
      }
    };

    // ---------------------------------------------------------------- splice (compile + switch)

    const { runSplice, runAutoSplice, planShutdown } = createSpliceRunner({
      pi,
      state: splice,
      getSpliceConfig: async (ctx) => (await getConfig(ctx)).splice,
      runRecord: (ctx, reason, opts) => runRecord(ctx, reason, opts),
      notify,
      compile,
      switchFork,
      getPiDefaults,
      now,
      ...(deps.logSplice ? { log: deps.logSplice } : {}),
      ...(deps.autoWaitIdleMs !== undefined ? { waitIdleMs: deps.autoWaitIdleMs } : {}),
      getBriefConfig: async (ctx) => (await getConfig(ctx)).brief,
      getModelsConfig: async (ctx) => (await getConfig(ctx)).models,
      ...(createSummarizer ? { createSummarizer } : {}),
    });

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
        wireSnapshot as never,
        ctx.sessionManager.buildSessionProjection().messages,
      );
      const settings = safe(() => pi.getSettings()) as { thinkingBudgets?: Record<string, unknown> } | undefined;
      const usage = safe(() => ctx.getContextUsage());
      const sessionThinking = ctx.thinkingLevel ?? safe(() => pi.getThinkingLevel());
      // Configured builder/background model: fail loud in the worker, no fallback.
      // Inherited session model: built-in fallbacks for extension-registered providers.
      const target = role
        ? {
            provider: role.provider,
            modelId: role.id,
            explicitModel: true,
            isolated: differsFromSession(ctx, role),
            thinkingLevel: role.thinkingLevel ?? sessionThinking,
          }
        : session && {
            provider: session.provider,
            modelId: session.id,
            fallbackModels: workerFallbackModels(session, [
              config.splice.model,
              safe(() => getPiDefaults(pi)),
              { provider: config.splice.defaultProvider, id: config.splice.defaultModel },
            ]),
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
    const spawnRecord = async (ctx: ExtensionContext, config: GraftConfig): Promise<boolean> => {
      if (!spawnWorker) return false;
      const sessionFile = safe(() => ctx.sessionManager.getSessionFile?.());
      if (!sessionFile) return false; // in-memory session: nowhere to write back
      if (extractInFlight) return true;
      if (recordWorker?.pid !== undefined && isPidAlive(recordWorker.pid)) return true;
      const extract = await freezeExtract(ctx, config, RECORD_WORKER_BUDGET_MS);
      if (!extract.enabled || !extract.coverageEndId) return true;
      if (recordWorker?.leafId === extract.coverageEndId || lastFailedLeafId === extract.coverageEndId) return true;
      if (safe(() => isContextStale(ctx)) !== false) return true;
      const pid = safe(() => spawnWorker({ ...jobBase(ctx, sessionFile), mode: "record", extract }));
      recordWorker = { pid, leafId: extract.coverageEndId };
      return true;
    };

    /** Shutdown: freeze and hand off to a detached worker so Pi exits immediately. */
    const onShutdown = async (ctx: ExtensionContext): Promise<void> => {
      const sessionFile = spawnWorker
        ? safe(() => (isContextStale(ctx) ? undefined : ctx.sessionManager.getSessionFile?.()))
        : undefined;
      if (!spawnWorker || !sessionFile) {
        await runSplice(ctx, "shutdown");
        return;
      }
      absorb(ctx);
      const plan = await planShutdown(ctx);
      if (!plan) return;
      const config = await getConfig(ctx);
      if (safe(() => isContextStale(ctx)) !== false) return;
      // Cold session cache only matters when extraction would replay it on the session model.
      const extract =
        cacheCold() && !workerIsolated(ctx, config)
          ? noExtract(config, SHUTDOWN_WORKER_BUDGET_MS)
          : await freezeExtract(ctx, config, SHUTDOWN_WORKER_BUDGET_MS);
      if (safe(() => isContextStale(ctx)) !== false) return;
      safe(() => spawnWorker({ ...jobBase(ctx, sessionFile), mode: "shutdown_splice", extract, splice: plan }));
    };

    // ---------------------------------------------------------------- automatic triggers

    /** Record-only checkpoint when usage crosses the extract thresholds. */
    const maybeRecord = async (
      ctx: ExtensionContext,
      kind: "idle" | "mid_session",
      config: GraftConfig,
    ): Promise<void> => {
      const ex = config.extract;
      if (!ex.enabled) return;
      const usage = safe(() => ctx.getContextUsage());
      const percent = usage?.percent ?? null;
      if (percent === null) return;
      const threshold = kind === "idle" ? ex.idleThresholdPercent : ex.midSessionThresholdPercent;
      if (percent < threshold) return;
      // Mid-session: once per 10-point band above the threshold
      // (runRecord advances `recordedMidBand` on every append).
      if (kind === "mid_session" && midBand(percent) <= recordedMidBand) return;
      const branch = safe(() => ctx.sessionManager.getBranch());
      if (!branch) return;
      if (uncoveredWindow(branch, findLatestEntry(branch)).rounds < ex.minNewRounds) return;
      // Opportunistic: never pay a cold prefill on the session model just to
      // take notes. A configured non-session target is cold regardless.
      const viaWorker = Boolean(spawnWorker && safe(() => ctx.sessionManager.getSessionFile?.()));
      const isolated = viaWorker ? workerIsolated(ctx, config) : inProcessIsolated(ctx, config);
      if (lastProviderCallAt !== undefined && cacheCold() && !isolated) return;
      if (await spawnRecord(ctx, config)) return;
      await runRecord(ctx, kind);
    };

    const onAutoEvent = (ctx: ExtensionContext, kind: "idle" | "mid_session"): void => {
      void (async () => {
        if (safe(() => isContextStale(ctx)) !== false) return;
        if (hasUnresolvedToolCalls(ctx.sessionManager.getBranch())) return;
        const config = await getConfig(ctx);
        const absorbed = absorb(ctx);
        if (absorbed > 0 && config.extract.notifyOnExtract) {
          notify(ctx, `pi-graft: recorded (background; ${absorbed} entr${absorbed === 1 ? "y" : "ies"})`, "info");
        } else if (absorbed === 0) {
          const failure = safe(() => consumeWorkerFailure(ctx.sessionManager.getSessionFile?.()));
          if (failure) {
            consecutiveWorkerFailures += 1;
            if (failure.coverageEndId) lastFailedLeafId = failure.coverageEndId;
            if (consecutiveWorkerFailures >= 2 && !workerFailureNotified) {
              workerFailureNotified = true;
              notify(ctx, `pi-graft: background extraction failed (${failure.error})`, "warning");
            }
          }
        }
        // Trigger gating (enabled, threshold, token floor) lives in guards.ts.
        // Splice records first; if it does not fire, fall back to record-only.
        if (config.splice.enabled && (await runSplice(ctx, kind))) return;
        await maybeRecord(ctx, kind, config);
      })().catch(() => {
        // Background triggers must never crash the host.
      });
    };

    // ---------------------------------------------------------------- events

    pi.on("session_start", () => {
      resetSession();
      configPromise = undefined;
      loadedConfig = undefined;
      configErrorReported = false;
      inherited = undefined;
    });

    pi.on("session_tree", () => {
      resetSession();
    });

    // Compaction shrinks the context: bands and suppression floors measured
    // against the pre-compaction span no longer apply.
    pi.on("session_compact", () => {
      resetThresholds();
    });

    if (process.env.PI_GRAFT_DEBUG_DIR) {
      pi.on("before_provider_request", (event) => {
        debugDump("main", event?.payload);
        return undefined;
      });
      pi.on("before_provider_headers", (event) => {
        const h = { ...(event?.headers ?? {}) } as Record<string, unknown>;
        for (const k of Object.keys(h)) if (/auth|key|token|cookie/i.test(k)) h[k] = "<redacted>";
        debugDump("main-headers", h);
      });
    }

    pi.on("context_with_system", (event) => {
      // Observe only: returning nothing leaves the request untouched.
      wireSnapshot = Array.isArray(event?.messages) ? event.messages.slice() : undefined;
      lastProviderCallAt = now();
      return undefined;
    });

    // A literal `/splice --auto` reaching input handling was not routed as our
    // command: swallow it so command prose never reaches the model.
    pi.on("input", (event) => {
      const text = typeof event?.text === "string" ? event.text.trim() : "";
      if (text === `/splice ${AUTO_DISPATCH_ARG}`) return { action: "handled" };
      return { action: "continue" };
    });

    pi.on("turn_end", (_event, ctx) => {
      splice.newRoundsSinceFork += 1;
      onAutoEvent(ctx, "mid_session");
    });

    pi.on("agent_settled", (_event, ctx) => {
      onAutoEvent(ctx, "idle");
    });

    pi.on("session_shutdown", (_event, ctx) => {
      return onShutdown(ctx).then(
        () => undefined,
        () => undefined,
      );
    });

    pi.on("session_before_compact", async (event, ctx) => {
      if (splice.spliceInFlight) return undefined;
      absorb(ctx);
      return handleBeforeCompact(
        event,
        ctx,
        async () => (await getConfig(ctx)).splice,
        (signal) => runRecord(ctx, "compact", { signal }),
      );
    });

    // ---------------------------------------------------------------- commands

    registerCommands(pi, {
      runRecord: (ctx, reason, opts) => runRecord(ctx, reason, opts),
      runManualSplice: (cmdCtx, opts) => runSplice(cmdCtx, "manual", { ...opts, cmdCtx }),
      runAutoSplice,
      takePendingAutoSplice: () => {
        const pending = splice.pendingAutoSplice;
        splice.pendingAutoSplice = undefined;
        return pending;
      },
      inheritedEntry,
      absorb,
      notify,
      now,
    });
  };
}

export default createGraftExtension();

export { AUTO_PENDING_TTL_MS, type RecordOutcome, type RecordReason } from "./commands.ts";
export { defaultConfig, type GraftConfig, loadConfig } from "./config.ts";
export { type ExtractResult, extractState } from "./extract.ts";
export { extractTailMessages, lastMessageEntryId, loadLineageEntries } from "./lineage.ts";
export { type CheckpointMode, renderCheckpoint } from "./render.ts";
export {
  ENTRY_CUSTOM_TYPE,
  ENTRY_CUSTOM_TYPE_V1,
  ENTRY_SCHEMA_VERSION,
  findLatestEntry,
  type GraftEntry,
  type GraftEntryV1,
  isEntryCustomType,
  isGraftEntry,
  isGraftEntryV1,
  LEGACY_ENTRY_CUSTOM_TYPES,
  mergeGraftFields,
  type ReducedGraft,
  reduceGraftEntries,
  selectForFork,
  toGraftEntry,
} from "./schema.ts";
export { absorbSidecar, readSidecar, sidecarPathFor } from "./sidecar.ts";
export type { WorkerJob } from "./spawn.ts";
export { type ResolvedSpliceModel, resolveSpliceModel, SHUTDOWN_EXTRACT_CAP_MS } from "./splice.ts";
