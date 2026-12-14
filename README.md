![The pi-graft extension: pipeline, ledger, and guardrails](docs/assets/readme/hero.svg)

<details><summary>md</summary>

**Pi extensions 101**

# The pi-graft extension: pipeline, ledger, and guardrails

**pi-graft** keeps long Pi coding sessions going past the context limit. Instead of asking a model to summarize the conversation and then throwing the turns away, it records structured notes while you work and compiles a smaller session that already contains a brief, fresh reads of the files that matter, and your last few exchanges word for word. Pi switches onto it and the assistant carries on.

Nothing in the old session is rewritten or deleted. Every note is an appended entry, and every fresh session is a new file linked to its parent.

</details>

<p align="center">

[Key terms](#key-terms) - [How it works](#how-it-works) - [The parts](#the-parts) - [What the assistant sees after the switch](#what-the-assistant-sees-after-the-switch) - [Quick reference](#quick-reference) - [Design principles](#design-principles) - [Install](#install) - [Getting started](#getting-started) - [Uninstall](#uninstall)

</p>

## Key terms

![Key terms](docs/assets/readme/terms.svg)

<details><summary>md</summary>

- **What is a "context window"?** The fixed number of tokens a model can see in one request. When it fills, something has to be dropped or rewritten.
- **What does "cache-warm" mean?** Providers cache the start of a request for a few minutes and charge much less to read it again. A cache-warm call reuses that exact prefix, so it costs about one short turn.
- **What is "the ledger"?** pi-graft's notes, stored as structured session entries rather than chat messages. The model never sees them, so they spend no context.
- **What is a "fork"?** A new session file compiled from the old lineage and linked to its parent. The original session stays exactly where it was.
- **What is "compaction"?** Pi's built-in way of shrinking a session near the window limit, normally by asking a model for a summary. pi-graft can answer that step from its notes instead.

</details>

## How it works

![Pipeline: extract -> record -> compile -> switch](docs/assets/readme/how.svg)

<details><summary>md</summary>

Every path - a slash command, an automatic threshold, a shutdown, a compaction - runs the same four steps in the same order. Only the trigger and the amount of work differ.

`extract -> record -> compile -> switch`

1. **extract** - One extra request to the **same** model asks for JSON only: topics, decisions, pitfalls, invariants, dead ends, key files, rolling state. It replays the transcript as the provider last saw it and appends a single prompt, so the cache covers everything but that prompt.
2. **record** - Code merges the delta into the previous notes - earlier statements are copied forward verbatim - and appends one `pi-graft.v2` entry to the parent session. The entry carries which turns it covers, whether a human spoke, the git head, and dirty files.
3. **compile** - The whole lineage is folded oldest to newest, path-relevant items are reactivated, and a curated checkpoint plus the verbatim tail goes to `retcon`. It writes the fork: brief, live reads, hand-off, last rounds.
4. **switch** - Only a command context may switch sessions, so automatic triggers dispatch `/splice --auto` to get one. The fork is deleted instead of used if the branch moved, or - for an automatic fork - if it is not small enough. A mid-run switch resumes with "Continue with the task."

> **The key idea:** the assistant is not told what the files say. It sees itself reading them, with the real results, in the same conversation. That is the difference between trusting a note and having just looked.

</details>

## The parts

![Part 1: Hooks and triggers](docs/assets/readme/part-1.svg)

<details><summary>md</summary>

Eight parts, each with one job. The pills name the files, because that is where the behavior lives.

### 1. Hooks and triggers

Source: `src/index.ts`
Touches: `turn_end`, `agent_settled`, `session_shutdown`, `session_before_compact`, `context_with_system`, `src/guards.ts`

**What it does.** pi-graft is not a background daemon. It is a set of Pi event handlers. Each one asks two questions: how full is the window, and is this a safe boundary? It also records the last request as the provider saw it, which is what makes the next extraction cache-warm.

**How it works.**

- Usage decides the work: notes from **10%** when the assistant settles and **45%** mid-run; a fork from **20%** idle, **70%** mid-run, and **20%** at shutdown.
- Mid-run records happen once per 10-point band, so a long autonomous run does not pay for a checkpoint every turn.
- Guards: no extraction while a tool call is unresolved, none without headroom, none when nothing is new, and a per-leaf backoff after a failure.
- No automatic fork within **2** rounds of the last one, and no second attempt on the same leaf.
- Opportunistic notes are skipped when the provider cache is older than 4.5 minutes: never pay a cold prefill just to take notes.

**Why it matters.** The expensive mistakes here are timing mistakes: interrupting a tool call, paying a cold prefill for a checkpoint, or forking twice on the same leaf. Thresholds keep the work on boundaries where it is both safe and cheap.

</details>

![Part 2: Cache-warm extraction](docs/assets/readme/part-2.svg)

<details><summary>md</summary>

### 2. Cache-warm extraction

Source: `src/extract.ts`
Touches: `context_with_system snapshot`, `disableContinuation: true`, `6,144-token reply budget`, `PI_GRAFT_DEBUG=1`

**What it does.** This is the note-taking call: a second, small request to the live model asking what the goal is, what was decided, what failed, and which files matter. It returns a JSON delta, not prose, because a merge needs fields.

**How it works.**

- The prefix is the last request snapshot - after other extensions' transforms - extended with whatever the current projection added since.
- Same model, same thinking level, same `sessionId`; `disableContinuation` keeps it off the main server-side thread. One retry with a correction prompt.
- A truncated reply is retried with a wider output budget inside the headroom. Reasoning effort never changes: DeepSeek encodes it at token 0, so switching would throw the cache away.
- The reply is stamped before storage: coverage ids, `has_human_turn`, git head, dirty files, producer model.

**Why it matters.** A separate "cheap" summarizer looks cheaper and is not: it re-reads the whole window cold. Reusing the live prefix makes a checkpoint cost about one short turn.

</details>

![Part 3: The ledger and its merge](docs/assets/readme/part-3.svg)

<details><summary>md</summary>

### 3. The ledger and its merge

Source: `src/schema.ts`
Touches: `schemas/pi-graft-entry.v2.json`, `pi-graft.v2`, `src/remember-plugin.ts`

**What it does.** The ledger is what survives a session: topics, decisions (with ids and status), pitfalls, invariants, dead ends, key files, and a rolling state - goal, completed, in progress, open issues, next step. It lives in session entries the model never reads.

**How it works.**

- The model emits only **new** items. Code merges by id: a decision can supersede an older one, and a retired id travels back as an id alone to keep the prompt small.
- Human-authority lock: an invariant from a delta with no human turn is demoted to a pitfall. Human invariants sort first, so a cap can never evict them.
- Caps keep an entry small: 8 topics, 24 decisions, 16 pitfalls, 16 invariants, 16 dead ends, 24 key files, 12 paths per item.
- A fork's seed entry resets the accumulator rather than re-merging, because merging is not idempotent.

**Why it matters.** A summary is rewritten by a model every time, so each generation loses detail. A merge done by code copies earlier statements forward word for word. Only things you actually said become hard rules.

</details>

![Part 4: Fork compilation](docs/assets/readme/part-4.svg)

<details><summary>md</summary>

### 4. Fork compilation

Source: `src/assemble.ts`
Touches: `retcon.compileSession`, `src/render.ts`, `src/lineage.ts`, `16 files, 48 KB of reads`, `4 verbatim rounds`

**What it does.** Compiles notes, git state and the verbatim tail into a new Pi session file. It is the only place where history is read heavily and the only place where a fork is written.

**How it works.**

- Lineage first: `loadLineageEntries` walks the `parentSession` chain, so an abandoned `/tree` branch never leaks in.
- Working paths - dirty files, paths touched in the tail, key files - reactivate items the caps had evicted earlier.
- Turn 1 is the goal block, turn 2 the live reads (`git status`, a bounded diff, up to 16 files), turn 3 the hand-off line, then the last 4 complete rounds.
- The fork is built in a temp directory, moved in atomically, repaired so every assistant turn carries Pi's usage fields, then seeded with a `pi-graft.v2` watermark.

**Why it matters.** Reads must be real, because replayed tool output is a description of a file, not the file. The seed matters too: without it the next checkpoint would count the synthetic prelude as human work. The fork is adapted to the session's own provider format, including signed thinking, so Claude and Gemini sessions load it unchanged.

</details>

![Part 5: Switch and commands](docs/assets/readme/part-5.svg)

<details><summary>md</summary>

### 5. Switch and commands

Source: `src/splice.ts`
Touches: `/splice [focus]`, `/splice --dry`, `/annotate`, `/graft`, `switchSession`

**What it does.** The switch moves Pi onto the fork and sends one resume line. Everything else here is a manual override of the same pipeline: record now, compile now, or preview the result without switching.

**How it works.**

- Only a command context may switch sessions, so an automatic trigger dispatches `/splice --auto` with a 60-second TTL to get one.
- Splice order is extract, compile, gate, switch: a fork is used only if it is below **85%** of current usage on one clock - parent span plus the same prompt overhead.
- A fork that fails the gate is deleted, and automatic triggers wait until usage climbs another **8,000** tokens.
- `/splice --dry` reports tokens and model, then deletes the fork. `/graft` prints goal, next step, counts and uncovered rounds.
- No fork is built or applied while a tool call is running: triggers fire at turn boundaries only, so the assistant is never cut off mid-edit.

**Why it matters.** The gate is what makes automatic switching safe: a fork that saves nothing costs a full compile and still leaves you near the limit.

</details>

![Part 6: Compaction takeover](docs/assets/readme/part-6.svg)

<details><summary>md</summary>

### 6. Compaction takeover

Source: `src/compact.ts`
Touches: `session_before_compact`, `firstKeptEntryId`, `compactTakeover: ledger`

**What it does.** When Pi decides to compact, pi-graft can answer that request from the ledger instead of calling a summarizer. The summary is assembled by code from the same notes a fork uses.

**How it works.**

- `compactTakeover: "ledger"` returns a ledger summary plus Pi's `firstKeptEntryId`; `"native"` leaves Pi's summarizer alone.
- If the ledger is behind, one cache-warm extraction runs first - except on overflow, where there is no headroom.
- Overflow with no entry falls back to Pi's native compaction; a lifecycle summary still follows at shutdown.

**Why it matters.** A summary that is assembled rather than paraphrased keeps decision ids, dead ends and rules intact, and costs no extra model call.

</details>

![Part 7: Detached worker and sidecar](docs/assets/readme/part-7.svg)

<details><summary>md</summary>

### 7. Detached worker and sidecar

Source: `src/spawn.ts`
Touches: `src/worker.ts`, `src/worker-job.ts`, `src/sidecar.ts`, `graft-jobs/*.json`, `*.graft.ndjson`

**What it does.** Background records and the shutdown fork run in a detached `unref()` child, so Pi never waits for them. Interactive paths - a command, a compaction - stay in process.

**How it works.**

- The parent freezes a job file (messages, window, model, plan) under `graft-jobs/` with mode 0600; the worker unlinks it on read, and orphans over an hour old are reaped.
- Records land in a `<session>.graft.ndjson` sidecar, never the session file. The parent absorbs them on the next auto event, `/graft`, compaction or shutdown.
- Shutdown: extract, wait for the Pi process to exit (up to 3 seconds), absorb, append inline, compile, then apply the same shrink gate.
- A per-session lock stops two workers; shutdown waits up to 15 seconds for a running record.

**Why it matters.** Work never blocks the prompt. A slow record or a shutdown fork costs the user no waiting, and a failed job lands in `graft-jobs/worker.log` instead of a blocked turn.

</details>

![Part 8: Lineage and slice recovery](docs/assets/readme/part-8.svg)

<details><summary>md</summary>

### 8. Lineage and slice recovery

Source: `src/lineage.ts`
Touches: `src/slices.ts`, `recover_hints`, `parentSession`, `800-token primer`

**What it does.** Sessions form a chain: each fork records its parent, and each compaction keeps an earlier entry id. Lineage walks that chain so notes from an earlier slice are not lost when work returns to it.

**How it works.**

- `loadLineageEntries` follows `parentSession` links and merges unabsorbed sidecar entries, so a fork inherits notes it never recorded itself.
- A checkpoint can carry `recover_hints` - paths, topics, queries - when work returns to an earlier slice.
- The next fork re-reads matching files live and adds conclusions from the top matching slices as unverified hypotheses, capped at **800** tokens.
- Recovery text goes into the primer, never the verbatim tail.

**Why it matters.** Old tool output is stale and a hypothesis is not a fact. Marking recalls "verify first" keeps them useful without letting a stale claim pass as current.

</details>

## What the assistant sees after the switch

![What the assistant sees after the switch](docs/assets/readme/output.svg)

<details><summary>md</summary>

Every part is either derived from the notes, read live at compile time, or copied verbatim from your conversation. Nothing here is a paraphrase of a paraphrase.

| Part              | Contents                                                                                                               | Why it is there                                                                |
| ----------------- | ---------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------ |
| **Brief**         | Goal, already done, in progress on disk, open issues, settled decisions, abandoned approaches with reasons, next step. | State, not narrative: what is true right now.                                  |
| **Live reads**    | `git status`, a bounded diff when the tree is dirty, and up to 16 text files read from disk, 48 KB in total.           | The assistant sees actual content, so it has no reason to open anything again. |
| **Hand-off**      | "Context refreshed from session lineage. Branch main @ abc1234567 (dirty). Next: ..."                                  | One line that closes the prelude and states the next action.                   |
| **Verbatim tail** | The last 4 complete rounds, aborted partial replies removed, trimmed to 16k tokens with tool pairs kept intact.        | Tone, half-finished edits and in-flight detail survive exactly.                |
| **Seed entry**    | A hidden `pi-graft.v2` watermark at the fork's last message. The model never reads it.                                 | The next checkpoint covers only new work.                                      |

From a replay of one real session on an earlier version: 65.6k tokens to 14.6k (78% smaller), compiled in under a second. Live cache-hit measurements on real providers are still being collected; the shrink gate is what protects users meanwhile.

</details>

## Quick reference

![Triggers (defaults)](docs/assets/readme/reference-1.svg)

<details><summary>md</summary>

The pipeline on one page, then the thresholds that start it and the switches that turn it off.

**Triggers (defaults)**

| Situation                 | Take notes                                     | Fork                                             |
| ------------------------- | ---------------------------------------------- | ------------------------------------------------ |
| Assistant finished a task | From **10%** of the window, after 2 new rounds | From **20%**                                     |
| Assistant still working   | From **45%**, once per 10-point band           | From **70%**: the run stops, forks, and resumes  |
| You quit Pi               | Only if the cache is under 4.5 minutes old     | From **20%**: the fork waits for `pi --continue` |

Brakes: no automatic fork within 2 rounds of the last one, none during a tool call, never twice on the same leaf. A fork is used only if it is at least 15% smaller; otherwise it is deleted and triggers wait for 8,000 more tokens.

</details>

![Commands and settings](docs/assets/readme/reference-2.svg)

<details><summary>md</summary>

**Commands and settings**

| Control                     | Effect                                                                     |
| --------------------------- | -------------------------------------------------------------------------- |
| `/splice [focus]`           | Record, compile and switch now. `/fork-compact` is an alias.               |
| `/splice --dry`             | Compile and report the size, then delete the fork. No switch.              |
| `/annotate --force`         | Record a checkpoint now, and report the share of tokens served from cache. |
| `/graft`                    | Print the latest notes: goal, next step, counts, uncovered rounds.         |
| `~/.pi/agent/pi-graft.json` | Thresholds, tail size, shrink gate. A missing file means defaults.         |
| `.pi/pi-graft.json`         | Project override, read only after the project is trusted.                  |

Invalid values throw and get reported rather than silently falling back. `compactTakeover: "native"` leaves Pi's own summarizer in charge.

</details>

## Design principles

![Design principles](docs/assets/readme/principles.svg)

<details><summary>md</summary>

Rules the code enforces, not aspirations. Four of them are checked by `npm run arch`, which exits 1 on a violation; the rest are covered by tests.

- **Fail open, never block Pi** (`INV-GRAFT-003`): Hooks, config loading and optional tools swallow their own failures. A bad config means skip and carry on, never a blocked turn.
- **Evals stay outside** (`INV-GRAFT-002`): `evals/` imports nothing from `src/`, and `src/` imports nothing from `evals/`. The harness drives real sessions without becoming part of the product.
- **Leaves stay pure** (`INV-GRAFT-005`): `guards.ts` and `render.ts` import no Pi SDK and no pipeline module; `schema.ts` takes types only. Decisions stay pure, so the anti-loop state machine is unit-tested directly.
- **Extraction stays retcon-free** (`INV-GRAFT-006`): `src/extract.ts` may not import `retcon`. The extraction half must work on a session that no fork has touched yet.
- **Worker layering** (`INV-GRAFT-007`): The detached worker loads no extensions and writes only through the job file and the sidecar. No other module may take that path.
- **Only a human sets rules** (`human authority`): An invariant from a delta with no human turn is demoted to a pitfall, and human invariants sort first so a cap cannot evict them.
- **Nothing is rewritten** (`append only`): Every record is an appended entry and every fork is a new file. If a step fails, the current session is left as it was.
- **Shrink or discard** (`one clock`): A fork is compared with its parent on the same measurement and deleted if it is not at least 15% smaller. Automatic triggers then wait.

> `npm run arch` has zero dependencies and checks leaf purity, retcon-freedom, evals isolation and worker layering. `npm run check` adds typechecking, context validation and 140 tests.

</details>
---

## Install

Requires Pi 1.7 or newer. The extension runs on Node 22.19 or newer.

```bash
pi install npm:pi-graft
```

<sub>The npm registry currently serves 0.1.2; this README describes the current source, 0.2.14.</sub>

## Getting started

```bash
pi
```

```text
/graft
pi-graft: no records on this branch yet (uncovered: 0 rounds)
```

A fresh session has no notes yet. Once the session passes 10% of the window, pi-graft records a checkpoint on its own after two new rounds; `/graft` then prints the goal, the next step and the counts it holds.

## Uninstall

```bash
pi remove npm:pi-graft
```

Only `pi-graft.v2` entries are read; older `pi-graft.v1`/`pi-reel.v1` entries are ignored (their sessions still work via native compaction). Delete `~/.pi/agent/pi-graft.json` to drop saved thresholds.

<sub>Full config, triggers, guards, debugging and the live-Pi runbook: [docs/reference.md](docs/reference.md).</sub>

<sub>Derived from src/index.ts, src/extract.ts, src/assemble.ts, src/schema.ts and docs/reference.md at v0.2.14.</sub>

<sub>Untested here: `pi install npm:pi-graft` and `pi remove npm:pi-graft` match `pi --help` on Pi 1.8.0 but were not executed; the `/graft` line comes from the command handler, not a live TUI session.</sub>
