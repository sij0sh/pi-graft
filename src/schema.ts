/**
 * Barrel for the `pi-graft.v2` ledger schema: types/validation live in
 * `schema-types.ts`, LLM-output parsing in `schema-parse.ts`, and the
 * reducer/merger in `schema-merge.ts`. `pitfalls.ts` owns pitfall rules.
 */

export type { PitfallIssue } from "./pitfalls.ts";
export { findNonCausalPitfalls, MAX_PITFALLS } from "./pitfalls.ts";
export { finalizeCheckpoint, mergeGraftFields, reduceGraftEntries, selectForFork } from "./schema-merge.ts";
export { looksTruncatedJson, parseGraftDelta, parseGraftDeltaOutput } from "./schema-parse.ts";
export type { RefIndex, RefIndexRows, RefRuleReport } from "./schema-refs.ts";
export { applyRefRules, buildRefIndex, refIndexFromRows, refIndexToRows } from "./schema-refs.ts";
export type {
  GraftDeltaFields,
  GraftEntry,
  RecoverHints,
  ReducedGraft,
  StoredGraftEntry,
} from "./schema-types.ts";
export {
  ENTRY_CUSTOM_TYPE,
  ENTRY_SCHEMA_VERSION,
  emptyReduced,
  findLatestEntry,
  findSeedEndIndex,
  isEmptyReduced,
  isGraftEntry,
  isSeedEntry,
  MAX_DECISIONS,
  SEED_PRODUCER,
  semanticOf,
  stampGraftEntry,
} from "./schema-types.ts";
