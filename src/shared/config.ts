import { readFile } from "node:fs/promises";
import { join } from "node:path";
import type { ModelThinkingLevel } from "@earendil-works/pi-ai";
import {
  CONFIG_DIR_NAME,
  getAgentDir,
  type ExtensionContext,
} from "@earendil-works/pi-coding-agent";

export const DEFAULT_TOKEN_DELTA_THRESHOLD = 12_000;
export const DEFAULT_ROUND_DELTA_THRESHOLD = 6;
export const DEFAULT_MAX_DISTILLED_CHARS = 32_000;
export const DEFAULT_MAX_TOKENS = 2_048;
export const DEFAULT_THINKING_LEVEL: ModelThinkingLevel = "low";

export const THINKING_LEVELS = [
  "off",
  "minimal",
  "low",
  "medium",
  "high",
  "xhigh",
  "max",
] as const satisfies readonly ModelThinkingLevel[];

const THINKING_LEVEL_SET = new Set<string>(THINKING_LEVELS);

export interface ModelPair {
  provider: string;
  id: string;
}

export interface LedgerConfig {
  enabled: boolean;
  model?: ModelPair;
  thinkingLevel: ModelThinkingLevel;
  maxTokens: number;
  tokenDeltaThreshold: number;
  roundDeltaThreshold: number;
  maxDistilledChars: number;
  notifyOnAnnotate: boolean;
}

export function defaultLedgerConfig(): LedgerConfig {
  return {
    enabled: true,
    thinkingLevel: DEFAULT_THINKING_LEVEL,
    maxTokens: DEFAULT_MAX_TOKENS,
    tokenDeltaThreshold: DEFAULT_TOKEN_DELTA_THRESHOLD,
    roundDeltaThreshold: DEFAULT_ROUND_DELTA_THRESHOLD,
    maxDistilledChars: DEFAULT_MAX_DISTILLED_CHARS,
    notifyOnAnnotate: false,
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
  /** Pre-fork pi-graft flush budget in ms (skipped on shutdown). */
  ledgerFlushTimeoutMs: number;
  /** Emit a best-effort pi-graft flush before compiling (except shutdown). */
  flushLedgerBeforeSplice: boolean;
  /** Optional path to a `remember` script for static graph impact + verified pitfalls. */
  rememberScript?: string;
  /** Bounded `remember checkpoint` budget in ms; failures fall open. */
  rememberTimeoutMs: number;
  defaultProvider: string;
  defaultModel: string;
  /** Optional explicit fork-compaction model pair; wins over Pi defaults when set. */
  model?: ModelPair;
  /** Fallback session dir when the manager exposes no session file (tests). */
  fallbackSessionDir?: string;
  /** `session_before_compact` takeover: "ledger" = zero-LLM ledger summary; "native" = Pi default. */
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
    ledgerFlushTimeoutMs: 8_000,
    flushLedgerBeforeSplice: true,
    rememberScript: undefined,
    rememberTimeoutMs: 8_000,
    defaultProvider: "commandcode",
    defaultModel: "deepseek/deepseek-v4.1-flash",
    fallbackSessionDir: undefined,
    compactTakeover: "ledger",
    compactMaxUncoveredRounds: 8,
  };
}

export interface GraftConfig {
  ledger: LedgerConfig;
  splice: SpliceConfig;
}

export function defaultConfig(): GraftConfig {
  return { ledger: defaultLedgerConfig(), splice: defaultSpliceConfig() };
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
  return { provider, id };
}

function mergeLedgerConfig(
  base: LedgerConfig,
  raw: Record<string, unknown>,
  sourceLabel: string,
): LedgerConfig {
  const next: LedgerConfig = { ...base };
  const allowed = new Set([
    "enabled",
    "model",
    "thinkingLevel",
    "maxTokens",
    "tokenDeltaThreshold",
    "roundDeltaThreshold",
    "maxDistilledChars",
    "notifyOnAnnotate",
  ]);
  for (const key of Object.keys(raw)) {
    if (!allowed.has(key)) throw new Error(`${sourceLabel}: unknown setting "${key}"`);
  }
  if (raw.enabled !== undefined) {
    if (typeof raw.enabled !== "boolean") throw new Error(`${sourceLabel}.enabled must be a boolean`);
    next.enabled = raw.enabled;
  }
  if (raw.model !== undefined) next.model = parseModelPair(raw.model, `${sourceLabel}.model`);
  if (raw.thinkingLevel !== undefined) {
    if (typeof raw.thinkingLevel !== "string" || !THINKING_LEVEL_SET.has(raw.thinkingLevel)) {
      throw new Error(`${sourceLabel}.thinkingLevel must be one of: ${THINKING_LEVELS.join(", ")}`);
    }
    next.thinkingLevel = raw.thinkingLevel as ModelThinkingLevel;
  }
  if (raw.maxTokens !== undefined) next.maxTokens = parsePositiveInt(raw.maxTokens, `${sourceLabel}.maxTokens`);
  if (raw.tokenDeltaThreshold !== undefined) {
    next.tokenDeltaThreshold = parsePositiveInt(raw.tokenDeltaThreshold, `${sourceLabel}.tokenDeltaThreshold`);
  }
  if (raw.roundDeltaThreshold !== undefined) {
    next.roundDeltaThreshold = parsePositiveInt(raw.roundDeltaThreshold, `${sourceLabel}.roundDeltaThreshold`);
  }
  if (raw.maxDistilledChars !== undefined) {
    next.maxDistilledChars = parsePositiveInt(raw.maxDistilledChars, `${sourceLabel}.maxDistilledChars`);
  }
  if (raw.notifyOnAnnotate !== undefined) {
    if (typeof raw.notifyOnAnnotate !== "boolean") {
      throw new Error(`${sourceLabel}.notifyOnAnnotate must be a boolean`);
    }
    next.notifyOnAnnotate = raw.notifyOnAnnotate;
  }
  return next;
}

