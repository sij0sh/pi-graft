import { rmSync } from "node:fs";
import type { Api, Model } from "@earendil-works/pi-ai";
import { ModelRegistry, ModelRuntime, type SessionEntry, SessionManager } from "@earendil-works/pi-coding-agent";
import { compileAndGateFork, compileSplicedFork } from "./assemble.ts";
import { type BuilderResult, runCheckpointBuilder } from "./builder.ts";
import {
  type CompletionInterface,
  clampUsage,
  createRegistryCompletion,
  type ExtractResult,
  extractState,
} from "./extract.ts";
import type { GitRunner } from "./git.ts";
import { loadLineageEntries } from "./lineage.ts";
import { createNativeSummarizer, type NativeSummarizer } from "./native-summary.ts";
import {
  ENTRY_CUSTOM_TYPE,
  type GraftEntry,
  isEmptyReduced,
  isGraftEntry,
  reduceGraftEntries,
  refIndexFromRows,
  type StoredGraftEntry,
} from "./schema.ts";
import { absorbSidecar, appendSidecar, clearWorkerFailure, readSidecar, writeWorkerFailure } from "./sidecar.ts";
import { appendJobLog, locksDir, type WorkerJob } from "./spawn.ts";
import { acquireWithWait, reapStaleJobs, waitForPidExit } from "./worker-lock.ts";

/**
 * Detached job runner (see `worker.ts`). Runs with zero extensions loaded,
 * reconstructing Pi's model runtime from the agent dir, and:
 *  - record:          builder agent over the on-disk lineage (one-shot
 *                     extraction as fallback) → sidecar (the parent absorbs it later).
 *  - shutdown_splice: extract → wait for Pi to exit → append inline to the
 *                     now-closed parent `.jsonl` → compile the shutdown fork.
 * A per-session `O_EXCL` lock serializes record and shutdown workers.
 */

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
  appendJobLog("worker.log", event);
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
 * Target model first; else, only when the target was the inherited session
 * model, the single Pi-default `fallbackModel` (a zero-extension worker
 * cannot see extension-registered providers). An explicitly configured
 * `models.*` target never falls back: billing another model silently would
 * hide the misconfiguration. Fail closed (undefined) otherwise.
 */
async function resolveWorkerModel(
  job: WorkerJob,
  target: {
    provider: string;
    modelId: string;
    fallbackModel?: { provider: string; modelId: string };
  },
  deps: WorkerDeps,
  what: string,
): Promise<{ resolved: ResolvedWorkerModel; fallback: boolean } | undefined> {
  const resolve = deps.resolveModel ?? defaultResolveModel;
  const primary = await resolve(target.provider, target.modelId).catch(() => undefined);
  if (primary) return { resolved: primary, fallback: false };
  const f = target.fallbackModel;
  if (!f || (f.provider === target.provider && f.modelId === target.modelId)) return undefined;
  const alt = await resolve(f.provider, f.modelId).catch(() => undefined);
  if (!alt) return undefined;
  logWorker({
    mode: job.mode,
    sessionId: job.sessionId,
    status: "model_fallback",
    warning: `${what}: session model ${target.provider}/${target.modelId} not resolvable in worker; using ${f.provider}/${f.modelId} (cold)`,
  });
  return { resolved: alt, fallback: true };
}

function modelNotFound(job: WorkerJob, provider: string, modelId: string, configured: boolean): string {
  const error = `model_not_found (${provider}/${modelId}${configured ? ", configured" : ""})`;
  logWorker({ mode: job.mode, sessionId: job.sessionId, status: "model_not_found", error });
  return error;
}

interface ExtractionOutcome {
  entry?: GraftEntry;
  failed?: { error: string };
}

function previousOf(prev: StoredGraftEntry | undefined): StoredGraftEntry | undefined {
  return prev && isGraftEntry(prev.data) ? prev : undefined;
}

async function runExtraction(job: WorkerJob, deps: WorkerDeps): Promise<ExtractionOutcome> {
  const ex = job.extract;
  if (!ex.enabled || !ex.provider || !ex.modelId || !ex.coverageEndId) return {};
  // A record worker for this exact window already landed in the sidecar.
  if (job.sessionFile && readSidecar(job.sessionFile).some((e) => e.data.coverage_end_id === ex.coverageEndId)) {
    return {};
  }
  const picked = await resolveWorkerModel(
    job,
    { provider: ex.provider, modelId: ex.modelId, fallbackModel: ex.fallbackModel },
    deps,
    "extract",
  );
  if (!picked) return { failed: { error: modelNotFound(job, ex.provider, ex.modelId, !ex.fallbackModel) } };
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
  const picked = await resolveWorkerModel(job, ns, deps, "native summary");
  if (!picked) {
    modelNotFound(job, ns.provider, ns.modelId, !ns.fallbackModel);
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
    const emptyLedger = loaded.entries.length === 0 || isEmptyReduced(reduced);
    const gated = await compileAndGateFork(
      {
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
      },
      {
        emptyLedger,
        hasSummarizer: Boolean(summarizer),
        currentTokens: sp.currentTokens,
        shrinkageRatio: sp.shrinkageRatio,
        applyShrinkage: true,
      },
      deps.compile ?? compileSplicedFork,
    );
    if ("skip" in gated) {
      if (gated.result?.nativeSummary) {
        logWorker({
          mode: job.mode,
          sessionId: job.sessionId,
          ...gated.result.nativeSummary,
          status: `native_summary_${gated.result.nativeSummary.status}`,
          ...(gated.result.nativeSummary.error ? { warning: gated.result.nativeSummary.error } : {}),
        });
      }
      logWorker({
        mode: job.mode,
        sessionId: job.sessionId,
        status: gated.skip === "empty_ledger" ? "skipped_empty_ledger" : "skipped_no_shrinkage",
        ...(gated.skip === "no_shrinkage" ? { before: sp.currentTokens, after: gated.result?.approxTokens } : {}),
      });
      return;
    }
    const compiled = gated.result;
    if (compiled.nativeSummary) {
      logWorker({
        mode: job.mode,
        sessionId: job.sessionId,
        ...compiled.nativeSummary,
        status: `native_summary_${compiled.nativeSummary.status}`,
        ...(compiled.nativeSummary.error ? { warning: compiled.nativeSummary.error } : {}),
      });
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
