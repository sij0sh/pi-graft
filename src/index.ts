import { dirname, join } from "node:path";
import { mkdirSync, rmSync, writeFileSync } from "node:fs";
import type {
  ExtensionAPI,
  ExtensionCommandContext,
  ExtensionContext,
} from "@earendil-works/pi-coding-agent";
import { compileSplicedFork } from "./assemble.ts";
import { handleBeforeCompact } from "./compact.ts";
import { loadConfig as defaultLoadConfig, type GraftConfig, type ModelPair, type SpliceConfig } from "./config.ts";
import {
  createRegistryCompletion,
  extractState,
  type CompletionInterface,
  type ExtractResult,
  type ExtractUsage,
} from "./extract.ts";
import type { GitRunner } from "./git.ts";
import { checkPreconditions, nextSuppressionFloor, passesShrinkage, type TriggerKind } from "./guards.ts";
import {
  findLatestParentEntry,
  hasUnresolvedToolCalls,
  lastMessageEntryId,
  uncoveredWindow,
  type LineageFileReader,
} from "./lineage.ts";
import { findLatestEntry, ENTRY_CUSTOM_TYPE, type GraftEntryV1, type StoredGraftEntry } from "./schema.ts";
import {
  AUTO_DISPATCH_FALLBACK_NOTICE,
  canSwitchDirectly,
  dispatchAutoSplice,
  isContextStale,
  switchToFork,
} from "./switch.ts";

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

function defaultGetPiDefaults(pi: ExtensionAPI): ModelPair | undefined {
  const settings = pi.getSettings();
  const provider = settings.defaultProvider?.trim();
  const id = settings.defaultModel?.trim();
  return provider && id ? { provider, id } : undefined;
}

/**
 * Fork-compaction (retcon target) model, highest wins: `splice.model` >
 * session `ctx.model` > Pi settings defaults > builtin default.
 */
export function resolveSpliceModel(
  ctx: Pick<ExtensionContext, "model">,
  config: Pick<SpliceConfig, "model" | "defaultProvider" | "defaultModel">,
  piDefaults: ModelPair | undefined,
): { provider: string; model: string } {
  if (config.model?.provider && config.model.id) {
    return { provider: config.model.provider, model: config.model.id };
  }
  if (ctx.model?.provider && ctx.model.id) {
    return { provider: ctx.model.provider, model: ctx.model.id };
  }
  if (piDefaults?.provider && piDefaults.id) {
    return { provider: piDefaults.provider, model: piDefaults.id };
  }
  return { provider: config.defaultProvider, model: config.defaultModel };
}

const NO_SHRINKAGE_NOTICE = "pi-graft: fork skipped (net shrinkage < 15%); continuing on current session";
const AUTO_DISPATCH_ARG = "--auto";
const DRY_ARG = "--dry";
const RESUME_PROMPT = "Continue with the task.";
/** A queued `/splice --auto` older than this never fires. */
export const AUTO_PENDING_TTL_MS = 60_000;
/** Shutdown extraction budget: quitting must stay snappy. */
export const SHUTDOWN_EXTRACT_CAP_MS = 3_000;
const DISABLED_NOTICE = "pi-graft splice is disabled in pi-graft.json";

export type RecordReason = "manual" | "splice" | "compact" | "idle" | "mid_session" | "shutdown";

export type RecordOutcome =
  | { status: "appended"; entry: GraftEntryV1; usage?: ExtractUsage; coldRisk?: boolean }
  | { status: "skipped"; reason: string; error?: string };

