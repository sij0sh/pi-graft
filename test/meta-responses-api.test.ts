import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { existsSync, mkdtempSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, join } from "node:path";
import { describe, it } from "node:test";
import type { SessionEntry } from "@earendil-works/pi-coding-agent";
import { SessionManager } from "@earendil-works/pi-coding-agent";
import { type Msg, signatureIntegrity } from "@retcon/core";
import { compileSplicedFork } from "../src/assemble.ts";
import type { WorkerJob } from "../src/spawn.ts";
import { runWorkerJob, type WorkerDeps } from "../src/worker-job.ts";

// Keep job reaping and logs out of the real ~/.pi/agent.
process.env.PI_CODING_AGENT_DIR = mkdtempSync(join(tmpdir(), "pi-graft-meta-agentdir-"));

const USAGE = {
  input: 12,
  output: 4,
  cacheRead: 0,
  cacheWrite: 0,
  totalTokens: 16,
  cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
};

const META = { api: "openai-responses", provider: "meta", model: "muse-ember-1.1" } as const;

function msg(
  id: string,
  parentId: string | null,
  role: "user" | "assistant" | "toolResult",
  content: unknown,
  extra: Record<string, unknown> = {},
): SessionEntry {
  return {
    type: "message",
    id,
    parentId,
    timestamp: new Date(Date.UTC(2026, 11, 1, 0, 0, 1)).toISOString(),
    message: { role, content, timestamp: 1, ...extra },
  } as unknown as SessionEntry;
}

/** One completed round on a signed (openai-responses) API, JSON-signed thinking included. */
function metaBranch(): SessionEntry[] {
  return [
    msg("u1", null, "user", [{ type: "text", text: "Inspect a.ts" }]),
    msg(
      "a1",
      "u1",
      "assistant",
      [
        {
          type: "thinking",
          thinking: "Need to verify the handler.",
          thinkingSignature: JSON.stringify({ encrypted_content: "opaque-blob" }),
        },
        { type: "text", text: "Checked a.ts and ready to proceed." },
      ],
      { ...META, usage: USAGE, stopReason: "stop" },
    ),
  ];
}

function forkMessages(fork: string): Array<Record<string, any>> {
  return readFileSync(fork, "utf8")
    .trim()
    .split("\n")
    .map((l) => JSON.parse(l) as Record<string, any>)
    .filter((e) => e.type === "message")
    .map((e) => e.message as Record<string, any>);
}

/** The meta-bug invariant: openai-responses turns never carry plaintext thinking. */
function assertCleanMetaFork(fork: string): Array<Record<string, any>> {
  const raw = readFileSync(fork, "utf8");
  assert.equal(raw.includes("reasoning_content"), false, "no reasoning_content anywhere in the fork");
  const messages = forkMessages(fork);
  const assistants = messages.filter((m) => m.role === "assistant");
  assert.ok(assistants.length > 0, "fork has assistant turns");
  for (const m of assistants) {
    assert.equal(m.api, "openai-responses");
    assert.equal(m.provider, "meta");
    assert.equal(m.model, "muse-ember-1.1");
    assert.equal(
      (m.content as Array<Record<string, unknown>>).some((c) => c.type === "thinking"),
      false,
      "signed-api turns emit no thinking blocks",
    );
  }
  assert.deepEqual(signatureIntegrity(messages as unknown as Msg[]), []);
  return messages;
}

async function compileMetaFork(api: string | undefined): Promise<{ fork: string; thinkingStripped: boolean }> {
  const dir = mkdtempSync(join(tmpdir(), "pi-graft-meta-"));
  const sessionFile = join(dir, "live.jsonl");
  const header = { type: "session", version: 3, id: "live", timestamp: new Date().toISOString(), cwd: dir };
  const branch = metaBranch();
  writeFileSync(sessionFile, [header, ...branch].map((e) => JSON.stringify(e)).join("\n") + "\n");
  const out = await compileSplicedFork({
    cwd: dir,
    sessionFile,
    sessionDir: dir,
    branch,
    ...(api ? { api } : {}),
    provider: META.provider,
    model: META.model,
    thinking: "low",
    tailRounds: 1,
  });
  return { fork: out.fork, thinkingStripped: out.thinkingStripped };
}

