#!/usr/bin/env node
/**
 * pi-graft eval runner — drives the REAL `pi` CLI through REAL sessions.
 *
 * Standalone harness: stdlib only, no imports from src/ or test/ (and nothing
 * in src/ or test/ may import this). Safe to run without model credentials:
 * model-gated scenarios are recorded as SKIP, never as failures, unless
 * --strict is passed.
 *
 * Usage:
 *   node evals/run.mjs [options] [filter]
 *
 * Options:
 *   --list              List scenarios and exit (no runs).
 *   --validate          Validate scenario files + probe the pi binary, no runs.
 *   --live              Full runs: omit --offline so the model is reachable.
 *                       Fails fast when no model is available.
 *   --strict            Treat SKIP as failure (for CI gates with credentials).
 *   --pi <path>         pi binary (default: <repo>/node_modules/.bin/pi).
 *   --extension <path>  Extension entry to load (default: <repo>/src/index.ts).
 *   --results <dir>     Results dir (default: <repo>/evals/results).
 *   --timeout <ms>      Per-prompt timeout (default 180000, env PI_EVAL_TIMEOUT_MS).
 *   --model <spec>      Passed through as `pi --model <spec>` (env PI_EVAL_MODEL).
 *   --help              This text.
 *
 * A positional [filter] runs only scenarios whose name contains it.
 * `npm run eval -- --filter extract` forwards extra args the same way.
 */

import { spawnSync } from "node:child_process";
import {
  chmodSync,
  copyFileSync,
  cpSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { homedir, tmpdir } from "node:os";
import { dirname, isAbsolute, join, resolve } from "node:path";

const ROOT = resolve(dirname(new URL(import.meta.url).pathname), "..");
const SCEN_DIR = join(ROOT, "evals");
const SCEN_PREFIX = "scenario-";
const DEFAULT_RESULTS = join(ROOT, "evals", "results");
const DEFAULT_EXT = join(ROOT, "src", "index.ts");
const NO_MODEL_RE = /no models available|use \/login/i;

function usage(exit) {
  const text = readFileSync(new URL(import.meta.url), "utf8").split("*/")[0];
  console.log(text.slice(text.indexOf("/*") + 3).trim());
  process.exit(exit);
}

function parseArgs(argv) {
  const o = {
    filter: null,
    list: false,
    validate: false,
    live: false,
    strict: false,
    help: false,
    pi: join(ROOT, "node_modules", ".bin", "pi"),
    extension: DEFAULT_EXT,
    results: process.env.PI_EVAL_RESULTS ?? DEFAULT_RESULTS,
    timeoutMs: Number(process.env.PI_EVAL_TIMEOUT_MS ?? 180_000),
    model: process.env.PI_EVAL_MODEL ?? null,
  };
  const rest = [];
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === "--list") o.list = true;
    else if (a === "--validate" || a === "--dry-run") o.validate = true;
    else if (a === "--live") o.live = true;
    else if (a === "--strict") o.strict = true;
    else if (a === "--help" || a === "-h") o.help = true;
    else if (a === "--pi") o.pi = argv[++i];
    else if (a === "--extension" || a === "-e") o.extension = argv[++i];
    else if (a === "--results") o.results = argv[++i];
    else if (a === "--timeout") o.timeoutMs = Number(argv[++i]);
    else if (a === "--model") o.model = argv[++i];
    else if (a.startsWith("--filter=")) o.filter = a.slice(9);
    else if (a === "--filter") o.filter = argv[++i];
    else if (a.startsWith("-")) {
      console.error(`Unknown flag: ${a}`);
      usage(2);
    } else rest.push(a);
  }
  if (rest.length > 0) o.filter = rest.join(" ");
  return o;
}

function loadScenarios() {
  if (!existsSync(SCEN_DIR)) throw new Error(`scenarios dir missing: ${SCEN_DIR}`);
  return readdirSync(SCEN_DIR)
    .filter((f) => f.startsWith(SCEN_PREFIX) && f.endsWith(".json"))
    .sort()
    .map((f) => {
      const raw = JSON.parse(readFileSync(join(SCEN_DIR, f), "utf8"));
      return { file: f, ...raw };
    });
}

const EXPECT_KINDS = new Set(["exitCode", "sessionFileExists", "sessionContains", "outputMatches"]);

