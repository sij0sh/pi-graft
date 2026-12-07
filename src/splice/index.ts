import { dirname } from "node:path";
import { rmSync } from "node:fs";
import type {
  ExtensionAPI,
  ExtensionCommandContext,
  ExtensionContext,
} from "@earendil-works/pi-coding-agent";
import { compileSplicedFork } from "./assemble.ts";
import type { ModelPair, SpliceConfig } from "../shared/config.ts";
import { loadConfig as defaultLoadConfig } from "../shared/config.ts";
import { checkPreconditions, nextSuppressionFloor, passesShrinkage, type TriggerKind } from "./guards.ts";
import { hasUnresolvedToolCalls } from "../shared/lineage.ts";
import { lastMessageEntryId, requestLedgerFlush } from "../shared/flush.ts";
import {
  AUTO_DISPATCH_FALLBACK_NOTICE,
  canDispatchCommand,
  canSwitchDirectly,
  dispatchAutoSplice,
  isContextStale,
  switchToFork,
} from "./switch.ts";

export interface SpliceDependencies {
  loadConfig?: (ctx: ExtensionContext) => Promise<SpliceConfig | { splice: SpliceConfig }>;
  compile?: typeof compileSplicedFork;
  switchToFork?: typeof switchToFork;
  getPiDefaults?: (pi: ExtensionAPI) => ModelPair | undefined;
}

function unwrapSpliceConfig(raw: SpliceConfig | { splice: SpliceConfig }): SpliceConfig {
  if (raw && typeof raw === "object" && "splice" in raw) {
    return (raw as { splice: SpliceConfig }).splice;
  }
  return raw as SpliceConfig;
}

function defaultGetPiDefaults(pi: ExtensionAPI): ModelPair | undefined {
  const settings = pi.getSettings();
  const provider = settings.defaultProvider?.trim();
  const id = settings.defaultModel?.trim();
  return provider && id ? { provider, id } : undefined;
}

/**
 * Resolves the fork-compaction model in one explicit chain (highest wins):
 * `splice.model` from pi-graft.json > Pi `settings.json` defaults
 * (`defaultProvider`/`defaultModel`) > session `ctx.model` > builtin
 * `defaultProvider`/`defaultModel`. Returns plain pass-through strings —
 * no registry gating; downstream `resolveDialect`/retcon owns the pair.
 */
export function resolveSpliceModel(
  ctx: Pick<ExtensionContext, "model">,
  config: Pick<SpliceConfig, "model" | "defaultProvider" | "defaultModel">,
  piDefaults: ModelPair | undefined,
): { provider: string; model: string } {
  if (config.model?.provider && config.model.id) {
    return { provider: config.model.provider, model: config.model.id };
  }
  if (piDefaults?.provider && piDefaults.id) {
    return { provider: piDefaults.provider, model: piDefaults.id };
  }
  if (ctx.model?.provider && ctx.model.id) {
    return { provider: ctx.model.provider, model: ctx.model.id };
  }
  return { provider: config.defaultProvider, model: config.defaultModel };
}

const NO_SHRINKAGE_NOTICE = "pi-splice: fork skipped (net shrinkage < 15%); continuing on current session";
const AUTO_DISPATCH_ARG = "--auto";
const DISABLED_NOTICE = "pi-graft splice is disabled in pi-graft.json";

/**
 * Thin Layer-3 fork-compactor. Holds no database and never imports pi-graft
 * ledger runtime code: it reads `pi-graft.v1` entries off Pi's append-only
 * session lineage, compiles a fresh session through retcon, and switches Pi
 * onto the fork.
 */
