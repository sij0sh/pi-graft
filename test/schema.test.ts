import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { renderCheckpoint } from "../src/render.ts";
import {
  applyRefRules,
  buildRefIndex,
  finalizeCheckpoint,
  findNonCausalPitfalls,
  isGraftEntry,
  looksTruncatedJson,
  MAX_DECISIONS,
  MAX_PITFALLS,
  mergeGraftFields,
  parseGraftDeltaOutput,
  reduceGraftEntries,
  SEED_PRODUCER,
  selectForFork,
} from "../src/schema.ts";
import { makeAssistantEntry, makeDelta, makeGraftData, makeToolResultEntry, makeUserEntry } from "./_helpers.ts";

describe("schema v2 validation & parsing", () => {
  it("accepts canonical v2 entries and rejects v1 or missing pitfall id/status", () => {
    const valid = makeGraftData({
      pitfalls: [{ id: "P1", statement: "calling foo -> crashes worker", status: "active", paths: ["src/a.ts"] }],
    });
    assert.equal(isGraftEntry(valid), true);
    assert.equal(isGraftEntry({ ...valid, schema_version: 1 }), false);
    assert.equal(isGraftEntry({ ...valid, pitfalls: [{ statement: "no id", status: "active", paths: [] }] }), false);
  });

  it("parses fenced JSON, detects truncated JSON, and requires continuation + rolling_state", () => {
    const raw = `Here is the delta:\n\`\`\`json\n${JSON.stringify({
      topics: ["Auth", "auth"],
      continuation: { goal: "fix auth", approach: "jwt", next_step: "run tests" },
      rolling_state: { completed: ["parsed"], in_progress: [], open_issues: [] },
      decisions: [{ id: "D1", statement: "use Ed25519", why: "fast", status: "active", paths: ["./src/auth.ts"] }],
    })}\n\`\`\``;
    const parsed = parseGraftDeltaOutput(raw);
    assert.deepEqual(parsed.topics, ["auth"]);
    assert.equal(parsed.decisions[0]!.paths[0], "src/auth.ts");
    assert.equal(looksTruncatedJson('{"continuation": {"goal": "cut off'), true);
    assert.equal(looksTruncatedJson('{"continuation": {"goal": "ok"}}'), false);
    assert.throws(() => parseGraftDeltaOutput('{"rolling_state": {}}'), /continuation/);
  });
});

describe("evidence refs & causal pitfalls", () => {
  it("drops unknown refs, canonicalizes toolCallId -> toolResult entry, and downgrades unverified claims", () => {
    const branch = [
      makeUserEntry("u1", null, "run tests"),
      makeAssistantEntry("a1", "u1", "", {
        toolCalls: [{ type: "toolCall", id: "call-1", name: "bash", arguments: { command: "npm test" } }],
      }),
      makeToolResultEntry("tr1", "a1", "call-1", "bash", "10/10 pass"),
    ];
    const index = buildRefIndex(branch);
    const delta = makeDelta({
      decisions: [
        { id: "D1", statement: "kept", status: "active", paths: [], evidence_refs: ["call-1"] },
        { id: "D2", statement: "unknown-ref-kept", status: "active", paths: [], evidence_refs: ["nope"] },
      ],
      verification: [
        { text: "unit suite", status: "verified", command: "npm test", result: "10/10", refs: ["call-1"] },
        { text: "claimed only", status: "verified", refs: ["u1"] },
      ],
      critical_tool_calls: [{ ref: "nope", why: "unresolvable" }],
    });
    const { delta: checked, report } = applyRefRules(delta, index);
    assert.equal(report.rejected, 2); // 1 stripped ref on D2 + 1 dropped critical_tool_call
    assert.equal(report.downgraded, 1);
    assert.deepEqual(
      checked.decisions.map((d) => [d.id, d.evidence_refs]),
      [
        ["D1", ["tr1"]],
        ["D2", []],
      ],
    );
    assert.equal(checked.critical_tool_calls.length, 0);
    assert.deepEqual(
      checked.verification.map((v) => [v.text, v.status, v.refs]),
      [
        ["unit suite", "verified", ["tr1"]],
        ["claimed only", "unverified", ["u1"]],
      ],
    );
  });

  it("rejects bare-fact active pitfalls and allows causal or superseded pitfalls", () => {
    const issues = findNonCausalPitfalls({
      pitfalls: [
        { id: "P1", statement: "Context is at 24%, above 20%", status: "active", paths: [] },
        { id: "P2", statement: "Closing session >20% -> triggers another splice", status: "active", paths: [] },
        { id: "P3", statement: "Context is at 24%", status: "superseded", paths: [] },
      ],
    });
    assert.deepEqual(
      issues.map((i) => i.id),
      ["P1"],
    );
  });
});

