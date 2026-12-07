import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { describe, it } from "node:test";

function hasPython(): boolean {
  const probe = spawnSync("python3", ["--version"], { encoding: "utf8" });
  return probe.status === 0;
}

function runPlugin(request: unknown): { status: number; stdout: string; stderr: string } {
  const plugin = new URL("../remember_plugin.py", import.meta.url);
  const child = spawnSync("python3", [plugin.pathname], {
    input: JSON.stringify(request),
    encoding: "utf8",
  });
  return { status: child.status ?? 1, stdout: String(child.stdout ?? ""), stderr: String(child.stderr ?? "") };
}

function graftPayload(end: string, statement: string, authority: "human" | "assistant", paths: string[]): Record<string, unknown> {
  return {
    schema_version: 1,
    coverage_start_id: null,
    coverage_end_id: end,
    has_human_turn: authority === "human",
    git_head: null,
    dirty_files: [],
    producer_model: "test-model",
    topics: ["api"],
    decisions: [],
    pitfalls: [],
    invariants: [{ statement, paths, authority }],
    dead_ends: [],
    key_files: [{ path: "src/api.ts", role: "target" }],
    rolling_state: { goal: "Harden API", completed: [], in_progress: [], open_issues: [], next_step: "Test" },
  };
}

describe("remember_plugin.py round-trip", () => {
  it("emits graft_deltas/graft_items with authority mirror, leads, and checkpoint_hints", () => {
    if (!hasPython()) {
      console.log("SKIP remember-plugin test: python3 not available");
      return;
    }
    const request = {
      schema_version: 1,
      repo: "/repo",
      parent_sessions: { s2: "s1" },
      entries: [
        {
          recording_id: "r1",
          session: "s1",
          entry_id: "c1",
          timestamp: "2026-12-03T00:00:01Z",
          order: 1,
          custom_type: "pi-reel.v1",
          payload: graftPayload("a1", "Never mutate req.body in src/api.ts", "human", ["src/api.ts"]),
          cite: "cite-1",
          ref: "ref-1",
        },
        {
          recording_id: "r1",
          session: "s2",
          entry_id: "c2",
          timestamp: "2026-12-03T00:00:02Z",
          order: 2,
          custom_type: "pi-reel.v1",
          payload: graftPayload("a2", "Assistant guess", "assistant", ["src/other.ts"]),
          cite: "cite-2",
          ref: "ref-2",
        },
        // Canonical primary type ingested alongside the legacy rows above.
        {
          recording_id: "r1",
          session: "s2",
          entry_id: "c3",
          timestamp: "2026-12-03T00:00:03Z",
          order: 3,
          custom_type: "pi-graft.v1",
          payload: graftPayload("a3", "Canonical graft invariant", "human", ["src/graft.ts"]),
          cite: "cite-3",
          ref: "ref-3",
        },
        // Legacy noise must be ignored.
        {
          recording_id: "r1",
          session: "s2",
          entry_id: "cold",
          timestamp: "2026-12-03T00:00:04Z",
          order: 4,
          custom_type: "remember.annotation.v1",
          payload: graftPayload("a4", "Legacy", "human", []),
        },
      ],
    };
    const { status, stdout, stderr } = runPlugin(request);
    assert.equal(status, 0, `plugin failed: ${stderr}`);
    const result = JSON.parse(stdout) as {
      schema_version: number;
      tables: { graft_deltas: { columns: Record<string, string>; rows: unknown[] }; graft_items: { columns: Record<string, string>; rows: Array<Record<string, unknown>> } };
      leads: Array<{ category: string }>;
      checkpoint_hints: { files: string[]; verified_pitfalls: unknown[]; topics: string[] };
    };
    assert.equal(result.schema_version, 1);
    // Two legacy pi-reel.v1 rows plus one canonical pi-graft.v1 row ingested; noise ignored.
    assert.equal(result.tables.graft_deltas.rows.length, 3, "legacy + canonical rows");
    assert.ok(result.tables.graft_items.rows.length >= 3);
    const byText = new Map(result.tables.graft_items.rows.map((r) => [r.text, r]));
    // Human-authority mirror: human invariant stays invariant; assistant demotes to pitfall.
    assert.equal(byText.get("Never mutate req.body in src/api.ts")?.kind, "invariant");
    assert.equal(byText.get("Never mutate req.body in src/api.ts")?.authority, "human");
    const demoted = byText.get("Assistant guess");
    assert.ok(demoted, "assistant invariant present");
    assert.equal(demoted.kind, "pitfall", "non-human invariant downgraded to pitfall");
    assert.equal(byText.get("Canonical graft invariant")?.kind, "invariant", "canonical type ingested");
    assert.ok(result.leads.length >= 2);
    assert.ok(Array.isArray(result.checkpoint_hints.files));
    assert.ok(result.checkpoint_hints.files.length <= 16);
    assert.ok(result.checkpoint_hints.topics.length <= 12);
    assert.ok((result.checkpoint_hints.verified_pitfalls as unknown[]).length <= 8);
  });

  it("keeps an explicit assistant invariant from a human-turn entry (TS cleanAuthority parity)", () => {
    if (!hasPython()) {
      console.log("SKIP remember-plugin test: python3 not available");
      return;
    }
    const payload = { ...graftPayload("a1", "Assistant-labelled rule", "assistant", ["src/x.ts"]), has_human_turn: true };
    const { status, stdout, stderr } = runPlugin({
      schema_version: 1,
      repo: "/repo",
      parent_sessions: {},
      entries: [{
        recording_id: "r1", session: "s1", entry_id: "c1", timestamp: "2026-12-03T00:00:01Z", order: 1,
        custom_type: "pi-graft.v1", payload, cite: "c", ref: "r",
      }],
    });
    assert.equal(status, 0, `plugin failed: ${stderr}`);
    const rows = (JSON.parse(stdout) as { tables: { graft_items: { rows: Array<Record<string, unknown>> } } }).tables.graft_items.rows;
    const row = rows.find((r) => r.text === "Assistant-labelled rule");
    assert.equal(row?.kind, "invariant");
    assert.equal(row?.authority, "assistant");
  });

  it("skips pi-graft/splice-seed watermarks (no duplicate deltas, provenance kept)", () => {
    if (!hasPython()) {
      console.log("SKIP remember-plugin test: python3 not available");
      return;
    }
    const real = graftPayload("a1", "Original rule", "human", ["src/api.ts"]);
    const seed = { ...real, coverage_end_id: "f1", has_human_turn: false, producer_model: "pi-graft/splice-seed" };
    const { status, stdout, stderr } = runPlugin({
      schema_version: 1,
      repo: "/repo",
      parent_sessions: { s2: "s1" },
      entries: [
        { recording_id: "r1", session: "s1", entry_id: "c1", timestamp: "2026-12-03T00:00:01Z", order: 1, custom_type: "pi-graft.v1", payload: real, cite: "cite-1", ref: "ref-1" },
        { recording_id: "r1", session: "s2", entry_id: "seed", timestamp: "2026-12-03T00:00:02Z", order: 2, custom_type: "pi-graft.v1", payload: seed, cite: "cite-seed", ref: "ref-seed" },
      ],
    });
    assert.equal(status, 0, `plugin failed: ${stderr}`);
    const tables = (JSON.parse(stdout) as { tables: { graft_deltas: { rows: unknown[] }; graft_items: { rows: Array<Record<string, unknown>> } } }).tables;
    assert.equal(tables.graft_deltas.rows.length, 1);
    const row = tables.graft_items.rows.find((r) => r.text === "Original rule");
    assert.equal(row?.kind, "invariant");
    assert.equal(row?.session, "s1");
    assert.equal(row?.cite, "cite-1");
  });

  it("rejects wrong protocol versions", () => {
    if (!hasPython()) {
      console.log("SKIP remember-plugin test: python3 not available");
      return;
    }
    const { status } = runPlugin({ schema_version: 999, entries: [], parent_sessions: {} });
    assert.notEqual(status, 0);
  });
});
