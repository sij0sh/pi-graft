import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, it } from "node:test";
import { fileURLToPath, pathToFileURL } from "node:url";
import { SessionManager } from "@earendil-works/pi-coding-agent";
import { ENTRY_CUSTOM_TYPE } from "../src/schema.ts";
import { consumeWorkerFailure, readSidecar, sidecarPathFor } from "../src/sidecar.ts";
import { type WorkerJob, workerExecArgv, workerScriptPath } from "../src/spawn.ts";
import { runWorkerJob, type WorkerDeps } from "../src/worker-job.ts";

// Keep job reaping and logs out of the real ~/.pi/agent.
process.env.PI_CODING_AGENT_DIR = mkdtempSync(join(tmpdir(), "pi-graft-agentdir-"));

const DELTA = {
  topics: ["worker"],
  decisions: [],
  pitfalls: [],
  invariants: [],
  dead_ends: [],
  key_files: [],
  rolling_state: { goal: "Ship worker", completed: [], in_progress: [], open_issues: [], next_step: "Test" },
};

function fakeResolve(calls: { n: number }): WorkerDeps["resolveModel"] {
  return async (provider, id) => ({
    model: { provider, id } as never,
    completion: {
      complete: async () => {
        calls.n += 1;
        return {
          role: "assistant",
          content: [{ type: "text", text: JSON.stringify(DELTA) }],
          stopReason: "stop",
          usage: { input: 10, output: 5, cacheRead: 990, cacheWrite: 0 },
        } as never;
      },
    },
  });
}

/** Real Pi session file with one completed round; returns path + leaf id. */
function realSession(): { file: string; dir: string; leaf: string } {
  const dir = mkdtempSync(join(tmpdir(), "pi-graft-worker-"));
  const sm = SessionManager.create(dir, dir);
  sm.appendMessage({ role: "user", content: [{ type: "text", text: "hi" }], timestamp: 1 } as never);
  const leaf = sm.appendMessage({
    role: "assistant",
    content: [{ type: "text", text: "yo" }],
    api: "x",
    provider: "p",
    model: "m",
    usage: {
      input: 1,
      output: 1,
      cacheRead: 0,
      cacheWrite: 0,
      totalTokens: 2,
      cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
    },
    stopReason: "stop",
    timestamp: 2,
  } as never);
  return { file: sm.getSessionFile()!, dir, leaf };
}

function job(over: Partial<WorkerJob> & { sessionFile: string; sessionDir: string; leaf: string }): WorkerJob {
  const { leaf, ...rest } = over;
  return {
    version: 1,
    mode: "record",
    parentPid: process.pid,
    cwd: rest.sessionDir,
    sessionId: `sess-${Math.random().toString(36).slice(2)}`,
    extract: {
      enabled: true,
      provider: "p",
      modelId: "m",
      thinkingLevel: "off",
      maxTokens: 512,
      wireMessages: [{ role: "user", content: [{ type: "text", text: "hi" }], timestamp: 1 }],
      coldRisk: false,
      coverageStartId: null,
      coverageEndId: leaf,
      rounds: 1,
      hasHumanTurn: true,
      budgetMs: 5_000,
    },
    ...rest,
  };
}

const deps = (calls: { n: number }, extra: Partial<WorkerDeps> = {}): WorkerDeps => ({
  resolveModel: fakeResolve(calls),
  gitRunner: async () => "",
  lockDir: mkdtempSync(join(tmpdir(), "pi-graft-locks-")),
  ...extra,
});

function inlineGraftEntries(file: string): unknown[] {
  return readFileSync(file, "utf8")
    .split("\n")
    .filter(Boolean)
    .map((l) => JSON.parse(l))
    .filter((e) => e.type === "custom" && e.customType === ENTRY_CUSTOM_TYPE);
}

