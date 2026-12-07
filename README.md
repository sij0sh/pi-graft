# pi-graft

Layer-3 session continuity for Pi: passive ledger annotations plus `retcon` fork-compaction.

`pi-graft` merges the former `pi-ledger` (passive annotator) and `pi-splice`
(fork compactor) into one flat package with a single `pi-graft.v1` schema, a
single flush handshake, and a single active-branch lineage walker. Either half
stays independently loadable via `./ledger` or `./splice`; the root entry
mounts both and each half toggles itself via `pi-graft.json`.

## Install

Requires Node `>=22.19` and Pi coding agent `^1.7.0`.

```bash
npm install pi-graft
# retcon is a file:../../retcon dependency during local development; keep ../../retcon in place (see docs/deployment.md for publishing)
```

Register the extension (Pi `pi.extensions`):

```json
{
  "extensions": ["pi-graft"]
}
```

Or load à-la-carte:

```json
{
  "extensions": ["pi-graft/ledger"]
}
```

```json
{
  "extensions": ["pi-graft/splice"]
}
```

### `remember` Fact-Plugin

`remember_plugin.py` (stdlib only) mirrors `pi-graft.v1` entries into
`graft_deltas` / `graft_items` tables plus `leads` and `checkpoint_hints`.

Register via any one of:

```bash
export REMEMBER_PLUGINS='[{"name":"pi-graft","custom_types":["pi-graft.v1"],"command":["python3","~/.pi/agent/extensions/pi-graft/remember_plugin.py"],"tables":["graft_deltas","graft_items"]}]'
```

```bash
remember --plugin '{"name":"pi-graft","custom_types":["pi-graft.v1"],"command":["python3","~/.pi/agent/extensions/pi-graft/remember_plugin.py"]}' query "SELECT * FROM graft_items LIMIT 5"
```

```json
{
  "plugins": [
    {
      "name": "pi-graft",
      "custom_types": ["pi-graft.v1"],
      "command": ["python3", "~/.pi/agent/extensions/pi-graft/remember_plugin.py"]
    }
  ]
}
```

Full descriptor with the `tables` column map lives in `src/index.ts` docs and
`schemas/pi-graft-entry.v1.json` is the wire SSOT for both TypeScript and Python.

> **XDG note:** `remember` today reads plugins from `$REMEMBER_PLUGINS`,
> `--plugin`, and `settings.json` inside the skill repo. Until the 8-line
> `configured_plugins()` XDG lookup lands (`$XDG_CONFIG_HOME/remember/plugins.json`,
> default `~/.config/remember/plugins.json`), registering here edits tracked
> skill files. Prefer `$REMEMBER_PLUGINS` so enabling/removing `pi-graft` never
> dirties `~/.agents/skills/remember`.

## Config: `pi-graft.json`

Unified file at `~/.pi/agent/pi-graft.json` (global), then `.pi/pi-graft.json`
when the project is trusted, then env overrides. Fail-open on missing file;
throws (with a notifying caller) on invalid values.

```json
{
  "ledger": {
    "enabled": true,
    "model": { "provider": "commandcode", "id": "deepseek/deepseek-v4.1-flash" },
    "thinkingLevel": "low",
    "maxTokens": 2048,
    "tokenDeltaThreshold": 12000,
    "roundDeltaThreshold": 6,
    "maxDistilledChars": 32000,
    "notifyOnAnnotate": false
  },
  "splice": {
    "enabled": true,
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
    "ledgerFlushTimeoutMs": 8000,
    "flushLedgerBeforeSplice": true,
    "rememberTimeoutMs": 8000,
    "defaultProvider": "commandcode",
    "defaultModel": "deepseek/deepseek-v4.1-flash"
  }
}
```

`ledger.enabled: false` disables only the annotator; `splice.enabled: false`
disables only the compactor. A lone `./splice` install with no ledger bails
out of the pre-fork flush in 0ms (`"unhandled"`).

