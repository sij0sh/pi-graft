import { readFile } from "node:fs/promises";
import { join } from "node:path";
import { CONFIG_DIR_NAME, type ExtensionContext, getAgentDir } from "@earendil-works/pi-coding-agent";

/** Must cover reasoning_content + the JSON delta (DeepSeek truncated mid-object at 2_048). */
export const DEFAULT_MAX_TOKENS = 6_144;

export interface ModelPair {
  provider: string;
  id: string;
  /** Pi api id (e.g. "openai-responses"); retcon infers it from the tail when absent. */
  api?: string;
}

export const THINKING_LEVELS = ["off", "minimal", "low", "medium", "high", "xhigh"] as const;

/** Background-call model: provider/id (+ optional api) and an optional thinking level. */
export interface ModelConfig extends ModelPair {
  thinkingLevel?: string;
}

/**
 * Per-role model overrides. Unset = inherit the session model.
 *  - background: default for cold work (builder, worker one-shot, native summary).
 *  - builder:    worker checkpoint builder + worker one-shot extract.
 *  - summary:    native compaction summary (fork brief).
 *  - extract:    in-process extract (/annotate, /splice, compaction); never
 *                inherits `background` so interactive calls stay cache-warm.
 */
export interface ModelsConfig {
  background?: ModelConfig;
  builder?: ModelConfig;
  summary?: ModelConfig;
  extract?: ModelConfig;
}

export type ModelRole = "builder" | "summary" | "extract";
const MODEL_KEYS = ["background", "builder", "summary", "extract"] as const;

/** Configured model for a role; undefined = inherit the session model. */
export function resolveBackgroundModel(models: ModelsConfig | undefined, role: ModelRole): ModelConfig | undefined {
  if (!models) return undefined;
  if (role === "extract") return models.extract;
  return models[role] ?? models.background;
}

/** Distinct non-session model pairs, in priority order, for the worker's fallback. */
export function workerFallbackModels(
  session: { provider: string; id: string },
  candidates: ReadonlyArray<ModelPair | undefined>,
): Array<{ provider: string; modelId: string }> {
  const seen = new Set([`${session.provider}/${session.id}`]);
  const out: Array<{ provider: string; modelId: string }> = [];
  for (const c of candidates) {
    const provider = c?.provider?.trim();
    const modelId = c?.id?.trim();
    if (!provider || !modelId || seen.has(`${provider}/${modelId}`)) continue;
    seen.add(`${provider}/${modelId}`);
    out.push({ provider, modelId });
  }
  return out;
}

/**
 * Cache-warm state extraction (record step). Runs on the live session model
 * + thinking level unless `models.extract` (in-process) or `models.builder` /
 * `models.background` (detached worker) name another model.
 */
export interface ExtractConfig {
  enabled: boolean;
  /** Output budget for the extraction reply. */
  maxTokens: number;
  /** Record-only checkpoint on idle settle at/above this context percent. */
  idleThresholdPercent: number;
  /** Record-only checkpoint mid-session at/above this context percent (once per band). */
  midSessionThresholdPercent: number;
  /** Completed rounds since the last record before an automatic record-only run. */
  minNewRounds: number;
  notifyOnExtract: boolean;
  /** Detached record worker runs the tool-calling checkpoint builder (falls back to one-shot JSON). */
  workerBuilder: boolean;
}

export function defaultExtractConfig(): ExtractConfig {
  return {
    enabled: true,
    maxTokens: DEFAULT_MAX_TOKENS,
    idleThresholdPercent: 10,
    midSessionThresholdPercent: 45,
    minNewRounds: 2,
    notifyOnExtract: false,
    workerBuilder: true,
  };
}

/** Per-trigger automatic splice gate. Fires only when every set gate passes (AND). */
export interface SpliceTriggerConfig {
  enabled: boolean;
  /** Percent of context window; unset = flat `idleThresholdPercent` / `midSessionThresholdPercent`. */
  thresholdPercent?: number;
  /** Token floor (absolute); 0 = none. */
  minimumTokens: number;
  /** Fresh-fork immunity override; unset = `splice.minRoundsSinceFork`. */
  minRoundsSinceFork?: number;
}

