# 0001. Dual-Half Ledger/Splice Split and Retcon-Free Ledger Boundary

- Status: superseded by [0005](0005-unified-extract-record-compile-pipeline.md)
- Date: 2026-12-07

## Context

`pi-graft` combines the former `pi-ledger` (passive annotator) and `pi-splice` (fork compactor) extensions into one package while preserving independent `./ledger` and `./splice` entrypoints (`package.json` `exports`, `src/index.ts`). Historical design rationale beyond the repository README and source comments is left for the maintainer to expand if desired.

## Decision

Keep `src/ledger/` and `src/splice/` decoupled behind `src/shared/` and `src/index.ts`:

- `src/index.ts` mounts both halves unconditionally; each half reads its own `enabled` toggle from `pi-graft.json` (`src/shared/config.ts`).
- `src/ledger/` must never import `retcon` or `src/splice/`, and `src/splice/` must never import `src/ledger/`.
- Cross-half coordination uses only Pi's session branch entries (`pi-graft.v1` via `src/shared/schema.ts`) and the synchronous/asynchronous `pi-graft:flush` event handshake (`src/shared/flush.ts`), allowing `./splice` to bail in 0ms (`"unhandled"`) when `./ledger` is absent or disabled.

## Consequences

- Easier: Users can load `pi-graft`, `pi-graft/ledger`, or `pi-graft/splice` independently without pulling `retcon` into ledger-only installs or waiting on missing flush listeners.
- Harder: Any new cross-half coordination must go through `src/shared/` contracts (`pi-graft:flush` or `pi-graft.v1`) rather than direct module imports.
