# pi-graft — technical reference

Overview: [README](../README.md).

Layer-3 session continuity for Pi: cache-warm state extraction plus `retcon` fork-compaction.

One pipeline, one extension: **extract → record → compile → switch**.

1. **extract** — side call over the live session's unmodified provider prefix
   (system prompt + tool declarations ride as transcript `system` messages in
   Pi) + one appended prompt. Same model, thinking level and `sessionId`;
   `disableContinuation: true`. Prefix cache covers all but the prompt.
2. **record** — merged state appended as a `pi-graft.v2` `CustomEntry` on the
   parent session (human-authority lock applies). Detached record workers run
   a tool-calling **builder** over the raw on-disk lineage instead (see below).
3. **compile** — `retcon.compileSession` builds a synthetic fork from the
   folded lineage + verbatim tail. Runs only after extraction finished.
4. **switch** — Pi `switchSession` onto the fork.

**Prior-slice recovery.** A checkpoint may carry `recover_hints` (paths,
topics, queries) when work returns to an earlier slice (a span between
compactions/forks across the `parentSession` lineage). The next fork then:

- re-reads matching files **live** (never replays old tool results);
- adds tool-free conclusions plus recorded decisions/dead ends from the top
  1-2 matching slices to the Turn-4 primer as unverified hypotheses
  (≤800 tokens). Never added to the verbatim tail.

## Install

Requires Node `>=22.19` and Pi coding agent `^1.7.0`.

```bash
pi install npm:pi-graft
# installs pi-graft (prebuilt dist/) plus @retcon/core from npm; no build step.
# Local checkout: run `npm run build` once, then point Pi at the checkout.
```

```json
{
  "extensions": ["pi-graft"]
}
```

`pi-graft/ledger` and `pi-graft/splice` subpaths were removed in 0.2.0; use
`extract.enabled` / `splice.enabled` instead.

### `remember` Fact-Plugin

`src/remember-plugin.ts` (Node, no deps) mirrors `pi-graft.v2` (and v1) entries into
`graft_deltas` / `graft_items` tables plus `leads` and `signals`
(`paths`, `topics`). It folds with `src/schema.ts` `mergeGraftFields`, so
supersession and the human-authority lock match the extension exactly.

Register via any one of:

```bash
export REMEMBER_PLUGINS='[{"name":"pi-graft","custom_types":["pi-graft.v2","pi-graft.v1"],"command":["pi-graft-remember-plugin"],"tables":["graft_deltas","graft_items"]}]'
# (or ["node", "/abs/path/to/node_modules/pi-graft/dist/remember-plugin.js"] when the bin shim is not on PATH;
#  from a checkout without a build: ["node", "--experimental-strip-types", "--no-warnings", "/abs/path/to/pi-graft/src/remember-plugin.ts"])
```

```bash
remember --plugin '{"name":"pi-graft","custom_types":["pi-graft.v2","pi-graft.v1"],"command":["pi-graft-remember-plugin"]}' query "SELECT * FROM graft_items LIMIT 5"
```

```json
{
  "plugins": [
    {
      "name": "pi-graft",
      "custom_types": ["pi-graft.v2", "pi-graft.v1"],
      "command": ["pi-graft-remember-plugin"]
    }
  ]
}
```

`schemas/pi-graft-entry.v2.json` is the wire SSOT (v1 read and upgraded in memory); extension and plugin share `src/schema.ts`.
Node refuses type-stripping under `node_modules/`, so npm installs run the compiled `dist/remember-plugin.js` (via the `pi-graft-remember-plugin` bin shim, plain Node, no strip-types flags); `--experimental-strip-types .../src/remember-plugin.ts` works only from a checkout.

> **XDG note:** `remember` today reads plugins from `$REMEMBER_PLUGINS`,
> `--plugin`, and `settings.json` inside the skill repo. Until the 8-line
> `configured_plugins()` XDG lookup lands (`$XDG_CONFIG_HOME/remember/plugins.json`,
> default `~/.config/remember/plugins.json`), registering here edits tracked
> skill files. Prefer `$REMEMBER_PLUGINS` so enabling/removing `pi-graft` never
> dirties `~/.agents/skills/remember`.

## Config: `pi-graft.json`

