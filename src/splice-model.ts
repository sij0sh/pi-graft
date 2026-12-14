import type { ExtensionAPI, ExtensionCommandContext, ExtensionContext } from "@earendil-works/pi-coding-agent";
import type { compileSplicedFork } from "./assemble.ts";
import type { AutoTrigger, RecordOutcome, RecordReason } from "./commands.ts";
import type { BriefConfig, ModelPair, SpliceConfig } from "./config.ts";
import type { NativeSummarizer } from "./native-summary.ts";
import type { switchToFork } from "./switch.ts";

export function defaultGetPiDefaults(pi: ExtensionAPI): ModelPair | undefined {
  const settings = pi.getSettings();
  const provider = settings.defaultProvider?.trim();
  const id = settings.defaultModel?.trim();
  return provider && id ? { provider, id } : undefined;
}

export interface ResolvedSpliceModel {
  /** Pi api id (e.g. "openai-responses"); absent when no source names one — retcon infers it from the tail. */
  api?: string;
  provider: string;
  model: string;
}

const nonEmpty = (v: string | undefined): string | undefined => {
  const t = typeof v === "string" ? v.trim() : "";
  return t || undefined;
};

/**
 * Fork-compaction (retcon target) model, highest wins: `splice.model` >
 * session `ctx.model` > Pi settings defaults. `undefined` (fail closed to
 * native Pi) when none is named. `api` only ever travels with the model it
 * belongs to: `ctx.model.api` is kept solely on the session-model branch.
 */
export function resolveSpliceModel(
  ctx: Pick<ExtensionContext, "model">,
  config: Pick<SpliceConfig, "model">,
  piDefaults: ModelPair | undefined,
): ResolvedSpliceModel | undefined {
  if (config.model?.provider && config.model.id) {
    const api = nonEmpty(config.model.api);
    return { provider: config.model.provider, model: config.model.id, ...(api ? { api } : {}) };
  }
  if (ctx.model?.provider && ctx.model.id) {
    const api = nonEmpty(ctx.model.api);
    return { provider: ctx.model.provider, model: ctx.model.id, ...(api ? { api } : {}) };
  }
  if (piDefaults?.provider && piDefaults.id) {
    const api = nonEmpty(piDefaults.api);
    return { provider: piDefaults.provider, model: piDefaults.id, ...(api ? { api } : {}) };
  }
  return undefined;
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
  /** Automatic splices that got past the gate and did not fork, in a row. */
  consecutiveAutoFailures: number;
  autoFailureNotified: boolean;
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
  /** Outcome sink for automatic splices (default: `graft-jobs/splice.log`). */
  log?(event: Record<string, unknown>): void;
  /** Bound on waiting for an aborted run to settle (default `AUTO_WAIT_IDLE_MS`). */
  waitIdleMs?: number;
  /** Brief composition (native summary). Default: built-in defaults. */
  getBriefConfig?(ctx: ExtensionContext): Promise<BriefConfig>;
  /** Native summarizer (`models.summary` → session model); undefined = none available. */
  createSummarizer?(ctx: ExtensionContext): NativeSummarizer | undefined;
}
