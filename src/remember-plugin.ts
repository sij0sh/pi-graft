#!/usr/bin/env node
/**
 * Stateless `remember` Fact-Plugin for `pi-graft.v2` (v1 and legacy `pi-reel.v1`
 * upgraded on read) custom entries: `pi-graft-remember-plugin` (or `node dist/remember-plugin.js`), JSON
 * request on stdin, JSON result on stdout. Folds entries with the extension's
 * own `mergeGraftFields` (supersession, human-authority lock, caps), so the
 * mirror can never drift from `src/schema.ts`. `remember` stays blind to the
 * wire format; this file is the only adapter.
 */
import { readFileSync, realpathSync } from "node:fs";
import { resolve } from "node:path";
import { fileURLToPath } from "node:url";
import {
  type GraftEntry,
  isEntryCustomType,
  isSeedEntry,
  mergeGraftFields,
  type ReducedGraft,
  semanticOf,
  toGraftEntry,
} from "./schema.ts";

export const PROTOCOL_SCHEMA = 1;
const ROLE_RANK: Record<string, number> = { target: 0, dependency: 1, test: 2, reference: 3 };
const AGENT_STATE_PREFIXES = [".agents/", ".claude/", ".pi/", ".codex/", ".gemini/"];
const MAX_SIGNAL_PATHS = 16;
const MAX_SIGNAL_TOPICS = 12;

const DELTAS_COLUMNS = {
  recording_id: "TEXT",
  session: "TEXT",
  entry_id: "TEXT",
  coverage_start_id: "TEXT",
  coverage_end_id: "TEXT",
  has_human_turn: "INTEGER",
  git_head: "TEXT",
  producer_model: "TEXT",
  topics: "JSON",
  goal: "TEXT",
  next_step: "TEXT",
  timestamp: "TEXT",
  cite: "TEXT",
} as const;

const ITEMS_COLUMNS = {
  id: "TEXT",
  kind: "TEXT",
  status: "TEXT",
  authority: "TEXT",
  text: "TEXT",
  reason: "TEXT",
  paths: "JSON",
  session: "TEXT",
  git_head: "TEXT",
  timestamp: "TEXT",
  cite: "TEXT",
} as const;

export interface PluginEntryRow {
  recording_id?: string | null;
  session?: string | null;
  entry_id?: string | null;
  timestamp?: string | null;
  order?: number | null;
  custom_type?: string;
  payload?: unknown;
  cite?: string | null;
  ref?: unknown;
}

interface Provenance {
  session: string | null;
  git_head: string | null;
  timestamp: string | null;
  cite: string | null;
  ref: unknown;
}

const NO_PROVENANCE: Provenance = { session: null, git_head: null, timestamp: null, cite: null, ref: null };

/** Repo-relative path, or "" (outside the repo, agent state, or absolute with no known root). */
function cleanPath(raw: string, root: string | null): string {
  let cleaned = raw.trim().replace(/\\/g, "/");
  if (cleaned.startsWith("/") || /^[A-Za-z]:\//.test(cleaned)) {
    const base = root ? `${root.replace(/\\/g, "/").replace(/\/+$/, "")}/` : "";
    if (!base || !cleaned.startsWith(base)) return "";
    cleaned = cleaned.slice(base.length);
  }
  cleaned = cleaned.replace(/^(?:\.\/)+/, "");
  if (!cleaned || cleaned.startsWith("../") || AGENT_STATE_PREFIXES.some((p) => cleaned.startsWith(p))) return "";
  return cleaned.slice(0, 240);
}

/** Distance from the root session (S1 = 0), cycle-safe. */
function lineageDepth(session: string | null | undefined, parents: Record<string, string>): number {
  if (!session) return 0;
  let depth = 0;
  const seen = new Set([session]);
  let cur = parents[session];
  while (typeof cur === "string" && cur && !seen.has(cur) && depth < 32) {
    seen.add(cur);
    depth += 1;
    cur = parents[cur];
  }
  return depth;
}

type ValidRow = PluginEntryRow & { payload: GraftEntry };

/** Valid rows with v1 payloads upgraded to v2. */
function validRow(r: PluginEntryRow): ValidRow | undefined {
  if (!r || typeof r.custom_type !== "string" || !isEntryCustomType(r.custom_type)) return undefined;
  const payload = toGraftEntry(r.payload);
  // Splice seeds copy the parent ledger: re-ingesting would duplicate deltas
  // and overwrite every carried item's provenance with the synthetic seed.
  if (!payload || isSeedEntry(payload)) return undefined;
  return { ...r, payload };
}