export interface SpliceConfig {
  enabled: boolean;
  /** `agent_settled` → `/splice --auto` → live `switchSession` onto the fork. */
  onIdle: SpliceTriggerConfig;
  /** `session_shutdown` → detached worker leaves the fork for `pi --continue`. */
  onShutdown: SpliceTriggerConfig;
  /** `turn_end` → abort, fork, resume. */
  onMidSession: SpliceTriggerConfig;
  /** Idle/session-end threshold, percent of context window. */
  idleThresholdPercent: number;
  /** Mid-session threshold, percent of context window. */
  midSessionThresholdPercent: number;
  /** Fresh-fork immunity: real assistant/tool rounds required before auto-triggers fire. */
  minRoundsSinceFork: number;
  /** Compiled fork must shrink context below this ratio of current tokens. */
  shrinkageRatio: number;
  /** Skip auto-triggers until usage climbs past suppression point + this many tokens. */
  suppressedBypassTokens: number;
  /** Verbatim splice tail size (complete rounds) for idle/shutdown forks. */
  idleTailRounds: number;
  /** Verbatim splice tail size (complete rounds) for mid-session forks. */
  midSessionTailRounds: number;
  /** Upper bound on spliced tail tokens; tail rounds shrink to fit. */
  maxTailTokens: number;
  /** Cap on parentSession ancestry walk (S1..Sn). */
  maxLineageDepth: number;
  /** Token budget for prior-slice recovery lines (`recover_hints`). */
  maxRecoveredTokens: number;
  /** Optional path to a `remember` script for static graph impact + verified pitfalls. */
  rememberScript?: string;
  /** Bounded `remember context` budget in ms; failures fall open. */
  rememberTimeoutMs: number;
  defaultProvider: string;
  defaultModel: string;
  /** Optional explicit fork-compaction model pair; wins over Pi defaults when set. */
  model?: ModelPair;
  /** Fallback session dir when the manager exposes no session file (tests). */
  fallbackSessionDir?: string;
  /** `session_before_compact` takeover: "ledger" = ledger summary (fresh cache-warm extract when stale); "native" = Pi default. */
  compactTakeover: "ledger" | "native";
  /** Uncovered completed rounds past the last ledger entry before threshold/manual takeover defers to native. */
  compactMaxUncoveredRounds: number;
}

export function defaultSpliceConfig(): SpliceConfig {
  return {
    enabled: true,
    onIdle: { enabled: true, minimumTokens: 0 },
    // Resumed sessions reset the round counter: one new round is enough to exit onto a fork.
    onShutdown: { enabled: true, minimumTokens: 0, minRoundsSinceFork: 1 },
    onMidSession: { enabled: true, minimumTokens: 0 },
    idleThresholdPercent: 20,
    midSessionThresholdPercent: 70,
    minRoundsSinceFork: 2,
    shrinkageRatio: 0.85,
    suppressedBypassTokens: 8_000,
    idleTailRounds: 4,
    midSessionTailRounds: 4,
    maxTailTokens: 16_000,
    maxLineageDepth: 16,
    maxRecoveredTokens: 800,
    rememberScript: undefined,
    rememberTimeoutMs: 8_000,
    defaultProvider: "commandcode",
    defaultModel: "deepseek/deepseek-v4.1-flash",
    fallbackSessionDir: undefined,
    compactTakeover: "ledger",
    compactMaxUncoveredRounds: 8,
  };
}

export const NATIVE_SUMMARY_MODES = ["off", "fallback", "always"] as const;
export type NativeSummaryMode = (typeof NATIVE_SUMMARY_MODES)[number];

/** Fork Turn 1 (brief) composition. */
export interface BriefConfig {
  /**
   * Pi native compaction summary of the parent branch under `Earlier context:`.
   * "fallback" = only when the ledger is empty, invalid or stale; "always" = every fork.
   */
  nativeSummary: NativeSummaryMode;
  /** Output cap for that summary (tokens; text clipped at ~4 chars/token). */
  nativeSummaryMaxTokens: number;
}

export function defaultBriefConfig(): BriefConfig {
  return { nativeSummary: "fallback", nativeSummaryMaxTokens: 2_000 };
}

export interface GraftConfig {
  extract: ExtractConfig;
  splice: SpliceConfig;
  brief: BriefConfig;
  /** Background-call model overrides (empty = everything on the session model). */
  models: ModelsConfig;
  /** Legacy settings accepted but ignored/remapped (surface once). */
  deprecations: string[];
}

