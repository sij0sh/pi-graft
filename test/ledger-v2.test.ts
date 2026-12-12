import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, it } from "node:test";
import type { AssistantMessage, Context } from "@earendil-works/pi-ai";
import type { SessionEntry } from "@earendil-works/pi-coding-agent";
import { nativeSummaryReason } from "../src/assemble.ts";
import { LineageHistory, runCheckpointBuilder } from "../src/builder.ts";
import { defaultConfig, loadConfig } from "../src/config.ts";
import { isTruncatedReply } from "../src/extract.ts";
import { clipSummary, nativeSummaryInput, stripDecisionIds, survivingTailDropCount } from "../src/native-summary.ts";
import { loadPiLineage } from "../src/pi-session.ts";
import { renderCheckpoint } from "../src/render.ts";
import {
  applyRefRules,
  buildRefIndex,
  ENTRY_CUSTOM_TYPE,
  ENTRY_SCHEMA_VERSION,
  emptyReduced,
  findNonCausalPitfalls,
  type GraftDeltaFields,
  type GraftEntry,
  isGraftEntry,
  looksTruncatedJson,
  MAX_DECISIONS,
  MAX_PITFALLS,
  mergeGraftFields,
  parseGraftDelta,
  parseGraftDeltaOutput,
  reduceGraftEntries,
  selectForFork,
  toGraftEntry,
} from "../src/schema.ts";

function v2(overrides: Partial<GraftEntry> = {}): GraftEntry {
  return {
    schema_version: 2,
    coverage_start_id: null,
    coverage_end_id: "a1",
    has_human_turn: true,
    git_head: null,
    dirty_files: [],
    producer_model: "test/model",
    ...emptyReduced(),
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
    rolling_state: { completed: [], in_progress: [], open_issues: [] },
    continuation: { goal: "g", approach: "", next_step: "n" },
    ...overrides,
  };
}

const branchEntries = [
  { id: "u1", type: "message", message: { role: "user" } },
  { id: "a1", type: "message", message: { role: "assistant" } },
  { id: "t1", type: "message", message: { role: "toolResult", toolCallId: "call_npm" } },
];

describe("pi-graft.v2 wire format", () => {
  it("writes v2, matches the JSON schema file, upgrades v1 on read", () => {
    assert.equal(ENTRY_CUSTOM_TYPE, "pi-graft.v2");
    assert.equal(ENTRY_SCHEMA_VERSION, 2);
    assert.equal(isGraftEntry(v2()), true);
    const schema = JSON.parse(readFileSync(new URL("../schemas/pi-graft-entry.v2.json", import.meta.url), "utf8"));
    for (const key of ["critical_context", "modified_files", "verification", "continuation", "rolling_state"]) {
      assert.ok(schema.required.includes(key), key);
    }
    assert.equal(schema.properties.schema_version.const, 2);
    assert.ok(schema.properties.decisions.items.properties.why);

    const v1 = {
      ...v2(),
      schema_version: 1,
      rolling_state: { goal: "old goal", completed: ["c"], in_progress: [], open_issues: [], next_step: "old next" },
    } as Record<string, unknown>;
    for (const k of ["critical_context", "modified_files", "verification", "continuation"]) delete v1[k];
    const up = toGraftEntry(v1);
    assert.ok(up);
    assert.equal(up.schema_version, 2);
    assert.deepEqual(up.continuation, { goal: "old goal", approach: "", next_step: "old next" });
    assert.deepEqual(up.rolling_state, { completed: ["c"], in_progress: [], open_issues: [] });
    assert.deepEqual(up.verification, []);
  });

  it("parses v2 fields and accepts v1-shaped output", () => {
    const d = parseGraftDeltaOutput(
      JSON.stringify({
        continuation: { goal: "ship", approach: "bisect", next_step: "push" },
        rolling_state: { completed: [], in_progress: [], open_issues: [] },
        decisions: [
          { id: "D3", statement: "keep normalizer", why: "b1c4698 is the durable fix", status: "active", paths: [] },
        ],
        critical_context: [{ text: "3 shutdown workers raced on 95be5410", refs: [] }],
        verification: [{ text: "suite", status: "verified", command: "npm test", result: "62/62", refs: ["call_npm"] }],
        modified_files: [{ path: "./src/historic.ts", change: "in-file ancestry check", refs: [] }],
      }),
    );
    assert.equal(d.decisions[0]!.why, "b1c4698 is the durable fix");
    assert.equal(d.modified_files![0]!.path, "src/historic.ts");
    assert.equal(d.continuation!.approach, "bisect");
    const legacy = parseGraftDeltaOutput(
      JSON.stringify({ rolling_state: { goal: "g1", next_step: "n1", completed: [] } }),
    );
    assert.deepEqual(legacy.continuation, { goal: "g1", approach: "", next_step: "n1" });
  });
});

describe("evidence refs (code rules)", () => {
  const index = buildRefIndex(branchEntries);

  it("canonicalizes tool call ids and keeps verified with a toolResult ref", () => {
    const { delta: out, report } = applyRefRules(
      delta({
        verification: [{ text: "suite", status: "verified", command: "npm test", result: "62/62", refs: ["call_npm"] }],
      }),
      index,
    );
    assert.deepEqual(out.verification![0]!.refs, ["t1"]);
    assert.equal(out.verification![0]!.status, "verified");
    assert.deepEqual(report, { rejected: 0, downgraded: 0 });
  });

  it("downgrades verified without a toolResult ref and rejects unknown refs", () => {
    const { delta: out, report } = applyRefRules(
      delta({
        verification: [
          { text: "claimed", status: "verified", refs: ["a1"] },
          { text: "ghost", status: "verified", refs: ["nope"] },
        ],
        critical_context: [
          { text: "invented", refs: ["missing"] },
          { text: "real", refs: ["u1"] },
        ],
        decisions: [{ id: "D1", statement: "s", status: "active", paths: [], evidence_refs: ["bogus"] }],
      }),
      index,
    );
    assert.deepEqual(
      out.verification!.map((v) => [v.text, v.status]),
      [["claimed", "unverified"]],
    );
    assert.deepEqual(
      out.critical_context!.map((c) => c.text),
      ["real"],
    );
    assert.equal(out.decisions.length, 0);
    assert.deepEqual(report, { rejected: 3, downgraded: 1 });
  });

  it("without an index: refs kept, verified always downgraded", () => {
    const { delta: out } = applyRefRules(
      delta({ verification: [{ text: "x", status: "verified", refs: ["call_npm"] }] }),
      undefined,
    );
    assert.equal(out.verification![0]!.status, "unverified");
  });
});

