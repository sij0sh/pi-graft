# 0004. Ledger-Backed Compaction Takeover and Fork Seeding

- Status: accepted; amended by [0005](0005-unified-extract-record-compile-pipeline.md) (a stale ledger is refreshed by one cache-warm extraction before takeover; overflow stays zero-LLM)
- Date: 2026-12-07

## Context

Pi routes `/compact`, threshold compaction and overflow recovery through `session_before_compact`. Its handler gets only `ExtensionContext` (no `switchSession`), and overflow retries the aborted turn right afterwards. pi-graft did not hook it, so native LLM summaries raced with forks or were the only overflow path. Forks also carried no ledger watermark, so the ledger re-annotated the synthetic prefix as uncovered, human-authored history.

## Decision

- `splice` answers `session_before_compact` with a deterministic, zero-LLM `CompactionResult` rendered from the reduced ledger (`src/compact.ts`, `src/render.ts`). It keeps Pi's `firstKeptEntryId`. It defers to native compaction when the ledger is empty, when it is stale past `compactMaxUncoveredRounds` (except on overflow), or when `compactTakeover: "native"` is set.
- Every compiled fork gets a `pi-graft.v1` seed (`producer_model: "pi-graft/splice-seed"`) at its last message. `reduceGraftEntries` treats a seed as a full-state reset, because re-merging is not idempotent.
- Mid-session auto-splice stops the run at a turn boundary before compiling, then resumes it. This is needed because Pi 1.8 runs routed commands immediately, even mid-stream.

## Consequences

- Easier: No LLM call on the compaction path; overflow recovery can't itself overflow. Post-fork turns annotate only new work.
- Harder: Summary quality is bounded by ledger coverage. Mid-session forks discard the in-flight LLM request.
