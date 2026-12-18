import { rmSync } from "node:fs";
import { dirname } from "node:path";
import type { ExtensionCommandContext, ExtensionContext } from "@earendil-works/pi-coding-agent";
import { compileAndGateFork } from "./assemble.ts";
import type { SpliceConfig } from "./config.ts";
import { checkPreconditions, nextSuppressionFloor, type TriggerKind } from "./guards.ts";
import { isContextStale, safe } from "./normalize.ts";
import { type AutoTrigger, resolveSpliceModel, type SpliceEnv } from "./splice-model.ts";

export type { SpliceEnv, SpliceState } from "./splice-model.ts";
export { defaultGetPiDefaults, type ResolvedSpliceModel, resolveSpliceModel } from "./splice-model.ts";

import { endsMidTask, hasUnresolvedToolCalls, lastMessageEntryId, loadLineageEntries, runTookOver } from "./lineage.ts";
import { isEmptyReduced, reduceGraftEntries } from "./schema.ts";
import { AUTO_DISPATCH_FALLBACK_NOTICE, canSwitchDirectly, dispatchAutoSplice, settlesWithin } from "./switch.ts";

/**
 * Splice orchestration: record (awaited) → compile → shrinkage gate → switch.
 * State lives in a `SpliceState` owned by `index.ts` so session resets and
 * the compaction hook see the same flags.
 */

const NO_SHRINKAGE_NOTICE = "pi-graft: fork skipped (net shrinkage < 15%); continuing on current session";
const RESUME_PROMPT = "Continue with the task.";
/** Consecutive failed automatic splices before one warning. */
export const AUTO_FAILURE_NOTIFY_AFTER = 2;
/** Max wait for an aborted run to settle before the auto splice gives up. */
export const AUTO_WAIT_IDLE_MS = 30_000;
/** In-process shutdown extraction budget. */
export const SHUTDOWN_EXTRACT_CAP_MS = 3_000;

const FATAL_RETCON_CODES = new Set([
  "INVALID_CHECKPOINT",
  "INVALID_HARNESS",
  "INVALID_DIALECT",
  "DIALECT_INCOMPATIBLE",
  "INVALID_CONFIG",
]);
const FATAL_MODULE_CODES = new Set(["ERR_MODULE_NOT_FOUND", "MODULE_NOT_FOUND"]);
const FATAL_MESSAGE_RE = /Cannot find (?:package|module)|is required for piRunner|no tool \w+/i;

/** Deterministic environment/contract failures (missing peer SDK, invalid checkpoint/dialect) that fail identically on retry. */
function isFatalCompileError(error: unknown): boolean {
  if (!error || typeof error !== "object") return false;
  const err = error as { code?: unknown; message?: unknown; cause?: unknown };
  const code = typeof err.code === "string" ? err.code : "";
  if (FATAL_RETCON_CODES.has(code) || FATAL_MODULE_CODES.has(code)) return true;
  const causeCode = err.cause && typeof err.cause === "object" ? (err.cause as { code?: unknown }).code : undefined;
  if (typeof causeCode === "string" && FATAL_MODULE_CODES.has(causeCode)) return true;
  return typeof err.message === "string" && FATAL_MESSAGE_RE.test(err.message);
}

