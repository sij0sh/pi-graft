import assert from "node:assert/strict";
import { existsSync, mkdtempSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, it } from "node:test";
import type { SessionEntry } from "@earendil-works/pi-coding-agent";
import { loadLineageEntries } from "../src/lineage.ts";
import { ENTRY_CUSTOM_TYPE, type GraftEntry } from "../src/schema.ts";
import {
  absorbSidecar,
  appendSidecar,
  clearWorkerFailure,
  consumeWorkerFailure,
  failurePathFor,
  readSidecar,
  sidecarPathFor,
  tryAcquireSessionLock,
  writeWorkerFailure,
} from "../src/sidecar.ts";

export function graftEntry(end: string, goal = "g"): GraftEntry {
  return {
    schema_version: 2,
    coverage_start_id: null,
    coverage_end_id: end,
    has_human_turn: true,
    git_head: null,
    dirty_files: [],
    producer_model: "test/model",
    topics: ["t"],
    decisions: [],
    pitfalls: [],
    invariants: [],
    dead_ends: [],
    key_files: [],
    continuation: { goal, approach: "", next_step: "n" },
    critical_context: [],
    modified_files: [],
    verification: [],
    rolling_state: { completed: [], in_progress: [], open_issues: [] },
  } as GraftEntry;
}

function msg(id: string, parentId: string | null): SessionEntry {
  return {
    type: "message",
    id,
    parentId,
    timestamp: "2026-12-07T10:00:00Z",
    message: { role: "assistant", content: [{ type: "text", text: id }], timestamp: 1 },
  } as unknown as SessionEntry;
}

function tmpSession(): string {
  return join(mkdtempSync(join(tmpdir(), "pi-graft-sidecar-")), "s.jsonl");
}

describe("sidecar write-back", () => {
  it("uses a .graft.ndjson suffix (never *.jsonl) with 0600 perms", () => {
    const file = tmpSession();
    appendSidecar(file, graftEntry("a1"));
    const path = sidecarPathFor(file);
    assert.ok(path.endsWith(".graft.ndjson"));
    assert.ok(!path.endsWith(".jsonl"));
    assert.equal(statSync(path).mode & 0o777, 0o600);
    assert.equal(readSidecar(file).length, 1);
  });

  it("ignores a torn trailing line", () => {
    const file = tmpSession();
    appendSidecar(file, graftEntry("a1"));
    writeFileSync(sidecarPathFor(file), `${readFileSync(sidecarPathFor(file), "utf8")}{"timestamp":"x","da`);
    assert.equal(readSidecar(file).length, 1);
  });

  it("absorbs branch entries (deduped), keeps other /tree arms, removes the file when drained", () => {
    const file = tmpSession();
    appendSidecar(file, graftEntry("a1"));
    appendSidecar(file, graftEntry("a1")); // duplicate coverage end
    appendSidecar(file, graftEntry("other-arm"));
    const branch = [msg("a1", null)];
    const appended: Array<{ type: string; data: unknown }> = [];
    const n = absorbSidecar(file, branch, { appendEntry: (type, data) => appended.push({ type, data }) });
    assert.equal(n, 1);
    assert.equal(appended[0]!.type, ENTRY_CUSTOM_TYPE);
    assert.equal(readSidecar(file).length, 1, "other-arm entry retained");
    assert.equal(readSidecar(file)[0]!.data.coverage_end_id, "other-arm");

    const n2 = absorbSidecar(file, [msg("other-arm", null)], { appendEntry: () => {} });
    assert.equal(n2, 1);
    assert.equal(existsSync(sidecarPathFor(file)), false);
  });

  it("skips entries already recorded inline", () => {
    const file = tmpSession();
    appendSidecar(file, graftEntry("a1"));
    const branch = [
      msg("a1", null),
      {
        type: "custom",
        id: "c1",
        parentId: "a1",
        timestamp: "t",
        customType: ENTRY_CUSTOM_TYPE,
        data: graftEntry("a1"),
      } as unknown as SessionEntry,
    ];
    let calls = 0;
    assert.equal(absorbSidecar(file, branch, { appendEntry: () => (calls += 1) }), 0);
    assert.equal(calls, 0);
    assert.equal(existsSync(sidecarPathFor(file)), false);
  });

  it("loadLineageEntries merges unabsorbed sidecar entries on the live branch only", () => {
    const file = tmpSession();
    appendSidecar(file, graftEntry("a1", "from-sidecar"));
    appendSidecar(file, graftEntry("elsewhere"));
    const out = loadLineageEntries(file, [msg("a1", null)], {
      existsSync: () => false,
      readFileSync: () => {
        throw new Error("none");
      },
    });
    assert.equal(out.entries.length, 1);
    assert.equal(out.entries[0]!.data.continuation.goal, "from-sidecar");
    assert.equal(out.lastCoverageEndId, "a1");
  });
});

describe("session lock", () => {
  it("is exclusive while held and reaps a dead-PID lock", () => {
    const dir = mkdtempSync(join(tmpdir(), "pi-graft-lock-"));
    const lock = tryAcquireSessionLock(dir, "sess/1", "record");
    assert.ok(lock);
    assert.equal(tryAcquireSessionLock(dir, "sess/1", "record"), undefined);
    lock.release();
    // Dead pid: 2^22 + 1 is above Linux pid_max defaults.
    writeFileSync(join(dir, "sess_1.lock"), JSON.stringify({ pid: 4_194_305 }));
    const reaped = tryAcquireSessionLock(dir, "sess/1", "shutdown_splice");
    assert.ok(reaped, "stale lock reaped");
    reaped.release();
  });
});

describe("worker failure marker", () => {
  it("writes 0600 marker, consumes once, and clears cleanly", () => {
    const file = tmpSession();
    writeWorkerFailure(file, { error: "Stream ended without finish_reason", coverageEndId: "a2" });
    const path = failurePathFor(file);
    assert.ok(path.endsWith(".graft.fail.json"));
    assert.equal(statSync(path).mode & 0o777, 0o600);

    const first = consumeWorkerFailure(file);
    assert.equal(first?.error, "Stream ended without finish_reason");
    assert.equal(first?.coverageEndId, "a2");
    assert.equal(existsSync(path), false);
    assert.equal(consumeWorkerFailure(file), undefined);

    writeWorkerFailure(file, { error: "transient" });
    assert.equal(existsSync(path), true);
    clearWorkerFailure(file);
    assert.equal(existsSync(path), false);
  });
});
