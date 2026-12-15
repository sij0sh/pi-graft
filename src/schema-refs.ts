import { type CriticalToolCall, type GraftDeltaFields, isRecord, type VerificationItem } from "./schema-types.ts";

// ---------------------------------------------------------------- evidence refs

export interface RefTarget {
  entryId: string;
  role: string;
}

export type RefIndex = ReadonlyMap<string, RefTarget>;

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

const EVIDENCE_ROLES = new Set(["toolResult", "bashExecution"]);

export interface RefRuleReport {
  rejected: number;
  downgraded: number;
}

/**
 * Code-side evidence rules (no LLM):
 *  - any ref unknown to `index` is stripped from semantic items (counting toward `rejected`)
 *    and known refs canonicalize to entry ids;
 *  - `critical_tool_calls` still drops any item whose ref cannot resolve to a toolResult/bashExecution;
 *  - `verified` needs ≥1 ref onto a toolResult entry, else `unverified`.
 * Without an index refs cannot be checked: they are kept as given and every
 * `verified` claim is downgraded.
 */
export function applyRefRules(
  delta: GraftDeltaFields,
  index: RefIndex | undefined,
): { delta: GraftDeltaFields; report: RefRuleReport } {
  const report: RefRuleReport = { rejected: 0, downgraded: 0 };
  const resolve = (
    refs: readonly string[] | undefined,
  ): { refs: string[]; rejectedCount: number; evidence: boolean } => {
    const list = refs ?? [];
    if (!index) return { refs: [...list], rejectedCount: 0, evidence: false };
    const out: string[] = [];
    let rejectedCount = 0;
    let evidence = false;
    for (const ref of list) {
      const target = index.get(ref);
      if (!target) {
        rejectedCount += 1;
        continue;
      }
      if (!out.includes(target.entryId)) out.push(target.entryId);
      if (EVIDENCE_ROLES.has(target.role)) evidence = true;
    }
    return { refs: out, rejectedCount, evidence };
  };
  const keep = <T>(items: readonly T[], get: (t: T) => string[] | undefined, set: (t: T, refs: string[]) => T): T[] => {
    const out: T[] = [];
    for (const item of items) {
      const r = resolve(get(item));
      report.rejected += r.rejectedCount;
      out.push(get(item) === undefined ? item : set(item, r.refs));
    }
    return out;
  };
  const withRefs = <T extends { evidence_refs?: string[] }>(t: T, refs: string[]): T => ({ ...t, evidence_refs: refs });

  const verification: VerificationItem[] = [];
  for (const item of delta.verification) {
    const r = resolve(item.refs);
    report.rejected += r.rejectedCount;
    let status = item.status;
    if (status === "verified" && !r.evidence) {
      status = "unverified";
      report.downgraded += 1;
    }
    verification.push({ ...item, status, refs: r.refs });
  }

  const critical_tool_calls: CriticalToolCall[] = [];
  const seenToolRefs = new Set<string>();
  for (const item of delta.critical_tool_calls) {
    const r = resolve([item.ref]);
    if (r.rejectedCount > 0 || (index && !r.evidence) || !r.refs[0]) {
      report.rejected += 1;
      continue;
    }
    if (seenToolRefs.has(r.refs[0])) continue;
    seenToolRefs.add(r.refs[0]);
    critical_tool_calls.push({ ref: r.refs[0], why: item.why });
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
      critical_tool_calls,
    },
  };
}
