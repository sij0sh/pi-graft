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
import { handleBeforeCompact } from "./compact.ts";
import { lastMessageEntryId, requestLedgerFlush } from "../shared/flush.ts";
import {
  AUTO_DISPATCH_FALLBACK_NOTICE,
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
  now?: () => number;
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
 * `splice.model` from pi-graft.json > session `ctx.model` (the user's live
 * `/model` choice) > Pi `settings.json` defaults (`defaultProvider`/
 * `defaultModel`) > builtin `defaultProvider`/`defaultModel`. Returns plain
 * pass-through strings — no registry gating; downstream
 * `resolveDialect`/retcon owns the pair.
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

const NO_SHRINKAGE_NOTICE = "pi-splice: fork skipped (net shrinkage < 15%); continuing on current session";
const AUTO_DISPATCH_ARG = "--auto";
const DRY_ARG = "--dry";
const RESUME_PROMPT = "Continue with the task.";
/** A queued `/splice --auto` older than this never fires. */
export const AUTO_PENDING_TTL_MS = 60_000;
/** Shutdown flush budget cap: quitting must stay snappy. */
const SHUTDOWN_FLUSH_CAP_MS = 3_000;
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
    let pendingAutoSplice: { trigger: "idle" | "mid_session"; messageId: string; at: number } | undefined;
    let autoDispatchNotified = false;
    const now = deps.now ?? Date.now;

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
      opts: {
        userHint?: string;
        cmdCtx?: ExtensionCommandContext;
        dry?: boolean;
        /** The agent run was stopped for this splice; resume it on the fork. */
        resumeAfter?: boolean;
      } = {},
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
          pendingAutoSplice = { trigger, messageId: initialMessageId, at: now() };
          const result = await dispatchAutoSplice(pi, trigger, {
            notify: () => {
              if (autoDispatchNotified) return;
              autoDispatchNotified = true;
              try {
                ctx.ui.notify(AUTO_DISPATCH_FALLBACK_NOTICE, "warning");
              } catch {
                // notify is best-effort
              }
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
        // 1. Flush ledger BEFORE snapshotting branch for compilation. Shutdown
        // flushes too (bounded) so turns past the verbatim tail are not lost.
        if (config.flushLedgerBeforeSplice) {
          const budget = trigger === "shutdown"
            ? Math.min(config.ledgerFlushTimeoutMs, SHUTDOWN_FLUSH_CAP_MS)
            : config.ledgerFlushTimeoutMs;
          await requestLedgerFlush(pi, initialLeafId, budget);
        }
        if (isContextStale(ctx)) return false;

        // 2. Re-read branch AFTER flush so compile() sees the freshly
        // appended pi-graft.v1 entry.
        const freshBranch = ctx.sessionManager.getBranch();
        const anchorMessageId = lastMessageEntryId(freshBranch);
        if (!anchorMessageId) return false;

        const spliceModel = resolveSpliceModel(ctx, config, getPiDefaults(pi));
        let sessionName: string | undefined;
        try {
          sessionName = ctx.sessionManager.getSessionName?.();
        } catch {
          sessionName = undefined;
        }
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
          sessionName,
        });

        if (opts.dry) {
          rmSync(result.fork, { force: true });
          if (!isContextStale(ctx)) {
            const before = currentTokens !== null ? `${currentTokens}` : "?";
            const tg = result.tailGuard.engaged ? ", tail trimmed" : "";
            ctx.ui.notify(
              `pi-splice --dry: ${before} -> ~${result.approxTokens} tok, ${result.messageCount} msgs, ` +
                `${result.files.length} files, tail ${result.tailAppended} msgs${tg} (${spliceModel.provider}/${spliceModel.model})`,
              "info",
            );
          }
          return true;
        }

        if (result.tailGuard?.droppedToEmpty && !isContextStale(ctx)) {
          try {
            ctx.ui.notify("pi-graft: tail overflow — forked without verbatim tail to preserve shrinkage", "warning");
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
          ...(opts.resumeAfter ? { resumePrompt: RESUME_PROMPT } : {}),
        });
        if (!switched) {
          failedAtLeafId = initialLeafId;
          rmSync(result.fork, { force: true });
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

    /**
     * Runs a dispatched `--auto` splice on a real command context. Pi routes
     * extension commands immediately, even mid-stream, so the leaf may have
     * advanced since dispatch: re-check freshly instead of demanding the
     * dispatch-time leaf. Mid-session: stop the run at this turn boundary
     * so the compiled snapshot cannot go stale under a fast tool loop, then
     * resume on the fork (or on the current session if no fork happens).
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

    // Guard: a literal `/splice --auto` that reaches input handling was not
    // routed as a command (or was not ours): swallow it so command prose can
    // never reach the model and loop the compactor.
    pi.on("input", (event) => {
      const text = typeof event?.text === "string" ? event.text.trim() : "";
      if (text === `/splice ${AUTO_DISPATCH_ARG}`) return { action: "handled" };
      return { action: "continue" };
    });

    const spliceCommand = {
      description: "Compile a fresh retcon fork from session lineage and switch to it",
      handler: async (args: string, cmdCtx: ExtensionCommandContext) => {
        const trimmed = args.trim();
        if (trimmed === AUTO_DISPATCH_ARG) {
          const pending = pendingAutoSplice;
          pendingAutoSplice = undefined;
          // Only our own dispatcher may run --auto, and only while fresh.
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

    // Native compaction (/compact, threshold, overflow) -> zero-LLM ledger summary.
    pi.on("session_before_compact", async (event, ctx) => {
      if (inFlight) return undefined;
      return handleBeforeCompact(event, ctx, async () => unwrapSpliceConfig(await resolveConfig(ctx)));
    });
  };
}

export default createSpliceExtension();
