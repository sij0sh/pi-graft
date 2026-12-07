import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import {
  annotateDelta,
  createRegistryCompletion,
  resolveAnnotatorModel,
  type CompletionInterface,
} from "./annotator.ts";
import { distillDelta, findDeltaWindow } from "./distill.ts";
import type { GitRunner } from "../shared/git.ts";
import { findLatestParentEntry, type LineageFileReader } from "../shared/lineage.ts";
import {
  ENTRY_CUSTOM_TYPE,
  findLatestEntry,
  isEntryCustomType,
  type GraftEntryV1,
  type StoredGraftEntry,
} from "../shared/schema.ts";
import { evaluateTrigger } from "./triggers.ts";
import {
  FLUSH_EVENT,
  LEGACY_FLUSH_EVENTS,
  type FlushRequest,
  type FlushStatus,
} from "../shared/flush.ts";
import { loadConfig as defaultLoadConfig, type LedgerConfig, type ModelPair } from "../shared/config.ts";

export interface LedgerDependencies {
  loadConfig?: (ctx: ExtensionContext) => Promise<LedgerConfig | { ledger: LedgerConfig }>;
  createCompletion?: (ctx: ExtensionContext) => CompletionInterface;
  gitRunner?: GitRunner;
  lineageReader?: LineageFileReader;
}

function unwrapLedgerConfig(raw: LedgerConfig | { ledger: LedgerConfig }): LedgerConfig {
  if (raw && typeof raw === "object" && "ledger" in raw) {
    return (raw as { ledger: LedgerConfig }).ledger;
  }
  return raw as LedgerConfig;
}

/**
 * Pi invalidates a captured ExtensionContext after session replacement or reload.
 * Background completions must probe before touching ctx or appending entries.
 */
function isContextStale(ctx: ExtensionContext): boolean {
  try {
    ctx.isIdle();
  } catch (error) {
    if (error instanceof Error && error.message.includes("is stale after session replacement")) {
      return true;
    }
    throw error;
  }
  return false;
}

