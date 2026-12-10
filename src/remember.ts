import { execFile } from "node:child_process";
import { promisify } from "node:util";

const execFileAsync = promisify(execFile);

/**
 * Optional, strictly bounded `remember context` bridge. Enriches the fork
 * with goal-ranked files (graph impact: targets -> tests -> direct consumers)
 * and verified pitfalls from remember's ContextPacket v1. Fail-open: any
 * error, timeout, or shape mismatch yields `undefined` and the fork compiles
 * cleanly from pi-graft + git + tail.
 */

export interface RememberEnrichment {
  files: string[];
  verifiedPitfalls: string[];
}

export interface RememberQuery {
  cwd: string;
  goal: string;
  paths: string[];
  script: string;
  timeoutMs?: number;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === "object" && !Array.isArray(value);
}

function cleanPaths(paths: string[]): string[] {
  const seen = new Set<string>();
  const out: string[] = [];
  for (const p of paths) {
    const trimmed = p.trim().replace(/^\.\//, "");
    if (!trimmed || seen.has(trimmed)) continue;
    seen.add(trimmed);
    out.push(trimmed);
    if (out.length >= 24) break;
  }
  return out;
}

/** `files[]` entries are `{ path, ranges? }`; bare strings tolerated. */
function filePaths(raw: unknown): string[] {
  if (!Array.isArray(raw)) return [];
  return raw
    .map((item) => (typeof item === "string" ? item : isRecord(item) ? item.path : undefined))
    .filter((p): p is string => typeof p === "string");
}

/** `pitfalls[]` entries are `{ text, verified?, ... }`; drops explicitly unverified ones. */
function pitfallTexts(raw: unknown): string[] {
  if (!Array.isArray(raw)) return [];
  return raw
    .filter(
      (item): item is Record<string, unknown> & { text: string } =>
        isRecord(item) && typeof item.text === "string" && item.verified !== false,
    )
    .map((item) => item.text.trim())
    .filter(Boolean);
}

/** Parses a ContextPacket v1; exported for tests. */
export function parseRememberContext(stdout: string): RememberEnrichment | undefined {
  const parsed: unknown = JSON.parse(stdout);
  if (!isRecord(parsed)) return undefined;
  const files = cleanPaths(filePaths(parsed.files));
  const verifiedPitfalls = pitfallTexts(parsed.pitfalls).slice(0, 8);
  if (files.length === 0 && verifiedPitfalls.length === 0) return undefined;
  return { files, verifiedPitfalls };
}

export async function queryRememberContext(query: RememberQuery): Promise<RememberEnrichment | undefined> {
  if (!query.goal.trim()) return undefined;
  const argv = [
    query.script,
    "context",
    query.goal,
    "--repo",
    query.cwd,
    "--include-current",
    "--include-pitfalls",
    "--no-repo-map",
    ...query.paths.slice(0, 6).flatMap((p) => ["--path", p]),
  ];
  try {
    const { stdout } = await execFileAsync("python3", argv, {
      timeout: query.timeoutMs ?? 8_000,
      maxBuffer: 2 * 1024 * 1024,
    });
    return parseRememberContext(stdout);
  } catch {
    return undefined;
  }
}
