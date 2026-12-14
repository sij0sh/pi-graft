import assert from "node:assert/strict";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, it } from "node:test";
import { type SessionEntry, SessionManager } from "@earendil-works/pi-coding-agent";
import { seedFork } from "../src/assemble.ts";
import { buildLedgerCompaction, handleBeforeCompact } from "../src/compact.ts";
import { defaultConfig } from "../src/config.ts";
import { uncoveredWindow } from "../src/lineage.ts";
import { buildGoalBlock, renderLedgerSummary } from "../src/render.ts";
import {
  ENTRY_CUSTOM_TYPE,
  findLatestEntry,
  type GraftEntry,
  reduceGraftEntries,
  SEED_PRODUCER,
} from "../src/schema.ts";

function msg(id: string, role: string, ts = "2026-12-03T10:00:00Z"): SessionEntry {
  return {
    type: "message",
    id,
    parentId: null,
    timestamp: ts,
    message: { role, content: [{ type: "text", text: "t" }], timestamp: 1 },
  } as unknown as SessionEntry;
}

function data(overrides: Partial<GraftEntry> = {}): GraftEntry {
  return {
    schema_version: 2,
    coverage_start_id: null,
    coverage_end_id: "a1",
    has_human_turn: true,
    git_head: null,
    dirty_files: [],
    producer_model: "m",
    topics: [],
    decisions: [{ id: "D1", statement: "use sqlite", status: "active", paths: [] }],
    pitfalls: [{ id: "P1", statement: "flaky test x", status: "active", paths: [] }],
    invariants: [{ statement: "never touch prod", paths: [], authority: "human" }],
    dead_ends: [{ approach: "regex parser", reason: "too brittle", paths: [] }],
    key_files: [{ path: "src/a.ts", role: "target" }],
    continuation: { goal: "ship feature", approach: "", next_step: "run tests" },
    critical_context: [],
    modified_files: [],
    verification: [],
    rolling_state: { completed: ["wrote schema"], in_progress: ["migrations"], open_issues: ["bug #12 unresolved"] },
    ...overrides,
  };
}

function graft(id: string, d: GraftEntry, ts = "2026-12-03T10:00:01Z"): SessionEntry {
  return {
    type: "custom",
    id,
    parentId: null,
    timestamp: ts,
    customType: ENTRY_CUSTOM_TYPE,
    data: d,
  } as unknown as SessionEntry;
}

function event(
  branchEntries: SessionEntry[],
  reason: "manual" | "threshold" | "overflow" = "threshold",
  customInstructions?: string,
) {
  return {
    type: "session_before_compact" as const,
    reason,
    willRetry: reason === "overflow",
    customInstructions,
    branchEntries,
    signal: new AbortController().signal,
    preparation: {
      firstKeptEntryId: "keep-me",
      messagesToSummarize: [],
      turnPrefixMessages: [],
      isSplitTurn: false,
      tokensBefore: 150_000,
      fileOps: { read: new Set(["src/b.ts"]), written: new Set<string>(), edited: new Set(["src/a.ts"]) },
    },
  } as never;
}

const cfg = defaultConfig().splice;