function mergeSpliceConfig(
  base: SpliceConfig,
  raw: Record<string, unknown>,
  sourceLabel: string,
): SpliceConfig {
  const next: SpliceConfig = { ...base };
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
    "ledgerFlushTimeoutMs",
    "flushLedgerBeforeSplice",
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
    next.suppressedBypassTokens = parsePositiveInt(
      raw.suppressedBypassTokens,
      `${sourceLabel}.suppressedBypassTokens`,
    );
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
  if (raw.ledgerFlushTimeoutMs !== undefined) {
    next.ledgerFlushTimeoutMs = parsePositiveInt(
      raw.ledgerFlushTimeoutMs,
      `${sourceLabel}.ledgerFlushTimeoutMs`,
    );
  }
  if (raw.flushLedgerBeforeSplice !== undefined) {
    if (typeof raw.flushLedgerBeforeSplice !== "boolean") {
      throw new Error(`${sourceLabel}.flushLedgerBeforeSplice must be a boolean`);
    }
    next.flushLedgerBeforeSplice = raw.flushLedgerBeforeSplice;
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

function applyLedgerEnvOverrides(config: LedgerConfig, env: NodeJS.ProcessEnv = process.env): LedgerConfig {
  const next: LedgerConfig = { ...config };
  const enabledEnv = env.PI_GRAFT_LEDGER_ENABLED?.trim().toLowerCase()
    ?? env.PI_REEL_LEDGER_ENABLED?.trim().toLowerCase()
    ?? env.PI_LEDGER_ENABLED?.trim().toLowerCase();
  if (enabledEnv === "0" || enabledEnv === "false") next.enabled = false;
  else if (enabledEnv === "1" || enabledEnv === "true") next.enabled = true;
  const provider = env.PI_GRAFT_LEDGER_PROVIDER?.trim()
    ?? env.PI_REEL_LEDGER_PROVIDER?.trim() ?? env.PI_LEDGER_PROVIDER?.trim();
  const id = env.PI_GRAFT_LEDGER_MODEL?.trim()
    ?? env.PI_REEL_LEDGER_MODEL?.trim() ?? env.PI_LEDGER_MODEL?.trim();
  if (provider && id) next.model = { provider, id };
  return next;
}

function applySpliceEnvOverrides(config: SpliceConfig, env: NodeJS.ProcessEnv = process.env): SpliceConfig {
  const next: SpliceConfig = { ...config };
  const enabledEnv = env.PI_GRAFT_SPLICE_ENABLED?.trim().toLowerCase()
    ?? env.PI_REEL_SPLICE_ENABLED?.trim().toLowerCase();
  if (enabledEnv === "0" || enabledEnv === "false") next.enabled = false;
  else if (enabledEnv === "1" || enabledEnv === "true") next.enabled = true;
  return next;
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
  let next = config;
  if (raw.ledger !== undefined) {
    if (!isRecord(raw.ledger)) throw new Error(`${sourcePath}.ledger must be an object`);
    next = { ...next, ledger: mergeLedgerConfig(next.ledger, raw.ledger, `${sourcePath}.ledger`) };
  }
  if (raw.splice !== undefined) {
    if (!isRecord(raw.splice)) throw new Error(`${sourcePath}.splice must be an object`);
    next = { ...next, splice: mergeSpliceConfig(next.splice, raw.splice, `${sourcePath}.splice`) };
  }
  return next;
}

/**
 * Loads unified `~/.pi/agent/pi-graft.json` (`{ ledger: {...}, splice: {...} }`),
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

export async function loadConfig(
  ctx: Pick<ExtensionContext, "cwd" | "isProjectTrusted">,
): Promise<GraftConfig> {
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

  return {
    ledger: applyLedgerEnvOverrides(config.ledger),
    splice: applySpliceEnvOverrides(config.splice),
  };
}
