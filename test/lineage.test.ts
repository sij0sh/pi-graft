import assert from "node:assert/strict";
import { join } from "node:path";
import { describe, it } from "node:test";
import { activeCompactionSpan, extractTailMessages, loadLineageEntries } from "../src/lineage.ts";
import { activeBranch, parsePiSession } from "../src/pi-session.ts";
import { SEED_PRODUCER } from "../src/schema.ts";
import {
  makeAssistantEntry,
  makeGraftCustomEntry,
  makeGraftData,
  makeUserEntry,
  withTempDir,
  writeSessionJsonl,
} from "./_helpers.ts";

describe("pi-session & lineage walking", () => {
  it("ignores abandoned /tree branches, stops on cycles, and extracts tail past seed without aborted replies", () => {
    const { entries } = parsePiSession(
      [
        JSON.stringify({ id: "a", parentId: null, type: "message" }),
        JSON.stringify({ id: "dead", parentId: "a", type: "message" }),
        JSON.stringify({ id: "b", parentId: "a", type: "message" }),
        "{broken json",
      ].join("\n"),
    );
    assert.deepEqual(
      activeBranch(entries).map((e) => e.id),
      ["a", "b"],
    );
    assert.deepEqual(
      activeBranch([{ id: "x", parentId: "x", type: "message" }]).map((e) => e.id),
      ["x"],
    );

    const seed = makeGraftData({ producer_model: SEED_PRODUCER, coverage_end_id: "syn2" });
    const branch = [
      makeUserEntry("syn1", null, "synthetic brief", 1),
      makeAssistantEntry("syn2", "syn1", "refresh", { ts: 2 }),
      makeGraftCustomEntry("seed1", "syn2", seed),
      makeUserEntry("u1", "seed1", "real turn", 3),
      makeAssistantEntry("a1", "u1", "real reply", { ts: 4 }),
      makeAssistantEntry("a2", "a1", "aborted partial", { ts: 5, stopReason: "aborted" }),
    ];
    const tail = extractTailMessages(branch, 4);
    assert.equal(tail.messages.length, 2); // u1 + a1 only (syn1/syn2 skipped, a2 stripped)

    const branchWithThinking = [
      makeUserEntry("u1", null, "ask", 1),
      {
        type: "message",
        id: "a-think-only",
        parentId: "u1",
        timestamp: new Date(2).toISOString(),
        message: {
          role: "assistant",
          content: [{ type: "thinking", thinking: "pure scratchpad" }],
          stopReason: "stop",
          timestamp: 2,
        },
      },
      {
        type: "message",
        id: "a-mixed",
        parentId: "a-think-only",
        timestamp: new Date(3).toISOString(),
        message: {
          role: "assistant",
          content: [
            { type: "thinking", thinking: "secret reasoning" },
            { type: "redacted_thinking", data: "xyz" },
            { type: "text", text: "visible answer" },
          ],
          stopReason: "stop",
          timestamp: 3,
        },
      },
    ] as never;
    const strippedTail = extractTailMessages(branchWithThinking, 4);
    assert.equal(strippedTail.messages.length, 2);
    const mixed = strippedTail.messages[1] as { content: Array<{ type: string; text?: string }> };
    assert.deepEqual(mixed.content, [{ type: "text", text: "visible answer" }]);
  });

  it("folds parentSession ancestry and counts uncovered rounds on the live branch", async () => {
    await withTempDir(async (dir) => {
      const parentFile = join(dir, "s1.jsonl");
      const childFile = join(dir, "s2.jsonl");
      writeSessionJsonl(parentFile, { id: "s1", cwd: dir }, [
        makeUserEntry("p1", null, "parent ask", 1),
        makeGraftCustomEntry("pg1", "p1", makeGraftData({ coverage_end_id: "p1" }), "2026-12-14T00:01:00.000Z"),
      ]);
      const liveBranch = [
        makeUserEntry("c1", null, "child ask", 2),
        makeAssistantEntry("c2", "c1", "reply", { ts: 3 }),
      ];
      writeSessionJsonl(childFile, { id: "s2", cwd: dir, parentSession: parentFile }, liveBranch);

      const loaded = loadLineageEntries(childFile, liveBranch);
      assert.deepEqual(
        loaded.entries.map((e) => e.data.coverage_end_id),
        ["p1"],
      );
      assert.equal(loaded.uncoveredRounds, 1);
    });
  });

  it("computes activeCompactionSpan from the latest compaction entry", () => {
    const branch = [
      makeUserEntry("u1", null, "old"),
      { type: "compaction", id: "c1", parentId: "u1", firstKeptEntryId: "u2", summary: "Prev summary" },
      makeUserEntry("u2", "c1", "kept"),
    ] as never;
    assert.deepEqual(activeCompactionSpan(branch), { start: 2, previousSummary: "Prev summary" });
  });
});
