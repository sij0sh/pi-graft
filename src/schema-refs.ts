import { cleanRefs, mergeRefs } from "./schema-clean.ts";
import { type GraftDeltaFields, isRecord, type VerificationItem } from "./schema-types.ts";

// ---------------------------------------------------------------- evidence refs

export interface RefTarget {
  entryId: string;
  role: string;
}

export type RefIndex = ReadonlyMap<string, RefTarget>;
export type RefIndexRows = Array<[key: string, entryId: string, role: string]>;

/**
 * Indexes entry ids, plus tool call ids (the model sees those on the wire,
 * entry ids it does not) mapped onto their toolResult entry.
 */
export function buildRefIndex(
  entries: Iterable<{ id: string; type: string; message?: unknown }>,
): Map<string, RefTarget> {
  const index = new Map<string, RefTarget>();
  for (const e of entries) {
    if (!e?.id) continue;
    const msg = e.type === "message" && isRecord(e.message) ? e.message : undefined;
    const role = typeof msg?.role === "string" ? msg.role : e.type;
    index.set(e.id, { entryId: e.id, role });
    if (msg?.role === "toolResult" && typeof msg.toolCallId === "string" && msg.toolCallId) {
      index.set(msg.toolCallId, { entryId: e.id, role: "toolResult" });
    }
  }
  return index;
}

export function refIndexToRows(index: RefIndex): RefIndexRows {
  return [...index].map(([k, v]) => [k, v.entryId, v.role]);
}

export function refIndexFromRows(rows: unknown): Map<string, RefTarget> | undefined {
  if (!Array.isArray(rows)) return undefined;
  const index = new Map<string, RefTarget>();
  for (const row of rows) {
    if (!Array.isArray(row) || typeof row[0] !== "string" || typeof row[1] !== "string" || typeof row[2] !== "string")
      continue;
    index.set(row[0], { entryId: row[1], role: row[2] });
  }
  return index;
}

const EVIDENCE_ROLES = new Set(["toolResult", "bashExecution"]);

export interface RefRuleReport {
  rejected: number;
  downgraded: number;
}

/**
 * Code-side evidence rules (no LLM):
 *  - any ref unknown to `index` rejects its item; known refs canonicalize to entry ids;
 *  - `verified` needs ≥1 ref onto a toolResult entry, else `unverified`.
 * Without an index refs cannot be checked: they are kept as given and every
 * `verified` claim is downgraded.
 */
export function applyRefRules(
  delta: GraftDeltaFields,
  index: RefIndex | undefined,
): { delta: GraftDeltaFields; report: RefRuleReport } {
  const report: RefRuleReport = { rejected: 0, downgraded: 0 };
  const resolve = (refs: readonly string[] | undefined): { ok: boolean; refs: string[]; evidence: boolean } => {
    const list = refs ?? [];
    if (!index) return { ok: true, refs: [...list], evidence: false };
    const out: string[] = [];
    let evidence = false;
    for (const ref of list) {
      const target = index.get(ref);
      if (!target) return { ok: false, refs: [], evidence: false };
      if (!out.includes(target.entryId)) out.push(target.entryId);
      if (EVIDENCE_ROLES.has(target.role)) evidence = true;
    }
    return { ok: true, refs: out, evidence };
  };
  const keep = <T>(items: readonly T[], get: (t: T) => string[] | undefined, set: (t: T, refs: string[]) => T): T[] => {
    const out: T[] = [];
    for (const item of items) {
      const r = resolve(get(item));
      if (!r.ok) {
        report.rejected += 1;
        continue;
      }
      out.push(get(item) === undefined ? item : set(item, r.refs));
    }
    return out;
  };
  const withRefs = <T extends { evidence_refs?: string[] }>(t: T, refs: string[]): T => ({ ...t, evidence_refs: refs });

  const verification: VerificationItem[] = [];
  for (const item of delta.verification) {
    const r = resolve(item.refs);
    if (!r.ok) {
      report.rejected += 1;
      continue;
    }
    let status = item.status;
    if (status === "verified" && !r.evidence) {
      status = "unverified";
      report.downgraded += 1;
    }
    verification.push({ ...item, status, refs: r.refs });
  }

  return {
    report,
    delta: {
      ...delta,
      decisions: keep(delta.decisions, (d) => d.evidence_refs, withRefs),
      pitfalls: keep(delta.pitfalls, (p) => p.evidence_refs, withRefs),
      invariants: keep(delta.invariants, (i) => i.evidence_refs, withRefs),
      dead_ends: keep(delta.dead_ends, (d) => d.evidence_refs, withRefs),
      critical_context: keep(
        delta.critical_context,
        (c) => c.refs,
        (c, refs) => ({ ...c, refs }),
      ),
      modified_files: keep(
        delta.modified_files,
        (m) => m.refs,
        (m, refs) => ({ ...m, refs }),
      ),
      verification,
    },
  };
}
