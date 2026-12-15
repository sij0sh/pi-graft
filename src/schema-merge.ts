import { type LedgerPitfall, MAX_PITFALLS, mergeFreshPitfalls, mergePitfalls } from "./pitfalls.ts";
import { cleanPaths, cleanStringList, mergeRefs } from "./schema-clean.ts";
import { applyRefRules, type RefIndex, type RefRuleReport } from "./schema-refs.ts";
import {
  type CriticalContextItem,
  emptyReduced,
  type GraftDeltaFields,
  type GraftEntry,
  isSeedEntry,
  type LedgerDeadEnd,
  type LedgerDecision,
  type LedgerInvariant,
  type LedgerKeyFile,
  MAX_CRITICAL_CONTEXT,
  MAX_CRITICAL_TOOL_CALLS,
  MAX_DEAD_ENDS,
  MAX_DECISIONS,
  MAX_INVARIANTS,
  MAX_KEY_FILES,
  MAX_MODIFIED_FILES,
  MAX_ROLLING_ITEMS,
  MAX_TOPICS,
  MAX_VERIFICATION,
  type ModifiedFile,
  type ReducedGraft,
  semanticOf,
  type VerificationItem,
} from "./schema-types.ts";

function cleanAuthority(inv: LedgerInvariant, hasHumanTurn: boolean): "human" | "assistant" {
  return inv.authority === "human" || inv.authority === "assistant"
    ? inv.authority
    : hasHumanTurn
      ? "human"
      : "assistant";
}

function mergeCritical(
  prev: readonly CriticalContextItem[],
  next: readonly CriticalContextItem[],
): CriticalContextItem[] {
  const byText = new Map<string, CriticalContextItem>();
  for (const item of [...prev, ...next]) {
    const existing = byText.get(item.text);
    if (existing) {
      existing.refs = mergeRefs(existing.refs, item.refs);
      continue;
    }
    byText.set(item.text, { text: item.text, refs: [...item.refs] });
  }
  return [...byText.values()].slice(-MAX_CRITICAL_CONTEXT);
}

function mergeModified(prev: readonly ModifiedFile[], next: readonly ModifiedFile[]): ModifiedFile[] {
  const byPath = new Map<string, ModifiedFile>();
  for (const item of [...prev, ...next]) {
    const existing = byPath.get(item.path);
    if (existing) byPath.delete(item.path);
    byPath.set(item.path, {
      path: item.path,
      change: item.change || existing?.change || "",
      refs: mergeRefs(existing?.refs, item.refs),
    });
  }
  return [...byPath.values()].slice(-MAX_MODIFIED_FILES);
}

function mergeVerification(prev: readonly VerificationItem[], next: readonly VerificationItem[]): VerificationItem[] {
  const keyOf = (v: VerificationItem): string => v.command || v.text;
  const byKey = new Map<string, VerificationItem>();
  for (const item of [...prev, ...next]) {
    byKey.delete(keyOf(item));
    byKey.set(keyOf(item), { ...item, refs: [...item.refs] });
  }
  return [...byKey.values()].slice(-MAX_VERIFICATION);
}

function nextDecisionId(ids: Iterable<string>): string {
  let max = 0;
  for (const id of ids) {
    const m = /^D(\d+)$/.exec(id);
    if (m) max = Math.max(max, Number(m[1]));
  }
  return `D${max + 1}`;
}

/**
 * Deterministically merges a delta onto previous state, preserving prior
 * verbatim statements so multi-hook runs never suffer paraphrasing drift.
 * Decision ids are stable: a delta reusing an id for a different active
 * statement gets a fresh id. Human-authority lock: a newly proposed
 * invariant on a delta without a human user turn is downgraded to a pitfall.
 */
