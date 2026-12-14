import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, it } from "node:test";
import type { SessionEntry } from "@earendil-works/pi-coding-agent";
import { compileSplicedFork } from "../src/assemble.ts";
import { ENTRY_CUSTOM_TYPE, type GraftEntry, type RecoverHints, SEED_PRODUCER } from "../src/schema.ts";
import { recoverFromPriorSlices } from "../src/slices.ts";

let t = 0;
const ts = () => new Date(Date.UTC(2026, 11, 1, 0, 0, t++)).toISOString();
type E = Record<string, unknown> & { id: string };

const user = (id: string, parentId: string | null, text: string): E => ({
  type: "message",
  id,
  parentId,
  timestamp: ts(),
  message: { role: "user", content: [{ type: "text", text }], timestamp: t },
});
const say = (id: string, parentId: string, text: string): E => ({
  type: "message",
  id,
  parentId,
  timestamp: ts(),
  message: {
    role: "assistant",
    content: [{ type: "text", text }],
    stopReason: "stop",
    provider: "anthropic",
    model: "m",
    timestamp: t,
  },
});
const call = (id: string, parentId: string, callId: string, path: string): E => ({
  type: "message",
  id,
  parentId,
  timestamp: ts(),
  message: {
    role: "assistant",
    content: [{ type: "toolCall", id: callId, name: "read", arguments: { path } }],
    stopReason: "toolUse",
    timestamp: t,
  },
});
const result = (id: string, parentId: string, callId: string, text: string): E => ({
  type: "message",
  id,
  parentId,
  timestamp: ts(),
  message: {
    role: "toolResult",
    toolCallId: callId,
    toolName: "read",
    content: [{ type: "text", text }],
    isError: false,
    timestamp: t,
  },
});
const compaction = (id: string, parentId: string): E => ({
  type: "compaction",
  id,
  parentId,
  timestamp: ts(),
  summary: "s",
  firstKeptEntryId: parentId,
  tokensBefore: 1,
});

function graft(id: string, parentId: string, end: string, over: Partial<GraftEntry>): E {
  const data: GraftEntry = {
    schema_version: 2,
    coverage_start_id: null,
    coverage_end_id: end,
    has_human_turn: true,
    git_head: null,
    dirty_files: [],
    producer_model: "test",
    topics: [],
    decisions: [],
    pitfalls: [],
    invariants: [],
    dead_ends: [],
    key_files: [],
    continuation: { goal: "g", approach: "", next_step: "n" },
    critical_context: [],
    modified_files: [],
    verification: [],
    rolling_state: { completed: [], in_progress: [], open_issues: [] },
    ...over,
  };
  return { type: "custom", id, parentId, timestamp: ts(), customType: ENTRY_CUSTOM_TYPE, data };
}

/**
 * Pivot fixture: slice 1 = billing (A), slice 2 = auth (B), live slice 3 =
 * back to billing (A). Slice 1 read a STALE billing.ts that differs from disk.
 */