export function defaultConfig(): GraftConfig {
  return {
    extract: defaultExtractConfig(),
    splice: defaultSpliceConfig(),
    brief: defaultBriefConfig(),
    models: {},
    deprecations: [],
  };
}

function parsePositiveInt(value: unknown, label: string): number {
  if (typeof value !== "number" || !Number.isInteger(value) || value <= 0) {
    throw new Error(`${label} must be a positive integer`);
  }
  return value;
}

function parsePercent(value: unknown, label: string): number {
  if (typeof value !== "number" || !Number.isFinite(value) || value <= 0 || value > 100) {
    throw new Error(`${label} must be a number in (0, 100]`);
  }
  return value;
}

function parseRatio(value: unknown, label: string): number {
  if (typeof value !== "number" || !Number.isFinite(value) || value <= 0 || value >= 1) {
    throw new Error(`${label} must be a number in (0, 1)`);
  }
  return value;
}

function parseModelPair(value: unknown, label: string): ModelPair | undefined {
  if (value === undefined || value === null) return undefined;
  if (typeof value !== "object" || Array.isArray(value)) {
    throw new Error(`${label} must be an object with provider and id`);
  }
  const rec = value as Record<string, unknown>;
  const provider = typeof rec.provider === "string" ? rec.provider.trim() : "";
  const id = typeof rec.id === "string" ? rec.id.trim() : "";
  if (!provider && !id) return undefined;
  if (!provider || !id) throw new Error(`${label} must specify both provider and id`);
  let api: string | undefined;
  if (rec.api !== undefined) {
    if (typeof rec.api !== "string" || !rec.api.trim()) throw new Error(`${label}.api must be a non-empty string`);
    api = rec.api.trim();
  }
  return { provider, id, ...(api ? { api } : {}) };
}

function parseNonNegativeInt(value: unknown, label: string): number {
  if (typeof value !== "number" || !Number.isInteger(value) || value < 0) {
    throw new Error(`${label} must be a non-negative integer`);
  }
  return value;
}

function parseThinkingLevel(value: unknown, label: string): string {
  const v = typeof value === "string" ? value.trim().toLowerCase() : "";
  if (!(THINKING_LEVELS as readonly string[]).includes(v)) {
    throw new Error(`${label} must be one of ${THINKING_LEVELS.join(", ")}`);
  }
  return v;
}

/** `null` or blank provider+id = inherit the session model (resets a lower layer). */
function parseModelConfig(value: unknown, label: string): ModelConfig | undefined {
  if (value === null) return undefined;
  if (typeof value !== "object" || Array.isArray(value)) {
    throw new Error(`${label} must be an object with provider and id (or null)`);
  }
  const rec = value as Record<string, unknown>;
  for (const key of Object.keys(rec)) {
    if (key !== "provider" && key !== "id" && key !== "api" && key !== "thinkingLevel") {
      throw new Error(`${label}: unknown setting "${key}"`);
    }
  }
  const pair = parseModelPair(rec, label);
  if (rec.thinkingLevel === undefined) return pair;
  if (!pair) throw new Error(`${label}.thinkingLevel requires provider and id`);
  return { ...pair, thinkingLevel: parseThinkingLevel(rec.thinkingLevel, `${label}.thinkingLevel`) };
}

function mergeModelsConfig(base: ModelsConfig, raw: Record<string, unknown>, sourceLabel: string): ModelsConfig {
  const next: ModelsConfig = { ...base };
  for (const key of Object.keys(raw)) {
    if (!(MODEL_KEYS as readonly string[]).includes(key)) throw new Error(`${sourceLabel}: unknown setting "${key}"`);
    const parsed = parseModelConfig(raw[key], `${sourceLabel}.${key}`);
    const k = key as (typeof MODEL_KEYS)[number];
    if (parsed) next[k] = parsed;
    else delete next[k];
  }
  return next;
}

function parseBool(value: unknown, label: string): boolean {
  if (typeof value !== "boolean") throw new Error(`${label} must be a boolean`);
  return value;
}

