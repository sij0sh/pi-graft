import assert from "node:assert/strict";
import { join } from "node:path";
import { describe, it } from "node:test";
import type { AssistantMessage, Context, ModelsSimpleStreamOptions } from "@earendil-works/pi-ai";
import { LineageHistory, runCheckpointBuilder } from "../src/builder.ts";
import { type CompletionInterface, extractState, reconcileWireMessages } from "../src/extract.ts";
import { uncoveredWindow } from "../src/lineage.ts";
import { buildRefIndex, SEED_PRODUCER } from "../src/schema.ts";
import {
  makeAssistantEntry,
  makeAssistantReply,
  makeGraftCustomEntry,
  makeGraftData,
  makeModel,
  makeToolResultEntry,
  makeUserEntry,
  withTempDir,
  writeSessionJsonl,
} from "./_helpers.ts";

const VALID_DELTA = {
  topics: ["extract"],
  continuation: { goal: "fix parser", approach: "unit tests", next_step: "verify" },
  rolling_state: { completed: [], in_progress: ["src/a.ts"], open_issues: [] },
  decisions: [{ id: "D1", statement: "keep prefix", why: "cache", status: "active", paths: ["src/a.ts"] }],
  pitfalls: [{ id: "P1", statement: "changing reasoning -> busts KV cache", status: "active", paths: [] }],
  invariants: [],
  dead_ends: [],
  key_files: [{ path: "src/a.ts", role: "target" }],
  critical_context: [],
  modified_files: [],
  verification: [],
};

const noGit = async () => "";

describe("reconcileWireMessages & extractState", () => {
  it("anchors on context_with_system snapshot and flags coldRisk when unanchored", () => {
    const sys = { role: "system", content: "sys", timestamp: 1 };
    const u1 = { role: "user", content: "hi", timestamp: 2 };
    const a1 = { role: "assistant", content: "yo", timestamp: 3 };
    const u2 = { role: "user", content: "next", timestamp: 4 };
    const anchored = reconcileWireMessages([sys, u1, a1] as never, [u1, a1, u2] as never);
    assert.equal(anchored.coldRisk, false);
    assert.equal(anchored.messages.length, 4);

    const cold = reconcileWireMessages([{ role: "user", content: "gone", timestamp: 99 }] as never, [u1, a1] as never);
    assert.equal(cold.coldRisk, true);
    assert.equal(cold.messages.length, 2);
  });

  it("gates headroom, retries truncation with wider maxTokens without changing reasoning, and isolates crossModel", async () => {
    const branch = [makeUserEntry("u1", null, "fix it", 10), makeAssistantEntry("a1", "u1", "working", { ts: 20 })];
    const window = uncoveredWindow(branch);
    const projection = branch.map((e) => (e as { message: unknown }).message) as never;

    const noHeadroom = await extractState({
      cwd: "/tmp",
      model: makeModel({ contextWindow: 10_000 }),
      thinkingLevel: "high",
      projection,
      window,
      usage: { tokens: 9_000, contextWindow: 10_000 },
      config: { maxTokens: 4_096 },
      completion: { complete: async () => makeAssistantReply("") },
      gitRunner: noGit,
    });
    assert.equal(noHeadroom.status, "no_headroom");

    const seenOpts: Array<ModelsSimpleStreamOptions | undefined> = [];
    const replies: AssistantMessage[] = [
      makeAssistantReply('{"continuation": {"goal": "cut', { stopReason: "length", usage: { output: 2048 } }),
      makeAssistantReply(JSON.stringify(VALID_DELTA), { usage: { input: 50, output: 100, cacheRead: 950 } }),
    ];
    const res = await extractState({
      cwd: "/tmp",
      model: makeModel({ maxTokens: 16_384 }),
      thinkingLevel: "high",
      sessionId: "sess-1",
      crossModel: true,
      thinkingBudgets: { high: 4000 } as never,
      projection,
      window,
      usage: { tokens: 1_000, contextWindow: 100_000 },
      config: { maxTokens: 2_048 },
      completion: {
        complete: async (_m, _c, opts) => {
          seenOpts.push(opts);
          return replies.shift()!;
        },
      },
      gitRunner: noGit,
      refIndex: buildRefIndex(branch),
    });

    assert.equal(res.status, "appended");
    assert.equal(res.truncated, true);
    assert.equal(res.coldRisk, true);
    assert.equal(seenOpts.length, 2);
    assert.equal(seenOpts[0]?.reasoning, "high");
    assert.equal(seenOpts[1]?.reasoning, "high");
    assert.equal(seenOpts[1]?.maxTokens, 4_096);
    assert.equal(seenOpts[0]?.sessionId, undefined);
    assert.equal(seenOpts[0]?.thinkingBudgets, undefined);
  });

  it("retries once when an active pitfall is non-causal", async () => {
    const branch = [makeUserEntry("u1", null, "check", 10), makeAssistantEntry("a1", "u1", "ok", { ts: 20 })];
    let calls = 0;
    const res = await extractState({
      cwd: "/tmp",
      model: makeModel(),
      thinkingLevel: "off",
      projection: branch.map((e) => (e as { message: unknown }).message) as never,
      window: uncoveredWindow(branch),
      config: { maxTokens: 4_096 },
      completion: {
        complete: async () => {
          calls += 1;
          const payload =
            calls === 1
              ? { ...VALID_DELTA, pitfalls: [{ id: "P1", statement: "Usage is 24%", status: "active", paths: [] }] }
              : VALID_DELTA;
          return makeAssistantReply(JSON.stringify(payload));
        },
      },
      gitRunner: noGit,
    });
    assert.equal(res.status, "appended");
    assert.equal(calls, 2);
  });
});

