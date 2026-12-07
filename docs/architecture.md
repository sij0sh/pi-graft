# Architecture Overview

- **Status:** draft, inferred
- **Last updated:** 2026-12-07

`pi-graft` provides Layer-3 session continuity for Pi by combining two independently loadable extension halves — passive ledger annotation (`./ledger`) and `retcon` fork-compaction (`./splice`) — over a shared `pi-graft.v1` session entry schema and flush handshake.

## Module Topology

```mermaid
flowchart TD
    PI["Pi Host (ExtensionAPI + SessionManager + auth.json)"]
    IDX["src/index.ts (root extension: mounts both halves)"]

    subgraph LEDGER["src/ledger/ (passive annotator)"]
        L_IDX["src/ledger/index.ts (hooks, /graft, /annotate, flush listener)"]
        L_TRG["src/ledger/triggers.ts (delta threshold & phrase gates)"]
        L_DST["src/ledger/distill.ts (delta window & sanitization)"]
        L_ANN["src/ledger/annotator.ts (1-shot pi-ai annotation)"]
        L_IDX --> L_TRG
        L_IDX --> L_DST
        L_IDX --> L_ANN
    end

    subgraph SPLICE["src/splice/ (fork compactor)"]
        S_IDX["src/splice/index.ts (hooks, /splice, auto-dispatch)"]
        S_GRD["src/splice/guards.ts (preconditions, shrinkage, suppression)"]
        S_ASM["src/splice/assemble.ts (lineage fold + retcon.compileSession)"]
        S_REM["src/splice/remember.ts (bounded remember checkpoint bridge)"]
        S_SWT["src/splice/switch.ts (fork switch & auto-dispatch guard)"]
        S_CMP["src/splice/compact.ts (session_before_compact ledger takeover)"]
        S_RND["src/splice/render.ts (goal block + ledger summary renderers)"]
        S_IDX --> S_CMP
        S_CMP --> S_RND
        S_ASM --> S_RND
        S_IDX --> S_GRD
        S_IDX --> S_ASM
        S_IDX --> S_SWT
        S_ASM --> S_REM
    end

    subgraph SHARED["src/shared/ (leaf primitives)"]
        SH_CFG["src/shared/config.ts (pi-graft.json + env overrides)"]
        SH_FLS["src/shared/flush.ts (pi-graft:flush handshake)"]
        SH_LIN["src/shared/lineage.ts (parentSession branch walker)"]
        SH_SCH["src/shared/schema.ts (pi-graft.v1 reducer & merger)"]
        SH_NRM["src/shared/normalize.ts (redaction & token estimates)"]
        SH_GIT["src/shared/git.ts (HEAD & dirty files probe)"]
    end

    SCHEMA["schemas/pi-graft-entry.v1.json (wire SSOT)"]
    REM_PY["remember_plugin.py (Python 3.11+ fact plugin)"]
    RETCON["retcon (external fork-compaction compiler)"]
    EVALS["evals/run.mjs (isolated black-box Pi CLI harness)"]

    PI --> IDX
    IDX --> L_IDX
    IDX --> S_IDX

    L_IDX --> SHARED
    L_ANN --> SHARED
    L_DST --> SHARED
    S_IDX --> SHARED
    S_ASM --> SHARED
    S_ASM --> RETCON

    SH_SCH -. "mirrors schema" .- SCHEMA
    REM_PY -. "consumes pi-graft.v1" .- SCHEMA
    EVALS -. "spawns pi -p -e src/index.ts" .- IDX
```

## Module Boundaries

Enforced locally by `npm run arch` ([scripts/check-boundaries.mjs](../scripts/check-boundaries.mjs)) and `test/boundaries.ArchTest.test.ts`:

1. **`src/ledger/` is `retcon`-free and `src/splice/`-free:** `./ledger` never imports `retcon` or `src/splice/`.
2. **`src/splice/` never imports `src/ledger/`:** Coordination happens exclusively over `pi-graft:flush` (`src/shared/flush.ts`) and `pi-graft.v1` `CustomEntry` records on the Pi session branch.
3. **`src/shared/` is a strict leaf layer:** Shared modules never import `src/ledger/`, `src/splice/`, or `retcon`.
4. **`evals/` is black-box isolated:** `evals/` never imports `src/` or `test/`, and `src/` and `test/` never import `evals/`.

## Runtime Handshakes

- **Pre-fork flush (`pi-graft:flush`):** Before compiling a fork, `splice` emits `pi-graft:flush` (with legacy `pi-reel:flush` / `pi-ledger:flush` fallbacks). If `ledger` is mounted and enabled, it sets `handled = true` synchronously, runs a delta annotation if needed, and invokes `done(status)`. When `ledger` is absent or disabled, `handled` stays `false` and `splice` proceeds in 0ms (`"unhandled"`).
- **Compaction takeover (`session_before_compact`):** `splice` returns a zero-LLM ledger summary with Pi's own `firstKeptEntryId`, or defers to native compaction ([ADR 0004](adr/0004-ledger-backed-compaction-takeover-and-fork-seeding.md)).
- **Fork seed watermark:** Each fork ends with a `pi-graft.v1` seed at its last message, so the ledger's first delta window excludes the synthetic prefix and spliced tail.
- **Lineage folding (`src/shared/lineage.ts`):** Both `ledger` (inheriting parent state on `session_start`) and `splice` (folding `S1..Sn` before compilation) walk `parentId` chains across `parentSession` files so abandoned `/tree` branches do not leak into forks.
- **External integrations:** Declared in [.agents/system-context.yaml](../.agents/system-context.yaml) and [.agents/constraints.yaml](../.agents/constraints.yaml).
