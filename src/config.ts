import { readFile } from "node:fs/promises";
import { join } from "node:path";
import { CONFIG_DIR_NAME, type ExtensionContext, getAgentDir } from "@earendil-works/pi-coding-agent";
import { applyEnvOverrides } from "./config-env.ts";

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

/** Per-trigger automatic splice gate. Fires only when every set gate passes (AND). */
export interface SpliceTriggerConfig {
  enabled: boolean;
  /** Percent of context window. */
  thresholdPercent: number;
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
  /** Optional explicit fork-compaction model pair; unset = session/Pi-default model, else fail closed. */
  model?: ModelPair;
  /** Fallback session dir when the manager exposes no session file (tests). */
  fallbackSessionDir?: string;
  /** `session_before_compact` takeover: "ledger" = ledger summary (fresh cache-warm extract when stale); "native" = Pi default. */
  compactTakeover: "ledger" | "native";
  /** Uncovered completed rounds past the last ledger entry before threshold/manual takeover defers to native. */
  compactMaxUncoveredRounds: number;
}

export const NATIVE_SUMMARY_MODES = ["off", "fallback", "always"] as const;
export type NativeSummaryMode = (typeof NATIVE_SUMMARY_MODES)[number];

/** Fork Turn 1 (brief) composition. */
export interface BriefConfig {
  /**
   * Pi native compaction summary of the parent branch under `Earlier context:`.
   * "fallback" = only when the ledger is empty or stale; "always" = every fork.
   */
  nativeSummary: NativeSummaryMode;
  /** Output cap for that summary (tokens; text clipped at ~4 chars/token). */
  nativeSummaryMaxTokens: number;
}

export interface GraftConfig {
  extract: ExtractConfig;
  splice: SpliceConfig;
  brief: BriefConfig;
  /** Background-call model overrides (empty = everything on the session model). */
  models: ModelsConfig;
}

export function defaultConfig(): GraftConfig {
  return {
    extract: {
      enabled: true,
      maxTokens: DEFAULT_MAX_TOKENS,
      idleThresholdPercent: 10,
      midSessionThresholdPercent: 45,
      minNewRounds: 2,
      notifyOnExtract: false,
      workerBuilder: true,
    },
    splice: {
      enabled: true,
      onIdle: { enabled: true, thresholdPercent: 20, minimumTokens: 0 },
      onShutdown: { enabled: true, thresholdPercent: 20, minimumTokens: 0, minRoundsSinceFork: 1 },
      onMidSession: { enabled: true, thresholdPercent: 70, minimumTokens: 0 },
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
      fallbackSessionDir: undefined,
      compactTakeover: "ledger",
      compactMaxUncoveredRounds: 8,
    },
    brief: { nativeSummary: "fallback", nativeSummaryMaxTokens: 2_000 },
    models: {},
  };
}

// ---------------------------------------------------------------- parsers

type FieldSpec<T> = Record<string, (target: T, value: unknown, label: string) => void>;

function applyFields<T extends object>(target: T, raw: Record<string, unknown>, label: string, spec: FieldSpec<T>): T {
  for (const [key, value] of Object.entries(raw)) {
    const apply = spec[key];
    if (!apply) throw new Error(`${label}: unknown setting "${key}"`);
    apply(target, value, `${label}.${key}`);
  }
  return target;
}

const boolField =
  <T extends object>(key: keyof T) =>
  (target: T, value: unknown, label: string): void => {
    if (typeof value !== "boolean") throw new Error(`${label} must be a boolean`);
    target[key] = value as T[keyof T];
  };
const posIntField =
  <T extends object>(key: keyof T) =>
  (target: T, value: unknown, label: string): void => {
    if (typeof value !== "number" || !Number.isInteger(value) || value <= 0)
      throw new Error(`${label} must be a positive integer`);
    target[key] = value as T[keyof T];
  };
const nonNegIntField =
  <T extends object>(key: keyof T) =>
  (target: T, value: unknown, label: string): void => {
    if (typeof value !== "number" || !Number.isInteger(value) || value < 0)
      throw new Error(`${label} must be a non-negative integer`);
    target[key] = value as T[keyof T];
  };
const percentField =
  <T extends object>(key: keyof T) =>
  (target: T, value: unknown, label: string): void => {
    if (typeof value !== "number" || !Number.isFinite(value) || value <= 0 || value > 100)
      throw new Error(`${label} must be a number in (0, 100]`);
    target[key] = value as T[keyof T];
  };
const strField =
  <T extends object>(key: keyof T) =>
  (target: T, value: unknown, label: string): void => {
    if (typeof value !== "string") throw new Error(`${label} must be a string`);
    target[key] = (value.trim() || undefined) as T[keyof T];
  };

