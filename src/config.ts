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

/**
 * Cache-warm state extraction (record step). Always runs on the live
 * session model + thinking level: anything else forfeits the KV prefix.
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

export interface SpliceConfig {
  enabled: boolean;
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
  return { nativeSummary: "always", nativeSummaryMaxTokens: 2_000 };
}

export interface GraftConfig {
  extract: ExtractConfig;
  splice: SpliceConfig;
  brief: BriefConfig;
  /** Legacy settings accepted but ignored/remapped (surface once). */
  deprecations: string[];
}

export function defaultConfig(): GraftConfig {
  return {
    extract: defaultExtractConfig(),
    splice: defaultSpliceConfig(),
    brief: defaultBriefConfig(),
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
  }
  if (raw.midSessionThresholdPercent !== undefined) {
    next.midSessionThresholdPercent = parsePercent(
      raw.midSessionThresholdPercent,
      `${sourceLabel}.midSessionThresholdPercent`,
    );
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
    if (env[name]?.trim()) deprecations.push(`${name} is ignored (extraction runs on the session model)`);
  }
  return next;
}

function applySpliceEnvOverrides(config: SpliceConfig, env: NodeJS.ProcessEnv = process.env): SpliceConfig {
  const next: SpliceConfig = { ...config };
  const enabledEnv =
    env.PI_GRAFT_SPLICE_ENABLED?.trim().toLowerCase() ?? env.PI_REEL_SPLICE_ENABLED?.trim().toLowerCase();
  if (enabledEnv === "0" || enabledEnv === "false") next.enabled = false;
  else if (enabledEnv === "1" || enabledEnv === "true") next.enabled = true;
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
  return { ...next, deprecations };
}

/**
 * Loads unified `~/.pi/agent/pi-graft.json` (`{ extract: {...}, splice: {...} }`;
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
    deprecations,
  };
}