describe("session_before_compact ledger takeover", () => {
  it("returns a deterministic ledger summary keeping Pi's cut point", () => {
    const branch = [msg("u1", "user"), msg("a1", "assistant"), graft("g1", data())];
    const res = buildLedgerCompaction(event(branch, "manual", "focus on db"), undefined, cfg);
    assert.ok(res?.compaction);
    assert.equal(res.compaction.firstKeptEntryId, "keep-me");
    assert.equal(res.compaction.tokensBefore, 150_000);
    const s = res.compaction.summary;
    for (const needle of [
      "ship feature",
      "bug #12 unresolved",
      "D1: use sqlite",
      "never touch prod",
      "regex parser",
      "run tests",
      "focus on db",
      "Edited: src/a.ts",
    ]) {
      assert.ok(s.includes(needle), `summary missing ${needle}`);
    }
    assert.equal((res.compaction.details as { producer: string }).producer, "pi-graft");
  });

  it("defers to native when there is no ledger state", () => {
    assert.equal(buildLedgerCompaction(event([msg("u1", "user"), msg("a1", "assistant")]), undefined, cfg), undefined);
  });

  it("defers to native when compactTakeover is native", () => {
    const branch = [msg("u1", "user"), msg("a1", "assistant"), graft("g1", data())];
    assert.equal(buildLedgerCompaction(event(branch), undefined, { ...cfg, compactTakeover: "native" }), undefined);
  });

  it("stale ledger defers on threshold but still takes over on overflow", () => {
    const branch: SessionEntry[] = [msg("u1", "user"), msg("a1", "assistant"), graft("g1", data())];
    for (let i = 0; i < 5; i += 1) branch.push(msg(`x${i}`, "assistant"));
    const tight = { ...cfg, compactMaxUncoveredRounds: 2 };
    assert.equal(buildLedgerCompaction(event(branch, "threshold"), undefined, tight), undefined);
    const res = buildLedgerCompaction(event(branch, "overflow"), undefined, tight);
    assert.ok(res?.compaction?.summary.includes("not yet annotated"));
  });

  it("handler never throws and honors a pre-aborted signal", async () => {
    const ac = new AbortController();
    ac.abort();
    const ev = { ...(event([graft("g1", data())]) as object), signal: ac.signal } as never;
    const ctx = { sessionManager: { getSessionFile: () => undefined }, ui: { notify() {} } } as never;
    assert.equal(await handleBeforeCompact(ev, ctx, async () => cfg), undefined);
    const boom = async () => {
      throw new Error("bad config");
    };
    assert.equal(await handleBeforeCompact(event([graft("g1", data())]), ctx, boom), undefined);
  });

  it("ledger delta window tolerates a native CompactionEntry on the branch", () => {
    const compaction = {
      type: "compaction",
      id: "c1",
      parentId: null,
      timestamp: "2026-12-03T10:00:02Z",
      summary: "s",
      firstKeptEntryId: "a1",
      tokensBefore: 1,
    } as unknown as SessionEntry;
    const branch = [msg("u1", "user"), msg("a1", "assistant"), graft("g1", data()), compaction, msg("u2", "user")];
    const win = uncoveredWindow(branch, findLatestEntry(branch));
    assert.deepEqual(
      win.entries.map((e) => e.id),
      ["c1", "u2"],
    );
  });
});

describe("render", () => {
  it("goal block carries open issues and completed work", () => {
    const reduced = reduceGraftEntries([data()]);
    reduced.rolling_state = { in_progress: [], open_issues: ["oi"], completed: ["done1"] };
    const text = buildGoalBlock("g", reduced);
    assert.match(text, /Open issues \(unresolved\):\n- oi/);
    assert.match(text, /Already done:\n- done1/);
  });

  it("ledger summary marks assistant-derived invariants", () => {
    const reduced = reduceGraftEntries([
      data({ invariants: [{ statement: "inv-a", paths: [], authority: "assistant" }] }),
    ]);
    assert.match(renderLedgerSummary(reduced), /inv-a \(assistant-derived\)/);
  });
});

describe("fork seeding", () => {
  it("seeds a watermark so the ledger's first delta window is empty, and carries the session name", () => {
    const dir = mkdtempSync(join(tmpdir(), "pg-seed-"));
    const sm = SessionManager.create("/repo", dir);
    sm.appendMessage({ role: "user", content: [{ type: "text", text: "synthetic turn 1" }], timestamp: 1 } as never);
    sm.appendMessage({
      role: "assistant",
      content: [{ type: "text", text: "ok" }],
      timestamp: 2,
      stopReason: "stop",
    } as never);
    const file = sm.getSessionFile()!;
    const reduced = reduceGraftEntries([data({ recover_hints: { paths: ["src/old.ts"], topics: [], queries: [] } })]);
    assert.ok(reduced.recover_hints);
    seedFork(file, dir, reduced, { gitHead: "abc", dirtyFiles: ["src/a.ts"], sessionName: "my session" });

    const reopened = SessionManager.open(file, dir);
    const branch = reopened.getBranch();
    const latest = findLatestEntry(branch);
    assert.ok(latest);
    assert.equal(latest.data.producer_model, SEED_PRODUCER);
    assert.equal(latest.data.has_human_turn, false);
    assert.equal(latest.data.continuation.goal, "ship feature");
    assert.equal(reopened.getSessionName(), "my session");
    assert.equal(latest.data.recover_hints, undefined, "hints are consumed by the fork, never seeded");
    const win = uncoveredWindow(branch, latest);
    assert.equal(win.entries.filter((e) => e.type === "message").length, 0);
  });

  it("a seed resets reduction instead of re-merging (idempotent across forks)", () => {
    const parent = data({
      has_human_turn: true,
      invariants: [{ statement: "asst-inv", paths: [], authority: "assistant" }],
    });
    const seed = {
      ...reduceGraftEntries([parent]),
      schema_version: 2,
      coverage_start_id: null,
      coverage_end_id: "f1",
      has_human_turn: false,
      git_head: null,
      dirty_files: [],
      producer_model: SEED_PRODUCER,
    } as GraftEntry;
    const once = reduceGraftEntries([parent]);
    const twice = reduceGraftEntries([parent, seed]);
    assert.deepEqual(twice, once);
    assert.equal(
      twice.pitfalls.some((p) => p.statement === "asst-inv"),
      false,
    );
  });
});