### Model selection

Both halves take an optional `model: { "provider": "...", "id": "..." }`
pair in `pi-graft.json`. Omit it to follow Pi's own defaults. Precedence,
highest wins:

- splice: `splice.model` (project file beats global) >
  Pi `settings.json` `defaultProvider` / `defaultModel` >
  active session model > builtin `defaultProvider` / `defaultModel`.
- ledger: `ledger.model` >
  `PI_GRAFT_LEDGER_PROVIDER` / `PI_GRAFT_LEDGER_MODEL`
  (plus legacy `PI_REEL_*` / `PI_LEDGER_*` aliases; both parts required, else ignored) >
  Pi `settings.json` `defaultProvider` / `defaultModel` >
  active session model.

Splice has no env model override by design; malformed pairs throw at
config-load time (same `must specify both provider and id` error as
`ledger.model`). Unknown-but-well-formed pairs pass through to retcon's
dialect resolution — no registry gating on the pi-graft side.

Auth is Pi's own: credentials live in Pi's `auth.json` / `/login` flow.
pi-graft adds no keys and no auth env vars.

> A `pi-graft` key in `settings.json` is **not** read. Only Pi's native
> `defaultProvider` / `defaultModel` are honored as fallback.

### Verification

```bash
# 1. Pin the splice model globally:
# ~/.pi/agent/pi-graft.json -> { "splice": { "model": { "provider": "A", "id": "a" } } }
# fork-compaction resolves A/a (observe producer/target in splice output).

# 2. Remove splice.model: with defaultProvider/defaultModel set in
# ~/.pi/agent/settings.json, the fork uses Pi's defaults instead.

# 3. Negative case: add a "pi-graft" key to settings.json — it is ignored;
# resolution is unchanged from step 2.
```

Env overrides: `PI_GRAFT_LEDGER_ENABLED`, `PI_GRAFT_SPLICE_ENABLED`,
`PI_GRAFT_LEDGER_PROVIDER` / `PI_GRAFT_LEDGER_MODEL`
(plus legacy `PI_REEL_*` / `PI_LEDGER_*` aliases for the ledger pair).

### Migrating from pi-reel

`pi-graft` is a rename of `pi-reel`. Everything old keeps working while you
move over:

1. Session entries: `pi-reel.v1` entries already on a branch are still read
   (reducer, lineage walker, flush window, and the `remember` plugin all
   accept the legacy type); only `pi-graft.v1` is emitted going forward.
2. Config: `pi-reel.json` is still loaded when `pi-graft.json` is absent
   (global and project locations alike; primary wins when both exist).
   Rename it to `pi-graft.json` at your convenience.
3. Env: `PI_REEL_*` / `PI_LEDGER_*` vars still apply as fallbacks behind the
   `PI_GRAFT_*` vars.
4. Commands/events: `/reel` still works as a legacy alias for `/graft`, and
   the `pi-reel:flush` / `pi-ledger:flush` event names are still subscribed
   for mixed installs (canonical is `pi-graft:flush`).
5. `remember` plugin: the plugin emits `graft_deltas` / `graft_items` now;
   update `tables` in your plugin registration and re-run `npm run check`.

## Commands

### `/graft` (ledger)

Passive annotator status + manual trigger. Also answers to legacy
`/reel` / `/ledger` / `/annotate` aliases where registered.

- `/graft` — show latest `pi-graft.v1` coverage, goal, next step.
- `/graft --annotate` (or `/annotate`) — force one annotation round now.

Triggers (automatic, background): `turn_end` / `agent_settled` gates on token
delta, round delta, commit activity, test pass-flip reset, user-correction
phrases (`"actually,"`, `"never mutate"`, …), and `session_start`
`parentSession` inheritance. Annotations are `CustomEntry` records: invisible
to the acting model until a fork folds them back in.

### `/splice` (splice)