describe("worker: record mode", () => {
  it("writes the extracted entry to the sidecar, never the open session file", async () => {
    const s = realSession();
    const calls = { n: 0 };
    await runWorkerJob(job({ sessionFile: s.file, sessionDir: s.dir, leaf: s.leaf }), deps(calls));
    assert.equal(calls.n, 1);
    const pending = readSidecar(s.file);
    assert.equal(pending.length, 1);
    assert.equal(pending[0]!.data.coverage_end_id, s.leaf);
    assert.equal(inlineGraftEntries(s.file).length, 0);
  });

  it("skips extraction when the sidecar already covers the window", async () => {
    const s = realSession();
    const calls = { n: 0 };
    const d = deps(calls);
    await runWorkerJob(job({ sessionFile: s.file, sessionDir: s.dir, leaf: s.leaf }), d);
    await runWorkerJob(job({ sessionFile: s.file, sessionDir: s.dir, leaf: s.leaf }), d);
    assert.equal(calls.n, 1);
  });

  it("writes a failure marker on failed record extraction and clears it on success", async () => {
    const s = realSession();
    await runWorkerJob(
      job({ sessionFile: s.file, sessionDir: s.dir, leaf: s.leaf }),
      deps({ n: 0 }, { resolveModel: async () => undefined }),
    );
    const marker = consumeWorkerFailure(s.file);
    assert.match(marker?.error ?? "", /model_not_found/);
    assert.equal(marker?.coverageEndId, s.leaf);

    // Next failure writes marker again; subsequent success clears it.
    await runWorkerJob(
      job({ sessionFile: s.file, sessionDir: s.dir, leaf: s.leaf }),
      deps({ n: 0 }, { resolveModel: async () => undefined }),
    );
    await runWorkerJob(job({ sessionFile: s.file, sessionDir: s.dir, leaf: s.leaf }), deps({ n: 0 }));
    assert.equal(consumeWorkerFailure(s.file), undefined);
  });

  it("falls back to a built-in model when the session provider is unresolvable, logging the switch", async () => {
    const s = realSession();
    const calls = { n: 0 };
    const real = fakeResolve(calls)!;
    const tried: string[] = [];
    const j = job({ sessionFile: s.file, sessionDir: s.dir, leaf: s.leaf });
    j.extract = {
      ...j.extract,
      provider: "ext-only",
      modelId: "m",
      fallbackModels: [
        { provider: "gone", modelId: "x" },
        { provider: "commandcode", modelId: "deepseek/deepseek-v4.1-flash" },
      ],
    };
    await runWorkerJob(
      j,
      deps(calls, {
        resolveModel: async (provider, id) => {
          tried.push(`${provider}/${id}`);
          return provider === "commandcode" ? real(provider, id) : undefined;
        },
      }),
    );
    assert.deepEqual(tried, ["ext-only/m", "gone/x", "commandcode/deepseek/deepseek-v4.1-flash"]);
    assert.equal(readSidecar(s.file).length, 1);
    assert.equal(consumeWorkerFailure(s.file), undefined);
    const log = readFileSync(join(process.env.PI_CODING_AGENT_DIR!, "graft-jobs", "worker.log"), "utf8");
    assert.match(log, /"status":"model_fallback"/);
  });

  it("logs model_not_found to worker.log without PI_GRAFT_DEBUG", async () => {
    const s = realSession();
    const before = process.env.PI_GRAFT_DEBUG;
    delete process.env.PI_GRAFT_DEBUG;
    try {
      await runWorkerJob(
        job({ sessionFile: s.file, sessionDir: s.dir, leaf: s.leaf }),
        deps({ n: 0 }, { resolveModel: async () => undefined }),
      );
    } finally {
      if (before !== undefined) process.env.PI_GRAFT_DEBUG = before;
    }
    const log = readFileSync(join(process.env.PI_CODING_AGENT_DIR!, "graft-jobs", "worker.log"), "utf8");
    assert.match(log, /"status":"model_not_found","error":"model_not_found \(p\/m\)"/);
  });
});

