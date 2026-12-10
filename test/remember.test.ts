import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { parseRememberContext } from "../src/remember.ts";

describe("remember context bridge", () => {
  it("reads uniform files[].path (sliced large files included) and verified pitfalls", () => {
    const out = parseRememberContext(
      JSON.stringify({
        schema_version: 1,
        files: [
          { path: "./src/discounts.ts", reason: "target", bytes: 4120 },
          {
            path: "src/pricing_engine.ts",
            reason: "ranked",
            bytes: 24800,
            ranges: [{ offset: 140, limit: 72, symbols: ["applyPromo"] }],
          },
          { path: "src/discounts.ts", reason: "ranked" },
          { reason: "no path" },
        ],
        pitfalls: [
          { text: " Promo cache mutates shared defaults ", paths: ["src/discounts.ts"], verified: true },
          { text: "Unverified guess", verified: false },
          { text: "" },
        ],
      }),
    );
    assert.deepEqual(out, {
      files: ["src/discounts.ts", "src/pricing_engine.ts"],
      verifiedPitfalls: ["Promo cache mutates shared defaults"],
    });
  });

  it("yields undefined on empty or foreign shapes", () => {
    assert.equal(parseRememberContext(JSON.stringify({ files: [], pitfalls: [] })), undefined);
    assert.equal(parseRememberContext("[]"), undefined);
    assert.equal(parseRememberContext(JSON.stringify({ files: "nope", verified_pitfalls: ["old shape"] })), undefined);
  });
});