export function mergeGraftFields(
  previous: ReducedGraft | undefined,
  delta: GraftDeltaFields,
  hasHumanTurn: boolean,
): ReducedGraft {
  const continuation = delta.continuation;
  if (!previous) {
    const human: LedgerInvariant[] = [];
    const asst: LedgerInvariant[] = [];
    const demoted: LedgerPitfall[] = [];
    for (const inv of delta.invariants) {
      const authority = cleanAuthority(inv, hasHumanTurn);
      const normalized = { ...inv, authority };
      if (authority === "human") human.push(normalized);
      else if (!hasHumanTurn) demoted.push({ id: "", statement: inv.statement, status: "active", paths: inv.paths });
      else asst.push(normalized);
    }
    return {
      topics: delta.topics.slice(0, MAX_TOPICS),
      decisions: delta.decisions.filter((d) => Boolean(d.statement)).slice(-MAX_DECISIONS),
      pitfalls: mergeFreshPitfalls([...delta.pitfalls, ...demoted]),
      invariants: [...human, ...asst].slice(0, MAX_INVARIANTS),
      dead_ends: delta.dead_ends.slice(-MAX_DEAD_ENDS),
      key_files: delta.key_files.slice(-MAX_KEY_FILES),
      critical_context: mergeCritical([], delta.critical_context),
      modified_files: mergeModified([], delta.modified_files),
      verification: mergeVerification([], delta.verification),
      summary: delta.summary,
      critical_tool_calls: delta.critical_tool_calls.slice(-MAX_CRITICAL_TOOL_CALLS),
      continuation,
      rolling_state: delta.rolling_state,
    };
  }

  const topics = cleanStringList([...delta.topics, ...previous.topics], MAX_TOPICS, 64);

  const decisionsById = new Map<string, LedgerDecision>();
  const decisionOrder: string[] = [];
  for (const prev of previous.decisions) {
    decisionsById.set(prev.id, { ...prev, paths: [...prev.paths] });
    decisionOrder.push(prev.id);
  }
  const existingStatements = new Set(previous.decisions.map((d) => d.statement));
  for (const item of delta.decisions) {
    if (item.supersedes && decisionsById.has(item.supersedes)) {
      const target = decisionsById.get(item.supersedes)!;
      if (target.status === "active") target.status = "superseded";
    }
    let incoming = item;
    const existing = decisionsById.get(item.id);
    if (existing) {
      const conflicting =
        incoming.status === "active" && Boolean(incoming.statement) && incoming.statement !== existing.statement;
      if (!conflicting) {
        if (item.status !== existing.status) existing.status = item.status;
        if (item.paths.length > 0) existing.paths = cleanPaths([...existing.paths, ...item.paths]);
        if (item.why && !existing.why) existing.why = item.why;
        if (item.evidence_refs?.length) existing.evidence_refs = mergeRefs(existing.evidence_refs, item.evidence_refs);
        continue;
      }
      incoming = { ...item, id: nextDecisionId(decisionsById.keys()) };
    }
    if (!incoming.statement) continue;
    if (existingStatements.has(incoming.statement)) continue;
    existingStatements.add(incoming.statement);
    decisionsById.set(incoming.id, incoming);
    decisionOrder.push(incoming.id);
  }
  const decisions = decisionOrder.map((id) => decisionsById.get(id)!).slice(-MAX_DECISIONS);

  const normalizedInvariants: LedgerInvariant[] = delta.invariants.map((inv) => ({
    statement: inv.statement,
    paths: inv.paths,
    authority: cleanAuthority(inv, hasHumanTurn),
    ...(inv.evidence_refs?.length ? { evidence_refs: inv.evidence_refs } : {}),
  }));
  const demotedInvariants = normalizedInvariants.filter((inv) => inv.authority !== "human" && !hasHumanTurn);
  const pitfalls = mergePitfalls(previous.pitfalls, delta.pitfalls, demotedInvariants, { cleanPaths, mergeRefs });

  const candidateInvariants: LedgerInvariant[] = previous.invariants.map((i) => ({ ...i }));
  for (const inv of normalizedInvariants) {
    if (inv.authority !== "human" && !hasHumanTurn) continue;
    const prev = candidateInvariants.find((p) => p.statement === inv.statement);
    if (prev) {
      prev.paths = cleanPaths([...prev.paths, ...inv.paths]);
      if (prev.authority !== "human" && inv.authority === "human") prev.authority = "human";
      continue;
    }
    candidateInvariants.push(inv);
  }
  candidateInvariants.sort((a, b) => {
    if (a.authority === b.authority) return 0;
    return a.authority === "human" ? -1 : 1;
  });
  const invariants = candidateInvariants.slice(0, MAX_INVARIANTS);

  const dead_ends: LedgerDeadEnd[] = [];
  const seenDeadEnds = new Set<string>();
  for (const item of [...previous.dead_ends, ...delta.dead_ends]) {
    const key = `${item.approach}::${item.reason}`;
    if (seenDeadEnds.has(key)) continue;
    seenDeadEnds.add(key);
    dead_ends.push(item);
  }

  const keyFilesByPath = new Map<string, LedgerKeyFile>();
  for (const item of previous.key_files) keyFilesByPath.set(item.path, item);
  for (const item of delta.key_files) keyFilesByPath.set(item.path, item);
  const key_files = Array.from(keyFilesByPath.values()).slice(-MAX_KEY_FILES);

  const mergeCompleted = (prev: readonly string[], next: readonly string[]): string[] => {
    const seen = new Set<string>();
    const out: string[] = [];
    for (const item of [...prev, ...next]) {
      if (!item || seen.has(item)) continue;
      seen.add(item);
      out.push(item);
    }
    return out.slice(-MAX_ROLLING_ITEMS);
  };

  const rolling_state = {
    completed: mergeCompleted(previous.rolling_state.completed, delta.rolling_state.completed),
    in_progress: delta.rolling_state.in_progress,
    open_issues: delta.rolling_state.open_issues,
  };

  return {
    topics,
    decisions,
    pitfalls,
    invariants,
    dead_ends: dead_ends.slice(-MAX_DEAD_ENDS),
    key_files,
    critical_context: mergeCritical(previous.critical_context, delta.critical_context),
    modified_files: mergeModified(previous.modified_files, delta.modified_files),
    verification: mergeVerification(previous.verification, delta.verification),
    summary: delta.summary || previous.summary,
    critical_tool_calls:
      delta.critical_tool_calls.length > 0
        ? delta.critical_tool_calls.slice(-MAX_CRITICAL_TOOL_CALLS)
        : previous.critical_tool_calls,
    continuation: {
      goal: continuation.goal || previous.continuation.goal,
      approach: continuation.approach || previous.continuation.approach,
      next_step: continuation.next_step,
    },
    rolling_state,
  };
}

