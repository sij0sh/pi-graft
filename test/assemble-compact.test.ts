import assert from "node:assert/strict";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { describe, it } from "node:test";
import type { SessionBeforeCompactEvent } from "@earendil-works/pi-coding-agent";
import { compileSplicedFork, resolveOrientPath } from "../src/assemble.ts";
import { buildLedgerCompaction, handleBeforeCompact } from "../src/compact.ts";
import { defaultConfig } from "../src/config.ts";
import { nativeSummaryInput, stripDecisionIds, survivingTailDropCount } from "../src/native-summary.ts";
import { parsePiSession } from "../src/pi-session.ts";
import { ENTRY_CUSTOM_TYPE, isSeedEntry, SEED_PRODUCER } from "../src/schema.ts";
import { recoverFromPriorSlices } from "../src/slices.ts";
import {
  makeAssistantEntry,
  makeGraftCustomEntry,
  makeGraftData,
  makeMockHost,
  makeToolResultEntry,
  makeUserEntry,
  withTempDir,
  writeSessionJsonl,
} from "./_helpers.ts";

describe("compileSplicedFork, orient paths & signed-API dialect", () => {
  it("compiles a seeded Pi fork via @retcon/core and preserves signed openai-responses dialect", async () => {
    await withTempDir(async (dir) => {
      const repoDir = join(dir, "my-repo");
      const sessDir = join(dir, "sessions");
      mkdirSync(join(repoDir, "src"), { recursive: true });
      writeFileSync(join(repoDir, "package.json"), JSON.stringify({ name: "@org/my-pkg" }));
      writeFileSync(join(repoDir, "src/app.ts"), "export const answer = 42;\n");

      // Orient path: strips matching repo alias, rejects traversal
      assert.equal(resolveOrientPath(repoDir, "my-pkg/src/app.ts"), "src/app.ts");
      assert.equal(resolveOrientPath(repoDir, "other-repo/src/app.ts"), undefined);
      assert.equal(resolveOrientPath(repoDir, "../escape.ts"), undefined);

      const branch = [
        makeUserEntry("u1", null, "inspect app.ts", 10),
        makeAssistantEntry("a1", "u1", "checked app.ts", {
          ts: 20,
          api: "openai-responses",
          provider: "meta",
          model: "muse-ember-1.1",
        }),
        makeGraftCustomEntry(
          "g1",
          "a1",
          makeGraftData({
            coverage_end_id: "a1",
            key_files: [{ path: "src/app.ts", role: "target" }],
            continuation: { goal: "refactor app", approach: "keep simple", next_step: "ship" },
          }),
        ),
      ];

      const res = await compileSplicedFork({
        cwd: repoDir,
        sessionFile: undefined,
        sessionDir: sessDir,
        branch,
        provider: "meta",
        model: "muse-ember-1.1",
        thinking: "high",
        tailRounds: 2,
      });

      assert.equal(existsSync(res.fork), true);
      assert.equal(res.thinkingStripped, true); // inferred openai-responses never uses plaintext_inject
      assert.ok(res.files.includes("src/app.ts"));
      const parsed = parsePiSession(readFileSync(res.fork, "utf8"));
      const seed = parsed.entries.find((e) => e.type === "custom" && e.customType === ENTRY_CUSTOM_TYPE);
      assert.ok(seed && isSeedEntry(seed.data));
    });
  });
});

describe("native-summary helpers", () => {
  it("strips summarizer D# labels, computes surviving tail drop count, and promotes fork Turn 1 brief", () => {
    assert.equal(stripDecisionIds("- **D4** (new): Use postgres\n- **D5: Keep v2**"), "- Use postgres\n- **Keep v2**");

    const rawTail = [
      { role: "user", content: "old", timestamp: 1 },
      { role: "user", content: "recent", timestamp: 2 },
      { role: "assistant", content: [{ type: "text", text: "ok" }], timestamp: 3 },
    ];
    assert.equal(survivingTailDropCount(rawTail, [rawTail[1]!, rawTail[2]!]), 2);

    const seed = makeGraftData({ producer_model: SEED_PRODUCER, coverage_end_id: "syn2" });
    const branch = [
      makeUserEntry("syn1", null, "Opening brief from fork", 1),
      makeAssistantEntry("syn2", "syn1", "orientation reads", { ts: 2 }),
      makeGraftCustomEntry("seed1", "syn2", seed),
      makeUserEntry("u2", "seed1", "new work 1", 3),
      makeAssistantEntry("a2", "u2", "reply 1", { ts: 4 }),
      makeUserEntry("u3", "a2", "tail turn", 5),
    ];
    const span = nativeSummaryInput(branch, 1);
    assert.equal(span.previousSummary, "Opening brief from fork");
    assert.equal(span.messages.length, 2); // u2 + a2; synthetic prefix skipped, tail u3 dropped
  });
});