function mergeExtractConfig(base: ExtractConfig, raw: Record<string, unknown>, sourceLabel: string): ExtractConfig {
  const next: ExtractConfig = { ...base };
  const allowed = new Set([
    "enabled",
    "maxTokens",
    "idleThresholdPercent",
    "midSessionThresholdPercent",
    "minNewRounds",
    "notifyOnExtract",
    "workerBuilder",
  ]);
  for (const key of Object.keys(raw)) {
    if (!allowed.has(key)) throw new Error(`${sourceLabel}: unknown setting "${key}"`);
  }
  if (raw.enabled !== undefined) next.enabled = parseBool(raw.enabled, `${sourceLabel}.enabled`);
  if (raw.maxTokens !== undefined) next.maxTokens = parsePositiveInt(raw.maxTokens, `${sourceLabel}.maxTokens`);
  if (raw.idleThresholdPercent !== undefined) {
    next.idleThresholdPercent = parsePercent(raw.idleThresholdPercent, `${sourceLabel}.idleThresholdPercent`);
  }
  if (raw.midSessionThresholdPercent !== undefined) {
    next.midSessionThresholdPercent = parsePercent(
      raw.midSessionThresholdPercent,
      `${sourceLabel}.midSessionThresholdPercent`,
    );
  }
  if (raw.minNewRounds !== undefined)
    next.minNewRounds = parsePositiveInt(raw.minNewRounds, `${sourceLabel}.minNewRounds`);
  if (raw.notifyOnExtract !== undefined) {
    next.notifyOnExtract = parseBool(raw.notifyOnExtract, `${sourceLabel}.notifyOnExtract`);
  }
  if (raw.workerBuilder !== undefined)
    next.workerBuilder = parseBool(raw.workerBuilder, `${sourceLabel}.workerBuilder`);
  return next;
}

/** Ledger-era settings: `enabled`/`maxTokens`/`notifyOnAnnotate` remap onto `extract`; the rest are ignored. */
const LEGACY_LEDGER_IGNORED = new Set([
  "model",
  "thinkingLevel",
  "tokenDeltaThreshold",
  "roundDeltaThreshold",
  "maxDistilledChars",
]);

function mergeLegacyLedgerConfig(
  base: ExtractConfig,
  raw: Record<string, unknown>,
  sourceLabel: string,
  deprecations: string[],
): ExtractConfig {
  const mapped: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(raw)) {
    if (key === "enabled" || key === "maxTokens") mapped[key] = value;
    else if (key === "notifyOnAnnotate") mapped.notifyOnExtract = value;
    else if (LEGACY_LEDGER_IGNORED.has(key)) {
      deprecations.push(`${sourceLabel}.${key} is ignored (extraction runs cache-warm on the session model)`);
    } else throw new Error(`${sourceLabel}: unknown setting "${key}"`);
  }
  deprecations.push(`${sourceLabel} is deprecated; use "extract"`);
  return mergeExtractConfig(base, mapped, sourceLabel);
}

const LEGACY_SPLICE_IGNORED = new Set(["ledgerFlushTimeoutMs", "flushLedgerBeforeSplice"]);