describe("merge (v2)", () => {
  it("keeps decision ids stable: a reused id for a new statement gets a fresh id", () => {
    const first = mergeGraftFields(
      undefined,
      delta({ decisions: [{ id: "D1", statement: "A", status: "active", paths: [] }] }),
      true,
    );
    const next = mergeGraftFields(
      first,
      delta({ decisions: [{ id: "D1", statement: "B", status: "active", paths: [], why: "w" }] }),
      true,
    );
    assert.deepEqual(
      next.decisions.map((d) => [d.id, d.statement]),
      [
        ["D1", "A"],
        ["D2", "B"],
      ],
    );
    const retired = mergeGraftFields(
      next,
      delta({ decisions: [{ id: "D1", statement: "", status: "superseded", paths: [] }] }),
      true,
    );
    assert.equal(retired.decisions.find((d) => d.id === "D1")!.status, "superseded");
  });

  it("verification re-runs replace by command; modified files update by path", () => {
    const a = mergeGraftFields(
      undefined,
      delta({
        verification: [{ text: "tests", status: "unverified", command: "npm test", result: "3 failing", refs: [] }],
        modified_files: [{ path: "src/a.ts", change: "v1", refs: [] }],
      }),
      true,
    );
    const b = mergeGraftFields(
      a,
      delta({
        verification: [{ text: "tests", status: "verified", command: "npm test", result: "62/62", refs: ["t1"] }],
        modified_files: [{ path: "src/a.ts", change: "v2", refs: ["t1"] }],
      }),
      true,
    );
    assert.equal(b.verification.length, 1);
    assert.equal(b.verification[0]!.result, "62/62");
    assert.deepEqual(b.modified_files, [{ path: "src/a.ts", change: "v2", refs: ["t1"] }]);
    assert.equal(b.continuation.goal, "g");
  });

  it("selectForFork path-filters nothing (off-scope pitfalls kept)", () => {
    const lineage = [
      v2({
        decisions: [{ id: "D3", statement: "treat b1c4698 as durable", status: "active", paths: ["src/other.ts"] }],
        pitfalls: [{ statement: "scoped pitfall", paths: ["src/other.ts"] }],
        invariants: [{ statement: "inv", paths: ["src/other.ts"], authority: "human" }],
        dead_ends: [{ approach: "x", reason: "y", paths: ["src/other.ts"] }],
        critical_context: [{ text: "20% threshold", refs: [] }],
      }),
    ];
    const view = selectForFork(lineage, ["src/current.ts"]);
    assert.equal(view.decisions.length, 1);
    assert.equal(view.invariants.length, 1);
    assert.equal(view.dead_ends.length, 1);
    assert.equal(view.critical_context.length, 1);
    assert.equal(view.pitfalls.length, 1);
  });

  it("selectForFork: in-scope pitfalls win the cap over off-scope", () => {
    const off = Array.from({ length: MAX_PITFALLS }, (_, i) => ({ statement: `off ${i}`, paths: ["src/other.ts"] }));
    const lineage = [v2({ pitfalls: [{ statement: "20% shutdown threshold", paths: ["src/current.ts"] }, ...off] })];
    const view = selectForFork(lineage, ["src/current.ts"]);
    assert.equal(view.pitfalls.length, MAX_PITFALLS);
    assert.ok(view.pitfalls.some((p) => p.statement === "20% shutdown threshold"));
  });

  it("selectForFork: off-scope threshold pitfalls rank with in-scope", () => {
    // Reactivated in-scope pitfall pushes the view past the cap; the
    // threshold pitfall (off-scope path) must survive, plain off-scope drops.
    const th = { statement: "Closing above the 20% splice threshold creates another fork", paths: ["src/config.ts"] };
    const cur = Array.from({ length: MAX_PITFALLS - 2 }, (_, i) => ({
      statement: `cur ${i}`,
      paths: ["src/current.ts"],
    }));
    const lineage = [
      v2({ pitfalls: [{ statement: "old cur", paths: ["src/current.ts"] }] }),
      v2({ pitfalls: [th, { statement: "off", paths: ["src/other.ts"] }, ...cur] }),
    ];
    const view = selectForFork(lineage, ["src/current.ts"]);
    assert.ok(view.pitfalls.some((p) => p.statement === "old cur"));
    assert.ok(view.pitfalls.some((p) => p.statement === th.statement));
    assert.ok(!view.pitfalls.some((p) => p.statement === "off"));
  });

  it("selectForFork keeps retired ids (rendered as one-liners), active win the cap", () => {
    const lineage = [
      v2({
        decisions: [
          { id: "D1", statement: "old plan", status: "superseded", paths: [] },
          { id: "D2", statement: "dropped idea", status: "rejected", paths: [] },
          { id: "D4", statement: "new plan", why: "W", status: "active", supersedes: "D1", paths: [] },
        ],
      }),
    ];
    for (const paths of [[], ["src/x.ts"]]) {
      const view = selectForFork(lineage, paths);
      assert.deepEqual(
        view.decisions.map((d) => d.id),
        ["D1", "D2", "D4"],
      );
      const text = renderCheckpoint(view, "fork", {});
      assert.match(text, /D4: new plan \(why: W\)/);
      assert.match(text, /D1 \(superseded by D4\): old plan/);
      assert.match(text, /D2 \(rejected\): dropped idea/);
    }
    const many = Array.from({ length: MAX_DECISIONS }, (_, i) => ({
      id: `D${i + 10}`,
      statement: `s${i}`,
      status: "active" as const,
      paths: [],
    }));
    const full = selectForFork(
      [v2({ decisions: [{ id: "D1", statement: "old", status: "superseded", paths: [] }, ...many] })],
      [],
    );
    assert.equal(full.decisions.length, MAX_DECISIONS);
    assert.ok(full.decisions.every((d) => d.status === "active"));
  });

  it("pitfall ids are stable, support supersession, and stay excluded from fork/render once superseded", () => {
    const first = mergeGraftFields(
      undefined,
      delta({
        pitfalls: [{ id: "P1", statement: "Context is at 24%, above 20% threshold", paths: ["src/config.ts"] }],
      }),
      true,
    );
    assert.equal(first.pitfalls[0]!.id, "P1");
    assert.equal(first.pitfalls[0]!.status, "active");

    // Reusing P1 for a different active pitfall allocates P2 instead of overwriting.
    const collided = mergeGraftFields(
      first,
      delta({
        pitfalls: [
          {
            id: "P1",
            trigger: "closing session while context > 20%",
            consequence: "triggers another splice",
            statement: "closing session while context > 20% → triggers another splice",
            supersedes: "P1",
            paths: ["src/config.ts"],
          },
        ],
      }),
      true,
    );
    const p1 = collided.pitfalls.find((p) => p.id === "P1")!;
    const p2 = collided.pitfalls.find((p) => p.id === "P2")!;
    assert.equal(p1.status, "superseded");
    assert.equal(p2.status, "active");
    assert.equal(p2.supersedes, "P1");

    // selectForFork omits superseded pitfalls and never resurrects them from older snapshots.
    const lineage = [v2({ pitfalls: first.pitfalls }), v2({ pitfalls: collided.pitfalls })];
    for (const working of [[], ["src/config.ts"]]) {
      const view = selectForFork(lineage, working);
      assert.deepEqual(
        view.pitfalls.map((p) => p.id),
        ["P2"],
      );
      const rendered = renderCheckpoint(view, "fork", {});
      assert.ok(!rendered.includes("Context is at 24%"));
      assert.ok(rendered.includes("triggers another splice"));
    }

    // Retirement stub supersedes by id without needing a statement.
    const retired = mergeGraftFields(
      collided,
      parseGraftDelta({
        continuation: { goal: "g", approach: "", next_step: "" },
        rolling_state: { completed: [], in_progress: [], open_issues: [] },
        pitfalls: [{ id: "P2", status: "superseded", paths: [] }],
      }),
      true,
    );
    assert.equal(retired.pitfalls.find((p) => p.id === "P2")!.status, "superseded");
  });

  it("parseGraftDelta synthesizes statement from trigger + consequence and findNonCausalPitfalls rejects bare facts", () => {
    const parsed = parseGraftDelta({
      continuation: { goal: "g", approach: "", next_step: "" },
      rolling_state: { completed: [], in_progress: [], open_issues: [] },
      pitfalls: [
        {
          id: "P1",
          trigger: "closing session while context > 20%",
          consequence: "triggers another splice",
          paths: ["src/config.ts"],
        },
        {
          id: "P2",
          statement: "Context is at 24%, above the 20% idle splice threshold",
          paths: ["src/config.ts"],
        },
        {
          id: "P3",
          statement: "Closing while context > 20% would attempt another splice",
          paths: ["src/config.ts"],
        },
        {
          id: "P4",
          status: "superseded",
          paths: [],
        },
      ],
    });
    assert.equal(parsed.pitfalls[0]!.statement, "closing session while context > 20% → triggers another splice");
    const issues = findNonCausalPitfalls(parsed);
    assert.deepEqual(
      issues.map((i) => i.id),
      ["P2"],
    );
  });
});