export function reducePluginEntries(
  entries: readonly PluginEntryRow[],
  parentSessions: Record<string, string>,
  repoRoot: string | null = null,
) {
  const cleanPaths = (paths: readonly string[]): string[] =>
    Array.from(new Set(paths.map((p) => cleanPath(p, repoRoot)).filter(Boolean)));
  const valid = entries
    .map(validRow)
    .filter((r): r is ValidRow => Boolean(r))
    .sort((a, b) => {
      const d = lineageDepth(a.session, parentSessions) - lineageDepth(b.session, parentSessions);
      if (d !== 0) return d;
      const t = String(a.timestamp ?? "").localeCompare(String(b.timestamp ?? ""));
      return t !== 0 ? t : Number(a.order ?? 0) - Number(b.order ?? 0);
    });

  let acc: ReducedGraft | undefined;
  const deltaRows: Record<string, unknown>[] = [];
  // Latest mention wins (an item re-stated in a newer delta points at it).
  const prov = new Map<string, Provenance>();
  const humanDecisions = new Set<string>();
  const keyFiles = new Map<string, { role: string; idx: number }>();
  const topicCounts = new Map<string, { count: number; idx: number }>();
  let latest: Provenance = NO_PROVENANCE;

  valid.forEach((row, idx) => {
    const d = row.payload;
    const p: Provenance = {
      session: row.session ?? null,
      git_head: d.git_head,
      timestamp: row.timestamp ?? null,
      cite: row.cite ?? null,
      ref: row.ref ?? null,
    };
    latest = p;
    const topics = d.topics.map((t) => t.trim().toLowerCase()).filter(Boolean);

    deltaRows.push({
      recording_id: row.recording_id ?? null,
      session: p.session,
      entry_id: row.entry_id ?? null,
      coverage_start_id: d.coverage_start_id,
      coverage_end_id: d.coverage_end_id,
      has_human_turn: d.has_human_turn ? 1 : 0,
      git_head: d.git_head,
      producer_model: d.producer_model,
      topics,
      goal: d.continuation.goal.trim(),
      next_step: d.continuation.next_step.trim(),
      timestamp: p.timestamp,
      cite: p.cite,
    });

    // Single source of truth for supersession, human-authority lock, and caps.
    acc = mergeGraftFields(acc, semanticOf(d), d.has_human_turn);

    for (const dec of d.decisions) {
      prov.set(`decision:${dec.id}`, p);
      if (d.has_human_turn) humanDecisions.add(dec.id);
    }
    // A superseding decision also re-stamps its target's status change.
    for (const dec of d.decisions) if (dec.supersedes) prov.set(`decision:${dec.supersedes}`, p);
    for (const pit of d.pitfalls) {
      if (pit.id) prov.set(`pitfall:${pit.id}`, p);
      if (pit.supersedes) prov.set(`pitfall:${pit.supersedes}`, p);
      prov.set(`statement:${pit.statement}`, p);
    }
    // Invariants may land as invariants or (demoted) pitfalls: key by statement.
    for (const inv of d.invariants) prov.set(`statement:${inv.statement}`, p);
    for (const de of d.dead_ends) prov.set(`dead_end:${de.approach}::${de.reason}`, p);
    for (const kf of d.key_files) {
      const path = cleanPath(kf.path, repoRoot);
      if (path) keyFiles.set(path, { role: kf.role, idx });
    }
    for (const topic of topics) topicCounts.set(topic, { count: (topicCounts.get(topic)?.count ?? 0) + 1, idx });
  });

  const reduced = acc as ReducedGraft | undefined;
  const at = (key: string): Provenance => prov.get(key) ?? latest;
  const items = [
    ...(reduced?.invariants ?? []).map((x, i) => ({
      id: `I${i + 1}`,
      kind: "invariant",
      status: "active",
      authority: x.authority,
      text: x.statement,
      reason: null as string | null,
      paths: cleanPaths(x.paths),
      ...at(`statement:${x.statement}`),
    })),
    ...(reduced?.decisions ?? []).map((x) => ({
      id: x.id,
      kind: "decision",
      status: x.status as string,
      authority: humanDecisions.has(x.id) ? "human" : "assistant",
      text: x.statement,
      reason: (x.why ?? null) as string | null,
      paths: cleanPaths(x.paths),
      ...at(`decision:${x.id}`),
    })),
    ...(reduced?.pitfalls ?? []).map((x, i) => ({
      id: x.id ?? `P${i + 1}`,
      kind: "pitfall",
      status: (x.status ?? "active") as string,
      authority: "assistant",
      text: x.statement,
      reason: null as string | null,
      paths: cleanPaths(x.paths),
      ...(x.id && prov.has(`pitfall:${x.id}`) ? at(`pitfall:${x.id}`) : at(`statement:${x.statement}`)),
    })),
    ...(reduced?.dead_ends ?? []).map((x, i) => ({
      id: `X${i + 1}`,
      kind: "dead_end",
      status: "active",
      authority: "assistant",
      text: x.approach,
      reason: x.reason as string | null,
      paths: cleanPaths(x.paths),
      ...at(`dead_end:${x.approach}::${x.reason}`),
    })),
  ];

  const leads = [
    ...items.map((item) => ({
      category: item.kind === "dead_end" ? "pitfall" : item.kind,
      status: item.status,
      text: item.kind === "dead_end" && item.reason ? `Dead end: ${item.text} (${item.reason})` : item.text,
      paths: item.paths,
      cite: item.cite,
      ref: item.ref,
      session: item.session,
      timestamp: item.timestamp,
    })),
    ...(reduced?.rolling_state.open_issues ?? []).map((text) => ({
      category: "task",
      status: "active",
      text,
      paths: [] as string[],
      cite: latest.cite,
      ref: latest.ref,
      session: latest.session,
      timestamp: latest.timestamp,
    })),
  ];

  const paths = [...keyFiles.entries()]
    .sort(
      (a, b) =>
        (ROLE_RANK[a[1].role] ?? 4) - (ROLE_RANK[b[1].role] ?? 4) || b[1].idx - a[1].idx || a[0].localeCompare(b[0]),
    )
    .slice(0, MAX_SIGNAL_PATHS)
    .map(([path]) => path);
  const topics = [...topicCounts.entries()]
    .sort((a, b) => b[1].count - a[1].count || b[1].idx - a[1].idx || a[0].localeCompare(b[0]))
    .slice(0, MAX_SIGNAL_TOPICS)
    .map(([topic]) => topic);

  return {
    schema_version: PROTOCOL_SCHEMA,
    tables: {
      graft_deltas: { columns: DELTAS_COLUMNS, rows: deltaRows },
      graft_items: { columns: ITEMS_COLUMNS, rows: items.map(({ ref: _ref, ...row }) => row) },
    },
    leads,
    signals: { paths, topics },
  };
}