export function createLedgerExtension(deps: LedgerDependencies = {}) {
  const resolveConfig = deps.loadConfig ?? defaultLoadConfig;
  const resolveCompletion = deps.createCompletion ?? createRegistryCompletion;

  return function piGraftLedger(pi: ExtensionAPI): void {
    let configPromise: Promise<LedgerConfig> | undefined;
    let generation = 0;
    let inFlightAbort: AbortController | null = null;
    let inFlightPromise: Promise<GraftEntryV1 | null> | null = null;
    let lastFailedLeafId: string | null = null;
    let configErrorReported = false;
    let lastCtx: ExtensionContext | null = null;
    let inheritedPromise: Promise<StoredGraftEntry | undefined> | null = null;
    let inheritedLoadedForSession: string | null = null;
    // Sync-handshake cache: undefined = not yet loaded (fail-open enabled).
    // Set on every config load + primed at mount so a disabled ledger can
    // withhold `handled` and let splice bail in 0ms.
    let enabledCache: boolean | undefined;

    const resetSessionState = (): void => {
      generation += 1;
      if (inFlightAbort) {
        inFlightAbort.abort();
        inFlightAbort = null;
      }
      inFlightPromise = null;
      lastFailedLeafId = null;
    };

    const ensureInheritedAnnotation = (ctx: ExtensionContext): Promise<StoredGraftEntry | undefined> => {
      // Probe FIRST: the sessionManager getter itself throws once Pi has
      // replaced/reloaded the session, so no ctx touch may precede this.
      try {
        if (isContextStale(ctx)) return Promise.resolve(undefined);
      } catch {
        return Promise.resolve(undefined);
      }
      let sid: string;
      try {
        sid = ctx.sessionManager.getSessionId();
      } catch {
        return Promise.resolve(undefined);
      }
      if (inheritedLoadedForSession === sid && inheritedPromise) {
        return inheritedPromise;
      }
      inheritedLoadedForSession = sid;
      let header: unknown;
      try {
        header = typeof ctx.sessionManager.getHeader === "function"
          ? ctx.sessionManager.getHeader()
          : null;
      } catch {
        return Promise.resolve(undefined);
      }
      try {
        inheritedPromise = findLatestParentEntry(header as never, deps.lineageReader);
      } catch {
        return Promise.resolve(undefined);
      }
      return inheritedPromise;
    };

    const getConfig = (ctx: ExtensionContext): Promise<LedgerConfig> => {
      if (!configPromise) {
        configPromise = resolveConfig(ctx).then((raw) => {
          const cfg = unwrapLedgerConfig(raw);
          enabledCache = cfg.enabled !== false;
          return cfg;
        });
      }
      return configPromise;
    };

    // Best-effort prime so the sync flush handshake knows the toggle even
    // before the first session_start (loadConfig fakes in tests ignore ctx).
    try {
      const dummy = { cwd: "/", isProjectTrusted: () => false } as unknown as ExtensionContext;
      void resolveConfig(dummy).then(
        (raw) => {
          enabledCache = unwrapLedgerConfig(raw).enabled !== false;
        },
        () => {
          enabledCache = true;
        },
      );
    } catch {
      // ignore
    }

    const configuredDefaultModel = (): ModelPair | undefined => {
      const settings = pi.getSettings();
      const provider = settings.defaultProvider?.trim();
      const id = settings.defaultModel?.trim();
      return provider && id ? { provider, id } : undefined;
    };

    const runAnnotation = async (
      ctx: ExtensionContext,
      options: { manual: boolean; force?: boolean },
    ): Promise<{ status: "appended"; annotation: GraftEntryV1 } | { status: "skipped"; reason: string }> => {
      let config: LedgerConfig;
      try {
        config = await getConfig(ctx);
      } catch (error) {
        const message = error instanceof Error ? error.message : String(error);
        if (options.manual || !configErrorReported) {
          configErrorReported = true;
          if (!isContextStale(ctx)) {
            ctx.ui.notify(`pi-graft ledger: invalid config (${message})`, "warning");
          }
        }
        return { status: "skipped", reason: "invalid_config" };
      }

      if (!config.enabled) {
        return { status: "skipped", reason: "disabled" };
      }

      if (inFlightPromise) {
        if (options.manual) {
          await inFlightPromise;
        } else {
          return { status: "skipped", reason: "in_flight" };
        }
      }

      if (isContextStale(ctx)) {
        return { status: "skipped", reason: "stale_context" };
      }

      const branch = ctx.sessionManager.getBranch();
      const latestOnBranch = findLatestEntry(branch);
      const previousAnnotation = latestOnBranch ?? (await ensureInheritedAnnotation(ctx));
      const delta = findDeltaWindow(branch, latestOnBranch);

      if (!delta.coverageEndId || delta.entries.length === 0) {
        if (!options.force) {
          return { status: "skipped", reason: "up_to_date" };
        }
        const fallbackLeaf = ctx.sessionManager.getLeafId() ?? branch[branch.length - 1]?.id ?? null;
        if (!fallbackLeaf) {
          return { status: "skipped", reason: "empty_session" };
        }
        delta.coverageEndId = fallbackLeaf;
        delta.entries = branch.filter(
          (entry) => !(entry.type === "custom" && isEntryCustomType((entry as { customType?: string }).customType as string)),
        );
      }

      if (!options.manual && lastFailedLeafId === delta.coverageEndId) {
        return { status: "skipped", reason: "backoff_same_leaf" };
      }

      const distilled = distillDelta(delta.entries, ctx.cwd, config.maxDistilledChars);
      if (!distilled.text.trim()) {
        return { status: "skipped", reason: "empty_delta" };
      }

      if (!options.manual) {
        const trigger = evaluateTrigger(branch, delta.entries, distilled, {
          tokenDeltaThreshold: config.tokenDeltaThreshold,
          roundDeltaThreshold: config.roundDeltaThreshold,
        });
        if (!trigger.shouldTrigger) {
          return { status: "skipped", reason: "threshold_not_met" };
        }
      }

      const model = resolveAnnotatorModel(ctx, config, configuredDefaultModel());
      if (!model) {
        if (options.manual) {
          ctx.ui.notify("pi-graft ledger: no model available for annotation", "warning");
        }
        return { status: "skipped", reason: "no_model" };
      }

      const hasHumanTurn = delta.entries.some((e) => {
        if (e.type !== "message") return false;
        return (e.message as { role?: string }).role === "user";
      });

      const runGeneration = generation;
      const runSessionId = ctx.sessionManager.getSessionId();
      const targetCoverageEndId = delta.coverageEndId;
      const abort = new AbortController();
      inFlightAbort = abort;

      const task = (async (): Promise<GraftEntryV1 | null> => {
        try {
          const annotation = await annotateDelta({
            cwd: ctx.cwd,
            model,
            config,
            coverageStartId: delta.coverageStartId,
            coverageEndId: targetCoverageEndId,
            previousAnnotation,
            distilledDelta: distilled.text,
            hasHumanTurn,
            completion: resolveCompletion(ctx),
            gitRunner: deps.gitRunner,
            signal: abort.signal,
          });

          if (abort.signal.aborted || runGeneration !== generation || isContextStale(ctx)) {
            return null;
          }
          if (ctx.sessionManager.getSessionId() !== runSessionId) {
            return null;
          }
          const currentBranch = ctx.sessionManager.getBranch();
          if (!currentBranch.some((entry) => entry.id === targetCoverageEndId)) {
            return null;
          }

          pi.appendEntry(ENTRY_CUSTOM_TYPE, annotation);
          lastFailedLeafId = null;

          if (config.notifyOnAnnotate && !options.manual) {
            ctx.ui.notify(
              `pi-graft ledger: annotated through ${targetCoverageEndId.slice(0, 8)} (${annotation.topics.join(", ") || "no topics"})`,
              "info",
            );
          }

          return annotation;
        } catch (error) {
          if (!abort.signal.aborted) {
            lastFailedLeafId = targetCoverageEndId;
            if (options.manual && !isContextStale(ctx)) {
              const msg = error instanceof Error ? error.message : String(error);
              ctx.ui.notify(`pi-graft ledger: annotation failed (${msg})`, "warning");
            }
          }
          return null;
        } finally {
          if (inFlightAbort === abort) {
            inFlightAbort = null;
            inFlightPromise = null;
          }
        }
      })();

      inFlightPromise = task;
      const annotation = await task;
      if (!annotation) {
        return { status: "skipped", reason: "aborted_or_failed" };
      }
      return { status: "appended", annotation };
    };

    const scheduleBackgroundAnnotation = (ctx: ExtensionContext): void => {
      // The captured ctx may go stale while config loads; re-probe before
      // touching it again (runAnnotation probes once more internally).
      let cfgPromise: Promise<LedgerConfig>;
      try {
        cfgPromise = getConfig(ctx);
      } catch {
        return;
      }
      void cfgPromise.then(
        (config) => {
          if (!config.enabled) return;
          try {
            if (isContextStale(ctx)) return;
          } catch {
            return;
          }
          void runAnnotation(ctx, { manual: false }).catch(() => {
            // Best-effort background pass; manual flush surfaces errors.
          });
        },
        () => {
          // Config unreadable; manual path reports it.
        },
      );
    };

    const handleFlush = (raw: unknown): void => {
      if (!raw || typeof raw !== "object") return;
      const req = raw as FlushRequest;
      if (typeof req.done !== "function") return;
      // Synchronous handshake — withheld when the ledger is disabled so the
      // caller bails in 0ms (`unhandled`).
      if (enabledCache === false) return;
      req.handled = true;
      const done = (status: FlushStatus): void => {
        try {
          req.done(status);
        } catch {
          // Never let a caller callback crash the event bus.
        }
      };
      if (!lastCtx || isContextStale(lastCtx)) {
        // Still refresh the toggle cache best-effort for the next flush.
        done("skipped");
        return;
      }
      const ctx = lastCtx;
      // lastCtx was captured by an earlier event; it may have gone stale
      // since the synchronous guard above, so re-probe after the await.
      let cfgPromise: Promise<LedgerConfig>;
      try {
        cfgPromise = getConfig(ctx);
      } catch {
        done("failed");
        return;
      }
      void cfgPromise.then(
        (config) => {
          try {
            if (isContextStale(ctx)) {
              done("skipped");
              return;
            }
          } catch {
            done("skipped");
            return;
          }
          if (!config.enabled) {
            done("skipped");
            return;
          }
          return runAnnotation(ctx, { manual: true }).then(
            (res) => {
              if (res.status === "appended") done("appended");
              else if (res.reason === "up_to_date") done("up_to_date");
              else done("skipped");
            },
            () => done("failed"),
          );
        },
        () => done("failed"),
      );
    };

    pi.on("session_start", (event, ctx) => {
      void event;
      resetSessionState();
      configPromise = undefined;
      configErrorReported = false;
      lastCtx = ctx;
      inheritedPromise = null;
      inheritedLoadedForSession = null;
      // The captured event ctx may be invalidated by the session
      // replacement/reload that `pi -p` performs right after session_start:
      // probe before every touch, and never let the sync getter throw escape
      // the .then callback (it would bypass the inner .catch and crash).
      let cfgPromise: Promise<LedgerConfig | undefined>;
      try {
        cfgPromise = getConfig(ctx).catch(() => undefined);
      } catch {
        return;
      }
      void cfgPromise.then(() => {
        try {
          if (isContextStale(ctx)) return undefined;
        } catch {
          return undefined;
        }
        try {
          return ensureInheritedAnnotation(ctx).catch(() => undefined);
        } catch {
          return undefined;
        }
      });
    });

    pi.on("session_tree", (_event, ctx) => {
      resetSessionState();
      lastCtx = ctx;
    });

    pi.on("session_shutdown", () => {
      // Abort background work but keep `lastCtx`: splice's shutdown handler
      // runs next and issues a bounded flush so turns past the verbatim tail
      // are annotated before the session closes. Staleness probes guard it;
      // `session_start` replaces it.
      resetSessionState();
      inheritedPromise = null;
      inheritedLoadedForSession = null;
    });

    pi.on("turn_end", (_event, ctx) => {
      lastCtx = ctx;
      scheduleBackgroundAnnotation(ctx);
    });

    pi.on("agent_settled", (_event, ctx) => {
      lastCtx = ctx;
      scheduleBackgroundAnnotation(ctx);
    });

    const events = (pi as unknown as { events?: { on?: (ch: string, h: (d: unknown) => void) => void } }).events;
    if (events && typeof events.on === "function") {
      events.on(FLUSH_EVENT, handleFlush);
      for (const legacyEvent of LEGACY_FLUSH_EVENTS) events.on(legacyEvent, handleFlush);
    }

    pi.registerCommand("annotate", {
      description: "Run an immediate delta annotation and append pi-graft.v1 to the session",
      handler: async (args, cmdCtx) => {
        const force = args.split(/\s+/).includes("--force");
        const result = await runAnnotation(cmdCtx, { manual: true, force });
        if (isContextStale(cmdCtx)) return;
        if (result.status === "appended") {
          const { annotation } = result;
          const activeDecisions = annotation.decisions.filter((d) => d.status === "active").length;
          const topics = annotation.topics.length > 0 ? annotation.topics.join(", ") : "none";
          cmdCtx.ui.notify(
            `pi-graft: appended annotation (${topics}; ${activeDecisions} active decisions; goal: ${annotation.rolling_state.goal || "n/a"})`,
            "info",
          );
        } else if (result.reason === "up_to_date") {
          cmdCtx.ui.notify("pi-graft: already up to date (use /annotate --force to re-run)", "info");
        } else if (result.reason === "empty_session" || result.reason === "empty_delta") {
          cmdCtx.ui.notify("pi-graft: nothing to annotate yet", "info");
        } else if (result.reason === "disabled") {
          cmdCtx.ui.notify("pi-graft ledger is disabled in pi-graft.json", "warning");
        }
      },
    });

    const graftStatusHandler = async (_args: string, cmdCtx: ExtensionContext): Promise<void> => {
      try {
        if (isContextStale(cmdCtx)) return;
      } catch {
        return;
      }
      let branch: ReturnType<ExtensionContext["sessionManager"]["getBranch"]>;
      try {
        branch = cmdCtx.sessionManager.getBranch();
      } catch {
        return;
      }
      const latestOnBranch = findLatestEntry(branch);
      let latest: typeof latestOnBranch;
      try {
        latest = latestOnBranch ?? (await ensureInheritedAnnotation(cmdCtx));
      } catch {
        return;
      }
      let cwd: string;
      try {
        cwd = cmdCtx.cwd;
      } catch {
        return;
      }
      const delta = findDeltaWindow(branch, latestOnBranch);
      const distilled = distillDelta(delta.entries, cwd);

      if (!latest) {
        try {
          if (isContextStale(cmdCtx)) return;
          cmdCtx.ui.notify(
            `pi-graft: no annotations on this branch yet (uncovered: ~${distilled.rawEstimatedTokens} tokens, ${distilled.assistantRounds} rounds)`,
            "info",
          );
        } catch {
          // Stale ctx after the awaits; nothing to show on.
        }
        return;
      }

      const data = latest.data;
      const activeDecisions = data.decisions.filter((d) => d.status === "active").length;
      const sourceTag = latestOnBranch ? "" : " [inherited from parent]";
      const lines = [
        `pi-graft (${data.producer_model}, leaf ${data.coverage_end_id.slice(0, 8)})${sourceTag}:`,
        `  goal: ${data.rolling_state.goal || "(none)"}`,
        `  next: ${data.rolling_state.next_step || "(none)"}`,
        `  topics: ${data.topics.join(", ") || "(none)"}`,
        `  decisions: ${activeDecisions} active / ${data.decisions.length} total | pitfalls: ${data.pitfalls.length} | invariants: ${data.invariants.length} | dead_ends: ${data.dead_ends.length}`,
        `  git: ${data.git_head ? data.git_head.slice(0, 8) : "n/a"} (${data.dirty_files.length} dirty) | uncovered: ~${distilled.rawEstimatedTokens} tokens, ${distilled.assistantRounds} rounds`,
      ];
      try {
        if (isContextStale(cmdCtx)) return;
        cmdCtx.ui.notify(lines.join("\n"), "info");
      } catch {
        // Stale ctx after the awaits; nothing to show on.
      }
    };

    pi.registerCommand("graft", {
      description: "Show the latest pi-graft.v1 state and uncovered delta on this branch",
      handler: graftStatusHandler,
    });
    // Legacy alias for mixed installs.
    pi.registerCommand("reel", {
      description: "Show the latest pi-graft.v1 state and uncovered delta on this branch (legacy alias for /graft)",
      handler: graftStatusHandler,
    });
  };
}

export default createLedgerExtension();

export {
  ENTRY_CUSTOM_TYPE,
  ENTRY_SCHEMA_VERSION,
  LEGACY_ENTRY_CUSTOM_TYPES,
  findLatestEntry,
  isEntryCustomType,
  isGraftEntryV1,
  type GraftEntryV1,
  type ReducedGraft,
  type RollingState,
} from "../shared/schema.ts";