/** Single shared checkpoint pipeline: evidence rules → merge. */
export function finalizeCheckpoint(
  previous: ReducedGraft | undefined,
  delta: GraftDeltaFields,
  opts: { hasHumanTurn: boolean; refIndex?: RefIndex },
): { semantic: ReducedGraft; report: RefRuleReport } {
  const checked = applyRefRules(delta, opts.refIndex);
  return { semantic: mergeGraftFields(previous, checked.delta, opts.hasHumanTurn), report: checked.report };
}

/**
 * Folds oldest-ancestor-first lineage into one reduced snapshot. A splice
 * seed already carries the fully reduced state at fork time, so it resets
 * the accumulator instead of re-merging (re-merge is not idempotent).
 */
export function reduceGraftEntries(entries: readonly GraftEntry[]): ReducedGraft {
  let acc: ReducedGraft | undefined;
  for (const entry of entries) {
    if (isSeedEntry(entry)) {
      acc = structuredClone(semanticOf(entry));
      continue;
    }
    acc = mergeGraftFields(acc, semanticOf(entry), entry.has_human_turn);
  }
  return acc ?? emptyReduced();
}

const THRESHOLD_PITFALL = /\d\s*%|\b(threshold|limit)s?\b/i;

/**
 * Fork view. Nothing is path-filtered except ordering/reactivation:
 * decisions, pitfalls, invariants, dead ends, critical context, verification
 * and modified files are always kept (count caps, newest first).
 * Path-anchored reactivation recovers cap-evicted items whose paths are touched.
 */