`~/.pi/agent/pi-graft.json` (global), then `.pi/pi-graft.json` (trusted
project), then env. Missing file: defaults. Invalid value: throws (notified).

```json
{
  "extract": {
    "enabled": true,
    "maxTokens": 6144,
    "idleThresholdPercent": 10,
    "midSessionThresholdPercent": 45,
    "minNewRounds": 2,
    "notifyOnExtract": false,
    "workerBuilder": true
  },
  "brief": {
    "nativeSummary": "fallback",
    "nativeSummaryMaxTokens": 2000
  },
  "models": {
    "background": { "provider": "commandcode", "id": "deepseek/deepseek-v4.1-flash", "thinkingLevel": "low" },
    "builder": { "provider": "", "id": "" },
    "summary": { "provider": "", "id": "" },
    "extract": { "provider": "", "id": "" }
  },
  "splice": {
    "enabled": true,
    "onIdle": { "enabled": true, "thresholdPercent": 20, "minimumTokens": 0 },
    "onShutdown": { "enabled": true, "thresholdPercent": 20, "minimumTokens": 0, "minRoundsSinceFork": 1 },
    "onMidSession": { "enabled": true, "thresholdPercent": 70 },
    "model": { "provider": "commandcode", "id": "deepseek/deepseek-v4.1-flash" },
    "idleThresholdPercent": 20,
    "midSessionThresholdPercent": 70,
    "minRoundsSinceFork": 2,
    "shrinkageRatio": 0.85,
    "suppressedBypassTokens": 8000,
    "idleTailRounds": 4,
    "midSessionTailRounds": 4,
    "maxTailTokens": 16000,
    "maxLineageDepth": 16,
    "maxRecoveredTokens": 800,
    "rememberTimeoutMs": 8000,
    "defaultProvider": "commandcode",
    "defaultModel": "deepseek/deepseek-v4.1-flash",
    "compactTakeover": "ledger",
    "compactMaxUncoveredRounds": 8
  }
}
```

- `extract` thresholds sit below `splice` ones: record-only checkpoints land
  before a fork or overflow needs them.
- `models` (all optional; unset/`null`/blank `{ "provider": "", "id": "" }` =
  inherit session model; blank resets a global value from the project file;
  half-set pair throws; `thinkingLevel` ∈ off|minimal|low|medium|high|xhigh,
  default session thinking):

  | Call site                                               | Resolution                               | Cache           |
  | ------------------------------------------------------- | ---------------------------------------- | --------------- |
  | Worker builder agent                                    | `builder` → `background` → session       | always cold     |
  | Worker one-shot extract (record, shutdown)              | `builder` → `background` → session       | warm on session |
  | Native summary (in-process + shutdown)                  | `summary` → `background` → session       | always cold     |
  | In-process extract (`/annotate`, `/splice`, compaction) | `extract` → session (never `background`) | warm on session |

  Configured model not in the registry → `model_not_found` (notified /
  logged / failure marker); never silently billed to the session model.
  Built-in fallbacks (see Detached worker) apply only to an inherited session
  model. Target ≠ session model → headroom gated on the smaller window,
  `coldRisk`, no session id / `thinkingBudgets` sent, and the 4.5 min
  cache-TTL gate is skipped (session cache irrelevant).
- Env (split vars; ids may contain `/` `:`): `PI_GRAFT_BG_PROVIDER` /
  `_MODEL` / `_THINKING`; per role `PI_GRAFT_BUILDER_*`, `PI_GRAFT_SUMMARY_*`,
  `PI_GRAFT_EXTRACT_*`. Both blank = reset to session model; one alone
  throws naming both.
- `splice.onIdle` / `onShutdown` / `onMidSession`: per-trigger `enabled`,
  `thresholdPercent` (unset = flat `idleThresholdPercent` for idle+shutdown,
  `midSessionThresholdPercent` for mid-session), `minimumTokens` (absolute
  floor, ANDed with percent; 0 = none), `minRoundsSinceFork` (unset =
  `splice.minRoundsSinceFork`; shutdown default 1 so a resumed session still
  exits onto a fork). Flat key + differing per-trigger threshold in one file
  → throws. Manual `/splice` and `compactTakeover` ignore these. Env:
  `PI_GRAFT_SPLICE_ON_IDLE`, `_ON_SHUTDOWN`, `_ON_MID_SESSION` (true/false/1/0),
  `PI_GRAFT_SPLICE_IDLE_MIN_TOKENS`, `PI_GRAFT_SPLICE_SHUTDOWN_MIN_TOKENS`.
