# 0008. V2-Only Consolidation

- Status: accepted
- Date: 2026-12-14
- Supersedes: [0002](0002-unified-pi-graft-v1-schema-and-pi-reel-compat.md)
- Amends: [0005](0005-unified-extract-record-compile-pipeline.md),
  [0006](0006-detached-worker-and-sidecar-write-back.md),
  [0007](0007-ledger-v2-checkpoint-native-fallback-builder-worker.md)

## Context

The v1→v2 transition left compatibility bridges in place: v1 entries
upgraded in memory, `pi-reel.json`/`ledger`-block config remapping, flat
splice thresholds falling back to per-trigger ones, a multi-model worker
fallback ladder, and two near-duplicate checkpoint processes. Each bridge
was load-bearing in code but unexercised by current sessions.

## Decision

1. **One schema.** `pi-graft.v2` is the only wire format
   (`schemas/pi-graft-entry.v2.json`); the v1 schema file is deleted.
   Non-v2 session entries are ignored, never upgraded. Pitfall `id` and
   `status` are required end to end.
2. **One config.** `defaultConfig()` + declarative per-section field specs;
   unknown top-level/per-section keys throw. No `pi-reel.json`, no `ledger`
   block, no flat splice thresholds, no
   `splice.defaultProvider/defaultModel`, no `PI_REEL_*`/`PI_LEDGER_*` env.
   Every splice trigger carries its own required `thresholdPercent`.
3. **One model resolution.** A configured model that does not resolve fails
   loud (`model_not_found`). An inherited session model falls back once to
   Pi's default model, then fails closed to native Pi. No fallback list,
   no builtin ladder.
4. **One finalize pipeline, two engines.** Cache-warm one-shot extraction
   (interactive/shutdown) and the tool-calling builder (background) both
   end in `finalizeCheckpoint` (`applyRefRules` → `mergeGraftFields`) +
   `stampGraftEntry`. Fork gating is shared via `compileAndGateFork`.
5. **Commands.** `/reel` deleted; `/fork-compact` stays as the `/splice`
   alias.
6. **Size.** Every non-test file ≤ 400 effective LoC (guardrails ratchets
   cleared); hotspots split into single-purpose modules
   (`schema-types/parse/clean/refs/merge`, `record`, `builder-history`,
   `orient`, `fork-gate`, `splice-model`, `worker-lock`, `config-env`).

## Consequences

Old sessions with only v1 entries get no ledger (native compaction covers
them). Configs written for the bridge era throw on unknown keys instead of
being silently remapped.
