# 0003. Direct TypeScript Execution and Fail-Open Extension Hooks

- Status: accepted (retroactive)
- Date: 2026-12-07

## Context

`pi-graft` targets Node `>=22.19` and Pi `^1.7.0`, which load TypeScript extension modules directly without a separate emit/build directory (`package.json` `exports` and `pi.extensions` point to `./src/*.ts`, and `tsconfig.json` sets `"noEmit": true`). Extension lifecycle hooks also execute inside a live host where config files may be absent, `ExtensionContext` may become stale across session replacement, or optional tools like `remember` / `git` may fail.

## Decision

- Ship and execute TypeScript source directly (`tsc --noEmit` for typechecking, `node --experimental-strip-types --test` for tests, no `dist/` build step).
- Guard lifecycle hooks (`session_start`, `turn_end`, `agent_settled`, `session_shutdown`) and external probes (`loadConfig`, `queryRememberCheckpoint`, `probeGitState`, `isContextStale`) to fail open without throwing unhandled rejections to the Pi host.
- Fail closed on splice fork switching (`src/splice/index.ts`) when preconditions, shrinkage, or `message-leaf` staleness checks fail, leaving the active session intact for Pi's native compaction.

## Consequences

- Easier: Zero build artifacts to keep in sync; edits to `src/` are immediately live in tests and Pi runs.
- Harder: Source files must remain valid under Node's `--experimental-strip-types` restrictions (explicit `.ts` extensions, `import type` / `verbatimModuleSyntax`), and runtime consumers require Node `>=22.19`.