function pivotFixture() {
  const repo = mkdtempSync(join(tmpdir(), "pg-slices-repo-"));
  mkdirSync(join(repo, "src"));
  writeFileSync(join(repo, "src/billing.ts"), "export const toCents = (x: number) => Math.round(x * 100); // FRESH\n");
  writeFileSync(join(repo, "src/auth.ts"), "export const login = () => true;\n");
  const git = (...args: string[]) => execFileSync("git", args, { cwd: repo, stdio: "ignore" });
  git("init", "-q");
  git("-c", "user.email=t@t", "-c", "user.name=t", "add", ".");
  git("-c", "user.email=t@t", "-c", "user.name=t", "commit", "-qm", "init");

  const live: E[] = [
    user("u1", null, "The billing totals are off by a cent. Find the rounding bug."),
    call("a1", "u1", "c1", "src/billing.ts"),
    result("r1", "a1", "c1", "export const toCents = (x) => Math.floor(x * 100); // STALE"),
    say("a1b", "r1", "Root cause: toCents uses Math.floor; switch billing to integer cents and round."),
    graft("g1", "a1b", "a1b", {
      topics: ["billing"],
      decisions: [
        { id: "D1", statement: "Use integer cents for all billing math", status: "active", paths: ["src/billing.ts"] },
      ],
      dead_ends: [
        { approach: "toFixed(2) formatting", reason: "rounds half-even inconsistently", paths: ["src/billing.ts"] },
      ],
      key_files: [{ path: "src/billing.ts", role: "target" }],
    }),
    compaction("k1", "g1"),
    user("u2", "k1", "Now the auth login flow: sessions expire too early."),
    call("a2", "u2", "c2", "src/auth.ts"),
    result("r2", "a2", "c2", "export const login = () => true;"),
    say("a2b", "r2", "Session TTL is hardcoded; making it configurable."),
    graft("g2", "a2b", "a2b", { topics: ["auth"], key_files: [{ path: "src/auth.ts", role: "target" }] }),
    compaction("k2", "g2"),
    user("u3", "k2", "Back to billing: the refund path still has the cent drift."),
    say("a3", "u3", "Looking at refunds next."),
  ];
  const sessionDir = mkdtempSync(join(tmpdir(), "pg-slices-sess-"));
  const sessionFile = join(sessionDir, "live.jsonl");
  const header = { type: "session", version: 3, id: "live", timestamp: ts(), cwd: repo };
  writeFileSync(sessionFile, [header, ...live].map((e) => JSON.stringify(e)).join("\n") + "\n");
  return { repo, sessionDir, sessionFile, live: live as unknown as SessionEntry[] };
}

const HINTS: RecoverHints = {
  paths: ["src/billing.ts"],
  topics: ["billing"],
  queries: ["toCents rounding cent drift"],
};

