import assert from "node:assert/strict";
import { describe, it } from "node:test";
import type { SessionEntry } from "@earendil-works/pi-coding-agent";
import {
  ENTRY_CUSTOM_TYPE,
} from "../src/shared/schema.ts";
import {
  activeBranchFromEntries,
  extractTailMessages,
  findRoundBoundaryStart,
  guardSinglePromptOverflow,
  hasUnresolvedToolCalls,
  loadLineageEntries,
} from "../src/shared/lineage.ts";

function msg(
  id: string,
  parentId: string | null,
  role: string,
  text = "t",
): SessionEntry {
  return {
    type: "message",
    id,
    parentId,
    timestamp: "2026-12-03T10:00:00Z",
    message: {
      role,
      content: [{ type: "text", text }],
      timestamp: 1,
    },
  } as unknown as SessionEntry;
}

function custom(
  id: string,
  parentId: string | null,
  customType: string,
  data: unknown,
): SessionEntry {
  return {
    type: "custom",
    id,
    parentId,
    timestamp: "2026-12-03T10:00:00Z",
    customType,
    data,
  } as unknown as SessionEntry;
}

function reelData(end: string): unknown {
  return {
    schema_version: 1,
    coverage_start_id: null,
    coverage_end_id: end,
    has_human_turn: true,
    git_head: null,
    dirty_files: [],
    producer_model: "m",
    topics: [],
    decisions: [],
    pitfalls: [],
    invariants: [],
    dead_ends: [],
    key_files: [],
    rolling_state: { goal: "", completed: [], in_progress: [], open_issues: [], next_step: "" },
  };
}

describe("active-branch walk excludes abandoned /tree branches", () => {
  it("follows parentId links instead of scanning linearly", () => {
    // Main: u1 -> a1 -> u2 -> a2 (leaf). Abandoned /tree branch off u1:
    // u1 -> tree-a (annotated) is NOT an ancestor of a2.
    const u1 = msg("u1", null, "user", "start");
    const a1 = msg("a1", "u1", "assistant", "work");
    const treeCustom = custom("c-tree", "u1", ENTRY_CUSTOM_TYPE, reelData("a1"));
    const u2 = msg("u2", "a1", "user", "continue");
    const a2 = msg("a2", "u2", "assistant", "done");
    const entries = [u1, a1, treeCustom, u2, a2];
    const { branch, leafId } = activeBranchFromEntries(entries);
    assert.equal(leafId, "a2");
    assert.ok(!branch.some((e) => e.id === "c-tree"), "abandoned annotation must not be on active branch");
    assert.deepEqual(branch.map((e) => e.id), ["u1", "a1", "u2", "a2"]);
  });
});

describe("S1..Sn inheritance via loadLineageEntries", () => {
  it("walks header.parentSession oldest-first and counts uncovered rounds", () => {
    const s1line = [
      JSON.stringify({ type: "session", id: "s1", timestamp: "t", cwd: "/x", parentSession: null }),
      JSON.stringify({ type: "message", id: "u1", parentId: null, timestamp: "t", message: { role: "user", content: [{ type: "text", text: "hi" }] } }),
      JSON.stringify({ type: "message", id: "a1", parentId: "u1", timestamp: "t", message: { role: "assistant", content: [{ type: "text", text: "yo" }] } }),
      JSON.stringify({ type: "custom", id: "c1", parentId: "a1", timestamp: "2026-12-03T00:00:01Z", customType: ENTRY_CUSTOM_TYPE, data: reelData("a1") }),
    ].join("\n");
    const s2line = [
      JSON.stringify({ type: "session", id: "s2", timestamp: "t", cwd: "/x", parentSession: "/s/s1.jsonl" }),
      JSON.stringify({ type: "message", id: "u2", parentId: null, timestamp: "t", message: { role: "user", content: [{ type: "text", text: "next" }] } }),
    ].join("\n");
    const files = new Map([["/s/s1.jsonl", s1line], ["/s/s2.jsonl", s2line]]);
    const liveBranch: SessionEntry[] = [
      msg("u9", null, "user", "live"),
      msg("a9", "u9", "assistant", "live-done"),
    ];
    const out = loadLineageEntries("/s/s2.jsonl", liveBranch, {
      maxLineageDepth: 16,
      existsSync: (p) => files.has(p),
      readFileSync: (p) => files.get(p)!,
    });
    assert.deepEqual(out.lineageFiles, ["/s/s1.jsonl", "/s/s2.jsonl"]);
    assert.equal(out.entries.length, 1);
    assert.equal(out.entries[0]!.entryId, "c1");
    assert.equal(out.lastCoverageEndId, "a1");
    // Live branch has one assistant round uncovered (a9) — own custom entries excluded.
    assert.equal(out.uncoveredRounds, 1);
  });
});

