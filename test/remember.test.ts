import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { describe, it } from "node:test";
import { fileURLToPath } from "node:url";
import { parseRememberContext } from "../src/remember.ts";
import { PROTOCOL_SCHEMA, reducePluginEntries } from "../src/remember-plugin.ts";
import { ENTRY_CUSTOM_TYPE, SEED_PRODUCER } from "../src/schema.ts";
import { makeGraftData } from "./_helpers.ts";

describe("remember-plugin & remember context bridge", () => {
  it("reduces v2 entries in lineage order, skips seeds/non-v2, and mirrors human-authority + supersession", () => {
    const s1Entry = makeGraftData({
      coverage_end_id: "e1",
      has_human_turn: true,
      topics: ["Cache"],
      decisions: [{ id: "D1", statement: "Use LRU", why: "bounded", status: "active", paths: ["/repo/src/a.ts"] }],
      invariants: [{ statement: "Never block Pi", paths: [".pi/ignored.json"], authority: "human" }],
      key_files: [{ path: "src/a.ts", role: "target" }],
    });
    const seedEntry = makeGraftData({ producer_model: SEED_PRODUCER, coverage_end_id: "syn" });
    const s2Entry = makeGraftData({
      coverage_end_id: "e2",
      has_human_turn: false,
      decisions: [{ id: "D2", statement: "Use LFU", supersedes: "D1", status: "active", paths: ["src/a.ts"] }],
      invariants: [{ statement: "Assistant rule", paths: ["src/a.ts"], authority: "assistant" }],
    });

    const out = reducePluginEntries(
      [
        { session: "s2", custom_type: ENTRY_CUSTOM_TYPE, payload: s2Entry, timestamp: "2026-12-14T02:00:00Z" },
        { session: "s2", custom_type: ENTRY_CUSTOM_TYPE, payload: seedEntry, timestamp: "2026-12-14T01:30:00Z" },
        { session: "s1", custom_type: "pi-graft.v1", payload: s1Entry, timestamp: "2026-12-14T00:00:00Z" },
        { session: "s1", custom_type: ENTRY_CUSTOM_TYPE, payload: s1Entry, timestamp: "2026-12-14T01:00:00Z" },
      ],
      { s2: "s1" },
      "/repo",
    );

    assert.equal(out.tables.graft_deltas.rows.length, 2); // seed + v1 ignored
    const d1 = out.tables.graft_items.rows.find((r) => r.id === "D1");
    assert.equal(d1?.status, "superseded");
    assert.deepEqual(d1?.paths, ["src/a.ts"]);
    assert.ok(out.tables.graft_items.rows.some((r) => r.kind === "pitfall" && r.text === "Assistant rule"));
    assert.deepEqual(out.signals.paths, ["src/a.ts"]);
    assert.deepEqual(out.signals.topics, ["cache"]);
  });

  it("handles stdin/stdout CLI protocol and parses remember ContextPacket v1", () => {
    const pluginPath = fileURLToPath(new URL("../src/remember-plugin.ts", import.meta.url));
    const stdout = execFileSync(process.execPath, ["--experimental-strip-types", "--no-warnings", pluginPath], {
      input: JSON.stringify({ schema_version: PROTOCOL_SCHEMA, entries: [], parent_sessions: {} }),
      encoding: "utf8",
    });
    const parsed = JSON.parse(stdout) as { schema_version: number; leads: unknown[] };
    assert.equal(parsed.schema_version, PROTOCOL_SCHEMA);
    assert.deepEqual(parsed.leads, []);

    const ctx = parseRememberContext(
      JSON.stringify({
        files: [{ path: "./src/a.ts" }, "src/b.ts"],
        pitfalls: [
          { text: "verified pitfall", verified: true },
          { text: "unverified", verified: false },
        ],
      }),
    );
    assert.deepEqual(ctx, { files: ["src/a.ts", "src/b.ts"], verifiedPitfalls: ["verified pitfall"] });
  });

  it("handles v2 entries with summary and critical_tool_calls in reducePluginEntries", () => {
    const entry = makeGraftData({ summary: "rolling note", critical_tool_calls: [{ ref: "e1", why: "trace" }] });
    const out = reducePluginEntries(
      [{ session: "s1", custom_type: ENTRY_CUSTOM_TYPE, payload: entry, timestamp: "2026-12-14T01:00:00Z" }],
      {},
      "/repo",
    );
    assert.equal(out.tables.graft_deltas.rows.length, 1);
  });
});
