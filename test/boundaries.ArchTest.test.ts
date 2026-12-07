import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { existsSync, readFileSync } from "node:fs";
import { resolve } from "node:path";
import { describe, it } from "node:test";

const ROOT = resolve(import.meta.dirname, "..");

describe("architecture boundaries", () => {
  // @inv INV-GRAFT-001 @inv INV-GRAFT-002 @inv INV-GRAFT-005
  it("enforces module boundary rules across src/, test/, and evals/", () => {
    const out = execFileSync(process.execPath, [resolve(ROOT, "scripts/check-boundaries.mjs")], {
      cwd: ROOT,
      encoding: "utf8",
    });
    assert.match(out, /boundaries ok/);
  });

  // @inv INV-GRAFT-004
  it("keeps the invariant ledger and external context inventories present", () => {
    assert.equal(existsSync(resolve(ROOT, ".harness/invariants.yaml")), true);
    const invariants = readFileSync(resolve(ROOT, ".harness/invariants.yaml"), "utf8");
    assert.match(invariants, /INV-GRAFT-001/);
    assert.match(invariants, /INV-GRAFT-002/);
    assert.match(invariants, /INV-GRAFT-004/);
    assert.match(invariants, /INV-GRAFT-005/);
  });
});