export function selectForFork(lineage: readonly GraftEntry[], workingPaths: readonly string[]): ReducedGraft {
  const reduced = reduceGraftEntries(lineage);
  const activeDecisions = reduced.decisions.filter((d) => d.status === "active");
  const retiredDecisions = reduced.decisions.filter((d) => d.status !== "active");
  const activePitfalls = reduced.pitfalls.filter((p) => p.status !== "superseded");
  if (workingPaths.length === 0)
    return {
      ...reduced,
      decisions: [...retiredDecisions, ...activeDecisions].slice(-MAX_DECISIONS),
      pitfalls: activePitfalls,
    };
  const working = new Set(workingPaths.map((p) => p.trim().replace(/^\.\//, "")));
  const overlaps = (paths: readonly string[]): boolean => paths.some((p) => working.has(p.trim().replace(/^\.\//, "")));
  const collect = <T extends { paths: readonly string[] }>(items: readonly T[]): T[] =>
    items.filter((i) => overlaps(i.paths));

  const reactivated = {
    decisions: [] as LedgerDecision[],
    pitfalls: [] as LedgerPitfall[],
    invariants: [] as LedgerInvariant[],
    dead_ends: [] as LedgerDeadEnd[],
  };
  const seenDecisions = new Set<string>(reduced.decisions.map((r) => r.id));
  const seenPitfallIds = new Set<string>(reduced.pitfalls.map((r) => r.id));
  const seenPitfalls = new Set<string>(reduced.pitfalls.map((r) => r.statement));
  const seenInvariants = new Set<string>(reduced.invariants.map((r) => r.statement));
  const deadEndKey = (x: LedgerDeadEnd): string => `${x.approach}\u0000${x.reason}`;
  const seenDeadEnds = new Set<string>(reduced.dead_ends.map(deadEndKey));
  for (let i = lineage.length - 1; i >= 0; i -= 1) {
    const entry = lineage[i]!;
    for (const d of entry.decisions) {
      if (seenDecisions.has(d.id)) continue;
      seenDecisions.add(d.id);
      if (d.status === "active" && overlaps(d.paths)) reactivated.decisions.unshift(d);
    }
    for (const p of entry.pitfalls) {
      if (seenPitfallIds.has(p.id) || seenPitfalls.has(p.statement)) continue;
      seenPitfallIds.add(p.id);
      seenPitfalls.add(p.statement);
      if (p.status !== "superseded" && overlaps(p.paths)) reactivated.pitfalls.unshift(p);
    }
    for (const v of collect(entry.invariants)) {
      if (seenInvariants.has(v.statement)) continue;
      seenInvariants.add(v.statement);
      reactivated.invariants.unshift(v);
    }
    for (const x of collect(entry.dead_ends)) {
      const key = deadEndKey(x);
      if (seenDeadEnds.has(key)) continue;
      seenDeadEnds.add(key);
      reactivated.dead_ends.unshift(x);
    }
  }
  const inScope = (p: LedgerPitfall): boolean =>
    p.paths.length === 0 || overlaps(p.paths) || THRESHOLD_PITFALL.test(p.statement);
  return {
    ...reduced,
    decisions: [...retiredDecisions, ...activeDecisions, ...reactivated.decisions].slice(-MAX_DECISIONS),
    pitfalls: [
      ...activePitfalls.filter((p) => !inScope(p)),
      ...activePitfalls.filter(inScope),
      ...reactivated.pitfalls,
    ].slice(-MAX_PITFALLS),
    invariants: [...reduced.invariants, ...reactivated.invariants].slice(0, MAX_INVARIANTS),
    dead_ends: [...reduced.dead_ends, ...reactivated.dead_ends].slice(-MAX_DEAD_ENDS),
  };
}
