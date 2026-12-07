# 0005. Unified Extract → Record → Compile → Switch Pipeline

- Status: accepted
- Date: 2026-12-07
- Supersedes: [0001](0001-dual-half-ledger-and-retcon-free-boundary.md)
- Amends: [0004](0004-ledger-backed-compaction-takeover-and-fork-seeding.md)

## Context

Two halves (`src/ledger/`, `src/splice/`) were joined by a `pi-graft:flush` event bus. The annotator saw a lossy 32k-char distillation (`distill.ts`), was gated by regex triggers (`triggers.ts`), and ran on a separate prompt + model, which meant it got 0% prefix cache. Pi 1.8 sends the system prompt and tool declarations as `role: "system"` transcript messages. So an extension can replay the exact provider prefix: `convertToLlm(buildSessionProjection().messages)`, or the `context_with_system` snapshot.

## Decision

- One extension (`src/index.ts`). `./ledger` and `./splice` exports and the flush bus are removed. Version 0.2.0.
- **extract** (`src/extract.ts`): the live prefix verbatim plus one trailing user prompt, on the same model, thinking level and `sessionId`, with `disableContinuation: true`. No `systemPrompt` or `tools` fields. It retries once with a correction turn, which still hits the cache. It never runs on overflow, without headroom, or while a tool call is unresolved.
- **record**: `mergeGraftFields` (human-authority lock), then `pi.appendEntry("pi-graft.v1")` on the parent session.
- **compile** only after extraction finishes. `src/extract.ts` must not import retcon (INV-GRAFT-006).
- Record-only checkpoints run on idle (`extract.idleThresholdPercent`, 10%) and mid-session (`extract.midSessionThresholdPercent`, 45%, once per 10% band), below the splice thresholds.
- `session_before_compact`: if the ledger is behind and the reason is not overflow, one cache-warm extraction runs, then the ledger summary is returned. Overflow uses the existing entry, or falls back to native compaction.
- Session walking (`loadPiBranch`, `loadPiLineage`, `listSessionSlices`, `stripAbortedTail`, `toolCallPaths`) moves into retcon 0.1.23. `src/lineage.ts` becomes a thin adapter over it.

- Prior-slice recovery (0.2.2, `src/slices.ts`): optional `recover_hints` on the latest record. Tier 1: matching slice paths are re-read live. Tier 2: tool-free conclusions and recorded decisions/dead ends go into primer `hypotheses`/`decisions`/`dead_ends` (4k-token budget), never into the tail. Tier 3 (`retcon.compileHistoricSlice`) is deferred.

## Consequences

- Easier: the extractor sees the full, unclipped conversation. About 1,000 lines removed (distill, triggers, flush, ledger index). One hook per event; no ordering dependency between mounts.
- Harder: extraction cost scales with context size and is only cheap while the provider cache is warm (about 5 min TTL). Prefix parity can break because of other extensions' `before_provider_request` rewrites, hidden tool declarations, a forced `before_agent_start` prompt, or `blockImages`. A failure to anchor the snapshot is flagged as `cache:cold-risk`. The extraction model can no longer be configured.
