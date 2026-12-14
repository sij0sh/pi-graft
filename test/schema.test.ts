import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { describe, it } from "node:test";
import {
  ENTRY_CUSTOM_TYPE,
  ENTRY_SCHEMA_VERSION,
  emptyReduced,
  findLatestEntry,
  type GraftDeltaFields,
  type GraftEntry,
  isGraftEntry,
  mergeGraftFields,
  parseGraftDeltaOutput,
  type ReducedGraft,
  reduceGraftEntries,
  selectForFork,
} from "../src/schema.ts";

function baseEntry(overrides: Partial<GraftEntry> = {}): GraftEntry {
  return {
    schema_version: 2,
    coverage_start_id: null,
    coverage_end_id: "a1",
    has_human_turn: true,
    git_head: null,
    dirty_files: [],
    producer_model: "test-model",
    topics: ["graft"],
    decisions: [],
    pitfalls: [],
    invariants: [],
    dead_ends: [],
    key_files: [],
    critical_context: [],
    modified_files: [],
    verification: [],
    continuation: { goal: "g", approach: "", next_step: "n" },
    rolling_state: { completed: [], in_progress: [], open_issues: [] },
    ...overrides,
  };
}

function delta(overrides: Partial<GraftDeltaFields> = {}): GraftDeltaFields {
  return {
    ...emptyReduced(),
    continuation: { goal: "g", approach: "", next_step: "n" },
    ...overrides,
  };
}

const pitfall = (statement: string, paths: string[] = [], id = "P1") => ({
  id,
  statement,
  status: "active" as const,
  paths,
});

describe("pi-graft.v2 schema validation", () => {
  it("accepts a minimal valid entry and matches the JSON schema file", () => {
    const entry = baseEntry();
    assert.equal(isGraftEntry(entry), true);
    assert.equal(ENTRY_CUSTOM_TYPE, "pi-graft.v2");
    assert.equal(ENTRY_SCHEMA_VERSION, 2);

    const schemaRaw = readFileSync(new URL("../schemas/pi-graft-entry.v2.json", import.meta.url), "utf8");
    const schema = JSON.parse(schemaRaw) as { required: string[]; properties: Record<string, unknown> };
    for (const key of [
      "schema_version",
      "coverage_start_id",
      "coverage_end_id",
      "has_human_turn",
      "topics",
      "decisions",
      "pitfalls",
      "invariants",
      "dead_ends",
      "key_files",
      "critical_context",
      "modified_files",
      "verification",
      "continuation",
      "rolling_state",
    ]) {
      assert.ok(schema.required.includes(key), `schema missing required ${key}`);
    }
    for (const kind of ["decisions", "pitfalls", "invariants", "dead_ends"]) {
      const prop = schema.properties[kind] as { items: { required: string[] } };
      assert.ok(prop.items.required.includes("paths"), `${kind} must require paths`);
    }
    const pitfallItems = (schema.properties.pitfalls as { items: { required: string[] } }).items;
    assert.ok(pitfallItems.required.includes("id"), "pitfalls must require id");
    assert.ok(pitfallItems.required.includes("status"), "pitfalls must require status");
  });

  it("rejects malformed entries (including v1-shaped and id/status-less pitfalls)", () => {
    assert.equal(isGraftEntry(null), false);
    assert.equal(isGraftEntry({}), false);
    assert.equal(isGraftEntry(baseEntry({ schema_version: 1 as unknown as 2 })), false);
    assert.equal(isGraftEntry(baseEntry({ coverage_end_id: "" })), false);
    assert.equal(
      isGraftEntry(baseEntry({ invariants: [{ statement: "x", paths: ["a"] }] as never })),
      false,
      "invariant without authority rejected",
    );
    assert.equal(
      isGraftEntry(baseEntry({ decisions: [{ id: "D1", statement: "s", status: "bogus", paths: [] }] as never })),
      false,
    );
    assert.equal(
      isGraftEntry(baseEntry({ pitfalls: [{ statement: "x", paths: [] }] as never })),
      false,
      "pitfall without id/status rejected",
    );
    assert.equal(
      isGraftEntry({ ...baseEntry(), schema_version: 1, continuation: undefined }),
      false,
      "v1-shaped entry rejected",
    );
  });

  it("rejects non-v2 custom types via findLatestEntry", () => {
    const legacy = {
      type: "custom",
      id: "c-legacy",
      timestamp: "2026-12-03T00:00:00Z",
      customType: "remember.annotation.v1",
      data: baseEntry(),
    };
    const old = {
      type: "custom",
      id: "c-old",
      timestamp: "2026-12-03T00:00:01Z",
      customType: "pi-graft.v1",
      data: baseEntry(),
    };
    const valid = {
      type: "custom",
      id: "c-valid",
      timestamp: "2026-12-03T00:00:02Z",
      customType: ENTRY_CUSTOM_TYPE,
      data: baseEntry({ coverage_end_id: "a9" }),
    };
    const found = findLatestEntry([legacy, old, valid] as never);
    assert.ok(found);
    assert.equal(found.entryId, "c-valid");

    const onlyLegacy = findLatestEntry([legacy, old] as never);
    assert.equal(onlyLegacy, undefined);
  });
});