Fork compactor. Alias: `/fork-compact`.

- `/splice <focus>` — manual fork now (bypasses usage thresholds).
- `/splice --auto` — internal auto-dispatch target (guarded; never sent as
  raw LLM prose — see runbook below).
- Auto triggers: `agent_settled` idle past `idleThresholdPercent` (default 20%),
  `turn_end` mid-session past `midSessionThresholdPercent` (default 70%) with
  `minRoundsSinceFork` fresh-fork immunity, and shutdown compaction.
- Each run: `requestLedgerFlush()` → re-read branch → `retcon.compileSession()`
  with `refreshTailReads: true` → message-leaf staleness check →
  `remember checkpoint --include-current --include-pitfalls` (fail-open) →
  `switchToFork()`.

## Triggers summary

| Half | Event | Gate |
| --- | --- | --- |
| ledger | `turn_end`, `agent_settled` | token/round delta, commit, test-flip, correction phrase |
| ledger | `session_start` | inherit nearest `parentSession` `pi-graft.v1` |
| ledger | `pi-graft:flush` (+ legacy `pi-reel:flush`, `pi-ledger:flush`) | sync `handled=true`, async `done(status)` |
| splice | `agent_settled` | idle % + immunity + shrinkage |
| splice | `turn_end` | mid-session % + immunity + shrinkage |
| splice | shutdown | best-effort fork without flush wait |
| splice | `/splice` | manual, always allowed when enabled |

## Tail-overflow limitation

Mid-session compaction inside a single autonomous user prompt (one `user`
message + dozens of assistant/tool turns) can exceed `maxTailTokens` with only
one round to trim. `retcon`'s round slicer cannot help there (out of scope for
`pi-graft`); `pi-graft` guards inside `guardSinglePromptOverflow()`:

- Slice trailing assistant-step groups back-to-front until under budget.
- Insert one minimal `{ role: "user", content: [{ text: "Continue." }] }` seam
  (`id: "pi-graft-continue-bridge"`) between prefix and the sliced steps.
- Drop the tail to `[]` + warn if even one step overflows.

Effect: the fork still passes `passesShrinkage (< 0.85)` instead of silently
aborting mid-session compaction. Oversize single steps still lose tail context
— split giant autonomous runs with explicit user turns when possible.

## Checks

```bash
npm run check   # tsc --noEmit + node --experimental-strip-types --test
npm run typecheck
npm test
```

`src/ledger` never imports `retcon`:

```bash
grep -r 'from "retcon"' src/ledger && exit 1 || echo "ledger retcon-free"
```

## Live-Pi auto-dispatch runbook

`sendUserMessage("/splice --auto")` routing is only provable on live Pi 1.7.0.
Before relying on unattended mid-session compaction:

1. On a scratch session at ~50% usage, run `/splice --dry` (or trigger
   `turn_end` with `midSessionThresholdPercent: 1` on a fork) and confirm the
   registered `splice` command fires — not an LLM reply quoting
   `"/splice --auto"`.
2. Confirm `turn_end`-time `sendUserMessage` accepts
   `deliverAs: "followUp"` (mid-session) vs plain send (idle). If the host
   rejects mid-run sends, `pi-graft` emits a one-time notice and defers to Pi
   native compaction near 90% instead of leaking command prose to the model.
3. Confirm `expandPromptTemplates: true` routes to `pi.registerCommand`
   rather than echoing the literal prompt.
4. Keep `flushLedgerBeforeSplice: true` and `ledgerFlushTimeoutMs: 8000` until
   step 1 passes; the `message-leaf` guard (`lastMessageEntryId`, not raw
   `leafId`) is what keeps the post-flush `CustomEntry` from self-aborting the
   switch.
5. If auto-dispatch is unavailable, manual `/splice <focus>` always works and
   exercises the identical flush → re-read → compile → switch path covered by
   `test/integration.test.ts`.
