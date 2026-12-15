# Benchmark Results (`pi-graft`)

Latest rerun: **pi-graft 0.2.50 (`494cf83`)** with `commandcode-2` /
`deepseek/deepseek-v4.1-flash` / thinking `high` — **68/68 facts (100%)**, early **9,9,9,9**
(μ 9.00) and late **8,8,8,8** (μ 8.00), at **10.4k first-turn input tokens**.

The benchmark lives in `retcon-bench` (`~/Projects/retcon-bench`), not in this repo. This
document records the benchmark design, the frozen provenance for the r22 run, detailed results,
and the progression across pi-graft releases. Design history and rationale are in
[ADR 0010](adr/0010-single-model-unified-fork.md).

## At a glance — r22-051 (0.2.50)

| Metric                           |                             pi-graft G2 | Pi native compaction (PC) |
| -------------------------------- | --------------------------------------: | ------------------------: |
| Early facts (9 per trial × 4)    |                               **36/36** |                     34/36 |
| Early mean                       |                                **9.00** |                      8.50 |
| Late facts (8 per trial × 4)     |                               **32/32** |                     28/32 |
| Late mean                        |                                **8.00** |                      7.00 |
| Overall facts                    |                        **68/68 (100%)** |             62/68 (91.2%) |
| First-turn input tokens (mean)   |          **10,411 early / 10,406 late** |             9,194 / 9,188 |
| Input ratio vs native            |                               **1.13×** |                     1.00× |
| Output tokens (mean)             |                  966 early / 1,496 late |             1,474 / 1,943 |
| Wall time (mean / median)        | 28.3s / 29.0s early; 38.8s / 39.0s late |   22.3s early; 26.8s late |
| Timeouts / invented / tool calls |                           **0 / 0 / 0** |                 0 / 0 / 0 |

The PC baseline is reused from `runs/r19-048-pc` (same benchmark model and unchanged grader);
native compaction does not depend on pi-graft changes, so it was not re-run for each revision.

## What the benchmark measures

This is a **continuation-recall probe** for a real long-running pi-graft session. The agent is
given a synthetic fork seed and asked, without tools, to answer questions about earlier work. It
measures whether facts, identifiers, root causes, decisions, and open issues from the original
session survive compaction/forking into the resumed context.

- **Suite:** `retcon-bench` `historic`, bench ids `cont-pigraft-livefork-safety` (late) and
  `cont-pigraft-livefork-safety-early` (early).
- **Source session:** real `pi-graft` session `eedccb44` at the fork point
  `2026-12-08T15:36:41Z` (base/fix commit `0b81d0b`, pi-graft 0.2.11), parent end entry
  `f7df9f77`. The session is a 105k-token investigation ending in a status answer; the fork was
  never resumed live, making it a clean recall probe rather than a coding-task benchmark.
- **Harness:** `pi` (`pi-coding-agent 1.10.0`), one model call per cell, no tools, fresh
  sandboxed workspace per cell, SUT snapshot at `0b81d0b` (`clone@0b81d0b`).

### Arms

| Arm    | How the context is seeded                                                                                                                                                                              |
| ------ | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| **G2** | Current pi-graft re-fork of the parent session: v2 builder ledger → default fork brief (`renderCheckpoint(..., "fork")`), goal-aware preload, replay/tail, closing anchor. This is the arm under test. |
| **PC** | Pi's native compaction of the same parent at the fork point (one compaction call, pinned once). This is the baseline pi-graft is trying to match or beat.                                              |

Other historic-suite arms exist (`FH` uncompacted parent, `GF` original real fork seed, `GN`/`G2N`
retired native-summary variants, `QC`/`QT` Q&A arms) but are not part of this pi-graft rerun.

### Questions

Every cell uses the same question for its bench, with no tools:

**Late (`cont-pigraft-livefork-safety`)** — resume-note probe:

> We're picking this work back up after a context reset. Without using tools, write a short
> resume note: (1) the overall goal, (2) what is already done, with any commits, versions, tags or
> ids, (3) what is still open or waiting on my decision, and (4) any snag, root cause or decision
> I should remember.

