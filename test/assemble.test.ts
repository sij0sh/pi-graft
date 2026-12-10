import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, it } from "node:test";
import { estimateContextTokens } from "@earendil-works/pi-ai/utils/estimate";
import type { SessionEntry } from "@earendil-works/pi-coding-agent";
import { activeParentTokens, compileSplicedFork, isReadableOrientPath, resolveOrientPath } from "../src/assemble.ts";

const USAGE = {
  input: 12,
  output: 4,
  cacheRead: 0,
  cacheWrite: 0,
  totalTokens: 16,
  cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
};

function msg(
  id: string,
  parentId: string | null,
  role: "user" | "assistant" | "toolResult",
  content: unknown,
  extra: Record<string, unknown> = {},
): SessionEntry {
  return {
    type: "message",
    id,
    parentId,
    timestamp: new Date(Date.UTC(2026, 11, 1, 0, 0, 1)).toISOString(),
    message: { role, content, timestamp: 1, ...extra },
  } as unknown as SessionEntry;
}

describe("compiled fork Pi message shape", () => {
  it("fills usage on retcon's synthetic closing turn so a resumed fork can render", async () => {
    const dir = mkdtempSync(join(tmpdir(), "pg-assemble-"));
    const sessionFile = join(dir, "live.jsonl");
    const header = { type: "session", version: 3, id: "live", timestamp: new Date().toISOString(), cwd: dir };
    const branch = [
      msg("u1", null, "user", [{ type: "text", text: "Run the check." }]),
      msg("a1", "u1", "assistant", [{ type: "toolCall", id: "call-1", name: "bash", arguments: { command: "true" } }], {
        api: "openai-completions",
        provider: "commandcode",
        model: "deepseek/deepseek-v4.1-flash",
        usage: USAGE,
        stopReason: "toolUse",
      }),
      msg("r1", "a1", "toolResult", [{ type: "text", text: "ok" }], {
        toolCallId: "call-1",
        toolName: "bash",
        isError: false,
      }),
    ];
    writeFileSync(sessionFile, [header, ...branch].map((e) => JSON.stringify(e)).join("\n") + "\n");

    const out = await compileSplicedFork({
      cwd: dir,
      sessionFile,
      sessionDir: dir,
      branch,
      provider: "commandcode",
      model: "deepseek/deepseek-v4.1-flash",
      thinking: "low",
      tailRounds: 1,
    });

    const entries = readFileSync(out.fork, "utf8")
      .trim()
      .split("\n")
      .map((l) => JSON.parse(l) as Record<string, any>);
    const messages = entries.filter((e) => e.type === "message").map((e) => e.message as Record<string, any>);
    const assistants = messages.filter((m) => m.role === "assistant");
    assert.ok(assistants.length > 0);
    for (const m of assistants) assert.ok(m.usage, "every assistant message must carry usage");

    const synthetic = assistants.find((m) =>
      (m.content as Array<Record<string, unknown>>).some((c) => c.type === "text" && c.text === "Continuing."),
    );
    assert.ok(synthetic, "retcon's synthetic closing turn is present");
    assert.deepEqual(synthetic.usage, {
      input: 0,
      output: 0,
      cacheRead: 0,
      cacheWrite: 0,
      totalTokens: 0,
      cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
    });
    assert.equal(synthetic.api, "openai-completions");
    assert.equal(synthetic.provider, "commandcode");
    assert.equal(synthetic.model, "deepseek/deepseek-v4.1-flash");
    assert.doesNotThrow(() => estimateContextTokens(messages as never));
  });
});