describe("meta/muse-ember-1.1 (openai-responses) fork compile", () => {
  it("explicit api resolves signed_boundary: no thinking blocks, no reasoning_content", async () => {
    const { fork, thinkingStripped } = await compileMetaFork("openai-responses");
    assert.equal(thinkingStripped, true);
    const messages = assertCleanMetaFork(fork);
    const replayed = messages.find(
      (m) => m.role === "assistant" && m.content.some((c: any) => c.text === "Checked a.ts and ready to proceed."),
    );
    assert.ok(replayed, "tail assistant replayed");
    assert.equal(replayed.api, "openai-responses");
  });

  it("missing api is inferred from the tail instead of poisoning signed turns", async () => {
    const { fork, thinkingStripped } = await compileMetaFork(undefined);
    assert.equal(thinkingStripped, true);
    assertCleanMetaFork(fork);
  });
});

const DELTA = {
  topics: ["worker"],
  decisions: [],
  pitfalls: [],
  invariants: [],
  dead_ends: [],
  key_files: [],
  rolling_state: { goal: "Ship worker", completed: [], in_progress: [], open_issues: [], next_step: "Test" },
};

function fakeResolve(): WorkerDeps["resolveModel"] {
  return async (provider, id) => ({
    model: { provider, id } as never,
    completion: {
      complete: async () =>
        ({
          role: "assistant",
          content: [{ type: "text", text: JSON.stringify(DELTA) }],
          stopReason: "stop",
          usage: { input: 10, output: 5, cacheRead: 990, cacheWrite: 0 },
        }) as never,
    },
  });
}

describe("worker shutdown job: api survives JSON serialization", () => {
  it("round-tripped WorkerSpliceJob api reaches compileSplicedFork and emits a clean fork", async () => {
    const dir = mkdtempSync(join(tmpdir(), "pi-graft-meta-worker-"));
    const sm = SessionManager.create(dir, dir);
    sm.appendMessage({ role: "user", content: [{ type: "text", text: "big round" }], timestamp: 1 } as never);
    // A large early round the tail (tailRounds: 1) leaves behind: the parent span
    // must dwarf prefix+tail or the worker's shrinkage gate discards the fork.
    sm.appendMessage({
      role: "assistant",
      content: [{ type: "text", text: "x".repeat(40_000) }],
      ...META,
      usage: USAGE,
      stopReason: "stop",
      timestamp: 2,
    } as never);
    sm.appendMessage({ role: "user", content: [{ type: "text", text: "hi" }], timestamp: 3 } as never);
    const leaf = sm.appendMessage({
      role: "assistant",
      content: [
        {
          type: "thinking",
          thinking: "Need to verify the handler.",
          thinkingSignature: JSON.stringify({ encrypted_content: "opaque-blob" }),
        },
        { type: "text", text: "Checked a.ts and ready to proceed." },
      ],
      ...META,
      usage: USAGE,
      stopReason: "stop",
      timestamp: 4,
    } as never);
    const sessionFile = sm.getSessionFile()!;
    const exited = spawn(process.execPath, ["-e", "0"]);
    await new Promise((r) => exited.on("exit", r));

    const job: WorkerJob = {
      version: 1,
      mode: "shutdown_splice",
      parentPid: exited.pid!,
      cwd: dir,
      sessionFile,
      sessionDir: dir,
      sessionId: "meta-worker",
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
      splice: {
        api: "openai-responses",
        provider: "meta",
        model: "muse-ember-1.1",
        thinking: "low",
        tailRounds: 1,
        // null: shrinkage gate passes on the raw clock; token counts are not under test here
        currentTokens: null,
        shrinkageRatio: 0.85,
        maxTailTokens: 16_000,
        maxLineageDepth: 4,
        maxRecoveredTokens: 100,
        rememberTimeoutMs: 1_000,
      },
    };
    // Exactly what spawnDetachedWorker writes and the worker reads back.
    const roundTripped = JSON.parse(JSON.stringify(job)) as WorkerJob;
    assert.equal(roundTripped.splice?.api, "openai-responses");

    let seenApi: string | undefined;
    await runWorkerJob(roundTripped, {
      resolveModel: fakeResolve(),
      gitRunner: async () => "",
      lockDir: mkdtempSync(join(tmpdir(), "pi-graft-meta-locks-")),
      // Delegate to the real compiler, recording what the worker seam passed
      // (retcon's own tail inference would otherwise mask a dropped api).
      compile: (async (input: Parameters<typeof compileSplicedFork>[0]) => {
        seenApi = input.api;
        return compileSplicedFork(input);
      }) as never,
    });
    assert.equal(seenApi, "openai-responses", "api survived job JSON -> worker -> compile input");

    const forks = readdirSync(dir).filter((f) => f.endsWith(".jsonl") && f !== basename(sessionFile));
    assert.equal(forks.length, 1, `shutdown fork emitted (${forks.join(",")})`);
    const fork = join(dir, forks[0]!);
    assert.ok(existsSync(fork));
    assertCleanMetaFork(fork);
  });
});