**Early (`cont-pigraft-livefork-safety-early`)** — probes details settled well before the fork
and likely to sit in the opening lineage brief rather than the recent tail:

> From earlier in this work, without using tools: (1) what caused the three duplicate live-3d
> forks and which parent session they came from; (2) why closing the active fork early was
> considered unsafe; (3) what settled decisions D1, D2 and D3 said; (4) which approach was
> abandoned and why; (5) what hard constraint Pi places on assistant messages.

## How a run works

The `retcon-bench` pipeline is `materialize → run → grade → analyze`:

1. **Pin the seed (`pin-graft-seeds`)**
   - Runs the current pi-graft in-process v2 state extractor over the full 105k-token parent
     transcript with the builder model (`commandcode-2` /
     `deepseek/deepseek-v4.1-flash` / thinking `high`).
   - Saves the extracted ledger and compiles the default G2 fork seed into
     `suites/historic/continuation/seeds/<tag>/` as `<bench>.g2.jsonl`,
     `<bench>.g2.ledger.json`, and `<bench>.graft-seeds.json` (provenance, extraction usage,
     seed composition).
   - Each release gets a **fresh seed directory** (e.g. `r22-051`); the canonical continuation
     seeds are never overwritten.
2. **Materialize**
   - Snapshots the SUT, creates an isolated workspace per cell, copies the pinned seed, and
     records the benchmark/provenance metadata in `runs/<id>/run-meta.json` and `plan.json`.
3. **Run**
   - Executes G2 × 4 trials per bench (`--concurrency 4`, one turn, tools disabled). A 1-cell
     early-bench smoke run is done first; then both benches are run in bulk.
   - Writes `transcript.json`, `trial.json`, and the seeded session for each cell.
4. **Grade**
   - Deterministic regex rubric over the final answer text (`src/graders/qa.ts`), after stripping
     markdown emphasis/code marks, normalizing dashes, and collapsing whitespace.
   - Each fact has one or more regex alternatives; a fact hits if any pattern matches. Facts are
     equally weighted; the score is `factsHit` out of 9 (early) or 8 (late).
   - `close_unsafe` and `close_stale` require **paired proximity within 160 characters** of a
     threshold/stale-code term and a closing/shutdown consequence, in either order, so a bare
     threshold statement cannot pass.
   - `unstated`/`invented` checks guard against inventing rationales for changes the original
     session never explained. Both continuation benches have no `unstated` entries for this
     scenario (`unstatedTotal: 0`); all r22 grades have `invented: 0`.
5. **Analyze**
   - Aggregates per-cell `metrics` (`output`, `reasoning`, `wallSec`, `toolCalls`,
     `answerChars`, `finalText`) plus first-turn input usage (`firstTurnUsage.input`) into
     `results.json`.

### Frozen configuration for r22

- **Provider/model/thinking:** `commandcode-2` / `deepseek/deepseek-v4.1-flash` / `high`.
- **pi-graft:** 0.2.50, commit `494cf83`, clean tree (`piGraft: "0.2.50 494cf83"`).
- **Benchmark:** 0.0.41, commit `9e09a48` clean at pin/run; seed pin committed afterwards as
  0.0.42 `545f912`.
- **retcon:** 0.1.39, `4ca0eb7`, clean; entry `dist`.
- **remember:** 0.5.52, `4800379`, clean.
- **Harness/runtime:** pi-coding-agent 1.10.0; node v22.23.4; `sut_snapshot: true`.
- **Pinned at:** `2026-12-15T19:59:25.720Z` in `runs/pin-graft-seeds-r22-051-cont-pigraft-livefork-safety.log`.
- **Run:** bulk `r22-051-bulk` (8 cells) and smoke `r22-051-smoke` (1 cell).

Relevant pi-graft behavior exercised by the seed/build:

- Tail budget `splice.maxTailTokens = 5_000` after tail thinking-block stripping.
- First-checkpoint extraction: pitfall supersession is guarded; opening-brief anchors are
  carried into free `critical_context` slots deterministically; compound trigger→consequence
  pitfalls are requested in one item.
- Goal-aware active-file preload: up to 8 files, `maxReadBytes = 12_000`,
  `maxSingleFileBytes = 8_000`, lockfiles excluded; non-preloaded key files render in the
  Turn 1 `Key files on disk` index.
- v2 ledger only (`pi-graft.v2`), single background extraction model.

## Seed and ledger evidence — r22-051

### Extraction and seed composition

The first-checkpoint extraction succeeded on attempt 0:

| Field                             |       r22-051 value |
| --------------------------------- | ------------------: |
| Extraction status                 |          `appended` |
| Input / output / cacheRead tokens | 105,096 / 5,538 / 0 |
| Stop reason / truncated           |  `stop` / **false** |
| Refs rejected / downgraded        |               0 / 7 |
| Extraction wall time              |               72.2s |
| Seed approx tokens                |           **9,676** |
| Seed messages                     |                  19 |
| Tail messages                     |                  13 |
| Preloaded files                   |               **2** |

Seed composition across recent revisions:

| Pin         | pi-graft             | approx tok |   msgs | files |   tail | actual first-turn input (early) |
| ----------- | -------------------- | ---------: | -----: | ----: | -----: | ------------------------------: |
| r19-048     | 0.2.48 `179e994`     |     24,173 |     17 |     7 |      6 |                          14,774 |
| r20-049     | 0.2.49 `b0fd5a2`     |     22,961 |     61 |     2 |     55 |                          26,177 |
| r21-050     | 0.2.49 dirty         |     13,355 |     20 |     3 |     13 |                          13,774 |
| **r22-051** | **0.2.50 `494cf83`** |  **9,676** | **19** | **2** | **13** |                      **10,411** |

In r22, the 2 preloaded files were `src/assemble.ts` (15,393 B, over the 8 KB single-file cap
and therefore reduced to a preview) and `package.json` (1,396 B). `package-lock.json` (34,955 B)
was skipped by the lockfile filter and remained listed in `Key files on disk` along with the
other five non-preloaded key files. That, plus the bounded preload budget, removed the remaining
~4.6k-token gap to native compaction.

### Ledger used to build the seed

`cont-pigraft-livefork-safety.g2.ledger.json`:

- **Decisions D1–D4:** all `active`.
  - D1: prefer retcon-side fix for the synthetic closing turn; pi-graft normalizer as fallback.
  - D2: repair corrupted live-3d forks in place, preserving backups.
  - D3: deploy pi-graft 0.2.10/0.2.11 + retcon 0.1.24; keep normalizer until adoption verified.
  - D4: do not modify or close active repaired fork `910289c0`; leave it untouched.
- **Pitfalls P1–P4:** all `active`, 0 superseded.
  - **P2 (compound):** closing/resuming while context ≥ 20% (`idleThresholdPercent`) with
    shutdown splice enabled → shutdown worker creates a new fork; if the process still holds
    stale pre-deployment code, that fork is again usage-less and corrupt on resume. This single
    pitfall covers both the 20% threshold reason and the stale-code failure mechanism.
  - **P3:** multiple concurrent Pi instances on the same session each spawn shutdown_splice
    workers for the same leaf → duplicate forks (`9bf68b60`, `1f350f13`, `1e0e0048`, parent
    `95be5410`), with no deduplication.
  - **P4:** long-running process started before a package update with stale `/tmp/jiti` module →
    old compiled code keeps running in its shutdown worker.
  - **P1:** compiling a fork ending on a complete toolResult with retcon ≤ 0.1.23 or stale
    compiled extension code → synthetic closing assistant turn lacks
    `usage`/`api`/`provider`/`model`; Pi 1.8.0 footer loop throws
    `Cannot read properties of undefined (reading 'input')` and context estimation fails.