describe("LineageHistory & runCheckpointBuilder", () => {
  it("flags synthetic fork prefixes as non-required and enforces required turn reads before submit", async () => {
    await withTempDir(async (dir) => {
      const parentFile = join(dir, "s1.jsonl");
      const childFile = join(dir, "s2.jsonl");
      writeSessionJsonl(parentFile, { id: "s1", cwd: dir }, [
        makeUserEntry("u1", null, "original goal", 1),
        makeAssistantEntry("a1", "u1", "done", { ts: 2 }),
      ]);
      const seed = makeGraftData({ producer_model: SEED_PRODUCER, coverage_end_id: "syn2" });
      writeSessionJsonl(childFile, { id: "s2", cwd: dir, parentSession: parentFile }, [
        makeUserEntry("syn1", null, "Goal brief", 3),
        makeAssistantEntry("syn2", "syn1", "Context refreshed", { ts: 4 }),
        makeGraftCustomEntry("seed1", "syn2", seed),
        makeUserEntry("u2", "seed1", "no, wrong approach — use foo instead", 5),
        makeAssistantEntry("a2", "u2", "", {
          ts: 6,
          toolCalls: [{ type: "toolCall", id: "tc1", name: "bash", arguments: { command: "npm test" } }],
        }),
        makeToolResultEntry("tr1", "a2", "tc1", "bash", "10/10 ok", false, 7),
      ]);

      const history = new LineageHistory(
        [
          {
            file: parentFile,
            header: null,
            parentSession: null,
            leafId: "a1",
            entries: [
              makeUserEntry("u1", null, "original goal", 1),
              makeAssistantEntry("a1", "u1", "done", { ts: 2 }),
            ] as never,
          },
          {
            file: childFile,
            header: null,
            parentSession: parentFile,
            leafId: "tr1",
            entries: [
              makeUserEntry("syn1", null, "Goal brief", 3),
              makeAssistantEntry("syn2", "syn1", "Context refreshed", { ts: 4 }),
              makeGraftCustomEntry("seed1", "syn2", seed),
              makeUserEntry("u2", "seed1", "no, wrong approach — use foo instead", 5),
              makeToolResultEntry("tr1", "u2", "tc1", "bash", "10/10 ok", false, 7),
            ] as never,
          },
        ],
        { coverageStartId: "seed1", coverageEndId: "tr1" },
      );
      assert.equal(history.turns[1]!.synthetic, true);
      assert.deepEqual(history.requiredTurns(), [1, 3]);

      let round = 0;
      const seenContexts: Context[] = [];
      const completion: CompletionInterface = {
        async complete(_m, ctx) {
          seenContexts.push(ctx);
          round += 1;
          if (round === 1) {
            return makeAssistantReply("", {
              toolCalls: [
                { type: "toolCall", id: "s1", name: "submit_checkpoint", arguments: { checkpoint: VALID_DELTA } },
              ],
            });
          }
          if (round === 2) {
            return makeAssistantReply("", {
              toolCalls: [{ type: "toolCall", id: "r1", name: "read_turns", arguments: { turns: [1, 3] } }],
            });
          }
          return makeAssistantReply("", {
            toolCalls: [
              { type: "toolCall", id: "s2", name: "submit_checkpoint", arguments: { checkpoint: VALID_DELTA } },
            ],
          });
        },
      };

      const built = await runCheckpointBuilder({
        cwd: dir,
        sessionFile: childFile,
        model: makeModel(),
        completion,
        coverageStartId: "seed1",
        coverageEndId: "tr1",
        hasHumanTurn: true,
        maxTokens: 4_096,
        gitRunner: noGit,
      });

      assert.equal(built.status, "appended");
      assert.equal(built.rounds, 3);
      assert.equal(built.entry?.continuation.goal, "fix parser");
      // First submit was rejected as a tool error asking for required turns
      const firstSubmitResult = seenContexts[1]!.messages.find(
        (m) => m.role === "toolResult" && (m as { toolCallId?: string }).toolCallId === "s1",
      ) as { isError?: boolean } | undefined;
      assert.equal(firstSubmitResult?.isError, true);
    });
  });

  it("fails cleanly when input token budget is exceeded", async () => {
    await withTempDir(async (dir) => {
      const file = join(dir, "s1.jsonl");
      writeSessionJsonl(file, { id: "s1", cwd: dir }, [
        makeUserEntry("u1", null, "start", 1),
        makeAssistantEntry("a1", "u1", "done", { ts: 2 }),
      ]);
      const built = await runCheckpointBuilder({
        cwd: dir,
        sessionFile: file,
        model: makeModel(),
        completion: {
          complete: async () =>
            makeAssistantReply("", {
              toolCalls: [{ type: "toolCall", id: "m1", name: "session_manifest", arguments: {} }],
              usage: { input: 50_000, output: 10 },
            }),
        },
        coverageStartId: null,
        coverageEndId: "a1",
        hasHumanTurn: true,
        maxTokens: 4_096,
        maxInputTokens: 10_000,
        gitRunner: noGit,
      });
      assert.equal(built.status, "failed");
      assert.match(built.error ?? "", /input token budget/);
    });
  });
});
