import { join } from "node:path";
import { mkdirSync, writeFileSync } from "node:fs";
import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import { compileSplicedFork } from "./assemble.ts";
import {
  AUTO_DISPATCH_ARG,
  cacheRatio,
  registerCommands,
  type RecordOutcome,
  type RecordReason,
} from "./commands.ts";
import { handleBeforeCompact } from "./compact.ts";
import { loadConfig as defaultLoadConfig, type GraftConfig, type ModelPair } from "./config.ts";
import {
  createRegistryCompletion,
  extractState,
  type CompletionInterface,
  type ExtractResult,
} from "./extract.ts";
import type { GitRunner } from "./git.ts";
import {
  findLatestParentEntry,
  hasUnresolvedToolCalls,
  uncoveredWindow,
  type LineageFileReader,
} from "./lineage.ts";
import { findLatestEntry, ENTRY_CUSTOM_TYPE, type StoredGraftEntry } from "./schema.ts";
import { createSpliceRunner, defaultGetPiDefaults, safe, type SpliceState } from "./splice.ts";
import { isContextStale, switchToFork } from "./switch.ts";

/**
 * pi-graft: one pipeline — extract → record → compile → switch.
 *
 *  - extract: cache-warm side call over the live, unmodified prefix
 *    (`extract.ts`), awaited directly; never after retcon touches history.
 *  - record:  `pi-graft.v1` CustomEntry appended on the parent session.
 *  - compile: retcon synthetic fork from the folded lineage (`assemble.ts`).
 *  - switch:  Pi `switchSession` onto the fork (`switch.ts`).
 *
 * Record-only checkpoints run on idle / mid-session thresholds so an overflow
 * compaction can use a recent entry without making an LLM call.
 */

export interface GraftDependencies {
  loadConfig?: (ctx: ExtensionContext) => Promise<GraftConfig>;
  createCompletion?: (ctx: ExtensionContext) => CompletionInterface;
  compile?: typeof compileSplicedFork;
  switchToFork?: typeof switchToFork;
  getPiDefaults?: (pi: ExtensionAPI) => ModelPair | undefined;
  gitRunner?: GitRunner;
  lineageReader?: LineageFileReader;
  now?: () => number;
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

  return function piGraft(pi: ExtensionAPI): void {
    // ---- per-session state ----
    let configPromise: Promise<GraftConfig> | undefined;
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

    const splice: SpliceState = {
      spliceInFlight: false,
      newRoundsSinceFork: 0,
      suppressedUntilTokens: undefined,
      failedAtLeafId: undefined,
      shrinkageNotified: false,
      pendingAutoSplice: undefined,
      autoDispatchNotified: false,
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
      resetThresholds();
      splice.spliceInFlight = false;
      splice.newRoundsSinceFork = 0;
      splice.failedAtLeafId = undefined;
      splice.pendingAutoSplice = undefined;
    };

    const getConfig = (ctx: ExtensionContext): Promise<GraftConfig> => {
      if (!configPromise) {
        configPromise = resolveConfig(ctx);
        configPromise.catch(() => {
          configPromise = undefined;
        });
      }
      return configPromise.then((cfg) => {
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
          notify(ctx, `pi-graft: invalid config (${error instanceof Error ? error.message : String(error)})`, "warning");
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

      const task = (async (): Promise<RecordOutcome> => {
        let result: ExtractResult;
        try {
          const settings = safe(() => pi.getSettings()) as { thinkingBudgets?: unknown } | undefined;
          result = await extractState({
            cwd: ctx.cwd,
            model: ctx.model,
            thinkingLevel: ctx.thinkingLevel ?? safe(() => pi.getThinkingLevel()),
            sessionId,
            projection: ctx.sessionManager.buildSessionProjection().messages,
            snapshot: wireSnapshot as never,
            previous,
            window,
            usage: safe(() => ctx.getContextUsage()) ?? undefined,
            config: config.extract,
            completion: resolveCompletion(ctx),
            thinkingBudgets: settings?.thinkingBudgets as never,
            gitRunner: deps.gitRunner,
            signal: AbortSignal.any(signals),
            force: opts.force,
            ...(process.env.PI_GRAFT_DEBUG_DIR ? { onPayload: (p: unknown) => debugDump("extract", p) } : {}),
          });
        } catch (error) {
          result = { status: "failed", error: error instanceof Error ? error.message : String(error) };
        }
        if (process.env.PI_GRAFT_DEBUG) {
          // Opt-in telemetry for cache verification (`pi -p` drops UI notices).
          console.error(`[pi-graft] extract ${JSON.stringify({ reason, status: result.status, usage: result.usage, coldRisk: result.coldRisk, error: result.error })}`);
        }
        if (result.status !== "appended" || !result.entry) {
          if (result.status === "failed") lastFailedLeafId = window.coverageEndId;
          if (result.status === "failed" && manual) notify(ctx, `pi-graft: extraction failed (${result.error})`, "warning");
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
        if (result.coldRisk) notify(ctx, "pi-graft: extraction prefix could not be anchored (cache:cold-risk)", "warning");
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
    });

    // ---------------------------------------------------------------- automatic triggers

    /** Record-only checkpoint when usage crosses the extract thresholds. */
    const maybeRecord = async (ctx: ExtensionContext, kind: "idle" | "mid_session", config: GraftConfig): Promise<void> => {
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
      await runRecord(ctx, kind);
    };

    const onAutoEvent = (ctx: ExtensionContext, kind: "idle" | "mid_session"): void => {
      void (async () => {
        if (safe(() => isContextStale(ctx)) !== false) return;
        if (hasUnresolvedToolCalls(ctx.sessionManager.getBranch())) return;
        const config = await getConfig(ctx);
        const percent = safe(() => ctx.getContextUsage())?.percent ?? 0;
        const spliceThreshold = kind === "idle" ? config.splice.idleThresholdPercent : config.splice.midSessionThresholdPercent;
        if (config.splice.enabled && percent >= spliceThreshold) {
          // Splice records first; if it does not fire, fall back to record-only.
          if (await runSplice(ctx, kind)) return;
        }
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
      return runSplice(ctx, "shutdown").then(
        () => undefined,
        () => undefined,
      );
    });

    pi.on("session_before_compact", async (event, ctx) => {
      if (splice.spliceInFlight) return undefined;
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
      notify,
      now,
    });
  };
}

export default createGraftExtension();

export { AUTO_PENDING_TTL_MS, type RecordOutcome, type RecordReason } from "./commands.ts";
export { resolveSpliceModel, SHUTDOWN_EXTRACT_CAP_MS } from "./splice.ts";

export {
  ENTRY_CUSTOM_TYPE,
  ENTRY_SCHEMA_VERSION,
  LEGACY_ENTRY_CUSTOM_TYPES,
  findLatestEntry,
  isEntryCustomType,
  isGraftEntryV1,
  mergeGraftFields,
  reduceGraftEntries,
  selectForFork,
  type GraftEntryV1,
  type ReducedGraft,
} from "./schema.ts";
export { loadConfig, defaultConfig, type GraftConfig } from "./config.ts";
export { loadLineageEntries, extractTailMessages, lastMessageEntryId } from "./lineage.ts";
export { extractState, type ExtractResult } from "./extract.ts";
