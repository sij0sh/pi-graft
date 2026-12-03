import { execFile } from "node:child_process";
import { execFileSync } from "node:child_process";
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
export async function probeGitState(
  cwd: string,
  runGit: GitRunner = defaultGitRunner,
): Promise<GitState> {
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