describe("worker: configured background models", () => {
  it("explicit model unresolvable: fails loud, never tries fallbacks", async () => {
    const s = realSession();
    const tried: string[] = [];
    const j = job({ sessionFile: s.file, sessionDir: s.dir, leaf: s.leaf });
    j.extract = {
      ...j.extract,
      provider: "cfg",
      modelId: "bg",
      explicitModel: true,
      isolated: true,
      fallbackModels: [{ provider: "commandcode", modelId: "x" }],
    };
    await runWorkerJob(
      j,
      deps(
        { n: 0 },
        {
          resolveModel: async (p, id) => {
            tried.push(`${p}/${id}`);
            return p === "cfg" ? undefined : fakeResolve({ n: 0 })!(p, id);
          },
        },
      ),
    );
    assert.deepEqual(tried, ["cfg/bg"]);
    assert.equal(readSidecar(s.file).length, 0);
    assert.match(consumeWorkerFailure(s.file)?.error ?? "", /model_not_found \(cfg\/bg, configured\)/);
  });

  it("isolated model: omits session id + thinking budgets, clamps headroom to its window", async () => {
    const s = realSession();
    const seen: Array<Record<string, unknown>> = [];
    const resolveModel =
      (window: number): WorkerDeps["resolveModel"] =>
      async (provider, id) => ({
        model: { provider, id, contextWindow: window } as never,
        completion: {
          complete: async (_m: unknown, _c: unknown, options: Record<string, unknown>) => {
            seen.push(options);
            return {
              role: "assistant",
              content: [{ type: "text", text: JSON.stringify(DELTA) }],
              stopReason: "stop",
              usage: { input: 10, output: 5, cacheRead: 0, cacheWrite: 0 },
            } as never;
          },
        },
      });
    const j = job({ sessionFile: s.file, sessionDir: s.dir, leaf: s.leaf });
    j.extract = {
      ...j.extract,
      provider: "cfg",
      modelId: "bg",
      explicitModel: true,
      isolated: true,
      thinkingBudgets: { low: 1 },
      usage: { tokens: 50_000, contextWindow: 200_000 },
    };
    await runWorkerJob(j, deps({ n: 0 }, { resolveModel: resolveModel(200_000) }));
    assert.equal(seen.length, 1);
    assert.equal(seen[0]!.sessionId, undefined);
    assert.equal(seen[0]!.thinkingBudgets, undefined);
    assert.equal(readSidecar(s.file).length, 1);

    // Same usage on a 32k background model: no headroom, no call.
    const s2 = realSession();
    const j2 = { ...j, sessionFile: s2.file, sessionDir: s2.dir, extract: { ...j.extract, coverageEndId: s2.leaf } };
    await runWorkerJob(j2, deps({ n: 0 }, { resolveModel: resolveModel(32_000) }));
    assert.equal(seen.length, 1);
    assert.equal(readSidecar(s2.file).length, 0);
  });
});

