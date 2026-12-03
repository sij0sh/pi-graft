# pi-reel

Layer-3 session continuity for Pi: passive ledger annotations plus `retcon` fork-compaction.

`pi-reel` merges the former `pi-ledger` (passive annotator) and `pi-splice`
(fork compactor) into one flat package with a single `pi-reel.v1` schema, a
single flush handshake, and a single active-branch lineage walker. Either half
stays independently loadable via `./ledger` or `./splice`; the root entry
mounts both and each half toggles itself via `pi-reel.json`.

## Install

Requires Node `>=22.19` and Pi coding agent `^1.7.0`.

```bash
npm install pi-reel
# retcon is a file:../retcon dependency; keep the sibling checkout in place
```

Register the extension (Pi `pi.extensions`):

```json
{
  "extensions": ["pi-reel"]
}
```

Or load à-la-carte:

```json
{
  "extensions": ["pi-reel/ledger"]
}
```

```json
{
  "extensions": ["pi-reel/splice"]
}
```

### `remember` Fact-Plugin

`remember_plugin.py` (stdlib only) mirrors `pi-reel.v1` entries into
`reel_deltas` / `reel_items` tables plus `leads` and `checkpoint_hints`.

Register via any one of:

```bash
export REMEMBER_PLUGINS='[{"name":"pi-reel","custom_types":["pi-reel.v1"],"command":["python3","~/.pi/agent/extensions/pi-reel/remember_plugin.py"],"tables":["reel_deltas","reel_items"]}]'
```

```bash
remember --plugin '{"name":"pi-reel","custom_types":["pi-reel.v1"],"command":["python3","~/.pi/agent/extensions/pi-reel/remember_plugin.py"]}' query "SELECT * FROM reel_items LIMIT 5"
```

```json
{
  "plugins": [
    {
      "name": "pi-reel",
      "custom_types": ["pi-reel.v1"],
      "command": ["python3", "~/.pi/agent/extensions/pi-reel/remember_plugin.py"]
    }
  ]
}
```

Full descriptor with the `tables` column map lives in `src/index.ts` docs and
`schemas/pi-reel-entry.v1.json` is the wire SSOT for both TypeScript and Python.

> **XDG note:** `remember` today reads plugins from `$REMEMBER_PLUGINS`,
> `--plugin`, and `settings.json` inside the skill repo. Until the 8-line
> `configured_plugins()` XDG lookup lands (`$XDG_CONFIG_HOME/remember/plugins.json`,
> default `~/.config/remember/plugins.json`), registering here edits tracked
> skill files. Prefer `$REMEMBER_PLUGINS` so enabling/removing `pi-reel` never
> dirties `~/.agents/skills/remember`.

## Config: `pi-reel.json`

Unified file at `~/.pi/agent/pi-reel.json` (global), then `.pi/pi-reel.json`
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
pair in `pi-reel.json`. Omit it to follow Pi's own defaults. Precedence,
highest wins:

- splice: `splice.model` (project file beats global) >
  Pi `settings.json` `defaultProvider` / `defaultModel` >
  active session model > builtin `defaultProvider` / `defaultModel`.
- ledger: `ledger.model` >
  `PI_REEL_LEDGER_PROVIDER` / `PI_REEL_LEDGER_MODEL`
  (plus legacy `PI_LEDGER_*` aliases; both parts required, else ignored) >
  Pi `settings.json` `defaultProvider` / `defaultModel` >
  active session model.

Splice has no env model override by design; malformed pairs throw at
config-load time (same `must specify both provider and id` error as
`ledger.model`). Unknown-but-well-formed pairs pass through to retcon's
dialect resolution — no registry gating on the pi-reel side.

Auth is Pi's own: credentials live in Pi's `auth.json` / `/login` flow.
pi-reel adds no keys and no auth env vars.

> A `pi-reel` key in `settings.json` is **not** read. Only Pi's native
> `defaultProvider` / `defaultModel` are honored as fallback.

### Verification

```bash
# 1. Pin the splice model globally:
# ~/.pi/agent/pi-reel.json -> { "splice": { "model": { "provider": "A", "id": "a" } } }
# fork-compaction resolves A/a (observe producer/target in splice output).

# 2. Remove splice.model: with defaultProvider/defaultModel set in
# ~/.pi/agent/settings.json, the fork uses Pi's defaults instead.

# 3. Negative case: add a "pi-reel" key to settings.json — it is ignored;
# resolution is unchanged from step 2.
```

Env overrides: `PI_REEL_LEDGER_ENABLED`, `PI_REEL_SPLICE_ENABLED`,
`PI_REEL_LEDGER_PROVIDER` / `PI_REEL_LEDGER_MODEL`
(plus legacy `PI_LEDGER_*` aliases for the ledger pair).

### Migration from `pi-ledger.json` / `pi-splice.json`

No silent legacy fallback — one manual move:

```bash
# ~/.pi/agent/pi-reel.json
{ "ledger": { /* contents of pi-ledger.json */ },
  "splice": { /* contents of pi-splice.json */ } }
```

1. Copy `pi-ledger.json` object under `ledger:`.
2. Copy `pi-splice.json` object under `splice:`.
3. Rename `remember.annotation.v1` / `pi-ledger.delta.v1` entries: only
   `pi-reel.v1` is emitted/accepted now; legacy entries are ignored.
4. Delete the two old files.
5. Re-run `npm run check`.

## Commands

### `/reel` (ledger)

Passive annotator status + manual trigger. Also answers to legacy
`/ledger` / `/annotate` aliases where registered.

- `/reel` — show latest `pi-reel.v1` coverage, goal, next step.
- `/reel --annotate` (or `/annotate`) — force one annotation round now.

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
| ledger | `session_start` | inherit nearest `parentSession` `pi-reel.v1` |
| ledger | `pi-reel:flush` (+ legacy `pi-ledger:flush`) | sync `handled=true`, async `done(status)` |
| splice | `agent_settled` | idle % + immunity + shrinkage |
| splice | `turn_end` | mid-session % + immunity + shrinkage |
| splice | shutdown | best-effort fork without flush wait |
| splice | `/splice` | manual, always allowed when enabled |

## Tail-overflow limitation

Mid-session compaction inside a single autonomous user prompt (one `user`
message + dozens of assistant/tool turns) can exceed `maxTailTokens` with only
one round to trim. `retcon`'s round slicer cannot help there (out of scope for
`pi-reel`); `pi-reel` guards inside `guardSinglePromptOverflow()`:

- Slice trailing assistant-step groups back-to-front until under budget.
- Insert one minimal `{ role: "user", content: [{ text: "Continue." }] }` seam
  (`id: "pi-reel-continue-bridge"`) between prefix and the sliced steps.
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
   rejects mid-run sends, `pi-reel` emits a one-time notice and defers to Pi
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
