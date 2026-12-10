# Architecture Overview

- **Status:** current (0.2.14)
- **Last updated:** 2026-12-07

`pi-graft` gives Pi Layer-3 session continuity through a single pipeline, **extract → record → compile → switch** ([ADR 0005](adr/0005-unified-extract-record-compile-pipeline.md)).

## Module Topology

```mermaid
flowchart TD
    PI["Pi Host (ExtensionAPI + SessionManager + auth.json)"]
    IDX["src/index.ts (hooks, record step, triggers)"]
    CMD["src/commands.ts (/splice, /annotate, /graft)"]
    SPL["src/splice.ts (splice orchestration)"]
    EXT["src/extract.ts (cache-warm extraction)"]
    ASM["src/assemble.ts (lineage fold + retcon.compileSession + seed)"]
    CMP["src/compact.ts (session_before_compact takeover)"]
    SWT["src/switch.ts (fork switch + auto-dispatch)"]
    GRD["src/guards.ts (thresholds, shrinkage, suppression)"]
    RND["src/render.ts (goal block + ledger summary)"]
    REM["src/remember.ts (bounded remember context)"]
    LIN["src/lineage.ts (lineage fold over Pi session walkers)"]
    PIS["src/pi-session.ts (Pi JSONL walkers: branch, lineage, slices)"]
    SLC["src/slices.ts (prior-slice recovery)"]

    subgraph LEAF["leaf modules"]
        CFG["src/config.ts"]
        SCH["src/schema.ts (pi-graft.v2 reducer/merger; v1 upgraded)"]
        NRM["src/normalize.ts"]
        GIT["src/git.ts"]
    end

    SCHEMA["schemas/pi-graft-entry.v2.json (wire SSOT)"]
    REM_PLG["src/remember-plugin.ts (remember Fact-Plugin)"]
    RETCON["retcon (session compiler)"]

    PI --> IDX
    IDX --> CMD
    IDX --> SPL
    SPL --> GRD
    SPL --> SWT
    IDX --> EXT
    IDX --> ASM
    IDX --> CMP
    IDX --> SWT
    IDX --> GRD
    CMP --> RND
    ASM --> RND
    ASM --> REM
    ASM --> LIN
    CMP --> LIN
    LIN --> PIS
    PIS --> RETCON
    ASM --> RETCON
    ASM --> SLC
    SLC --> PIS
    SLC --> RETCON
    EXT --> LEAF
    IDX --> LEAF
    SCH -. mirrors .- SCHEMA
    REM_PLG --> SCH
    REM_PLG -. consumes .- SCHEMA
```

## Boundaries

These are enforced by `npm run arch` ([scripts/check-boundaries.mjs](../scripts/check-boundaries.mjs)):

1. **INV-GRAFT-006:** `src/extract.ts` never imports retcon, `assemble.ts` or `compact.ts`. Extraction runs on the unmodified live prefix, before compile.
2. **INV-GRAFT-005:** leaf modules (`schema`, `config`, `normalize`, `git`) never import retcon or pipeline modules.
3. **INV-GRAFT-002:** `evals/` is black-box isolated from `src/` and `test/`.

## Runtime Flow

- **Extract:** the input is `convertToLlm(snapshot ⊕ projection tail)` plus one user prompt. The snapshot comes from the `context_with_system` hook, so other extensions' transforms are included; the projection fills in what arrived after it. Options: the session's model, `reasoning`, `sessionId` and `thinkingBudgets`, with `disableContinuation: true`.
- **Record:** `mergeGraftFields` (human-authority lock), staleness re-check, then `pi.appendEntry("pi-graft.v1")`.
- **Compile:** reads the branch again so it includes the new entry, then `compileSplicedFork`: lineage fold → `CuratedCheckpoint` → `retcon.compileSession({tail, refreshTailReads})` → `seedFork` watermark.
- **Switch:** mid-session it uses `abort` → `waitForIdle` → `switchSession` → resume. Automatic triggers dispatch `/splice --auto` to get a command context.
- **Compaction takeover:** refresh (unless overflow) → `renderLedgerSummary` with Pi's `firstKeptEntryId`. An empty or stale ledger defers to native compaction. `session_compact` resets usage-derived thresholds (mid-session bands, suppression floor).
- **Prior-slice recovery:** `recover_hints` → `slices.ts` scores earlier slices (reusing the already-loaded lineage), skips retcon's synthetic fork prefix, filters decisions the lineage superseded or Turn 1 already carries, sanitizes recovered text. No recovered conclusions → recovered decisions/dead ends go to Turn 1 (retcon requires `primer.hypotheses` or `diagnosis`).
- **Lineage:** retcon's `loadPiLineage` / `activeBranch` walk `parentId` chains across `parentSession` files, so abandoned `/tree` branches never leak in.
- **External integrations:** see [.agents/system-context.yaml](../.agents/system-context.yaml) and [.agents/constraints.yaml](../.agents/constraints.yaml).
