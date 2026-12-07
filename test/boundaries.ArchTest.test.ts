import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { existsSync, readFileSync } from "node:fs";
import { resolve } from "node:path";
import { describe, it } from "node:test";

const ROOT = resolve(import.meta.dirname, "..");

describe("architecture boundaries", () => {
  // @inv INV-GRAFT-002 @inv INV-GRAFT-005 @inv INV-GRAFT-006 @inv INV-GRAFT-007
  it("enforces module boundary rules across src/, test/, and evals/", () => {
    const out = execFileSync(process.execPath, [resolve(ROOT, "scripts/check-boundaries.mjs")], {
      cwd: ROOT,
      encoding: "utf8",
    });
    assert(/boundaries ok/.test(out), `expected boundaries ok output, got: ${out}`);
  });

  // @inv INV-GRAFT-004
  it("keeps the invariant ledger and external context inventories present", () => {
    const invariantsPath = resolve(ROOT, ".harness/invariants.yaml");
    assert(existsSync(invariantsPath), "expected .harness/invariants.yaml to exist");
    const invariants = readFileSync(invariantsPath, "utf8");
    assert(invariants.includes("INV-GRAFT-002"), "missing INV-GRAFT-002 in .harness/invariants.yaml");
    assert(invariants.includes("INV-GRAFT-004"), "missing INV-GRAFT-004 in .harness/invariants.yaml");
    assert(invariants.includes("INV-GRAFT-005"), "missing INV-GRAFT-005 in .harness/invariants.yaml");
    assert(invariants.includes("INV-GRAFT-006"), "missing INV-GRAFT-006 in .harness/invariants.yaml");
    assert(invariants.includes("INV-GRAFT-007"), "missing INV-GRAFT-007 in .harness/invariants.yaml");
  });
});
