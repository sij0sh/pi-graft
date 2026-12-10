# pi-graft evals

Drive the pi-graft extension through **real `pi` sessions** (the real CLI, real
session files, real extension code) and record what happened. This harness is
deliberately disconnected from the product: it lives in `evals/`, imports
nothing from `src/` or `test/`, and nothing in `src/` or `test/` imports it.
`tsconfig.json` includes only `src` and `test`, so this directory is never
typechecked or bundled with the product. Only `evals/results/` (recorded
output) is git-ignored; the harness itself is tracked.

## Substrate (pinned, verified)

- pi **1.8.0** (`node_modules/.bin/pi`; check yours with `pi --version`).
- Non-interactive runs: `pi -p -- <prompt>` (`-p` / `--print`).
- Isolation: `--agent-dir <tmp>` (settings, auth, seeded `pi-graft.json`) and
  `--session-dir <tmp>` (session storage), fresh temp dirs per scenario run.
- Extension loading: `-e <abs path to src/index.ts>` (`--extension`; repeatable).
- Session continuity across prompts in one scenario: `--session-id <id>`.
- `--offline` is passed for every run **unless** `--live` is given, so default
  runs never touch the network.
- Readiness probe: `pi --list-models`; output matching `/no models available/i`
  means no model is configured. `pi auth check --provider <p>` /
  `--model <m>` exits 0/1/2 (ready / not-ready / invalid) for a specific model.

Probed 2026-12-03 against pi 1.8.0: `-e ./src/index.ts` loads (extension stack
frames observed in CLI output), `--agent-dir`/`--session-dir` isolate cleanly,
and a credential-less `pi -p` exits 1 with "No models available" before any
model call — that signature is what the runner uses to record SKIP instead of
FAIL. Multi-turn `--session-id` reuse and the live expectations below have
**not** yet been verified against a credentialed model (see Limitations).

## How to run

```sh
npm run eval                 # run all scenarios (offline-safe; model-gated ones SKIP)
npm run eval -- --filter extract  # only scenarios whose name contains "extract"
npm run eval:live             # full runs with your logged-in model (may cost API calls)
node evals/run.mjs --list     # list scenarios, no runs
node evals/run.mjs --validate # validate scenarios + probe pi, no runs (no credits)
node evals/run.mjs --help     # all flags (--pi, --extension, --timeout, --model, --strict, ...)
```

Exit code: 0 when everything passes or skips; 1 when any scenario fails
(or skips, under `--strict`). `--live` fails fast when no model is available.

`--model <spec>` (or `PI_EVAL_MODEL`) is forwarded as `pi --model <spec>`
to pin the model; it is recorded in every result.

## Scenario format

One JSON file per scenario: `evals/scenario-<name>.json`.

```json
{
  "name": "extract-annotation",
  "description": "what this proves",
  "requiresModel": true,
  "config": { "extract": { "enabled": true }, "splice": { "enabled": false } },
  "prompts": ["first turn", "second turn", "/annotate --force"],
  "expect": [
    { "kind": "exitCode", "value": 0 },
    { "kind": "sessionFileExists" },
    { "kind": "sessionContains", "match": { "customType": "pi-graft.v1" }, "min": 1 },
    { "kind": "outputMatches", "stream": "either", "pattern": "pi-graft", "soft": true }
  ]
}
```

- `requiresModel`: when `true` and no model is available, the scenario is
  recorded as SKIP (offline default). All three starters set this: asserting
  on real session artifacts needs the real agent loop.
- `config`: deep-merged over `{ extract: { enabled: true }, splice: { enabled: true } }`
  and written as `<tmp-agent-dir>/pi-graft.json` before the run.
- `prompts`: executed in order as separate `pi -p` invocations sharing one
  `--session-id`, so later prompts continue the same session.
- Expectation kinds:
  - `exitCode` `{ value }` — last prompt's process exit code.
  - `sessionFileExists` — at least one `*.jsonl` (recursive) under the run's
    `--session-dir`.
  - `sessionContains` `{ match: { customType?, type?, role?, text? }, min?, max? }` —
    counts JSONL lines matching all given fields (`text` is a substring of the
    serialized line; `min` defaults to 1). Use `min: 0, max: 0` to assert absence.
  - `outputMatches` `{ pattern (RegExp), stream: stdout|stderr|either }`.
  - Any expectation accepts `"soft": true`: evaluated and recorded, but never
    fails the scenario — for behavior that legitimately varies by model.

## Results

Per scenario run: `evals/results/<iso-timestamp>-<name>/` with `result.json`
(full record: status, reason, checks, per-prompt exit/stdout/stderr tails,
pi version, model, git sha), `transcript.md`, and copies of the session
`*.jsonl` files. Every run also appends a one-line summary to
`evals/results/results.jsonl` and regenerates `evals/results/SUMMARY.md`
(latest table). The console prints one line per scenario plus a totals line.

## Starter scenarios

| scenario             | proves (live)                                                                                          |
| -------------------- | ------------------------------------------------------------------------------------------------------ |
| `graft-status-empty` | `/graft` on a fresh session reports pi-graft state and writes no `pi-graft.v1` entry                   |
| `extract-annotation` | two turns + `/annotate --force` records (cache-warm) a `pi-graft.v1` custom entry to the session file  |
| `splice-manual`      | `/splice` after a seeded turn exits cleanly with the session intact (fork mention is a soft assertion) |

All assert on **session-file artifacts** (`customType: "pi-graft.v1"` lines in
the recorded JSONL), never on mocks — the FakeHost unit tests in `test/`
already cover logic; these cover the real wiring.

## Design decisions

- **CLI over in-process:** spawning the real binary tests extension loading,
  flag plumbing, session persistence, and the agent loop together — the exact
  surface unit mocks cannot see.
- **`evals/results/` ignored, harness tracked:** results are machine output
  (timestamps, transcripts); the runner and scenarios are reviewable code.
- **Skip, don't fail, without a model:** a missing model is an environment
  fact, not a product failure. `--strict` / `--live` opt into gating.
- **`--offline` by default:** default runs are provably credit-free; only an
  explicit `--live` lets the model be reached.
- **Sequential `pi -p` per prompt, not one long session:** each turn's
  exit/output is captured separately and a hang/crash is isolated by the
  per-prompt timeout (`--timeout`, default 180s).

## Known limitations

- **Model/network dependence and cost:** live runs (`--live`) need a logged-in
  provider and spend real API calls (multi-turn chats, annotation completions,
  splice compilations). Nothing here stubs the model.
- **Credential-less environments** (like this one) can only validate the
  harness, verify CLI plumbing/skip behavior, and record skips.
- **Session-file layout** is pi-version-dependent; the runner finds `*.jsonl`
  recursively rather than assuming a layout, and records the pi version with
  every result so drift is visible.
- **Flaky by nature:** model wording varies; keep wording-sensitive assertions
  `soft` and assert on structural artifacts (entry presence, exit codes).
- Observed while probing (pi 1.8.0, no credentials): a credential-less
  `pi -p "/graft"` run surfaced an unhandled extension error
  (`This extension ctx is stale after session replacement...` from the ledger
  `session_start` path) and wrote no session file. Untouched here (`src/` is
  out of scope), but a live `/graft` eval will confirm or deny it under real
  conditions — check the recorded `stderrTail` in `result.json`.
