import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { resolve } from "node:path";
import { describe, it } from "node:test";

const ROOT = resolve(import.meta.dirname, "..");

describe("architecture boundaries", () => {
  it("enforces module boundary rules across src/, test/, and evals/", () => {
    const out = execFileSync(process.execPath, [resolve(ROOT, "scripts/check-boundaries.mjs")], {
      cwd: ROOT,
      encoding: "utf8",
    });
    assert(/boundaries ok/.test(out), `expected boundaries ok output, got: ${out}`);
  });
});
