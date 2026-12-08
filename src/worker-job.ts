import { appendFileSync, mkdirSync, readdirSync, rmSync, statSync } from "node:fs";
import { dirname, join } from "node:path";
import type { Api, Model } from "@earendil-works/pi-ai";
import { ModelRegistry, ModelRuntime, SessionManager, type SessionEntry } from "@earendil-works/pi-coding-agent";
import { compileSplicedFork } from "./assemble.ts";
import { createRegistryCompletion, extractState, type CompletionInterface, type ExtractResult } from "./extract.ts";
import type { GitRunner } from "./git.ts";
import { passesAlignedShrinkage } from "./guards.ts";
import { ENTRY_CUSTOM_TYPE, type GraftEntryV1 } from "./schema.ts";
import { absorbSidecar, appendSidecar, isPidAlive, readSidecar, tryAcquireSessionLock } from "./sidecar.ts";
import { jobsDir, locksDir, type WorkerJob } from "./spawn.ts";

/**
 * Detached job runner (see `worker.ts`). Runs with zero extensions loaded,
 * reconstructing Pi's model runtime from the agent dir, and:
 *  - record:          extract → sidecar (the parent absorbs it later).
 *  - shutdown_splice: extract → wait for Pi to exit → append inline to the
 *                     now-closed parent `.jsonl` → compile the shutdown fork.
 * A per-session `O_EXCL` lock serializes record and shutdown workers.
 */

const STALE_JOB_MS = 60 * 60_000;

export interface WorkerDeps {
  /** Resolves the session model and a completion over it (default: Pi's ModelRuntime). */
  resolveModel?: (provider: string, modelId: string) => Promise<{ model: Model<Api>; completion: CompletionInterface } | undefined>;
  compile?: typeof compileSplicedFork;
  gitRunner?: GitRunner;
  lockDir?: string;
  /** How long shutdown waits for Pi to exit before treating it as a reload. */
  parentExitTimeoutMs?: number;
  /** How long shutdown waits for a concurrent record worker's lock. */
  lockWaitMs?: number;
}

export function logWorker(event: Record<string, unknown>): void {
  if (!process.env.PI_GRAFT_DEBUG && !event.error) return;
  try {
    const file = join(jobsDir(), "worker.log");
    mkdirSync(dirname(file), { recursive: true, mode: 0o700 });
    appendFileSync(file, `${JSON.stringify({ ts: new Date().toISOString(), pid: process.pid, ...event })}\n`, { mode: 0o600 });
  } catch {
    // best-effort
  }
}

/** Removes job files a failed spawn left behind (they hold transcripts). */
function reapStaleJobs(now: number): void {
  let dir: string;
  try {
    dir = jobsDir();
    for (const name of readdirSync(dir)) {
      if (!name.endsWith(".json")) continue;
      const path = join(dir, name);
      try {
        if (now - statSync(path).mtimeMs > STALE_JOB_MS) rmSync(path, { force: true });
      } catch {
        // raced with another worker
      }
    }
  } catch {
    // no jobs dir yet
  }
}

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

async function waitForPidExit(pid: number, timeoutMs: number): Promise<boolean> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (!isPidAlive(pid)) return true;
    await sleep(100);
  }
  return !isPidAlive(pid);
}

async function acquireWithWait(lockDir: string, job: WorkerJob, waitMs: number) {
  const deadline = Date.now() + waitMs;
  for (;;) {
    const lock = tryAcquireSessionLock(lockDir, job.sessionId, job.mode);
    if (lock || Date.now() >= deadline) return lock;
    await sleep(150);
  }
}

async function defaultResolveModel(provider: string, modelId: string) {
  const runtime = await ModelRuntime.create();
  const registry = new ModelRegistry(runtime);
  const model = registry.find(provider, modelId);
  return model ? { model, completion: createRegistryCompletion({ modelRegistry: registry }) } : undefined;
}

