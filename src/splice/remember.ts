import { execFile } from "node:child_process";
import { promisify } from "node:util";

const execFileAsync = promisify(execFile);

/**
 * Optional, strictly bounded `remember checkpoint` bridge. Enriches the fork
 * with static graph impact (targets -> tests -> direct consumers) and
 * verified pitfalls. Fail-open: any error, timeout, or shape mismatch yields
 * `undefined` and the fork compiles cleanly from pi-graft + git + tail.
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

function isStringArray(value: unknown): value is string[] {
  return Array.isArray(value) && value.every((item) => typeof item === "string");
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

export async function queryRememberCheckpoint(query: RememberQuery): Promise<RememberEnrichment | undefined> {
  if (!query.goal.trim()) return undefined;
  const argv = [
    query.script,
    "checkpoint",
    query.goal,
    "--repo",
    query.cwd,
    "--include-current",
    "--include-pitfalls",
    "--no-baseline",
    ...query.paths.slice(0, 6).flatMap((p) => ["--path", p]),
  ];
  try {
    const { stdout } = await execFileAsync("python3", argv, {
      timeout: query.timeoutMs ?? 8_000,
      maxBuffer: 2 * 1024 * 1024,
    });
    const parsed: unknown = JSON.parse(stdout);
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return undefined;
    const rec = parsed as Record<string, unknown>;
    const files = isStringArray(rec.files) ? cleanPaths(rec.files) : [];
    const verifiedPitfalls = isStringArray(rec.verified_pitfalls)
      ? rec.verified_pitfalls.map((s) => s.trim()).filter(Boolean).slice(0, 8)
      : [];
    if (files.length === 0 && verifiedPitfalls.length === 0) return undefined;
    return { files, verifiedPitfalls };
  } catch {
    return undefined;
  }
}
