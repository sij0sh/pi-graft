# ADR 0010: Single Background Model & Unified Retcon Fork Compactor

Date: 2026-12-14

## Context

After ADR 0009 moved state extraction in-process (`src/extract.ts`), `src/native-summary.ts` remained as a second LLM role (`models.summary` / `brief.nativeSummary: "fallback"`), and `src/compact.ts` ran a separate `refresh` + `fileOps` compaction path on `session_before_compact`. Meanwhile, `assemble.ts` dumped the full checkpoint brief into Turn 1 (`user`) while leaving Turn 3 (`closing_anchor`) as a 3-line stub, and non-file tool outputs trimmed from the tail had no verbatim replay mechanism.

`retcon-bench` (`r15-041-bulk`, `ember-max-t3-cont-early`, `ember-max-t3-hist`) showed:

- `G2` without `native-summary` (`nativeSummary: null`) achieved `9.00/9` early recall (`cont-pigraft-livefork-safety-early`) and `7.25/8` resume recall (`0` invented).
- Adding a prose summary before `Settled decisions` / `Pitfalls` (`G2N`) dropped early recall (`7.50/9` vs `G2` `8.67/9`) by diluting `close_unsafe` / `close_stale`.
- `@retcon/core`'s `Turn 1 (goal) -> Turn 2 (tool reads/outputs) -> Turn 3 (closing_anchor)` layout (`HS`) achieved `88%` recall (`0` invented).

## Decision

1. **One background model (`extract.model`):** Delete `src/native-summary.ts`, `BriefConfig` (`brief`), `ModelsConfig` (`models`), `PI_GRAFT_SUMMARY_*`, and `PI_GRAFT_NATIVE_SUMMARY`. Extend `pi-graft.v2` with optional `summary` (capped at `1_500` chars) and `critical_tool_calls` (up to `8` ref-validated `toolResult`/`bashExecution` ids). Default `extract.model` to the live session model so periodic checkpoints remain cache-warm.
2. **Unified fork layout (`src/assemble.ts` + `src/replay.ts` + `src/render.ts`):**
   - **Turn 1 (`user`):** Goal + optional focus + human-authority `verified_invariants`.
   - **Turn 2a (`assistant -> toolResult`):** Live `git` + live `read` calls (dirty files, `read` calls promoted from `critical_tool_calls`, `key_files`).
   - **Turn 2b (`assistant -> toolResult`, when present):** Replayed non-file `critical_tool_calls` via `@retcon/core`'s generic `RecordedCall` + `RetconPlugin.steps()` (tail-deduped, sanitized via `sanitizeForContext`, capped at 4 KB/call and 12 KB total).
   - **Turn 3 (`assistant`, `closing_anchor`):** `renderCheckpoint(forked, "fork")` with `Summary` placed **after `Pitfalls`** (and human invariants omitted since they live in Turn 1).
   - **Tail:** Verbatim recent rounds via `prepareTail`.
3. **Zero-LLM overflow shim (`src/compact.ts`):** Strip `refresh`, `fileOps`, and `compactTakeover` branching. `session_before_compact` renders `renderCheckpoint(reduced, "compact")` from the latest saved checkpoint with zero LLM calls, returning `undefined` on an empty ledger (or stale non-overflow ledger) so Pi's native compactor handles cold-start edge cases.
4. **Module hygiene:** Move `activeCompactionSpan` into `src/lineage.ts` and break the `record.ts` / `commands.ts` / `switch.ts` circular import via `src/normalize.ts` and `src/record.ts`.

## Amendment (benchmark r16-044)

`retcon-bench` on `0.2.44` showed that moving the checkpoint brief to Turn 3 lost opening-turn primacy (early recall fell from `9.00/9` to `6.50/9`, with unchanged facts still missed and early reasoning tokens rising ~4.5x). It also showed that the expanded v2 checkpoint reply can exceed the `6_144` extraction budget, triggering the truncation retry and over-compressing `critical_context` (dropping exact ids).