function cacheRatio(usage: ExtractUsage | undefined): string {
  if (!usage) return "cache n/a";
  const total = usage.input + usage.cacheRead + usage.cacheWrite;
  return total > 0 ? `cache ${Math.round((usage.cacheRead / total) * 100)}%` : "cache n/a";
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

function safe<T>(fn: () => T): T | undefined {
  try {
    return fn();
  } catch {
    return undefined;
  }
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

    let spliceInFlight = false;
    let newRoundsSinceFork = 0;
    let suppressedUntilTokens: number | undefined;
    let failedAtLeafId: string | undefined;
    let shrinkageNotified = false;
    let pendingAutoSplice: { trigger: "idle" | "mid_session"; messageId: string; at: number } | undefined;
    let autoDispatchNotified = false;

    const resetSession = (): void => {
      generation += 1;
      extractAbort?.abort();
      extractAbort = null;
      extractInFlight = null;
      lastFailedLeafId = null;
      recordedMidBand = 0;
      wireSnapshot = undefined;
      spliceInFlight = false;
      newRoundsSinceFork = 0;
      suppressedUntilTokens = undefined;
      failedAtLeafId = undefined;
      shrinkageNotified = false;
      pendingAutoSplice = undefined;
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

      if (extractInFlight) {
        if (!manual) return { status: "skipped", reason: "in_flight" };
        await extractInFlight.catch(() => undefined);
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
      if (opts.budgetMs) signals.push(AbortSignal.timeout(opts.budgetMs));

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

    const runSplice = async (
      ctx: ExtensionContext,
      trigger: TriggerKind,
      opts: { userHint?: string; cmdCtx?: ExtensionCommandContext; dry?: boolean; resumeAfter?: boolean } = {},
    ): Promise<boolean> => {
      if (spliceInFlight) return false;
      if (safe(() => isContextStale(ctx)) !== false) return false;
      const snap = safe(() => ({ branch: ctx.sessionManager.getBranch(), leaf: ctx.sessionManager.getLeafId() }));
      if (!snap?.leaf || snap.branch.length === 0) return false;
      const initialLeafId = snap.leaf;
      const initialMessageId = lastMessageEntryId(snap.branch);
      if (!initialMessageId) return false;

      let config: SpliceConfig;
      try {
        config = (await getConfig(ctx)).splice;
      } catch {
        return false;
      }
      if (!config.enabled) {
        if (trigger === "manual") notify(ctx, DISABLED_NOTICE, "warning");
        return false;
      }
      if (safe(() => isContextStale(ctx)) !== false) return false;
      const usage = safe(() => ctx.getContextUsage());
      const decision = checkPreconditions(
        trigger,
        {
          percent: usage?.percent ?? null,
          tokens: usage?.tokens ?? null,
          newRoundsSinceFork,
          suppressedUntilTokens,
          leafId: initialLeafId,
          failedAtLeafId,
        },
        {
          idleThresholdPercent: config.idleThresholdPercent,
          midSessionThresholdPercent: config.midSessionThresholdPercent,
          minRoundsSinceFork: config.minRoundsSinceFork,
          shrinkageRatio: config.shrinkageRatio,
          suppressedBypassTokens: config.suppressedBypassTokens,
        },
      );
      if (!decision.fire) return false;

      const switchCtx = opts.cmdCtx ?? (canSwitchDirectly(ctx) ? ctx : undefined);
      if (!switchCtx && trigger !== "shutdown") {
        // Automatic triggers run on ExtensionContext (no switchSession):
        // dispatch `/splice --auto` to get a real command context.
        if (trigger === "idle" || trigger === "mid_session") {
          if (pendingAutoSplice?.messageId === initialMessageId) return false;
          pendingAutoSplice = { trigger, messageId: initialMessageId, at: now() };
          const result = await dispatchAutoSplice(pi, trigger, {
            notify: () => {
              if (autoDispatchNotified) return;
              autoDispatchNotified = true;
              notify(ctx, AUTO_DISPATCH_FALLBACK_NOTICE, "warning");
            },
          });
          if (result === "unsupported") {
            pendingAutoSplice = undefined;
            return false;
          }
          return true;
        }
        return false;
      }

      const currentTokens = usage?.tokens ?? null;
      const paths = safe(() => {
        const file = ctx.sessionManager.getSessionFile?.();
        return { file, dir: file ? dirname(file) : (config.fallbackSessionDir ?? ctx.sessionManager.getSessionDir()) };
      });
      if (!paths) return false;

      spliceInFlight = true;
      try {
        // 1. extract → record, on the untouched live prefix, BEFORE compiling.
        await runRecord(ctx, trigger === "shutdown" ? "shutdown" : "splice", {
          ...(trigger === "shutdown" ? { budgetMs: SHUTDOWN_EXTRACT_CAP_MS } : {}),
        });
        if (isContextStale(ctx)) return false;

        // 2. compile from the branch as it stands now (with the fresh entry).
        const freshBranch = ctx.sessionManager.getBranch();
        const anchorMessageId = lastMessageEntryId(freshBranch);
        if (!anchorMessageId) return false;
        const spliceModel = resolveSpliceModel(ctx, config, getPiDefaults(pi));
        const result = await compile({
          cwd: ctx.cwd,
          sessionFile: paths.file,
          sessionDir: paths.dir,
          branch: freshBranch.slice(),
          provider: spliceModel.provider,
          model: spliceModel.model,
          thinking: ctx.thinkingLevel ?? pi.getThinkingLevel() ?? "low",
          tailRounds: trigger === "mid_session" ? config.midSessionTailRounds : config.idleTailRounds,
          userHint: opts.userHint,
          rememberScript: config.rememberScript,
          rememberTimeoutMs: config.rememberTimeoutMs,
          maxTailTokens: config.maxTailTokens,
          maxLineageDepth: config.maxLineageDepth,
          sessionName: safe(() => ctx.sessionManager.getSessionName?.()),
        });

        if (opts.dry) {
          rmSync(result.fork, { force: true });
          const before = currentTokens !== null ? `${currentTokens}` : "?";
          const tg = result.tailGuard.engaged ? ", tail trimmed" : "";
          notify(
            ctx,
            `pi-splice --dry: ${before} -> ~${result.approxTokens} tok, ${result.messageCount} msgs, ` +
              `${result.files.length} files, tail ${result.tailAppended} msgs${tg} (${spliceModel.provider}/${spliceModel.model})`,
            "info",
          );
          return true;
        }
        if (result.tailGuard?.droppedToEmpty) {
          notify(ctx, "pi-graft: tail overflow — forked without verbatim tail to preserve shrinkage", "warning");
        }
        if (trigger !== "manual" && currentTokens !== null) {
          if (!passesShrinkage(currentTokens, result.approxTokens, config.shrinkageRatio)) {
            rmSync(result.fork, { force: true });
            suppressedUntilTokens = nextSuppressionFloor(currentTokens, config.suppressedBypassTokens);
            if (!shrinkageNotified) {
              shrinkageNotified = true;
              notify(ctx, NO_SHRINKAGE_NOTICE, "warning");
            }
            return false;
          }
        }
        // Shutdown: leave the fork on disk for the next `pi --continue`.
        if (trigger === "shutdown") return true;
        if (!switchCtx) return false;

        // 3. switch, unless the conversation moved while compiling.
        if (isContextStale(ctx) || lastMessageEntryId(ctx.sessionManager.getBranch()) !== anchorMessageId) {
          rmSync(result.fork, { force: true });
          return false;
        }
        const switched = await switchFork(switchCtx, result.fork, {
          ...(opts.resumeAfter ? { resumePrompt: RESUME_PROMPT } : {}),
        });
        if (!switched) {
          failedAtLeafId = initialLeafId;
          rmSync(result.fork, { force: true });
          return false;
        }
        const before = currentTokens !== null ? `${currentTokens}` : "?";
        const recovered = result.recoveredSlices?.length ? `, recovered ${result.recoveredSlices.length} prior slice(s)` : "";
        notify(ctx, `pi-splice: forked (${trigger}) ${before} -> ~${result.approxTokens} tok${recovered}`, "info");
        return true;
      } catch (error) {
        // Fail-closed: leave the current session untouched for native compaction.
        failedAtLeafId = initialLeafId;
        if (trigger === "manual") {
          notify(ctx, `pi-splice failed: ${error instanceof Error ? error.message : String(error)}`, "error");
        }
        return false;
      } finally {
        spliceInFlight = false;
      }
    };

    /**
     * Dispatched `--auto` splice on a real command context. Mid-session: stop
     * the run at this turn boundary, then resume on the fork (or here).
     */
    const runAutoSplice = async (cmdCtx: ExtensionCommandContext, trigger: "idle" | "mid_session"): Promise<void> => {
      try {
        if (isContextStale(cmdCtx)) return;
        if (hasUnresolvedToolCalls(cmdCtx.sessionManager.getBranch())) return;
      } catch {
        return;
      }
      let stopped = false;
      if (trigger === "mid_session") {
        try {
          if (!cmdCtx.isIdle()) {
            cmdCtx.abort();
            stopped = true;
            await cmdCtx.waitForIdle();
          }
          if (isContextStale(cmdCtx) || hasUnresolvedToolCalls(cmdCtx.sessionManager.getBranch())) return;
        } catch {
          return;
        }
      }
      const forked = await runSplice(cmdCtx, trigger, { cmdCtx, resumeAfter: stopped });
      if (!forked && stopped) {
        try {
          if (!isContextStale(cmdCtx)) await pi.sendUserMessage(RESUME_PROMPT);
        } catch {
          // best-effort resume
        }
      }
    };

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
      if (kind === "mid_session") {
        // Once per 10-point band above the threshold.
        const band = Math.floor(percent / 10) * 10;
        if (band <= recordedMidBand) return;
        const out = await runRecord(ctx, kind);
        if (out.status === "appended") recordedMidBand = band;
        return;
      }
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
      newRoundsSinceFork += 1;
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
      if (spliceInFlight) return undefined;
      return handleBeforeCompact(
        event,
        ctx,
        async () => (await getConfig(ctx)).splice,
        (signal) => runRecord(ctx, "compact", { signal }),
      );
    });

    // ---------------------------------------------------------------- commands

    const spliceCommand = {
      description: "Record state, compile a fresh retcon fork from session lineage, and switch to it",
      handler: async (args: string, cmdCtx: ExtensionCommandContext) => {
        const trimmed = args.trim();
        if (trimmed === AUTO_DISPATCH_ARG) {
          const pending = pendingAutoSplice;
          pendingAutoSplice = undefined;
          if (!pending || now() - pending.at > AUTO_PENDING_TTL_MS) return;
          await runAutoSplice(cmdCtx, pending.trigger);
          return;
        }
        pendingAutoSplice = undefined;
        const dry = trimmed === DRY_ARG || trimmed.startsWith(`${DRY_ARG} `);
        const hint = dry ? trimmed.slice(DRY_ARG.length).trim() : trimmed;
        await runSplice(cmdCtx, "manual", { userHint: hint || undefined, cmdCtx, dry });
      },
    };
    pi.registerCommand("splice", spliceCommand);
    pi.registerCommand("fork-compact", spliceCommand);

    pi.registerCommand("annotate", {
      description: "Record a cache-warm pi-graft.v1 state checkpoint now (--force re-runs when up to date)",
      handler: async (args, cmdCtx) => {
        const force = args.split(/\s+/).includes("--force");
        const out = await runRecord(cmdCtx, "manual", { force });
        if (out.status === "appended") {
          const e = out.entry;
          const active = e.decisions.filter((d) => d.status === "active").length;
          notify(
            cmdCtx,
            `pi-graft: recorded (${e.topics.join(", ") || "no topics"}; ${active} active decisions; ` +
              `goal: ${e.rolling_state.goal || "n/a"}; ${cacheRatio(out.usage)})`,
            "info",
          );
        } else if (out.reason === "up_to_date") {
          notify(cmdCtx, "pi-graft: already up to date (use /annotate --force to re-run)", "info");
        } else if (out.reason === "empty_session") {
          notify(cmdCtx, "pi-graft: nothing to record yet", "info");
        } else if (out.reason === "disabled") {
          notify(cmdCtx, "pi-graft extraction is disabled in pi-graft.json", "warning");
        } else if (out.reason === "no_headroom") {
          notify(cmdCtx, "pi-graft: no context headroom for a cache-warm checkpoint", "warning");
        } else if (out.reason === "no_model") {
          notify(cmdCtx, "pi-graft: no session model available", "warning");
        } else if (out.reason === "tool_in_flight") {
          notify(cmdCtx, "pi-graft: a tool call is still running; try again after it finishes", "info");
        }
      },
    });

    const graftStatusHandler = async (_args: string, cmdCtx: ExtensionContext): Promise<void> => {
      if (safe(() => isContextStale(cmdCtx)) !== false) return;
      const branch = safe(() => cmdCtx.sessionManager.getBranch());
      if (!branch) return;
      const latestOnBranch = findLatestEntry(branch);
      const latest = latestOnBranch ?? (await inheritedEntry(cmdCtx));
      const window = uncoveredWindow(branch, latestOnBranch);
      if (!latest) {
        notify(cmdCtx, `pi-graft: no records on this branch yet (uncovered: ${window.rounds} rounds)`, "info");
        return;
      }
      const d = latest.data;
      const active = d.decisions.filter((x) => x.status === "active").length;
      const sourceTag = latestOnBranch ? "" : " [inherited from parent]";
      notify(
        cmdCtx,
        [
          `pi-graft (${d.producer_model}, leaf ${d.coverage_end_id.slice(0, 8)})${sourceTag}:`,
          `  goal: ${d.rolling_state.goal || "(none)"}`,
          `  next: ${d.rolling_state.next_step || "(none)"}`,
          `  topics: ${d.topics.join(", ") || "(none)"}`,
          `  decisions: ${active} active / ${d.decisions.length} total | pitfalls: ${d.pitfalls.length} | invariants: ${d.invariants.length} | dead_ends: ${d.dead_ends.length}`,
          `  git: ${d.git_head ? d.git_head.slice(0, 8) : "n/a"} (${d.dirty_files.length} dirty) | uncovered: ${window.rounds} rounds`,
        ].join("\n"),
        "info",
      );
    };
    pi.registerCommand("graft", {
      description: "Show the latest pi-graft.v1 state and uncovered rounds on this branch",
      handler: graftStatusHandler,
    });
    pi.registerCommand("reel", {
      description: "Legacy alias for /graft",
      handler: graftStatusHandler,
    });
  };
}

export default createGraftExtension();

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