function mergeSpliceConfig(
  base: SpliceConfig,
  rawIn: Record<string, unknown>,
  sourceLabel: string,
  deprecations: string[] = [],
): SpliceConfig {
  const next: SpliceConfig = { ...base };
  const raw: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(rawIn)) {
    if (LEGACY_SPLICE_IGNORED.has(key)) {
      deprecations.push(`${sourceLabel}.${key} is ignored (extraction is awaited directly before compile)`);
    } else raw[key] = value;
  }
  const allowed = new Set([
    "enabled",
    "onIdle",
    "onShutdown",
    "onMidSession",
    "idleThresholdPercent",
    "midSessionThresholdPercent",
    "minRoundsSinceFork",
    "shrinkageRatio",
    "suppressedBypassTokens",
    "idleTailRounds",
    "midSessionTailRounds",
    "maxTailTokens",
    "maxLineageDepth",
    "maxRecoveredTokens",
    "rememberScript",
    "rememberTimeoutMs",
    "model",
    "defaultProvider",
    "defaultModel",
    "fallbackSessionDir",
    "compactTakeover",
    "compactMaxUncoveredRounds",
  ]);
  for (const key of Object.keys(raw)) {
    if (!allowed.has(key)) throw new Error(`${sourceLabel}: unknown setting "${key}"`);
  }
  if (raw.enabled !== undefined) {
    if (typeof raw.enabled !== "boolean") throw new Error(`${sourceLabel}.enabled must be a boolean`);
    next.enabled = raw.enabled;
  }
  if (raw.idleThresholdPercent !== undefined) {
    next.idleThresholdPercent = parsePercent(raw.idleThresholdPercent, `${sourceLabel}.idleThresholdPercent`);
    // Legacy flat key populates both idle and shutdown (a lower layer's per-trigger value no longer applies).
    next.onIdle = { ...next.onIdle, thresholdPercent: undefined };
    next.onShutdown = { ...next.onShutdown, thresholdPercent: undefined };
  }
  if (raw.midSessionThresholdPercent !== undefined) {
    next.midSessionThresholdPercent = parsePercent(
      raw.midSessionThresholdPercent,
      `${sourceLabel}.midSessionThresholdPercent`,
    );
    next.onMidSession = { ...next.onMidSession, thresholdPercent: undefined };
  }
  const triggers = [
    ["onIdle", "idleThresholdPercent"],
    ["onShutdown", "idleThresholdPercent"],
    ["onMidSession", "midSessionThresholdPercent"],
  ] as const;
  for (const [key, flat] of triggers) {
    if (raw[key] === undefined) continue;
    const merged = mergeTriggerConfig(next[key], raw[key], `${sourceLabel}.${key}`);
    if (raw[flat] !== undefined && merged.thresholdPercent !== undefined && merged.thresholdPercent !== next[flat]) {
      throw new Error(
        `${sourceLabel}: ${flat} (${next[flat]}) conflicts with ${key}.thresholdPercent (${merged.thresholdPercent})`,
      );
    }
    next[key] = merged;
  }
  if (raw.minRoundsSinceFork !== undefined) {
    next.minRoundsSinceFork = parsePositiveInt(raw.minRoundsSinceFork, `${sourceLabel}.minRoundsSinceFork`);
  }
  if (raw.shrinkageRatio !== undefined) {
    next.shrinkageRatio = parseRatio(raw.shrinkageRatio, `${sourceLabel}.shrinkageRatio`);
  }
  if (raw.suppressedBypassTokens !== undefined) {
    next.suppressedBypassTokens = parsePositiveInt(raw.suppressedBypassTokens, `${sourceLabel}.suppressedBypassTokens`);
  }
  if (raw.idleTailRounds !== undefined) {
    next.idleTailRounds = parsePositiveInt(raw.idleTailRounds, `${sourceLabel}.idleTailRounds`);
  }
  if (raw.midSessionTailRounds !== undefined) {
    next.midSessionTailRounds = parsePositiveInt(raw.midSessionTailRounds, `${sourceLabel}.midSessionTailRounds`);
  }
  if (raw.maxTailTokens !== undefined) {
    next.maxTailTokens = parsePositiveInt(raw.maxTailTokens, `${sourceLabel}.maxTailTokens`);
  }
  if (raw.maxLineageDepth !== undefined) {
    next.maxLineageDepth = parsePositiveInt(raw.maxLineageDepth, `${sourceLabel}.maxLineageDepth`);
  }
  if (raw.maxRecoveredTokens !== undefined) {
    next.maxRecoveredTokens = parsePositiveInt(raw.maxRecoveredTokens, `${sourceLabel}.maxRecoveredTokens`);
  }
  if (raw.rememberScript !== undefined) {
    if (typeof raw.rememberScript !== "string") {
      throw new Error(`${sourceLabel}.rememberScript must be a string`);
    }
    next.rememberScript = raw.rememberScript.trim() || undefined;
  }
  if (raw.compactTakeover !== undefined) {
    if (raw.compactTakeover !== "ledger" && raw.compactTakeover !== "native") {
      throw new Error(`${sourceLabel}.compactTakeover must be "ledger" or "native"`);
    }
    next.compactTakeover = raw.compactTakeover;
  }
  if (raw.compactMaxUncoveredRounds !== undefined) {
    next.compactMaxUncoveredRounds = parsePositiveInt(
      raw.compactMaxUncoveredRounds,
      `${sourceLabel}.compactMaxUncoveredRounds`,
    );
  }
  if (raw.rememberTimeoutMs !== undefined) {
    next.rememberTimeoutMs = parsePositiveInt(raw.rememberTimeoutMs, `${sourceLabel}.rememberTimeoutMs`);
  }
  if (raw.model !== undefined) next.model = parseModelPair(raw.model, `${sourceLabel}.model`);
  if (raw.defaultProvider !== undefined) {
    if (typeof raw.defaultProvider !== "string" || !raw.defaultProvider.trim()) {
      throw new Error(`${sourceLabel}.defaultProvider must be a non-empty string`);
    }
    next.defaultProvider = raw.defaultProvider.trim();
  }
  if (raw.defaultModel !== undefined) {
    if (typeof raw.defaultModel !== "string" || !raw.defaultModel.trim()) {
      throw new Error(`${sourceLabel}.defaultModel must be a non-empty string`);
    }
    next.defaultModel = raw.defaultModel.trim();
  }
  if (raw.fallbackSessionDir !== undefined) {
    if (typeof raw.fallbackSessionDir !== "string") {
      throw new Error(`${sourceLabel}.fallbackSessionDir must be a string`);
    }
    next.fallbackSessionDir = raw.fallbackSessionDir || undefined;
  }
  return next;
}

