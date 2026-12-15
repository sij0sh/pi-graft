import assert from "node:assert/strict";
import { describe, it } from "node:test";
import type { AssistantMessage, ModelsSimpleStreamOptions } from "@earendil-works/pi-ai";
import { buildExtractionPrompt, extractState, reconcileWireMessages } from "../src/extract.ts";
import { uncoveredWindow } from "../src/lineage.ts";
import { buildRefIndex } from "../src/schema.ts";
import { makeAssistantEntry, makeAssistantReply, makeGraftData, makeModel, makeUserEntry } from "./_helpers.ts";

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
  summary: "Fixed parser and added unit tests.",
  critical_tool_calls: [],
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
    const seenRetryPrompts: string[] = [];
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
        complete: async (_m, ctx, opts) => {
          seenOpts.push(opts);
          const last = ctx.messages.at(-1);
          if (last?.role === "user" && Array.isArray(last.content)) {
            const text = last.content
              .filter((b): b is { type: "text"; text: string } => b.type === "text")
              .map((b) => b.text)
              .join("");
            seenRetryPrompts.push(text);
          }
          const next = replies.shift();
          if (!next) throw new Error("unexpected extra completion call");
          return next;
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
    assert.match(seenRetryPrompts[1] ?? "", /first checkpoint/);
    assert.doesNotMatch(seenRetryPrompts[1] ?? "", /only concise NEW delta items/i);
  });

  it("clamps maxTokens to model.maxTokens and adapts truncation retry wording when previous exists", async () => {
    const branch = [makeUserEntry("u1", null, "fix it", 10), makeAssistantEntry("a1", "u1", "working", { ts: 20 })];
    const window = uncoveredWindow(branch);
    const projection = branch.map((e) => (e as { message: unknown }).message) as never;
    const seenOpts: Array<ModelsSimpleStreamOptions | undefined> = [];
    const seenPrompts: string[] = [];
    const replies: AssistantMessage[] = [
      makeAssistantReply('{"continuation": {"goal": "cut', { stopReason: "length", usage: { output: 16_384 } }),
      makeAssistantReply(JSON.stringify(VALID_DELTA), { usage: { input: 50, output: 100, cacheRead: 950 } }),
    ];

    const res = await extractState({
      cwd: "/tmp",
      model: makeModel({ maxTokens: 32_768 }),
      thinkingLevel: "high",
      projection,
      previous: { entryId: "g0", timestamp: "2026-12-14T00:00:00.000Z", data: makeGraftData() },
      window,
      usage: { tokens: 1_000, contextWindow: 200_000 },
      config: { maxTokens: 16_384 },
      completion: {
        complete: async (_m, ctx, opts) => {
          seenOpts.push(opts);
          const last = ctx.messages.at(-1);
          if (last?.role === "user" && Array.isArray(last.content)) {
            seenPrompts.push(
              last.content
                .filter((b): b is { type: "text"; text: string } => b.type === "text")
                .map((b) => b.text)
                .join(""),
            );
          }
          const next = replies.shift();
          if (!next) throw new Error("unexpected extra completion call");
          return next;
        },
      },
      gitRunner: noGit,
    });

    assert.equal(res.status, "appended");
    assert.equal(seenOpts[0]?.maxTokens, 16_384);
    assert.equal(seenOpts[1]?.maxTokens, 24_576);
    assert.match(seenPrompts[1] ?? "", /PREVIOUS STATE/);
    assert.doesNotMatch(seenPrompts[1] ?? "", /only concise NEW delta items/i);

    // Smaller model ceiling clamps the initial request cleanly.
    const smallOpts: Array<ModelsSimpleStreamOptions | undefined> = [];
    const clamped = await extractState({
      cwd: "/tmp",
      model: makeModel({ maxTokens: 8_192 }),
      thinkingLevel: "off",
      projection,
      window,
      config: { maxTokens: 16_384 },
      completion: {
        complete: async (_m, _ctx, opts) => {
          smallOpts.push(opts);
          return makeAssistantReply(JSON.stringify(VALID_DELTA));
        },
      },
      gitRunner: noGit,
    });
    assert.equal(clamped.status, "appended");
    assert.equal(smallOpts[0]?.maxTokens, 8_192);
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
    const freshPrompt = buildExtractionPrompt(undefined, { rounds: 2 });
    assert.match(freshPrompt, /first checkpoint on this branch/i);
    assert.match(freshPrompt, /authoritative prior state/i);
    const deltaPrompt = buildExtractionPrompt(makeGraftData(), { rounds: 2 });
    assert.match(deltaPrompt, /emit ONLY NEW items/i);
  });
});
