# Plan: pi-reel merge plan

Worq plan agent · submission for independent review · 2026-12-03

## Request

Read and merge into this repo (/home/joshsimon/Projects/pi-extensions/pi-reel):

- .agents/artifacts/concept.md (1138 lines: pi-reel consolidation design, shared contracts, bug fixes, remember_plugin.py, schema JSON, src/index.ts)
- .agents/artifacts/pi-ledger-source.md (3232 lines: full pi-ledger source bundle)
- .agents/artifacts/pi-splice-source.md (3249 lines: full pi-splice source bundle)

Also available as live dirs for reference: ../pi-ledger, ../pi-splice, ../../retcon.

Goal: create the pi-reel flat Layer-3 TypeScript package as specified in concept.md section 2 onwards:

pi-reel/
  package.json (name pi-reel 0.1.0, exports ., ./ledger, ./splice, ./schema, pi.extensions ./src/index.ts, deps retcon file:../retcon)
  tsconfig.json, mise.toml, schemas/pi-reel-entry.v1.json, remember_plugin.py, README.md
  src/index.ts (mounts both, toggleable)
  src/shared/config.ts, flush.ts, git.ts, lineage.ts, normalize.ts, schema.ts (single pi-reel.v1 SSOT, human-authority lock, uniform paths[], merge + selectForFork)
  src/ledger/index.ts, annotator.ts, distill.ts, triggers.ts (zero retcon import, fixed flush handshake req.handled=true sync, plain status string)
  src/splice/index.ts, assemble.ts (refreshTailReads:true), guards.ts, remember.ts (--include-pitfalls), switch.ts (message-leaf staleness guard via lastMessageEntryId, re-read branch after flush, safe auto-dispatch)
  test/schema.test.ts, lineage.test.ts, ledger.test.ts, splice.test.ts, integration.test.ts (REAL ledger+REAL splice on same fake host), remember-plugin.test.ts

Critical bug fixes from concept.md must be applied:
1. flush handshake + leafId self-abort fix
2. single-prompt autonomous tail overflow note (document / handle where possible in pi-reel scope; retcon fix out of scope but guard in assemble/lineage if feasible)
3. sendUserMessage auto-dispatch guard
4. schema unification to pi-reel.v1 (delete delta vs annotation dual), lineage active-branch walk, wiring flags, user-level plugin config note

Source bundles are the ground truth for logic; rename customType remember.annotation.v1 / pi-ledger.delta.v1 -> pi-reel.v1, rename config files to pi-reel.json with {ledger:{...}, splice:{...}}, keep behavior otherwise faithful.

Verify with npm run check (tsc --noEmit + node --test) if retcon/peer deps available; otherwise at least typecheck.

## Summary

Flat pi-reel plan: shared SSOT first, then ledger (zero-retcon + handled sync), splice (refreshTailReads, pitfalls, message-leaf guard), root mount, 6-test gate with REAL+REAL integration; tail-overflow guarded in-package, live Pi dispatch deferred to runbook.

# pi-reel Merge Plan — flat Layer-3 package (ledger + splice)

## Approach
Build `pi-reel/` exactly as `concept.md §2` specifies: one `package.json`, no workspace hoisting, strict import direction `shared/ → ledger|splice`, never `ledger ↔ splice`. Source bundles (`.agents/artifacts/pi-ledger-source.md` 16 files / 3140 lines, `.agents/artifacts/pi-splice-source.md` ~15 files) are ground truth for logic; `concept.md` (1138 lines) is ground truth for contracts, renames, and bug fixes. Keep behavior faithful except for the explicitly listed fixes/renames.

Build order that yields the earliest typechecking slice:
1. `shared/` SSOT first (`schema.ts` → `flush.ts` → `lineage.ts` → `normalize.ts`/`git.ts` → `config.ts`) + `schemas/pi-reel-entry.v1.json` + `remember_plugin.py` — everything else depends on these types.
2. `ledger/` (zero-`retcon` rule) — `annotator.ts`, `distill.ts`, `triggers.ts`, then `index.ts` with fixed flush listener.
3. `splice/` — `guards.ts`, `remember.ts`, `lineage`-reuse, `assemble.ts`, `switch.ts`, then `index.ts` with fixed flush caller + staleness guard.
4. `src/index.ts` root toggleable mount + `package.json`/`tsconfig`/`mise.toml`/`README.md`.
5. Tests in dependency order: `schema` → `lineage` → `ledger` → `splice` → `integration` → `remember-plugin`.