export function parseThinkingLevel(value: unknown, label: string): string {
  const v = typeof value === "string" ? value.trim().toLowerCase() : "";
  if (!(THINKING_LEVELS as readonly string[]).includes(v)) {
    throw new Error(`${label} must be one of ${THINKING_LEVELS.join(", ")}`);
  }
  return v;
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

const EXTRACT_SPEC: FieldSpec<ExtractConfig> = {
  enabled: boolField("enabled"),
  maxTokens: posIntField("maxTokens"),
  idleThresholdPercent: percentField("idleThresholdPercent"),
  midSessionThresholdPercent: percentField("midSessionThresholdPercent"),
  minNewRounds: posIntField("minNewRounds"),
  notifyOnExtract: boolField("notifyOnExtract"),
  workerBuilder: boolField("workerBuilder"),
};

const TRIGGER_SPEC: FieldSpec<SpliceTriggerConfig> = {
  enabled: boolField("enabled"),
  thresholdPercent: percentField("thresholdPercent"),
  minimumTokens: nonNegIntField("minimumTokens"),
  minRoundsSinceFork: posIntField("minRoundsSinceFork"),
};

function mergeTrigger(base: SpliceTriggerConfig, raw: unknown, label: string): SpliceTriggerConfig {
  if (!isRecord(raw)) throw new Error(`${label} must be an object`);
  return applyFields({ ...base }, raw, label, TRIGGER_SPEC);
}

const SPLICE_SPEC: FieldSpec<SpliceConfig> = {
  enabled: boolField("enabled"),
  onIdle: (target, value, label) => {
    target.onIdle = mergeTrigger(target.onIdle, value, label);
  },
  onShutdown: (target, value, label) => {
    target.onShutdown = mergeTrigger(target.onShutdown, value, label);
  },
  onMidSession: (target, value, label) => {
    target.onMidSession = mergeTrigger(target.onMidSession, value, label);
  },
  minRoundsSinceFork: posIntField("minRoundsSinceFork"),
  shrinkageRatio: (target, value, label) => {
    if (typeof value !== "number" || !Number.isFinite(value) || value <= 0 || value >= 1)
      throw new Error(`${label} must be a number in (0, 1)`);
    target.shrinkageRatio = value;
  },
  suppressedBypassTokens: posIntField("suppressedBypassTokens"),
  idleTailRounds: posIntField("idleTailRounds"),
  midSessionTailRounds: posIntField("midSessionTailRounds"),
  maxTailTokens: posIntField("maxTailTokens"),
  maxLineageDepth: posIntField("maxLineageDepth"),
  maxRecoveredTokens: posIntField("maxRecoveredTokens"),
  rememberScript: strField("rememberScript"),
  rememberTimeoutMs: posIntField("rememberTimeoutMs"),
  model: (target, value, label) => {
    target.model = parseModelPair(value, label);
  },
  fallbackSessionDir: strField("fallbackSessionDir"),
  compactTakeover: (target, value, label) => {
    if (value !== "ledger" && value !== "native") throw new Error(`${label} must be "ledger" or "native"`);
    target.compactTakeover = value;
  },
  compactMaxUncoveredRounds: posIntField("compactMaxUncoveredRounds"),
};

const BRIEF_SPEC: FieldSpec<BriefConfig> = {
  nativeSummary: (target, value, label) => {
    if (!(NATIVE_SUMMARY_MODES as readonly unknown[]).includes(value))
      throw new Error(`${label} must be "off", "fallback" or "always"`);
    target.nativeSummary = value as NativeSummaryMode;
  },
  nativeSummaryMaxTokens: posIntField("nativeSummaryMaxTokens"),
};

// ---------------------------------------------------------------- loading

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

const TOP_LEVEL_KEYS = new Set(["extract", "splice", "brief", "models"]);

function applyConfigRaw(
  config: GraftConfig,
  raw: Record<string, unknown> | undefined,
  sourcePath: string,
): GraftConfig {
  if (!raw) return config;
  for (const key of Object.keys(raw)) {
    if (!TOP_LEVEL_KEYS.has(key)) throw new Error(`${sourcePath}: unknown setting "${key}"`);
  }
  const section = <T>(name: string): Record<string, unknown> | undefined => {
    const value = raw[name];
    if (value === undefined) return undefined;
    if (!isRecord(value)) throw new Error(`${sourcePath}.${name} must be an object`);
    return value;
  };
  const next = { ...config };
  const extract = section("extract");
  if (extract) next.extract = applyFields({ ...config.extract }, extract, `${sourcePath}.extract`, EXTRACT_SPEC);
  const splice = section("splice");
  if (splice) next.splice = applyFields({ ...config.splice }, splice, `${sourcePath}.splice`, SPLICE_SPEC);
  const brief = section("brief");
  if (brief) next.brief = applyFields({ ...config.brief }, brief, `${sourcePath}.brief`, BRIEF_SPEC);
  const models = section("models");
  if (models) next.models = mergeModelsConfig(config.models, models, `${sourcePath}.models`);
  return next;
}

/**
 * Loads `~/.pi/agent/pi-graft.json` (`{ extract, splice, brief, models }`),
 * then `.pi/pi-graft.json` when the project is trusted, then env overrides.
 * Fail-open on missing file; throws on invalid values or unknown settings.
 */
export async function loadConfig(ctx: Pick<ExtensionContext, "cwd" | "isProjectTrusted">): Promise<GraftConfig> {
  let config = defaultConfig();
  config = applyConfigRaw(
    config,
    await readOptionalJson(join(getAgentDir(), "pi-graft.json")),
    join(getAgentDir(), "pi-graft.json"),
  );
  if (ctx.isProjectTrusted()) {
    const projectPath = join(ctx.cwd, CONFIG_DIR_NAME, "pi-graft.json");
    config = applyConfigRaw(config, await readOptionalJson(projectPath), projectPath);
  }
  return applyEnvOverrides(config);
}