async function runExtraction(job: WorkerJob, deps: WorkerDeps): Promise<GraftEntryV1 | undefined> {
  const ex = job.extract;
  if (!ex.enabled || !ex.provider || !ex.modelId || !ex.coverageEndId) return undefined;
  // A record worker for this exact window already landed in the sidecar.
  if (job.sessionFile && readSidecar(job.sessionFile).some((e) => e.data.coverage_end_id === ex.coverageEndId)) {
    return undefined;
  }
  const resolved = await (deps.resolveModel ?? defaultResolveModel)(ex.provider, ex.modelId);
  if (!resolved) {
    logWorker({ mode: job.mode, sessionId: job.sessionId, status: "model_not_found", model: `${ex.provider}/${ex.modelId}` });
    return undefined;
  }
  let res: ExtractResult;
  try {
    res = await extractState({
      cwd: job.cwd,
      model: resolved.model,
      thinkingLevel: ex.thinkingLevel,
      sessionId: job.sessionId,
      // Already reconciled against the wire snapshot in the parent.
      projection: ex.wireMessages as never,
      previous: ex.previous,
      window: {
        coverageStartId: ex.coverageStartId,
        coverageEndId: ex.coverageEndId,
        entries: [{ id: ex.coverageEndId } as SessionEntry],
        rounds: ex.rounds,
        hasHumanTurn: ex.hasHumanTurn,
      },
      usage: ex.usage,
      config: { maxTokens: ex.maxTokens },
      completion: resolved.completion,
      thinkingBudgets: ex.thinkingBudgets as never,
      gitRunner: deps.gitRunner,
      signal: AbortSignal.timeout(ex.budgetMs),
    });
  } catch (error) {
    res = { status: "failed", error: error instanceof Error ? error.message : String(error) };
  }
  logWorker({ mode: job.mode, sessionId: job.sessionId, status: res.status, usage: res.usage, coldRisk: ex.coldRisk || res.coldRisk, ...(res.error ? { error: res.error } : {}) });
  return res.status === "appended" ? res.entry : undefined;
}

export async function runWorkerJob(job: WorkerJob, deps: WorkerDeps = {}): Promise<void> {
  if (!job || job.version !== 1) throw new Error("unsupported worker job");
  reapStaleJobs(Date.now());
  const lockDir = deps.lockDir ?? locksDir();
  const lock = await acquireWithWait(lockDir, job, job.mode === "shutdown_splice" ? (deps.lockWaitMs ?? 15_000) : 0);
  if (!lock) {
    logWorker({ mode: job.mode, sessionId: job.sessionId, status: "lock_busy" });
    return;
  }
  try {
    const recorded = await runExtraction(job, deps);

    if (job.mode === "record") {
      if (recorded && job.sessionFile) appendSidecar(job.sessionFile, recorded);
      return;
    }

    const sp = job.splice;
    if (!sp || !job.sessionFile) {
      if (recorded && job.sessionFile) appendSidecar(job.sessionFile, recorded);
      return;
    }

    // Never mutate the parent file while Pi still has it open.
    if (!(await waitForPidExit(job.parentPid, deps.parentExitTimeoutMs ?? 3_000))) {
      // Reload, not exit: the live parent absorbs the sidecar; no competing fork.
      if (recorded) appendSidecar(job.sessionFile, recorded);
      logWorker({ mode: job.mode, sessionId: job.sessionId, status: "parent_still_alive" });
      return;
    }

    const sm = SessionManager.open(job.sessionFile, job.sessionDir);
    absorbSidecar(job.sessionFile, sm.getBranch(), { appendEntry: (t, d) => sm.appendCustomEntry(t, d) });
    if (recorded) {
      const already = sm.getBranch().some(
        (e) => e.type === "custom" && (e as { data?: { coverage_end_id?: unknown } }).data?.coverage_end_id === recorded.coverage_end_id,
      );
      if (!already) sm.appendCustomEntry(ENTRY_CUSTOM_TYPE, recorded);
    }

    const compiled = await (deps.compile ?? compileSplicedFork)({
      cwd: job.cwd,
      sessionFile: job.sessionFile,
      sessionDir: job.sessionDir,
      branch: sm.getBranch(),
      provider: sp.provider,
      model: sp.model,
      thinking: sp.thinking,
      tailRounds: sp.tailRounds,
      rememberScript: sp.rememberScript,
      rememberTimeoutMs: sp.rememberTimeoutMs,
      maxTailTokens: sp.maxTailTokens,
      maxLineageDepth: sp.maxLineageDepth,
      maxRecoveredTokens: sp.maxRecoveredTokens,
      sessionName: job.sessionName,
    });
    if (!passesAlignedShrinkage(sp.currentTokens, compiled.parentApproxTokens, compiled.approxTokens, sp.shrinkageRatio)) {
      rmSync(compiled.fork, { force: true });
      logWorker({ mode: job.mode, sessionId: job.sessionId, status: "skipped_no_shrinkage", before: sp.currentTokens, after: compiled.approxTokens });
      return;
    }
    logWorker({ mode: job.mode, sessionId: job.sessionId, status: "forked", fork: compiled.fork, approxTokens: compiled.approxTokens });
  } finally {
    lock.release();
  }
}