function validateScenario(s) {
  const problems = [];
  if (typeof s.name !== "string" || !s.name) problems.push("missing string 'name'");
  if (!Array.isArray(s.prompts) || s.prompts.length === 0 || !s.prompts.every((p) => typeof p === "string"))
    problems.push("'prompts' must be a non-empty string array");
  if (!Array.isArray(s.expect)) problems.push("'expect' must be an array");
  for (const e of s.expect ?? []) {
    if (!EXPECT_KINDS.has(e.kind)) {
      problems.push(`unknown expect kind '${e.kind}'`);
      continue;
    }
    if (e.kind === "exitCode" && typeof e.value !== "number") problems.push("exitCode needs numeric 'value'");
    if (e.kind === "outputMatches" && typeof e.pattern !== "string") problems.push("outputMatches needs 'pattern'");
    if (e.kind === "sessionContains" && (typeof e.match !== "object" || e.match === null))
      problems.push("sessionContains needs 'match' object");
  }
  return problems;
}

function runPi(piBin, args, { cwd, timeoutMs }) {
  const start = Date.now();
  const r = spawnSync(piBin, args, {
    cwd,
    encoding: "utf8",
    timeout: timeoutMs,
    env: { ...process.env },
  });
  return {
    args,
    exit: r.status,
    signal: r.signal ?? null,
    stdout: r.stdout ?? "",
    stderr: r.stderr ?? "",
    durationMs: Date.now() - start,
    timedOut: r.error?.code === "ETIMEDOUT",
    spawnError: r.error && r.error.code !== "ETIMEDOUT" ? String(r.error) : null,
  };
}

function preflight(opts) {
  const version = runPi(opts.pi, ["--version"], { cwd: ROOT, timeoutMs: 30_000 });
  const piVersion = (version.stdout + version.stderr).trim().split("\n").pop() ?? "unknown";
  const models = runPi(opts.pi, ["--list-models"], { cwd: ROOT, timeoutMs: 30_000 });
  const modelsOut = `${models.stdout}\n${models.stderr}`;
  const modelAvailable = !NO_MODEL_RE.test(modelsOut);
  let gitSha = "unknown";
  try {
    gitSha = runPi("git", ["rev-parse", "HEAD"], { cwd: ROOT, timeoutMs: 15_000 }).stdout.trim() || "unknown";
  } catch {
    /* git absent is fine */
  }
  return { piVersion, modelAvailable, gitSha, modelsProbe: modelsOut.slice(0, 500) };
}

function findSessionFiles(dir) {
  const out = [];
  const walk = (d) => {
    for (const e of readdirSync(d, { withFileTypes: true })) {
      const p = join(d, e.name);
      if (e.isDirectory()) walk(p);
      else if (e.isFile() && e.name.endsWith(".jsonl")) out.push(p);
    }
  };
  try {
    walk(dir);
  } catch {
    /* session dir may not exist when pi exits early */
  }
  return out;
}

function lineMatches(line, match) {
  let obj;
  try {
    obj = JSON.parse(line);
  } catch {
    return match.text != null && line.includes(match.text);
  }
  const flat = JSON.stringify(obj);
  if (match.customType != null && obj.customType !== match.customType) return false;
  if (match.type != null && obj.type !== match.type) return false;
  if (match.role != null && obj.message?.role !== match.role && obj.role !== match.role) return false;
  if (match.text != null && !flat.includes(match.text)) return false;
  return true;
}

function evaluate(expect, ctx) {
  return (expect ?? []).map((e) => {
    let pass = false;
    let detail = "";
    if (e.kind === "exitCode") {
      pass = ctx.lastExit === e.value;
      detail = `exit=${ctx.lastExit} want=${e.value}`;
    } else if (e.kind === "sessionFileExists") {
      pass = ctx.sessionFiles.length > 0;
      detail = `${ctx.sessionFiles.length} session file(s)`;
    } else if (e.kind === "sessionContains") {
      let n = 0;
      for (const f of ctx.sessionFiles) {
        for (const line of readFileSync(f, "utf8").split("\n")) {
          if (line.trim() && lineMatches(line, e.match)) n++;
        }
      }
      const min = e.min ?? 1;
      const max = e.max ?? Infinity;
      pass = n >= min && n <= max;
      detail = `matched=${n} want=[${min}..${max === Infinity ? "inf" : max}] ${JSON.stringify(e.match)}`;
    } else if (e.kind === "outputMatches") {
      const hay =
        e.stream === "stdout" ? ctx.stdout : e.stream === "stderr" ? ctx.stderr : `${ctx.stdout}\n${ctx.stderr}`;
      pass = new RegExp(e.pattern, "m").test(hay);
      detail = `/${e.pattern}/ in ${e.stream ?? "either"} (${hay.length} chars)`;
    }
    return { kind: e.kind, soft: e.soft === true, pass, detail };
  });
}

