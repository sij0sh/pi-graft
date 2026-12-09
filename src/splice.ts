import { dirname } from "node:path";
import { rmSync } from "node:fs";
import type {
  ExtensionAPI,
  ExtensionCommandContext,
  ExtensionContext,
} from "@earendil-works/pi-coding-agent";
import type { compileSplicedFork } from "./assemble.ts";
import type { AutoTrigger, RecordOutcome, RecordReason } from "./commands.ts";
import type { ModelPair, SpliceConfig } from "./config.ts";
import { checkPreconditions, nextSuppressionFloor, passesAlignedShrinkage, type TriggerKind } from "./guards.ts";
import { hasUnresolvedToolCalls, lastMessageEntryId, loadLineageEntries } from "./lineage.ts";
import { isEmptyReduced, reduceGraftEntries } from "./schema.ts";
import type { WorkerSpliceJob } from "./spawn.ts";
import {
  AUTO_DISPATCH_FALLBACK_NOTICE,
  canSwitchDirectly,
  dispatchAutoSplice,
  isContextStale,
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
/** In-process shutdown extraction budget (fallback when no detached worker). */
export const SHUTDOWN_EXTRACT_CAP_MS = 3_000;

export function safe<T>(fn: () => T): T | undefined {
  try {
    return fn();
  } catch {
    return undefined;
  }
}

export function defaultGetPiDefaults(pi: ExtensionAPI): ModelPair | undefined {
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

export interface SpliceState {
  spliceInFlight: boolean;
  /** Set for the whole `/splice --auto` run, incl. abort + waitForIdle, before spliceInFlight. */
  autoSpliceActive: boolean;
  newRoundsSinceFork: number;
  suppressedUntilTokens: number | undefined;
  failedAtLeafId: string | undefined;
  shrinkageNotified: boolean;
  pendingAutoSplice: { trigger: AutoTrigger; messageId: string; at: number } | undefined;
  autoDispatchNotified: boolean;
}

export interface SpliceEnv {
  pi: ExtensionAPI;
  state: SpliceState;
  getSpliceConfig(ctx: ExtensionContext): Promise<SpliceConfig>;
  runRecord(ctx: ExtensionContext, reason: RecordReason, opts?: { budgetMs?: number }): Promise<RecordOutcome>;
  notify(ctx: ExtensionContext, text: string, level: "info" | "warning" | "error"): void;
  compile: typeof compileSplicedFork;
  switchFork: typeof switchToFork;
  getPiDefaults(pi: ExtensionAPI): ModelPair | undefined;
  now(): number;
}

export function createSpliceRunner(env: SpliceEnv) {
  const { pi, state, getSpliceConfig, runRecord, notify, compile, switchFork, getPiDefaults, now } = env;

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
        idleThresholdPercent: config.idleThresholdPercent,
        midSessionThresholdPercent: config.midSessionThresholdPercent,
        minRoundsSinceFork: config.minRoundsSinceFork,
        shrinkageRatio: config.shrinkageRatio,
        suppressedBypassTokens: config.suppressedBypassTokens,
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
    const spliceModel = resolveSpliceModel(ctx, config, getPiDefaults(pi));
    return {
      provider: spliceModel.provider,
      model: spliceModel.model,
      thinking: ctx.thinkingLevel ?? pi.getThinkingLevel() ?? "low",
      tailRounds: config.idleTailRounds,
      currentTokens: usage?.tokens ?? null,
      shrinkageRatio: config.shrinkageRatio,
      maxTailTokens: config.maxTailTokens,
      maxLineageDepth: config.maxLineageDepth,
      maxRecoveredTokens: config.maxRecoveredTokens,
      rememberScript: config.rememberScript,
      rememberTimeoutMs: config.rememberTimeoutMs,
    };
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
    const paths = safe(() => {
      const file = ctx.sessionManager.getSessionFile?.();
      return { file, dir: file ? dirname(file) : (config.fallbackSessionDir ?? ctx.sessionManager.getSessionDir()) };
    });
    if (!paths) return false;

    state.spliceInFlight = true;
    try {
      // 1. extract → record, on the untouched live prefix, BEFORE compiling.
      await runRecord(ctx, trigger === "shutdown" ? "shutdown" : "splice", {
        ...(trigger === "shutdown" ? { budgetMs: SHUTDOWN_EXTRACT_CAP_MS } : {}),
      });
      if (isContextStale(ctx)) return false;

      // 2. compile from the branch as it stands now (with the fresh entry).
      const freshBranch = ctx.sessionManager.getBranch();
      if (trigger !== "manual") {
        const loaded = loadLineageEntries(paths.file, freshBranch, {
          maxLineageDepth: config.maxLineageDepth,
        });
        const reduced = reduceGraftEntries(loaded.entries.map((e) => e.data));
        if (loaded.entries.length === 0 || isEmptyReduced(reduced)) return false;
      }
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
        maxRecoveredTokens: config.maxRecoveredTokens,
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
        if (!passesAlignedShrinkage(currentTokens, result.parentApproxTokens, result.approxTokens, config.shrinkageRatio)) {
          rmSync(result.fork, { force: true });
          state.suppressedUntilTokens = nextSuppressionFloor(currentTokens, config.suppressedBypassTokens);
          if (!state.shrinkageNotified) {
            state.shrinkageNotified = true;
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
        state.failedAtLeafId = initialLeafId;
        rmSync(result.fork, { force: true });
        return false;
      }
      const before = currentTokens !== null ? `${currentTokens}` : "?";
      const recovered = result.recoveredSlices?.length ? `, recovered ${result.recoveredSlices.length} prior slice(s)` : "";
      notify(ctx, `pi-splice: forked (${trigger}) ${before} -> ~${result.approxTokens} tok${recovered}`, "info");
      return true;
    } catch (error) {
      // Fail-closed: leave the current session untouched for native compaction.
      state.failedAtLeafId = initialLeafId;
      if (trigger === "manual") {
        notify(ctx, `pi-splice failed: ${error instanceof Error ? error.message : String(error)}`, "error");
      }
      return false;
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
      const forked = await runSplice(cmdCtx, trigger, { cmdCtx, resumeAfter: stopped, fromAutoSplice: true });
      if (!forked && stopped) {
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