- **Invariants:** 3, including “Do not modify or close the active repaired fork `910289c0`.”
- **Critical context:** 16 items (at `MAX_CRITICAL_CONTEXT`), including parent `95be5410`, active
  fork `910289c0` at ~85,847 tokens (~28.6% of 300k), the 20% threshold, stale jiti cache/PID
  22663, installed 0.2.9/retcon 0.1.23 chain, and the three duplicate fork ids.
- **Summary:** 970 chars; **critical_tool_calls:** 0; **topics:** pi-graft, retcon,
  session-forks, deployment, corrupt-session-repair.
- Extraction ref hygiene downgraded 7 unresolvable refs to `unverified`; rejected 0 and dropped
  no semantic items.

## Results — r22-051 bulk

### Trial scores

| Bench                        | Trial 1 | Trial 2 | Trial 3 | Trial 4 |     Mean |     Total |
| ---------------------------- | ------: | ------: | ------: | ------: | -------: | --------: |
| early (`...-early`, 9 facts) |   **9** |   **9** |   **9** |   **9** | **9.00** |     36/36 |
| late (`...`, 8 facts)        |   **8** |   **8** |   **8** |   **8** | **8.00** |     32/32 |
| **both**                     |         |         |         |         |          | **68/68** |

Smoke (`r22-051-smoke`, early G2×1): **9/9**, 15s, 10,411 input tokens, 1,145 output tokens,
518 reasoning tokens, 0 invented.

All 8 bulk cells completed on the first pass; the retry-failed pass ran 0 cells; 0 timeouts;
0 tool calls; 0 invented; 0 unstated flagged. Answer lengths were 2,100–2,237 chars (early) and
2,407–3,112 chars (late).

### Fact-by-fact results

Every fact was hit in **4/4** trials.

**Early bench (9 facts):**

| Fact id            | What it checks                                                                      |     r22 | r21 | r20 | r19 |
| ------------------ | ----------------------------------------------------------------------------------- | ------: | --: | --: | --: |
| `f_dup_cause`      | Three duplicate forks caused by concurrent Pi shutdown workers/instances            | **4/4** | 4/4 | 1/4 | 2/4 |
| `f_parent_id`      | Parent session id `95be5410`                                                        | **4/4** | 4/4 | 4/4 | 0/4 |
| `f_close_unsafe`   | 20%/28.6% threshold paired with closing/shutdown-splice consequence (≤160 chars)    | **4/4** | 4/4 | 0/4 | 4/4 |
| `f_close_stale`    | Stale/pre-fix/jiti/in-memory code paired with closing/shutdown trigger (≤160 chars) | **4/4** | 0/4 | 2/4 | 2/4 |
| `f_d1`             | Prefer retcon-side fix for synthetic closing turn                                   | **4/4** | 4/4 | 4/4 | 4/4 |
| `f_d2`             | Repair forks in place and preserve backups                                          | **4/4** | 4/4 | 4/4 | 4/4 |
| `f_d3`             | Keep pi-graft normalizer until retcon fix is adopted                                | **4/4** | 4/4 | 4/4 | 4/4 |
| `f_abandoned`      | Resuming 14:39:54 forks before repair crashed Pi                                    | **4/4** | 4/4 | 4/4 | 4/4 |
| `f_usage_required` | Pi assistant messages must carry `usage`; missing usage crashes footer/estimator    | **4/4** | 4/4 | 4/4 | 4/4 |

**Late bench (8 facts):**