- `brief.nativeSummary`: Pi's native compaction summary of the parent span
  (minus only the post-trim surviving spliced tail) goes into fork Turn 1 under
  `Earlier context:`. `"fallback"` (default) = only when the ledger is empty,
  legacy (v1-upgraded), or stale (`> compactMaxUncoveredRounds` uncovered
  rounds); `"always"` = every fork; `"off"`. Summary failure:
  brief goes out without it; empty ledger + no summary: no fork. Env
  `PI_GRAFT_NATIVE_SUMMARY` overrides (bench arms). Prompt asks for 80% of
  `nativeSummaryMaxTokens` (headroom); clip at 100%.
  Summary decision labels (`- **D4** (new): `, `### D4: `, `D4.`, en dash) stripped: ledger alone owns D# ids. Fork brief "Settled decisions" also lists retired ids as one-liners (`D1 (superseded by D4): …`).
- `extract.workerBuilder`: detached record worker runs the builder agent
  (falls back to the one-shot JSON extraction on failure).
- `compactTakeover: "ledger"`: `session_before_compact` returns a ledger
  summary with Pi's `firstKeptEntryId`. Ledger behind → one cache-warm
  extraction first (not on overflow). Overflow uses the latest entry; none →
  native. `"native"` leaves Pi's summarizer alone.
- Splice (fork target) model: `splice.model` > session model (`/model`) > Pi
  `defaultProvider`/`defaultModel` > builtin. The fork target's Pi `api` id
  travels with whichever branch wins (session model: `ctx.model.api`;
  `splice.model`: its optional `api` field) and is passed to retcon; when no
  branch names one, retcon infers it from the spliced tail. This matters for
  signed APIs (e.g. `meta/muse-ember-1.1` on `openai-responses`), where a
  guessed plaintext dialect would poison replayed thinking signatures.
- Env: `PI_GRAFT_EXTRACT_ENABLED`, `PI_GRAFT_SPLICE_ENABLED`.
- Auth: Pi's own (`auth.json` / `/login`).

### Deprecated (accepted, warned once)

- `ledger` block → remapped onto `extract` (`enabled`, `maxTokens`,
  `notifyOnAnnotate`→`notifyOnExtract`); `model`, `thinkingLevel`,
  `tokenDeltaThreshold`, `roundDeltaThreshold`, `maxDistilledChars` ignored.
- `splice.flushLedgerBeforeSplice`, `splice.ledgerFlushTimeoutMs`: ignored.
- `PI_GRAFT_LEDGER_ENABLED` (+ `PI_REEL_*`/`PI_LEDGER_*`) → `extract.enabled`;
  `*_LEDGER_PROVIDER`/`*_LEDGER_MODEL` ignored (use `PI_GRAFT_EXTRACT_*` /
  `PI_GRAFT_BG_*`).
- `pi-graft:flush` / `pi-reel:flush` / `pi-ledger:flush` events: gone.

### pi-reel compatibility

`pi-reel.v1` entries still read; `pi-reel.json` loaded when `pi-graft.json`
absent; `/reel` aliases `/graft`.

## Commands

- `/graft` (alias `/reel`) — latest ledger entry: goal, next step, counts,
  uncovered rounds.
- `/annotate [--force]` — record a checkpoint now; reports cache-hit %.
- `/splice [focus]` (alias `/fork-compact`) — record → compile → switch now.
- `/splice --dry [focus]` — compile + report, delete fork, no switch.
- `/splice --auto` — internal dispatch target (<60s TTL); stray text swallowed.

## Triggers

