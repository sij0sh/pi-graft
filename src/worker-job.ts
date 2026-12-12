import { appendFileSync, mkdirSync, readdirSync, rmSync, statSync } from "node:fs";
import { dirname, join } from "node:path";
import type { Api, Model } from "@earendil-works/pi-ai";
import { ModelRegistry, ModelRuntime, type SessionEntry, SessionManager } from "@earendil-works/pi-coding-agent";
import { compileSplicedFork } from "./assemble.ts";
import { type BuilderResult, runCheckpointBuilder } from "./builder.ts";
import {
  type CompletionInterface,
  clampUsage,
  createRegistryCompletion,
  type ExtractResult,
  extractState,
} from "./extract.ts";
import type { GitRunner } from "./git.ts";
import { passesAlignedShrinkage } from "./guards.ts";
import { loadLineageEntries } from "./lineage.ts";
import { createNativeSummarizer, type NativeSummarizer } from "./native-summary.ts";
import {
  ENTRY_CUSTOM_TYPE,
  type GraftEntry,
  isEmptyReduced,
  reduceGraftEntries,
  refIndexFromRows,
  type StoredGraftEntry,
  toGraftEntry,
} from "./schema.ts";
import {
  absorbSidecar,
  appendSidecar,
  clearWorkerFailure,
  isPidAlive,
  readSidecar,
  tryAcquireSessionLock,
  writeWorkerFailure,
} from "./sidecar.ts";
import { jobsDir, locksDir, type WorkerJob } from "./spawn.ts";

/**
 * Detached job runner (see `worker.ts`). Runs with zero extensions loaded,
 * reconstructing Pi's model runtime from the agent dir, and:
 *  - record:          builder agent over the on-disk lineage (one-shot
 *                     extraction as fallback) → sidecar (the parent absorbs it later).
 *  - shutdown_splice: extract → wait for Pi to exit → append inline to the
 *                     now-closed parent `.jsonl` → compile the shutdown fork.
 * A per-session `O_EXCL` lock serializes record and shutdown workers.
 */

const STALE_JOB_MS = 60 * 60_000;
/** Share of a record job's budget the builder may use before the one-shot fallback. */
const BUILDER_BUDGET_SHARE = 0.7;

export interface ResolvedWorkerModel {
  model: Model<Api>;
  completion: CompletionInterface;
  /** Auth-aware stream for Pi's summarizer (native summary); absent = no summary. */
  streamSimple?: Parameters<typeof createNativeSummarizer>[0]["streamSimple"];
}

export interface WorkerDeps {
  /** Resolves the session model and a completion over it (default: Pi's ModelRuntime). */
  resolveModel?: (provider: string, modelId: string) => Promise<ResolvedWorkerModel | undefined>;
  compile?: typeof compileSplicedFork;
  gitRunner?: GitRunner;
  lockDir?: string;
  /** How long shutdown waits for Pi to exit before treating it as a reload. */
  parentExitTimeoutMs?: number;
  /** How long shutdown waits for a concurrent record worker's lock. */
  lockWaitMs?: number;
}

