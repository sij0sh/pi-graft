const PITFALL_STATUSES = ["active", "superseded"] as const;
type PitfallStatus = (typeof PITFALL_STATUSES)[number];

export const MAX_PITFALLS = 16;
const MAX_GLOBAL_PITFALLS = 4;

export const PITFALL_STATUS_SET = new Set<string>(PITFALL_STATUSES);

export interface LedgerPitfall {
  /** Stable lineage id (`P1`, `P2`, ...). Optional on legacy v1/v2 reads; assigned on merge. */
  id?: string;
  statement: string;
  /** Optional structured causal parts; normalized into `statement` when emitted. */
  trigger?: string;
  consequence?: string;
  status?: PitfallStatus;
  supersedes?: string;
  paths: string[];
  evidence_refs?: string[];
}

export interface PitfallIssue {
  id: string;
  statement: string;
  reason: string;
}

export interface PitfallHelpers {
  cleanText: (value: unknown, maxChars: number) => string;
  cleanPaths: (value: unknown) => string[];
  cleanRefs: (value: unknown) => string[];
  mergeRefs: (a: readonly string[] | undefined, b: readonly string[] | undefined) => string[];
  maxTextChars: number;
  maxWhyChars: number;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === "object" && !Array.isArray(value);
}

function nextPitfallId(ids: Iterable<string>): string {
  let max = 0;
  for (const id of ids) {
    const m = /^P(\d+)$/.exec(id);
    if (m) max = Math.max(max, Number(m[1]));
  }
  return `P${max + 1}`;
}