describe("merge, human-authority lock, seed reset & fork selection", () => {
  it("enforces human-authority lock, stable D#/P# ids, and supersession", () => {
    const step1 = mergeGraftFields(
      undefined,
      makeDelta({
        decisions: [{ id: "D1", statement: "Use SQLite", status: "active", paths: ["src/db.ts"] }],
        pitfalls: [{ id: "P1", statement: "Skipping lock -> corrupts file", status: "active", paths: ["src/db.ts"] }],
        invariants: [{ statement: "Never rewrite jsonl", paths: [], authority: "human" }],
      }),
      true,
    );
    const step2 = mergeGraftFields(
      step1,
      makeDelta({
        decisions: [
          { id: "D1", statement: "Conflicting reuse", status: "active", paths: [] },
          { id: "D3", statement: "Use Postgres", supersedes: "D1", status: "active", paths: ["src/db.ts"] },
        ],
        pitfalls: [{ id: "P1", statement: "", status: "superseded", paths: [] }],
        invariants: [{ statement: "Assistant rule without human", paths: ["src/db.ts"], authority: "assistant" }],
        rolling_state: { completed: ["step 2"], in_progress: [], open_issues: [] },
      }),
      false,
    );

    const step3 = mergeGraftFields(
      step2,
      makeDelta({
        rolling_state: { completed: ["step 2", "step 3"], in_progress: [], open_issues: [] },
      }),
      false,
    );
    assert.deepEqual(step3.rolling_state.completed, ["step 2", "step 3"]);

    assert.equal(step2.decisions.find((d) => d.id === "D1")?.status, "superseded");
    assert.equal(step2.decisions.find((d) => d.statement === "Conflicting reuse")?.id, "D2");
    assert.equal(step2.pitfalls.find((p) => p.id === "P1")?.status, "superseded");
    assert.deepEqual(
      step2.invariants.map((i) => i.statement),
      ["Never rewrite jsonl"],
    );
    assert.ok(step2.pitfalls.some((p) => p.statement === "Assistant rule without human"));
  });

  it("resets accumulator on splice seed and reactivates cap-evicted items touching working paths", () => {
    const oldEntry = makeGraftData({
      decisions: [{ id: "D1", statement: "Early auth decision", status: "active", paths: ["src/auth.ts"] }],
      pitfalls: [{ id: "P1", statement: "Old auth pitfall -> breaks login", status: "active", paths: ["src/auth.ts"] }],
    });
    const fillerDecisions = Array.from({ length: MAX_DECISIONS }, (_, i) => ({
      id: `D${i + 2}`,
      statement: `Filler decision ${i + 2}`,
      status: "active" as const,
      paths: ["src/other.ts"],
    }));
    const fillerPitfalls = Array.from({ length: MAX_PITFALLS }, (_, i) => ({
      id: `P${i + 2}`,
      statement: `Filler pitfall ${i + 2} -> fails`,
      status: "active" as const,
      paths: ["src/other.ts"],
    }));
    const seed = makeGraftData({
      producer_model: SEED_PRODUCER,
      decisions: fillerDecisions,
      pitfalls: fillerPitfalls,
      continuation: { goal: "seeded goal", approach: "", next_step: "ship" },
    });

    const reduced = reduceGraftEntries([oldEntry, seed]);
    assert.equal(
      reduced.decisions.some((d) => d.id === "D1"),
      false,
    );

    const selected = selectForFork([oldEntry, seed], ["src/auth.ts"]);
    assert.equal(
      selected.decisions.some((d) => d.id === "D1"),
      true,
    );
    assert.equal(
      selected.pitfalls.some((p) => p.id === "P1"),
      true,
    );
  });

  it("renders fork and compact modes with summary after pitfalls, retired decisions, and all invariants", () => {
    const { semantic } = finalizeCheckpoint(
      undefined,
      makeDelta({
        continuation: { goal: "Ship v2", approach: "delete compat", next_step: "run check" },
        decisions: [
          { id: "D1", statement: "Old plan", status: "superseded", paths: [] },
          { id: "D2", statement: "V2 only", why: "less code", supersedes: "D1", status: "active", paths: [] },
        ],
        pitfalls: [
          { id: "P1", statement: "Retired pitfall -> old bug", status: "superseded", paths: [] },
          { id: "P2", statement: "Active pitfall -> breaks build", status: "active", paths: [] },
        ],
        invariants: [
          { statement: "Never skip tests", paths: [], authority: "human" },
          { statement: "Prefer small diffs", paths: [], authority: "assistant" },
        ],
        verification: [{ text: "tests", status: "unverified", command: "npm test", result: "pass", refs: [] }],
        summary: "Prior narrative summary.",
      }),
      { hasHumanTurn: true },
    );

    const fork = renderCheckpoint(semantic, "fork");
    assert.match(fork, /Ship v2/);
    assert.match(fork, /Summary:\nPrior narrative summary\./);
    assert.ok(fork.indexOf("Pitfalls:") < fork.indexOf("Summary:"), "Summary must follow Pitfalls in fork mode");
    assert.match(fork, /D2: V2 only \(why: less code\)/);
    assert.match(fork, /D1 \(superseded by D2\): Old plan/);
    assert.doesNotMatch(fork, /Retired pitfall/);
    assert.match(fork, /Active pitfall/);
    assert.match(fork, /Never skip tests/);
    assert.match(fork, /Prefer small diffs \(assistant-derived\)/);

    const compact = renderCheckpoint(semantic, "compact", { uncoveredRounds: 2 });
    assert.match(compact, /^# Session state \(pi-graft ledger\)/);
    assert.match(compact, /Never skip tests/);
    assert.match(compact, /## Summary\nPrior narrative summary\./);
    assert.match(compact, /last 2 round\(s\)/);
  });

  it("supports summary carry-forward, critical_tool_calls ref canonicalization, and legacy v2 entries", () => {
    const index = buildRefIndex([
      { id: "e_tool", type: "message", message: { role: "toolResult", toolCallId: "tc-1" } },
      { id: "e_user", type: "message", message: { role: "user" } },
    ]);
    const parsed = parseGraftDeltaOutput(
      JSON.stringify(
        makeDelta({
          summary: "x".repeat(1_800),
          critical_tool_calls: [
            { ref: "tc-1", why: "failing test output" },
            { ref: "e_user", why: "not a tool result" },
            { ref: "missing-id", why: "hallucinated" },
          ],
        }),
      ),
    );
    const first = finalizeCheckpoint(undefined, parsed, { hasHumanTurn: true, refIndex: index });
    assert.equal(first.semantic.summary.length, 1_500);
    assert.deepEqual(first.semantic.critical_tool_calls, [{ ref: "e_tool", why: "failing test output" }]);
    assert.equal(first.report.rejected, 2);

    // Carry-forward when delta omits summary / critical_tool_calls
    const second = finalizeCheckpoint(first.semantic, makeDelta({ summary: "", critical_tool_calls: [] }), {
      hasHumanTurn: true,
    });
    assert.equal(second.semantic.summary.length, 1_500);
    assert.deepEqual(second.semantic.critical_tool_calls, [{ ref: "e_tool", why: "failing test output" }]);

    // Legacy v2 entry lacking summary & critical_tool_calls still validates and reduces cleanly
    const legacy: Record<string, unknown> = { ...makeGraftData() };
    delete legacy.summary;
    delete legacy.critical_tool_calls;
    assert.equal(isGraftEntry(legacy), true);
    const reduced = reduceGraftEntries([legacy as never]);
    assert.equal(reduced.summary, "");
    assert.deepEqual(reduced.critical_tool_calls, []);
  });
});
