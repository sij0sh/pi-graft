import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, it } from "node:test";
import type { SessionEntry } from "@earendil-works/pi-coding-agent";
import { estimateContextTokens } from "@earendil-works/pi-ai/utils/estimate";
import { compileSplicedFork } from "../src/assemble.ts";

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

    const entries = readFileSync(out.fork, "utf8").trim().split("\n").map((l) => JSON.parse(l) as Record<string, any>);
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