describe("human-authority lock", () => {
  const assistantRule = { statement: "Assistant claim", paths: [] as string[], authority: "assistant" as const };

  it("demotes assistant invariants to pitfalls without a human turn (fresh)", () => {
    const merged = mergeGraftFields(undefined, delta({ invariants: [assistantRule] }), false);
    assert.equal(merged.invariants.length, 0);
    assert.equal(merged.pitfalls.length, 1);
    assert.equal(merged.pitfalls[0]!.statement, "Assistant claim");
    assert.ok(merged.pitfalls[0]!.id.length > 0, "demoted pitfall gets an id");
  });

  it("keeps assistant invariants when a human turn is present", () => {
    const merged = mergeGraftFields(undefined, delta({ invariants: [assistantRule] }), true);
    assert.equal(merged.invariants.length, 1);
    assert.equal(merged.invariants[0]!.authority, "assistant");
    assert.equal(merged.pitfalls.length, 0);
  });

  it("demotes non-human invariants on the merge path and clamps humans first", () => {
    const prev: ReducedGraft = {
      ...emptyReduced(),
      invariants: [{ statement: "Human rule", paths: [], authority: "human" }],
    };
    const merged = mergeGraftFields(
      prev,
      delta({ invariants: [{ statement: "Sneaky assistant rule", paths: [], authority: "assistant" }] }),
      false,
    );
    assert.ok(!merged.invariants.some((i) => i.statement === "Sneaky assistant rule"));
    assert.ok(merged.pitfalls.some((p) => p.statement === "Sneaky assistant rule"));
    assert.ok(merged.invariants.some((i) => i.statement === "Human rule"));
  });
});

describe("selectForFork latest-status reactivation", () => {
  const paths = ["src/api.ts"];
  const filler = (n: number) =>
    Array.from({ length: n }, (_, i) => ({
      id: `F${i}`,
      statement: `filler ${i}`,
      status: "active" as const,
      paths: [],
    }));

  it("never resurrects a decision superseded before eviction", () => {
    const d1 = { id: "D1", statement: "old way", status: "active" as const, paths };
    const s1 = baseEntry({ decisions: [d1] });
    const s2 = baseEntry({
      decisions: [
        { ...d1, status: "superseded" as const },
        { id: "D2", statement: "new way", status: "active" as const, paths },
      ],
    });
    const s3 = baseEntry({
      decisions: [{ id: "D2", statement: "new way", status: "active" as const, paths }, ...filler(24)],
    });
    const forked = selectForFork([s1, s2, s3], paths);
    assert.equal(
      forked.decisions.some((d) => d.id === "D1"),
      false,
    );
  });

  it("reactivates each evicted item once across many snapshots", () => {
    const old = pitfall("Old pitfall", paths);
    const snaps = [1, 2, 3, 4].map(() => baseEntry({ pitfalls: [old] }));
    const evicted = baseEntry({
      pitfalls: Array.from({ length: 40 }, (_, i) => pitfall(`p${i}`, [], `P${i + 2}`)),
    });
    const forked = selectForFork([...snaps, evicted], paths);
    assert.equal(forked.pitfalls.filter((p) => p.statement === "Old pitfall").length, 1);
  });
});

