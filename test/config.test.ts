import assert from "node:assert/strict";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { describe, it } from "node:test";
import { defaultConfig, loadConfig } from "../src/config.ts";
import { applyEnvOverrides } from "../src/config-env.ts";
import { withTempDir } from "./_helpers.ts";

describe("config precedence, validation & model roles", () => {
  it("uses the widened default extraction budget and thinking-stripped tail budget", () => {
    assert.equal(defaultConfig().extract.maxTokens, 16_384);
    assert.equal(defaultConfig().splice.maxTailTokens, 5_000);
  });

  it("layers defaults < global < trusted project < env and ignores untrusted project files", async () => {
    await withTempDir(async (dir) => {
      const agentDir = join(dir, "agent");
      const projDir = join(dir, "repo");
      mkdirSync(agentDir, { recursive: true });
      mkdirSync(join(projDir, ".pi"), { recursive: true });
      writeFileSync(
        join(agentDir, "pi-graft.json"),
        JSON.stringify({ extract: { maxTokens: 4096, model: { provider: "g", id: "ex" } } }),
      );
      writeFileSync(
        join(projDir, ".pi", "pi-graft.json"),
        JSON.stringify({ extract: { maxTokens: 8192, model: null } }),
      );

      const prevAgent = process.env.PI_CODING_AGENT_DIR;
      process.env.PI_CODING_AGENT_DIR = agentDir;
      try {
        const untrusted = await loadConfig({ cwd: projDir, isProjectTrusted: () => false });
        assert.equal(untrusted.extract.maxTokens, 4096);
        assert.equal(untrusted.extract.model?.id, "ex");

        const trusted = await loadConfig({ cwd: projDir, isProjectTrusted: () => true });
        assert.equal(trusted.extract.maxTokens, 8192);
        assert.equal(trusted.extract.model, undefined); // null resets global layer
      } finally {
        if (prevAgent === undefined) delete process.env.PI_CODING_AGENT_DIR;
        else process.env.PI_CODING_AGENT_DIR = prevAgent;
      }
    });
  });

  it("rejects unknown keys (incl. removed brief/models), invalid bounds, and half-set env model pairs", async () => {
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
          await assert.rejects(() => loadConfig({ cwd: dir, isProjectTrusted: () => false }), pattern);
        }
      } finally {
        if (prevAgent === undefined) delete process.env.PI_CODING_AGENT_DIR;
        else process.env.PI_CODING_AGENT_DIR = prevAgent;
      }
    });

    assert.throws(() => applyEnvOverrides(defaultConfig(), { PI_GRAFT_EXTRACT_PROVIDER: "p" }), /must be set together/);
    assert.throws(() => applyEnvOverrides(defaultConfig(), { PI_GRAFT_SPLICE_IDLE_MIN_TOKENS: "-5" }), /non-negative/);

    const overridden = applyEnvOverrides(defaultConfig(), {
      PI_GRAFT_EXTRACT_ENABLED: "0",
      PI_GRAFT_EXTRACT_PROVIDER: "cc",
      PI_GRAFT_EXTRACT_MODEL: "ds/v4",
      PI_GRAFT_EXTRACT_THINKING: "low",
      PI_GRAFT_SPLICE_ON_IDLE: "false",
      PI_GRAFT_SPLICE_IDLE_MIN_TOKENS: "25000",
    });
    assert.equal(overridden.extract.enabled, false);
    assert.equal(overridden.extract.model?.provider, "cc");
    assert.equal(overridden.extract.model?.id, "ds/v4");
    assert.equal(overridden.extract.model?.thinkingLevel, "low");
    assert.equal(overridden.splice.onIdle.enabled, false);
    assert.equal(overridden.splice.onIdle.minimumTokens, 25_000);
  });
});
