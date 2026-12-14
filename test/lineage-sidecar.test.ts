import assert from "node:assert/strict";
import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { describe, it } from "node:test";
import { extractTailMessages, loadLineageEntries } from "../src/lineage.ts";
import { activeBranch, parsePiSession } from "../src/pi-session.ts";
import { SEED_PRODUCER } from "../src/schema.ts";
import { absorbSidecar, appendSidecar, readSidecar, tryAcquireSessionLock } from "../src/sidecar.ts";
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
  });

  it("folds parentSession ancestry and unabsorbed sidecar entries anchored on the live branch", async () => {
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

      appendSidecar(childFile, makeGraftData({ coverage_end_id: "c2" }));
      appendSidecar(childFile, makeGraftData({ coverage_end_id: "other-tree-arm" }));

      const loaded = loadLineageEntries(childFile, liveBranch);
      assert.deepEqual(
        loaded.entries.map((e) => e.data.coverage_end_id),
        ["p1", "c2"],
      );
      assert.equal(loaded.uncoveredRounds, 0);
    });
  });
});

describe("sidecar absorption & session lock", () => {
  it("absorbs only active-branch records, preserves other /tree arms, and reaps dead-PID locks", async () => {
    await withTempDir(async (dir) => {
      const sessionFile = join(dir, "s.jsonl");
      const branch = [makeUserEntry("e1", null, "hi")];
      appendSidecar(sessionFile, makeGraftData({ coverage_end_id: "e1" }));
      appendSidecar(sessionFile, makeGraftData({ coverage_end_id: "other-arm" }));

      const appended: unknown[] = [];
      const count = absorbSidecar(sessionFile, branch, { appendEntry: (_t, d) => appended.push(d) });
      assert.equal(count, 1);
      assert.equal(appended.length, 1);
      assert.deepEqual(
        readSidecar(sessionFile).map((r) => r.data.coverage_end_id),
        ["other-arm"],
      );

      // Live PID lock blocks second acquirer; dead PID lock is reaped
      const lockDir = join(dir, "locks");
      const lock1 = tryAcquireSessionLock(lockDir, "sess-1", "record");
      assert.ok(lock1);
      assert.equal(tryAcquireSessionLock(lockDir, "sess-1", "record"), undefined);
      lock1.release();

      writeFileSync(join(lockDir, "sess-dead.lock"), JSON.stringify({ pid: 4_194_305, mode: "record" }));
      const reaped = tryAcquireSessionLock(lockDir, "sess-dead", "shutdown");
      assert.ok(reaped);
      reaped.release();
    });
  });
});