## Main steps & dependencies

### 0. Scaffold (no logic)
- `package.json`: `name pi-reel@0.1.0`, `type module`, `engines node>=22.19`, `files [src,schemas,remember_plugin.py,README]`, `pi.extensions [./src/index.ts]`, `exports {.:src/index.ts, ./ledger:src/ledger/index.ts, ./splice:src/splice/index.ts, ./schema:schemas/pi-reel-entry.v1.json}`, `scripts {typecheck: tsc --noEmit, test: node --experimental-strip-types --no-warnings --test test/*.test.ts, check: npm run typecheck && npm test}`, `peerDeps {@earendil-works/pi-ai:*, @earendil-works/pi-coding-agent:*}`, `deps {retcon: file:../retcon}`, `devDeps {pi-ai, pi-coding-agent ^1.7.0, @types/node, typescript}`. Adapted from pi-splice bundle `package.json` (`pi-splice-source.md:34-74`) with renamed name/exports.
- `tsconfig.json`: strict, `module nodenext`, `target es2022`, `allowImportingTsExtensions` (source imports use `.ts` suffix per bundles), `noEmit`.
- `mise.toml`: `tasks.check = npm run check` (mirror `pi-ledger-source.md:92-97` 3-line mise).
- `README.md`: install (`pi-reel.json` shape, `remember_plugin.py` registration via `$REMEMBER_PLUGINS`/`--plugin`/`settings.json` + XDG note), `/reel`+`/splice` commands, triggers, `npm run check`, migration note from `pi-ledger.json`/`pi-splice.json`.

### 1. `src/shared/` — single source of truth (blocks everything)
- `schema.ts` (from `pi-ledger/src/schema.ts` 491 lines `pi-ledger-source.md:1558-2051` + concept §3A `concept.md:223-296`): `ENTRY_CUSTOM_TYPE="pi-reel.v1"`, `ENTRY_SCHEMA_VERSION=1`, interfaces with uniform `paths[]` on decisions/pitfalls/invariants/dead_ends, `authority: human|assistant`, `mergeAnnotationFields(previous,delta,hasHumanTurn)` with **human-authority lock** (non-human invariant → pitfall; human items clamped last), `selectForFork(lineage, workingPaths)` path-anchored reactivation, `reduceReelEntries`, `isReelEntryV1`, `findLatestEntry`. **Delete** `pi-splice/src/ledger-reduce.ts` (~324 lines `pi-splice-source.md:1138-1462`) delta-replay engine and `remember.annotation.v1` shim. Validate against `schemas/pi-reel-entry.v1.json` (`concept.md:912-1040`).
- `flush.ts` (verbatim `concept.md:301-371`): `FLUSH_EVENT`, `FlushStatus="appended"|"up_to_date"|"skipped"|"failed"`, `FlushRequest{leafId?,handled:boolean,done}`, `lastMessageEntryId(branch)`, `requestLedgerFlush(pi,leafId,timeoutMs)` with 0ms `!handled→unhandled` bail + timeout→`skipped`. Replaces divergent `FlushRequest` in `pi-ledger/src/index.ts:994-1002` and `pi-splice/src/index.ts:835-846`.
- `lineage.ts`: `activeBranchFromEntries()` via `parentId` walk + `loadLineageEntries()` + `parentSession S1..Sn` walker + `extractTailMessages`. Port from `pi-splice/src/lineage.ts` (active-branch, `hasUnresolvedToolCalls`) and fix `pi-ledger/src/lineage.ts:1382-1477` linear-scan bug (takes last file line, bleeds abandoned `/tree` branch) — `concept.md:421-424`.
- `normalize.ts`: byte-identical `sanitizeForContext`/`redactSecretValue` dedup (both repos carry it).
- `git.ts`: single `probeGitState`/`listDirtyFiles` (from `pi-splice/src/assemble.ts:263-290` + `pi-ledger/src/git.ts:881-963`), never throws, caps 100 files.
- `config.ts`: unified `~/.pi/agent/pi-reel.json` `{ledger:{...}, splice:{...}}` (merge `pi-ledger/src/config.ts:357-576` + `pi-splice/src/config.ts:484-737` shapes; preserve defaults: `idle 20%`, `mid 70%`, `minRoundsSinceFork 2`, `shrinkage 0.85`, `tailRounds 4`, `maxTailTokens 16000`, `maxLineageDepth 16`, `flushTimeout 8000`). Fail-open on missing file; throw on invalid values with notifying caller.
- `schemas/pi-reel-entry.v1.json`: copy `concept.md:916-1039` verbatim (SSOT for TS + Python).
- `remember_plugin.py`: copy `concept.md:505-906` verbatim (stdlib only, `PROTOCOL_SCHEMA=1`, `CUSTOM_TYPE=pi-reel.v1`, lineage-depth ordering, human-authority mirror, `reel_deltas`/`reel_items` tables, `leads`, `checkpoint_hints{files≤16, verified_pitfalls≤8, topics≤12}`).