describe("worker: shutdown_splice mode", () => {
  const spliceJob = {
    provider: "p",
    model: "m",
    thinking: "low",
    tailRounds: 2,
    currentTokens: 10_000,
    shrinkageRatio: 0.85,
    maxTailTokens: 1_000,
    maxLineageDepth: 4,
    maxRecoveredTokens: 100,
    rememberTimeoutMs: 1_000,
  };

  it("waits for the parent to exit, appends inline to the closed file, then compiles", async () => {
    const s = realSession();
    const parent = spawn(process.execPath, ["-e", "setTimeout(() => {}, 300)"]);
    const calls = { n: 0 };
    let compiledBranchHasEntry = false;
    await runWorkerJob(
      job({
        sessionFile: s.file,
        sessionDir: s.dir,
        leaf: s.leaf,
        mode: "shutdown_splice",
        parentPid: parent.pid!,
        splice: spliceJob,
      }),
      deps(calls, {
        compile: (async (input: { branch: Array<{ type: string; customType?: string }> }) => {
          compiledBranchHasEntry = input.branch.some((e) => e.type === "custom" && e.customType === ENTRY_CUSTOM_TYPE);
          const fork = join(s.dir, "fork.jsonl");
          writeFileSync(fork, "");
          return { fork, approxTokens: 100 };
        }) as never,
      }),
    );
    assert.equal(calls.n, 1);
    assert.equal(inlineGraftEntries(s.file).length, 1, "entry appended to the closed parent");
    assert.ok(compiledBranchHasEntry, "compile sees the fresh entry");
    assert.ok(existsSync(join(s.dir, "fork.jsonl")));
  });

  it("parent still alive (reload): sidecar only, no fork", async () => {
    const s = realSession();
    const calls = { n: 0 };
    let compiles = 0;
    await runWorkerJob(
      job({
        sessionFile: s.file,
        sessionDir: s.dir,
        leaf: s.leaf,
        mode: "shutdown_splice",
        parentPid: process.pid,
        splice: spliceJob,
      }),
      deps(calls, { parentExitTimeoutMs: 200, compile: (async () => (compiles += 1)) as never }),
    );
    assert.equal(compiles, 0);
    assert.equal(inlineGraftEntries(s.file).length, 0);
    assert.equal(readSidecar(s.file).length, 1);
  });

  it("drops a fork that does not shrink", async () => {
    const s = realSession();
    const parent = spawn(process.execPath, ["-e", "0"]);
    await new Promise((r) => parent.on("exit", r));
    const fork = join(s.dir, "big.jsonl");
    await runWorkerJob(
      job({
        sessionFile: s.file,
        sessionDir: s.dir,
        leaf: s.leaf,
        mode: "shutdown_splice",
        parentPid: parent.pid!,
        splice: spliceJob,
      }),
      deps(
        { n: 0 },
        {
          compile: (async () => {
            writeFileSync(fork, "");
            return { fork, approxTokens: 9_999 };
          }) as never,
        },
      ),
    );
    assert.equal(existsSync(fork), false);
  });

  it("skips shutdown compilation when the parent lineage has no ledger state", async () => {
    const s = realSession();
    const parent = spawn(process.execPath, ["-e", "0"]);
    await new Promise((r) => parent.on("exit", r));
    let compiles = 0;
    await runWorkerJob(
      job({
        sessionFile: s.file,
        sessionDir: s.dir,
        leaf: s.leaf,
        mode: "shutdown_splice",
        parentPid: parent.pid!,
        extract: { ...job({ sessionFile: s.file, sessionDir: s.dir, leaf: s.leaf }).extract, enabled: false },
        splice: spliceJob,
      }),
      deps(
        { n: 0 },
        {
          compile: (async () => {
            compiles += 1;
            return { fork: join(s.dir, "never.jsonl"), approxTokens: 1 };
          }) as never,
        },
      ),
    );
    assert.equal(compiles, 0);
  });
});

describe("worker: shutdown native summary model", () => {
  const spliceBase = {
    provider: "p",
    model: "m",
    thinking: "low",
    tailRounds: 2,
    currentTokens: 10_000,
    shrinkageRatio: 0.85,
    maxTailTokens: 1_000,
    maxLineageDepth: 4,
    maxRecoveredTokens: 100,
    rememberTimeoutMs: 1_000,
  };
  const run = async (nativeSummary: NonNullable<WorkerJob["splice"]>["nativeSummary"], resolvable: Set<string>) => {
    const s = realSession();
    const tried: string[] = [];
    let summarizerPassed = false;
    const calls = { n: 0 };
    await runWorkerJob(
      job({
        sessionFile: s.file,
        sessionDir: s.dir,
        leaf: s.leaf,
        mode: "shutdown_splice",
        parentPid: 999_999_999,
        splice: { ...spliceBase, nativeSummary },
      }),
      deps(calls, {
        resolveModel: async (p, id) => {
          tried.push(`${p}/${id}`);
          if (!resolvable.has(p)) return undefined;
          const r = await fakeResolve(calls)!(p, id);
          return r && { ...r, streamSimple: (() => {}) as never };
        },
        compile: (async (input: { nativeSummary?: { summarize?: unknown } }) => {
          summarizerPassed = Boolean(input.nativeSummary?.summarize);
          const fork = join(s.dir, "fork.jsonl");
          writeFileSync(fork, "");
          return { fork, approxTokens: 100 };
        }) as never,
      }),
    );
    return { tried, summarizerPassed };
  };
  const ns = { mode: "always" as const, maxTokens: 500, staleRounds: 8, thinkingLevel: "low" };

  it("explicit summary model unresolvable: no fallback, no summarizer", async () => {
    const out = await run(
      { ...ns, provider: "sum", modelId: "s", explicitModel: true, fallbackModels: [{ provider: "p", modelId: "x" }] },
      new Set(["p"]),
    );
    assert.ok(!out.tried.includes("p/x"));
    assert.equal(out.summarizerPassed, false);
    const log = readFileSync(join(process.env.PI_CODING_AGENT_DIR!, "graft-jobs", "worker.log"), "utf8");
    assert.match(log, /model_not_found \(sum\/s, configured\)/);
  });

  it("inherited session model unresolvable: falls back to a built-in model", async () => {
    const out = await run(
      { ...ns, provider: "ext-only", modelId: "m", fallbackModels: [{ provider: "p", modelId: "x" }] },
      new Set(["p"]),
    );
    assert.ok(out.tried.includes("p/x"));
    assert.equal(out.summarizerPassed, true);
  });
});

