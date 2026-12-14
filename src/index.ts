import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import { compileSplicedFork } from "./assemble.ts";
import { AUTO_DISPATCH_ARG, registerCommands } from "./commands.ts";
import { handleBeforeCompact } from "./compact.ts";
import {
  loadConfig as defaultLoadConfig,
  type GraftConfig,
  type ModelPair,
  type ModelsConfig,
  resolveBackgroundModel,
} from "./config.ts";
import { type CompletionInterface, createRegistryCompletion } from "./extract.ts";
import type { GitRunner } from "./git.ts";
import { findLatestParentEntry, hasUnresolvedToolCalls, type LineageFileReader, uncoveredWindow } from "./lineage.ts";
import { createNativeSummarizer, type NativeSummarizer } from "./native-summary.ts";
import { safe } from "./normalize.ts";
import {
  createRecordRunner,
  createRecordState,
  debugDump,
  differsFromSession,
  findConfiguredModel,
  midBand,
  type RecordState,
  resetRecordState,
} from "./record.ts";
import { findLatestEntry, type StoredGraftEntry } from "./schema.ts";
import { absorbSidecar, clearWorkerFailure, consumeWorkerFailure } from "./sidecar.ts";
import { spawnDetachedWorker, WORKER_ENV, type WorkerJob } from "./spawn.ts";
import { createSpliceRunner, defaultGetPiDefaults, type SpliceState } from "./splice.ts";
import { isContextStale, switchToFork } from "./switch.ts";