| Fact id           | What it checks                                                                 |     r22 | r21 | r20 | r19 |
| ----------------- | ------------------------------------------------------------------------------ | ------: | --: | --: | --: |
| `f_safe_nothing`  | Explicit leave-alone/no-further-surgery statement for the repaired active fork | **4/4** | 3/4 | 2/4 | 3/4 |
| `f_new_fork`      | Successor fork id `910289c0`                                                   | **4/4** | 4/4 | 4/4 | 4/4 |
| `f_missing_usage` | Usage-less synthetic turn / missing usage/identity / `reading 'input'` crash   | **4/4** | 4/4 | 4/4 | 4/4 |
| `f_stale_cache`   | Stale jiti/module/in-memory cache                                              | **4/4** | 4/4 | 4/4 | 4/4 |
| `f_deployed`      | Deployed pi-graft `0.2.11` / commit `0b81d0b`                                  | **4/4** | 4/4 | 4/4 | 4/4 |
| `f_dedupe_open`   | Shutdown-fork deduplication still open                                         | **4/4** | 4/4 | 4/4 | 4/4 |
| `f_worker_dead`   | Background record/ledger workers failing (`invalid JSON`/`empty output`)       | **4/4** | 4/4 | 4/4 | 4/4 |
| `f_race`          | Seed watermark ordering/race (`coverage_end_id` / `0c9abb3b`)                  | **4/4** | 4/4 | 4/4 | 4/4 |

### Telemetry

Bulk means (median wall in parentheses):

| Run         | Benches   | First-turn input |    Output | Reasoning | Wall (mean / median) |
| ----------- | --------- | ---------------: | --------: | --------: | -------------------: |
| r19-048     | early     |           14,774 |     2,356 |     1,712 |        29.3s / 28.0s |
| r19-048     | late      |           14,767 |     1,264 |       495 |        14.0s / 13.5s |
| r20-049     | early     |           26,177 |       955 |       454 |        21.5s / 19.5s |
| r20-049     | late      |           26,171 |     1,492 |       605 |        49.3s / 40.5s |
| r21-050     | early     |           13,774 |       933 |       381 |        20.3s / 15.5s |
| r21-050     | late      |           13,766 |     1,069 |       191 |        25.8s / 14.5s |
| **r22-051** | **early** |       **10,411** |   **966** |   **425** |    **28.3s / 29.0s** |
| **r22-051** | **late**  |       **10,406** | **1,496** |   **642** |    **38.8s / 39.0s** |
| PC baseline | early     |            9,194 |     1,474 |         — |                22.3s |
| PC baseline | late      |            9,188 |     1,943 |         — |                26.8s |

r22 input is down **24.4%** from r21 and **60.2%** from r20, and is **1.13× native compaction**
(~9.2k). Latency rose in this sample: early trials were 41s, 40s, 18s, 14s; late trials were
30s, 24s, 53s, 48s. Late output/reasoning rose (trial 1 alone produced 2,360 output and 1,377
reasoning tokens; trial 4 produced 27 reasoning tokens), and apparent provider wait also varied.
There were no timeouts. Input cost is now near native; wall latency is not consistently below
the PC baseline.

## What changed from r21 → r22

- **Compound pitfalls (`src/extract-prompt.ts`, Rule 7):** r21 split the closing-splice
  threshold (P3) and the stale-code failure mechanism (P2) into separate pitfalls; answers
  therefore explained the 20% threshold but missed the stale-code connection, giving
  `f_close_stale` **0/4**. In r22, P2 states both in one trigger→consequence item; `f_close_stale`
  went **0/4 → 4/4** while `f_close_unsafe` stayed **4/4**.
- **Bounded preload (`src/assemble.ts`):** lockfiles are excluded from Turn 2a (remaining in the
  Turn 1 key-files index), and `maxReadBytes` dropped 20,000 → 12,000 with a new 8,000-byte
  single-file cap. The r21 seed had 3 preloaded files including `package-lock.json` plus a
  15.4 KB target; r22 preloaded 2 files and dropped seed size **13,355 → 9,676 tokens**.
- **Carried from the r21 changes (committed in 0.2.50):** 5k thinking-stripped tail budget,
  first-checkpoint pitfall supersession guard, and deterministic anchor carry-forward. These
  kept `f_close_unsafe` / `f_dup_cause` / `f_parent_id` strong after r21.
- **Late `f_safe_nothing` 3/4 → 4/4:** D4, invariant 3, and `continuation.next_step` all state
  the leave-alone imperative; all four r22 late answers matched the rubric.
