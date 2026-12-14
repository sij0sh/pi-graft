import { rmSync } from "node:fs";
import { dirname } from "node:path";
import type { ExtensionAPI, ExtensionCommandContext, ExtensionContext } from "@earendil-works/pi-coding-agent";
import { compileAndGateFork, type compileSplicedFork } from "./assemble.ts";
import type { AutoTrigger, RecordOutcome, RecordReason } from "./commands.ts";
import {
  type BriefConfig,
  type ModelPair,
  type ModelsConfig,
  resolveBackgroundModel,
  type SpliceConfig,
} from "./config.ts";
import { checkPreconditions, nextSuppressionFloor, type TriggerKind } from "./guards.ts";
import { safe } from "./normalize.ts";
import type { SpliceEnv, SpliceState } from "./splice-model.ts";
import { buildShutdownSpliceJob, resolveSpliceModel } from "./splice-model.ts";

export type { SpliceEnv, SpliceState } from "./splice-model.ts";
export { defaultGetPiDefaults, type ResolvedSpliceModel, resolveSpliceModel } from "./splice-model.ts";

import { endsMidTask, hasUnresolvedToolCalls, lastMessageEntryId, loadLineageEntries, runTookOver } from "./lineage.ts";
import type { NativeSummarizer } from "./native-summary.ts";
import { isEmptyReduced, reduceGraftEntries } from "./schema.ts";
import { appendJobLog, type WorkerSpliceJob } from "./spawn.ts";
import {
  AUTO_DISPATCH_FALLBACK_NOTICE,
  canSwitchDirectly,
  dispatchAutoSplice,
  isContextStale,
  settlesWithin,
  type switchToFork,
} from "./switch.ts";

/**
 * Splice orchestration: record (awaited) → compile → shrinkage gate → switch.
 * State lives in a `SpliceState` owned by `index.ts` so session resets and
 * the compaction hook see the same flags.
 */

const NO_SHRINKAGE_NOTICE = "pi-graft: fork skipped (net shrinkage < 15%); continuing on current session";
const RESUME_PROMPT = "Continue with the task.";
const DISABLED_NOTICE = "pi-graft splice is disabled in pi-graft.json";
/** Consecutive failed automatic splices before one warning. */
export const AUTO_FAILURE_NOTIFY_AFTER = 2;
/** Max wait for an aborted run to settle before the auto splice gives up. */
export const AUTO_WAIT_IDLE_MS = 30_000;
/** Automatic splice outcomes, one JSON line each, under `graft-jobs/`. */
export const SPLICE_LOG = "splice.log";

export function defaultSpliceLog(event: Record<string, unknown>): void {
  appendJobLog(SPLICE_LOG, event);
}
/** In-process shutdown extraction budget (fallback when no detached worker). */
export const SHUTDOWN_EXTRACT_CAP_MS = 3_000;

