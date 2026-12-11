/**
 * Detached worker entrypoint: `node worker.ts <job.json>` (dev) or `node worker.js` (dist).
 *
 * Only `node:` imports here: the job file is read and unlinked first (it
 * holds the unredacted transcript), then a resolve hook maps Pi peer deps
 * onto Pi's own install (an installed pi package may not carry them), and
 * only then is the job runner imported.
 */
import { readFileSync, rmSync } from "node:fs";
import { register } from "node:module";
import { join } from "node:path";
import { pathToFileURL } from "node:url";

const RESOLVE_HOOK = `
let fallbackParent;
export function initialize(data) { fallbackParent = data && data.fallbackParent; }
export async function resolve(specifier, context, next) {
  try {
    return await next(specifier, context);
  } catch (error) {
    if (!fallbackParent || !specifier.startsWith("@earendil-works/")) throw error;
    return next(specifier, { ...context, parentURL: fallbackParent });
  }
}
`;

async function main(): Promise<number> {
  const jobPath = process.argv[2];
  if (!jobPath) return 2;
  let job: { piPackageDir?: unknown };
  try {
    job = JSON.parse(readFileSync(jobPath, "utf8"));
  } finally {
    rmSync(jobPath, { force: true });
  }
  if (typeof job.piPackageDir === "string" && job.piPackageDir) {
    try {
      register(`data:text/javascript,${encodeURIComponent(RESOLVE_HOOK)}`, {
        data: { fallbackParent: pathToFileURL(join(job.piPackageDir, "package.json")).href },
      });
    } catch {
      // Hooks unsupported: fall back to normal resolution.
    }
  }
  const { runWorkerJob, logWorker } = await import("./worker-job.ts");
  try {
    await runWorkerJob(job as never);
    return 0;
  } catch (error) {
    logWorker({ error: error instanceof Error ? error.message : String(error) });
    return 1;
  }
}

main().then(
  (code) => process.exit(code),
  () => process.exit(1),
);
