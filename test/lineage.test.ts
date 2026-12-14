import assert from "node:assert/strict";
import { describe, it } from "node:test";
import type { SessionEntry } from "@earendil-works/pi-coding-agent";
import {
  endsMidTask,
  extractTailMessages,
  findLatestParentEntry,
  hasUnresolvedToolCalls,
  loadLineageEntries,
  runTookOver,
  uncoveredWindow,
} from "../src/lineage.ts";
import { ENTRY_CUSTOM_TYPE, SEED_PRODUCER } from "../src/schema.ts";

function msg(id: string, parentId: string | null, role: string, text = "t"): SessionEntry {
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

function custom(id: string, parentId: string | null, customType: string, data: unknown): SessionEntry {
  return {
    type: "custom",
    id,
    parentId,
    timestamp: "2026-12-03T10:00:00Z",
    customType,
    data,
  } as unknown as SessionEntry;
}

function graftData(end: string): unknown {
  return {
    schema_version: 2,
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
    continuation: { goal: "", approach: "", next_step: "" },
    critical_context: [],
    modified_files: [],
    verification: [],
    rolling_state: { completed: [], in_progress: [], open_issues: [] },
  };
}

describe("active-branch walk excludes abandoned /tree branches", () => {
  it("parent inheritance reads only the ancestor's active branch", async () => {
    // Parent main: u1 -> a1 -> c-main -> u2 -> a2 (leaf). Abandoned /tree
    // branch off u1 carries a newer annotation that must NOT be inherited.
    const lines = [
      { type: "session", id: "p", timestamp: "t", cwd: "/x" },
      { type: "message", id: "u1", parentId: null, timestamp: "t", message: { role: "user", content: "start" } },
      { type: "message", id: "a1", parentId: "u1", timestamp: "t", message: { role: "assistant", content: [] } },
      {
        type: "custom",
        id: "c-main",
        parentId: "a1",
        timestamp: "2026-12-03T00:00:01Z",
        customType: ENTRY_CUSTOM_TYPE,
        data: graftData("a1"),
      },
      {
        type: "custom",
        id: "c-tree",
        parentId: "u1",
        timestamp: "2026-12-03T00:00:02Z",
        customType: ENTRY_CUSTOM_TYPE,
        data: graftData("u1"),
      },
      { type: "message", id: "u2", parentId: "c-main", timestamp: "t", message: { role: "user", content: "continue" } },
      { type: "message", id: "a2", parentId: "u2", timestamp: "t", message: { role: "assistant", content: [] } },
    ]
      .map((l) => JSON.stringify(l))
      .join("\n");
    const found = await findLatestParentEntry({ parentSession: "/s/p.jsonl" } as never, {
      readText: async () => lines,
    });
    assert.equal(found?.entryId, "c-main");
  });
});

describe("uncoveredWindow", () => {
  it("starts after the latest coverage end and ignores own entries", () => {
    const branch = [
      msg("u1", null, "user"),
      msg("a1", "u1", "assistant"),
      custom("c1", "a1", ENTRY_CUSTOM_TYPE, graftData("a1")),
      msg("u2", "c1", "user"),
      msg("a2", "u2", "assistant"),
    ];
    const latest = { entryId: "c1", timestamp: "t", data: graftData("a1") as never };
    const win = uncoveredWindow(branch, latest);
    assert.deepEqual(
      win.entries.map((e) => e.id),
      ["u2", "a2"],
    );
    assert.equal(win.coverageStartId, "a1");
    assert.equal(win.coverageEndId, "a2");
    assert.equal(win.rounds, 1);
    assert.equal(win.hasHumanTurn, true);
    const empty = uncoveredWindow(branch.slice(0, 3), latest);
    assert.equal(empty.coverageEndId, null);
  });
});

describe("S1..Sn inheritance via loadLineageEntries", () => {
  it("walks header.parentSession oldest-first and counts uncovered rounds", () => {
    const s1line = [
      JSON.stringify({ type: "session", id: "s1", timestamp: "t", cwd: "/x", parentSession: null }),
      JSON.stringify({
        type: "message",
        id: "u1",
        parentId: null,
        timestamp: "t",
        message: { role: "user", content: [{ type: "text", text: "hi" }] },
      }),
      JSON.stringify({
        type: "message",
        id: "a1",
        parentId: "u1",
        timestamp: "t",
        message: { role: "assistant", content: [{ type: "text", text: "yo" }] },
      }),
      JSON.stringify({
        type: "custom",
        id: "c1",
        parentId: "a1",
        timestamp: "2026-12-03T00:00:01Z",
        customType: ENTRY_CUSTOM_TYPE,
        data: graftData("a1"),
      }),
    ].join("\n");
    const s2line = [
      JSON.stringify({ type: "session", id: "s2", timestamp: "t", cwd: "/x", parentSession: "/s/s1.jsonl" }),
      JSON.stringify({
        type: "message",
        id: "u2",
        parentId: null,
        timestamp: "t",
        message: { role: "user", content: [{ type: "text", text: "next" }] },
      }),
    ].join("\n");
    const files = new Map([
      ["/s/s1.jsonl", s1line],
      ["/s/s2.jsonl", s2line],
    ]);
    const liveBranch: SessionEntry[] = [msg("u9", null, "user", "live"), msg("a9", "u9", "assistant", "live-done")];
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

describe("tail extraction", () => {
  it("takes whole rounds starting at a user message, keeping tool pairs intact", () => {
    const entries: SessionEntry[] = [
      msg("u1", null, "user", "do"),
      {
        type: "message",
        id: "a1",
        parentId: "u1",
        timestamp: "t",
        message: {
          role: "assistant",
          content: [{ type: "toolCall", id: "call-1", name: "read", arguments: { path: "./src/a.ts" } }],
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
    const last = extractTailMessages(entries, 1);
    assert.deepEqual(
      last.messages.map((m) => m.role),
      ["user", "assistant"],
    );
    assert.deepEqual(last.touchedPaths, []);
    const both = extractTailMessages(entries, 2);
    assert.equal(both.messages.length, 5);
    assert.deepEqual(both.touchedPaths, ["src/a.ts"]);
    assert.equal(hasUnresolvedToolCalls(entries), false);
  });
});

describe("tail extraction drops an aborted live-edge reply", () => {
  it("strips trailing aborted/error assistant messages", () => {
    const aborted = {
      ...(msg("a2", "u2", "assistant", "partial") as object),
      message: { role: "assistant", content: [{ type: "text", text: "partial" }], stopReason: "aborted", timestamp: 1 },
    } as unknown as SessionEntry;
    const branch = [
      msg("u1", null, "user", "1"),
      msg("a1", "u1", "assistant", "2"),
      msg("u2", "a1", "user", "3"),
      aborted,
    ];
    const tail = extractTailMessages(branch, 4);
    assert.equal(tail.messages.length, 3);
    assert.ok(!tail.messages.some((m) => m.stopReason === "aborted"));
  });
});

describe("tail extraction skips the splice-seed synthetic prefix", () => {
  it("starts after the seed watermark's coverage end", () => {
    const seed = { ...(graftData("a0") as object), producer_model: SEED_PRODUCER };
    const branch = [
      msg("u0", null, "user", "synthetic turn 1"),
      msg("a0", "u0", "assistant", "synthetic closing"),
      custom("s0", "a0", ENTRY_CUSTOM_TYPE, seed),
      msg("u1", "s0", "user", "real ask"),
      msg("a1", "u1", "assistant", "real reply"),
    ];
    const tail = extractTailMessages(branch, 4);
    assert.deepEqual(
      tail.messages.map((m) => (m.content as Array<{ text: string }>)[0]!.text),
      ["real ask", "real reply"],
    );
  });
});

describe("abort bookkeeping", () => {
  const m = (id: string, role: string, stopReason?: string) =>
    ({
      type: "message",
      id,
      parentId: null,
      timestamp: "t",
      message: { role, content: [], ...(stopReason ? { stopReason } : {}) },
    }) as unknown as SessionEntry;
  const custom = {
    type: "custom",
    id: "c",
    parentId: null,
    timestamp: "t",
    customType: "x",
    data: {},
  } as unknown as SessionEntry;

  it("runTookOver: only the aborted turn (plus non-messages) after the abort point is ours", () => {
    assert.equal(runTookOver([m("a", "assistant", "toolUse"), m("b", "assistant", "aborted"), custom], "a"), false);
    assert.equal(
      runTookOver([m("a", "assistant"), m("b", "assistant", "aborted"), m("c", "assistant", "stop")], "a"),
      true,
    );
    assert.equal(runTookOver([m("a", "assistant"), m("u", "user")], "a"), true);
    assert.equal(runTookOver([m("a", "assistant")], "missing"), true);
  });

  it("endsMidTask: aborted/toolUse yes; finished or user-last no", () => {
    assert.equal(endsMidTask([m("a", "assistant", "aborted"), custom]), true);
    assert.equal(endsMidTask([m("a", "assistant", "toolUse"), m("r", "toolResult")]), true);
    assert.equal(endsMidTask([m("a", "assistant", "stop")]), false);
    assert.equal(endsMidTask([m("a", "assistant", "aborted"), m("u", "user")]), false);
  });
});
