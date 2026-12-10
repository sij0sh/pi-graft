# 0007. Ledger v2 Checkpoint, Native-Summary Fallback, Builder Worker

- Status: accepted
- Date: 2026-12-10
- Amends: [0002](0002-unified-pi-graft-v1-schema-and-pi-reel-compat.md), [0004](0004-ledger-backed-compaction-takeover-and-fork-seeding.md), [0006](0006-detached-worker-and-sidecar-write-back.md)

## Context

retcon-bench `historic` early-detail probe (2 real forks, n=4): fork brief
recall 63% vs Pi native compaction 91%. Lost: causes, rationale, decisions
about files not in play, changed files, test results. Causes in pi-graft:
no schema slot for why/causes/changed files/verification; `selectForFork`
path-filtered decisions; fork-of-fork summarized the prior brief; two
renderers diverged; detached record worker failed 14/14 (replies cut at 4096
output tokens with `stop`, so the `length` retry never fired).
Handoff: `.agents/artifacts/brief-checkpoint-handoff-2026-12-10.md`.

## Decision

1. **Native-summary fallback** (`brief.nativeSummary`, default `always`;
   `fallback` and `off` supported): Pi's summarizer over the parent span (minus
   only the post-trim surviving spliced tail) → Turn 1 `Earlier context:`.
   In `fallback` mode, runs when the ledger is empty, legacy (v1-upgraded), or
   stale. Capped (`nativeSummaryMaxTokens` 2000). Fails closed.
2. **Schema `pi-graft.v2`** (`schemas/pi-graft-entry.v2.json`): `why`,
   `evidence_refs`, `critical_context`, `modified_files`, `verification`,
   `continuation`. v1 read + upgraded in memory. Code rules: unknown ref →
   item dropped; `verified` needs a toolResult ref; stable decision ids.
   Fork selection path-filters pitfalls only. One renderer
   (`renderCheckpoint`, fork | compact).
3. **Builder worker**: detached record jobs run a tool-calling agent over the
   raw on-disk lineage; output via `submit_checkpoint` tool args; required
   reading enforced; one-shot extraction as fallback. Truncation detected by
   `length`, output ≥ effective cap, or unclosed JSON.
4. **No coexistence logic**: pi-shadow-compact is retired; pi-graft owns
   `session_before_compact` (`compactTakeover: "ledger"` default).

## Consequences

- Wire type changes (`pi-graft.v2`); older installs ignore v2 entries.
  `remember` plugin configs must list `pi-graft.v2` in `custom_types`.
- Auto-splice may fork on an empty ledger when a native summary succeeds.
- In-session cache-warm extraction unchanged except prompt/refs.
- Open: brief token budget, builder model choice, verification gating of
  merge/push advice; acceptance bench (GF2 ≥ PC recall at ≤ PC tokens,
  worker ≥95%) not yet run.