function mergeTriggerConfig(base: SpliceTriggerConfig, raw: unknown, label: string): SpliceTriggerConfig {
  if (!isRecord(raw)) throw new Error(`${label} must be an object`);
  const next: SpliceTriggerConfig = { ...base };
  for (const key of Object.keys(raw)) {
    if (key !== "enabled" && key !== "thresholdPercent" && key !== "minimumTokens" && key !== "minRoundsSinceFork") {
      throw new Error(`${label}: unknown setting "${key}"`);
    }
  }
  if (raw.enabled !== undefined) next.enabled = parseBool(raw.enabled, `${label}.enabled`);
  if (raw.thresholdPercent !== undefined) {
    next.thresholdPercent = parsePercent(raw.thresholdPercent, `${label}.thresholdPercent`);
  }
  if (raw.minimumTokens !== undefined) {
    next.minimumTokens = parseNonNegativeInt(raw.minimumTokens, `${label}.minimumTokens`);
  }
  if (raw.minRoundsSinceFork !== undefined) {
    next.minRoundsSinceFork = parsePositiveInt(raw.minRoundsSinceFork, `${label}.minRoundsSinceFork`);
  }
  return next;
}

function mergeBriefConfig(base: BriefConfig, raw: Record<string, unknown>, sourceLabel: string): BriefConfig {
  const next: BriefConfig = { ...base };
  for (const key of Object.keys(raw)) {
    if (key !== "nativeSummary" && key !== "nativeSummaryMaxTokens") {
      throw new Error(`${sourceLabel}: unknown setting "${key}"`);
    }
  }
  if (raw.nativeSummary !== undefined) {
    if (!(NATIVE_SUMMARY_MODES as readonly unknown[]).includes(raw.nativeSummary)) {
      throw new Error(`${sourceLabel}.nativeSummary must be "off", "fallback" or "always"`);
    }
    next.nativeSummary = raw.nativeSummary as NativeSummaryMode;
  }
  if (raw.nativeSummaryMaxTokens !== undefined) {
    next.nativeSummaryMaxTokens = parsePositiveInt(raw.nativeSummaryMaxTokens, `${sourceLabel}.nativeSummaryMaxTokens`);
  }
  return next;
}

function applyExtractEnvOverrides(
  config: ExtractConfig,
  deprecations: string[],
  env: NodeJS.ProcessEnv = process.env,
): ExtractConfig {
  const next: ExtractConfig = { ...config };
  const enabledEnv =
    env.PI_GRAFT_EXTRACT_ENABLED?.trim().toLowerCase() ??
    env.PI_GRAFT_LEDGER_ENABLED?.trim().toLowerCase() ??
    env.PI_REEL_LEDGER_ENABLED?.trim().toLowerCase() ??
    env.PI_LEDGER_ENABLED?.trim().toLowerCase();
  if (enabledEnv === "0" || enabledEnv === "false") next.enabled = false;
  else if (enabledEnv === "1" || enabledEnv === "true") next.enabled = true;
  for (const name of [
    "PI_GRAFT_LEDGER_PROVIDER",
    "PI_GRAFT_LEDGER_MODEL",
    "PI_REEL_LEDGER_PROVIDER",
    "PI_REEL_LEDGER_MODEL",
    "PI_LEDGER_PROVIDER",
    "PI_LEDGER_MODEL",
  ]) {
    if (env[name]?.trim()) {
      deprecations.push(`${name} is ignored (use PI_GRAFT_EXTRACT_PROVIDER/_MODEL or PI_GRAFT_BG_PROVIDER/_MODEL)`);
    }
  }
  return next;
}

function envBool(env: NodeJS.ProcessEnv, name: string): boolean | undefined {
  const v = env[name]?.trim().toLowerCase();
  if (v === "0" || v === "false") return false;
  if (v === "1" || v === "true") return true;
  return undefined;
}