export function createSpliceExtension(deps: SpliceDependencies = {}) {
  const resolveConfig = deps.loadConfig ?? defaultLoadConfig;
  const compile = deps.compile ?? compileSplicedFork;
  const switchFork = deps.switchToFork ?? switchToFork;
  const getPiDefaults = deps.getPiDefaults ?? defaultGetPiDefaults;

  return function piSplice(pi: ExtensionAPI): void {
    let inFlight = false;
    let newRoundsSinceFork = 0;
    let suppressedUntilTokens: number | undefined;
    let failedAtLeafId: string | undefined;
    let shrinkageNotified = false;
    let pendingAutoSplice: { trigger: "idle" | "mid_session"; messageId: string } | undefined;

    const resetSessionCounters = (): void => {
      inFlight = false;
      newRoundsSinceFork = 0;
      suppressedUntilTokens = undefined;
      failedAtLeafId = undefined;
      shrinkageNotified = false;
      pendingAutoSplice = undefined;
    };

    const runSplice = async (
      ctx: ExtensionContext,
      trigger: TriggerKind,
      opts: { userHint?: string; cmdCtx?: ExtensionCommandContext } = {},
    ): Promise<boolean> => {
      if (inFlight) return false;
      try {
        if (isContextStale(ctx)) return false;
      } catch {
        return false;
      }
      // Pre-try section: every captured-ctx touch must degrade to `false`
      // instead of throwing (manual command handlers have no catch).
      let initialBranch: ReturnType<ExtensionContext["sessionManager"]["getBranch"]>;
      let initialLeafId: string | null;
      try {
        initialBranch = ctx.sessionManager.getBranch();
        initialLeafId = ctx.sessionManager.getLeafId();
      } catch {
        return false;
      }
      if (!initialLeafId || initialBranch.length === 0) return false;
      const initialMessageId = lastMessageEntryId(initialBranch);
      if (!initialMessageId) return false;

      let config: SpliceConfig;
      try {
        config = unwrapSpliceConfig(await resolveConfig(ctx));
      } catch {
        return false;
      }
      // Disabled half: no auto triggers AND no manual forks; surface once.
      if (!config.enabled) {
        if (trigger === "manual" && !isContextStale(ctx)) {
          try {
            ctx.ui.notify(DISABLED_NOTICE, "warning");
          } catch {
            // ignore
          }
        }
        return false;
      }

      // Config load awaited above; the captured ctx may have gone stale
      // while it resolved. Re-probe before touching ctx again.
      try {
        if (isContextStale(ctx)) return false;
      } catch {
        return false;
      }
      let usage: ReturnType<ExtensionContext["getContextUsage"]>;
      try {
        usage = ctx.getContextUsage();
      } catch {
        return false;
      }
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
        // Automatic triggers run on ExtensionContext (no switchSession).
        // Dispatch `/splice --auto` so the command handler receives a real
        // ExtensionCommandContext; guarded + fallback, never bare LLM text.
        if (trigger === "idle" || trigger === "mid_session") {
          if (pendingAutoSplice?.messageId === initialMessageId) return false;
          pendingAutoSplice = { trigger, messageId: initialMessageId };
          const result = await dispatchAutoSplice(pi, ctx, trigger);
          if (result === "unsupported") {
            pendingAutoSplice = undefined;
            void AUTO_DISPATCH_FALLBACK_NOTICE;
            return false;
          }
          return true;
        }
        return false;
      }

      const currentTokens = usage?.tokens ?? null;
      let sessionFile: string | undefined;
      let sessionDir: string;
      try {
        sessionFile = ctx.sessionManager.getSessionFile?.();
        sessionDir = sessionFile
          ? dirname(sessionFile)
          : (config.fallbackSessionDir ?? ctx.sessionManager.getSessionDir());
      } catch {
        return false;
      }

      inFlight = true;
      try {
        // 1. Flush ledger BEFORE snapshotting branch for compilation.
        if (trigger !== "shutdown" && config.flushLedgerBeforeSplice) {
          await requestLedgerFlush(pi, initialLeafId, config.ledgerFlushTimeoutMs);
        }
        if (isContextStale(ctx)) return false;

        // 2. Re-read branch AFTER flush so compile() sees the freshly
        // appended pi-graft.v1 entry.
        const freshBranch = ctx.sessionManager.getBranch();
        const anchorMessageId = lastMessageEntryId(freshBranch);
        if (!anchorMessageId) return false;

        const spliceModel = resolveSpliceModel(ctx, config, getPiDefaults(pi));
        const result = await compile({
          cwd: ctx.cwd,
          sessionFile,
          sessionDir,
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
        });

        if (result.tailGuard?.droppedToEmpty && !isContextStale(ctx)) {
          try {
            ctx.ui.notify("pi-graft: single-prompt tail overflow — forked without tail to preserve shrinkage", "warning");
          } catch {
            // ignore
          }
        }

        if (trigger !== "manual" && currentTokens !== null) {
          if (!passesShrinkage(currentTokens, result.approxTokens, config.shrinkageRatio)) {
            rmSync(result.fork, { force: true });
            suppressedUntilTokens = nextSuppressionFloor(currentTokens, config.suppressedBypassTokens);
            if (!shrinkageNotified && !isContextStale(ctx)) {
              shrinkageNotified = true;
              ctx.ui.notify(NO_SHRINKAGE_NOTICE, "warning");
            }
            return false;
          }
        }

        // Shutdown trigger: leave the pre-compacted fork on disk so the next
        // `pi --continue` opens it directly; never switch mid-shutdown.
        if (trigger === "shutdown") return true;

        if (!switchCtx) return false;
        // 3. Message-leaf staleness: background CustomEntries must not abort.
        if (isContextStale(ctx) || lastMessageEntryId(ctx.sessionManager.getBranch()) !== anchorMessageId) {
          rmSync(result.fork, { force: true });
          return false;
        }

        const switched = await switchFork(switchCtx, result.fork, {
          ...(trigger === "mid_session" ? { resumePrompt: "Continue with the task." } : {}),
        });
        if (!switched) {
          failedAtLeafId = initialLeafId;
          return false;
        }
        resetSessionCounters();
        if (!isContextStale(ctx)) {
          const before = currentTokens !== null ? `${currentTokens}` : "?";
          ctx.ui.notify(`pi-splice: forked (${trigger}) ${before} -> ~${result.approxTokens} tok`, "info");
        }
        return true;
      } catch (error) {
        // Fail-closed: leave the current session untouched for native compaction.
        failedAtLeafId = initialLeafId;
        if (trigger === "manual" && !isContextStale(ctx)) {
          const msg = error instanceof Error ? error.message : String(error);
          ctx.ui.notify(`pi-splice failed: ${msg}`, "error");
        }
        return false;
      } finally {
        inFlight = false;
      }
    };

    const scheduleSplice = (ctx: ExtensionContext, trigger: TriggerKind): void => {
      void runSplice(ctx, trigger).catch(() => {
        // Background triggers must never crash the host on rejection.
      });
    };

    pi.on("session_start", () => {
      resetSessionCounters();
    });

    pi.on("session_tree", () => {
      resetSessionCounters();
    });

    // Guard: swallow a literal echoed `/splice --auto` that did not originate
    // from our dispatcher so LLM prose can never loop the compactor.
    pi.on("input", (event: unknown, ctx: ExtensionContext) => {
      void ctx;
      const text = typeof event === "string"
        ? event
        : (event as { text?: unknown })?.text;
      if (typeof text === "string" && text.trim() === `/splice ${AUTO_DISPATCH_ARG}` && !pendingAutoSplice) {
        return false as unknown as void;
      }
    });

    pi.on("before_agent_start", (event: unknown, _ctx: ExtensionContext) => {
      void _ctx;
      const text = typeof event === "string"
        ? event
        : (event as { text?: unknown })?.text;
      if (typeof text === "string" && text.includes(`/splice ${AUTO_DISPATCH_ARG}`) && !pendingAutoSplice) {
        return false as unknown as void;
      }
    });

    const spliceCommand = {
      description: "Compile a fresh retcon fork from session lineage and switch to it",
      handler: async (args: string, cmdCtx: ExtensionCommandContext) => {
        const trimmed = args.trim();
        if (trimmed === AUTO_DISPATCH_ARG && pendingAutoSplice) {
          const pending = pendingAutoSplice;
          pendingAutoSplice = undefined;
          try {
            if (isContextStale(cmdCtx)) return;
            if (lastMessageEntryId(cmdCtx.sessionManager.getBranch()) !== pending.messageId) return;
          } catch {
            return;
          }
          await runSplice(cmdCtx, pending.trigger, { cmdCtx });
          return;
        }
        pendingAutoSplice = undefined;
        await runSplice(cmdCtx, "manual", { userHint: trimmed || undefined, cmdCtx });
      },
    };
    pi.registerCommand("splice", spliceCommand);
    pi.registerCommand("fork-compact", spliceCommand);

    // Trigger 3: mid-session high threshold. Never fork mid-tool-call: all
    // calls in the current round must be resolved first.
    pi.on("turn_end", (_event, ctx) => {
      newRoundsSinceFork += 1;
      // Sync event body: a stale captured ctx must not throw out to the host.
      try {
        if (isContextStale(ctx)) return;
        if (hasUnresolvedToolCalls(ctx.sessionManager.getBranch())) return;
      } catch {
        return;
      }
      void (async () => {
        let config: SpliceConfig;
        try {
          config = unwrapSpliceConfig(await resolveConfig(ctx));
        } catch {
          return;
        }
        if (!config.enabled) return;
        let usage: ReturnType<ExtensionContext["getContextUsage"]>;
        try {
          if (isContextStale(ctx)) return;
          usage = ctx.getContextUsage();
        } catch {
          return;
        }
        if ((usage?.percent ?? 0) < config.midSessionThresholdPercent) return;
        scheduleSplice(ctx, "mid_session");
      })().catch(() => {});
    });

    // Trigger 2a: idle settle over the low threshold.
    pi.on("agent_settled", (_event, ctx) => {
      scheduleSplice(ctx, "idle");
    });

    // Trigger 2b: session end over the low threshold — deterministic
    // write-only fork for the next `pi --continue`.
    pi.on("session_shutdown", (_event, ctx) => {
      return runSplice(ctx, "shutdown").then(
        () => undefined,
        () => undefined,
      );
    });

    void canDispatchCommand;
  };
}

export default createSpliceExtension();
