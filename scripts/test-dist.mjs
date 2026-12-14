#!/usr/bin/env node
/**
 * Packaging/dist contract checks, run after `tsc` build via `npm run test:dist`.
 * Lives outside test/ on purpose: dist/ is gitignored, so these checks must not
 * be picked up by `npm test` on a fresh checkout (where they would skip or fail
 * spuriously). Zero external dependencies; Node >=22.19.
 */
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { existsSync, readFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..");

// --- manifest contract (moved from integration.test.ts) ---
const pkg = JSON.parse(readFileSync(join(ROOT, "package.json"), "utf8"));
assert.equal(pkg.name, "pi-graft");
assert.deepEqual(pkg.pi?.extensions, ["./dist/index.js"]);
assert.equal(pkg.exports?.["."], "./dist/index.js");
assert.deepEqual(Object.keys(pkg.exports ?? {}).sort(), [".", "./remember-plugin", "./schema"]);
assert.ok(pkg.exports?.["./schema"]?.endsWith(".json"));
assert.equal(pkg.exports?.["./remember-plugin"], "./dist/remember-plugin.js");
// @retcon/core must be a distributable published semver range, never a
// local file dep or git URL (its tarball ships prebuilt dist/).
const dep = pkg.dependencies?.["@retcon/core"] ?? "";
assert.equal(pkg.dependencies?.retcon, undefined, "old unscoped retcon dep must be gone");
assert.equal(dep.startsWith("file:"), false, "@retcon/core must not be a local file dep");
assert.ok(/^[\^~]?\d+\.\d+\.\d+/.test(dep), `@retcon/core dep must be a semver range, got ${dep}`);

// --- compiled dist entrypoints (moved from worker.test.ts) ---
const distSpawn = join(ROOT, "dist", "spawn.js");
assert.ok(existsSync(distSpawn), "dist/spawn.js missing — run via `npm run test:dist` (builds first)");
const out = spawnSync(
  process.execPath,
  [
    "--input-type=module",
    "-e",
    `import(${JSON.stringify(pathToFileURL(distSpawn).href)}).then((m) => console.log(JSON.stringify({ p: m.workerScriptPath(), a: m.workerExecArgv() })))`,
  ],
  { encoding: "utf8", timeout: 30_000 },
);
assert.equal(out.status, 0, out.stderr);
const got = JSON.parse(out.stdout.trim());
assert.ok(got.p.endsWith(`${join("dist", "worker.js")}`) || got.p.endsWith("/worker.js"));
assert.deepEqual(got.a, []);

// --- remember-plugin smoke (previously a shell printf in the test:dist script) ---
const plugin = spawnSync(process.execPath, [join(ROOT, "dist", "remember-plugin.js")], {
  input: JSON.stringify({ schema_version: 1, entries: [], parent_sessions: {} }),
  encoding: "utf8",
  timeout: 30_000,
});
assert.equal(plugin.status, 0, plugin.stderr);
JSON.parse(plugin.stdout);

console.log("test-dist ok (manifest + dist entrypoints + remember-plugin smoke)");