describe("compact takeover", () => {
  const makeEvent = (
    branchEntries: ReturnType<typeof makeMockHost>["branch"],
    reason: SessionBeforeCompactEvent["reason"],
  ) =>
    ({
      reason,
      branchEntries,
      preparation: {
        firstKeptEntryId: branchEntries.at(-1)?.id ?? "e1",
        tokensBefore: 60_000,
        fileOps: { read: new Set<string>(), written: new Set<string>(), edited: new Set<string>() },
      },
      signal: new AbortController().signal,
    }) as unknown as SessionBeforeCompactEvent;

  it("takes over when fresh, refreshes stale branch on threshold, runs zero-LLM on overflow, and defers when empty", async () => {
    const branch = [
      makeUserEntry("u1", null, "goal"),
      makeAssistantEntry("a1", "u1", "r1"),
      makeGraftCustomEntry(
        "g1",
        "a1",
        makeGraftData({ coverage_end_id: "a1", continuation: { goal: "g", approach: "", next_step: "n" } }),
      ),
      makeUserEntry("u2", "g1", "more"),
      makeAssistantEntry("a2", "u2", "r2"),
    ];
    const cfg = defaultConfig().splice;

    // Empty branch defers to native
    assert.equal(
      buildLedgerCompaction(makeEvent([makeUserEntry("u1", null, "hi")], "overflow"), undefined, cfg),
      undefined,
    );

    // Overflow never calls refresh even when stale
    const host = makeMockHost({ branch });
    let refreshed = 0;
    const overflowRes = await handleBeforeCompact(
      makeEvent(branch, "overflow"),
      host.ctx,
      async () => ({ ...cfg, compactMaxUncoveredRounds: 0 }),
      async () => {
        refreshed += 1;
      },
    );
    assert.equal(refreshed, 0);
    assert.ok(overflowRes?.compaction?.summary.includes("g"));

    // Threshold refreshes once when uncoveredRounds > 0
    await handleBeforeCompact(
      makeEvent(branch, "threshold"),
      host.ctx,
      async () => cfg,
      async () => {
        refreshed += 1;
      },
    );
    assert.equal(refreshed, 1);
  });
});

describe("prior-slice recovery", () => {
  it("scores prior slices without replaying tool outputs and respects skipDecisions + token budget", async () => {
    await withTempDir(async (dir) => {
      writeFileSync(join(dir, "auth.ts"), "export const token = 1;\n");
      const s1 = join(dir, "s1.jsonl");
      const s2 = join(dir, "s2.jsonl");
      writeSessionJsonl(s1, { id: "s1", cwd: dir }, [
        makeUserEntry("u1", null, "debug oauth login failure in auth.ts", 1),
        makeAssistantEntry("a1", "u1", "", {
          ts: 2,
          toolCalls: [{ type: "toolCall", id: "c1", name: "read", arguments: { path: "auth.ts" } }],
        }),
        makeToolResultEntry("tr1", "a1", "c1", "read", "STALE_TOOL_OUTPUT_SECRET", false, 3),
        makeAssistantEntry("a2", "tr1", "oauth login failed due to clock skew", { ts: 4 }),
        makeGraftCustomEntry(
          "g1",
          "a2",
          makeGraftData({
            coverage_end_id: "a2",
            topics: ["oauth"],
            key_files: [{ path: "auth.ts", role: "target" }],
            decisions: [
              { id: "D1", statement: "Keep 30s leeway", status: "active", paths: ["auth.ts"] },
              { id: "D2", statement: "Superseded choice", status: "active", paths: ["auth.ts"] },
            ],
          }),
        ),
      ]);
      writeSessionJsonl(s2, { id: "s2", cwd: dir, parentSession: s1 }, [
        makeUserEntry("u2", null, "now working on billing", 5),
        makeAssistantEntry("a3", "u2", "done", { ts: 6 }),
      ]);

      const rec = recoverFromPriorSlices({
        sessionFile: s2,
        cwd: dir,
        hints: { paths: ["auth.ts"], topics: ["oauth"], queries: ["clock skew"] },
        skipDecisions: { ids: new Set(["D2"]), statements: new Set() },
        maxRecoveredTokens: 400,
      });

      assert.ok(rec);
      assert.deepEqual(rec.files, ["auth.ts"]);
      assert.ok(rec.decisions.some((d) => d.includes("30s leeway")));
      assert.equal(
        rec.decisions.some((d) => d.includes("Superseded choice")),
        false,
      );
      assert.ok(rec.hypotheses.some((h) => h.includes("clock skew")));
      assert.equal(JSON.stringify(rec).includes("STALE_TOOL_OUTPUT_SECRET"), false);
    });
  });
});