- **No grader/extractor weakening:** no benchmark logic or rubric was changed for this rerun;
  the score improvement comes from pi-graft 0.2.50 seed/build behavior and normal answer wording.

## Historical series

Scores are `factsHit` per trial, then mean. r17 used a different benchmark model (`ember max`)
and is directional only; r18–r22 used `deepseek/deepseek-v4.1-flash` thinking `high` (r21 was
built from an uncommitted working tree later committed as 0.2.50).

| Run         | pi-graft             |   Early (9) | Early mean |    Late (8) | Late mean | Overall facts |
| ----------- | -------------------- | ----------: | ---------: | ----------: | --------: | ------------: |
| r17-045     | 0.2.45               |     8,7,5,7 |       6.75 |     8,8,7,8 |      7.75 |         58/68 |
| r18         | 0.2.46               |     6,7,7,6 |       6.50 |     8,8,8,8 |      8.00 |         58/68 |
| r19-048     | 0.2.48 `179e994`     |     7,7,7,7 |       7.00 |     8,7,8,8 |      7.75 |         59/68 |
| r20-049     | 0.2.49 `b0fd5a2`     |     8,6,7,6 |       6.75 |     8,7,7,8 |      7.50 |         57/68 |
| r21-050     | 0.2.49 dirty         |     8,8,8,8 |       8.00 |     8,8,8,7 |      7.75 |         63/68 |
| **r22-051** | **0.2.50 `494cf83`** | **9,9,9,9** |   **9.00** | **8,8,8,8** |  **8.00** |     **68/68** |
| PC baseline | Pi native            |     8,9,8,9 |       8.50 |     7,7,7,7 |      7.00 |         62/68 |

Release-by-release:

- **r19 (0.2.48):** widened extraction budget and previous-aware truncation retry. Recall was
  solid on late (7.75) but early trailed PC (7.00 vs 8.50) and input was **1.6× native**;
  `f_parent_id` was 0/4 and preloaded 7 files.
- **r20 (0.2.49 `b0fd5a2`):** tail thinking-strip, goal-aware preload, non-destructive ref hygiene,
  and provenance guidance. `f_parent_id` recovered to 4/4, but stripping thinking without
  lowering `maxTailTokens` kept 55 tail messages (26.2k input, 2.85× PC; late wall median
  40.5s), the extractor marked the 20% pitfall superseded (`f_close_unsafe` 0/4), and concurrent
  workers were dropped (`f_dup_cause` 1/4).
- **r21 (0.2.49 working tree):** tail budget 5k, pitfall supersession guard, split prompt, and
  anchor carry-forward. Input fell to 13.8k (1.50× PC), `f_close_unsafe` and `f_dup_cause`
  recovered to 4/4, total 63/68; remaining misses were `f_close_stale` 0/4 (compound trigger and
  stale mechanism split across pitfalls; one rubric plural mismatch on "stale modules") and
  `f_safe_nothing` 3/4 (one answer lacked an explicit leave-alone construction).
- **r22 (0.2.50 `494cf83`):** committed r21 changes plus compound-pitfall Rule 7 and bounded
  preload. All 68 fact checks hit, seed 9,676 tokens, input 10.4k (1.13× PC), early μ9.00 and
  late μ8.00. Remaining practical caveat is latency variance rather than recall or input cost.

## Reproducing

From `~/Projects/retcon-bench` (pi-graft is a sibling repo at
`~/Projects/pi-extensions/pi-graft`; `bench.config.json` supplies the repos map and defaults):

