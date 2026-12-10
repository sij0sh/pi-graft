import assert from "node:assert/strict";
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import {
  activeBranch,
  listSessionSlices,
  loadPiBranch,
  loadPiLineage,
  type PiEntry,
  stripAbortedTail,
} from "../src/pi-session.ts";

const dir = mkdtempSync(join(tmpdir(), "pi-graft-pi-session-"));
let t = 0;
const ts = () => new Date(Date.UTC(2026, 0, 1, 0, 0, t++)).toISOString();

const user = (id: string, parentId: string | null, text: string): PiEntry => ({
  type: "message",
  id,
  parentId,
  timestamp: ts(),
  message: { role: "user", content: [{ type: "text", text }] },
});
const asst = (
  id: string,
  parentId: string | null,
  opts: { stop?: string; call?: { id: string; path: string } } = {},
): PiEntry => ({
  type: "message",
  id,
  parentId,
  timestamp: ts(),
  message: {
    role: "assistant",
    stopReason: opts.stop ?? (opts.call ? "toolUse" : "stop"),
    content: opts.call
      ? [{ type: "toolCall", id: opts.call.id, name: "read", arguments: { path: `./${opts.call.path}` } }]
      : [{ type: "text", text: "ok" }],
  },
});
const result = (id: string, parentId: string, callId: string): PiEntry => ({
  type: "message",
  id,
  parentId,
  timestamp: ts(),
  message: { role: "toolResult", toolCallId: callId, content: [{ type: "text", text: "x" }] },
});
const compaction = (id: string, parentId: string): PiEntry => ({
  type: "compaction",
  id,
  parentId,
  timestamp: ts(),
  summary: "s",
  firstKeptEntryId: parentId,
});

function writeSession(name: string, entries: PiEntry[], parentSession?: string): string {
  const file = join(dir, name);
  const header = {
    type: "session",
    version: 3,
    id: name,
    timestamp: ts(),
    cwd: dir,
    ...(parentSession ? { parentSession } : {}),
  };
  writeFileSync(file, [header, ...entries].map((e) => JSON.stringify(e)).join("\n") + "\n");
  return file;
}

test("activeBranch excludes abandoned /tree branches", () => {
  const entries = [
    user("u1", null, "a"),
    asst("a1", "u1"),
    user("u2", "a1", "abandoned"),
    asst("a2", "u2"),
    user("u3", "a1", "kept"),
    asst("a3", "u3"),
  ];
  assert.deepEqual(
    activeBranch(entries).map((e) => e.id),
    ["u1", "a1", "u3", "a3"],
  );
  assert.deepEqual(
    activeBranch(entries, "a2").map((e) => e.id),
    ["u1", "a1", "u2", "a2"],
  );
});

test("loadPiBranch tolerates bad lines and reports leaf + parentSession", () => {
  const file = writeSession("bad.jsonl", [user("u1", null, "a"), asst("a1", "u1")], "/nope/parent.jsonl");
  writeFileSync(file, "not json\n", { flag: "a" });
  const b = loadPiBranch(file)!;
  assert.equal(b.leafId, "a1");
  assert.equal(b.parentSession, "/nope/parent.jsonl");
  assert.equal(loadPiBranch(join(dir, "missing.jsonl")), undefined);
});

test("listSessionSlices splits on compaction and across parentSession lineage", () => {
  const s1 = writeSession("s1.jsonl", [
    user("u1", null, "subsystem A"),
    asst("a1", "u1", { call: { id: "c1", path: "src/a.ts" } }),
    result("r1", "a1", "c1"),
    asst("a1b", "r1"),
    compaction("k1", "a1b"),
    user("u2", "k1", "subsystem B"),
    asst("a2", "u2", { call: { id: "c2", path: "src/b.ts" } }),
    result("r2", "a2", "c2"),
    asst("a2b", "r2"),
  ]);
  const s2 = writeSession("s2.jsonl", [user("u3", null, "back to A"), asst("a3", "u3", { stop: "aborted" })], s1);

  assert.deepEqual(
    loadPiLineage(s2).map((b) => b.file),
    [s1, s2],
  );
  const slices = listSessionSlices(s2);
  assert.equal(slices.length, 3);
  assert.deepEqual(
    slices.map((s) => s.index),
    [0, 1, 2],
  );
  assert.deepEqual(
    slices.map((s) => [s.start_kind, s.end_kind]),
    [
      ["root", "compaction"],
      ["compaction", "clean_stop"],
      ["root", "aborted"],
    ],
  );
  assert.deepEqual(slices[0].files_touched, ["src/a.ts"]);
  assert.deepEqual(slices[1].files_touched, ["src/b.ts"]);
  assert.equal(slices[0].start_entry_id, "u1");
  assert.equal(slices[0].end_entry_id, "a1b");
  assert.ok(slices[0].est_tokens > 0);
  assert.ok(!slices.some((s) => s.entries.some((e) => e.type === "compaction")));
});

test("loadPiLineage is cycle-safe", () => {
  const a = join(dir, "cyc-a.jsonl");
  const b = writeSession("cyc-b.jsonl", [user("u1", null, "b")], a);
  writeSession("cyc-a.jsonl", [user("u2", null, "a")], b);
  assert.equal(loadPiLineage(b).length, 2);
});

test("stripAbortedTail drops trailing aborted/errored assistant replies only", () => {
  const msgs = [
    { role: "user", content: "x" },
    { role: "assistant", stopReason: "stop", content: [] },
    { role: "assistant", stopReason: "error", content: [] },
    { role: "assistant", stopReason: "aborted", content: [] },
  ];
  assert.deepEqual(
    stripAbortedTail(msgs).map((m) => m.stopReason),
    [undefined, "stop"],
  );
  const clean = msgs.slice(0, 2);
  assert.equal(stripAbortedTail(clean), clean);
});
