# 0006. Detached Worker + Sidecar Write-Back

- Status: accepted
- Date: 2026-12-07
- Amends: [0005](0005-unified-extract-record-compile-pipeline.md)

## Context

Background records and the shutdown splice ran in-process, coupled to the
live session: `resetSession()` aborted in-flight extractions on
`session_start`/`session_tree`, and shutdown raced a 3s cap
(`SHUTDOWN_EXTRACT_CAP_MS`), usually dropping the record. A detached process
must not append to an open `.jsonl`: the live `SessionManager` would parent
its next entry on the old leaf, stranding the record on a dead sibling.

## Decision

- Background (`idle`, `mid_session`) records and `session_shutdown` freeze a
  `WorkerJob` in the parent and spawn a detached `unref()` Node worker
  (`src/spawn.ts`, `src/worker.ts`, `src/worker-job.ts`). Interactive paths
  stay in-process.
- Worker loads no extensions (`PI_GRAFT_WORKER=1` guard), rebuilds
  `ModelRuntime`/`ModelRegistry` from the agent dir, reuses `extractState()`
  and `compileSplicedFork()` unchanged.
- Write-back: record → `<sessionFile>.graft.ndjson` sidecar, absorbed by the
  parent via `pi.appendEntry` when its `coverage_end_id` is on the active
  branch. Shutdown → append inline only after the parent PID exits; else
  sidecar (INV-GRAFT-007).
- Job files 0600 in `<agentDir>/graft-jobs` (0700), unlinked on read.
  Per-session `O_EXCL` lock serializes workers.
- Cache-TTL gate (4.5 min since last `context_with_system`): skip
  opportunistic records; shutdown forks without extraction.

## Consequences

- Easier: quitting is instant; shutdown gets a ~25s extraction budget while
  the cache is warm; `/tree` switches no longer cancel background records.
- Harder: providers registered only by extensions are invisible to the
  worker (`model_not_found`, no record). A record lands one event later
  (absorption). Worker failures are silent unless `PI_GRAFT_DEBUG=1`.
  `remember_plugin.py` is unchanged: it only sees inline entries, and
  sidecars are absorbed inline by the parent or the shutdown worker.