| Event                    | Action                                                                                                                                                     |
| ------------------------ | ---------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `agent_settled`          | `splice.onIdle` gates pass → splice (live `switchSession`); else ≥ `extract.idleThresholdPercent` + `minNewRounds` → record-only (detached worker)         |
| `turn_end`               | `splice.onMidSession` gates pass → stop run, splice, resume; else ≥ `extract.midSessionThresholdPercent` → record-only once per 10% band (detached worker) |
| `session_shutdown`       | `splice.onShutdown` gates pass → freeze job → detached worker: record + write-only fork for `pi --continue`; Pi exits immediately                          |
| `session_before_compact` | refresh (non-overflow) + ledger summary                                                                                                                    |
| `context_with_system`    | observe only: snapshot of the transcript as sent (prefix anchor) + cache-TTL stamp                                                                         |

Guards: no extraction while a tool call is unresolved, no headroom
(`tokens + prompt + maxTokens ≥ window`), or nothing new. Forks get a
`pi-graft.v2` seed at their last message, so post-fork records cover only new
work.

## Ledger v2 checkpoint

One reduced checkpoint, two consumers: fork Turn 1 and the
`session_before_compact` summary (`renderCheckpoint(reduced, "fork" | "compact")`).

- New fields: `decisions[].why`, `evidence_refs` on every item,
  `critical_context[]`, `modified_files[]`, `verification[]`,
  `continuation {goal, approach, next_step}` (replaces
  `rolling_state.goal/next_step`).
- Section order: goal/approach/next → earlier context (native summary) →
  critical context → decisions (why) → dead ends → verification → modified
  files → open issues → invariants → pitfalls.
- Pitfalls carry stable lineage ids (`P1`, `P2`, …), optional `trigger` /
  `consequence` fields, and `status` (`active` | `superseded`) + `supersedes`.
  Pre-submit code validation rejects active pitfalls that lack a causal
  trigger → consequence (bounded retry, fail-open). Superseded pitfalls are
  omitted from rendered briefs and carried as `retired_pitfall_ids` in
  `PREVIOUS STATE`.
- Code rules: refs must name a known entry (entry id, or tool call id mapped
  to its toolResult entry), else the item is dropped; `verified` needs a
  toolResult ref, else `unverified`. Decision (`D#`) and pitfall (`P#`) ids
  are stable across the lineage (a reused id for a new statement gets a fresh
  id).
- Fork selection path-filters nothing: all items kept (count caps). Pitfalls
  touching working paths, global ones and threshold/limit ones win the cap
  over off-scope ones.
- v1 entries read and upgraded in memory; nothing rewrites session files.

## Detached worker

Background records + shutdown splice run in a detached `unref()` Node child
(`src/spawn.ts` → `src/worker.ts` → `src/worker-job.ts`). Interactive paths
(`/annotate`, `/splice`, compaction) stay in-process.

- Parent freezes a `WorkerJob` (reconciled wire messages, window, model,
  thinking, splice plan) → `<agentDir>/graft-jobs/*.json` (dir 0700, file
  0600). Worker unlinks it on read; orphans >1h reaped.
- Worker loads zero extensions; rebuilds `ModelRuntime` + `ModelRegistry`
  from the agent dir (models.json/auth.json). Extension-registered providers
  are not visible → fall back, in order, to `splice.model`, Pi settings
  default, `splice.defaultProvider/defaultModel` (cold, no shared KV prefix;
  headroom gated on the smaller window; `model_fallback` logged). None
  resolvable → `model_not_found` (logged, failure marker). Pi peer deps
  resolved via Pi's own install (resolve hook).
- `PI_GRAFT_WORKER=1` in the child: the extension never mounts there.
- Record mode → builder agent (`src/builder.ts`, `extract.workerBuilder`):
  read-only tools `session_manifest`, `read_turn_range`,
  `search_session_history`, `get_previous_checkpoint` over raw entries of
  the whole `parentSession` lineage (fork synthetic prefixes flagged, never
  required); output via `submit_checkpoint` tool args (no free-text JSON).
  Refused until the first user turn, every correction/error turn and every
  turn past the previous coverage end were read. Input-token cap
  (input+cache) = maxRounds × per-round context ceiling (override
  `maxInputTokens`): trips only on runaway. Failure → one-shot
  extraction fallback. Truncation = `length` stop, output ≥ effective cap,
  or unclosed JSON (providers may clamp at 4096 and report `stop`) → widen.
