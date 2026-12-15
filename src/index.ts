import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import { compileSplicedFork } from "./assemble.ts";
import { handleBeforeCompact } from "./compact.ts";
import { loadConfig as defaultLoadConfig, type GraftConfig, type ModelPair } from "./config.ts";
import { type CompletionInterface, createRegistryCompletion } from "./extract.ts";
import type { GitRunner } from "./git.ts";
import { findLatestParentEntry, hasUnresolvedToolCalls, type LineageFileReader, uncoveredWindow } from "./lineage.ts";
import { isContextStale, safe } from "./normalize.ts";
import {
  createRecordRunner,
  createRecordState,
  debugDump,
  differsFromSession,
  midBand,
  type RecordState,
  resetRecordState,
} from "./record.ts";
import { findLatestEntry, type StoredGraftEntry } from "./schema.ts";
import { createSpliceRunner, defaultGetPiDefaults, type SpliceState } from "./splice.ts";
import {
  AUTO_DISPATCH_ARG,
  AUTO_DISPATCH_COMMAND,
  AUTO_DISPATCH_TEXT,
  AUTO_PENDING_TTL_MS,
  switchToFork,
} from "./switch.ts";

/**
 * pi-graft: one in-process pipeline — extract → record → compile → switch.
 *
 *  - extract: cache-warm side call over the live, unmodified prefix
 *    (`extract.ts`), awaited directly; never after retcon touches history.
 *  - record:  `pi-graft.v2` CustomEntry appended on the parent session
 *    (`record.ts`).
 *  - compile: retcon synthetic fork from the folded lineage (`assemble.ts`).
 *  - switch:  Pi `switchSession` onto the fork (`switch.ts`).
 */

/** Provider prefix caches typically expire after ~5 min idle. */
export const CACHE_WARM_MS = 270_000;

export interface GraftDependencies {
  loadConfig?: (ctx: ExtensionContext) => Promise<GraftConfig>;
  createCompletion?: (ctx: ExtensionContext) => CompletionInterface;
  compile?: typeof compileSplicedFork;
  switchToFork?: typeof switchToFork;
  getPiDefaults?: (pi: ExtensionAPI) => ModelPair | undefined;
  gitRunner?: GitRunner;
  lineageReader?: LineageFileReader;
  now?: () => number;
  /** Automatic splice outcome sink. Default: `<agentDir>/graft-jobs/splice.log`. */
  logSplice?: (event: Record<string, unknown>) => void;
  /** Bound on waiting for an aborted run before a mid-session splice gives up. */
  autoWaitIdleMs?: number;
}

export function createGraftExtension(deps: GraftDependencies = {}) {
  const resolveConfig = deps.loadConfig ?? defaultLoadConfig;
  const resolveCompletion = deps.createCompletion ?? createRegistryCompletion;
  const compile = deps.compile ?? compileSplicedFork;
  const switchFork = deps.switchToFork ?? switchToFork;
  const getPiDefaults = deps.getPiDefaults ?? defaultGetPiDefaults;
  const now = deps.now ?? Date.now;

  return function piGraft(pi: ExtensionAPI): void {
    // ---- per-session state ----
    let configPromise: Promise<GraftConfig> | undefined;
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
      return configPromise;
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

    const cacheCold = (): boolean => lastProviderCallAt === undefined || now() - lastProviderCallAt > CACHE_WARM_MS;

    const inProcessIsolated = (ctx: ExtensionContext, config: GraftConfig): boolean => {
      const role = config.extract.model;
      return Boolean(role && differsFromSession(ctx, role));
    };

    const { runRecord } = createRecordRunner({
      pi,
      state: recordState,
      getConfig,
      notify,
      inheritedEntry,
      getGeneration: () => generation,
      wireSnapshot: () => wireSnapshot,
      resolveCompletion,
      ...(deps.gitRunner ? { gitRunner: deps.gitRunner } : {}),
      configErrorReported: () => configErrorReported,
      markConfigErrorReported: () => {
        configErrorReported = true;
      },
    });

    const { runSplice, runAutoSplice } = createSpliceRunner({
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
    });

    /** Shutdown: bounded in-process splice, leaving the fork for `pi --continue`. */
    const onShutdown = async (ctx: ExtensionContext): Promise<void> => {
      let skipExtract = false;
      try {
        const config = await getConfig(ctx);
        skipExtract = cacheCold() && !inProcessIsolated(ctx, config);
      } catch {
        // runSplice handles invalid config cleanly
      }
      await runSplice(ctx, "shutdown", { skipExtract });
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
      if (lastProviderCallAt !== undefined && cacheCold() && !inProcessIsolated(ctx, config)) return;
      await runRecord(ctx, kind);
    };

    const onAutoEvent = (ctx: ExtensionContext, kind: "idle" | "mid_session"): void => {
      void (async () => {
        if (safe(() => isContextStale(ctx)) !== false) return;
        if (hasUnresolvedToolCalls(ctx.sessionManager.getBranch())) return;
        const config = await getConfig(ctx);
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
      if (text === AUTO_DISPATCH_TEXT) return { action: "handled" };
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
      return handleBeforeCompact(event, ctx, async () => (await getConfig(ctx)).splice);
    });

    // Internal trampoline: Pi event hooks only pass ExtensionContext (no switchSession),
    // so onIdle/onMidSession dispatch this hidden command to obtain an ExtensionCommandContext.
    pi.registerCommand(AUTO_DISPATCH_COMMAND, {
      description: "Internal auto-splice trampoline (not a user command)",
      handler: async (args, cmdCtx) => {
        const pending = splice.pendingAutoSplice;
        splice.pendingAutoSplice = undefined;
        if (args.trim() !== AUTO_DISPATCH_ARG) return;
        if (!pending || now() - pending.at > AUTO_PENDING_TTL_MS) return;
        await runAutoSplice(cmdCtx, pending.trigger);
      },
    });
  };
}

export default createGraftExtension();

export type { ModelConfig } from "./config.ts";
export { defaultConfig, type GraftConfig, loadConfig } from "./config.ts";
export { type ExtractResult, extractState } from "./extract.ts";
export { extractTailMessages, lastMessageEntryId, loadLineageEntries } from "./lineage.ts";
export type { RecordOutcome, RecordReason } from "./record.ts";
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
export { type ResolvedSpliceModel, resolveSpliceModel, SHUTDOWN_EXTRACT_CAP_MS } from "./splice.ts";
export { AUTO_DISPATCH_COMMAND, AUTO_DISPATCH_TEXT, AUTO_PENDING_TTL_MS } from "./switch.ts";
