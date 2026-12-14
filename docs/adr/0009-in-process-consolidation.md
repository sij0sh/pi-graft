# 0009. In-Process Consolidation

- Status: accepted
- Date: 2026-12-14
- Supersedes: [0006](0006-detached-worker-and-sidecar-write-back.md)
- Amends: [0007](0007-ledger-v2-checkpoint-native-fallback-builder-worker.md), [0008](0008-v2-only-consolidation.md)

## Context

The detached worker, `.graft.ndjson` sidecar IPC, `builder.ts` multi-turn tool-calling agent, `slices.ts` prior-slice recovery, and `brief.nativeSummary: "always"` added ~2,000 LoC of complexity, split-brain state, and extension-provider gaps (`model_not_found` for extension-registered providers). Meanwhile:

- `extractState` already runs non-blocking in-process (`void (async () => ...)`) on `ctx.modelRegistry` and handles provider output-token clamping via truncation detection and a wider `maxTokens` retry.
- `retcon-bench` Tier 2.6 confirmed `brief.nativeSummary: "always"` (`G2N`) dilutes the v2 ledger (`7/9` early vs `G2` `9/9`).
- A live `retcon-bench` gate (`r15-oneshot` via `extractState` vs `r14-max` via `builder.ts` on `meta/muse-ember-1.1` thinking `max`) confirmed `extractState` matches `builder.ts` on early recall (`8.75/9` vs `8.75/9`, `invented=0`) while running ~3× faster (`80.7s` vs `235s`), using ~70× less uncached input (`2,787` vs `198,024`), and producing a ~4k-smaller fork (`30,734` vs `34,743` approxTokens).

## Decision

1. **In-process only:** Delete `worker.ts`, `worker-job.ts`, `sidecar.ts`, `spawn.ts`, `worker-lock.ts`, and `INV-GRAFT-007`. All background and shutdown records run in-process via `runRecord` and `pi.appendEntry`.
2. **Single extraction engine:** Delete `builder.ts` and `builder-history.ts`. `extractState` (`extract.ts`) is the sole checkpoint producer, with a 3-attempt retry loop (`MAX_ATTEMPTS = 3`) so merged causal-pitfall validation (`pitfalls.ts`) and truncation/parse retries do not collide.
3. **Cut `slices.ts` & `recover_hints`:** Remove prior-slice recovery and `recover_hints` from the schema, prompt, and compiler.
4. **Narrow `brief.nativeSummary`:** Support `"off" | "fallback"` only (remove `"always"`).
5. **Strict models config:** `models` holds `{ extract?, summary? }` only (`background`, `builder`, `extract.workerBuilder`, and `splice.maxRecoveredTokens` removed).