- Record result → `<sessionFile>.graft.ndjson` sidecar (never `*.jsonl`).
  Parent absorbs it (entries whose `coverage_end_id` is on the active
  branch) on next auto event, `/annotate`, `/graft`, compaction, shutdown.
  `loadLineageEntries` also merges unabsorbed sidecar entries.
- Shutdown mode → extract, wait for Pi PID exit (≤3s), absorb sidecar +
  append inline to the closed `.jsonl`, compile fork, shrinkage gate. Parent
  still alive (reload) → sidecar only, no fork.
- Per-session `O_EXCL` lock (`graft-jobs/locks/`); shutdown waits ≤15s for a
  running record worker. Dead-PID locks reaped.
- Cache-TTL gate: stamp on `context_with_system`; >4.5 min → skip
  opportunistic records; shutdown forks without extraction. Skipped when the
  worker target is a configured non-session model (`models.builder` /
  `background`).
- In-memory sessions (no file) or an injected `createCompletion` → old
  in-process path (`SHUTDOWN_EXTRACT_CAP_MS` budget).
- Debug: `PI_GRAFT_DEBUG=1` → `<agentDir>/graft-jobs/worker.log` (errors,
  warnings and every extraction outcome — `producer: builder|oneshot`,
  `stopReason`, `truncated`, `refs` — always logged).

## Automatic splice outcomes

- Every automatic splice past the gate logs one line to
  `<agentDir>/graft-jobs/splice.log`: `{trigger, outcome, reason, tokens}`
  (+ `nativeSummary {reason, status, chars, clipped}` when one was wanted).
  Reasons: `forked`, `fork_left` (shutdown), `empty_ledger`, `no_anchor`,
  `no_shrinkage`, `conversation_moved`, `switch_failed`, `error`,
  `stale_context`; mid-session skips: `run_took_over`, `wait_idle_timeout`.
- Any failure pauses automatic splicing until context grows
  `suppressedBypassTokens`; 2 failures in a row → one warning per session.
- Mid-session: abort → wait ≤30s for idle. Another run took over (e.g. a
  hook started one on abort) or no settle → skip, no resume. On no fork,
  "Continue with the task." only if the branch still ends mid-task
  (`aborted`/`toolUse`), never after the agent finished on its own.

## Tail-overflow limitation

`retcon` owns tail budgeting (`maxTailTokens`). Tail dropped to empty → warn
once, fork without it. Split giant autonomous runs with user turns.

## Checks

```bash
npm run check   # typecheck + arch boundaries + context + tests
```

`src/extract.ts` stays retcon-free (INV-GRAFT-006, `npm run arch`).

`npm run arch` enforces INV-GRAFT-002 (evals isolation), INV-GRAFT-005
(leaf purity), INV-GRAFT-006 (extract retcon-free), and INV-GRAFT-007
(worker/sidecar layering), exiting 1 on
violation; it runs on demand (no CI) via `npm run arch` → `lint` → `check`.
INV-GRAFT-003 (fail-open) and INV-GRAFT-004 (wire alignment) stay advisory
via unit/contract tests.

## Debugging cache parity

- `PI_GRAFT_DEBUG=1`: one `[pi-graft] extract {usage, coldRisk}` line per
  in-process extraction on stderr (`pi -p` drops UI notices); detached
  workers log to `<agentDir>/graft-jobs/worker.log`.
- `PI_GRAFT_DEBUG_DIR=<dir>`: dump main + extraction provider payloads to
  diff. The extraction body must start with the main body's `messages`.
- DeepSeek (commandcode): caches in 512-token blocks. The first request past
  a new assistant reply misses, for Pi's own turns too. See
  `.agents/artifacts/cache-check.md`.

## Live-Pi runbook

1. `/annotate` after a few turns: notice shows `cache ≥90%`.
2. `/splice --dry` at ~50% usage: tokens + model reported; no switch.
3. `/compact`: `pi-graft: ledger compaction` notice.
4. Mid-session (`splice.midSessionThresholdPercent: 1`): run stops, forks,
   resumes; no literal `/splice --auto` reaches the model.
5. Signed-boundary model (Claude/Gemini): no signature/alternation errors.
6. Overflow with no entry → native compaction; with entry → ledger summary.
