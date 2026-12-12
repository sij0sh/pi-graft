import { spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import { appendFileSync, mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { getAgentDir, getPackageDir } from "@earendil-works/pi-coding-agent";
import type { NativeSummaryMode } from "./config.ts";
import type { RefIndexRows, StoredGraftEntry } from "./schema.ts";

/**
 * Frozen job + detached launcher. The parent captures everything the worker
 * needs at the trigger boundary (<5 ms, no LLM), writes it 0600 under the
 * agent dir and spawns an `unref()`'d Node child; it never touches
 * `ExtensionContext` again for that job.
 */

export const WORKER_ENV = "PI_GRAFT_WORKER";

export interface WorkerExtractJob {
  enabled: boolean;
  provider?: string;
  modelId?: string;
  /**
   * Built-in models to try, in order, when the worker cannot resolve the
   * session model (e.g. a provider registered by another extension, which a
   * zero-extension worker never loads). Cold: no shared KV prefix.
   */
  fallbackModels?: Array<{ provider: string; modelId: string }>;
  /** provider/modelId came from `models.*` config: never fall back (fail loud with model_not_found). */
  explicitModel?: boolean;
  /** Target differs from the session model: cold, clamp headroom, omit session id + thinking budgets. */
  isolated?: boolean;
  thinkingLevel?: string;
  thinkingBudgets?: Record<string, unknown>;
  maxTokens: number;
  /** Reconciled wire messages (`reconcileWireMessages(snapshot, projection)`). */
  wireMessages: unknown[];
  coldRisk: boolean;
  previous?: StoredGraftEntry;
  coverageStartId: string | null;
  coverageEndId: string | null;
  rounds: number;
  hasHumanTurn: boolean;
  usage?: { tokens: number | null; contextWindow: number };
  budgetMs: number;
  /** Branch entry/tool-call ids that evidence refs may cite (one-shot path). */
  refs?: RefIndexRows;
  /** Record jobs: run the tool-calling builder over the on-disk lineage first. */
  builder?: boolean;
  maxLineageDepth?: number;
}

export interface WorkerSpliceJob {
  /** Pi api id for provider/model; absent in pre-upgrade job files (retcon then infers it from the tail). */
  api?: string;
  provider: string;
  model: string;
  thinking: string;
  tailRounds: number;
  currentTokens: number | null;
  shrinkageRatio: number;
  maxTailTokens: number;
  maxLineageDepth: number;
  maxRecoveredTokens: number;
  rememberScript?: string;
  rememberTimeoutMs: number;
  /** Brief step 1: native summary settings + the session model to run it on. */
  nativeSummary?: {
    mode: NativeSummaryMode;
    maxTokens: number;
    staleRounds: number;
    provider: string;
    modelId: string;
    thinkingLevel?: string;
    /** From `models.summary`/`models.background`: no fallback when unresolvable. */
    explicitModel?: boolean;
    /** Inherited session model only: built-in models to try when it is unresolvable in the worker. */
    fallbackModels?: Array<{ provider: string; modelId: string }>;
  };
}

export interface WorkerJob {
  version: 1;
  mode: "record" | "shutdown_splice";
  parentPid: number;
  cwd: string;
  sessionFile: string | undefined;
  sessionDir: string;
  sessionId: string;
  sessionName?: string;
  /** Pi's own package dir: lets the worker resolve Pi peer deps the extension may not install. */
  piPackageDir?: string;
  extract: WorkerExtractJob;
  splice?: WorkerSpliceJob;
}

export function jobsDir(): string {
  return join(getAgentDir(), "graft-jobs");
}

/** Best-effort JSONL line under `graft-jobs/` (0600). Never throws. */
export function appendJobLog(fileName: string, event: Record<string, unknown>): void {
  try {
    const dir = jobsDir();
    mkdirSync(dir, { recursive: true, mode: 0o700 });
    appendFileSync(
      join(dir, fileName),
      `${JSON.stringify({ ts: new Date().toISOString(), pid: process.pid, ...event })}\n`,
      {
        mode: 0o600,
      },
    );
  } catch {
    // best-effort
  }
}

export function locksDir(): string {
  return join(jobsDir(), "locks");
}

/** True when this module is the compiled `dist/spawn.js` (published tarball), not dev `src/spawn.ts`. */
const RUNNING_COMPILED_JS = import.meta.url.endsWith(".js");

export function workerScriptPath(): string {
  return fileURLToPath(new URL(RUNNING_COMPILED_JS ? "./worker.js" : "./worker.ts", import.meta.url));
}

function safePackageDir(): string | undefined {
  try {
    return getPackageDir();
  } catch {
    return undefined;
  }
}

/** Node flags for running `.ts` directly (compiled `.js` and Bun need none). */
export function workerExecArgv(): string[] {
  if (RUNNING_COMPILED_JS || (process.versions as Record<string, string | undefined>).bun) return [];
  return ["--experimental-strip-types", "--no-warnings"];
}

/**
 * Writes the job (0600, in a 0700 dir) and spawns a detached, unref()'d
 * worker on the running runtime. Never blocks; returns the child pid.
 */
export function spawnDetachedWorker(job: WorkerJob): number | undefined {
  const dir = jobsDir();
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  const jobPath = join(dir, `${Date.now()}-${randomUUID()}.json`);
  const payload: WorkerJob = { ...job, piPackageDir: job.piPackageDir ?? safePackageDir() };
  writeFileSync(jobPath, JSON.stringify(payload), { encoding: "utf8", mode: 0o600 });

  const child = spawn(process.execPath, [...workerExecArgv(), workerScriptPath(), jobPath], {
    cwd: job.cwd,
    detached: true,
    stdio: "ignore",
    env: { ...process.env, [WORKER_ENV]: "1" },
  });
  child.on("error", () => {
    // Spawn failure: the job file stays private (0600) and is reaped by age.
  });
  child.unref();
  return child.pid;
}
