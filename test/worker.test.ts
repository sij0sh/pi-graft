import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, it } from "node:test";
import { parsePiSession } from "../src/pi-session.ts";
import { ENTRY_CUSTOM_TYPE } from "../src/schema.ts";
import { consumeWorkerFailure, readSidecar } from "../src/sidecar.ts";
import type { WorkerJob } from "../src/spawn.ts";
import { runWorkerJob } from "../src/worker-job.ts";
import {
  makeAssistantEntry,
  makeAssistantReply,
  makeModel,
  makeUserEntry,
  withTempDir,
  writeSessionJsonl,
} from "./_helpers.ts";

const DEAD_PID = 4_194_305;
const DELTA_JSON = JSON.stringify({
  topics: ["worker"],
  continuation: { goal: "worker goal", approach: "detached", next_step: "absorb" },
  rolling_state: { completed: [], in_progress: [], open_issues: [] },
  decisions: [],
  pitfalls: [],
  invariants: [],
  dead_ends: [],
  key_files: [],
  critical_context: [],
  modified_files: [],
  verification: [],
});

function baseJob(dir: string, sessionFile: string, overrides: Partial<WorkerJob> = {}): WorkerJob {
  return {
    version: 1,
    mode: "record",
    parentPid: DEAD_PID,
    cwd: dir,
    sessionFile,
    sessionDir: dir,
    sessionId: "sess-w1",
    extract: {
      enabled: true,
      provider: "ext",
      modelId: "ext-model",
      maxTokens: 4_096,
      wireMessages: [{ role: "user", content: "hi", timestamp: 1 }],
      coldRisk: false,
      coverageStartId: null,
      coverageEndId: "a1",
      rounds: 1,
      hasHumanTurn: true,
      budgetMs: 10_000,
      builder: true,
    },
    ...overrides,
  };
}

describe("detached worker job runner", () => {
  it("falls back from failed builder to one-shot and writes sidecar (never session jsonl)", async () => {
    await withTempDir(async (dir) => {
      const sessionFile = join(dir, "s.jsonl");
      writeSessionJsonl(sessionFile, { id: "s1", cwd: dir }, [
        makeUserEntry("u1", null, "hi", 1),
        makeAssistantEntry("a1", "u1", "ok", { ts: 2 }),
      ]);
      const before = readFileSync(sessionFile, "utf8");

      let calls = 0;
      await runWorkerJob(baseJob(dir, sessionFile), {
        lockDir: join(dir, "locks"),
        gitRunner: async () => "",
        resolveModel: async () => ({
          model: makeModel({ provider: "ext", id: "ext-model" }),
          completion: {
            complete: async (_m, ctx) => {
              calls += 1;
              // Builder sends tools -> fail it; one-shot sends no tools -> succeed
              if (ctx.tools?.length)
                return makeAssistantReply("", { stopReason: "error", errorMessage: "builder boom" });
              return makeAssistantReply(DELTA_JSON);
            },
          },
        }),
      });

      assert.equal(calls, 2);
      assert.equal(readFileSync(sessionFile, "utf8"), before);
      assert.equal(readSidecar(sessionFile)[0]?.data.continuation.goal, "worker goal");
    });
  });

  it("fails loud on unresolvable explicit model and falls back once for inherited session model", async () => {
    await withTempDir(async (dir) => {
      const sessionFile = join(dir, "s.jsonl");
      writeSessionJsonl(sessionFile, { id: "s1", cwd: dir }, [
        makeUserEntry("u1", null, "hi", 1),
        makeAssistantEntry("a1", "u1", "ok", { ts: 2 }),
      ]);

      // Explicit model (no fallbackModel) -> records failure marker
      await runWorkerJob(baseJob(dir, sessionFile), {
        lockDir: join(dir, "locks"),
        resolveModel: async () => undefined,
      });
      const fail = consumeWorkerFailure(sessionFile);
      assert.match(fail?.error ?? "", /model_not_found/);

      // Inherited session model (has fallbackModel) -> uses Pi default fallback
      const job = baseJob(dir, sessionFile);
      job.extract.builder = false;
      job.extract.fallbackModel = { provider: "pi", modelId: "default" };
      await runWorkerJob(job, {
        lockDir: join(dir, "locks"),
        gitRunner: async () => "",
        resolveModel: async (provider, id) =>
          provider === "pi" && id === "default"
            ? {
                model: makeModel({ provider, id }),
                completion: { complete: async () => makeAssistantReply(DELTA_JSON) },
              }
            : undefined,
      });
      assert.equal(readSidecar(sessionFile)[0]?.data.producer_model, "pi/default");
    });
  });

  it("shutdown_splice writes sidecar only if parent is still alive, and appends inline + compiles once parent exits", async () => {
    await withTempDir(async (dir) => {
      const sessionFile = join(dir, "s.jsonl");
      writeSessionJsonl(sessionFile, { id: "s1", cwd: dir }, [
        makeUserEntry("u1", null, "hi", 1),
        makeAssistantEntry("a1", "u1", "ok", { ts: 2 }),
      ]);
      const splicePlan: NonNullable<WorkerJob["splice"]> = {
        provider: "test",
        model: "m",
        thinking: "low",
        tailRounds: 2,
        currentTokens: 50_000,
        shrinkageRatio: 0.85,
        maxTailTokens: 16_000,
        maxLineageDepth: 16,
        maxRecoveredTokens: 800,
        rememberTimeoutMs: 1_000,
      };
      const deps = {
        lockDir: join(dir, "locks"),
        parentExitTimeoutMs: 40,
        gitRunner: async () => "",
        resolveModel: async () => ({
          model: makeModel(),
          completion: { complete: async () => makeAssistantReply(DELTA_JSON) },
        }),
      };

      // 1) Parent PID still alive (reload): no compile, sidecar written
      let compiled = 0;
      const aliveJob = baseJob(dir, sessionFile, {
        mode: "shutdown_splice",
        parentPid: process.pid,
        splice: splicePlan,
      });
      aliveJob.extract.builder = false;
      await runWorkerJob(aliveJob, {
        ...deps,
        compile: async () => {
          compiled += 1;
          throw new Error("should not compile");
        },
      });
      assert.equal(compiled, 0);
      assert.equal(readSidecar(sessionFile).length, 1);

      // 2) Parent PID exited: absorbs sidecar inline into .jsonl and compiles fork
      const deadJob = baseJob(dir, sessionFile, { mode: "shutdown_splice", parentPid: DEAD_PID, splice: splicePlan });
      deadJob.extract.enabled = false;
      await runWorkerJob(deadJob, {
        ...deps,
        compile: async () => {
          compiled += 1;
          return {
            fork: join(dir, "fork.jsonl"),
            parentApproxTokens: 50_000,
            approxTokens: 10_000,
            messageCount: 4,
            files: [],
            gitRepo: false,
            tailAppended: 2,
            thinkingStripped: false,
            tailGuard: { engaged: false, droppedToEmpty: false },
          };
        },
      });
      assert.equal(compiled, 1);
      const inline = parsePiSession(readFileSync(sessionFile, "utf8")).entries.filter(
        (e) => e.type === "custom" && e.customType === ENTRY_CUSTOM_TYPE,
      );
      assert.equal(inline.length, 1);
    });
  });
});