### 2. `src/ledger/` — passive annotator, zero `retcon` import
- `annotator.ts`: port `pi-ledger/src/annotator.ts:163-355` (1-shot cheap LLM delta call); output renamed to `ReelEntryV1` payload, `customType pi-reel.v1`.
- `distill.ts`: port `pi-ledger/src/distill.ts:578-879` (`distillDelta`, `findDeltaWindow`) unchanged logic.
- `triggers.ts`: port `pi-ledger/src/triggers.ts:2053-2231` (token/round/commit/test_flip/correction gates, incl. `hasTestPassFlip` reset + `parentSession` inheritance).
- `index.ts`: port `pi-ledger/src/index.ts:965-1380` minus old `FlushRequest`; listener does `req.handled=true` **synchronously** then `void runAnnotation(...).then(status→done)` mapping `appended|up_to_date|skipped|failed` to plain `FlushStatus` string (`concept.md:374-395`). Keep `isContextStale` probe, generation/in-flight abort, inherited-annotation via shared lineage.

### 3. `src/splice/` — fork compactor
- `guards.ts`: port `pi-splice/src/guards.ts:738-819` (`checkPreconditions`, `passesShrinkage<0.85`, `nextSuppressionFloor`) unchanged.
- `remember.ts`: port `pi-splice/src/remember.ts:2111-2186` + add `--include-pitfalls` to `checkpoint` argv (`concept.md:434-435`); keep fail-open, 8s timeout, 2MB cap.
- `assemble.ts`: port `pi-splice/src/assemble.ts:172-484` (`compileSplicedFork`, `mapThinkingLevel`, `listDirtyFiles`→shared `git.ts`); call `retcon.compileSession({tail, refreshTailReads:true, ...})` (`concept.md:431`); add in-`pi-reel` tail-overflow guard (see Decisions D2) without touching `retcon/`.
- `switch.ts`: port `pi-splice/src/switch.ts:2188-2257` (`isContextStale`, `canSwitchDirectly`, `canDispatchCommand`, `switchToFork` fail-closed); no logic change.
- `index.ts`: port `pi-splice/src/index.ts:819-1138` with three fixes (`concept.md:397-419,434-438`): (a) `await requestLedgerFlush()` **before** snapshotting branch; (b) re-read `freshBranch/anchorMessageId=lastMessageEntryId()` after flush and compile from `freshBranch.slice()`; (c) post-compile staleness compares **message-leaf** not raw `leafId` (`rmSync` fork + abort on mismatch); (d) auto-dispatch guard: `before_agent_start`/`input` 4-line guard + `deliverAs:followUp` when `trigger==mid_session`; if host cannot route `sendUserMessage→/splice`, emit one-time notice + defer to native compaction near 90% instead of leaking `/splice --auto` prose to the model.

### 4. `src/index.ts` root
Copy `concept.md:1048-1085`: `createReelExtension({ledger?,splice?})` mounting both; default export instantiated; re-export ledger/splice factories + shared schema/flush symbols. Each half independently loadable via `./ledger` / `./splice` exports; `ledger.enabled/splice.enabled=false` in `pi-reel.json` disables that half; splice-alone bails flush in 0ms.