const CAUSAL_ARROW = /\s*(?:→|->|=>)\s*/;
const CAUSAL_CUE =
  /\b(causes?|triggers?|breaks?|fails?|corrupts?|evicts?|clamps?|drops?|blocks?|prevents?|results?\s+in|leads?\s+to|would|will|avoid|do\s+not|don't|never|must\s+not|otherwise|or\s+else|attempt(?:s|ing)?|creates?|fires?|loses?|overwrites?|silently|skips?|rejects?|crashes?|hangs?|loops?)\b/i;

/**
 * True when an active pitfall states a causal trigger → consequence rather
 * than a bare state/threshold fact (e.g. "context is at 24%, above 20%").
 */
function isCausalPitfall(p: Pick<LedgerPitfall, "statement" | "trigger" | "consequence" | "status">): boolean {
  if (p.status === "superseded") return true;
  const trigger = p.trigger?.trim() ?? "";
  const consequence = p.consequence?.trim() ?? "";
  if (trigger.length >= 8 && consequence.length >= 8 && trigger.toLowerCase() !== consequence.toLowerCase()) {
    return true;
  }
  const arrowParts = p.statement.split(CAUSAL_ARROW);
  if (
    arrowParts.length >= 2 &&
    arrowParts[0]!.trim().length >= 8 &&
    arrowParts.slice(1).join(" → ").trim().length >= 8
  ) {
    return true;
  }
  return CAUSAL_CUE.test(p.statement);
}

/** Pre-submit check: returns active pitfalls that lack a causal trigger → consequence. */
export function findNonCausalPitfalls(delta: { pitfalls: readonly LedgerPitfall[] }): PitfallIssue[] {
  const issues: PitfallIssue[] = [];
  for (let i = 0; i < delta.pitfalls.length; i += 1) {
    const p = delta.pitfalls[i]!;
    if (isCausalPitfall(p)) continue;
    issues.push({
      id: p.id || `P${i + 1}`,
      statement: p.statement,
      reason: "missing causal trigger → consequence (bare state/threshold fact)",
    });
  }
  return issues;
}

export function parsePitfalls(rawPitfalls: unknown, h: PitfallHelpers): LedgerPitfall[] {
  const pitfalls: LedgerPitfall[] = [];
  if (!Array.isArray(rawPitfalls)) return pitfalls;
  const seenIds = new Set<string>();
  const seenStatements = new Set<string>();
  for (const item of rawPitfalls) {
    if (pitfalls.length >= MAX_PITFALLS) break;
    if (!isRecord(item)) continue;
    const rawStatus = typeof item.status === "string" ? item.status.trim().toLowerCase() : "active";
    const status: PitfallStatus = PITFALL_STATUS_SET.has(rawStatus) ? (rawStatus as PitfallStatus) : "active";
    const rawId = h.cleanText(item.id, 24);
    const trigger = h.cleanText(item.trigger, h.maxWhyChars);
    const consequence = h.cleanText(item.consequence, h.maxWhyChars);
    const explicitStatement = h.cleanText(item.statement, h.maxTextChars);
    const statement =
      explicitStatement || (trigger && consequence ? h.cleanText(`${trigger} → ${consequence}`, h.maxTextChars) : "");
    const isRetirementStub = !statement && Boolean(rawId) && status === "superseded";
    if (!statement && !isRetirementStub) continue;
    if (statement && seenStatements.has(statement)) continue;
    if (statement) seenStatements.add(statement);
    const candidateId = rawId || nextPitfallId(seenIds);
    const id = seenIds.has(candidateId) ? nextPitfallId(seenIds) : candidateId;
    seenIds.add(id);
    const supersedes = h.cleanText(item.supersedes, 24);
    const pitfall: LedgerPitfall = {
      id,
      statement,
      status,
      paths: h.cleanPaths(item.paths),
    };
    if (trigger) pitfall.trigger = trigger;
    if (consequence) pitfall.consequence = consequence;
    if (supersedes) pitfall.supersedes = supersedes;
    if (item.evidence_refs !== undefined) pitfall.evidence_refs = h.cleanRefs(item.evidence_refs);
    pitfalls.push(pitfall);
  }
  return pitfalls;
}

/**
 * Reserves up to 4 slots for global (`paths: []`) active pitfalls so file churn
 * cannot evict them. Superseded pitfalls ride only in leftover slots (never
 * evicting active ones) so `retired_pitfall_ids` can prevent id reuse.
 */
function capPitfalls(pitfalls: readonly LedgerPitfall[]): LedgerPitfall[] {
  const retired = pitfalls.filter((p) => p.status === "superseded");
  const active = pitfalls.filter((p) => p.status !== "superseded");
  const globalPitfalls = active.filter((p) => p.paths.length === 0).slice(-MAX_GLOBAL_PITFALLS);
  const globalSet = new Set(globalPitfalls.map((p) => p.statement));
  const scopedPitfalls = active
    .filter((p) => !globalSet.has(p.statement))
    .slice(-(MAX_PITFALLS - globalPitfalls.length));
  const keptActive = [...globalPitfalls, ...scopedPitfalls];
  const retiredRoom = Math.max(0, MAX_PITFALLS - keptActive.length);
  return [...(retiredRoom > 0 ? retired.slice(-retiredRoom) : []), ...keptActive];
}

export function mergeFreshPitfalls(items: readonly LedgerPitfall[]): LedgerPitfall[] {
  const out: LedgerPitfall[] = [];
  const seenIds = new Set<string>();
  const seenStatements = new Set<string>();
  for (const item of items) {
    if (!item.statement) continue;
    if (seenStatements.has(item.statement)) continue;
    seenStatements.add(item.statement);
    const id = item.id && !seenIds.has(item.id) ? item.id : nextPitfallId(seenIds);
    seenIds.add(id);
    out.push({
      ...item,
      id,
      status: item.status ?? "active",
      paths: [...item.paths],
      ...(item.evidence_refs?.length ? { evidence_refs: [...item.evidence_refs] } : {}),
    });
  }
  return capPitfalls(out);
}

export function mergePitfalls(
  previous: readonly LedgerPitfall[],
  delta: readonly LedgerPitfall[],
  demoted: readonly { statement: string; paths: string[] }[],
  h: Pick<PitfallHelpers, "cleanPaths" | "mergeRefs">,
): LedgerPitfall[] {
  const byId = new Map<string, LedgerPitfall>();
  const order: string[] = [];
  const idByStatement = new Map<string, string>();
  for (const prev of previous) {
    const id = prev.id && !byId.has(prev.id) ? prev.id : nextPitfallId(byId.keys());
    const copy: LedgerPitfall = {
      ...prev,
      id,
      status: prev.status ?? "active",
      paths: [...prev.paths],
      ...(prev.evidence_refs?.length ? { evidence_refs: [...prev.evidence_refs] } : {}),
    };
    byId.set(id, copy);
    order.push(id);
    idByStatement.set(copy.statement, id);
  }
  for (const item of delta) {
    if (item.supersedes && byId.has(item.supersedes)) {
      const target = byId.get(item.supersedes)!;
      if (target.status !== "superseded") target.status = "superseded";
    }
    let incoming = item;
    const incomingStatus: PitfallStatus = item.status ?? "active";
    const existingById = item.id ? byId.get(item.id) : undefined;
    if (existingById) {
      const conflicting =
        incomingStatus === "active" && Boolean(item.statement) && item.statement !== existingById.statement;
      if (!conflicting) {
        if (incomingStatus !== existingById.status) existingById.status = incomingStatus;
        if (item.paths.length > 0) existingById.paths = h.cleanPaths([...existingById.paths, ...item.paths]);
        if (item.trigger && !existingById.trigger) existingById.trigger = item.trigger;
        if (item.consequence && !existingById.consequence) existingById.consequence = item.consequence;
        if (item.evidence_refs?.length)
          existingById.evidence_refs = h.mergeRefs(existingById.evidence_refs, item.evidence_refs);
        continue;
      }
      // Id reused for a different pitfall: never overwrite, allocate a fresh id.
      incoming = { ...item, id: nextPitfallId(byId.keys()) };
    }
    if (!incoming.statement) continue;
    const existingStmtId = idByStatement.get(incoming.statement);
    if (existingStmtId) {
      const existing = byId.get(existingStmtId)!;
      if (incomingStatus !== existing.status) existing.status = incomingStatus;
      if (incoming.paths.length > 0) existing.paths = h.cleanPaths([...existing.paths, ...incoming.paths]);
      if (incoming.trigger && !existing.trigger) existing.trigger = incoming.trigger;
      if (incoming.consequence && !existing.consequence) existing.consequence = incoming.consequence;
      if (incoming.evidence_refs?.length)
        existing.evidence_refs = h.mergeRefs(existing.evidence_refs, incoming.evidence_refs);
      continue;
    }
    const id = incoming.id && !byId.has(incoming.id) ? incoming.id : nextPitfallId(byId.keys());
    const copy: LedgerPitfall = {
      ...incoming,
      id,
      status: incomingStatus,
      paths: [...incoming.paths],
      ...(incoming.evidence_refs?.length ? { evidence_refs: [...incoming.evidence_refs] } : {}),
    };
    byId.set(id, copy);
    order.push(id);
    idByStatement.set(copy.statement, id);
  }
  for (const inv of demoted) {
    const existingStmtId = idByStatement.get(inv.statement);
    if (existingStmtId) {
      const existing = byId.get(existingStmtId)!;
      existing.paths = h.cleanPaths([...existing.paths, ...inv.paths]);
      continue;
    }
    const id = nextPitfallId(byId.keys());
    const copy: LedgerPitfall = { id, statement: inv.statement, status: "active", paths: [...inv.paths] };
    byId.set(id, copy);
    order.push(id);
    idByStatement.set(copy.statement, id);
  }
  return capPitfalls(order.map((id) => byId.get(id)!));
}
