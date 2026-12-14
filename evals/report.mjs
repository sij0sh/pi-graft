import { chmodSync, copyFileSync, cpSync, existsSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";

/** Persists one eval outcome (session copies, result.json, transcript.md, results.jsonl) + SUMMARY.md. */

export function recordResult(opts, s, outcome, flight, durationMs) {
  const stamp = new Date().toISOString().replace(/[:.]/g, "-");
  const runDir = join(opts.results, `${stamp}-${s.name}`);
  mkdirSync(runDir, { recursive: true });
  for (const f of outcome.sessionFiles) {
    try {
      cpSync(f, join(runDir, `session-${strip(f, outcome.sessionDir)}`), { recursive: false });
    } catch {
      /* best effort */
    }
  }
  const record = {
    scenario: s.name,
    scenarioFile: s.file,
    status: outcome.status,
    reason: outcome.reason,
    startedAt: outcome.startedAt,
    endedAt: new Date().toISOString(),
    durationMs,
    piVersion: flight.piVersion,
    model: opts.model ?? (opts.live ? "default" : "none (offline)"),
    gitSha: flight.gitSha,
    live: opts.live,
    sessionId: outcome.sessionId,
    checks: outcome.checks,
    steps: outcome.steps.map((st) => ({
      prompt: st.prompt,
      exit: st.exit,
      signal: st.signal,
      timedOut: st.timedOut,
      spawnError: st.spawnError,
      durationMs: st.durationMs,
      stdoutTail: st.stdout.slice(-4000),
      stderrTail: st.stderr.slice(-4000),
    })),
  };
  writeFileSync(join(runDir, "result.json"), `${JSON.stringify(record, null, 2)}\n`);
  writeFileSync(
    join(runDir, "transcript.md"),
    `# ${s.name} — ${outcome.status}\n\n${outcome.reason}\n\n` +
      outcome.steps
        .map(
          (st, i) =>
            `## prompt ${i + 1}: ${st.prompt}\n\nexit=${st.exit} signal=${st.signal ?? "-"} ${st.durationMs}ms\n\n` +
            `<details><summary>stdout</summary>\n\n\`\`\`\n${st.stdout.slice(-6000)}\n\`\`\`\n</details>\n\n` +
            `<details><summary>stderr</summary>\n\n\`\`\`\n${st.stderr.slice(-6000)}\n\`\`\`\n</details>\n`,
        )
        .join("\n"),
  );
  mkdirSync(opts.results, { recursive: true });
  writeFileSync(join(opts.results, "results.jsonl"), `${JSON.stringify({ ...record, steps: undefined })}\n`, {
    flag: "a",
  });
  return { runDir, record };
}

function strip(p, base) {
  return p.startsWith(base)
    ? p
        .slice(base.length)
        .replace(/^[\\/]+/, "")
        .replace(/[\\/]/g, "_")
    : "session.jsonl";
}

export function writeSummary(opts, records) {
  const lines = [
    "# pi-graft eval summary",
    "",
    `Updated: ${new Date().toISOString()} (pi ${records[0]?.piVersion ?? "?"}, sha ${records[0]?.gitSha ?? "?"}, live=${records[0]?.live ?? false})`,
    "",
    "| scenario | status | reason |",
    "| --- | --- | --- |",
    ...records.map((r) => `| ${r.scenario} | ${r.status} | ${r.reason} |`),
    "",
  ];
  writeFileSync(join(opts.results, "SUMMARY.md"), lines.join("\n"));
}

function realAgentDir() {
  const env = (process.env.PI_CODING_AGENT_DIR ?? "").trim();
  if (env) return env;
  return join(homedir(), ".pi", "agent");
}

// Live-only read-only credential seeding. Offline runs stay hermetic and
// never touch the user's credentials. Copies at most auth.json + models.json
// into the tmp agentDir and locks them to owner-only permissions.
export function seedLiveAuthFiles(agentDir) {
  const sourceDir = realAgentDir();
  let seeded = 0;
  for (const name of ["auth.json", "models.json"]) {
    const src = join(sourceDir, name);
    if (!existsSync(src)) continue;
    try {
      copyFileSync(src, join(agentDir, name));
      try {
        chmodSync(join(agentDir, name), 0o600);
      } catch {
        /* best effort: copy is still usable */
      }
      seeded++;
    } catch (err) {
      console.error(`live auth seeding: could not copy ${src}: ${err?.message ?? err}`);
    }
  }
  if (seeded === 0) {
    console.error(
      `live auth seeding: no credentials found in ${sourceDir} (expected auth.json/models.json); run \`pi /login\` or set PI_CODING_AGENT_DIR`,
    );
  } else {
    console.error(`live auth seeding: copied ${seeded} credential file(s) from ${sourceDir} (chmod 0600)`);
  }
  return { sourceDir, seeded };
}

// Best-effort removal of the tmp sandbox (which may hold seeded credential
// copies after a --live run). Never throws; never touches evals/results/.
export function cleanupSandbox(sandbox) {
  if (!sandbox) return;
  try {
    rmSync(sandbox, { recursive: true, force: true });
  } catch {
    /* best effort */
  }
}