### 5. Tests (mirror existing suites, no mocked handshakes in integration)
- `test/schema.test.ts`: from `pi-ledger/test/schema.test.ts:3017-3231` + human-lock, uniform-`paths[]` reactivation, `pi-reel.v1` rejection of legacy types.
- `test/lineage.test.ts`: from `pi-splice/test/lineage.test.ts:2951-3249` + `/tree`-abandoned-branch exclusion + S1..Sn inheritance.
- `test/ledger.test.ts`: from `pi-ledger/test/distill-and-triggers.test.ts:2233-2491` + `test/extension.test.ts:2493-3015` (distill, triggers incl. test-pass-flip reset, parent inheritance, flush sets `handled` sync + plain-string `done`).
- `test/splice.test.ts`: from `pi-splice/test/guards.test.ts:2674-2760` + `assemble.test.ts:2259-2443` (guards, `refreshTailReads:true` + `--include-pitfalls` wire assertions via injected fakes, message-leaf guard unit).
- `test/integration.test.ts` (**mandatory gate**, `concept.md:480-493`): mount **real** `createLedgerExtension()` + **real** `createSpliceExtension()` on one fake Pi event bus; 2 turns incl. user correction; trigger `/splice`; assert flush `handled===true` sync, ledger appended `pi-reel.v1` before `compileSession`, no self-abort on `leafId` bump, fork Turn 1 has fresh invariant, prefix reads exclude tail-edited files, `header.parentSession` stamped, switch called.
- `test/remember-plugin.test.ts`: spawn `remember_plugin.py` with `schema.ts`-generated `pi-reel.v1` entries (incl. parent chain + human/assistant mix); assert `reel_deltas`/`reel_items` rows, authority mirror, `leads` + `checkpoint_hints` shape.

### 6. Verify
- If `../retcon` + `@earendil-works/pi-*` resolvable: `npm run check` (`tsc --noEmit` + `node --experimental-strip-types --test`).
- Else: at minimum `npx tsc --noEmit` with stubbed `retcon` types; document which suite was skipped. Typecheck must pass with zero `ledger→retcon` imports (`grep -r "from \"retcon\"" src/ledger` empty).

## Criteria
- [ ] `npm run check` green (or `typecheck` green + documented skip if `retcon`/peers absent); `src/ledger` contains no `retcon` import.
- [ ] `pi-reel.v1` is the only custom type emitted/accepted; no `remember.annotation.v1` / `pi-ledger.delta.v1` strings remain in `src/` (grep clean); legacy entries ignored by schema guard.
- [ ] Flush handshake: ledger listener sets `handled=true` synchronously and calls `done` with plain `appended|up_to_date|skipped|failed`; splice re-reads branch after flush and compares `lastMessageEntryId`, proven by `integration.test.ts` (no self-abort, fork compiled from post-flush branch).
- [ ] Wiring flags present: `refreshTailReads:true` in `assemble.ts`, `--include-pitfalls` in `remember.ts` (asserted in `splice.test.ts`).
- [ ] Active-branch lineage: abandoned `/tree` branch annotation never inherited/compiled (asserted in `lineage.test.ts` + integration).
- [ ] Auto-dispatch safe: `sendUserMessage` guarded, `deliverAs:followUp` on mid-session, fallback notice path exists; no bare `/splice --auto` string sent to LLM in tests.
- [ ] `remember_plugin.py` (stdlib only) round-trips `schema.ts` output: `reel_deltas`/`reel_items`/`leads`/`checkpoint_hints` asserted in `remember-plugin.test.ts`.
- [ ] Unified `pi-reel.json {ledger,splice}` loads, disables each half independently, and `README.md` documents migration + XDG user-plugin config note.

