import assert from "node:assert/strict";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { describe, it } from "node:test";
import type { SessionBeforeCompactEvent } from "@earendil-works/pi-coding-agent";
import { compileSplicedFork, resolveOrientPath } from "../src/assemble.ts";
import { buildLedgerCompaction, handleBeforeCompact } from "../src/compact.ts";
import { defaultConfig } from "../src/config.ts";
import { parsePiSession } from "../src/pi-session.ts";
import { ENTRY_CUSTOM_TYPE, isSeedEntry } from "../src/schema.ts";
import {
  makeAssistantEntry,
  makeGraftCustomEntry,
  makeGraftData,
  makeMockHost,
  makeUserEntry,
  withTempDir,
} from "./_helpers.ts";

describe("compileSplicedFork, unified Turn 1/2/3 layout & critical tool replay", () => {
  it("places the checkpoint brief in Turn 1, live reads in Turn 2a, replayed critical tools in Turn 2b, and a concise anchor in Turn 3", async () => {
    await withTempDir(async (dir) => {
      // Built dynamically so the fake credential never appears as a literal (gitleaks).
      const fakeSecret = ["sk", "1234567890abcdef123456"].join("-");
      const repoDir = join(dir, "my-repo");
      const sessDir = join(dir, "sessions");
      mkdirSync(join(repoDir, "src"), { recursive: true });
      writeFileSync(join(repoDir, "package.json"), JSON.stringify({ name: "@org/my-pkg" }));
      writeFileSync(join(repoDir, "src/app.ts"), "export const answer = 42;\n");
      writeFileSync(join(repoDir, "src/promoted.ts"), "export const fresh = true;\n");
      writeFileSync(join(repoDir, "src/dep.ts"), "export const dep = 1;\n");
      writeFileSync(join(repoDir, "src/next.ts"), "export const next = 2;\n");

      // Orient path: strips matching repo alias, rejects traversal
      assert.equal(resolveOrientPath(repoDir, "my-pkg/src/app.ts"), "src/app.ts");
      assert.equal(resolveOrientPath(repoDir, "other-repo/src/app.ts"), undefined);
      assert.equal(resolveOrientPath(repoDir, "../escape.ts"), undefined);

      const branch = [
        makeUserEntry("u1", null, "inspect app.ts", 10),
        makeAssistantEntry("a1", "u1", "", {
          ts: 20,
          api: "openai-responses",
          provider: "meta",
          model: "muse-ember-1.1",
          toolCalls: [
            { type: "toolCall", id: "tc-read", name: "read", arguments: { path: "src/promoted.ts" } },
            { type: "toolCall", id: "tc-bash", name: "bash", arguments: { command: "npm test" } },
            { type: "toolCall", id: "tc-tail", name: "bash", arguments: { command: "git status" } },
          ],
        }),
        {
          type: "message",
          id: "tr-read",
          parentId: "a1",
          timestamp: new Date(21).toISOString(),
          message: {
            role: "toolResult",
            toolCallId: "tc-read",
            toolName: "read",
            content: [{ type: "text", text: "stale disk text" }],
            isError: false,
            timestamp: 21,
          },
        },
        {
          type: "message",
          id: "tr-bash",
          parentId: "tr-read",
          timestamp: new Date(22).toISOString(),
          message: {
            role: "toolResult",
            toolCallId: "tc-bash",
            toolName: "bash",
            content: [{ type: "text", text: `FAIL in ${repoDir}/src/app.ts token=${fakeSecret}` }],
            isError: true,
            timestamp: 22,
          },
        },
        makeGraftCustomEntry(
          "g1",
          "tr-bash",
          makeGraftData({
            coverage_end_id: "tr-bash",
            key_files: [
              { path: "src/app.ts", role: "target" },
              { path: "src/dep.ts", role: "dependency" },
              { path: "src/next.ts", role: "reference" },
            ],
            invariants: [
              { statement: "Never break API", paths: [], authority: "human" },
              { statement: "Keep helper pure", paths: [], authority: "assistant" },
            ],
            pitfalls: [{ id: "P1", statement: "Skipping tests -> broken build", status: "active", paths: [] }],
            summary: "Investigated failing test suite in app.ts.",
            critical_tool_calls: [
              { ref: "tr-read", why: "promoted to live read" },
              { ref: "tr-bash", why: "failing test output" },
              { ref: "tr-tail", why: "already in tail" },
            ],
            continuation: { goal: "refactor app", approach: "keep simple", next_step: "update src/next.ts and ship" },
          }),
        ),
        makeUserEntry("u2", "g1", "check status", 30),
        makeAssistantEntry("a2", "u2", "", {
          ts: 31,
          toolCalls: [{ type: "toolCall", id: "tc-tail", name: "bash", arguments: { command: "git status" } }],
        }),
        {
          type: "message",
          id: "tr-tail",
          parentId: "a2",
          timestamp: new Date(32).toISOString(),
          message: {
            role: "toolResult",
            toolCallId: "tc-tail",
            toolName: "bash",
            content: [{ type: "text", text: "clean" }],
            isError: false,
            timestamp: 32,
          },
        },
        makeAssistantEntry("a3", "tr-tail", "checked", { ts: 33 }),
      ] as never;

      const res = await compileSplicedFork({
        cwd: repoDir,
        sessionFile: undefined,
        sessionDir: sessDir,
        branch,
        provider: "meta",
        model: "muse-ember-1.1",
        thinking: "high",
        tailRounds: 1,
      });

      assert.equal(existsSync(res.fork), true);
      assert.equal(res.thinkingStripped, true);
      assert.ok(res.files.includes("src/app.ts"));
      assert.ok(res.files.includes("src/promoted.ts"), "critical read call should promote to Turn 2a live read");
      assert.ok(res.files.includes("src/next.ts"), "key_file named in next_step should preload");
      assert.ok(!res.files.includes("src/dep.ts"), "unrelated dependency key_file should stay out of Turn 2a");

      const parsed = parsePiSession(readFileSync(res.fork, "utf8"));
      const seed = parsed.entries.find((e) => e.type === "custom" && e.customType === ENTRY_CUSTOM_TYPE);
      assert.ok(seed && isSeedEntry(seed.data));

      const msgs = parsed.entries.filter((e) => e.type === "message").map((e) => e.message as Record<string, unknown>);
      const turn1Text = (msgs[0]!.content as Array<{ text: string }>)[0]?.text ?? "";
      assert.match(turn1Text, /refactor app/);
      assert.match(turn1Text, /Never break API/);
      assert.match(turn1Text, /Keep helper pure \(assistant-derived\)/);
      assert.match(turn1Text, /Pitfalls:/);
      assert.match(turn1Text, /Summary:\nInvestigated failing test suite in app\./);
      assert.match(turn1Text, /Key files on disk:\n- src\/dep\.ts \[dependency\]/);
      assert.ok(
        turn1Text.indexOf("Pitfalls:") < turn1Text.indexOf("Summary:"),
        "Summary must follow Pitfalls in Turn 1",
      );

      // Replayed Turn 2b tool output: sanitized & tail-deduplicated
      const replayedBash = msgs.find(
        (m) => m.role === "toolResult" && m.toolName === "bash" && JSON.stringify(m.content).includes("FAIL in"),
      );
      assert.ok(replayedBash, "Turn 2b should replay non-file critical_tool_calls");
      const replayedText = JSON.stringify(replayedBash!.content);
      assert.ok(!replayedText.includes(repoDir), "cwd must be sanitized");
      assert.ok(!replayedText.includes(fakeSecret), "secret must be redacted");
      assert.ok(replayedText.includes("[REDACTED]"));

      // Turn 3 closing_anchor is a concise branch/next-step anchor without the checkpoint brief.
      const closing = msgs.find(
        (m) => m.role === "assistant" && JSON.stringify(m.content).includes("Context refreshed from session lineage"),
      );
      assert.ok(closing);
      const closingText = JSON.stringify(closing!.content);
      assert.match(closingText, /Context refreshed from session lineage\./);
      assert.match(closingText, /- Branch:/);
      assert.match(closingText, /- Next: update src\/next\.ts and ship/);
      assert.doesNotMatch(closingText, /Summary:|Pitfalls:|Never break API|Keep helper pure/);
    });
  });

  it("skips lockfiles from Turn 2a preload and downgrades oversized single-file reads to a header preview", async () => {
    await withTempDir(async (dir) => {
      const repoDir = join(dir, "repo");
      const sessDir = join(dir, "sessions");
      mkdirSync(join(repoDir, "src"), { recursive: true });
      writeFileSync(join(repoDir, "package.json"), JSON.stringify({ name: "repo" }));
      writeFileSync(join(repoDir, "package-lock.json"), JSON.stringify({ lockfileVersion: 3 }));
      writeFileSync(join(repoDir, "src/app.ts"), "export const app = 1;\n");
      writeFileSync(join(repoDir, "src/big.ts"), "export const big = 1;\n".repeat(500));

      const branch = [
        makeUserEntry("u1", null, "inspect app.ts", 10),
        makeAssistantEntry("a1", "u1", "ok", { ts: 20 }),
        makeGraftCustomEntry(
          "g1",
          "a1",
          makeGraftData({
            coverage_end_id: "a1",
            key_files: [
              { path: "src/app.ts", role: "target" },
              { path: "package-lock.json", role: "target" },
              { path: "src/big.ts", role: "target" },
            ],
            continuation: { goal: "keep app healthy", approach: "", next_step: "inspect src/app.ts" },
          }),
        ),
        makeUserEntry("u2", "g1", "go", 30),
        makeAssistantEntry("a2", "u2", "done", { ts: 31 }),
      ] as never;

      const res = await compileSplicedFork({
        cwd: repoDir,
        sessionFile: undefined,
        sessionDir: sessDir,
        branch,
        provider: "meta",
        model: "muse-ember-1.1",
        thinking: "high",
        tailRounds: 1,
      });

      assert.ok(res.files.includes("src/app.ts"));
      assert.ok(res.files.includes("src/big.ts"));
      assert.ok(!res.files.includes("package-lock.json"), "lockfiles must stay out of Turn 2a live reads");

      const parsed = parsePiSession(readFileSync(res.fork, "utf8"));
      const seed = parsed.entries.find((e) => e.type === "custom" && e.customType === ENTRY_CUSTOM_TYPE);
      assert.ok(seed && isSeedEntry(seed.data));
      const msgs = parsed.entries.filter((e) => e.type === "message").map((e) => e.message as Record<string, unknown>);
      const turn1Text = (msgs[0]!.content as Array<{ text: string }>)[0]?.text ?? "";
      assert.match(turn1Text, /Key files on disk:\n- package-lock\.json \[target\]/);

      const readTexts = msgs
        .filter((m) => m.role === "toolResult" && m.toolName === "read")
        .map((m) => JSON.stringify(m.content));
      assert.ok(readTexts.some((t) => t.includes("export const app = 1;")));
      const bigRead = readTexts.find((t) => t.includes("export const big = 1;"));
      assert.ok(bigRead, "oversized target file should still preload a header preview");
      assert.ok(bigRead.length < 6_000, "oversized single file must downgrade to a header preview, not whole file");
    });
  });
});

describe("compact overflow shim", () => {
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
      },
      signal: new AbortController().signal,
    }) as unknown as SessionBeforeCompactEvent;

  it("renders checkpoint zero-LLM on overflow/fresh threshold and returns undefined on empty ledger", async () => {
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

    assert.equal(
      buildLedgerCompaction(makeEvent([makeUserEntry("u1", null, "hi")], "overflow"), undefined, cfg),
      undefined,
    );

    const host = makeMockHost({ branch });
    const overflowRes = await handleBeforeCompact(makeEvent(branch, "overflow"), host.ctx, async () => ({
      ...cfg,
      compactMaxUncoveredRounds: 0,
    }));
    assert.ok(overflowRes?.compaction?.summary.includes("g"));

    // Stale threshold compaction defers to Pi native compactor
    const staleThreshold = await handleBeforeCompact(makeEvent(branch, "threshold"), host.ctx, async () => ({
      ...cfg,
      compactMaxUncoveredRounds: 0,
    }));
    assert.equal(staleThreshold, undefined);
  });
});
