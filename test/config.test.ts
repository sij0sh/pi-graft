import assert from "node:assert/strict";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { describe, it } from "node:test";
import { defaultConfig, loadConfig } from "../src/config.ts";
import { withTempDir } from "./_helpers.ts";

describe("config precedence, validation & model roles", () => {
  it("uses the widened default extraction budget and thinking-stripped tail budget", () => {
    assert.equal(defaultConfig().extract.maxTokens, 16_384);
    assert.equal(defaultConfig().splice.maxTailTokens, 5_000);
  });

  it("layers defaults < global pi-graft.json", async () => {
    await withTempDir(async (dir) => {
      const agentDir = join(dir, "agent");
      mkdirSync(agentDir, { recursive: true });
      const prevAgent = process.env.PI_CODING_AGENT_DIR;
      process.env.PI_CODING_AGENT_DIR = agentDir;
      try {
        assert.equal((await loadConfig()).extract.maxTokens, 16_384);
        writeFileSync(
          join(agentDir, "pi-graft.json"),
          JSON.stringify({ extract: { maxTokens: 4096, model: { provider: "g", id: "ex" } } }),
        );
        const loaded = await loadConfig();
        assert.equal(loaded.extract.maxTokens, 4096);
        assert.equal(loaded.extract.model?.id, "ex");
        assert.equal(loaded.splice.maxTailTokens, 5_000);
      } finally {
        if (prevAgent === undefined) delete process.env.PI_CODING_AGENT_DIR;
        else process.env.PI_CODING_AGENT_DIR = prevAgent;
      }
    });
  });

  it("rejects unknown keys (incl. removed brief/models), invalid bounds, and half-set model pairs", async () => {
    const badFiles: Array<[Record<string, unknown>, RegExp]> = [
      [{ ledger: { enabled: true } }, /unknown setting/],
      [{ brief: { nativeSummary: "off" } }, /unknown setting/],
      [{ models: { extract: { provider: "g", id: "ex" } } }, /unknown setting/],
      [{ splice: { idleThresholdPercent: 25 } }, /unknown setting/],
      [{ splice: { shrinkageRatio: 1.2 } }, /\(0, 1\)/],
      [{ extract: { model: { provider: "only-provider" } } }, /both provider and id/],
    ];
    await withTempDir(async (dir) => {
      const agentDir = join(dir, "agent");
      mkdirSync(agentDir, { recursive: true });
      const prevAgent = process.env.PI_CODING_AGENT_DIR;
      process.env.PI_CODING_AGENT_DIR = agentDir;
      try {
        for (const [payload, pattern] of badFiles) {
          writeFileSync(join(agentDir, "pi-graft.json"), JSON.stringify(payload));
          await assert.rejects(() => loadConfig(), pattern);
        }
      } finally {
        if (prevAgent === undefined) delete process.env.PI_CODING_AGENT_DIR;
        else process.env.PI_CODING_AGENT_DIR = prevAgent;
      }
    });
  });

  it("package manifest exposes direct TS extension and published @retcon/core semver", () => {
    const pkg = JSON.parse(readFileSync(new URL("../package.json", import.meta.url), "utf8"));
    assert.equal(pkg.name, "pi-graft");
    assert.deepEqual(pkg.pi?.extensions, ["./src/index.ts"]);
    assert.equal(pkg.exports?.["."], "./src/index.ts");
    assert.deepEqual(Object.keys(pkg.exports ?? {}).sort(), [".", "./schema"]);
    const dep = pkg.dependencies?.["@retcon/core"] ?? "";
    assert.equal(pkg.dependencies?.retcon, undefined);
    assert.equal(dep.startsWith("file:"), false);
    assert.ok(/^[\^~]?\d+\.\d+\.\d+/.test(dep), `expected semver range, got ${dep}`);
  });
});