function envNonNegativeInt(env: NodeJS.ProcessEnv, name: string): number | undefined {
  const v = env[name]?.trim();
  if (!v) return undefined;
  if (!/^\d+$/.test(v)) throw new Error(`${name} must be a non-negative integer`);
  return Number(v);
}

function applySpliceEnvOverrides(config: SpliceConfig, env: NodeJS.ProcessEnv = process.env): SpliceConfig {
  const next: SpliceConfig = { ...config };
  const enabledEnv =
    env.PI_GRAFT_SPLICE_ENABLED?.trim().toLowerCase() ?? env.PI_REEL_SPLICE_ENABLED?.trim().toLowerCase();
  if (enabledEnv === "0" || enabledEnv === "false") next.enabled = false;
  else if (enabledEnv === "1" || enabledEnv === "true") next.enabled = true;
  const onIdle = envBool(env, "PI_GRAFT_SPLICE_ON_IDLE");
  const onShutdown = envBool(env, "PI_GRAFT_SPLICE_ON_SHUTDOWN");
  const onMid = envBool(env, "PI_GRAFT_SPLICE_ON_MID_SESSION");
  const idleMin = envNonNegativeInt(env, "PI_GRAFT_SPLICE_IDLE_MIN_TOKENS");
  const shutdownMin = envNonNegativeInt(env, "PI_GRAFT_SPLICE_SHUTDOWN_MIN_TOKENS");
  next.onIdle = {
    ...next.onIdle,
    ...(onIdle !== undefined ? { enabled: onIdle } : {}),
    ...(idleMin !== undefined ? { minimumTokens: idleMin } : {}),
  };
  next.onShutdown = {
    ...next.onShutdown,
    ...(onShutdown !== undefined ? { enabled: onShutdown } : {}),
    ...(shutdownMin !== undefined ? { minimumTokens: shutdownMin } : {}),
  };
  if (onMid !== undefined) next.onMidSession = { ...next.onMidSession, enabled: onMid };
  return next;
}

/**
 * Split `<PREFIX>_PROVIDER` / `_MODEL` / `_THINKING` (ids may contain `/` or `:`).
 * Both set = override; both set but blank = reset to session model; one alone throws.
 */
function envModel(
  env: NodeJS.ProcessEnv,
  prefix: string,
  base: ModelConfig | undefined,
): { set: boolean; value: ModelConfig | undefined } {
  const pName = `${prefix}_PROVIDER`;
  const mName = `${prefix}_MODEL`;
  const tName = `${prefix}_THINKING`;
  const provider = env[pName]?.trim();
  const id = env[mName]?.trim();
  const thinking = env[tName]?.trim();
  let value = base;
  let set = false;
  if (provider !== undefined || id !== undefined) {
    if (Boolean(provider) !== Boolean(id)) throw new Error(`${pName} and ${mName} must be set together`);
    value = provider && id ? { provider, id } : undefined;
    set = true;
  }
  if (thinking) {
    if (!value) throw new Error(`${tName} requires ${pName} and ${mName} (or a configured model)`);
    value = { ...value, thinkingLevel: parseThinkingLevel(thinking, tName) };
    set = true;
  }
  return { set, value };
}

function applyModelsEnvOverrides(config: ModelsConfig, env: NodeJS.ProcessEnv = process.env): ModelsConfig {
  const next: ModelsConfig = { ...config };
  const prefixes = [
    ["background", "PI_GRAFT_BG"],
    ["builder", "PI_GRAFT_BUILDER"],
    ["summary", "PI_GRAFT_SUMMARY"],
    ["extract", "PI_GRAFT_EXTRACT"],
  ] as const;
  for (const [key, prefix] of prefixes) {
    const { set, value } = envModel(env, prefix, next[key]);
    if (!set) continue;
    if (value) next[key] = value;
    else delete next[key];
  }
  return next;
}

/** `PI_GRAFT_NATIVE_SUMMARY=off|fallback|always` (bench arms). */
function applyBriefEnvOverrides(config: BriefConfig, env: NodeJS.ProcessEnv = process.env): BriefConfig {
  const mode = env.PI_GRAFT_NATIVE_SUMMARY?.trim().toLowerCase();
  if (mode && (NATIVE_SUMMARY_MODES as readonly string[]).includes(mode)) {
    return { ...config, nativeSummary: mode as NativeSummaryMode };
  }
  return config;
}

