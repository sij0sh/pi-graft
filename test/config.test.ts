import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, it } from "node:test";
import { CONFIG_DIR_NAME } from "@earendil-works/pi-coding-agent";
import { defaultConfig, loadConfig, resolveBackgroundModel } from "../src/config.ts";

function trustedProject(raw: unknown, fileName = "pi-graft.json"): { cwd: string; isProjectTrusted: () => boolean } {
  const cwd = mkdtempSync(join(tmpdir(), "pi-graft-config-test-"));
  mkdirSync(join(cwd, CONFIG_DIR_NAME), { recursive: true });
  writeFileSync(join(cwd, CONFIG_DIR_NAME, fileName), `${JSON.stringify(raw)}\n`);
  return { cwd, isProjectTrusted: () => true };
}

describe("splice.model config", () => {
  it("defaults to unset (session/Pi-default model, else fail closed)", () => {
    const splice = defaultConfig().splice;
    assert.equal(splice.model, undefined);
    assert.equal(splice.maxRecoveredTokens, 800);
  });

  it("project pi-graft.json splice.model wins", async () => {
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

  it("legacy pi-reel.json is ignored (pi-graft.json only)", async () => {
    const config = await loadConfig(trustedProject({ splice: { model: { provider: "A", id: "a" } } }, "pi-reel.json"));
    assert.equal(config.splice.model, undefined);
  });

  it("unknown top-level settings throw", async () => {
    await assert.rejects(loadConfig(trustedProject({ ledger: { enabled: true } })), /unknown setting "ledger"/);
    await assert.rejects(loadConfig(trustedProject({ splic: {} })), /unknown setting "splic"/);
  });
});

describe("extract config", () => {
  it("defaults: enabled, record-only thresholds below the splice thresholds", () => {
    const c = defaultConfig();
    assert.equal(c.extract.enabled, true);
    assert.ok(c.extract.idleThresholdPercent < c.splice.onIdle.thresholdPercent);
    assert.ok(c.extract.midSessionThresholdPercent < c.splice.onMidSession.thresholdPercent);
  });

  it("extract block parses and validates", async () => {
    const c = await loadConfig(trustedProject({ extract: { idleThresholdPercent: 15, minNewRounds: 3 } }));
    assert.equal(c.extract.idleThresholdPercent, 15);
    assert.equal(c.extract.minNewRounds, 3);
    await assert.rejects(loadConfig(trustedProject({ extract: { bogus: 1 } })), /unknown setting "bogus"/);
  });

  it("legacy ledger block and splice flush keys throw as unknown settings", async () => {
    await assert.rejects(loadConfig(trustedProject({ ledger: { enabled: false } })), /unknown setting "ledger"/);
    await assert.rejects(
      loadConfig(trustedProject({ splice: { flushLedgerBeforeSplice: false } })),
      /unknown setting "flushLedgerBeforeSplice"/,
    );
  });
});

/** Runs `fn` with env overrides, restoring the previous values afterwards. */
async function withEnv<T>(vars: Record<string, string | undefined>, fn: () => Promise<T>): Promise<T> {
  const saved: Record<string, string | undefined> = {};
  for (const [k, v] of Object.entries(vars)) {
    saved[k] = process.env[k];
    if (v === undefined) delete process.env[k];
    else process.env[k] = v;
  }
  try {
    return await fn();
  } finally {
    for (const [k, v] of Object.entries(saved)) {
      if (v === undefined) delete process.env[k];
      else process.env[k] = v;
    }
  }
}

describe("models config", () => {
  it("defaults to empty (everything on the session model)", () => {
    assert.deepEqual(defaultConfig().models, {});
  });

  it("parses background + per-role entries with thinkingLevel", async () => {
    const c = await loadConfig(
      trustedProject({
        models: {
          background: { provider: "cc", id: "deepseek/v4:flash", thinkingLevel: "low" },
          summary: { provider: "s", id: "sum" },
          builder: { provider: "", id: "" },
          extract: null,
        },
      }),
    );
    assert.deepEqual(c.models, {
      background: { provider: "cc", id: "deepseek/v4:flash", thinkingLevel: "low" },
      summary: { provider: "s", id: "sum" },
    });
  });

  it("resolveBackgroundModel: builder/summary inherit background; extract never does", () => {
    const bg = { provider: "bg", id: "b" };
    const sum = { provider: "s", id: "s" };
    assert.deepEqual(resolveBackgroundModel({ background: bg }, "builder"), bg);
    assert.deepEqual(resolveBackgroundModel({ background: bg, summary: sum }, "summary"), sum);
    assert.equal(resolveBackgroundModel({ background: bg }, "extract"), undefined);
    assert.equal(resolveBackgroundModel(undefined, "builder"), undefined);
  });

  it("half-set pair, bad thinkingLevel, thinkingLevel without model, unknown key all throw", async () => {
    await assert.rejects(
      loadConfig(trustedProject({ models: { background: { provider: "a" } } })),
      /models\.background must specify both provider and id/,
    );
    await assert.rejects(
      loadConfig(trustedProject({ models: { builder: { provider: "a", id: "b", thinkingLevel: "max" } } })),
      /thinkingLevel must be one of/,
    );
    await assert.rejects(
      loadConfig(trustedProject({ models: { summary: { provider: "", id: "", thinkingLevel: "low" } } })),
      /thinkingLevel requires provider and id/,
    );
    await assert.rejects(loadConfig(trustedProject({ models: { worker: null } })), /unknown setting "worker"/);
  });

  it("blank project entry resets a global override back to the session model", async () => {
    const agentDir = mkdtempSync(join(tmpdir(), "pi-graft-agent-"));
    writeFileSync(
      join(agentDir, "pi-graft.json"),
      JSON.stringify({ models: { background: { provider: "g", id: "g" } } }),
    );
    const c = await withEnv({ PI_CODING_AGENT_DIR: agentDir }, () =>
      loadConfig(trustedProject({ models: { background: { provider: "", id: "" } } })),
    );
    assert.equal(c.models.background, undefined);
  });

  it("split env vars override per role; blank pair resets; lone var throws naming both", async () => {
    const c = await withEnv(
      {
        PI_GRAFT_BG_PROVIDER: "cc",
        PI_GRAFT_BG_MODEL: "deepseek/deepseek-v4.1-flash",
        PI_GRAFT_BG_THINKING: "low",
        PI_GRAFT_SUMMARY_PROVIDER: "",
        PI_GRAFT_SUMMARY_MODEL: "",
        PI_GRAFT_EXTRACT_PROVIDER: "x",
        PI_GRAFT_EXTRACT_MODEL: "y:z",
      },
      () => loadConfig(trustedProject({ models: { summary: { provider: "s", id: "s" } } })),
    );
    assert.deepEqual(c.models.background, { provider: "cc", id: "deepseek/deepseek-v4.1-flash", thinkingLevel: "low" });
    assert.equal(c.models.summary, undefined);
    assert.deepEqual(c.models.extract, { provider: "x", id: "y:z" });
    await assert.rejects(
      withEnv({ PI_GRAFT_BUILDER_PROVIDER: "p", PI_GRAFT_BUILDER_MODEL: undefined }, () =>
        loadConfig(trustedProject({})),
      ),
      /PI_GRAFT_BUILDER_PROVIDER and PI_GRAFT_BUILDER_MODEL must be set together/,
    );
  });

  it("legacy PI_REEL_*/PI_LEDGER_* env vars are ignored", async () => {
    const c = await withEnv({ PI_REEL_LEDGER_MODEL: "x", PI_LEDGER_ENABLED: "0", PI_REEL_SPLICE_ENABLED: "0" }, () =>
      loadConfig(trustedProject({})),
    );
    assert.equal(c.extract.enabled, true);
    assert.equal(c.splice.enabled, true);
    assert.deepEqual(c.models, {});
  });
});

describe("splice trigger config", () => {
  it("defaults: all triggers on, no token floor, shutdown needs one round", () => {
    const s = defaultConfig().splice;
    assert.deepEqual(s.onIdle, { enabled: true, thresholdPercent: 20, minimumTokens: 0 });
    assert.deepEqual(s.onShutdown, { enabled: true, thresholdPercent: 20, minimumTokens: 0, minRoundsSinceFork: 1 });
    assert.deepEqual(s.onMidSession, { enabled: true, thresholdPercent: 70, minimumTokens: 0 });
  });

  it("parses per-trigger blocks", async () => {
    const c = await loadConfig(
      trustedProject({
        splice: {
          onIdle: { enabled: false, thresholdPercent: 30, minimumTokens: 20_000 },
          onShutdown: { minimumTokens: 5_000, minRoundsSinceFork: 3 },
          onMidSession: { thresholdPercent: 80 },
        },
      }),
    );
    assert.deepEqual(c.splice.onIdle, { enabled: false, thresholdPercent: 30, minimumTokens: 20_000 });
    assert.deepEqual(c.splice.onShutdown, {
      enabled: true,
      thresholdPercent: 20,
      minimumTokens: 5_000,
      minRoundsSinceFork: 3,
    });
    assert.equal(c.splice.onMidSession.thresholdPercent, 80);
  });

  it("thresholds live only on the per-trigger gates; flat splice keys throw", async () => {
    const c = await loadConfig(trustedProject({ splice: { onIdle: { thresholdPercent: 25 } } }));
    assert.equal(c.splice.onIdle.thresholdPercent, 25);
    assert.equal(c.splice.onShutdown.thresholdPercent, 20);
    await assert.rejects(
      loadConfig(trustedProject({ splice: { idleThresholdPercent: 25 } })),
      /unknown setting "idleThresholdPercent"/,
    );
    await assert.rejects(
      loadConfig(trustedProject({ splice: { midSessionThresholdPercent: 60 } })),
      /unknown setting "midSessionThresholdPercent"/,
    );
    await assert.rejects(
      loadConfig(trustedProject({ splice: { defaultProvider: "p", defaultModel: "m" } })),
      /unknown setting "defaultProvider"/,
    );
  });

  it("invalid trigger values throw", async () => {
    await assert.rejects(
      loadConfig(trustedProject({ splice: { onIdle: { minimumTokens: -1 } } })),
      /onIdle\.minimumTokens must be a non-negative integer/,
    );
    await assert.rejects(loadConfig(trustedProject({ splice: { onIdle: { foo: 1 } } })), /unknown setting "foo"/);
  });

  it("env toggles and token floors", async () => {
    const c = await withEnv(
      {
        PI_GRAFT_SPLICE_ON_IDLE: "false",
        PI_GRAFT_SPLICE_ON_SHUTDOWN: "0",
        PI_GRAFT_SPLICE_ON_MID_SESSION: "true",
        PI_GRAFT_SPLICE_IDLE_MIN_TOKENS: "20000",
        PI_GRAFT_SPLICE_SHUTDOWN_MIN_TOKENS: "15000",
      },
      () => loadConfig(trustedProject({ splice: { onMidSession: { enabled: false } } })),
    );
    assert.equal(c.splice.onIdle.enabled, false);
    assert.equal(c.splice.onIdle.minimumTokens, 20_000);
    assert.equal(c.splice.onShutdown.enabled, false);
    assert.equal(c.splice.onShutdown.minimumTokens, 15_000);
    assert.equal(c.splice.onMidSession.enabled, true);
    await assert.rejects(
      withEnv({ PI_GRAFT_SPLICE_IDLE_MIN_TOKENS: "lots" }, () => loadConfig(trustedProject({}))),
      /PI_GRAFT_SPLICE_IDLE_MIN_TOKENS must be a non-negative integer/,
    );
  });
});
