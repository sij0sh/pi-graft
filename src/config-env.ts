import {
  type GraftConfig,
  type ModelConfig,
  type ModelsConfig,
  NATIVE_SUMMARY_MODES,
  type NativeSummaryMode,
  parseThinkingLevel,
} from "./config.ts";

/** Canonical `PI_GRAFT_*` env overrides applied over file config. */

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

export function applyEnvOverrides(config: GraftConfig, env: NodeJS.ProcessEnv = process.env): GraftConfig {
  const extractEnabled = envBool(env, "PI_GRAFT_EXTRACT_ENABLED");
  const spliceEnabled = envBool(env, "PI_GRAFT_SPLICE_ENABLED");
  const onIdle = envBool(env, "PI_GRAFT_SPLICE_ON_IDLE");
  const onShutdown = envBool(env, "PI_GRAFT_SPLICE_ON_SHUTDOWN");
  const onMid = envBool(env, "PI_GRAFT_SPLICE_ON_MID_SESSION");
  const idleMin = envNonNegativeInt(env, "PI_GRAFT_SPLICE_IDLE_MIN_TOKENS");
  const shutdownMin = envNonNegativeInt(env, "PI_GRAFT_SPLICE_SHUTDOWN_MIN_TOKENS");
  const models: ModelsConfig = { ...config.models };
  for (const [key, prefix] of [
    ["background", "PI_GRAFT_BG"],
    ["builder", "PI_GRAFT_BUILDER"],
    ["summary", "PI_GRAFT_SUMMARY"],
    ["extract", "PI_GRAFT_EXTRACT"],
  ] as const) {
    const { set, value } = envModel(env, prefix, models[key]);
    if (!set) continue;
    if (value) models[key] = value;
    else delete models[key];
  }
  const mode = env.PI_GRAFT_NATIVE_SUMMARY?.trim().toLowerCase();
  return {
    extract: extractEnabled !== undefined ? { ...config.extract, enabled: extractEnabled } : config.extract,
    splice: {
      ...config.splice,
      ...(spliceEnabled !== undefined ? { enabled: spliceEnabled } : {}),
      onIdle: {
        ...config.splice.onIdle,
        ...(onIdle !== undefined ? { enabled: onIdle } : {}),
        ...(idleMin !== undefined ? { minimumTokens: idleMin } : {}),
      },
      onShutdown: {
        ...config.splice.onShutdown,
        ...(onShutdown !== undefined ? { enabled: onShutdown } : {}),
        ...(shutdownMin !== undefined ? { minimumTokens: shutdownMin } : {}),
      },
      ...(onMid !== undefined ? { onMidSession: { ...config.splice.onMidSession, enabled: onMid } } : {}),
    },
    brief:
      mode && (NATIVE_SUMMARY_MODES as readonly string[]).includes(mode)
        ? { ...config.brief, nativeSummary: mode as NativeSummaryMode }
        : config.brief,
    models,
  };
}
