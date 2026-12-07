# 0002. Unified pi-graft.v1 Schema and Legacy pi-reel Compatibility

- Status: accepted (retroactive)
- Date: 2026-12-07

## Context

Following the merge and rename from `pi-reel` (`pi-ledger` + `pi-splice`) to `pi-graft`, both TypeScript runtime code and the Python `remember_plugin.py` fact-plugin need a single canonical entry format while existing sessions and user configs may still reference `pi-reel` / `pi-ledger` names.

## Decision

- Define `schemas/pi-graft-entry.v1.json` as the wire single source of truth (`pi-graft.v1`) consumed by `src/shared/schema.ts` and `remember_plugin.py`.
- Emit only `pi-graft.v1` custom entries going forward, while accepting legacy `pi-reel.v1` entries on read in `src/shared/schema.ts`, `src/shared/lineage.ts`, and `remember_plugin.py`.
- Retain read-side fallbacks for `pi-reel.json` config files, `PI_REEL_*` / `PI_LEDGER_*` env vars, the `/reel` command alias, and `pi-reel:flush` / `pi-ledger:flush` events.

## Consequences

- Easier: Existing session histories and mixed-install environments continue to work without manual migration.
- Harder: Legacy `pi-reel` / `pi-ledger` aliases must be preserved in schema, config, env, and flush tests until explicitly retired.
