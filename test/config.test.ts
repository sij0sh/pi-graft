import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, it } from "node:test";
import { CONFIG_DIR_NAME } from "@earendil-works/pi-coding-agent";
import { defaultConfig, loadConfig } from "../src/shared/config.ts";

function trustedProject(
  raw: unknown,
  fileName = "pi-graft.json",
): { cwd: string; isProjectTrusted: () => boolean } {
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
  });

  it("project pi-graft.json splice.model wins over the builtin default", async () => {
    const config = await loadConfig(
      trustedProject({ splice: { model: { provider: "A", id: "a" } } }),
    );
    assert.deepEqual(config.splice.model, { provider: "A", id: "a" });
  });

  it("empty model object means unset", async () => {
    const config = await loadConfig(trustedProject({ splice: { model: {} } }));
    assert.equal(config.splice.model, undefined);
  });

  it("partial splice.model throws, same style as ledger.model", async () => {
    await assert.rejects(
      loadConfig(trustedProject({ splice: { model: { provider: "A" } } })),
      /splice\.model must specify both provider and id/,
    );
    await assert.rejects(
      loadConfig(trustedProject({ ledger: { model: { id: "x" } } })),
      /ledger\.model must specify both provider and id/,
    );
  });

  it("non-object splice.model throws", async () => {
    await assert.rejects(
      loadConfig(trustedProject({ splice: { model: "A/a" } })),
      /splice\.model must be an object/,
    );
  });

  it("legacy pi-reel.json is still loaded when pi-graft.json is absent", async () => {
    const config = await loadConfig(
      trustedProject({ splice: { model: { provider: "A", id: "a" } } }, "pi-reel.json"),
    );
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