export function logWorker(event: Record<string, unknown>): void {
  // Extraction outcomes (`producer`) always log: success rate is a tracked metric.
  if (!process.env.PI_GRAFT_DEBUG && !event.error && !event.warning && !event.producer) return;
  try {
    const file = join(jobsDir(), "worker.log");
    mkdirSync(dirname(file), { recursive: true, mode: 0o700 });
    appendFileSync(file, `${JSON.stringify({ ts: new Date().toISOString(), pid: process.pid, ...event })}\n`, {
      mode: 0o600,
    });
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

async function defaultResolveModel(provider: string, modelId: string): Promise<ResolvedWorkerModel | undefined> {
  const runtime = await ModelRuntime.create();
  const registry = new ModelRegistry(runtime);
  const model = registry.find(provider, modelId);
  return model
    ? {
        model,
        completion: createRegistryCompletion({ modelRegistry: registry }),
        streamSimple: (m, c, o) => registry.streamSimple(m, c, o),
      }
    : undefined;
}

/**
 * Target model first; else, only when it was the inherited session model,
 * the first resolvable `fallbackModels` entry (a zero-extension worker cannot
 * see extension-registered providers). An explicit `models.*` target never
 * falls back: billing another model silently would hide the misconfiguration.
 */
async function resolveWithFallback(
  job: WorkerJob,
  target: {
    provider: string;
    modelId: string;
    explicitModel?: boolean;
    fallbackModels?: Array<{ provider: string; modelId: string }>;
  },
  deps: WorkerDeps,
  what: string,
): Promise<{ resolved: ResolvedWorkerModel; fallback: boolean } | undefined> {
  const resolve = deps.resolveModel ?? defaultResolveModel;
  const primary = await resolve(target.provider, target.modelId).catch(() => undefined);
  if (primary) return { resolved: primary, fallback: false };
  if (target.explicitModel) return undefined;
  for (const f of target.fallbackModels ?? []) {
    const alt = await resolve(f.provider, f.modelId).catch(() => undefined);
    if (!alt) continue;
    logWorker({
      mode: job.mode,
      sessionId: job.sessionId,
      status: "model_fallback",
      warning: `${what}: session model ${target.provider}/${target.modelId} not resolvable in worker; using ${f.provider}/${f.modelId} (cold)`,
    });
    return { resolved: alt, fallback: true };
  }
  return undefined;
}

function modelNotFound(job: WorkerJob, provider: string, modelId: string, explicit: boolean | undefined): string {
  const error = `model_not_found (${provider}/${modelId}${explicit ? ", configured" : ""})`;
  logWorker({ mode: job.mode, sessionId: job.sessionId, status: "model_not_found", error });
  return error;
}

interface ExtractionOutcome {
  entry?: GraftEntry;
  failed?: { error: string };
}

/** Job files may predate v2: upgrade the frozen previous entry. */
function previousOf(prev: StoredGraftEntry | undefined): StoredGraftEntry | undefined {
  const data = prev ? toGraftEntry(prev.data) : undefined;
  return prev && data ? { ...prev, data } : undefined;
}

async function runExtraction(job: WorkerJob, deps: WorkerDeps): Promise<ExtractionOutcome> {
  const ex = job.extract;
  if (!ex.enabled || !ex.provider || !ex.modelId || !ex.coverageEndId) return {};
  // A record worker for this exact window already landed in the sidecar.
  if (job.sessionFile && readSidecar(job.sessionFile).some((e) => e.data.coverage_end_id === ex.coverageEndId)) {
    return {};
  }
  const picked = await resolveWithFallback(
    job,
    { provider: ex.provider, modelId: ex.modelId, explicitModel: ex.explicitModel, fallbackModels: ex.fallbackModels },
    deps,
    "extract",
  );
  if (!picked) return { failed: { error: modelNotFound(job, ex.provider, ex.modelId, ex.explicitModel) } };
  const { resolved, fallback } = picked;
  // Not the session model: its own window (gate on the smaller one), no shared prefix.
  const crossModel = fallback || Boolean(ex.isolated);
  const usage = crossModel ? clampUsage(ex.usage, resolved.model) : ex.usage;
  const previous = previousOf(ex.previous);
  const signal = AbortSignal.timeout(ex.budgetMs);

  // Record jobs: tool-calling builder first (no free-text JSON to truncate),
  // on its own slice of the budget so the one-shot fallback keeps time to run.
  if (job.mode === "record" && ex.builder && job.sessionFile) {
    const builderSignal = AbortSignal.any([
      signal,
      AbortSignal.timeout(Math.round(ex.budgetMs * BUILDER_BUDGET_SHARE)),
    ]);
    let built: BuilderResult;
    try {
      built = await runCheckpointBuilder({
        cwd: job.cwd,
        sessionFile: job.sessionFile,
        model: resolved.model,
        completion: resolved.completion,
        thinkingLevel: ex.thinkingLevel,
        previous,
        coverageStartId: ex.coverageStartId,
        coverageEndId: ex.coverageEndId,
        hasHumanTurn: ex.hasHumanTurn,
        maxTokens: ex.maxTokens,
        maxLineageDepth: ex.maxLineageDepth,
        signal: builderSignal,
        gitRunner: deps.gitRunner,
      });
    } catch (error) {
      built = { status: "failed", error: error instanceof Error ? error.message : String(error) };
    }
    logWorker({
      mode: job.mode,
      sessionId: job.sessionId,
      producer: "builder",
      status: built.status,
      usage: built.usage,
      rounds: built.rounds,
      stopReason: built.stopReason,
      ...(built.truncated ? { truncated: true } : {}),
      ...(built.refs ? { refs: built.refs } : {}),
      ...(crossModel ? { model: `${resolved.model.provider}/${resolved.model.id}` } : {}),
      // Builder failure is recoverable (one-shot follows): a warning, not an error.
      ...(built.error ? { warning: `builder: ${built.error}` } : {}),
    });
    if (built.status === "appended" && built.entry) return { entry: built.entry };
    // Whole-job budget gone: nothing left for the fallback.
    if (signal.aborted) return { failed: { error: built.error || "worker budget exceeded" } };
  }

  let res: ExtractResult;
  try {
    res = await extractState({
      cwd: job.cwd,
      model: resolved.model,
      thinkingLevel: ex.thinkingLevel,
      sessionId: job.sessionId,
      crossModel,
      // Already reconciled against the wire snapshot in the parent.
      projection: ex.wireMessages as never,
      previous,
      refIndex: refIndexFromRows(ex.refs),
      window: {
        coverageStartId: ex.coverageStartId,
        coverageEndId: ex.coverageEndId,
        entries: [{ id: ex.coverageEndId } as SessionEntry],
        rounds: ex.rounds,
        hasHumanTurn: ex.hasHumanTurn,
      },
      usage,
      config: { maxTokens: ex.maxTokens },
      completion: resolved.completion,
      thinkingBudgets: ex.thinkingBudgets as never,
      gitRunner: deps.gitRunner,
      signal,
    });
  } catch (error) {
    res = { status: "failed", error: error instanceof Error ? error.message : String(error) };
  }
  logWorker({
    mode: job.mode,
    sessionId: job.sessionId,
    producer: "oneshot",
    status: res.status,
    usage: res.usage,
    stopReason: res.stopReason,
    ...(res.truncated ? { truncated: true } : {}),
    ...(res.refs ? { refs: res.refs } : {}),
    coldRisk: crossModel || ex.coldRisk || res.coldRisk,
    ...(crossModel ? { model: `${resolved.model.provider}/${resolved.model.id}` } : {}),
    ...(res.error ? { error: res.error } : {}),
  });
  if (res.status === "appended") return { entry: res.entry };
  if (res.status === "failed") return { failed: { error: res.error || "extraction failed" } };
  return {};
}

async function workerSummarizer(
  job: WorkerJob,
  ns: NonNullable<NonNullable<WorkerJob["splice"]>["nativeSummary"]>,
  deps: WorkerDeps,
): Promise<NativeSummarizer | undefined> {
  const picked = await resolveWithFallback(job, ns, deps, "native summary");
  if (!picked) {
    modelNotFound(job, ns.provider, ns.modelId, ns.explicitModel);
    return undefined;
  }
  if (!picked.resolved.streamSimple) return undefined;
  return createNativeSummarizer({
    model: picked.resolved.model,
    streamSimple: picked.resolved.streamSimple,
    thinkingLevel: ns.thinkingLevel,
  });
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
    const { entry: recorded, failed } = await runExtraction(job, deps);

    if (job.mode === "record") {
      if (recorded && job.sessionFile) {
        appendSidecar(job.sessionFile, recorded);
        clearWorkerFailure(job.sessionFile);
      } else if (failed && job.sessionFile) {
        writeWorkerFailure(job.sessionFile, {
          error: failed.error,
          ...(job.extract.coverageEndId ? { coverageEndId: job.extract.coverageEndId } : {}),
        });
      }
      return;
    }

    const sp = job.splice;
    if (!sp || !job.sessionFile) {
      if (recorded && job.sessionFile) {
        appendSidecar(job.sessionFile, recorded);
        clearWorkerFailure(job.sessionFile);
      }
      return;
    }

    // Never mutate the parent file while Pi still has it open.
    if (!(await waitForPidExit(job.parentPid, deps.parentExitTimeoutMs ?? 3_000))) {
      // Reload, not exit: the live parent absorbs the sidecar; no competing fork.
      if (recorded) {
        appendSidecar(job.sessionFile, recorded);
        clearWorkerFailure(job.sessionFile);
      }
      logWorker({ mode: job.mode, sessionId: job.sessionId, status: "parent_still_alive" });
      return;
    }

    const sm = SessionManager.open(job.sessionFile, job.sessionDir);
    absorbSidecar(job.sessionFile, sm.getBranch(), { appendEntry: (t, d) => sm.appendCustomEntry(t, d) });
    if (recorded) {
      const already = sm
        .getBranch()
        .some(
          (e) =>
            e.type === "custom" &&
            (e as { data?: { coverage_end_id?: unknown } }).data?.coverage_end_id === recorded.coverage_end_id,
        );
      if (!already) sm.appendCustomEntry(ENTRY_CUSTOM_TYPE, recorded);
      clearWorkerFailure(job.sessionFile);
    }

    const branch = sm.getBranch();
    const loaded = loadLineageEntries(job.sessionFile, branch, {
      maxLineageDepth: sp.maxLineageDepth,
      includeSidecar: false,
    });
    const reduced = reduceGraftEntries(loaded.entries.map((e) => e.data));
    const summarizer =
      sp.nativeSummary && sp.nativeSummary.mode !== "off"
        ? await workerSummarizer(job, sp.nativeSummary, deps)
        : undefined;
    if ((loaded.entries.length === 0 || isEmptyReduced(reduced)) && !summarizer) {
      logWorker({ mode: job.mode, sessionId: job.sessionId, status: "skipped_empty_ledger" });
      return;
    }

    const compiled = await (deps.compile ?? compileSplicedFork)({
      cwd: job.cwd,
      sessionFile: job.sessionFile,
      sessionDir: job.sessionDir,
      branch,
      api: sp.api,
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
      ...(sp.nativeSummary
        ? {
            nativeSummary: {
              mode: sp.nativeSummary.mode,
              maxTokens: sp.nativeSummary.maxTokens,
              staleRounds: sp.nativeSummary.staleRounds,
              ...(summarizer ? { summarize: summarizer } : {}),
            },
          }
        : {}),
    });
    if (compiled.nativeSummary) {
      logWorker({
        mode: job.mode,
        sessionId: job.sessionId,
        ...compiled.nativeSummary,
        status: `native_summary_${compiled.nativeSummary.status}`,
        ...(compiled.nativeSummary.error ? { warning: compiled.nativeSummary.error } : {}),
      });
    }
    if ((loaded.entries.length === 0 || isEmptyReduced(reduced)) && compiled.nativeSummary?.status !== "ok") {
      // Fail closed: no ledger and no summary means nothing worth forking.
      rmSync(compiled.fork, { force: true });
      logWorker({ mode: job.mode, sessionId: job.sessionId, status: "skipped_empty_ledger" });
      return;
    }
    if (
      !passesAlignedShrinkage(sp.currentTokens, compiled.parentApproxTokens, compiled.approxTokens, sp.shrinkageRatio)
    ) {
      rmSync(compiled.fork, { force: true });
      logWorker({
        mode: job.mode,
        sessionId: job.sessionId,
        status: "skipped_no_shrinkage",
        before: sp.currentTokens,
        after: compiled.approxTokens,
      });
      return;
    }
    logWorker({
      mode: job.mode,
      sessionId: job.sessionId,
      status: "forked",
      fork: compiled.fork,
      approxTokens: compiled.approxTokens,
    });
  } finally {
    lock.release();
  }
}