describe("prior-slice recovery", () => {
  it("scores the billing slice, recovers fresh-read paths + tool-free conclusions within budget", () => {
    const fx = pivotFixture();
    const rec = recoverFromPriorSlices({ sessionFile: fx.sessionFile, cwd: fx.repo, hints: HINTS });
    assert.ok(rec);
    assert.deepEqual(rec.slices[0], 0, "slice 1 (billing) ranks first");
    assert.deepEqual(rec.files, ["src/billing.ts"]);
    assert.ok(rec.decisions.some((d) => /integer cents/.test(d)));
    assert.ok(rec.dead_ends.some((d) => /toFixed/.test(d)));
    assert.ok(
      rec.hypotheses.some((h) => /Math\.floor/.test(h)),
      "assistant conclusion recovered",
    );
    assert.ok(!rec.hypotheses.some((h) => /STALE/.test(h)), "tool results never recovered");
    assert.ok(!rec.hypotheses.some((h) => /Session TTL/.test(h)), "unrelated slice not recovered");
    assert.ok(rec.approxTokens <= 4_000);
  });

  it("budget caps tier-2 lines; no hints or no prior slices recover nothing; missing files and carried decisions excluded", () => {
    const fx = pivotFixture();
    const tight = recoverFromPriorSlices({
      sessionFile: fx.sessionFile,
      cwd: fx.repo,
      hints: HINTS,
      maxRecoveredTokens: 20,
    });
    assert.ok(tight);
    assert.ok(tight.approxTokens <= 20);
    assert.equal(tight.hypotheses.length, 0);
    assert.equal(recoverFromPriorSlices({ sessionFile: fx.sessionFile, cwd: fx.repo, hints: undefined }), undefined);
    assert.equal(
      recoverFromPriorSlices({
        sessionFile: fx.sessionFile,
        cwd: fx.repo,
        hints: { paths: [], topics: ["payments-ui"], queries: [] },
      }),
      undefined,
    );
    // Missing files are not offered for a live read.
    assert.deepEqual(
      recoverFromPriorSlices({
        sessionFile: fx.sessionFile,
        cwd: fx.repo,
        hints: HINTS,
        fileExists: () => false,
      })?.files,
      [],
    );
    // Decisions/dead-ends already carried downstream are skipped.
    const skipped = recoverFromPriorSlices({
      sessionFile: fx.sessionFile,
      cwd: fx.repo,
      hints: HINTS,
      skipDecisions: { ids: new Set(["D1"]), statements: new Set() },
      skipDeadEnds: new Set(["toFixed(2) formatting"]),
    });
    assert.ok(skipped);
    assert.equal(skipped.decisions.length, 0);
    assert.equal(skipped.dead_ends.length, 0);
  });

  it("compiled fork: billing.ts re-read live, primer in Turn 4, no stale slice-1 toolResult, hints not seeded", async () => {
    const fx = pivotFixture();
    const hinted = graft("g3", "a3", "a3", { recover_hints: HINTS, topics: ["billing"] });
    const branch = [...fx.live, hinted as unknown as SessionEntry];
    const out = await compileSplicedFork({
      cwd: fx.repo,
      sessionFile: fx.sessionFile,
      sessionDir: fx.sessionDir,
      branch,
      provider: "anthropic",
      model: "claude-sonnet-4-5",
      thinking: "low",
      tailRounds: 1,
    });
    assert.deepEqual(out.recoveredSlices, [0]);
    assert.ok(out.files.includes("src/billing.ts"));
    const text = readFileSync(out.fork, "utf8");
    const lines = text
      .split("\n")
      .filter(Boolean)
      .map((l) => JSON.parse(l) as Record<string, any>);
    const msgs = lines.filter((l) => l.type === "message").map((l) => l.message);
    const all = JSON.stringify(msgs);
    assert.ok(all.includes("FRESH"), "billing.ts read live from disk");
    assert.ok(!all.includes("STALE"), "slice-1 toolResult never replayed");
    assert.ok(!msgs.some((m) => m.role === "toolResult" && m.toolCallId === "c1"));
    // Still-active D1 / known dead end are in Turn 1 already: never duplicated in the primer.
    assert.equal(all.split("Use integer cents for all billing math").length - 1, 1);
    assert.equal(all.split("toFixed(2) formatting").length - 1, 1);
    assert.doesNotMatch(all, /Ruled out/);
    const seed = lines.filter((l) => l.type === "custom" && l.customType === ENTRY_CUSTOM_TYPE).at(-1);
    assert.ok(seed);
    assert.equal(seed.data.recover_hints, undefined);
  });

  it("compiled fork never resurrects a decision superseded in a later slice", async () => {
    const fx = pivotFixture();
    const hinted = graft("g3", "a3", "a3", {
      recover_hints: HINTS,
      decisions: [
        { id: "D1", statement: "Use integer cents for all billing math", status: "superseded", paths: [] },
        { id: "D2", statement: "Use a Decimal library for billing", status: "active", supersedes: "D1", paths: [] },
      ],
    });
    const out = await compileSplicedFork({
      cwd: fx.repo,
      sessionFile: fx.sessionFile,
      sessionDir: fx.sessionDir,
      branch: [...fx.live, hinted as unknown as SessionEntry],
      provider: "anthropic",
      model: "claude-sonnet-4-5",
      thinking: "low",
      tailRounds: 1,
    });
    const all = readFileSync(out.fork, "utf8");
    assert.doesNotMatch(all, /integer cents for all billing math \(earlier/);
    assert.match(all, /Decimal library/);
  });

  it("decisions without recovered conclusions go to Turn 1 (no hypothesis-less primer)", async () => {
    const fx = pivotFixture();
    const hinted = graft("g3", "a3", "a3", {
      recover_hints: HINTS,
      decisions: [{ id: "D9", statement: "unrelated", status: "active", paths: [] }],
      dead_ends: [],
    });
    // Drop the slice-1 decision from the live lineage view so recovery must supply it.
    const live = fx.live.map((e) => {
      const x = e as unknown as E;
      return x.id === "g1" ? ({ ...x, data: { ...(x.data as object), decisions: [] } } as unknown as SessionEntry) : e;
    });
    // Disk still has D1 in slice 1 (recovery reads it); budget too small for a conclusion.
    const out = await compileSplicedFork({
      cwd: fx.repo,
      sessionFile: fx.sessionFile,
      sessionDir: fx.sessionDir,
      branch: [...live, hinted as unknown as SessionEntry],
      provider: "anthropic",
      model: "claude-sonnet-4-5",
      thinking: "low",
      tailRounds: 1,
      maxRecoveredTokens: 30,
    });
    const msgs = readFileSync(out.fork, "utf8")
      .split("\n")
      .filter(Boolean)
      .map((l) => JSON.parse(l))
      .filter((l) => l.type === "message");
    const turn1 = JSON.stringify(msgs[0].message);
    assert.match(turn1, /integer cents for all billing math \(earlier, slice 1\)/);
    assert.doesNotMatch(JSON.stringify(msgs), /Hypotheses/);
  });

  it("path-only hints recover via short stems / basenames; sanitizes recovered text", () => {
    const fx = pivotFixture();
    const rec = recoverFromPriorSlices({
      sessionFile: fx.sessionFile,
      cwd: fx.repo,
      hints: { paths: ["src/billing.ts"], topics: [], queries: [] },
    });
    assert.ok(rec?.hypotheses.length, "basename/stem terms still match exchanges");
    const secret = recoverFromPriorSlices({
      sessionFile: fx.sessionFile,
      cwd: fx.repo,
      hints: { paths: [], topics: [], queries: ["toCents rounding"] },
      lineage: [
        {
          file: fx.sessionFile,
          header: null,
          parentSession: null,
          leafId: "z",
          entries: [
            user("x1", null, `toCents rounding in ${fx.repo}/src/billing.ts with API_KEY=abc123`) as never,
            say("x2", "x1", "toCents fixed; token=sk-abcdefghijklmnopqrstuv") as never,
            compaction("x3", "x2") as never,
            user("x4", "x3", "next") as never,
          ],
        },
      ],
    });
    assert.ok(secret?.hypotheses.length);
    const h = secret.hypotheses.join("\n");
    assert.doesNotMatch(h, /abc123|sk-abc/);
    assert.ok(!h.includes(fx.repo), "cwd normalized");
  });

  it("unannotated slice falls back to its touched files", () => {
    const fx = pivotFixture();
    const rec = recoverFromPriorSlices({
      sessionFile: fx.sessionFile,
      cwd: fx.repo,
      hints: { paths: [], topics: [], queries: ["toCents rounding"] },
      lineage: [
        {
          file: fx.sessionFile,
          header: null,
          parentSession: null,
          leafId: "z",
          entries: [
            user("y1", null, "toCents rounding bug") as never,
            call("y2", "y1", "cy", "src/billing.ts") as never,
            result("y3", "y2", "cy", "x") as never,
            say("y4", "y3", "toCents done") as never,
            compaction("y5", "y4") as never,
            user("y6", "y5", "next") as never,
          ],
        },
      ],
    });
    assert.deepEqual(rec?.files, ["src/billing.ts"]);
  });

  it("fork slices skip retcon's synthetic prefix + spliced tail (seed watermark)", () => {
    const fx = pivotFixture();
    const seedData = {
      schema_version: 2,
      coverage_start_id: null,
      coverage_end_id: "s2",
      has_human_turn: false,
      git_head: null,
      dirty_files: [],
      producer_model: SEED_PRODUCER,
      topics: [],
      decisions: [],
      pitfalls: [],
      invariants: [],
      dead_ends: [],
      key_files: [],
      continuation: { goal: "toCents goal", approach: "", next_step: "" },
      critical_context: [],
      modified_files: [],
      verification: [],
      rolling_state: { completed: [], in_progress: [], open_issues: [] },
    };
    const rec = recoverFromPriorSlices({
      sessionFile: fx.sessionFile,
      cwd: fx.repo,
      hints: { paths: [], topics: [], queries: ["toCents rounding"] },
      lineage: [
        {
          file: fx.sessionFile,
          header: null,
          parentSession: null,
          leafId: "z",
          entries: [
            user("s1", null, "toCents rounding goal block") as never,
            say("s2", "s1", "Context refreshed from session lineage. toCents") as never,
            {
              type: "custom",
              id: "sd",
              parentId: "s2",
              timestamp: ts(),
              customType: ENTRY_CUSTOM_TYPE,
              data: seedData,
            } as never,
            user("s3", "sd", "toCents rounding real ask") as never,
            say("s4", "s3", "toCents real answer") as never,
            compaction("s5", "s4") as never,
            user("s6", "s5", "next") as never,
          ],
        },
      ],
    });
    const h = rec?.hypotheses.join("\n") ?? "";
    assert.match(h, /real answer/);
    assert.doesNotMatch(h, /Context refreshed/);
  });

  it("compiled fork excludes path-scoped active decisions from primer.decisions", async () => {
    const fx = pivotFixture();
    // D2 is active in the lineage for src/billing.ts, while the current working tree
    // has D_other for src/other.ts. Even if D2 is excluded from Turn 1 by selectForFork(),
    // Turn 4 primer must not resurrect path-excluded decisions.
    const gOther = graft("g3", "a3", "a3", {
      recover_hints: { paths: ["src/billing.ts"], topics: ["billing"], queries: ["toCents"] },
      topics: ["other"],
      decisions: [
        { id: "D1", statement: "Use integer cents for all billing math", status: "active", paths: ["src/billing.ts"] },
      ],
      key_files: [{ path: "src/other.ts", role: "target" }],
    });
    // Ensure src/other.ts exists so workingPaths focuses on it rather than src/billing.ts.
    writeFileSync(join(fx.repo, "src/other.ts"), "// other\n");
    const out = await compileSplicedFork({
      cwd: fx.repo,
      sessionFile: fx.sessionFile,
      sessionDir: fx.sessionDir,
      branch: [...fx.live, gOther as unknown as SessionEntry],
      provider: "anthropic",
      model: "claude-sonnet-4-5",
      thinking: "low",
      tailRounds: 1,
    });
    const text = readFileSync(out.fork, "utf8");
    assert.doesNotMatch(text, /integer cents for all billing math \(earlier/);
  });

  it("omits asked prefix for 1-word continuation prompts and defaults maxRecoveredTokens to 800", () => {
    const fx = pivotFixture();
    const rec = recoverFromPriorSlices({
      sessionFile: fx.sessionFile,
      cwd: fx.repo,
      hints: { paths: [], topics: [], queries: ["toCents rounding"] },
      lineage: [
        {
          file: fx.sessionFile,
          header: null,
          parentSession: null,
          leafId: "z",
          entries: [
            user("c1", null, "continue") as never,
            say("c2", "c1", "toCents rounding fixed in billing") as never,
            compaction("c3", "c2") as never,
            user("c4", "c3", "next") as never,
          ],
        },
      ],
    });
    assert.ok(rec?.hypotheses.length);
    const h = rec.hypotheses[0]!;
    assert.match(h, /^Earlier \(slice 1\), concluded: toCents rounding fixed in billing$/);
    assert.doesNotMatch(h, /asked "continue"/);

    // Default budget is 800 tokens (~2,880 chars), not 4,000.
    const bigAnswer = `toCents ${"x".repeat(260)}`;
    const manyTurns = Array.from({ length: 18 }, (_, i) => [
      user(`u${i}`, i === 0 ? null : `a${i - 1}`, `question ${i}`) as never,
      say(`a${i}`, `u${i}`, `${bigAnswer} #${i}`) as never,
    ]).flat();
    const bounded = recoverFromPriorSlices({
      sessionFile: fx.sessionFile,
      cwd: fx.repo,
      hints: { paths: [], topics: [], queries: ["toCents"] },
      lineage: [
        {
          file: fx.sessionFile,
          header: null,
          parentSession: null,
          leafId: "z",
          entries: [...manyTurns, compaction("cmp", "a17") as never, user("tail", "cmp", "next") as never],
        },
      ],
    });
    assert.ok(bounded);
    assert.ok(bounded.approxTokens <= 800, `expected <= 800 tokens, got ${bounded.approxTokens}`);
  });
});