describe("tail extraction pair checks", () => {
  it("never splits a toolCall/toolResult pair at the boundary", () => {
    const entries: SessionEntry[] = [
      msg("u1", null, "user", "do"),
      {
        type: "message",
        id: "a1",
        parentId: "u1",
        timestamp: "t",
        message: {
          role: "assistant",
          content: [{ type: "toolCall", id: "call-1", name: "read", arguments: { path: "src/a.ts" } }],
        },
      } as unknown as SessionEntry,
      {
        type: "message",
        id: "t1",
        parentId: "a1",
        timestamp: "t",
        message: { role: "toolResult", toolCallId: "call-1", content: [{ type: "text", text: "ok" }] },
      } as unknown as SessionEntry,
      msg("u2", "t1", "user", "more"),
      msg("a2", "u2", "assistant", "done"),
    ];
    const start = findRoundBoundaryStart(
      entries.filter((e) => e.type === "message") as never,
      1,
    );
    const tail = extractTailMessages(entries, 1);
    // Last round starts at u2; tool pair stays intact in the full-branch scan.
    assert.equal(start, 3);
    assert.ok(tail.entries.length >= 2);
    assert.equal(hasUnresolvedToolCalls(tail.entries as never), false);
    assert.deepEqual(tail.touchedPaths, []);
  });

  it("drops a dangling in-flight toolCall at the live edge", () => {
    const entries: SessionEntry[] = [
      msg("u1", null, "user", "do"),
      {
        type: "message",
        id: "a1",
        parentId: "u1",
        timestamp: "t",
        message: {
          role: "assistant",
          content: [
            { type: "text", text: "working" },
            { type: "toolCall", id: "dangling", name: "read", arguments: {} },
          ],
        },
      } as unknown as SessionEntry,
    ];
    const tail = extractTailMessages(entries, 1);
    const last = tail.entries[tail.entries.length - 1]!;
    const content = (last.message as { content: Array<{ type: string; id?: string }> }).content;
    assert.ok(!content.some((b) => b.type === "toolCall" && b.id === "dangling"));
  });
});

describe("single-prompt overflow guard bridge shape", () => {
  it("slices back-to-front and inserts a Continue bridge", () => {
    const mkAssistant = (id: string, parent: string, bytes: number): SessionEntry =>
      ({
        type: "message",
        id,
        parentId: parent,
        timestamp: "2026-12-03T10:00:00Z",
        message: {
          role: "assistant",
          content: [{ type: "text", text: "x".repeat(bytes) }],
          timestamp: 1,
        },
      }) as unknown as SessionEntry;
    const tail = [
      msg("u1", null, "user", "run autonomously"),
      mkAssistant("a1", "u1", 400),
      mkAssistant("a2", "a1", 400),
      mkAssistant("a3", "a2", 400),
    ];
    const estimate = (es: readonly { message?: unknown }[]): number =>
      Math.ceil(
        es
          .map((e) => JSON.stringify((e.message as { content?: unknown })?.content ?? "").length)
          .reduce((a, b) => a + b, 0) / 4,
      );
    const out = guardSinglePromptOverflow(tail as never, estimate as never, 250);
    assert.equal(out.guardEngaged, true);
    assert.equal(out.droppedToEmpty, false);
    assert.equal(out.entries[0]!.id, "pi-reel-continue-bridge");
    assert.equal((out.entries[0]!.message as { role: string }).role, "user");
  });

  it("drops to empty with warn shape when even one step overflows", () => {
    const huge = msg("u1", null, "user", "x".repeat(5000));
    const out = guardSinglePromptOverflow([huge] as never, () => 99_999, 10);
    assert.equal(out.guardEngaged, true);
    assert.equal(out.droppedToEmpty, true);
    assert.deepEqual(out.entries, []);
  });
});