function deepMerge(base, over) {
  if (Array.isArray(base) || Array.isArray(over) || typeof over !== "object" || over === null) return over;
  const out = { ...(base ?? {}) };
  for (const [k, v] of Object.entries(over)) out[k] = deepMerge(out[k], v);
  return out;
}

function realAgentDir() {
  const env = (process.env.PI_CODING_AGENT_DIR ?? "").trim();
  if (env) return env;
  return join(homedir(), ".pi", "agent");
}

// Live-only read-only credential seeding. Offline runs stay hermetic and
// never touch the user's credentials. Copies at most auth.json + models.json
// into the tmp agentDir and locks them to owner-only permissions.
function seedLiveAuthFiles(agentDir) {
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
function cleanupSandbox(sandbox) {
  if (!sandbox) return;
  try {
    rmSync(sandbox, { recursive: true, force: true });
  } catch {
    /* best effort */
  }
}

function runScenario(s, opts, flight) {
  const startedAt = new Date().toISOString();
  const sandbox = mkdtempSync(join(tmpdir(), `pi-graft-eval-${s.name}-`));
  const agentDir = join(sandbox, "agent");
  const sessionDir = join(sandbox, "sessions");
  const workDir = join(sandbox, "work");
  mkdirSync(agentDir, { recursive: true });
  mkdirSync(sessionDir, { recursive: true });
  mkdirSync(workDir, { recursive: true });

  const seed = deepMerge({ extract: { enabled: true }, splice: { enabled: true } }, s.config ?? {});
  writeFileSync(join(agentDir, "pi-graft.json"), `${JSON.stringify(seed, null, 2)}\n`);

  // --live only: seed real credentials read-only into the sandbox agent dir.
  let liveAuth = { sourceDir: null, seeded: 0 };
  if (opts.live) liveAuth = seedLiveAuthFiles(agentDir);

  const sessionId = `eval-${s.name}-${Date.now().toString(36)}`.replace(/[^a-zA-Z0-9-]/g, "-");
  const steps = [];
  for (const prompt of s.prompts) {
    const args = [
      "-p",
      "--agent-dir",
      agentDir,
      "--session-dir",
      sessionDir,
      "-e",
      opts.extension,
      "--session-id",
      sessionId,
    ];
    if (!opts.live) args.push("--offline");
    if (opts.model) args.push("--model", opts.model);
    args.push("--", prompt);
    const r = runPi(opts.pi, args, { cwd: workDir, timeoutMs: opts.timeoutMs });
    steps.push({ prompt, ...r });
    if (r.spawnError || r.timedOut) break;
  }

  const sessionFiles = findSessionFiles(sessionDir);
  const lastExit = steps.length > 0 ? steps[steps.length - 1].exit : null;
  const stdout = steps.map((x) => x.stdout).join("\n");
  const stderr = steps.map((x) => x.stderr).join("\n");
  const noModelHit = NO_MODEL_RE.test(stderr);

  const ctx = { lastExit, sessionFiles, stdout, stderr };
  const checks = evaluate(s.expect, ctx);
  const hardFails = checks.filter((c) => !c.soft && !c.pass);

  let status = "pass";
  let reason = hardFails.length === 0 ? "all expectations held" : `${hardFails.length} expectation(s) failed`;
  if (noModelHit && hardFails.length > 0) {
    status = "skip";
    reason =
      opts.live && liveAuth.seeded === 0
        ? `pi reports no models available; no credentials found in ${liveAuth.sourceDir} (run \`pi /login\` or set PI_CODING_AGENT_DIR)`
        : "pi reports no models available; needs credentials or --live with login";
  } else if (hardFails.length > 0) {
    status = "fail";
  }
  return {
    status,
    reason,
    startedAt,
    sandbox,
    agentDir,
    sessionDir,
    sessionId,
    steps,
    checks,
    sessionFiles,
    liveAuthSeeded: liveAuth.seeded,
  };
}

function recordResult(opts, s, outcome, flight, durationMs) {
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

function writeSummary(opts, records) {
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

function main() {
  const opts = parseArgs(process.argv.slice(2));
  if (opts.help) usage(0);
  if (!isAbsolute(opts.extension)) opts.extension = resolve(ROOT, opts.extension);

  const scenarios = loadScenarios().filter((s) => !opts.filter || s.name.includes(opts.filter));

  if (opts.list) {
    for (const s of scenarios)
      console.log(`${s.name}  [requiresModel=${s.requiresModel === true}]  ${(s.description ?? "").slice(0, 80)}`);
    return;
  }

  const bad = [];
  for (const s of scenarios) for (const p of validateScenario(s)) bad.push(`${s.file}: ${p}`);
  if (bad.length > 0) {
    console.error("Invalid scenarios:\n- " + bad.join("\n- "));
    process.exit(2);
  }
  if (opts.validate) {
    const flight = preflight(opts);
    console.log(`pi: ${opts.pi} (version ${flight.piVersion})`);
    console.log(`extension: ${opts.extension} ${existsSync(opts.extension) ? "OK" : "MISSING"}`);
    console.log(`model available: ${flight.modelAvailable}`);
    console.log(`${scenarios.length} scenario(s) valid.`);
    if (!existsSync(opts.extension)) process.exit(2);
    return;
  }

  if (!existsSync(opts.pi)) {
    console.error(`pi binary not found: ${opts.pi} (pass --pi <path>)`);
    process.exit(2);
  }
  if (!existsSync(opts.extension)) {
    console.error(`extension entry not found: ${opts.extension}`);
    process.exit(2);
  }

  const flight = preflight(opts);
  console.log(
    `pi ${flight.piVersion} | sha ${flight.gitSha} | model: ${opts.model ?? (flight.modelAvailable ? "default" : "none")} | live=${opts.live}`,
  );
  if (opts.live && !flight.modelAvailable) {
    console.error("LIVE run requested but no model is available (login or set provider env first).");
    process.exit(2);
  }

  mkdirSync(opts.results, { recursive: true });
  const records = [];
  let failed = 0;
  let skipped = 0;
  for (const s of scenarios) {
    if (s.requiresModel === true && !opts.live && !flight.modelAvailable) {
      const t0 = Date.now();
      const outcome = {
        status: "skip",
        reason: "requiresModel and no model available (offline env)",
        startedAt: new Date(t0).toISOString(),
        sandbox: null,
        agentDir: null,
        sessionDir: null,
        sessionId: null,
        steps: [],
        checks: [],
        sessionFiles: [],
      };
      const { runDir, record } = recordResult(opts, s, outcome, flight, Date.now() - t0);
      records.push(record);
      skipped++;
      console.log(`SKIP ${s.name} — ${record.reason} (${runDir})`);
      continue;
    }
    const t0 = Date.now();
    let outcome;
    try {
      outcome = runScenario(s, opts, flight);
    } catch (err) {
      // runScenario owns its sandbox path only via the outcome; on a throw
      // there is nothing safe to clean here, so surface the failure.
      console.error(`FAIL ${s.name} — harness error: ${err?.message ?? err}`);
      failed++;
      continue;
    }
    const { runDir, record } = recordResult(opts, s, outcome, flight, Date.now() - t0);
    // Sandbox (and any seeded live credential copies) is no longer needed:
    // session files + tails are already persisted under evals/results/.
    cleanupSandbox(outcome.sandbox);
    records.push(record);
    if (outcome.status === "fail") failed++;
    if (outcome.status === "skip") skipped++;
    console.log(`${outcome.status.toUpperCase()} ${s.name} — ${outcome.reason} (${runDir})`);
  }
  writeSummary(opts, records);
  console.log(
    `\n${records.length - failed - skipped} passed, ${failed} failed, ${skipped} skipped. Results: ${opts.results}`,
  );
  if (failed > 0 || (opts.strict && skipped > 0)) process.exit(1);
}

main();