export function createSpliceRunner(env: SpliceEnv) {
  const { pi, state, getSpliceConfig, runRecord, notify, compile, switchFork, getPiDefaults, now } = env;
  const log = (event: Record<string, unknown>): void => {
    try {
      (env.log ?? defaultSpliceLog)(event);
    } catch {
      // logging never breaks a splice
    }
  };
  const sessionIdOf = (ctx: ExtensionContext): string | undefined => safe(() => ctx.sessionManager.getSessionId());

  /**
   * Logs an automatic splice outcome. Any failure past the gate pauses
   * automatic splicing until the context grows `suppressedBypassTokens`, so a
   * failure that repeats cannot abort the run every turn; the second failure
   * in a row warns once.
   */
  const settleAuto = (
    ctx: ExtensionContext,
    trigger: TriggerKind,
    ok: boolean,
    reason: string,
    currentTokens: number | null,
    config: SpliceConfig,
    extra: Record<string, unknown> = {},
  ): boolean => {
    log({
      sessionId: sessionIdOf(ctx),
      trigger,
      outcome: ok ? "forked" : "failed",
      reason,
      tokens: currentTokens,
      ...extra,
    });
    if (ok) {
      state.consecutiveAutoFailures = 0;
      state.autoFailureNotified = false;
      return true;
    }
    if (trigger === "shutdown" || reason === "stale_context") return false;
    state.consecutiveAutoFailures += 1;
    if (currentTokens !== null) {
      state.suppressedUntilTokens = nextSuppressionFloor(currentTokens, config.suppressedBypassTokens);
    }
    // No-shrinkage has its own notice.
    if (
      reason !== "no_shrinkage" &&
      state.consecutiveAutoFailures >= AUTO_FAILURE_NOTIFY_AFTER &&
      !state.autoFailureNotified
    ) {
      state.autoFailureNotified = true;
      notify(
        ctx,
        `pi-graft: auto-splice failed ${state.consecutiveAutoFailures}x in a row (${reason}); paused until context grows ${config.suppressedBypassTokens} tokens`,
        "warning",
      );
    }
    return false;
  };

  const briefOf = async (ctx: ExtensionContext): Promise<BriefConfig> => {
    const fallback: BriefConfig = { nativeSummary: "fallback", nativeSummaryMaxTokens: 2_000 };
    try {
      return (await env.getBriefConfig?.(ctx)) ?? fallback;
    } catch {
      return fallback;
    }
  };

  /** Shared pre-compile gate: snapshot, config, preconditions. */
  const gate = async (ctx: ExtensionContext, trigger: TriggerKind, fromAutoSplice = false) => {
    if (state.spliceInFlight || (state.autoSpliceActive && !fromAutoSplice)) return undefined;
    if (safe(() => isContextStale(ctx)) !== false) return undefined;
    const snap = safe(() => ({ branch: ctx.sessionManager.getBranch(), leaf: ctx.sessionManager.getLeafId() }));
    if (!snap?.leaf || snap.branch.length === 0) return undefined;
    const initialLeafId = snap.leaf;
    const initialMessageId = lastMessageEntryId(snap.branch);
    if (!initialMessageId) return undefined;

    let config: SpliceConfig;
    try {
      config = await getSpliceConfig(ctx);
    } catch {
      return undefined;
    }
    if (!config.enabled) {
      if (trigger === "manual") notify(ctx, DISABLED_NOTICE, "warning");
      return undefined;
    }
    if (safe(() => isContextStale(ctx)) !== false) return undefined;
    const usage = safe(() => ctx.getContextUsage());
    const decision = checkPreconditions(
      trigger,
      {
        percent: usage?.percent ?? null,
        tokens: usage?.tokens ?? null,
        newRoundsSinceFork: state.newRoundsSinceFork,
        suppressedUntilTokens: state.suppressedUntilTokens,
        leafId: initialLeafId,
        failedAtLeafId: state.failedAtLeafId,
      },
      {
        minRoundsSinceFork: config.minRoundsSinceFork,
        shrinkageRatio: config.shrinkageRatio,
        suppressedBypassTokens: config.suppressedBypassTokens,
        onIdle: config.onIdle,
        onShutdown: config.onShutdown,
        onMidSession: config.onMidSession,
      },
    );
    if (!decision.fire) return undefined;
    return { config, usage, initialLeafId, initialMessageId };
  };

  /**
   * Shutdown plan for the detached worker: same gates as an in-process
   * shutdown splice, frozen into plain data. Undefined = do not fork.
   */
  const planShutdown = async (ctx: ExtensionContext): Promise<WorkerSpliceJob | undefined> => {
    const g = await gate(ctx, "shutdown");
    if (!g) return undefined;
    const { config, usage } = g;
    const piDefaults = safe(() => getPiDefaults(pi));
    const spliceModel = resolveSpliceModel(ctx, config, piDefaults);
    if (!spliceModel) return undefined;
    return buildShutdownSpliceJob({
      config,
      currentTokens: usage?.tokens ?? null,
      thinking: ctx.thinkingLevel ?? pi.getThinkingLevel() ?? "low",
      spliceModel,
      brief: await briefOf(ctx),
      models: await Promise.resolve(env.getModelsConfig?.(ctx)).catch(() => undefined),
      sessionModel: safe(() => ctx.model),
      piDefaults,
      sessionThinking: ctx.thinkingLevel ?? pi.getThinkingLevel() ?? "low",
    });
  };

  const runSplice = async (
    ctx: ExtensionContext,
    trigger: TriggerKind,
    opts: {
      userHint?: string;
      cmdCtx?: ExtensionCommandContext;
      dry?: boolean;
      resumeAfter?: boolean;
      fromAutoSplice?: boolean;
    } = {},
  ): Promise<boolean> => {
    const g = await gate(ctx, trigger, opts.fromAutoSplice);
    if (!g) return false;
    const { config, usage, initialLeafId, initialMessageId } = g;

    const switchCtx = opts.cmdCtx ?? (canSwitchDirectly(ctx) ? ctx : undefined);
    if (!switchCtx && trigger !== "shutdown") {
      // Automatic triggers run on ExtensionContext (no switchSession):
      // dispatch `/splice --auto` to get a real command context.
      if (trigger === "idle" || trigger === "mid_session") {
        if (state.pendingAutoSplice?.messageId === initialMessageId) return false;
        state.pendingAutoSplice = { trigger, messageId: initialMessageId, at: now() };
        const result = await dispatchAutoSplice(pi, {
          notify: () => {
            if (state.autoDispatchNotified) return;
            state.autoDispatchNotified = true;
            notify(ctx, AUTO_DISPATCH_FALLBACK_NOTICE, "warning");
          },
        });
        if (result === "unsupported") {
          state.pendingAutoSplice = undefined;
          return false;
        }
        return true;
      }
      return false;
    }

    const currentTokens = usage?.tokens ?? null;
    // Outcome of an attempt past the gate: manual runs report via notify instead.
    const done = (ok: boolean, reason: string, extra?: Record<string, unknown>): boolean =>
      trigger === "manual" ? ok : settleAuto(ctx, trigger, ok, reason, currentTokens, config, extra);
    const paths = safe(() => {
      const file = ctx.sessionManager.getSessionFile?.();
      return { file, dir: file ? dirname(file) : (config.fallbackSessionDir ?? ctx.sessionManager.getSessionDir()) };
    });
    if (!paths) return done(false, "no_session_paths");

    state.spliceInFlight = true;
    try {
      // 1. extract → record, on the untouched live prefix, BEFORE compiling.
      await runRecord(ctx, trigger === "shutdown" ? "shutdown" : "splice", {
        ...(trigger === "shutdown" ? { budgetMs: SHUTDOWN_EXTRACT_CAP_MS } : {}),
      });
      if (isContextStale(ctx)) return done(false, "stale_context");

      // 2. compile from the branch as it stands now (with the fresh entry).
      const freshBranch = ctx.sessionManager.getBranch();
      const brief = await briefOf(ctx);
      const summarize = brief.nativeSummary !== "off" ? safe(() => env.createSummarizer?.(ctx)) : undefined;
      const loaded = loadLineageEntries(paths.file, freshBranch, {
        maxLineageDepth: config.maxLineageDepth,
      });
      const ledgerEmpty =
        loaded.entries.length === 0 || isEmptyReduced(reduceGraftEntries(loaded.entries.map((e) => e.data)));
      const anchorMessageId = lastMessageEntryId(freshBranch);
      if (!anchorMessageId) return done(false, "no_anchor");
      const spliceModel = resolveSpliceModel(ctx, config, getPiDefaults(pi));
      if (!spliceModel) return done(false, "no_model");
      const gated = await compileAndGateFork(
        {
          cwd: ctx.cwd,
          sessionFile: paths.file,
          sessionDir: paths.dir,
          branch: freshBranch.slice(),
          api: spliceModel.api,
          provider: spliceModel.provider,
          model: spliceModel.model,
          thinking: ctx.thinkingLevel ?? pi.getThinkingLevel() ?? "low",
          tailRounds: trigger === "mid_session" ? config.midSessionTailRounds : config.idleTailRounds,
          userHint: opts.userHint,
          rememberScript: config.rememberScript,
          rememberTimeoutMs: config.rememberTimeoutMs,
          maxTailTokens: config.maxTailTokens,
          maxLineageDepth: config.maxLineageDepth,
          maxRecoveredTokens: config.maxRecoveredTokens,
          sessionName: safe(() => ctx.sessionManager.getSessionName?.()),
          nativeSummary: {
            mode: brief.nativeSummary,
            maxTokens: brief.nativeSummaryMaxTokens,
            staleRounds: config.compactMaxUncoveredRounds,
            ...(summarize ? { summarize } : {}),
          },
        },
        {
          emptyLedger: trigger !== "manual" && ledgerEmpty,
          hasSummarizer: Boolean(summarize),
          currentTokens,
          shrinkageRatio: config.shrinkageRatio,
          applyShrinkage: trigger !== "manual",
        },
        compile,
      );
      if ("skip" in gated) {
        const skipped = gated.result;
        const ns = skipped?.nativeSummary ? { nativeSummary: skipped.nativeSummary } : {};
        if (gated.skip === "no_shrinkage") {
          if (!state.shrinkageNotified) {
            state.shrinkageNotified = true;
            notify(ctx, NO_SHRINKAGE_NOTICE, "warning");
          }
          return done(false, "no_shrinkage", {
            parentApproxTokens: skipped?.parentApproxTokens,
            approxTokens: skipped?.approxTokens,
            ...ns,
          });
        }
        return done(false, "empty_ledger", ns);
      }
      const result = gated.result;
      const ns = result.nativeSummary ? { nativeSummary: result.nativeSummary } : {};
      if (result.nativeSummary?.status === "failed" && trigger === "manual") {
        notify(
          ctx,
          `pi-graft: native summary failed (${result.nativeSummary.error}); brief uses the ledger only`,
          "warning",
        );
      }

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
      // Shutdown: leave the fork on disk for the next `pi --continue`.
      if (trigger === "shutdown") return done(true, "fork_left", ns);
      if (!switchCtx) return done(false, "no_switch_context");

      // 3. switch, unless the conversation moved while compiling.
      if (isContextStale(ctx) || lastMessageEntryId(ctx.sessionManager.getBranch()) !== anchorMessageId) {
        rmSync(result.fork, { force: true });
        return done(false, "conversation_moved");
      }
      const switched = await switchFork(switchCtx, result.fork, {
        ...(opts.resumeAfter ? { resumePrompt: RESUME_PROMPT } : {}),
      });
      if (!switched) {
        state.failedAtLeafId = initialLeafId;
        rmSync(result.fork, { force: true });
        return done(false, "switch_failed");
      }
      const before = currentTokens !== null ? `${currentTokens}` : "?";
      const recovered = result.recoveredSlices?.length
        ? `, recovered ${result.recoveredSlices.length} prior slice(s)`
        : "";
      notify(ctx, `pi-splice: forked (${trigger}) ${before} -> ~${result.approxTokens} tok${recovered}`, "info");
      return done(true, "forked", { approxTokens: result.approxTokens, ...ns });
    } catch (error) {
      // Fail-closed: leave the current session untouched for native compaction.
      state.failedAtLeafId = initialLeafId;
      const message = error instanceof Error ? error.message : String(error);
      if (trigger === "manual") {
        notify(ctx, `pi-splice failed: ${message}`, "error");
      }
      return done(false, "error", { error: message.slice(0, 500) });
    } finally {
      state.spliceInFlight = false;
    }
  };

  /**
   * Dispatched `--auto` splice on a real command context. Mid-session: stop
   * the run at this turn boundary, then resume on the fork (or here).
   */
  const runAutoSplice = async (cmdCtx: ExtensionCommandContext, trigger: AutoTrigger): Promise<void> => {
    // Claim the splice BEFORE abort/waitForIdle: waitForIdle fires agent_settled,
    // whose handler must not see an idle splice slot and compile the same leaf again.
    if (state.spliceInFlight || state.autoSpliceActive) return;
    state.autoSpliceActive = true;
    try {
      try {
        if (isContextStale(cmdCtx)) return;
        if (hasUnresolvedToolCalls(cmdCtx.sessionManager.getBranch())) return;
      } catch {
        return;
      }
      let stopped = false;
      if (trigger === "mid_session") {
        const skip = (reason: string): void =>
          log({ sessionId: sessionIdOf(cmdCtx), trigger, outcome: "skipped", reason });
        try {
          if (!cmdCtx.isIdle()) {
            const beforeAbort = lastMessageEntryId(cmdCtx.sessionManager.getBranch());
            cmdCtx.abort();
            stopped = true;
            // Abort fires other extensions' run-end hooks, which may start a new
            // run (e.g. a commit reminder): never wait out someone else's run.
            if (!(await settlesWithin(cmdCtx, env.waitIdleMs ?? AUTO_WAIT_IDLE_MS))) return skip("wait_idle_timeout");
            if (isContextStale(cmdCtx)) return;
            if (runTookOver(cmdCtx.sessionManager.getBranch(), beforeAbort)) return skip("run_took_over");
          }
          if (isContextStale(cmdCtx) || hasUnresolvedToolCalls(cmdCtx.sessionManager.getBranch())) return;
        } catch {
          return;
        }
      }
      const forked = await runSplice(cmdCtx, trigger, { cmdCtx, resumeAfter: stopped, fromAutoSplice: true });
      // Resume only a run this splice actually stopped mid-task; never prod an
      // agent that already finished on its own.
      if (!forked && stopped && safe(() => endsMidTask(cmdCtx.sessionManager.getBranch()))) {
        try {
          if (!isContextStale(cmdCtx)) await pi.sendUserMessage(RESUME_PROMPT);
        } catch {
          // best-effort resume
        }
      }
    } finally {
      state.autoSpliceActive = false;
    }
  };

  return { runSplice, runAutoSplice, planShutdown };
}
