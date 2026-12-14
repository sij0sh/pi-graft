import { execFile, execFileSync } from "node:child_process";
import { readFileSync, statSync } from "node:fs";
import { basename, join, resolve } from "node:path";
import { promisify } from "node:util";

const execFileAsync = promisify(execFile);
const GIT_TIMEOUT_MS = 3_000;
const MAX_DIRTY_FILES = 100;

export interface GitState {
  git_head: string | null;
  dirty_files: string[];
}

export type GitRunner = (args: string[], cwd: string) => Promise<string>;

async function defaultGitRunner(args: string[], cwd: string): Promise<string> {
  const { stdout } = await execFileAsync("git", args, {
    cwd,
    timeout: GIT_TIMEOUT_MS,
    maxBuffer: 512 * 1024,
  });
  return stdout;
}

/**
 * Parses `git status --porcelain` output into repo-relative file paths.
 * Handles renames (`old -> new`) and quoted paths cleanly.
 */
export function parsePorcelainDirtyFiles(stdout: string): string[] {
  const seen = new Set<string>();
  const files: string[] = [];
  for (const rawLine of stdout.split(/\r?\n/)) {
    if (rawLine.length < 4) continue;
    let pathPart = rawLine.slice(3).trim();
    if (!pathPart) continue;
    const renameArrow = pathPart.indexOf(" -> ");
    if (renameArrow !== -1) {
      pathPart = pathPart.slice(renameArrow + 4).trim();
    }
    if (pathPart.startsWith('"') && pathPart.endsWith('"') && pathPart.length >= 2) {
      pathPart = pathPart.slice(1, -1);
    }
    if (!pathPart || seen.has(pathPart)) continue;
    seen.add(pathPart);
    files.push(pathPart);
    if (files.length >= MAX_DIRTY_FILES) break;
  }
  return files;
}

/**
 * Deterministically collects `git_head` and `dirty_files` at annotation time.
 * Never throws: returns `{ git_head: null, dirty_files: [] }` outside git repos.
 */
export async function probeGitState(cwd: string, runGit: GitRunner = defaultGitRunner): Promise<GitState> {
  let git_head: string | null = null;
  let dirty_files: string[] = [];

  try {
    const headOut = await runGit(["rev-parse", "HEAD"], cwd);
    const trimmed = headOut.trim();
    if (/^[0-9a-f]{7,40}$/i.test(trimmed)) {
      git_head = trimmed;
    }
  } catch {
    // Not a git repo or unborn HEAD.
  }

  try {
    const statusOut = await runGit(["status", "--porcelain"], cwd);
    dirty_files = parsePorcelainDirtyFiles(statusOut);
  } catch {
    // Not a git repo or git unavailable.
  }

  return { git_head, dirty_files };
}

/**
 * Best-effort synchronous dirty file list for the splice path.
 * Never throws (non-git cwd -> []).
 */
export function listDirtyFiles(cwd: string): string[] {
  let stdout: string;
  try {
    stdout = execFileSync("git", ["status", "--porcelain"], {
      cwd,
      encoding: "utf8",
      stdio: ["ignore", "pipe", "ignore"],
    });
  } catch {
    return [];
  }
  return parsePorcelainDirtyFiles(stdout);
}

function readGitOriginName(cwd: string): string | undefined {
  try {
    let gitDir = join(cwd, ".git");
    if (statSync(gitDir).isFile()) {
      const ptr = readFileSync(gitDir, "utf8")
        .match(/^gitdir:\s*(.+)$/m)?.[1]
        ?.trim();
      if (!ptr) return undefined;
      gitDir = resolve(cwd, ptr);
    }
    const candidates = [join(gitDir, "config")];
    try {
      const common = readFileSync(join(gitDir, "commondir"), "utf8").trim();
      if (common) candidates.push(join(resolve(gitDir, common), "config"));
    } catch {
      // not a linked worktree
    }
    for (const cfgPath of candidates) {
      let text: string;
      try {
        text = readFileSync(cfgPath, "utf8");
      } catch {
        continue;
      }
      const origin = text.match(/\[remote\s+"origin"\][\s\S]*?(?=\n\[|$)/)?.[0];
      const url = origin?.match(/^\s*url\s*=\s*(.+)$/m)?.[1]?.trim();
      if (!url) continue;
      const cleaned = url.replace(/\/+$/, "").replace(/\.git$/i, "");
      const last = cleaned.split(/[/:]/).pop()?.trim();
      if (last) return last;
    }
  } catch {
    // not a git repo or unreadable
  }
  return undefined;
}

/** Names this repository may be prefixed with in multi-repo session paths (e.g. `retcon/src/...`). */
export function repoAliases(cwd: string): Set<string> {
  const aliases = new Set<string>();
  const base = basename(resolve(cwd));
  if (base) aliases.add(base);
  try {
    const pkg = JSON.parse(readFileSync(join(cwd, "package.json"), "utf8")) as { name?: unknown };
    if (typeof pkg.name === "string" && pkg.name.trim()) {
      const unscoped = pkg.name.trim().replace(/^@[^/]+\//, "");
      if (unscoped) aliases.add(unscoped);
    }
  } catch {
    // no package.json
  }
  const origin = readGitOriginName(cwd);
  if (origin) aliases.add(origin);
  return aliases;
}