describe("worker: detached process", () => {
  it("boots without extensions, unlinks the job file, and logs model_not_found", () => {
    const agentDir = mkdtempSync(join(tmpdir(), "pi-graft-agent-"));
    const s = realSession();
    const jobs = join(agentDir, "graft-jobs");
    mkdirSync(jobs, { recursive: true });
    const jobPath = join(jobs, "job.json");
    writeFileSync(
      jobPath,
      JSON.stringify(
        job({
          sessionFile: s.file,
          sessionDir: s.dir,
          leaf: s.leaf,
          extract: {
            ...job({ sessionFile: s.file, sessionDir: s.dir, leaf: s.leaf }).extract,
            provider: "nope",
            modelId: "none",
          },
        }),
      ),
      { mode: 0o600 },
    );
    const out = spawnSync(process.execPath, [...workerExecArgv(), workerScriptPath(), jobPath], {
      encoding: "utf8",
      env: { ...process.env, PI_CODING_AGENT_DIR: agentDir, PI_GRAFT_WORKER: "1", PI_GRAFT_DEBUG: "1" },
      timeout: 30_000,
    });
    assert.equal(out.status, 0, out.stderr);
    assert.equal(existsSync(jobPath), false, "job file unlinked");
    const log = readFileSync(join(jobs, "worker.log"), "utf8");
    assert.match(log, /model_not_found/);
    assert.equal(existsSync(sidecarPathFor(s.file)), false);
  });
});

describe("compiled dist entrypoints", () => {
  const distSpawn = join(fileURLToPath(new URL("../dist/spawn.js", import.meta.url)));
  it("dist/spawn.js resolves worker.js with no strip-types flags (node_modules-safe)", {
    skip: !existsSync(distSpawn) || undefined,
  }, () => {
    const out = spawnSync(
      process.execPath,
      [
        "--input-type=module",
        "-e",
        `import(${JSON.stringify(pathToFileURL(distSpawn).href)}).then((m) => console.log(JSON.stringify({ p: m.workerScriptPath(), a: m.workerExecArgv() })))`,
      ],
      { encoding: "utf8", timeout: 30_000 },
    );
    assert.equal(out.status, 0, out.stderr);
    const got = JSON.parse(out.stdout.trim()) as { p: string; a: string[] };
    assert.ok(got.p.endsWith(`${join("dist", "worker.js")}`) || got.p.endsWith("/worker.js"));
    assert.deepEqual(got.a, []);
  });
});

describe("extension inside the worker", () => {
  it("PI_GRAFT_WORKER=1 mounts nothing", async () => {
    const { createGraftExtension } = await import("../src/index.ts");
    const prev = process.env.PI_GRAFT_WORKER;
    process.env.PI_GRAFT_WORKER = "1";
    try {
      let registrations = 0;
      createGraftExtension()({
        on: () => (registrations += 1),
        registerCommand: () => (registrations += 1),
      } as never);
      assert.equal(registrations, 0);
    } finally {
      if (prev === undefined) delete process.env.PI_GRAFT_WORKER;
      else process.env.PI_GRAFT_WORKER = prev;
    }
  });
});