describe("recover_hints", () => {
  const rs = { completed: [], in_progress: [], open_issues: [] };
  const cont = { goal: "g", approach: "", next_step: "n" };

  it("parses, normalizes and omits empty hints", () => {
    const parsed = parseGraftDeltaOutput(
      JSON.stringify({
        continuation: cont,
        rolling_state: rs,
        recover_hints: {
          paths: ["./src/a.ts", "src/a.ts"],
          topics: ["Billing"],
          queries: ["why did we drop the cache?"],
        },
      }),
    );
    assert.deepEqual(parsed.recover_hints, {
      paths: ["src/a.ts"],
      topics: ["billing"],
      queries: ["why did we drop the cache?"],
    });
    const empty = parseGraftDeltaOutput(
      JSON.stringify({ continuation: cont, rolling_state: rs, recover_hints: { paths: [], topics: [], queries: [] } }),
    );
    assert.equal("recover_hints" in empty, false);
  });

  it("validates as optional and the JSON schema declares it optional", () => {
    assert.equal(isGraftEntry(baseEntry({ recover_hints: { paths: ["a"], topics: [], queries: [] } })), true);
    assert.equal(isGraftEntry({ ...baseEntry(), recover_hints: { paths: "a" } }), false);
    const schema = JSON.parse(readFileSync(new URL("../schemas/pi-graft-entry.v2.json", import.meta.url), "utf8")) as {
      required: string[];
      properties: Record<string, unknown>;
    };
    assert.ok(schema.properties.recover_hints);
    assert.equal(schema.required.includes("recover_hints"), false);
  });

  it("latest record wins; hints are never accumulated", () => {
    const hinted = baseEntry({
      coverage_end_id: "a1",
      recover_hints: { paths: ["src/old.ts"], topics: [], queries: [] },
    });
    const later = baseEntry({ coverage_end_id: "a2" });
    assert.deepEqual(reduceGraftEntries([hinted]).recover_hints?.paths, ["src/old.ts"]);
    assert.equal(reduceGraftEntries([hinted, later]).recover_hints, undefined);
    const merged = mergeGraftFields(
      reduceGraftEntries([hinted]),
      delta({ recover_hints: { paths: ["src/b.ts"], topics: [], queries: [] } }),
      true,
    );
    assert.deepEqual(merged.recover_hints?.paths, ["src/b.ts"]);
  });
});

describe("phase-gate retirement and global pitfall slots", () => {
  const rs = { completed: [], in_progress: [], open_issues: [] };
  const cont = { goal: "g", approach: "", next_step: "n" };

  it("retires an existing decision when re-emitted with status superseded (even without statement)", () => {
    const prev = reduceGraftEntries([
      baseEntry({
        decisions: [{ id: "D1", statement: "Investigate only before patching", status: "active", paths: [] }],
      }),
    ]);
    const parsed = parseGraftDeltaOutput(
      JSON.stringify({
        continuation: cont,
        rolling_state: rs,
        decisions: [
          { id: "D1", status: "superseded" },
          { id: "D99", status: "superseded" },
        ],
      }),
    );
    const merged = mergeGraftFields(prev, parsed, true);
    assert.equal(merged.decisions.length, 1);
    assert.equal(merged.decisions[0]!.id, "D1");
    assert.equal(merged.decisions[0]!.status, "superseded");
    assert.equal(merged.decisions[0]!.statement, "Investigate only before patching");
  });

  it("reserves up to 4 slots for global pitfalls (paths: []) alongside path-scoped pitfalls", () => {
    const prev = reduceGraftEntries([
      baseEntry({
        pitfalls: [pitfall("global oom hazard", [], "P1"), pitfall("global lock quirk", [], "P2")],
      }),
    ]);
    const manyScoped = Array.from({ length: 16 }, (_, i) => pitfall(`scoped-${i}`, [`src/f${i}.ts`], `P${i + 3}`));
    const merged = mergeGraftFields(prev, delta({ pitfalls: manyScoped }), true);
    assert.equal(merged.pitfalls.length, 16);
    assert.ok(merged.pitfalls.some((p) => p.statement === "global oom hazard"));
    assert.ok(merged.pitfalls.some((p) => p.statement === "global lock quirk"));
    assert.ok(merged.pitfalls.some((p) => p.statement === "scoped-15"));
    assert.equal(
      merged.pitfalls.some((p) => p.statement === "scoped-0"),
      false,
    );
  });
});
