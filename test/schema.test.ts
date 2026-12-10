import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { describe, it } from "node:test";
import {
  ENTRY_CUSTOM_TYPE,
  ENTRY_SCHEMA_VERSION,
  findLatestEntry,
  type GraftDeltaFields,
  type GraftEntryV1,
  isGraftEntryV1,
  mergeGraftFields,
  parseGraftDeltaOutput,
  type ReducedGraft,
  reduceGraftEntries,
  selectForFork,
} from "../src/schema.ts";

function baseEntry(overrides: Partial<GraftEntryV1> = {}): GraftEntryV1 {
  return {
    schema_version: 1,
    coverage_start_id: null,
    coverage_end_id: "a1",
    has_human_turn: true,
    git_head: null,
    dirty_files: [],
    producer_model: "test-model",
    topics: ["reel"],
    decisions: [],
    pitfalls: [],
    invariants: [],
    dead_ends: [],
    key_files: [],
    rolling_state: {
      goal: "g",
      completed: [],
      in_progress: [],
      open_issues: [],
      next_step: "n",
    },
    ...overrides,
  };
}

function delta(overrides: Partial<GraftDeltaFields> = {}): GraftDeltaFields {
  return {
    topics: [],
    decisions: [],
    pitfalls: [],
    invariants: [],
    dead_ends: [],
    key_files: [],
    rolling_state: {
      goal: "g",
      completed: [],
      in_progress: [],
      open_issues: [],
      next_step: "n",
    },
    ...overrides,
  };
}

describe("pi-graft.v1 schema validation (legacy read)", () => {
  it("accepts a minimal valid entry and matches the JSON schema file", () => {
    const entry = baseEntry();
    assert.equal(isGraftEntryV1(entry), true);

    const schemaRaw = readFileSync(new URL("../schemas/pi-graft-entry.v1.json", import.meta.url), "utf8");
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
      "rolling_state",
    ]) {
      assert.ok(schema.required.includes(key), `schema missing required ${key}`);
    }
    // Uniform paths[] present on every semantic kind.
    for (const kind of ["decisions", "pitfalls", "invariants", "dead_ends"]) {
      const prop = schema.properties[kind] as { items: { required: string[] } };
      assert.ok(prop.items.required.includes("paths"), `${kind} must require paths`);
    }
  });

  it("rejects malformed entries", () => {
    assert.equal(isGraftEntryV1(null), false);
    assert.equal(isGraftEntryV1({}), false);
    assert.equal(isGraftEntryV1(baseEntry({ schema_version: 2 as unknown as 1 })), false);
    assert.equal(isGraftEntryV1(baseEntry({ coverage_end_id: "" })), false);
    assert.equal(
      isGraftEntryV1(baseEntry({ invariants: [{ statement: "x", paths: ["a"] }] as never })),
      false,
      "invariant without authority rejected",
    );
    assert.equal(
      isGraftEntryV1(baseEntry({ decisions: [{ id: "D1", statement: "s", status: "bogus", paths: [] }] as never })),
      false,
    );
  });

  it("rejects legacy custom types via findLatestEntry", () => {
    const legacy = {
      type: "custom",
      id: "c-legacy",
      timestamp: "2026-12-03T00:00:00Z",
      customType: "remember.annotation.v1",
      data: baseEntry(),
    };
    const deltaLegacy = {
      type: "custom",
      id: "c-delta",
      timestamp: "2026-12-03T00:00:01Z",
      customType: "pi-ledger.delta.v1",
      data: baseEntry(),
    };
    const valid = {
      type: "custom",
      id: "c-valid",
      timestamp: "2026-12-03T00:00:02Z",
      customType: ENTRY_CUSTOM_TYPE,
      data: baseEntry({ coverage_end_id: "a9" }),
    };
    const found = findLatestEntry([legacy, deltaLegacy, valid] as never);
    assert.ok(found);
    assert.equal(found.entryId, "c-valid");

    const onlyLegacy = findLatestEntry([legacy, deltaLegacy] as never);
    assert.equal(onlyLegacy, undefined);
  });
});