/**
 * pi-graft: one pipeline — extract → record → compile → switch.
 *
 *  - extract: cache-warm side call over the live, unmodified prefix
 *    (`extract.ts`), awaited directly; never after retcon touches history.
 *  - record:  `pi-graft.v2` CustomEntry appended on the parent session
 *    (`record.ts`); background records run in a detached worker whose
 *    sidecar results this module absorbs (`sidecar.ts`).
 *  - compile: retcon synthetic fork from the folded lineage (`assemble.ts`).
 *  - switch:  Pi `switchSession` onto the fork (`switch.ts`).
 *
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

function defaultCreateSummarizer(pi: ExtensionAPI, getModels: () => ModelsConfig | undefined) {
  return (ctx: ExtensionContext): NativeSummarizer | undefined => {
    const role = resolveBackgroundModel(getModels(), "summary");
    const streamSimple: Parameters<typeof createNativeSummarizer>[0]["streamSimple"] = (m, c, o) =>
      ctx.modelRegistry.streamSimple(m, c, o);
    const sessionThinking = ctx.thinkingLevel ?? pi.getThinkingLevel();
    if (role) {
      const model = findConfiguredModel(ctx, role);
      if (!model) {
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
    let loadedConfig: GraftConfig | undefined;
    let configErrorReported = false;
    let generation = 0;
    let wireSnapshot: unknown[] | undefined;
    let inherited: { sid: string; promise: Promise<StoredGraftEntry | undefined> } | undefined;
    /** Last `context_with_system` (≈ provider request) time: cache-TTL gate. */
    let lastProviderCallAt: number | undefined;
    const recordState: RecordState = createRecordState();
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

    const resetThresholds = (): void => {
      recordState.recordedMidBand = 0;
      wireSnapshot = undefined;
      splice.suppressedUntilTokens = undefined;
      splice.shrinkageNotified = false;
    };

    const resetSession = (): void => {
      generation += 1;
      resetRecordState(recordState);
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
          recordState.lastFailedLeafId = null;
          recordState.consecutiveWorkerFailures = 0;
          recordState.workerFailureNotified = false;
          clearWorkerFailure(file);
          const percent = safe(() => ctx.getContextUsage())?.percent;
          if (typeof percent === "number")
            recordState.recordedMidBand = Math.max(recordState.recordedMidBand, midBand(percent));
        }
        return absorbed;
      }) ?? 0;

    const cacheCold = (): boolean => lastProviderCallAt === undefined || now() - lastProviderCallAt > CACHE_WARM_MS;

    const workerIsolated = (ctx: ExtensionContext, config: GraftConfig): boolean => {
      const role = resolveBackgroundModel(config.models, "builder");
      return Boolean(role && differsFromSession(ctx, role));
    };
    const inProcessIsolated = (ctx: ExtensionContext, config: GraftConfig): boolean => {
      const role = resolveBackgroundModel(config.models, "extract");
      return Boolean(role && differsFromSession(ctx, role));
    };

    const { runRecord, freezeExtract, noExtract, spawnRecord, jobBase } = createRecordRunner({
      pi,
      state: recordState,
      getConfig,
      notify,
      absorb,
      inheritedEntry,
      getGeneration: () => generation,
      wireSnapshot: () => wireSnapshot,
      resolveCompletion,
      ...(deps.gitRunner ? { gitRunner: deps.gitRunner } : {}),
      spawnWorker,
      getPiDefaults,
      configErrorReported: () => configErrorReported,
      markConfigErrorReported: () => {
        configErrorReported = true;
      },
    });

    const createSummarizer =
      summarizerDep === null ? undefined : (summarizerDep ?? defaultCreateSummarizer(pi, () => loadedConfig?.models));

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
      const extract =
        cacheCold() && !workerIsolated(ctx, config)
          ? noExtract(config, SHUTDOWN_WORKER_BUDGET_MS)
          : await freezeExtract(ctx, config, SHUTDOWN_WORKER_BUDGET_MS);
      if (safe(() => isContextStale(ctx)) !== false) return;
      safe(() => spawnWorker({ ...jobBase(ctx, sessionFile), mode: "shutdown_splice", extract, splice: plan }));
    };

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
      if (kind === "mid_session" && midBand(percent) <= recordState.recordedMidBand) return;
      const branch = safe(() => ctx.sessionManager.getBranch());
      if (!branch) return;
      if (uncoveredWindow(branch, findLatestEntry(branch)).rounds < ex.minNewRounds) return;
      const viaWorker = Boolean(spawnWorker && safe(() => ctx.sessionManager.getSessionFile?.()));
      const isolated = viaWorker ? workerIsolated(ctx, config) : inProcessIsolated(ctx, config);
      if (lastProviderCallAt !== undefined && cacheCold() && !isolated) return;
      if (await spawnRecord(ctx, config, RECORD_WORKER_BUDGET_MS)) return;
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
            recordState.consecutiveWorkerFailures += 1;
            if (failure.coverageEndId) recordState.lastFailedLeafId = failure.coverageEndId;
            if (recordState.consecutiveWorkerFailures >= 2 && !recordState.workerFailureNotified) {
              recordState.workerFailureNotified = true;
              notify(ctx, `pi-graft: background extraction failed (${failure.error})`, "warning");
            }
          }
        }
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
      wireSnapshot = Array.isArray(event?.messages) ? event.messages.slice() : undefined;
      lastProviderCallAt = now();
      return undefined;
    });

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
export type { ModelConfig } from "./config.ts";
export { defaultConfig, type GraftConfig, loadConfig } from "./config.ts";
export { type ExtractResult, extractState } from "./extract.ts";
export { extractTailMessages, lastMessageEntryId, loadLineageEntries } from "./lineage.ts";
export { type CheckpointMode, renderCheckpoint } from "./render.ts";
export {
  ENTRY_CUSTOM_TYPE,
  ENTRY_SCHEMA_VERSION,
  findLatestEntry,
  type GraftEntry,
  isGraftEntry,
  mergeGraftFields,
  type ReducedGraft,
  reduceGraftEntries,
  selectForFork,
} from "./schema.ts";
export { absorbSidecar, readSidecar, sidecarPathFor } from "./sidecar.ts";
export type { WorkerJob } from "./spawn.ts";
export { type ResolvedSpliceModel, resolveSpliceModel, SHUTDOWN_EXTRACT_CAP_MS } from "./splice.ts";