export function createSpliceRunner(env: SpliceEnv) {
  const { pi, state, getSpliceConfig, runRecord, notify, compile, switchFork, getPiDefaults, now } = env;
  const log = (event: Record<string, unknown>): void => {
    if (env.log) {
      try {
        env.log(event);
      } catch {
        // logging never breaks a splice
      }
      return;
    }
    if (process.env.PI_GRAFT_DEBUG) {
      console.error(`[pi-graft] splice ${JSON.stringify(event)}`);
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
    if (trigger === "shutdown" || reason === "stale_context" || reason === "fatal_error") return false;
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

  /** Shared pre-compile gate: snapshot, config, preconditions. */
  const gate = async (ctx: ExtensionContext, trigger: TriggerKind, fromAutoSplice = false) => {
    if (state.fatalError) return undefined;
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
    if (!config.enabled) return undefined;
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

  const runSplice = async (
    ctx: ExtensionContext,
    trigger: TriggerKind,
    opts: {
      cmdCtx?: ExtensionCommandContext;
      resumeAfter?: boolean;
      fromAutoSplice?: boolean;
      skipExtract?: boolean;
    } = {},
  ): Promise<boolean> => {
    const g = await gate(ctx, trigger, opts.fromAutoSplice);
    if (!g) return false;
    const { config, usage, initialLeafId, initialMessageId } = g;

    const switchCtx = opts.cmdCtx ?? (canSwitchDirectly(ctx) ? ctx : undefined);
    if (!switchCtx && trigger !== "shutdown") {
      // Automatic triggers run on ExtensionContext (no switchSession):
      // dispatch the internal auto-splice command to get a real command context.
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
    const done = (ok: boolean, reason: string, extra?: Record<string, unknown>): boolean =>
      settleAuto(ctx, trigger, ok, reason, currentTokens, config, extra);
    const paths = safe(() => {
      const file = ctx.sessionManager.getSessionFile?.();
      return { file, dir: file ? dirname(file) : ctx.sessionManager.getSessionDir() };
    });
    if (!paths) return done(false, "no_session_paths");
    // Fast-fail before an LLM extraction when no target model is resolvable.
    if (!resolveSpliceModel(ctx, config, getPiDefaults(pi))) return done(false, "no_model");

    state.spliceInFlight = true;
    try {
      // 1. extract → record, on the untouched live prefix, BEFORE compiling.
      if (!opts.skipExtract) {
        await runRecord(ctx, trigger === "shutdown" ? "shutdown" : "splice", {
          ...(trigger === "shutdown" ? { budgetMs: SHUTDOWN_EXTRACT_CAP_MS } : {}),
        });
      }
      if (isContextStale(ctx)) return done(false, "stale_context");

      // 2. compile from the branch as it stands now (with the fresh entry).
      const freshBranch = ctx.sessionManager.getBranch();
      if (lastMessageEntryId(freshBranch) !== initialMessageId) {
        return done(false, "conversation_moved");
      }
      const loaded = loadLineageEntries(paths.file, freshBranch, {
        maxLineageDepth: config.maxLineageDepth,
      });
      const ledgerEmpty =
        loaded.entries.length === 0 || isEmptyReduced(reduceGraftEntries(loaded.entries.map((e) => e.data)));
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
          maxTailTokens: config.maxTailTokens,
          maxLineageDepth: config.maxLineageDepth,
          sessionName: safe(() => ctx.sessionManager.getSessionName?.()),
        },
        {
          emptyLedger: ledgerEmpty,
          currentTokens,
          shrinkageRatio: config.shrinkageRatio,
        },
        compile,
      );
      if ("skip" in gated) {
        const skipped = gated.result;
        if (gated.skip === "no_shrinkage") {
          if (!state.shrinkageNotified) {
            state.shrinkageNotified = true;
            notify(ctx, NO_SHRINKAGE_NOTICE, "warning");
          }
          return done(false, "no_shrinkage", {
            parentApproxTokens: skipped?.parentApproxTokens,
            approxTokens: skipped?.approxTokens,
          });
        }
        return done(false, "empty_ledger");
      }
      const result = gated.result;
      if (result.tailGuard?.droppedToEmpty) {
        notify(ctx, "pi-graft: tail overflow — forked without verbatim tail to preserve shrinkage", "warning");
      }
      // Shutdown: leave the fork on disk for the next `pi --continue`.
      if (trigger === "shutdown") return done(true, "fork_left");

      // 3. switch, unless the conversation moved or another run started while extracting/compiling.
      const targetCtx = switchCtx as ExtensionCommandContext;
      const moved = lastMessageEntryId(ctx.sessionManager.getBranch()) !== initialMessageId;
      const busy = !opts.resumeAfter && safe(() => targetCtx.isIdle?.()) === false;
      if (isContextStale(ctx) || moved || busy) {
        rmSync(result.fork, { force: true });
        return done(false, moved ? "conversation_moved" : busy ? "not_idle" : "stale_context");
      }
      // Shutdown returned above; non-shutdown paths only reach here with a switch context.
      const switched = await switchFork(targetCtx, result.fork, {
        ...(opts.resumeAfter ? { resumePrompt: RESUME_PROMPT } : {}),
      });
      if (!switched) {
        state.failedAtLeafId = initialLeafId;
        rmSync(result.fork, { force: true });
        return done(false, "switch_failed");
      }
      const before = currentTokens !== null ? `${currentTokens}` : "?";
      notify(ctx, `pi-splice: forked (${trigger}) ${before} -> ~${result.approxTokens} tok`, "info");
      return done(true, "forked", { approxTokens: result.approxTokens });
    } catch (error) {
      // Fail-closed: leave the current session untouched for native compaction.
      state.failedAtLeafId = initialLeafId;
      const message = error instanceof Error ? error.message : String(error);
      if (isFatalCompileError(error)) {
        state.fatalError = message.slice(0, 500);
        state.autoFailureNotified = true;
        notify(ctx, `pi-graft: auto-splice disabled for this session (${message.slice(0, 200)})`, "error");
        return done(false, "fatal_error", { fatal: true, error: state.fatalError });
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
  const runAutoSplice = async (
    cmdCtx: ExtensionCommandContext,
    trigger: AutoTrigger,
    expectedMessageId?: string,
  ): Promise<void> => {
    // Claim the splice BEFORE abort/waitForIdle: waitForIdle fires agent_settled,
    // whose handler must not see an idle splice slot and compile the same leaf again.
    if (state.spliceInFlight || state.autoSpliceActive) return;
    state.autoSpliceActive = true;
    try {
      const skip = (reason: string): void =>
        log({ sessionId: sessionIdOf(cmdCtx), trigger, outcome: "skipped", reason });
      try {
        if (isContextStale(cmdCtx)) return;
        const branch = cmdCtx.sessionManager.getBranch();
        if (hasUnresolvedToolCalls(branch)) return;
        if (trigger === "idle") {
          if (!cmdCtx.isIdle()) return skip("not_idle");
          if (expectedMessageId !== undefined && lastMessageEntryId(branch) !== expectedMessageId) {
            return skip("conversation_moved");
          }
        }
      } catch {
        return;
      }
      let stopped = false;
      if (trigger === "mid_session") {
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

  return { runSplice, runAutoSplice };
}