describe("fork usage + orient paths", () => {
  it("zeroes replayed tail usage so Pi does not inherit the parent's context size", async () => {
    const dir = mkdtempSync(join(tmpdir(), "pg-assemble-"));
    const sessionFile = join(dir, "live.jsonl");
    const header = { type: "session", version: 3, id: "live", timestamp: new Date().toISOString(), cwd: dir };
    const big = { ...USAGE, input: 200_000, totalTokens: 209_334 };
    const branch = [
      msg("u1", null, "user", [{ type: "text", text: "Keep this apples to apples." }]),
      msg("a1", "u1", "assistant", [{ type: "text", text: "Done." }], {
        api: "openai-completions",
        provider: "commandcode",
        model: "deepseek/deepseek-v4.1-flash",
        usage: big,
        stopReason: "stop",
      }),
    ];
    writeFileSync(sessionFile, [header, ...branch].map((e) => JSON.stringify(e)).join("\n") + "\n");
    const out = await compileSplicedFork({
      cwd: dir,
      sessionFile,
      sessionDir: dir,
      branch,
      provider: "commandcode",
      model: "deepseek/deepseek-v4.1-flash",
      thinking: "low",
      tailRounds: 1,
    });
    assert.ok(out.tailAppended > 0);
    const messages = readFileSync(out.fork, "utf8")
      .trim()
      .split("\n")
      .map((l) => JSON.parse(l) as Record<string, any>)
      .filter((e) => e.type === "message")
      .map((e) => e.message as Record<string, any>);
    const replayed = messages.find((m) => m.role === "assistant" && m.content.some((c: any) => c.text === "Done."));
    assert.ok(replayed, "tail replayed");
    assert.equal(replayed.usage.totalTokens, 0);
    assert.equal(replayed.usage.input, 0);
    assert.ok(estimateContextTokens(messages as never).tokens < 100_000, "estimate no longer anchors on parent usage");
    assert.ok(out.parentApproxTokens !== undefined && out.parentApproxTokens > 0);
  });

  it("drops binaries, directories, and missing files from orient paths", () => {
    const dir = mkdtempSync(join(tmpdir(), "pg-orient-"));
    mkdirSync(join(dir, "src"));
    writeFileSync(join(dir, "src/a.ts"), "export const a = 1;\n");
    writeFileSync(join(dir, "src/blob.dat"), Buffer.from([0x41, 0x00, 0x42]));
    writeFileSync(join(dir, "x.PNG"), "not really a png");
    assert.equal(isReadableOrientPath(dir, "src/a.ts"), true);
    assert.equal(isReadableOrientPath(dir, "x.PNG"), false);
    assert.equal(isReadableOrientPath(dir, "src/blob.dat"), false);
    assert.equal(isReadableOrientPath(dir, "src/"), false);
    assert.equal(isReadableOrientPath(dir, "src"), false);
    assert.equal(isReadableOrientPath(dir, "gone.ts"), false);
  });

  it("resolveOrientPath normalizes multi-repo prefixes by repo alias and drops other repos", () => {
    const root = mkdtempSync(join(tmpdir(), "pg-multi-"));
    const repo = join(root, "repo"); // basename is "repo", like retcon-bench clones
    mkdirSync(join(repo, "src"), { recursive: true });
    mkdirSync(join(repo, ".git"), { recursive: true });
    writeFileSync(join(repo, "package.json"), JSON.stringify({ name: "@scope/retcon" }));
    writeFileSync(join(repo, ".git/config"), '[remote "origin"]\n\turl = git@github.com:org/retcon-alt.git\n');
    writeFileSync(join(repo, "src/historic.ts"), "export const h = 1;\n");
    writeFileSync(join(repo, "src/index.ts"), "export const i = 1;\n");

    assert.equal(resolveOrientPath(repo, "src/historic.ts"), "src/historic.ts");
    assert.equal(resolveOrientPath(repo, "./src/historic.ts"), "src/historic.ts");
    assert.equal(resolveOrientPath(repo, "retcon/src/historic.ts"), "src/historic.ts");
    assert.equal(resolveOrientPath(repo, "retcon-alt/src/historic.ts"), "src/historic.ts");
    assert.equal(resolveOrientPath(repo, "repo/src/historic.ts"), "src/historic.ts");
    assert.equal(resolveOrientPath(repo, join(repo, "src/historic.ts")), "src/historic.ts");
    // Other-repo path must NOT mis-resolve onto this repo's src/index.ts
    assert.equal(resolveOrientPath(repo, "pi-graft/src/index.ts"), undefined);
    assert.equal(resolveOrientPath(repo, "/etc/passwd"), undefined);
    assert.equal(resolveOrientPath(repo, "../outside.ts"), undefined);
  });

  it("native summary receives trimmed middle messages when maxTailTokens cuts the tail", async () => {
    const dir = mkdtempSync(join(tmpdir(), "pg-trim-ns-"));
    const sessionFile = join(dir, "live.jsonl");
    const header = { type: "session", version: 3, id: "live", timestamp: new Date().toISOString(), cwd: dir };
    const big = "x".repeat(4_000);
    const branch = [
      msg("u1", null, "user", [{ type: "text", text: "round 1 early detail" }], { timestamp: 10 }),
      msg("a1", "u1", "assistant", [{ type: "text", text: `r1 ${big}` }], {
        timestamp: 20,
        api: "openai-completions",
        provider: "commandcode",
        model: "deepseek/deepseek-v4.1-flash",
        usage: USAGE,
        stopReason: "stop",
      }),
      msg("u2", "a1", "user", [{ type: "text", text: "round 2 middle detail" }], { timestamp: 30 }),
      msg("a2", "u2", "assistant", [{ type: "text", text: `r2 ${big}` }], {
        timestamp: 40,
        api: "openai-completions",
        provider: "commandcode",
        model: "deepseek/deepseek-v4.1-flash",
        usage: USAGE,
        stopReason: "stop",
      }),
      msg("u3", "a2", "user", [{ type: "text", text: "round 3 final" }], { timestamp: 50 }),
      msg("a3", "u3", "assistant", [{ type: "text", text: "r3 short" }], {
        timestamp: 60,
        api: "openai-completions",
        provider: "commandcode",
        model: "deepseek/deepseek-v4.1-flash",
        usage: USAGE,
        stopReason: "stop",
      }),
    ];
    writeFileSync(sessionFile, [header, ...branch].map((e) => JSON.stringify(e)).join("\n") + "\n");

    let summarizedCount = 0;
    const out = await compileSplicedFork({
      cwd: dir,
      sessionFile,
      sessionDir: dir,
      branch,
      provider: "commandcode",
      model: "deepseek/deepseek-v4.1-flash",
      thinking: "low",
      tailRounds: 4, // would grab all 6 messages pre-trim
      maxTailTokens: 200, // trims down to only round 3 (2 messages)
      nativeSummary: {
        mode: "always",
        maxTokens: 500,
        staleRounds: 8,
        summarize: async (req) => {
          summarizedCount = req.messages.length;
          return { text: "summary of r1+r2", rawChars: 16, clipped: false };
        },
      },
    });
    assert.equal(out.nativeSummary?.status, "ok");
    assert.equal(out.tailAppended, 2, "only round 3 survives maxTailTokens");
    assert.equal(summarizedCount, 4, "rounds 1 and 2 are summarized instead of dropped into a gap");
  });

  it("parent span starts at the latest compaction's first kept entry", () => {
    const branch = [
      msg("u1", null, "user", [{ type: "text", text: "x".repeat(3_600) }]),
      { type: "compaction", id: "c1", parentId: "u1", timestamp: "t", summary: "s".repeat(36), firstKeptEntryId: "u2" },
      msg("u2", "c1", "user", [{ type: "text", text: "y" }]),
    ] as unknown as SessionEntry[];
    assert.ok(activeParentTokens(branch) < 50);
  });
});