## Decisions
- **D1 Flat single-package `pi-reel` (not monorepo/workspace).** Basis: concept §2-§3 — kills `normalize`/`git`/lineage/`FlushRequest` drift (~200 lines) and lets one integration test mount both reals (the bug class that passed green in isolation). Alternative (patch two repos in place) rejected: preserves the exact seam that caused the `handled`+`leafId` pair. Tradeoff: single version number for both halves; mitigated by `./ledger`/`./splice` exports + `enabled` toggles keeping à-la-carte loading.
- **D2 Single schema `pi-reel.v1` via ledger's merge-verbatim + uniform `paths[]`, delete splice's delta-replay engine.** Basis: request + concept §2.4/§3A — merge approach already stops paraphrase drift with a tiny reducer; adding `paths[]` to invariants/dead_ends enables `selectForFork` reactivation. Alternative (keep delta engine) rejected: ~180 dead lines nothing emits. Owner: request.
- **D3 Flush event canonical `pi-reel:flush`, subscribe to legacy `pi-ledger:flush` once.** Basis: concept `flush.ts:305` uses `pi-reel:flush` but shipped bundles use `pi-ledger:flush` (`splice/src/index.ts:835`); hard-cut rename breaks mixed installs. Tradeoff: ~6-line dual subscription during migration; remove legacy alias in next minor. (If reviewer prefers hard rename, delete alias — routine.)
- **D4 Tail-overflow: guard inside `pi-reel`, no `retcon/` edit.** Basis: request scopes `retcon` fix out; concept §4B 25-line `prepareTail` step-slicing cannot land here. Chosen guard: in `assemble.ts`, if post-round-trim tail still exceeds `maxTailTokens` from a single user round, slice trailing assistant-step groups back-to-front to fit, insert one minimal `{role:user, content:[{text:Continue.}]}` seam, or drop tail to `[]` + warn if even one step overflows. Alternative (verbatim oversize fork) rejected: silently trips `passesShrinkage` and aborts mid-session compaction. Limitation documented in `README.md`; full `retcon` fix tracked separately.
- **D5 Auto-dispatch ships guarded but unverified on live Pi 1.7.0.** Basis: concept §2.3 — `expandPromptTemplates` routing and `turn_end`+`sendUserMessage` deliverability can only be proven on-device. Plan adds `canDispatchCommand` + `input` guard + `deliverAs:followUp` + explicit fallback (notice + native compaction near 90%). Live verification is a follow-up runbook item in `README.md`, not a merge blocker.
- **D6 Config: `pi-reel.json` only, no silent legacy fallback.** Basis: two-file fallback reintroduces drift the merge exists to kill. `README.md` gives 5-line manual migration (`pi-ledger.json`→`ledger:`, `pi-splice.json`→`splice:`). Alternative (read legacy files if present) rejected unless user owns otherwise.
- **D7 `remember` XDG lookup is a documented note, not a `remember` patch.** Basis: `remember/` is out of scope (strictly separate Layer 1); plan only notes the 8-line `configured_plugins()` XDG addition and ships the `$REMEMBER_PLUGINS`/`--plugin` registration snippet (`concept.md:1089-1133`).

## Assumptions
- Bundles are complete and current: `pi-ledger` 16 files and `pi-splice` 15 files as listed; any newer live-dir (`../pi-ledger`, `../pi-splice`) drift is unintentional — bundle wins, live dirs used only for reference.
- `retcon.compileSession` signature already supports `refreshTailReads`, `tailPrune`, `maxTailTokens`, `includeGitDiff`, `parentSession` (per `assemble.ts:180-187` import); if `../retcon` is absent, splice tests inject a fake `compile` and full `npm test` is deferred.
- `@earendil-works/pi-coding-agent` exposes `ExtensionAPI/ExtensionContext/SessionEntry`, `pi.events.on/emit`, `pi.sendUserMessage`, `ctx.sessionManager.getBranch/getLeafId/getSessionId/getHeader`; `switchSession` only on command context (per `switch.ts` capability checks).
- `remember` Fact-Plugin protocol stays at `PROTOCOL_SCHEMA=1` with `{schema_version,repo,parent_sessions,entries}` stdin (per `remember_plugin.py:889-906`).
- Node ≥22.19 available for `node --experimental-strip-types --test`.

