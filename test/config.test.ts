import assert from "node:assert/strict";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { describe, it } from "node:test";
import { defaultConfig, loadConfig, resolveBackgroundModel } from "../src/config.ts";
import { applyEnvOverrides } from "../src/config-env.ts";
import { withTempDir } from "./_helpers.ts";

describe("config precedence, validation & model roles", () => {
  it("layers defaults < global < trusted project < env and ignores untrusted project files", async () => {
    await withTempDir(async (dir) => {
      const agentDir = join(dir, "agent");
      const projDir = join(dir, "repo");
      mkdirSync(agentDir, { recursive: true });
      mkdirSync(join(projDir, ".pi"), { recursive: true });
      writeFileSync(
        join(agentDir, "pi-graft.json"),
        JSON.stringify({ extract: { maxTokens: 4096 }, models: { background: { provider: "g", id: "bg" } } }),
      );
      writeFileSync(
        join(projDir, ".pi", "pi-graft.json"),
        JSON.stringify({ extract: { maxTokens: 8192 }, models: { background: null } }),
      );

      const prevAgent = process.env.PI_CODING_AGENT_DIR;
      process.env.PI_CODING_AGENT_DIR = agentDir;
      try {
        const untrusted = await loadConfig({ cwd: projDir, isProjectTrusted: () => false });
        assert.equal(untrusted.extract.maxTokens, 4096);
        assert.equal(untrusted.models.background?.id, "bg");

        const trusted = await loadConfig({ cwd: projDir, isProjectTrusted: () => true });
        assert.equal(trusted.extract.maxTokens, 8192);
        assert.equal(trusted.models.background, undefined); // null resets global layer
      } finally {
        if (prevAgent === undefined) delete process.env.PI_CODING_AGENT_DIR;
        else process.env.PI_CODING_AGENT_DIR = prevAgent;
      }
    });
  });

  it("rejects unknown keys, invalid bounds, and half-set env model pairs", async () => {
    const badFiles: Array<[Record<string, unknown>, RegExp]> = [
      [{ ledger: { enabled: true } }, /unknown setting/],
      [{ splice: { idleThresholdPercent: 25 } }, /unknown setting/],
      [{ splice: { shrinkageRatio: 1.2 } }, /\(0, 1\)/],
      [{ brief: { nativeSummary: "bad" } }, /off.*fallback.*always/],
      [{ models: { builder: { provider: "only-provider" } } }, /both provider and id/],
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

    assert.throws(() => applyEnvOverrides(defaultConfig(), { PI_GRAFT_BG_PROVIDER: "p" }), /must be set together/);
    assert.throws(() => applyEnvOverrides(defaultConfig(), { PI_GRAFT_SPLICE_IDLE_MIN_TOKENS: "-5" }), /non-negative/);

    const overridden = applyEnvOverrides(defaultConfig(), {
      PI_GRAFT_EXTRACT_ENABLED: "0",
      PI_GRAFT_SPLICE_ON_IDLE: "false",
      PI_GRAFT_SPLICE_IDLE_MIN_TOKENS: "25000",
      PI_GRAFT_BG_PROVIDER: "cc",
      PI_GRAFT_BG_MODEL: "ds/v4",
      PI_GRAFT_BG_THINKING: "low",
      PI_GRAFT_NATIVE_SUMMARY: "always",
    });
    assert.equal(overridden.extract.enabled, false);
    assert.equal(overridden.splice.onIdle.enabled, false);
    assert.equal(overridden.splice.onIdle.minimumTokens, 25_000);
    assert.equal(overridden.brief.nativeSummary, "always");
    assert.equal(resolveBackgroundModel(overridden.models, "builder")?.id, "ds/v4");
    assert.equal(resolveBackgroundModel(overridden.models, "summary")?.id, "ds/v4");
    assert.equal(resolveBackgroundModel(overridden.models, "extract"), undefined);
  });
});