describe("renderCheckpoint", () => {
  const reduced = reduceGraftEntries([
    v2({
      continuation: { goal: "G", approach: "AP", next_step: "NX" },
      critical_context: [{ text: "CC", refs: [] }],
      decisions: [{ id: "D3", statement: "DEC", why: "WHY", status: "active", paths: [] }],
      dead_ends: [{ approach: "DE", reason: "R", paths: [] }],
      verification: [{ text: "suite", status: "verified", command: "npm test", result: "62/62", refs: ["t1"] }],
      modified_files: [{ path: "src/historic.ts", change: "CH", refs: [] }],
      rolling_state: { completed: [], in_progress: [], open_issues: ["OI"] },
      invariants: [{ statement: "INV", paths: [], authority: "human" }],
      pitfalls: [{ statement: "PIT", paths: [] }],
    }),
  ]);

  it("fork mode follows the canonical section order", () => {
    const text = renderCheckpoint(reduced, "fork", { earlierContext: "EARLY" });
    const order = [
      "G",
      "Approach: AP",
      "Next step: NX",
      "Earlier context:\nEARLY",
      "Critical context:",
      "D3: DEC (why: WHY)",
      "Abandoned",
      "[verified] `npm test` → 62/62",
      "src/historic.ts — CH",
      "Open issues",
      "Invariants:",
      "Pitfalls:",
    ];
    let at = -1;
    for (const marker of order) {
      const i = text.indexOf(marker);
      assert.ok(i > at, `${marker} out of order`);
      at = i;
    }
    assert.ok(!text.includes("#"), "fork mode is plain");
  });

  it("compact mode uses headings and adds key files / file ops", () => {
    const text = renderCheckpoint(reduced, "compact", { fileOps: { edited: ["src/x.ts"] } });
    assert.match(text, /^# Session state/);
    assert.match(text, /## Verification\n- \[verified\]/);
    assert.match(text, /## Files touched in compacted span\n- Edited: src\/x\.ts/);
  });
});

describe("native summary (brief step 1)", () => {
  it("reason by mode and ledger state", () => {
    const fresh = { entries: 2, empty: false, uncoveredRounds: 1, hasLegacyEntry: false };
    assert.equal(nativeSummaryReason("off", { entries: 0, empty: true, uncoveredRounds: 0 }, 8), undefined);
    assert.equal(nativeSummaryReason("fallback", fresh, 8), undefined);
    assert.equal(nativeSummaryReason("fallback", { ...fresh, entries: 0 }, 8), "empty_ledger");
    assert.equal(nativeSummaryReason("fallback", { ...fresh, hasLegacyEntry: true }, 8), "legacy_ledger");
    assert.equal(nativeSummaryReason("fallback", { ...fresh, uncoveredRounds: 9 }, 8), "stale_ledger");
    assert.equal(nativeSummaryReason("always", fresh, 8), "always");
  });

  it("survivingTailDropCount drops only post-trim real messages, ignoring bridge/closing synthetics", () => {
    const raw = [
      { role: "user", timestamp: 1, content: [{ type: "text", text: "turn 1" }] },
      { role: "assistant", timestamp: 2, content: [{ type: "text", text: "step 1" }] },
      { role: "toolResult", toolCallId: "c1", timestamp: 3, content: [{ type: "text", text: "res 1" }] },
      { role: "assistant", timestamp: 4, content: [{ type: "text", text: "step 2" }] },
      { role: "toolResult", toolCallId: "c2", timestamp: 5, content: [{ type: "text", text: "res 2" }] },
      { role: "assistant", timestamp: 6, content: [{ type: "text", text: "done" }] },
    ];
    assert.equal(survivingTailDropCount(raw, []), 0);
    // Single-round overflow: bridgeUser shares timestamp 4 with step 2, followed by step 2..done
    const trimmed = [
      { role: "user", timestamp: 4, content: [{ type: "text", text: "[Earlier in this turn: turn 1]" }] },
      { role: "assistant", timestamp: 4, content: [{ type: "text", text: "step 2" }] },
      { role: "toolResult", toolCallId: "c2", timestamp: 5, content: [{ type: "text", text: "res 2" }] },
      { role: "assistant", timestamp: 6, content: [{ type: "text", text: "done" }] },
      { role: "assistant", timestamp: 7, content: [{ type: "text", text: "Continuing." }] },
    ];
    assert.equal(survivingTailDropCount(raw, trimmed), 3);
    // Duplicate-timestamp fixture: bridgeUser still does not false-match real user turn 1
    const sameTsRaw = raw.map((m) => ({ ...m, timestamp: 1 }));
    const sameTsTrimmed = trimmed.map((m) => ({ ...m, timestamp: 1 }));
    assert.equal(survivingTailDropCount(sameTsRaw, sameTsTrimmed), 3);
  });

  it("input starts after the latest compaction and drops the verbatim tail", () => {
    const m = (id: string, role: string) =>
      ({ type: "message", id, message: { role, content: id } }) as unknown as SessionEntry;
    const branch = [
      m("u0", "user"),
      m("a0", "assistant"),
      { type: "compaction", id: "c1", summary: "PREV", firstKeptEntryId: "a0" } as unknown as SessionEntry,
      m("u1", "user"),
      m("a1", "assistant"),
      m("u2", "user"),
      m("a2", "assistant"),
    ];
    const out = nativeSummaryInput(branch, 2);
    assert.equal(out.previousSummary, "PREV");
    assert.deepEqual(
      (out.messages as Array<{ content: string }>).map((x) => x.content),
      ["a0", "u1", "a1"],
    );
  });

  it("promotes a forked session's opening brief to previousSummary and skips synthetic orientation reads", () => {
    const m = (id: string, role: string, content: unknown) =>
      ({ type: "message", id, message: { role, content } }) as unknown as SessionEntry;
    const seed = {
      type: "custom",
      id: "seed1",
      customType: ENTRY_CUSTOM_TYPE,
      data: v2({ coverage_end_id: "a_tail", producer_model: "pi-graft/splice-seed", has_human_turn: false }),
    } as unknown as SessionEntry;
    const branch = [
      m("u0", "user", [{ type: "text", text: "Opening brief: 20% shutdown threshold unsafe" }]),
      m("a_orient", "assistant", [{ type: "text", text: "reading files" }]),
      m("t_orient", "toolResult", [{ type: "text", text: "huge file contents" }]),
      m("a_close", "assistant", [{ type: "text", text: "Context refreshed from session lineage." }]),
      m("u_tail", "user", "spliced tail question"),
      m("a_tail", "assistant", "spliced tail answer"),
      seed,
      m("u_live1", "user", "live turn 1"),
      m("a_live1", "assistant", "live answer 1"),
      m("u_live2", "user", "surviving tail"),
      m("a_live2", "assistant", "surviving answer"),
    ];
    const out = nativeSummaryInput(branch, 2);
    assert.equal(out.previousSummary, "Opening brief: 20% shutdown threshold unsafe");
    assert.deepEqual(
      (out.messages as Array<{ content: unknown }>).map((x) => x.content),
      ["spliced tail question", "spliced tail answer", "live turn 1", "live answer 1"],
    );

    // If dropTail covers all post-prefix messages, fall back instead of emitting empty messages
    const allDropped = nativeSummaryInput(branch, 6);
    assert.equal(allDropped.previousSummary, undefined);
    assert.equal(allDropped.messages.length, 4);

    // A later compaction still wins over the fork opening brief
    const compacted = [
      ...branch,
      {
        type: "compaction",
        id: "c2",
        summary: "COMPACT_SUMMARY",
        firstKeptEntryId: "u_live1",
      } as unknown as SessionEntry,
      m("u_live3", "user", "after compact"),
      m("a_live3", "assistant", "after compact answer"),
    ];
    const outCompacted = nativeSummaryInput(compacted, 2);
    assert.equal(outCompacted.previousSummary, "COMPACT_SUMMARY");
    assert.deepEqual(
      (outCompacted.messages as Array<{ content: unknown }>).map((x) => x.content),
      ["live turn 1", "live answer 1", "surviving tail", "surviving answer"],
    );
  });

  it("clips to the token budget on a line boundary", () => {
    const long = Array.from({ length: 400 }, (_, i) => `line ${i}`).join("\n");
    const out = clipSummary(long, 100);
    assert.equal(out.clipped, true);
    assert.ok(out.text.length <= 402);
    assert.ok(out.text.endsWith("…"));
  });

  it("strips summarizer-invented decision ids (ledger owns D#)", () => {
    const text = [
      "## Key Decisions",
      "- **D4** (new): Repair, don't discard, a corrupt fork.",
      "- D4: Do not close the active fork (20% threshold).",
      "1. **D2**: Keep the normalizer.",
      "- See D4 in the ledger; D4 stays mid-line.",
    ].join("\n");
    assert.equal(
      stripDecisionIds(text),
      [
        "## Key Decisions",
        "- Repair, don't discard, a corrupt fork.",
        "- Do not close the active fork (20% threshold).",
        "1. Keep the normalizer.",
        "- See D4 in the ledger; D4 stays mid-line.",
      ].join("\n"),
    );
  });

  it("strips bold-wrapped, heading, en-dash, parenthetical and dotted labels", () => {
    const text = [
      "- **D4: Repair the fork**",
      "### D4: Closing policy",
      "- D4 – en dash text",
      "- **D4** (revised): revised text",
      "- D4. dotted text",
      "- D4.1 stays",
      "- see D4 here",
    ].join("\n");
    assert.equal(
      stripDecisionIds(text),
      [
        "- **Repair the fork**",
        "### Closing policy",
        "- en dash text",
        "- revised text",
        "- dotted text",
        "- D4.1 stays",
        "- see D4 here",
      ].join("\n"),
    );
  });
});

describe("truncation detection", () => {
  const model = { maxTokens: 8192, provider: "p", id: "m" } as never;
  const reply = (text: string, output: number, stopReason = "stop") =>
    ({
      role: "assistant",
      content: [{ type: "text", text }],
      usage: { output },
      stopReason,
    }) as unknown as AssistantMessage;

  it("flags provider clamps that still report stop", () => {
    assert.equal(looksTruncatedJson('{"a": [1, 2, {"b": "x'), true);
    assert.equal(looksTruncatedJson('{"a": "}"}'), false);
    assert.equal(isTruncatedReply(reply('{"topics": ["a"', 4096), 6144, model), true, "4096 clamp below 6144 budget");
    assert.equal(isTruncatedReply(reply("{}", 6144), 6144, model), true, "output at cap");
    assert.equal(isTruncatedReply(reply("{}", 100, "length"), 6144, model), true);
    assert.equal(isTruncatedReply(reply('{"ok": true}', 100), 6144, model), false);
  });
});

describe("config: brief", () => {
  it("defaults and env override", async () => {
    assert.deepEqual(defaultConfig().brief, { nativeSummary: "fallback", nativeSummaryMaxTokens: 2000 });
    assert.equal(defaultConfig().splice.compactTakeover, "ledger");
    assert.equal(defaultConfig().extract.workerBuilder, true);
    process.env.PI_GRAFT_NATIVE_SUMMARY = "always";
    try {
      const cfg = await loadConfig({
        cwd: mkdtempSync(join(tmpdir(), "pg-cfg-")),
        isProjectTrusted: () => false,
      } as never);
      assert.equal(cfg.brief.nativeSummary, "always");
    } finally {
      delete process.env.PI_GRAFT_NATIVE_SUMMARY;
    }
  });
});

// ---------------------------------------------------------------- builder agent

function writeSession(dir: string, name: string, entries: object[], parentSession?: string): string {
  const file = join(dir, name);
  const header = {
    type: "session",
    version: 3,
    id: name,
    timestamp: "2026-12-10T00:00:00Z",
    cwd: "/repo",
    ...(parentSession ? { parentSession } : {}),
  };
  writeFileSync(file, [header, ...entries].map((e) => JSON.stringify(e)).join("\n") + "\n");
  return file;
}

function chain(prefix: string, specs: Array<[string, Record<string, unknown>]>): object[] {
  let parent: string | null = null;
  return specs.map(([id, message], i) => {
    const e = {
      type: "message",
      id,
      parentId: parent,
      timestamp: `2026-12-10T00:00:${String(i).padStart(2, "0")}Z`,
      message,
    };
    parent = id;
    void prefix;
    return e;
  });
}

const text = (t: string) => [{ type: "text", text: t }];

function lineageFixture(): { file: string } {
  const dir = mkdtempSync(join(tmpdir(), "pg-builder-"));
  const parent = writeSession(
    dir,
    "parent.jsonl",
    chain("p", [
      ["pu1", { role: "user", content: text("Fix duplicate forks in retcon") }],
      [
        "pa1",
        {
          role: "assistant",
          content: [
            ...text("Checking."),
            { type: "toolCall", id: "call_log", name: "bash", arguments: { command: "grep 95be5410" } },
          ],
          stopReason: "toolUse",
        },
      ],
      [
        "pt1",
        {
          role: "toolResult",
          toolCallId: "call_log",
          toolName: "bash",
          content: text("3 shutdown workers on 95be5410"),
          isError: false,
        },
      ],
      ["pa2", { role: "assistant", content: text("Cause: 3 shutdown workers raced."), stopReason: "stop" }],
    ]),
  );
  const file = writeSession(
    dir,
    "child.jsonl",
    chain("c", [
      ["cu1", { role: "user", content: text("[synthetic brief]") }],
      ["ca1", { role: "assistant", content: text("ok"), stopReason: "stop" }],
    ]).concat([
      {
        type: "custom",
        id: "seed",
        parentId: "ca1",
        timestamp: "2026-12-10T00:01:00Z",
        customType: ENTRY_CUSTOM_TYPE,
        data: v2({ coverage_end_id: "ca1", producer_model: "pi-graft/splice-seed", has_human_turn: false }),
      },
      {
        type: "message",
        id: "cu2",
        parentId: "seed",
        timestamp: "2026-12-10T00:02:00Z",
        message: { role: "user", content: text("No, don't close early: 20% threshold is unsafe") },
      },
      {
        type: "message",
        id: "ca2",
        parentId: "cu2",
        timestamp: "2026-12-10T00:03:00Z",
        message: {
          role: "assistant",
          content: [{ type: "toolCall", id: "call_test", name: "bash", arguments: { command: "npm test" } }],
          stopReason: "toolUse",
        },
      },
      {
        type: "message",
        id: "ct2",
        parentId: "ca2",
        timestamp: "2026-12-10T00:04:00Z",
        message: {
          role: "toolResult",
          toolCallId: "call_test",
          toolName: "bash",
          content: text("62/62 pass"),
          isError: false,
        },
      },
      {
        type: "message",
        id: "ca3",
        parentId: "ct2",
        timestamp: "2026-12-10T00:05:00Z",
        message: { role: "assistant", content: text("Tests pass."), stopReason: "stop" },
      },
    ]),
    parent,
  );
  return { file };
}

describe("builder agent", () => {
  it("lineage history: synthetic prefix flagged, required = first user turn + corrections + uncovered", () => {
    const { file } = lineageFixture();
    const h = new LineageHistory(loadPiLineage(file), { coverageStartId: "ca1", coverageEndId: "ca3" });
    assert.equal(h.found, true);
    assert.equal(h.sessions.length, 2);
    const synthetic = h.turns.filter((t) => t.synthetic).map((t) => t.n);
    assert.deepEqual(synthetic, [2]);
    const req = h.requiredTurns();
    assert.ok(req.includes(1), "first user turn");
    assert.ok(req.includes(3), "correction + uncovered turn");
    assert.ok(!req.includes(2), "synthetic prefix never required");
    assert.equal(h.refIndex.get("call_test")?.entryId, "ct2");
  });

  it("runs read tools, enforces required reading, submits via tool args", async () => {
    const { file } = lineageFixture();
    const contexts: Context[] = [];
    const script: Array<(ctx: Context) => AssistantMessage["content"]> = [
      () => [
        {
          type: "toolCall",
          id: "s0",
          name: "submit_checkpoint",
          arguments: { checkpoint: { continuation: { goal: "g", approach: "", next_step: "n" } } },
        },
      ],
      () => [{ type: "toolCall", id: "m1", name: "session_manifest", arguments: {} }],
      () => [{ type: "toolCall", id: "r1", name: "read_turn_range", arguments: { start_turn: 1, count: 25 } }],
      () => [
        {
          type: "toolCall",
          id: "s1",
          name: "submit_checkpoint",
          arguments: {
            checkpoint: {
              continuation: { goal: "fix dup forks", approach: "", next_step: "push" },
              rolling_state: { completed: [], in_progress: [], open_issues: [] },
              critical_context: [{ text: "dup fork cause: 3 shutdown workers on 95be5410", refs: ["pt1"] }],
              verification: [
                { text: "suite", status: "verified", command: "npm test", result: "62/62", refs: ["call_test"] },
                { text: "lint", status: "verified", command: "npm run lint", refs: ["ca3"] },
              ],
              decisions: [
                {
                  id: "D1",
                  statement: "never close early",
                  why: "20% shutdown threshold unsafe",
                  status: "active",
                  paths: [],
                  evidence_refs: ["cu2"],
                },
              ],
            },
          },
        },
      ],
    ];
    let call = 0;
    const completion = {
      async complete(_model: unknown, context: Context) {
        contexts.push(structuredClone(context));
        const content = script[call++]!(context);
        return {
          role: "assistant",
          content,
          stopReason: "toolUse",
          usage: { input: 10, output: 10, cacheRead: 0, cacheWrite: 0 },
        } as unknown as AssistantMessage;
      },
    };
    const out = await runCheckpointBuilder({
      cwd: "/repo",
      sessionFile: file,
      model: { provider: "p", id: "m", contextWindow: 100_000, maxTokens: 8192, reasoning: false } as never,
      completion: completion as never,
      coverageStartId: "ca1",
      coverageEndId: "ca3",
      hasHumanTurn: true,
      maxTokens: 6144,
      gitRunner: async () => "",
    });
    assert.equal(out.status, "appended", out.error);
    assert.equal(out.rounds, 4);
    // First premature submit was refused with the missing turns.
    const firstResult = contexts[1]!.messages.at(-1) as {
      role: string;
      isError: boolean;
      content: Array<{ text: string }>;
    };
    assert.equal(firstResult.role, "toolResult");
    assert.equal(firstResult.isError, true);
    assert.match(firstResult.content[0]!.text, /Read required turns first/);
    const e = out.entry!;
    assert.equal(isGraftEntry(e), true);
    assert.equal(e.coverage_end_id, "ca3");
    assert.equal(e.decisions[0]!.why, "20% shutdown threshold unsafe");
    assert.deepEqual(
      e.verification.map((v) => [v.command, v.status, v.refs]),
      [
        ["npm test", "verified", ["ct2"]],
        ["npm run lint", "unverified", ["ca3"]],
      ],
    );
    assert.deepEqual(out.refs, { rejected: 0, downgraded: 1 });
  });

  it("pre-submit rejects bare threshold pitfalls and accepts the causal rewrite", async () => {
    const { file } = lineageFixture();
    const contexts: Context[] = [];
    const script: Array<() => AssistantMessage["content"]> = [
      () => [{ type: "toolCall", id: "r1", name: "read_turn_range", arguments: { start_turn: 1, count: 25 } }],
      () => [
        {
          type: "toolCall",
          id: "s1",
          name: "submit_checkpoint",
          arguments: {
            checkpoint: {
              continuation: { goal: "g", approach: "", next_step: "n" },
              rolling_state: { completed: [], in_progress: [], open_issues: [] },
              pitfalls: [{ id: "P1", statement: "Context is at 24%, above the 20% idle splice threshold", paths: [] }],
            },
          },
        },
      ],
      () => [
        {
          type: "toolCall",
          id: "s2",
          name: "submit_checkpoint",
          arguments: {
            checkpoint: {
              continuation: { goal: "g", approach: "", next_step: "n" },
              rolling_state: { completed: [], in_progress: [], open_issues: [] },
              pitfalls: [
                {
                  id: "P1",
                  trigger: "closing session while context > 20%",
                  consequence: "triggers another splice",
                  paths: ["src/config.ts"],
                },
              ],
            },
          },
        },
      ],
    ];
    let call = 0;
    const out = await runCheckpointBuilder({
      cwd: "/repo",
      sessionFile: file,
      model: { provider: "p", id: "m", contextWindow: 100_000, maxTokens: 8192, reasoning: false } as never,
      completion: {
        async complete(_m: unknown, ctx: Context) {
          contexts.push({ ...ctx, messages: [...ctx.messages] });
          const content = script[call++]!();
          return {
            role: "assistant",
            content,
            stopReason: "toolUse",
            usage: { input: 10, output: 10, cacheRead: 0, cacheWrite: 0 },
          };
        },
      } as never,
      coverageStartId: "ca1",
      coverageEndId: "ca3",
      hasHumanTurn: true,
      maxTokens: 6144,
      gitRunner: async () => "",
    });
    assert.equal(out.status, "appended", out.error);
    assert.equal(out.rounds, 3);
    const rej = contexts[2]!.messages.at(-1) as { role: string; isError: boolean; content: Array<{ text: string }> };
    assert.equal(rej.isError, true);
    assert.match(rej.content[0]!.text, /Non-causal pitfall\(s\) rejected: P1/);
    assert.equal(out.entry!.pitfalls[0]!.statement, "closing session while context > 20% → triggers another splice");
  });

  it("pre-submit pitfall rejection fails open after 2 retries so stubborn models still submit", async () => {
    const { file } = lineageFixture();
    const bareSubmit = (): AssistantMessage["content"] => [
      {
        type: "toolCall",
        id: `s${Math.random()}`,
        name: "submit_checkpoint",
        arguments: {
          checkpoint: {
            continuation: { goal: "g", approach: "", next_step: "n" },
            rolling_state: { completed: [], in_progress: [], open_issues: [] },
            pitfalls: [{ id: "P1", statement: "Context is at 24%, above 20% threshold", paths: [] }],
          },
        },
      },
    ];
    const script: Array<() => AssistantMessage["content"]> = [
      () => [{ type: "toolCall", id: "r1", name: "read_turn_range", arguments: { start_turn: 1, count: 25 } }],
      bareSubmit,
      bareSubmit,
      bareSubmit,
    ];
    let call = 0;
    const out = await runCheckpointBuilder({
      cwd: "/repo",
      sessionFile: file,
      model: { provider: "p", id: "m", contextWindow: 100_000, maxTokens: 8192, reasoning: false } as never,
      completion: {
        async complete() {
          const content = script[call++]!();
          return {
            role: "assistant",
            content,
            stopReason: "toolUse",
            usage: { input: 10, output: 10, cacheRead: 0, cacheWrite: 0 },
          };
        },
      } as never,
      coverageStartId: "ca1",
      coverageEndId: "ca3",
      hasHumanTurn: true,
      maxTokens: 6144,
      gitRunner: async () => "",
    });
    assert.equal(out.status, "appended", out.error);
    assert.equal(out.rounds, 4);
  });

  it("builder rejects an inherited bare pitfall from previous state even when delta pitfalls are causal, until superseded", async () => {
    const { file } = lineageFixture();
    const seenErrors: string[] = [];
    const script: Array<() => AssistantMessage["content"]> = [
      () => [{ type: "toolCall", id: "r1", name: "read_turn_range", arguments: { start_turn: 1, count: 25 } }],
      // Round 2: delta pitfall P7 is already causal, but inherited P6 is bare -> must be rejected.
      () => [
        {
          type: "toolCall",
          id: "s1",
          name: "submit_checkpoint",
          arguments: {
            checkpoint: {
              continuation: { goal: "g", approach: "", next_step: "n" },
              rolling_state: { completed: [], in_progress: [], open_issues: [] },
              pitfalls: [
                {
                  id: "P7",
                  trigger: "shutting down a pre-fix Pi process",
                  consequence: "runs stale in-memory code",
                  paths: [],
                },
              ],
            },
          },
        },
      ],
      // Round 3: builder supersedes inherited P6 with a causal replacement -> accepted.
      () => [
        {
          type: "toolCall",
          id: "s2",
          name: "submit_checkpoint",
          arguments: {
            checkpoint: {
              continuation: { goal: "g", approach: "", next_step: "n" },
              rolling_state: { completed: [], in_progress: [], open_issues: [] },
              pitfalls: [
                {
                  id: "P7",
                  trigger: "shutting down a pre-fix Pi process",
                  consequence: "runs stale in-memory code",
                  paths: [],
                },
                {
                  id: "P8",
                  supersedes: "P6",
                  trigger: "closing an active session above the 20% shutdown-splice threshold",
                  consequence: "triggers an automatic shutdown splice",
                  paths: [],
                },
              ],
            },
          },
        },
      ],
    ];
    let call = 0;
    const out = await runCheckpointBuilder({
      cwd: "/repo",
      sessionFile: file,
      model: { provider: "p", id: "m", contextWindow: 100_000, maxTokens: 8192, reasoning: false } as never,
      previous: {
        entryId: "prev1",
        timestamp: "2026-12-10T00:00:00Z",
        data: v2({
          pitfalls: [
            {
              id: "P6",
              statement: "Context is at 24%, above the 20% shutdown-splice threshold.",
              status: "active",
              paths: [],
            },
          ],
        }),
      },
      completion: {
        async complete(_m: unknown, ctx: { messages: Array<{ role: string; isError?: boolean; content: unknown }> }) {
          for (const msg of ctx.messages) {
            if (msg.role === "toolResult" && msg.isError) {
              const txt = (msg.content as Array<{ text?: string }>).map((b) => b.text ?? "").join("");
              seenErrors.push(txt);
            }
          }
          const content = script[call++]!();
          return {
            role: "assistant",
            content,
            stopReason: "toolUse",
            usage: { input: 10, output: 10, cacheRead: 0, cacheWrite: 0 },
          };
        },
      } as never,
      coverageStartId: "ca1",
      coverageEndId: "ca3",
      hasHumanTurn: true,
      maxTokens: 6144,
      gitRunner: async () => "",
    });
    assert.equal(out.status, "appended", out.error);
    assert.equal(out.rounds, 3);
    assert.ok(seenErrors.some((e) => e.includes("P6") && e.includes("supersedes")));
    const p6 = out.entry?.pitfalls.find((p) => p.id === "P6");
    const p8 = out.entry?.pitfalls.find((p) => p.id === "P8");
    assert.equal(p6?.status, "superseded");
    assert.equal(p8?.status, "active");
    assert.match(p8?.statement ?? "", /triggers an automatic shutdown splice/);
  });

  it("orphaned fork (missing parentSession) requires Turn 1 opening brief, and read_turns batches + clips head/tail", () => {
    const dir = mkdtempSync(join(tmpdir(), "pg-orphan-"));
    const longTestLog = `${"ok line\n".repeat(400)}FINAL SUMMARY: 62/62 pass`;
    const file = writeSession(
      dir,
      "orphan.jsonl",
      chain("o", [
        ["ou1", { role: "user", content: text("Opening brief: keep normalizer, 20% threshold unsafe") }],
        ["oa1", { role: "assistant", content: text("Context refreshed."), stopReason: "stop" }],
      ]).concat([
        {
          type: "custom",
          id: "seed",
          parentId: "oa1",
          timestamp: "2026-12-10T00:01:00Z",
          customType: ENTRY_CUSTOM_TYPE,
          data: v2({ coverage_end_id: "oa1", producer_model: "pi-graft/splice-seed", has_human_turn: false }),
        },
        {
          type: "message",
          id: "ou2",
          parentId: "seed",
          timestamp: "2026-12-10T00:02:00Z",
          message: { role: "user", content: text("Run tests") },
        },
        {
          type: "message",
          id: "ot2",
          parentId: "ou2",
          timestamp: "2026-12-10T00:03:00Z",
          message: {
            role: "toolResult",
            toolCallId: "c_test",
            toolName: "bash",
            content: text(longTestLog),
            isError: false,
          },
        },
      ]),
      join(dir, "missing-parent.jsonl"),
    );
    const h = new LineageHistory(loadPiLineage(file), { coverageStartId: "oa1", coverageEndId: "ot2" });
    assert.deepEqual(h.requiredTurns(), [1, 2]);
    const res = h.readTurnsByNumbers([1, 2], 40_000) as {
      turns: Array<{ turn: number; text: string }>;
      remainingRequired: number[];
    };
    assert.deepEqual(
      res.turns.map((t) => t.turn),
      [1, 2],
    );
    assert.deepEqual(res.remainingRequired, []);
    assert.match(res.turns[1]!.text, /FINAL SUMMARY: 62\/62 pass/, "tail of long toolResult preserved");
    assert.match(res.turns[1]!.text, /chars elided/);
  });

  it("builder enforces input token budget cap and supports read_turns", async () => {
    const { file } = lineageFixture();
    const out = await runCheckpointBuilder({
      cwd: "/repo",
      sessionFile: file,
      model: { provider: "p", id: "m", contextWindow: 100_000, maxTokens: 8192, reasoning: false } as never,
      completion: {
        async complete() {
          return {
            role: "assistant",
            content: [{ type: "toolCall", id: "r1", name: "read_turns", arguments: { turns: [1, 3] } }],
            stopReason: "toolUse",
            usage: { input: 500, output: 10, cacheRead: 600, cacheWrite: 0 },
          } as unknown as AssistantMessage;
        },
      } as never,
      coverageStartId: "ca1",
      coverageEndId: "ca3",
      hasHumanTurn: true,
      maxTokens: 6144,
      maxInputTokens: 1_000,
      gitRunner: async () => "",
    });
    assert.equal(out.status, "failed");
    assert.match(out.error ?? "", /input token budget/);
  });

  it("default input token cap scales with rounds (no false failure past 400k)", async () => {
    const { file } = lineageFixture();
    let call = 0;
    const out = await runCheckpointBuilder({
      cwd: "/repo",
      sessionFile: file,
      model: { provider: "p", id: "m", contextWindow: 128_000, maxTokens: 8192, reasoning: false } as never,
      completion: {
        async complete() {
          call += 1;
          const content =
            call < 10
              ? [{ type: "toolCall", id: `r${call}`, name: "read_turns", arguments: { turns: [1, 3] } }]
              : [
                  {
                    type: "toolCall",
                    id: "s1",
                    name: "submit_checkpoint",
                    arguments: { checkpoint: { continuation: { goal: "g", approach: "", next_step: "n" } } },
                  },
                ];
          return {
            role: "assistant",
            content,
            stopReason: "toolUse",
            usage: { input: 35_000, output: 10, cacheRead: 12_000, cacheWrite: 0 },
          } as unknown as AssistantMessage;
        },
      } as never,
      coverageStartId: "ca1",
      coverageEndId: "ca3",
      hasHumanTurn: true,
      maxTokens: 6144,
      gitRunner: async () => "",
    });
    assert.equal(out.status, "appended", out.error);
    assert.ok((out.usage?.input ?? 0) + (out.usage?.cacheRead ?? 0) > 400_000);
  });

  it("fails (for the one-shot fallback) when the coverage end is not on disk", async () => {
    const { file } = lineageFixture();
    const out = await runCheckpointBuilder({
      cwd: "/repo",
      sessionFile: file,
      model: { provider: "p", id: "m" } as never,
      completion: {
        complete: async () => {
          throw new Error("must not be called");
        },
      } as never,
      coverageStartId: null,
      coverageEndId: "not-there",
      hasHumanTurn: true,
      maxTokens: 6144,
    });
    assert.equal(out.status, "failed");
  });
});