function main(): number {
  const raw = readFileSync(0, "utf8");
  let request: unknown;
  try {
    request = raw.trim() ? JSON.parse(raw) : {};
  } catch (error) {
    process.stderr.write(`invalid plugin request JSON: ${error instanceof Error ? error.message : String(error)}\n`);
    return 2;
  }
  const req = (request && typeof request === "object" ? request : {}) as Record<string, unknown>;
  if (req.schema_version !== PROTOCOL_SCHEMA) {
    process.stderr.write(`unsupported protocol schema_version: ${JSON.stringify(req.schema_version)}\n`);
    return 2;
  }
  const entries = req.entries ?? [];
  const parents = req.parent_sessions ?? {};
  if (!Array.isArray(entries) || !parents || typeof parents !== "object" || Array.isArray(parents)) {
    process.stderr.write("invalid plugin request: expected entries[] and parent_sessions{}\n");
    return 2;
  }
  const repo = req.repo as { root?: unknown } | null | undefined;
  const root = typeof repo === "object" && repo && typeof repo.root === "string" ? repo.root : null;
  process.stdout.write(
    `${JSON.stringify(reducePluginEntries(entries as PluginEntryRow[], parents as Record<string, string>, root))}\n`,
  );
  return 0;
}

// realpath: npm `bin` shims may invoke this file through a symlink.
const invokedAsScript =
  process.argv[1] &&
  (() => {
    try {
      return realpathSync(resolve(process.argv[1]!)) === realpathSync(fileURLToPath(import.meta.url));
    } catch {
      return resolve(process.argv[1]!) === fileURLToPath(import.meta.url);
    }
  })();
if (invokedAsScript) process.exitCode = main();