- **Fork layout:** `renderCheckpoint(forked, "fork")` returns to Turn 1 (`checkpoint.task.goal`, user context, including human + assistant invariants); Turn 3 (`closing_anchor`) is again a concise branch/next-step anchor. `Summary` stays after `Pitfalls`, and Turn 2a/2b reads/replay are unchanged.
- **Extraction budget & truncation retry (updated after r17-045):** `DEFAULT_MAX_TOKENS` rises from `6_144` → `10_240` → `16_384` (clamped to `model.maxTokens`, retry ceiling `24_576`) so high/max-thinking extraction replies do not truncate on attempt 0. The truncation retry prompt is now `previous`-aware and no longer instructs `"only concise NEW delta items"` (which caused `r17-045`'s first-checkpoint retry to drop `D1–D3` from the opening context).
- Single background model, zero-LLM `compact.ts` shim, and `critical_tool_calls` replay remain as decided above.

## Amendment (benchmark r19 vs native compaction)

`retcon-bench` on `0.2.48` (`deepseek/deepseek-v4.1-flash` high) showed `pi-graft` costing ~1.6× more input tokens than native compaction (`14.8k` vs `9.2k`) and trailing on early recall (`7.00` vs `8.50`) while beating native on late recall (`7.75` vs `7.00`). Seed inspection identified four structural causes, resolved without adding LLM roles or config knobs:

- **Tail thinking-block stripping (`src/lineage.ts`):** `extractTailMessages` strips `thinking` and `redacted_thinking` blocks (and thinking-only assistant turns) from the spliced tail so `plaintext_inject` dialects do not waste `maxTailTokens` on historical scratchpads.
- **Goal-aware active-file preloading (`src/assemble.ts`, `src/render.ts`):** Turn 2a preloads only active working files (`dirty`, promoted `critical_tool_calls` reads, repo-local `modified_files`, `target` `key_files`, `next_step`-referenced `key_files`, and `remember` impact files), skipping lockfiles, capped at `8` files / `12 KB` (`maxReadBytes: 12_000`) with single files over `8 KB` (`maxSingleFileBytes: 8_000`) downgraded to a header preview, while non-preloaded `key_files` render as a concise `Key files on disk` index in Turn 1. `MAX_COMPLETED` rises from `5` to `12`.
- **Non-destructive ref hygiene & monotonic merge (`src/schema-refs.ts`, `src/schema-merge.ts`):** `applyRefRules` strips unknown refs from semantic items without deleting the items (preserving `verified → unverified` downgrade and strict `critical_tool_calls` filtering); `rolling_state.completed` merges monotonically (deduped union capped at `MAX_ROLLING_ITEMS`).
- **First-checkpoint & provenance guidance (`src/extract.ts`):** `checkpointRules` adapts Rule 1 when `previous` is absent (full-session capture treating any opening brief as authoritative prior state), keeps `summary` narrative-only, and explicitly requires provenance ID chains, root-cause mechanisms/counts, and direct imperatives for safe-state / leave-alone decisions.

## Amendment (benchmark r20 — tail budget, pitfall supersession, deterministic anchor carry-forward)

`retcon-bench` on `0.2.49` (`deepseek/deepseek-v4.1-flash` high) confirmed `f_parent_id` recovered (`0/4 → 4/4`) and preloaded files dropped (`7 → 2`), but exposed three issues: stripping thinking blocks without lowering `maxTailTokens` (`16_000`) let all 55 tail messages survive (`26.2k` actual input, `2.85×` native compaction, late median wall `40.5s`); first-checkpoint Rule 2 caused the extractor to mark the 20%-threshold pitfall `superseded` (`f_close_unsafe` `4/4 → 0/4`); and single-shot extraction over 105k tokens still dropped the opening brief's concurrent-workers root cause (`f_dup_cause` `1/4`). Resolved cleanly within ADR 0008 (v2-only) and ADR 0010 (single model):

- **Thinking-stripped tail budget (`src/config.ts`, `src/assemble.ts`):** Lower default `splice.maxTailTokens` from `16_000` to `5_000` so thinking-stripped tails stay bounded (~3–4 rounds / ~12–14 messages, matching native compaction's kept-tail size instead of 55 stale turns).
- **First-checkpoint pitfall supersession guard (`src/extract-prompt.ts`):** Split prompt templates into leaf module `src/extract-prompt.ts` (keeping `src/extract.ts` well under 400 LoC) and adapt Rule 2 by `hasPrevious`: first checkpoints emit pitfalls `active` unless replaced via `supersedes`, and neither mode retires a pitfall whose trigger/threshold mechanism still fires or whose incident rationale would be lost.
- **Deterministic first-checkpoint anchor carry-forward (`src/anchors.ts`):** Pure leaf module invoked by `extractState` only when `previous` is absent. Parses immutable/historical sections (`Verified notes`, `Critical context`, `Pitfalls`, `Hard constraints`, `Invariants`, `Settled/Key decisions`, `Abandoned approaches`, `Already done` — never mutable `Open issues`/`In progress`) from the opening user brief, plus any unreplaced causal `superseded` pitfalls on that first checkpoint, and appends up to 4 uncovered causal/identifier items into free `critical_context` slots (`<= MAX_CRITICAL_CONTEXT`, never evicting extracted items).

## Amendment (benchmark r21 — compound pitfalls and preload cost)

`retcon-bench` on the amended `0.2.49` tree scored `63/68` facts vs native compaction's `62/68` (`early 8.00` vs `8.50`, `late 7.75` vs `7.00`) with `13.8k` first-turn input (`1.50×` native). Seed inspection showed the remaining `+4.6k` input gap was entirely Turn 2a live file reads (`20.6 KB`, including `package-lock.json` and a `15.4 KB` whole-file target), and the sole early miss (`f_close_stale` `0/4`) came from splitting a compound incident's trigger threshold and stale-code failure mechanism across two pitfalls:

- **Compound-pitfall guidance (`src/extract-prompt.ts`):** Rule 7 instructs the extractor to keep combined trigger conditions and their concrete failure consequence in one pitfall rather than splitting them across pitfalls.
- **Bounded preload (`src/assemble.ts`):** Lockfiles (`package-lock.json`, `yarn.lock`, `pnpm-lock.yaml`, `Cargo.lock`, `uv.lock`, `mise.lock`, `bun.lock*`, etc.) are excluded from Turn 2a preload while remaining in `Key files on disk`; `maxReadBytes` drops to `12_000` and `maxSingleFileBytes` to `8_000` so oversized targets downgrade to a header preview.

## Consequences

- Removes ~400+ LoC of dual-model and dual-compactor machinery (`src/native-summary.ts`, `brief`/`models` config, `compact.ts` refresh path).
- Preserves verbatim non-file tool outputs across forks without re-running commands.
- Prevents `G2N`-style prose dilution by capping `summary` at `1_500` chars and placing it after `Pitfalls`.
