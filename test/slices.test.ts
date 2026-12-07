import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, it } from "node:test";
import type { SessionEntry } from "@earendil-works/pi-coding-agent";
import { compileSplicedFork } from "../src/assemble.ts";
import { ENTRY_CUSTOM_TYPE, type GraftEntryV1, type RecoverHints } from "../src/schema.ts";
import { recoverFromPriorSlices } from "../src/slices.ts";

let t = 0;
const ts = () => new Date(Date.UTC(2026, 11, 1, 0, 0, t++)).toISOString();
type E = Record<string, unknown> & { id: string };

const user = (id: string, parentId: string | null, text: string): E => ({
  type: "message", id, parentId, timestamp: ts(), message: { role: "user", content: [{ type: "text", text }], timestamp: t },
});
const say = (id: string, parentId: string, text: string): E => ({
  type: "message", id, parentId, timestamp: ts(),
  message: { role: "assistant", content: [{ type: "text", text }], stopReason: "stop", provider: "anthropic", model: "m", timestamp: t },
});
const call = (id: string, parentId: string, callId: string, path: string): E => ({
  type: "message", id, parentId, timestamp: ts(),
  message: { role: "assistant", content: [{ type: "toolCall", id: callId, name: "read", arguments: { path } }], stopReason: "toolUse", timestamp: t },
});
const result = (id: string, parentId: string, callId: string, text: string): E => ({
  type: "message", id, parentId, timestamp: ts(),
  message: { role: "toolResult", toolCallId: callId, toolName: "read", content: [{ type: "text", text }], isError: false, timestamp: t },
});
const compaction = (id: string, parentId: string): E => ({ type: "compaction", id, parentId, timestamp: ts(), summary: "s", firstKeptEntryId: parentId, tokensBefore: 1 });

function graft(id: string, parentId: string, end: string, over: Partial<GraftEntryV1>): E {
  const data: GraftEntryV1 = {
    schema_version: 1, coverage_start_id: null, coverage_end_id: end, has_human_turn: true, git_head: null,
    dirty_files: [], producer_model: "test", topics: [], decisions: [], pitfalls: [], invariants: [], dead_ends: [],
    key_files: [], rolling_state: { goal: "g", completed: [], in_progress: [], open_issues: [], next_step: "n" }, ...over,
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
      decisions: [{ id: "D1", statement: "Use integer cents for all billing math", status: "active", paths: ["src/billing.ts"] }],
      dead_ends: [{ approach: "toFixed(2) formatting", reason: "rounds half-even inconsistently", paths: ["src/billing.ts"] }],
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

const HINTS: RecoverHints = { paths: ["src/billing.ts"], topics: ["billing"], queries: ["toCents rounding cent drift"] };

describe("prior-slice recovery", () => {
  it("scores the billing slice, recovers fresh-read paths + tool-free conclusions within budget", () => {
    const fx = pivotFixture();
    const rec = recoverFromPriorSlices({ sessionFile: fx.sessionFile, cwd: fx.repo, hints: HINTS });
    assert.ok(rec);
    assert.deepEqual(rec.slices[0], 0, "slice 1 (billing) ranks first");
    assert.deepEqual(rec.files, ["src/billing.ts"]);
    assert.ok(rec.decisions.some((d) => /integer cents/.test(d)));
    assert.ok(rec.dead_ends.some((d) => /toFixed/.test(d)));
    assert.ok(rec.hypotheses.some((h) => /Math\.floor/.test(h)), "assistant conclusion recovered");
    assert.ok(!rec.hypotheses.some((h) => /STALE/.test(h)), "tool results never recovered");
    assert.ok(!rec.hypotheses.some((h) => /Session TTL/.test(h)), "unrelated slice not recovered");
    assert.ok(rec.approxTokens <= 4_000);
  });

  it("budget caps tier-2 lines; no hints or no prior slices recover nothing", () => {
    const fx = pivotFixture();
    const tight = recoverFromPriorSlices({ sessionFile: fx.sessionFile, cwd: fx.repo, hints: HINTS, maxRecoveredTokens: 20 });
    assert.ok(tight);
    assert.ok(tight.approxTokens <= 20);
    assert.equal(tight.hypotheses.length, 0);
    assert.equal(recoverFromPriorSlices({ sessionFile: fx.sessionFile, cwd: fx.repo, hints: undefined }), undefined);
    assert.equal(
      recoverFromPriorSlices({ sessionFile: fx.sessionFile, cwd: fx.repo, hints: { paths: [], topics: ["payments-ui"], queries: [] } }),
      undefined,
    );
  });

  it("missing files are not offered for a live read", () => {
    const fx = pivotFixture();
    const rec = recoverFromPriorSlices({ sessionFile: fx.sessionFile, cwd: fx.repo, hints: HINTS, fileExists: () => false });
    assert.deepEqual(rec?.files, []);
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
    const lines = text.split("\n").filter(Boolean).map((l) => JSON.parse(l) as Record<string, any>);
    const msgs = lines.filter((l) => l.type === "message").map((l) => l.message);
    const all = JSON.stringify(msgs);
    assert.ok(all.includes("FRESH"), "billing.ts read live from disk");
    assert.ok(!all.includes("STALE"), "slice-1 toolResult never replayed");
    assert.ok(!msgs.some((m) => m.role === "toolResult" && m.toolCallId === "c1"));
    assert.match(all, /Use integer cents for all billing math/);
    assert.match(all, /Ruled out/);
    const seed = lines.filter((l) => l.type === "custom" && l.customType === ENTRY_CUSTOM_TYPE).at(-1);
    assert.ok(seed);
    assert.equal(seed.data.recover_hints, undefined);
  });
});
