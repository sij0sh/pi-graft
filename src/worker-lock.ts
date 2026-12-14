import { readdirSync, rmSync, statSync } from "node:fs";
import { join } from "node:path";
import { isPidAlive, tryAcquireSessionLock } from "./sidecar.ts";
import { jobsDir, type WorkerJob } from "./spawn.ts";

const STALE_JOB_MS = 60 * 60_000;

/** Removes job files a failed spawn left behind (they hold transcripts). */
export function reapStaleJobs(now: number): void {
  let dir: string;
  try {
    dir = jobsDir();
    for (const name of readdirSync(dir)) {
      if (!name.endsWith(".json")) continue;
      const path = join(dir, name);
      try {
        if (now - statSync(path).mtimeMs > STALE_JOB_MS) rmSync(path, { force: true });
      } catch {
        // raced with another worker
      }
    }
  } catch {
    // no jobs dir yet
  }
}

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

export async function waitForPidExit(pid: number, timeoutMs: number): Promise<boolean> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (!isPidAlive(pid)) return true;
    await sleep(100);
  }
  return !isPidAlive(pid);
}

export async function acquireWithWait(lockDir: string, job: WorkerJob, waitMs: number) {
  const deadline = Date.now() + waitMs;
  for (;;) {
    const lock = tryAcquireSessionLock(lockDir, job.sessionId, job.mode);
    if (lock || Date.now() >= deadline) return lock;
    await sleep(150);
  }
}
