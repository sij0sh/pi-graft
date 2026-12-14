#!/usr/bin/env node
/**
 * Enforces pi-graft module boundaries across src/, test/, and evals/.
 * Zero external dependencies so it runs directly under Node >=22.19.
 */
import { existsSync, readdirSync, readFileSync, statSync } from "node:fs";
import { dirname, posix, relative, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const SOURCE_DIRS = ["src", "test", "evals"];
const CODE_EXTS = new Set([".ts", ".tsx", ".js", ".jsx", ".mjs", ".cjs"]);
const SKIP_DIRS = new Set(["node_modules", ".git", "results"]);
const RETCON_PKGS = ["retcon", "@retcon/core"];

const LEAF_PIPELINE = [
  "src/index.ts",
  "src/extract.ts",
  "src/assemble.ts",
  "src/compact.ts",
  "src/switch.ts",
  "src/guards.ts",
  "src/render.ts",
  "src/remember.ts",
  "src/lineage.ts",
  "src/pi-session.ts",
  "src/slices.ts",
  "src/splice.ts",
  "src/commands.ts",
  "src/worker.ts",
  "src/worker-job.ts",
  "src/remember-plugin.ts",
  "src/record.ts",
  "src/builder.ts",
  "src/builder-history.ts",
  "src/native-summary.ts",
];

const BOUNDARY_RULES = [
  {
    id: "INV-GRAFT-005",
    fromPrefix: "src/schema.ts",
    forbidPkg: RETCON_PKGS,
    forbidPrefixes: [
      "src/index.ts",
      "src/extract.ts",
      "src/assemble.ts",
      "src/compact.ts",
      "src/switch.ts",
      "src/guards.ts",
      "src/render.ts",
      "src/remember.ts",
      "src/lineage.ts",
      "src/pi-session.ts",
      "src/slices.ts",
      "src/splice.ts",
      "src/commands.ts",
      "src/worker.ts",
      "src/worker-job.ts",
      "src/remember-plugin.ts",
      "src/record.ts",
      "src/builder.ts",
      "src/builder-history.ts",
      "src/native-summary.ts",
    ],
    message: "leaf modules (schema, config, normalize, git) must not import retcon or pipeline modules",
  },
  {
    id: "INV-GRAFT-005",
    fromPrefix: "src/config.ts",
    forbidPkg: RETCON_PKGS,
    forbidPrefixes: [
      "src/index.ts",
      "src/extract.ts",
      "src/assemble.ts",
      "src/compact.ts",
      "src/switch.ts",
      "src/guards.ts",
      "src/render.ts",
      "src/remember.ts",
      "src/lineage.ts",
      "src/pi-session.ts",
      "src/slices.ts",
      "src/splice.ts",
      "src/commands.ts",
      "src/worker.ts",
      "src/worker-job.ts",
      "src/remember-plugin.ts",
      "src/record.ts",
      "src/builder.ts",
      "src/builder-history.ts",
      "src/native-summary.ts",
    ],
    message: "leaf modules (schema, config, normalize, git) must not import retcon or pipeline modules",
  },
  {
    id: "INV-GRAFT-005",
    fromPrefix: "src/normalize.ts",
    forbidPkg: RETCON_PKGS,
    forbidPrefixes: [
      "src/index.ts",
      "src/extract.ts",
      "src/assemble.ts",
      "src/compact.ts",
      "src/switch.ts",
      "src/guards.ts",
      "src/render.ts",
      "src/remember.ts",
      "src/lineage.ts",
      "src/pi-session.ts",
      "src/slices.ts",
      "src/splice.ts",
      "src/commands.ts",
      "src/worker.ts",
      "src/worker-job.ts",
      "src/remember-plugin.ts",
      "src/record.ts",
      "src/builder.ts",
      "src/builder-history.ts",
      "src/native-summary.ts",
    ],
    message: "leaf modules (schema, config, normalize, git) must not import retcon or pipeline modules",
  },
  {
    id: "INV-GRAFT-005",
    fromPrefix: "src/git.ts",
    forbidPkg: RETCON_PKGS,
    forbidPrefixes: [
      "src/index.ts",
      "src/extract.ts",
      "src/assemble.ts",
      "src/compact.ts",
      "src/switch.ts",
      "src/guards.ts",
      "src/render.ts",
      "src/remember.ts",
      "src/lineage.ts",
      "src/pi-session.ts",
      "src/slices.ts",
      "src/splice.ts",
      "src/commands.ts",
      "src/worker.ts",
      "src/worker-job.ts",
      "src/remember-plugin.ts",
      "src/record.ts",
      "src/builder.ts",
      "src/builder-history.ts",
      "src/native-summary.ts",
    ],
    message: "leaf modules (schema, config, normalize, git) must not import retcon or pipeline modules",
  },
  {
    id: "INV-GRAFT-005",
    fromPrefix: "src/schema-types.ts",
    forbidPkg: RETCON_PKGS,
    forbidPrefixes: LEAF_PIPELINE,
    message: "leaf modules (schema, config, normalize, git) must not import retcon or pipeline modules",
  },
  {
    id: "INV-GRAFT-005",
    fromPrefix: "src/schema-parse.ts",
    forbidPkg: RETCON_PKGS,
    forbidPrefixes: LEAF_PIPELINE,
    message: "leaf modules (schema, config, normalize, git) must not import retcon or pipeline modules",
  },
  {
    id: "INV-GRAFT-005",
    fromPrefix: "src/schema-merge.ts",
    forbidPkg: RETCON_PKGS,
    forbidPrefixes: LEAF_PIPELINE,
    message: "leaf modules (schema, config, normalize, git) must not import retcon or pipeline modules",
  },
  {
    id: "INV-GRAFT-005",
    fromPrefix: "src/schema-clean.ts",
    forbidPkg: RETCON_PKGS,
    forbidPrefixes: LEAF_PIPELINE,
    message: "leaf modules (schema, config, normalize, git) must not import retcon or pipeline modules",
  },
  {
    id: "INV-GRAFT-005",
    fromPrefix: "src/schema-refs.ts",
    forbidPkg: RETCON_PKGS,
    forbidPrefixes: LEAF_PIPELINE,
    message: "leaf modules (schema, config, normalize, git) must not import retcon or pipeline modules",
  },
  {
    id: "INV-GRAFT-005",
    fromPrefix: "src/pitfalls.ts",
    forbidPkg: RETCON_PKGS,
    forbidPrefixes: LEAF_PIPELINE,
    message: "leaf modules (schema, config, normalize, git) must not import retcon or pipeline modules",
  },
  {
    id: "INV-GRAFT-005",
    fromPrefix: "src/config-env.ts",
    forbidPkg: RETCON_PKGS,
    forbidPrefixes: LEAF_PIPELINE,
    message: "leaf modules (schema, config, normalize, git) must not import retcon or pipeline modules",
  },
  {
    id: "INV-GRAFT-006",
    fromPrefix: "src/extract.ts",
    forbidPkg: RETCON_PKGS,
    forbidPrefixes: ["src/assemble.ts", "src/compact.ts"],
    message: "src/extract.ts must stay retcon-free: extraction runs on the unmodified live prefix, before compile",
  },
  {
    id: "INV-GRAFT-007",
    fromPrefix: "src/sidecar.ts",
    forbidPkg: RETCON_PKGS,
    forbidPrefixes: [
      "src/index.ts",
      "src/extract.ts",
      "src/assemble.ts",
      "src/compact.ts",
      "src/splice.ts",
      "src/commands.ts",
      "src/lineage.ts",
      "src/pi-session.ts",
      "src/worker.ts",
      "src/worker-job.ts",
      "src/spawn.ts",
    ],
    message: "src/sidecar.ts is a leaf (schema only): lineage and the worker both read it",
  },
  {
    id: "INV-GRAFT-007",
    fromPrefix: "src/spawn.ts",
    forbidPkg: RETCON_PKGS,
    forbidPrefixes: [
      "src/index.ts",
      "src/extract.ts",
      "src/assemble.ts",
      "src/compact.ts",
      "src/splice.ts",
      "src/commands.ts",
      "src/lineage.ts",
      "src/pi-session.ts",
      "src/worker.ts",
      "src/worker-job.ts",
    ],
    message: "src/spawn.ts only freezes + launches jobs; it never imports the pipeline or the worker",
  },
  {
    id: "INV-GRAFT-007",
    fromPrefix: "src/worker.ts",
    forbidPkg: [...RETCON_PKGS, "@earendil-works/pi-coding-agent", "@earendil-works/pi-ai"],
    forbidPrefixes: ["src/index.ts"],
    message: "src/worker.ts bootstrap: node: imports only until its resolve hook is registered",
  },
  {
    id: "INV-GRAFT-007",
    fromPrefix: "src/worker-job.ts",
    forbidPkg: [],
    forbidPrefixes: [
      "src/index.ts",
      "src/splice.ts",
      "src/commands.ts",
      "src/switch.ts",
      "src/compact.ts",
      "src/record.ts",
    ],
    message: "src/worker-job.ts runs without a live session: no ExtensionContext-bound modules",
  },
  {
    id: "INV-GRAFT-005",
    fromPrefix: "src/pi-session.ts",
    forbidPkg: ["@earendil-works/pi-coding-agent", "@earendil-works/pi-ai"],
    forbidPrefixes: ["src/"],
    message: "src/pi-session.ts is a pure Pi JSONL reader: node: + retcon types only, no pi-graft modules",
  },
  {
    id: "INV-GRAFT-005",
    fromPrefix: "src/remember-plugin.ts",
    forbidPkg: [...RETCON_PKGS, "@earendil-works/pi-coding-agent", "@earendil-works/pi-ai"],
    forbidPrefixes: [
      "src/index.ts",
      "src/extract.ts",
      "src/assemble.ts",
      "src/compact.ts",
      "src/switch.ts",
      "src/guards.ts",
      "src/render.ts",
      "src/remember.ts",
      "src/lineage.ts",
      "src/pi-session.ts",
      "src/slices.ts",
      "src/splice.ts",
      "src/commands.ts",
      "src/worker.ts",
      "src/worker-job.ts",
      "src/sidecar.ts",
      "src/spawn.ts",
    ],
    message: "src/remember-plugin.ts is a standalone subprocess: node: + src/schema.ts only",
  },
  {
    id: "INV-GRAFT-002",
    fromPrefix: "evals/",
    forbidPkg: [],
    forbidPrefixes: ["src/", "test/"],
    message: "evals/ must stay disconnected from src/ and test/",
  },
  {
    id: "INV-GRAFT-002",
    fromPrefix: "src/",
    forbidPkg: [],
    forbidPrefixes: ["evals/", "test/"],
    message: "src/ must never import evals/ or test/",
  },
  {
    id: "INV-GRAFT-002",
    fromPrefix: "test/",
    forbidPkg: [],
    forbidPrefixes: ["evals/"],
    message: "test/ must never import evals/",
  },
];

function walkCodeFiles(dirRel) {
  const absDir = resolve(ROOT, dirRel);
  if (!existsSync(absDir)) return [];
  const files = [];
  for (const entry of readdirSync(absDir)) {
    if (SKIP_DIRS.has(entry)) continue;
    const abs = resolve(absDir, entry);
    const rel = posix.normalize(relative(ROOT, abs).replaceAll("\\", "/"));
    if (statSync(abs).isDirectory()) {
      files.push(...walkCodeFiles(rel));
    } else if (CODE_EXTS.has(posix.extname(entry))) {
      files.push(rel);
    }
  }
  return files;
}

function stripComments(source) {
  return source.replace(/\/\*[\s\S]*?\*\//g, "").replace(/^\s*\/\/.*$/gm, "");
}

function extractSpecifiers(source) {
  const clean = stripComments(source);
  const specs = [];
  const patterns = [
    /\b(?:import|export)\s+(?:type\s+)?(?:[^"'`]*?\s+from\s+)?["']([^"']+)["']/g,
    /\bimport\s*\(\s*["']([^"']+)["']\s*\)/g,
    /\brequire\s*\(\s*["']([^"']+)["']\s*\)/g,
  ];
  for (const re of patterns) {
    for (const match of clean.matchAll(re)) {
      specs.push(match[1]);
    }
  }
  return specs;
}

function resolveImportTarget(fromFile, spec) {
  if (!spec.startsWith(".")) return { pkg: spec, resolved: null };
  const joined = posix.normalize(posix.join(posix.dirname(fromFile), spec));
  return { pkg: null, resolved: joined };
}

export function checkBoundaries() {
  const violations = [];
  const files = SOURCE_DIRS.flatMap(walkCodeFiles);

  for (const file of files) {
    const activeRules = BOUNDARY_RULES.filter((r) => file.startsWith(r.fromPrefix));
    if (activeRules.length === 0) continue;
    const content = readFileSync(resolve(ROOT, file), "utf8");
    for (const spec of extractSpecifiers(content)) {
      const target = resolveImportTarget(file, spec);
      for (const rule of activeRules) {
        if (target.pkg && rule.forbidPkg.some((pkg) => target.pkg === pkg || target.pkg.startsWith(`${pkg}/`))) {
          violations.push(`${rule.id} ${file} -> ${spec}: ${rule.message}`);
        }
        if (
          target.resolved &&
          rule.forbidPrefixes.some((prefix) => target.resolved.startsWith(prefix) || `${target.resolved}/` === prefix)
        ) {
          violations.push(`${rule.id} ${file} -> ${target.resolved}: ${rule.message}`);
        }
      }
    }
  }

  return { filesChecked: files.length, violations };
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const { filesChecked, violations } = checkBoundaries();
  if (violations.length > 0) {
    for (const v of violations) console.error(`BOUNDARY VIOLATION: ${v}`);
    process.exit(1);
  }
  console.log(`boundaries ok (${filesChecked} files checked, 0 violations)`);
}