async function readOptionalJson(filePath: string): Promise<Record<string, unknown> | undefined> {
  let raw: string;
  try {
    raw = await readFile(filePath, "utf8");
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return undefined;
    throw error;
  }
  const parsed: unknown = JSON.parse(raw);
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
    throw new Error(`${filePath} must contain a JSON object`);
  }
  return parsed as Record<string, unknown>;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === "object" && !Array.isArray(value);
}

function applyConfigRaw(
  config: GraftConfig,
  raw: Record<string, unknown> | undefined,
  sourcePath: string,
): GraftConfig {
  if (!raw) return config;
  const deprecations = [...config.deprecations];
  let next = config;
  if (raw.ledger !== undefined) {
    if (!isRecord(raw.ledger)) throw new Error(`${sourcePath}.ledger must be an object`);
    next = {
      ...next,
      extract: mergeLegacyLedgerConfig(next.extract, raw.ledger, `${sourcePath}.ledger`, deprecations),
    };
  }
  if (raw.extract !== undefined) {
    if (!isRecord(raw.extract)) throw new Error(`${sourcePath}.extract must be an object`);
    next = { ...next, extract: mergeExtractConfig(next.extract, raw.extract, `${sourcePath}.extract`) };
  }
  if (raw.splice !== undefined) {
    if (!isRecord(raw.splice)) throw new Error(`${sourcePath}.splice must be an object`);
    next = { ...next, splice: mergeSpliceConfig(next.splice, raw.splice, `${sourcePath}.splice`, deprecations) };
  }
  if (raw.brief !== undefined) {
    if (!isRecord(raw.brief)) throw new Error(`${sourcePath}.brief must be an object`);
    next = { ...next, brief: mergeBriefConfig(next.brief, raw.brief, `${sourcePath}.brief`) };
  }
  if (raw.models !== undefined) {
    if (!isRecord(raw.models)) throw new Error(`${sourcePath}.models must be an object`);
    next = { ...next, models: mergeModelsConfig(next.models, raw.models, `${sourcePath}.models`) };
  }
  return { ...next, deprecations };
}

/**
 * Loads unified `~/.pi/agent/pi-graft.json` (`{ extract, splice, brief, models }`;
 * legacy `ledger` is remapped onto `extract`),
 * then `.pi/pi-graft.json` when the project is trusted, then env overrides.
 * Each location falls back to the legacy `pi-reel.json` filename when the
 * primary file is absent (primary wins when present).
 * Fail-open on missing file; throws on invalid values.
 */
async function readConfigWithLegacyFallback(
  primaryPath: string,
  legacyPath: string,
): Promise<{ raw: Record<string, unknown> | undefined; sourcePath: string }> {
  const primary = await readOptionalJson(primaryPath);
  if (primary !== undefined) return { raw: primary, sourcePath: primaryPath };
  const legacy = await readOptionalJson(legacyPath);
  return { raw: legacy, sourcePath: legacy !== undefined ? legacyPath : primaryPath };
}

export async function loadConfig(ctx: Pick<ExtensionContext, "cwd" | "isProjectTrusted">): Promise<GraftConfig> {
  let config = defaultConfig();
  const globalPaths = {
    primary: join(getAgentDir(), "pi-graft.json"),
    legacy: join(getAgentDir(), "pi-reel.json"),
  };
  const global = await readConfigWithLegacyFallback(globalPaths.primary, globalPaths.legacy);
  config = applyConfigRaw(config, global.raw, global.sourcePath);

  if (ctx.isProjectTrusted()) {
    const projectPaths = {
      primary: join(ctx.cwd, CONFIG_DIR_NAME, "pi-graft.json"),
      legacy: join(ctx.cwd, CONFIG_DIR_NAME, "pi-reel.json"),
    };
    const project = await readConfigWithLegacyFallback(projectPaths.primary, projectPaths.legacy);
    config = applyConfigRaw(config, project.raw, project.sourcePath);
  }

  const deprecations = [...config.deprecations];
  return {
    extract: applyExtractEnvOverrides(config.extract, deprecations),
    splice: applySpliceEnvOverrides(config.splice),
    brief: applyBriefEnvOverrides(config.brief),
    models: applyModelsEnvOverrides(config.models),
    deprecations,
  };
}
