# 0003. Direct TypeScript Execution and Fail-Open Extension Hooks

- Status: accepted (retroactive)
- Date: 2026-12-07

## Context

`pi-graft` targets Node `>=22.19` and Pi `^1.7.0`, which load TypeScript extension modules directly without a separate emit/build directory (`package.json` `exports` and `pi.extensions` point to `./src/*.ts`, and `tsconfig.json` sets `"noEmit": true`). Extension lifecycle hooks also execute inside a live host where config files may be absent, `ExtensionContext` may become stale across session replacement, or optional tools like `remember` / `git` may fail.

## Decision

- Ship and execute TypeScript source directly (`tsc --noEmit` for typechecking, `node --experimental-strip-types --test` for tests, no `dist/` build step).
- Guard lifecycle hooks (`session_start`, `turn_end`, `agent_settled`, `session_shutdown`) and external probes (`loadConfig`, `queryRememberContext`, `probeGitState`, `isContextStale`) to fail open without throwing unhandled rejections to the Pi host.
- Fail closed on splice fork switching (`src/index.ts`) when preconditions, shrinkage, or `message-leaf` staleness checks fail, leaving the active session intact for Pi's native compaction.

## Consequences

- Easier: Zero build artifacts to keep in sync; edits to `src/` are immediately live in tests and Pi runs.
- Harder: Source files must remain valid under Node's `--experimental-strip-types` restrictions (explicit `.ts` extensions, `import type` / `verbatimModuleSyntax`), and runtime consumers require Node `>=22.19`.

## Amendment (2026-12-11): published tarballs ship compiled `dist/`

Node refuses `--experimental-strip-types` for files under `node_modules/`
(`ERR_UNSUPPORTED_NODE_MODULES_TYPE_STRIPPING`), which broke the two
subprocess entrypoints (`src/worker.ts` via `src/spawn.ts`, and
`src/remember-plugin.ts` under `remember`) for `pi install npm:pi-graft`
users. Pi's own loader handles `src/*.ts` fine, but those subprocesses are
launched by plain Node.

- Dev/tests: unchanged — direct TS (`tsc --noEmit`, strip-types test runs).
- Published tarball: `prepack` emits `dist/` (`tsconfig.build.json`,
  `rewriteRelativeImportExtensions`); `pi.extensions`/`exports` point at
  `dist/index.js`, `bin` exposes `pi-graft-remember-plugin`, and
  `src/spawn.ts` detects compiled mode (`import.meta.url` ends `.js`) to
  run `worker.js` with no strip-types flags.
- Local checkout loads require one `npm run build` first (or use a built
  `dist/` left by `npm run check`).

## Amendment (2026-12-16): `dist/` build reverted

The 2026-12-11 `dist/` amendment is reverted: both plain-Node subprocesses
(`src/worker.ts` and `src/remember-plugin.ts`) have been removed, so
`pi-graft` no longer spawns plain-Node subprocesses and Pi loads
`./src/index.ts` directly again as originally decided.
