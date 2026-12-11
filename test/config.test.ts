import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, it } from "node:test";
import { CONFIG_DIR_NAME } from "@earendil-works/pi-coding-agent";
import { defaultConfig, loadConfig } from "../src/config.ts";

function trustedProject(raw: unknown, fileName = "pi-graft.json"): { cwd: string; isProjectTrusted: () => boolean } {
  const cwd = mkdtempSync(join(tmpdir(), "pi-graft-config-test-"));
  mkdirSync(join(cwd, CONFIG_DIR_NAME), { recursive: true });
  writeFileSync(join(cwd, CONFIG_DIR_NAME, fileName), `${JSON.stringify(raw)}\n`);
  return { cwd, isProjectTrusted: () => true };
}

describe("splice.model config", () => {
  it("defaults to unset; builtin provider/model unchanged", () => {
    const splice = defaultConfig().splice;
    assert.equal(splice.model, undefined);
    assert.equal(splice.defaultProvider, "commandcode");
    assert.equal(splice.defaultModel, "deepseek/deepseek-v4.1-flash");
    assert.equal(splice.maxRecoveredTokens, 800);
  });

  it("project pi-graft.json splice.model wins over the builtin default", async () => {
    const config = await loadConfig(trustedProject({ splice: { model: { provider: "A", id: "a" } } }));
    assert.deepEqual(config.splice.model, { provider: "A", id: "a" });
  });

  it("splice.model api is parsed when present", async () => {
    const config = await loadConfig(
      trustedProject({ splice: { model: { provider: "meta", id: "muse-ember-1.1", api: "openai-responses" } } }),
    );
    assert.deepEqual(config.splice.model, { provider: "meta", id: "muse-ember-1.1", api: "openai-responses" });
  });

  it("non-string splice.model api throws", async () => {
    await assert.rejects(
      loadConfig(trustedProject({ splice: { model: { provider: "A", id: "a", api: 42 } } })),
      /splice\.model\.api must be a non-empty string/,
    );
  });

  it("empty model object means unset", async () => {
    const config = await loadConfig(trustedProject({ splice: { model: {} } }));
    assert.equal(config.splice.model, undefined);
  });

  it("partial splice.model throws", async () => {
    await assert.rejects(
      loadConfig(trustedProject({ splice: { model: { provider: "A" } } })),
      /splice\.model must specify both provider and id/,
    );
  });

  it("non-object splice.model throws", async () => {
    await assert.rejects(loadConfig(trustedProject({ splice: { model: "A/a" } })), /splice\.model must be an object/);
  });

  it("legacy pi-reel.json is still loaded when pi-graft.json is absent", async () => {
    const config = await loadConfig(trustedProject({ splice: { model: { provider: "A", id: "a" } } }, "pi-reel.json"));
    assert.deepEqual(config.splice.model, { provider: "A", id: "a" });
  });

  it("pi-graft.json wins when both primary and legacy files exist", async () => {
    const ctx = trustedProject({ splice: { model: { provider: "A", id: "a" } } }, "pi-graft.json");
    writeFileSync(
      join(ctx.cwd, CONFIG_DIR_NAME, "pi-reel.json"),
      `${JSON.stringify({ splice: { model: { provider: "L", id: "l" } } })}\n`,
    );
    const config = await loadConfig(ctx);
    assert.deepEqual(config.splice.model, { provider: "A", id: "a" });
  });
});

describe("extract config", () => {
  it("defaults: enabled, record-only thresholds below the splice thresholds", () => {
    const c = defaultConfig();
    assert.equal(c.extract.enabled, true);
    assert.ok(c.extract.idleThresholdPercent < c.splice.idleThresholdPercent);
    assert.ok(c.extract.midSessionThresholdPercent < c.splice.midSessionThresholdPercent);
    assert.deepEqual(c.deprecations, []);
  });

  it("extract block parses and validates", async () => {
    const c = await loadConfig(trustedProject({ extract: { idleThresholdPercent: 15, minNewRounds: 3 } }));
    assert.equal(c.extract.idleThresholdPercent, 15);
    assert.equal(c.extract.minNewRounds, 3);
    await assert.rejects(loadConfig(trustedProject({ extract: { bogus: 1 } })), /unknown setting "bogus"/);
  });

  it("legacy ledger block remaps enabled/maxTokens/notifyOnAnnotate and flags ignored keys", async () => {
    const c = await loadConfig(
      trustedProject({
        ledger: { enabled: false, maxTokens: 999, notifyOnAnnotate: true, model: { provider: "A", id: "a" } },
      }),
    );
    assert.equal(c.extract.enabled, false);
    assert.equal(c.extract.maxTokens, 999);
    assert.equal(c.extract.notifyOnExtract, true);
    assert.ok(c.deprecations.some((d) => /ledger\.model is ignored/.test(d)));
  });

  it("legacy splice flush keys are accepted but ignored", async () => {
    const c = await loadConfig(trustedProject({ splice: { flushLedgerBeforeSplice: false, ledgerFlushTimeoutMs: 5 } }));
    assert.ok(c.deprecations.some((d) => /flushLedgerBeforeSplice is ignored/.test(d)));
    assert.ok(!("flushLedgerBeforeSplice" in c.splice));
  });
});