```json
{
  "requirements": [
    {"id": "R1", "statement": "Read and merge concept.md, pi-ledger-source.md, pi-splice-source.md into flat pi-reel Layer-3 package per concept section 2 onwards", "observableTest": "All files in consolidated layout exist and tsc passes; logic faithful except listed fixes"},
    {"id": "R2", "statement": "package.json name pi-reel 0.1.0 with exports ., ./ledger, ./splice, ./schema, pi.extensions ./src/index.ts, deps retcon file:../retcon", "observableTest": "Importing ./ledger alone has no retcon import; ./splice alone bails flush in 0ms"},
    {"id": "R3", "statement": "Ship tsconfig.json, mise.toml, schemas/pi-reel-entry.v1.json, remember_plugin.py, README.md", "observableTest": "Files present; schema validates ReelEntryV1; plugin runs on stdlib only"},
    {"id": "R4", "statement": "src/index.ts mounts both extensions toggleably", "observableTest": "ledger.enabled/splice.enabled false disables that half"},
    {"id": "R5", "statement": "src/shared config, flush, git, lineage, normalize, schema as single pi-reel.v1 SSOT with human-authority lock, uniform paths[], merge + selectForFork", "observableTest": "schema.test.ts + lineage.test.ts pass; no duplicated normalize/git/FlushRequest"},
    {"id": "R6", "statement": "src/ledger index, annotator, distill, triggers with zero retcon import, fixed flush handshake req.handled=true sync + plain status string", "observableTest": "grep retcon in src/ledger empty; ledger.test.ts flush assertions pass"},
    {"id": "R7", "statement": "src/splice index, assemble with refreshTailReads:true, guards, remember with --include-pitfalls, switch with message-leaf staleness guard, re-read branch after flush, safe auto-dispatch", "observableTest": "splice.test.ts wire-flag assertions + integration no-self-abort pass"},
    {"id": "R8", "statement": "Tests: schema, lineage, ledger, splice, integration (REAL ledger + REAL splice on same fake host), remember-plugin", "observableTest": "node --test runs 6 files; integration mounts both reals"},
    {"id": "R9", "statement": "Apply critical bug fixes: flush handshake + leafId self-abort; single-prompt tail overflow guard/note; sendUserMessage auto-dispatch guard; schema unification, lineage walk, wiring flags, plugin config note", "observableTest": "Each fix has a test or README note; delta/dual schema deleted"},
    {"id": "R10", "statement": "Bundles are ground truth; rename customType to pi-reel.v1 and config to pi-reel.json {ledger:{...}, splice:{...}} keeping behavior faithful", "observableTest": "No legacy customType/config strings in src/; README migration note present"},
    {"id": "R11", "statement": "Verify with npm run check (tsc --noEmit + node --test) if deps available, otherwise at least typecheck", "observableTest": "npm run check green or typecheck green with documented skip"}
  ],
  "slices": {
    "sharedContracts": ["src/shared/schema.ts", "src/shared/flush.ts", "src/shared/lineage.ts", "src/shared/config.ts", "src/shared/normalize.ts", "src/shared/git.ts", "schemas/pi-reel-entry.v1.json", "remember_plugin.py"],
    "slices": [
      {"name": "ledger", "task": "Port annotator/distill/triggers/index with zero-retcon rule and fixed flush listener (handled sync + plain status)", "writePaths": ["src/ledger/index.ts", "src/ledger/annotator.ts", "src/ledger/distill.ts", "src/ledger/triggers.ts", "test/ledger.test.ts"]},
      {"name": "splice", "task": "Port guards/remember/assemble/switch/index with refreshTailReads, --include-pitfalls, message-leaf guard, re-read after flush, auto-dispatch guard", "writePaths": ["src/splice/index.ts", "src/splice/assemble.ts", "src/splice/guards.ts", "src/splice/remember.ts", "src/splice/switch.ts", "test/splice.test.ts"]},
      {"name": "root-and-gates", "task": "Root index, package/tsconfig/mise/README, schema/lineage tests, REAL+REAL integration gate, remember-plugin test", "writePaths": ["src/index.ts", "package.json", "tsconfig.json", "mise.toml", "README.md", "test/schema.test.ts", "test/lineage.test.ts", "test/integration.test.ts", "test/remember-plugin.test.ts"]}
    ]
  }
}
```
