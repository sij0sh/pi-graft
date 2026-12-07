#!/usr/bin/env node
/**
 * Validates closed-schema external context, constraints, and credential inventories
 * plus env-var closure across src/ and evals/. Zero external dependencies.
 */
import { existsSync, readdirSync, readFileSync, statSync } from "node:fs";
import { dirname, posix, relative, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const TODAY = new Date().toISOString().slice(0, 10);
const ISO_DATE = /^\d{4}-\d{2}-\d{2}$/;
const UNANSWERED = /^<.*>$/;

const SYS_REQUIRED = ["kind", "purpose", "owner", "protocol", "failure_mode", "blast_radius", "reviewed"];
const SYS_KEYS = new Set([...SYS_REQUIRED, "hosts", "sdks", "env_vars", "credentials", "contract_path", "rate_limit", "sla"]);
const SYS_KINDS = new Set(["api", "database", "queue", "saas", "host", "storage"]);
const SYS_FAILURES = new Set(["fail-open", "fail-closed", "degraded-cache", "retry-queue"]);

const CON_REQUIRED = ["category", "owner", "applies_to", "rule", "verify"];
const CON_KEYS = new Set([...CON_REQUIRED, "review_by", "permanent", "justification", "invariants"]);
const CON_CATEGORIES = new Set(["regulatory", "cost", "operational", "security", "product"]);

const CRED_REQUIRED = ["purpose", "owner", "storage", "scopes", "verify"];
const CRED_KEYS = new Set([...CRED_REQUIRED, "consumers", "rotation", "reviewed", "expires_at", "permanent", "justification"]);
const CRED_STORAGE = new Set(["env", "ci-secret", "secret-manager", "sops", "file"]);
const CRED_CADENCE = /^(none|\d+[dwmy])$/;

const BUILTIN_ENVS = new Set(["NODE_ENV", "PATH", "HOME", "USER", "PWD", "CI", "TZ", "LANG", "DEBUG", "PORT"]);
const SKIP_DIRS = new Set([".git", "node_modules", ".agents", "results", "dist", "build"]);
const SOURCE_EXTS = new Set([".ts", ".tsx", ".js", ".jsx", ".mjs", ".cjs", ".py"]);

function parseFlatYaml(absPath) {
  const lines = readFileSync(absPath, "utf8").split(/\r?\n/);
  const entries = {};
  let current = null;
  for (const raw of lines) {
    const line = raw.split(" #", 1)[0].trimEnd();
    if (!line.trim() || line.trimStart().startsWith("#")) continue;
    if (!line.startsWith(" ") && !line.startsWith("\t")) {
      current = line.replace(/:$/, "").trim();
      entries[current] ??= {};
      continue;
    }
    const idx = line.indexOf(":");
    if (idx === -1 || !current) continue;
    const key = line.slice(0, idx).trim();
    const val = line.slice(idx + 1).trim();
    entries[current][key] ??= [];
    entries[current][key].push(val);
  }
  return entries;
}

function firstVal(fields, key) {
  const rows = fields[key];
  return rows && rows.length > 0 ? rows[0].replace(/^["']|["']$/g, "").trim() : "";
}

function parseList(raw) {
  let text = (raw ?? "").trim();
  if (text.startsWith("[") && text.endsWith("]")) text = text.slice(1, -1);
  return text
    .split(",")
    .map((s) => s.trim().replace(/^["']|["']$/g, ""))
    .filter(Boolean);
}

function walkFiles(dirRel = ".") {
  const absDir = resolve(ROOT, dirRel);
  const out = [];
  for (const entry of readdirSync(absDir)) {
    if (SKIP_DIRS.has(entry)) continue;
    const abs = resolve(absDir, entry);
    const rel = posix.normalize(relative(ROOT, abs).replaceAll("\\", "/"));
    if (statSync(abs).isDirectory()) {
      out.push(...walkFiles(rel));
    } else {
      out.push(rel);
    }
  }
  return out;
}

function globToRegex(glob) {
  const esc = glob
    .replace(/[.+^${}()|[\]\\]/g, "\\$&")
    .replace(/\*\*/g, "::DOUBLE::")
    .replace(/\*/g, "[^/]*")
    .replace(/::DOUBLE::/g, ".*");
  return new RegExp(`^${esc}$`);
}

function main() {
  const errors = [];
  const credPath = resolve(ROOT, ".agents/credentials.yaml");
  const sysPath = resolve(ROOT, ".agents/system-context.yaml");
  const conPath = resolve(ROOT, ".agents/constraints.yaml");

  for (const p of [credPath, sysPath, conPath]) {
    if (!existsSync(p)) errors.push(`missing required inventory: ${relative(ROOT, p)}`);
  }
  if (errors.length > 0) {
    errors.forEach((e) => console.error(`CONTEXT ERROR: ${e}`));
    process.exit(1);
  }

  const creds = parseFlatYaml(credPath);
  const knownCreds = new Set(Object.keys(creds));
  if (knownCreds.size === 0) errors.push("credentials.yaml lists no credentials");
  for (const [name, fields] of Object.entries(creds)) {
    for (const k of Object.keys(fields)) {
      if (!CRED_KEYS.has(k)) errors.push(`credentials.yaml ${name}: unknown key '${k}'`);
    }
    for (const req of CRED_REQUIRED) {
      const v = firstVal(fields, req);
      if (!v || UNANSWERED.test(v)) errors.push(`credentials.yaml ${name}: missing or placeholder '${req}'`);
    }
    const storage = firstVal(fields, "storage");
    if (storage && !CRED_STORAGE.has(storage)) errors.push(`credentials.yaml ${name}: invalid storage '${storage}'`);
    const rotation = firstVal(fields, "rotation");
    if (rotation && !CRED_CADENCE.test(rotation)) errors.push(`credentials.yaml ${name}: invalid rotation '${rotation}'`);
    const exp = firstVal(fields, "expires_at");
    if (exp && (!ISO_DATE.test(exp) || exp < TODAY)) errors.push(`credentials.yaml ${name}: invalid or expired expires_at '${exp}'`);
  }

  const systems = parseFlatYaml(sysPath);
  const declaredEnvs = new Set([...BUILTIN_ENVS, ...knownCreds]);
  if (Object.keys(systems).length === 0) errors.push("system-context.yaml lists no systems");
  for (const [name, fields] of Object.entries(systems)) {
    for (const k of Object.keys(fields)) {
      if (!SYS_KEYS.has(k)) errors.push(`system-context.yaml ${name}: unknown key '${k}'`);
    }
    for (const req of SYS_REQUIRED) {
      const v = firstVal(fields, req);
      if (!v || UNANSWERED.test(v)) errors.push(`system-context.yaml ${name}: missing or placeholder '${req}'`);
    }
    const kind = firstVal(fields, "kind");
    if (kind && !SYS_KINDS.has(kind)) errors.push(`system-context.yaml ${name}: invalid kind '${kind}'`);
    const failure = firstVal(fields, "failure_mode");
    if (failure && !SYS_FAILURES.has(failure)) errors.push(`system-context.yaml ${name}: invalid failure_mode '${failure}'`);
    const reviewed = firstVal(fields, "reviewed");
    if (reviewed && !ISO_DATE.test(reviewed)) errors.push(`system-context.yaml ${name}: invalid reviewed '${reviewed}'`);
    const contract = firstVal(fields, "contract_path");
    if (contract && !existsSync(resolve(ROOT, contract))) errors.push(`system-context.yaml ${name}: missing contract_path '${contract}'`);
    for (const c of parseList(firstVal(fields, "credentials"))) {
      declaredEnvs.add(c);
      if (!knownCreds.has(c)) errors.push(`system-context.yaml ${name}: credential '${c}' absent from credentials.yaml`);
    }
    for (const ev of parseList(firstVal(fields, "env_vars"))) declaredEnvs.add(ev);
  }

  const repoFiles = walkFiles(".");
  const constraints = parseFlatYaml(conPath);
  if (Object.keys(constraints).length === 0) errors.push("constraints.yaml lists no rules");
  for (const [cid, fields] of Object.entries(constraints)) {
    for (const k of Object.keys(fields)) {
      if (!CON_KEYS.has(k)) errors.push(`constraints.yaml ${cid}: unknown key '${k}'`);
    }
    for (const req of CON_REQUIRED) {
      const v = firstVal(fields, req);
      if (!v || UNANSWERED.test(v)) errors.push(`constraints.yaml ${cid}: missing or placeholder '${req}'`);
    }
    const cat = firstVal(fields, "category");
    if (cat && !CON_CATEGORIES.has(cat)) errors.push(`constraints.yaml ${cid}: invalid category '${cat}'`);
    const perm = firstVal(fields, "permanent").toLowerCase() === "true";
    const reviewBy = firstVal(fields, "review_by");
    if (perm) {
      if (!firstVal(fields, "justification")) errors.push(`constraints.yaml ${cid}: permanent requires justification`);
    } else if (!ISO_DATE.test(reviewBy) || reviewBy < TODAY) {
      errors.push(`constraints.yaml ${cid}: invalid or expired review_by '${reviewBy}'`);
    }
    const globs = parseList(firstVal(fields, "applies_to")).map(globToRegex);
    if (globs.length > 0 && !repoFiles.some((f) => globs.some((re) => re.test(f)))) {
      errors.push(`constraints.yaml ${cid}: applies_to matches no repo files`);
    }
  }

  const envRefRe = new RegExp("(?:process|import\\.meta)\\.env\\.([A-Z][A-Z0-9_]{2,})\\b", "g");
  for (const rel of repoFiles) {
    if (!SOURCE_EXTS.has(posix.extname(rel)) || rel.startsWith("test/")) continue;
    const text = readFileSync(resolve(ROOT, rel), "utf8");
    for (const match of text.matchAll(envRefRe)) {
      if (!declaredEnvs.has(match[1])) {
        errors.push(`undeclared env var ${match[1]} in ${rel}`);
      }
    }
  }

  if (errors.length > 0) {
    for (const err of errors) console.error(`CONTEXT ERROR: ${err}`);
    process.exit(1);
  }
  console.log(
    `context ok (${Object.keys(systems).length} systems, ${Object.keys(constraints).length} constraints, ${knownCreds.size} credentials)`,
  );
}

main();