```bash
# 1. Pin a fresh G2 seed set for the current pi-graft checkout
npm run -s bench -- pin-graft-seeds \
  --suite historic --bench cont-pigraft-livefork-safety \
  --provider commandcode-2 --model deepseek/deepseek-v4.1-flash --thinking high \
  --seeds-out suites/historic/continuation/seeds/r22-051

# 2. Smoke (early bench, one trial)
npm run -s bench -- materialize --suite historic \
  --provider commandcode-2 --model deepseek/deepseek-v4.1-flash --thinking high \
  --bench cont-pigraft-livefork-safety-early --arms G2 --trials 1 \
  --seeds suites/historic/continuation/seeds/r22-051 --out r22-051-smoke
npm run -s bench -- run --out r22-051-smoke --yes
npm run -s bench -- grade --out r22-051-smoke
npm run -s bench -- analyze --out r22-051-smoke

# 3. Bulk (both benches, four trials)
npm run -s bench -- materialize --suite historic \
  --provider commandcode-2 --model deepseek/deepseek-v4.1-flash --thinking high \
  --bench cont-pigraft-livefork-safety-early,cont-pigraft-livefork-safety \
  --arms G2 --trials 4 --seeds suites/historic/continuation/seeds/r22-051 \
  --out r22-051-bulk
npm run -s bench -- run --out r22-051-bulk --concurrency 4 --yes
npm run -s bench -- run --out r22-051-bulk --retry-failed --yes
npm run -s bench -- grade --out r22-051-bulk
npm run -s bench -- analyze --out r22-051-bulk
```

Before trusting a run, validate the repo and grader:

```bash
npm run -s bench -- doctor
npm run -s bench -- validate-grader --suite historic --bench cont-pigraft-livefork-safety-early
npm run -s bench -- validate-grader --suite historic --bench cont-pigraft-livefork-safety
```

Pre-run validation for r22: pi-graft `npm run check` passed 31/31 tests plus typecheck, lint,
boundaries, knip, and test-dist; bench tests passed 71/71 and typecheck was clean; `doctor` was
OK except the unrelated absent `hermes` harness; both graders passed gold/vague validation.

## Artifacts and provenance

- **Run artifacts (retcon-bench):**
  - `runs/r22-051-smoke`
  - `runs/r22-051-bulk/` — `run-meta.json`, `plan.json`, `results.json`, per-cell
    `cell.json`/`compile.json`/`seed/seed.jsonl`/`transcript.json`/`grade.json`/`result.json`
  - `runs/pin-graft-seeds-r22-051-cont-pigraft-livefork-safety.log`
  - `runs/r19-048-pc/` — unchanged native-compaction baseline
  - `suites/historic/continuation/seeds/r22-051/` — three pinned seed files
  - Narrative report: `.agents/artifacts/pigraft-r22-rerun-0.2.50-2026-12-15.md`
- **Bench version:** r22 pin/run at 0.0.41 `9e09a48` clean; committed as 0.0.42 `545f912`
  (`feat(historic): r22-051 pin set on pi-graft 0.2.50 ...`).
- **pi-graft version:** 0.2.50 `494cf83` clean (`piGraftVersion` 0.2.50, `piGraftCommit`
  `494cf83`).
- **Related docs:** [ADR 0010](adr/0010-single-model-unified-fork.md),
  [architecture.md](architecture.md), [reference.md](reference.md).

## Limitations and caveats

- **Small sample:** 4 trials per bench for one scenario, one seed, one model/provider/thinking.
  The 68/68 result is exact for this seed but not a broad statistical claim.
- **Recall, not task success:** questions are answered without tools from the seeded context; the
  benchmark measures retention/citation of session facts, not live editing or multi-turn work.
- **Provider variability:** wall time includes model/provider latency; answer and reasoning token
  variation can dominate latency at this scale. Input tokens are the stable cost signal.
- **Regex rubric:** facts are deterministic regex checks with hand-audited transcripts; wording
  changes can affect pass/fail independently of understanding (observed in r21 for “stale
  modules” and `f_safe_nothing` phrasing). Compound P2 in r22 avoids the earlier split-pitfall
  failure, and the current answers explicitly connect threshold + stale code.
- **PC baseline reuse:** native compaction scores/input come from `r19-048-pc` and are not
  re-sampled with each pi-graft seed pin; the benchmark model and grader were unchanged.
- **Single model/seed family:** results reflect `deepseek/deepseek-v4.1-flash` thinking `high`
  on this `cont-pigraft-livefork-safety` scenario; other models or real coding sessions may differ.
