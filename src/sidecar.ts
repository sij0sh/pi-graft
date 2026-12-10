import {
  appendFileSync,
  closeSync,
  existsSync,
  mkdirSync,
  openSync,
  readFileSync,
  renameSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { dirname, join } from "node:path";
import type { SessionEntry } from "@earendil-works/pi-coding-agent";
import {
  type AnyGraftEntry,
  ENTRY_CUSTOM_TYPE,
  type GraftEntry,
  isEntryCustomType,
  type StoredGraftEntry,
  toGraftEntry,
  upgradeEntry,
} from "./schema.ts";

/**
 * Sidecar write-back for detached workers. A worker never appends to an
 * OPEN Pi `.jsonl` (the live SessionManager would not know the new id and
 * strand it on a dead sibling branch); it writes `<sessionFile>.graft.ndjson`
 * instead, and the parent folds it in on its next event. The `.ndjson`
 * suffix keeps it invisible to `**\/*.jsonl` session scanners.
 */

export const SIDECAR_SUFFIX = ".graft.ndjson";
export const FAILURE_SUFFIX = ".graft.fail.json";

export function sidecarPathFor(sessionFile: string): string {
  return `${sessionFile}${SIDECAR_SUFFIX}`;
}

export function failurePathFor(sessionFile: string): string {
  return `${sessionFile}${FAILURE_SUFFIX}`;
}

export interface WorkerFailureMarker {
  timestamp: string;
  error: string;
  coverageEndId?: string;
}

/** Records a detached record worker failure so the parent can surface consecutive failures. */
export function writeWorkerFailure(sessionFile: string, failure: { error: string; coverageEndId?: string }): void {
  const path = failurePathFor(sessionFile);
  mkdirSync(dirname(path), { recursive: true });
  const payload: WorkerFailureMarker = {
    timestamp: new Date().toISOString(),
    error: failure.error,
    ...(failure.coverageEndId ? { coverageEndId: failure.coverageEndId } : {}),
  };
  const tmp = `${path}.${process.pid}.tmp`;
  writeFileSync(tmp, `${JSON.stringify(payload)}\n`, { encoding: "utf8", mode: 0o600 });
  renameSync(tmp, path);
}

/** Reads and removes any pending worker failure marker for `sessionFile`. */
export function consumeWorkerFailure(sessionFile: string | undefined): WorkerFailureMarker | undefined {
  if (!sessionFile) return undefined;
  const path = failurePathFor(sessionFile);
  if (!existsSync(path)) return undefined;
  let text: string;
  try {
    text = readFileSync(path, "utf8");
  } catch {
    return undefined;
  } finally {
    rmSync(path, { force: true });
  }
  try {
    const parsed = JSON.parse(text) as Partial<WorkerFailureMarker>;
    if (parsed && typeof parsed.error === "string" && parsed.error.length > 0) {
      return {
        timestamp: typeof parsed.timestamp === "string" ? parsed.timestamp : "",
        error: parsed.error,
        ...(typeof parsed.coverageEndId === "string" ? { coverageEndId: parsed.coverageEndId } : {}),
      };
    }
  } catch {
    // ignore malformed marker
  }
  return undefined;
}

/** Clears any pending worker failure marker for `sessionFile`. */
export function clearWorkerFailure(sessionFile: string | undefined): void {
  if (!sessionFile) return;
  rmSync(failurePathFor(sessionFile), { force: true });
}

export interface SidecarRecord {
  timestamp: string;
  data: GraftEntry;
}

export function appendSidecar(sessionFile: string, entry: AnyGraftEntry): void {
  const path = sidecarPathFor(sessionFile);
  mkdirSync(dirname(path), { recursive: true });
  const line: SidecarRecord = { timestamp: new Date().toISOString(), data: upgradeEntry(entry) };
  appendFileSync(path, `${JSON.stringify(line)}\n`, { encoding: "utf8", mode: 0o600 });
}

function readRecords(path: string): SidecarRecord[] {
  if (!existsSync(path)) return [];
  let text: string;
  try {
    text = readFileSync(path, "utf8");
  } catch {
    return [];
  }
  const out: SidecarRecord[] = [];
  for (const line of text.split("\n")) {
    if (!line.trim()) continue;
    try {
      const parsed = JSON.parse(line) as Partial<SidecarRecord>;
      const data = parsed && typeof parsed.timestamp === "string" ? toGraftEntry(parsed.data) : undefined;
      if (data) out.push({ timestamp: parsed.timestamp!, data });
    } catch {
      // Partial line from an interrupted write.
    }
  }
  return out;
}

export function readSidecar(sessionFile: string): StoredGraftEntry[] {
  return readRecords(sidecarPathFor(sessionFile)).map((r, i) => ({
    entryId: `sidecar-${i + 1}`,
    timestamp: r.timestamp,
    data: r.data,
  }));
}

function recordedCoverageEnds(branch: readonly SessionEntry[]): Set<string> {
  const out = new Set<string>();
  for (const e of branch) {
    if (e.type !== "custom") continue;
    const c = e as { customType?: string; data?: { coverage_end_id?: unknown } };
    if (!isEntryCustomType(c.customType as string)) continue;
    if (typeof c.data?.coverage_end_id === "string") out.add(c.data.coverage_end_id);
  }
  return out;
}

/**
 * Folds completed sidecar entries whose `coverage_end_id` is on `branch`
 * into the session via `appendEntry` (oldest first, deduped by coverage
 * end). Entries for another `/tree` arm stay in the sidecar. Returns the
 * number appended.
 */
export function absorbSidecar(
  sessionFile: string | undefined,
  branch: readonly SessionEntry[],
  sink: { appendEntry(customType: string, data: unknown): void },
): number {
  if (!sessionFile) return 0;
  const path = sidecarPathFor(sessionFile);
  const pending = readRecords(path);
  if (pending.length === 0) return 0;

  const branchIds = new Set(branch.map((e) => e.id));
  const recorded = recordedCoverageEnds(branch);
  const remaining: SidecarRecord[] = [];
  let absorbed = 0;
  for (const item of pending) {
    const end = item.data.coverage_end_id;
    if (recorded.has(end)) continue;
    if (!branchIds.has(end)) {
      remaining.push(item);
      continue;
    }
    sink.appendEntry(ENTRY_CUSTOM_TYPE, item.data);
    recorded.add(end);
    absorbed += 1;
  }

  if (remaining.length === 0) {
    rmSync(path, { force: true });
  } else if (remaining.length !== pending.length) {
    const tmp = `${path}.${process.pid}.tmp`;
    writeFileSync(tmp, `${remaining.map((r) => JSON.stringify(r)).join("\n")}\n`, { mode: 0o600 });
    renameSync(tmp, path);
  }
  return absorbed;
}

export function isPidAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    return (err as NodeJS.ErrnoException).code === "EPERM";
  }
}

export interface SessionLock {
  path: string;
  release(): void;
}

/** Non-blocking per-session `O_EXCL` lock; reaps a dead-PID lock once. */
export function tryAcquireSessionLock(lockDir: string, sessionId: string, mode: string): SessionLock | undefined {
  mkdirSync(lockDir, { recursive: true, mode: 0o700 });
  const path = join(lockDir, `${sessionId.replace(/[^a-zA-Z0-9._-]/g, "_")}.lock`);
  for (let attempt = 0; attempt < 2; attempt += 1) {
    try {
      const fd = openSync(path, "wx", 0o600);
      writeFileSync(fd, JSON.stringify({ pid: process.pid, mode, startedAt: Date.now() }));
      closeSync(fd);
      return { path, release: () => rmSync(path, { force: true }) };
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code !== "EEXIST") return undefined;
      try {
        const meta = JSON.parse(readFileSync(path, "utf8")) as { pid?: number };
        if (typeof meta.pid === "number" && isPidAlive(meta.pid)) return undefined;
      } catch {
        // Corrupt lock: reap.
      }
      rmSync(path, { force: true });
    }
  }
  return undefined;
}
