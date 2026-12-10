import type { ExtensionAPI, ExtensionCommandContext, ExtensionContext } from "@earendil-works/pi-coding-agent";
import type { ExtractUsage } from "./extract.ts";
import { uncoveredWindow } from "./lineage.ts";
import { findLatestEntry, type GraftEntry, type StoredGraftEntry } from "./schema.ts";
import { isContextStale } from "./switch.ts";

/**
 * Slash commands: `/splice` (+ `/fork-compact`), `/annotate`, `/graft`
 * (+ legacy `/reel`). Thin adapters over the pipeline closures that
 * `index.ts` owns; no state lives here.
 */

export type RecordReason = "manual" | "splice" | "compact" | "idle" | "mid_session" | "shutdown";

export type RecordOutcome =
  | { status: "appended"; entry: GraftEntry; usage?: ExtractUsage; coldRisk?: boolean }
  | { status: "skipped"; reason: string; error?: string };

export type AutoTrigger = "idle" | "mid_session";

export const AUTO_DISPATCH_ARG = "--auto";
const DRY_ARG = "--dry";
/** A queued `/splice --auto` older than this never fires. */
export const AUTO_PENDING_TTL_MS = 60_000;

export function cacheRatio(usage: ExtractUsage | undefined): string {
  if (!usage) return "cache n/a";
  const total = usage.input + usage.cacheRead + usage.cacheWrite;
  return total > 0 ? `cache ${Math.round((usage.cacheRead / total) * 100)}%` : "cache n/a";
}

export interface CommandHost {
  runRecord(ctx: ExtensionContext, reason: RecordReason, opts?: { force?: boolean }): Promise<RecordOutcome>;
  runManualSplice(cmdCtx: ExtensionCommandContext, opts: { userHint?: string; dry: boolean }): Promise<unknown>;
  runAutoSplice(cmdCtx: ExtensionCommandContext, trigger: AutoTrigger): Promise<void>;
  /** Takes (and clears) the queued auto-splice request. */
  takePendingAutoSplice(): { trigger: AutoTrigger; at: number } | undefined;
  inheritedEntry(ctx: ExtensionContext): Promise<StoredGraftEntry | undefined>;
  /** Folds finished background (sidecar) records into the session first. */
  absorb?(ctx: ExtensionContext): number;
  notify(ctx: ExtensionContext, text: string, level: "info" | "warning" | "error"): void;
  now(): number;
}

export function registerCommands(pi: ExtensionAPI, host: CommandHost): void {
  const spliceCommand = {
    description: "Record state, compile a fresh retcon fork from session lineage, and switch to it",
    handler: async (args: string, cmdCtx: ExtensionCommandContext) => {
      const trimmed = args.trim();
      const pending = host.takePendingAutoSplice();
      if (trimmed === AUTO_DISPATCH_ARG) {
        if (!pending || host.now() - pending.at > AUTO_PENDING_TTL_MS) return;
        await host.runAutoSplice(cmdCtx, pending.trigger);
        return;
      }
      const dry = trimmed === DRY_ARG || trimmed.startsWith(`${DRY_ARG} `);
      const hint = dry ? trimmed.slice(DRY_ARG.length).trim() : trimmed;
      await host.runManualSplice(cmdCtx, { userHint: hint || undefined, dry });
    },
  };
  pi.registerCommand("splice", spliceCommand);
  pi.registerCommand("fork-compact", spliceCommand);

  pi.registerCommand("annotate", {
    description: "Record a cache-warm pi-graft.v2 state checkpoint now (--force re-runs when up to date)",
    handler: async (args, cmdCtx) => {
      const force = args.split(/\s+/).includes("--force");
      const out = await host.runRecord(cmdCtx, "manual", { force });
      if (out.status === "appended") {
        const e = out.entry;
        const active = e.decisions.filter((d) => d.status === "active").length;
        host.notify(
          cmdCtx,
          `pi-graft: recorded (${e.topics.join(", ") || "no topics"}; ${active} active decisions; ` +
            `goal: ${e.continuation.goal || "n/a"}; ${cacheRatio(out.usage)})`,
          "info",
        );
        return;
      }
      const notice = ANNOTATE_NOTICES[out.reason];
      if (notice) host.notify(cmdCtx, notice[0], notice[1]);
    },
  });

  const graftStatusHandler = async (_args: string, cmdCtx: ExtensionContext): Promise<void> => {
    let branch: ReturnType<ExtensionContext["sessionManager"]["getBranch"]>;
    try {
      if (isContextStale(cmdCtx)) return;
      host.absorb?.(cmdCtx);
      branch = cmdCtx.sessionManager.getBranch();
    } catch {
      return;
    }
    const latestOnBranch = findLatestEntry(branch);
    const latest = latestOnBranch ?? (await host.inheritedEntry(cmdCtx));
    const window = uncoveredWindow(branch, latestOnBranch);
    if (!latest) {
      host.notify(cmdCtx, `pi-graft: no records on this branch yet (uncovered: ${window.rounds} rounds)`, "info");
      return;
    }
    const d = latest.data;
    const active = d.decisions.filter((x) => x.status === "active").length;
    const sourceTag = latestOnBranch ? "" : " [inherited from parent]";
    host.notify(
      cmdCtx,
      [
        `pi-graft (${d.producer_model}, leaf ${d.coverage_end_id.slice(0, 8)})${sourceTag}:`,
        `  goal: ${d.continuation.goal || "(none)"}`,
        `  next: ${d.continuation.next_step || "(none)"}`,
        `  topics: ${d.topics.join(", ") || "(none)"}`,
        `  decisions: ${active} active / ${d.decisions.length} total | pitfalls: ${d.pitfalls.length} | invariants: ${d.invariants.length} | dead_ends: ${d.dead_ends.length} | critical: ${d.critical_context.length} | verification: ${d.verification.length} | modified: ${d.modified_files.length}`,
        `  git: ${d.git_head ? d.git_head.slice(0, 8) : "n/a"} (${d.dirty_files.length} dirty) | uncovered: ${window.rounds} rounds`,
      ].join("\n"),
      "info",
    );
  };
  pi.registerCommand("graft", {
    description: "Show the latest pi-graft ledger state and uncovered rounds on this branch",
    handler: graftStatusHandler,
  });
  pi.registerCommand("reel", {
    description: "Legacy alias for /graft",
    handler: graftStatusHandler,
  });
}

const ANNOTATE_NOTICES: Record<string, [string, "info" | "warning"]> = {
  up_to_date: ["pi-graft: already up to date (use /annotate --force to re-run)", "info"],
  empty_session: ["pi-graft: nothing to record yet", "info"],
  disabled: ["pi-graft extraction is disabled in pi-graft.json", "warning"],
  no_headroom: ["pi-graft: no context headroom for a cache-warm checkpoint", "warning"],
  no_model: ["pi-graft: no session model available", "warning"],
  tool_in_flight: ["pi-graft: a tool call is still running; try again after it finishes", "info"],
};