describe("human-authority lock", () => {
  it("demotes assistant invariants to pitfalls without a human turn (fresh)", () => {
    const merged = mergeGraftFields(undefined, delta({ invariants: ["Assistant claim"] }), false);
    assert.equal(merged.invariants.length, 0);
    assert.equal(merged.pitfalls.length, 1);
    assert.equal(merged.pitfalls[0]!.statement, "Assistant claim");
  });

  it("keeps assistant invariants when a human turn is present", () => {
    const merged = mergeGraftFields(undefined, delta({ invariants: ["Assistant claim"] }), true);
    assert.equal(merged.invariants.length, 1);
    assert.equal(merged.invariants[0]!.authority, "human");
    assert.equal(merged.pitfalls.length, 0);
  });

  it("demotes non-human invariants on the merge path and clamps humans first", () => {
    const prev: ReducedGraft = {
      topics: [],
      decisions: [],
      pitfalls: [],
      invariants: [{ statement: "Human rule", paths: [], authority: "human" }],
      dead_ends: [],
      key_files: [],
      rolling_state: { goal: "", completed: [], in_progress: [], open_issues: [], next_step: "" },
    } as never;
    const merged = mergeGraftFields(
      prev,
      delta({
        invariants: [{ statement: "Sneaky assistant rule", paths: [], authority: "assistant" }],
      }),
      false,
    );
    assert.ok(!merged.invariants.some((i) => i.statement === "Sneaky assistant rule"));
    assert.ok(merged.pitfalls.some((p) => p.statement === "Sneaky assistant rule"));
    assert.ok(merged.invariants.some((i) => i.statement === "Human rule"));
  });
});

describe("uniform paths + selectForFork reactivation", () => {
  it("reactivates evicted items when working paths overlap", () => {
    const mk = (n: number, paths: string[]): GraftEntryV1 =>
      baseEntry({
        coverage_end_id: `a${n}`,
        topics: [`topic-${n}`],
        decisions: n === 1 ? [{ id: "D-old", statement: "Old decision", status: "active", paths }] : [],
        pitfalls: n === 1 ? [{ statement: "Old pitfall", paths }] : [],
        has_human_turn: true,
      });
    // Lineage where the old entry's items would be evicted from a reduced
    // snapshot but share paths with current work.
    const lineage = [mk(1, ["src/api.ts"]), mk(2, ["other.ts"])];
    const reduced = reduceGraftEntries(lineage);
    void reduced;
    const reactivated = selectForFork(lineage, ["src/api.ts"]);
    assert.ok(reactivated.decisions.some((d) => d.id === "D-old"));
    assert.ok(reactivated.pitfalls.some((p) => p.statement === "Old pitfall"));
    const cold = selectForFork(lineage, ["unrelated/file.ts"]);
    // v2: nothing is path-filtered; working paths only order/reactivate.
    assert.ok(cold.decisions.some((d) => d.id === "D-old"));
    assert.ok(cold.pitfalls.some((p) => p.statement === "Old pitfall"));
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
        { ...d1, status: "superseded" },
        { id: "D2", statement: "new way", status: "active", paths },
      ],
    });
    // s3 evicts D1 past MAX_DECISIONS (24).
    const s3 = baseEntry({ decisions: [{ id: "D2", statement: "new way", status: "active", paths }, ...filler(24)] });
    const forked = selectForFork([s1, s2, s3], paths);
    assert.equal(
      forked.decisions.some((d) => d.id === "D1"),
      false,
    );
  });

  it("reactivates each evicted item once across many snapshots", () => {
    const old = { statement: "Old pitfall", paths };
    const snaps = [1, 2, 3, 4].map(() => baseEntry({ pitfalls: [old] }));
    const evicted = baseEntry({ pitfalls: Array.from({ length: 40 }, (_, i) => ({ statement: `p${i}`, paths: [] })) });
    const forked = selectForFork([...snaps, evicted], paths);
    assert.equal(forked.pitfalls.filter((p) => p.statement === "Old pitfall").length, 1);
  });
});

describe("recover_hints", () => {
  const rs = { goal: "g", completed: [], in_progress: [], open_issues: [], next_step: "n" };

  it("parses, normalizes and omits empty hints", () => {
    const parsed = parseGraftDeltaOutput(
      JSON.stringify({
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
      JSON.stringify({ rolling_state: rs, recover_hints: { paths: [], topics: [], queries: [] } }),
    );
    assert.equal("recover_hints" in empty, false);
  });

  it("validates as optional and the JSON schema declares it optional", () => {
    assert.equal(isGraftEntryV1(baseEntry({ recover_hints: { paths: ["a"], topics: [], queries: [] } })), true);
    assert.equal(isGraftEntryV1({ ...baseEntry(), recover_hints: { paths: "a" } }), false);
    const schema = JSON.parse(readFileSync(new URL("../schemas/pi-graft-entry.v1.json", import.meta.url), "utf8")) as {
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
  const rs = { goal: "g", completed: [], in_progress: [], open_issues: [], next_step: "n" };

  it("retires an existing decision when re-emitted with status superseded (even without statement)", () => {
    const prev = reduceGraftEntries([
      baseEntry({
        decisions: [{ id: "D1", statement: "Investigate only before patching", status: "active", paths: [] }],
      }),
    ]);
    const parsed = parseGraftDeltaOutput(
      JSON.stringify({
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
        pitfalls: [
          { statement: "global oom hazard", paths: [] },
          { statement: "global lock quirk", paths: [] },
        ],
      }),
    ]);
    const manyScoped = Array.from({ length: 16 }, (_, i) => ({
      statement: `scoped-${i}`,
      paths: [`src/f${i}.ts`],
    }));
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
