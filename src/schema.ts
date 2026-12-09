import type { CustomEntry, SessionEntry } from "@earendil-works/pi-coding-agent";

export const ENTRY_CUSTOM_TYPE = "pi-graft.v1";
/** Legacy wire names accepted on read for mixed-install migration. */
export const LEGACY_ENTRY_CUSTOM_TYPES = ["pi-reel.v1"] as const;
export function isEntryCustomType(value: string): boolean {
  return value === ENTRY_CUSTOM_TYPE || (LEGACY_ENTRY_CUSTOM_TYPES as readonly string[]).includes(value);
}
export const ENTRY_SCHEMA_VERSION = 1 as const;

export const DECISION_STATUSES = ["active", "superseded", "rejected"] as const;
export type DecisionStatus = (typeof DECISION_STATUSES)[number];

export const KEY_FILE_ROLES = ["target", "dependency", "test", "reference"] as const;
export type KeyFileRole = (typeof KEY_FILE_ROLES)[number];

export interface LedgerDecision {
  id: string;
  statement: string;
  status: DecisionStatus;
  supersedes?: string;
  paths: string[];
}

export interface LedgerPitfall {
  statement: string;
  paths: string[];
}

export interface LedgerInvariant {
  statement: string;
  paths: string[];
  /** Stamped deterministically by code from whether the delta had human user prose. */
  authority: "human" | "assistant";
}

export interface LedgerDeadEnd {
  approach: string;
  reason: string;
  paths: string[];
}

export interface LedgerKeyFile {
  path: string;
  role: KeyFileRole;
}

export interface RollingState {
  goal: string;
  completed: string[];
  in_progress: string[];
  open_issues: string[];
  next_step: string;
}

/**
 * Live model's request for earlier context it wants back on the next fork
 * (user pivoted back to an older subsystem). Momentary: latest record wins,
 * never accumulated, never carried in a fork seed.
 */
export interface RecoverHints {
  paths: string[];
  topics: string[];
  queries: string[];
}

export interface GraftEntryV1 {
  schema_version: typeof ENTRY_SCHEMA_VERSION;
  // Code-owned envelope (never LLM-generated)
  coverage_start_id: string | null;
  coverage_end_id: string;
  has_human_turn: boolean;
  git_head: string | null;
  dirty_files: string[];
  producer_model: string;
  // Verbatim-merged semantic payload
  topics: string[];
  decisions: LedgerDecision[];
  pitfalls: LedgerPitfall[];
  invariants: LedgerInvariant[];
  dead_ends: LedgerDeadEnd[];
  key_files: LedgerKeyFile[];
  rolling_state: RollingState;
  recover_hints?: RecoverHints;
}

/** LLM-owned delta fields parsed from the 1-shot annotator output. */
export interface GraftDeltaFields {
  topics: string[];
  decisions: LedgerDecision[];
  pitfalls: LedgerPitfall[];
  invariants: Array<string | LedgerInvariant>;
  dead_ends: Array<LedgerDeadEnd | { approach: string; reason: string; paths?: string[] }>;
  key_files: LedgerKeyFile[];
  rolling_state: RollingState;
  recover_hints?: RecoverHints;
}

export interface StoredGraftEntry {
  entryId: string;
  timestamp: string;
  data: GraftEntryV1;
}

export interface ReducedGraft {
  topics: string[];
  decisions: LedgerDecision[];
  pitfalls: LedgerPitfall[];
  invariants: LedgerInvariant[];
  dead_ends: LedgerDeadEnd[];
  key_files: LedgerKeyFile[];
  rolling_state: RollingState;
  recover_hints?: RecoverHints;
}

const MAX_TOPICS = 8;
const MAX_RECOVER_PATHS = 12;
const MAX_RECOVER_QUERIES = 4;
const MAX_DECISIONS = 24;
const MAX_PITFALLS = 16;
const MAX_INVARIANTS = 16;
const MAX_DEAD_ENDS = 16;
const MAX_KEY_FILES = 24;
const MAX_ROLLING_ITEMS = 16;
const MAX_PATHS_PER_ITEM = 12;
const MAX_TEXT_CHARS = 500;
const MAX_SHORT_CHARS = 120;

const DECISION_STATUS_SET = new Set<string>(DECISION_STATUSES);
const KEY_FILE_ROLE_SET = new Set<string>(KEY_FILE_ROLES);

function isRecord(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === "object" && !Array.isArray(value);
}

function isStringArray(value: unknown): value is string[] {
  return Array.isArray(value) && value.every((item) => typeof item === "string");
}

function cleanText(value: unknown, maxChars: number): string {
  if (typeof value !== "string") return "";
  const collapsed = value.replace(/\s+/g, " ").trim();
  if (collapsed.length <= maxChars) return collapsed;
  return `${collapsed.slice(0, Math.max(0, maxChars - 1)).trimEnd()}…`;
}

function cleanStringList(value: unknown, maxItems: number, maxChars: number): string[] {
  if (!Array.isArray(value)) return [];
  const seen = new Set<string>();
  const result: string[] = [];
  for (const item of value) {
    const cleaned = cleanText(item, maxChars);
    if (!cleaned || seen.has(cleaned)) continue;
    seen.add(cleaned);
    result.push(cleaned);
    if (result.length >= maxItems) break;
  }
  return result;
}

export function cleanPaths(value: unknown): string[] {
  if (!Array.isArray(value)) return [];
  const seen = new Set<string>();
  const result: string[] = [];
  for (const item of value) {
    if (typeof item !== "string") continue;
    const cleaned = item.trim().replace(/^\.\//, "");
    if (!cleaned || seen.has(cleaned)) continue;
    seen.add(cleaned);
    result.push(cleaned.slice(0, 240));
    if (result.length >= MAX_PATHS_PER_ITEM) break;
  }
  return result;
}

function cleanAuthority(value: unknown, hasHumanTurn: boolean): "human" | "assistant" {
  if (value === "human" || value === "assistant") return value;
  return hasHumanTurn ? "human" : "assistant";
}

/** Structural validation for `pi-graft.v1` entries read from a session branch. */
export function isGraftEntryV1(value: unknown): value is GraftEntryV1 {
  if (!isRecord(value)) return false;
  if (value.schema_version !== ENTRY_SCHEMA_VERSION) return false;
  if (value.coverage_start_id !== null && typeof value.coverage_start_id !== "string") return false;
  if (typeof value.coverage_end_id !== "string" || value.coverage_end_id.length === 0) return false;
  if (typeof value.has_human_turn !== "boolean") return false;
  if (value.git_head !== null && typeof value.git_head !== "string") return false;
  if (!isStringArray(value.dirty_files)) return false;
  if (typeof value.producer_model !== "string" || value.producer_model.length === 0) return false;

  if (!isStringArray(value.topics)) return false;

  if (!Array.isArray(value.decisions)) return false;
  for (const item of value.decisions) {
    if (!isRecord(item)) return false;
    if (typeof item.id !== "string" || item.id.length === 0) return false;
    if (typeof item.statement !== "string" || item.statement.length === 0) return false;
    if (typeof item.status !== "string" || !DECISION_STATUS_SET.has(item.status)) return false;
    if (item.supersedes !== undefined && typeof item.supersedes !== "string") return false;
    if (!isStringArray(item.paths)) return false;
  }

  if (!Array.isArray(value.pitfalls)) return false;
  for (const item of value.pitfalls) {
    if (!isRecord(item)) return false;
    if (typeof item.statement !== "string" || item.statement.length === 0) return false;
    if (!isStringArray(item.paths)) return false;
  }

  if (!Array.isArray(value.invariants)) return false;
  for (const item of value.invariants) {
    if (!isRecord(item)) return false;
    if (typeof item.statement !== "string" || item.statement.length === 0) return false;
    if (!isStringArray(item.paths)) return false;
    if (item.authority !== "human" && item.authority !== "assistant") return false;
  }

  if (!Array.isArray(value.dead_ends)) return false;
  for (const item of value.dead_ends) {
    if (!isRecord(item)) return false;
    if (typeof item.approach !== "string" || item.approach.length === 0) return false;
    if (typeof item.reason !== "string" || item.reason.length === 0) return false;
    if (!isStringArray(item.paths)) return false;
  }

  if (!Array.isArray(value.key_files)) return false;
  for (const item of value.key_files) {
    if (!isRecord(item)) return false;
    if (typeof item.path !== "string" || item.path.length === 0) return false;
    if (typeof item.role !== "string" || !KEY_FILE_ROLE_SET.has(item.role)) return false;
  }

  if (!isRecord(value.rolling_state)) return false;
  const rs = value.rolling_state;
  if (typeof rs.goal !== "string") return false;
  if (!isStringArray(rs.completed)) return false;
  if (!isStringArray(rs.in_progress)) return false;
  if (!isStringArray(rs.open_issues)) return false;
  if (typeof rs.next_step !== "string") return false;

  if (value.recover_hints !== undefined) {
    const h = value.recover_hints;
    if (!isRecord(h) || !isStringArray(h.paths) || !isStringArray(h.topics) || !isStringArray(h.queries)) return false;
  }

  return true;
}

/** Normalizes optional `recover_hints`; `undefined` when absent or empty. */
export function cleanRecoverHints(value: unknown): RecoverHints | undefined {
  if (!isRecord(value)) return undefined;
  const hints: RecoverHints = {
    paths: cleanPaths(value.paths).slice(0, MAX_RECOVER_PATHS),
    topics: cleanStringList(
      Array.isArray(value.topics) ? value.topics.map((t) => (typeof t === "string" ? t.toLowerCase() : t)) : value.topics,
      MAX_TOPICS,
      64,
    ),
    queries: cleanStringList(value.queries, MAX_RECOVER_QUERIES, 240),
  };
  return hints.paths.length + hints.topics.length + hints.queries.length > 0 ? hints : undefined;
}

/** Finds the newest structurally valid `pi-graft.v1` entry on a branch (legacy `pi-reel.v1` accepted). */
export function findLatestEntry(branch: readonly SessionEntry[]): StoredGraftEntry | undefined {
  for (let i = branch.length - 1; i >= 0; i -= 1) {
    const entry = branch[i];
    if (entry.type !== "custom") continue;
    const custom = entry as CustomEntry;
    if (!isEntryCustomType(custom.customType)) continue;
    if (!isGraftEntryV1(custom.data)) continue;
    return {
      entryId: custom.id,
      timestamp: custom.timestamp,
      data: custom.data,
    };
  }
  return undefined;
}

/** Extracts a JSON object from raw LLM output (tolerating fences/prose). */
export function extractJsonObject(rawText: string): Record<string, unknown> {
  const trimmed = rawText.trim();
  if (!trimmed) throw new Error("Annotator model returned empty output");
  try {
    const parsed: unknown = JSON.parse(trimmed);
    if (isRecord(parsed)) return parsed;
  } catch {
    // fall through
  }
  const fenceMatch = /```(?:json)?\s*([\s\S]*?)```/i.exec(trimmed);
  if (fenceMatch?.[1]) {
    try {
      const parsed: unknown = JSON.parse(fenceMatch[1].trim());
      if (isRecord(parsed)) return parsed;
    } catch {
      // fall through
    }
  }
  const firstBrace = trimmed.indexOf("{");
  const lastBrace = trimmed.lastIndexOf("}");
  if (firstBrace !== -1 && lastBrace > firstBrace) {
    try {
      const parsed: unknown = JSON.parse(trimmed.slice(firstBrace, lastBrace + 1));
      if (isRecord(parsed)) return parsed;
    } catch (error) {
      throw new Error(
        `Annotator model returned invalid JSON: ${error instanceof Error ? error.message : String(error)}`,
      );
    }
  }
  throw new Error("Annotator model output did not contain a JSON object");
}

/**
 * Parses and normalizes LLM-owned delta fields. Rejects output missing
 * `rolling_state`; clamps so noisy completions cannot bloat the session JSONL.
 */
export function parseGraftDeltaOutput(rawText: string): GraftDeltaFields {
  const raw = extractJsonObject(rawText);
  if (!isRecord(raw.rolling_state)) {
    throw new Error("Annotator JSON is missing required 'rolling_state' object");
  }

  const topics = cleanStringList(
    Array.isArray(raw.topics)
      ? raw.topics.map((t) => (typeof t === "string" ? t.toLowerCase() : t))
      : raw.topics,
    MAX_TOPICS,
    64,
  );

  const decisions: LedgerDecision[] = [];
  if (Array.isArray(raw.decisions)) {
    const seenIds = new Set<string>();
    for (let i = 0; i < raw.decisions.length && decisions.length < MAX_DECISIONS; i += 1) {
      const item = raw.decisions[i];
      if (!isRecord(item)) continue;
      const rawStatus = typeof item.status === "string" ? item.status.trim().toLowerCase() : "active";
      const status: DecisionStatus = DECISION_STATUS_SET.has(rawStatus)
        ? (rawStatus as DecisionStatus)
        : "active";
      const rawId = cleanText(item.id, 24);
      const statement = cleanText(item.statement, MAX_TEXT_CHARS);
      const isRetirementStub = !statement && Boolean(rawId) && (status === "superseded" || status === "rejected");
      if (!statement && !isRetirementStub) continue;
      const candidateId = rawId || `D${decisions.length + 1}`;
      const id = seenIds.has(candidateId) ? `D${decisions.length + 1}` : candidateId;
      seenIds.add(id);
      const supersedes = cleanText(item.supersedes, 24);
      const decision: LedgerDecision = {
        id,
        statement,
        status,
        paths: cleanPaths(item.paths),
      };
      if (supersedes) decision.supersedes = supersedes;
      decisions.push(decision);
    }
  }

  const pitfalls: LedgerPitfall[] = [];
  if (Array.isArray(raw.pitfalls)) {
    const seen = new Set<string>();
    for (const item of raw.pitfalls) {
      if (pitfalls.length >= MAX_PITFALLS) break;
      if (!isRecord(item)) continue;
      const statement = cleanText(item.statement, MAX_TEXT_CHARS);
      if (!statement || seen.has(statement)) continue;
      seen.add(statement);
      pitfalls.push({ statement, paths: cleanPaths(item.paths) });
    }
  }

  const invariants: Array<string | LedgerInvariant> = [];
  if (Array.isArray(raw.invariants)) {
    const seen = new Set<string>();
    for (const item of raw.invariants) {
      if (invariants.length >= MAX_INVARIANTS) break;
      if (typeof item === "string") {
        const statement = cleanText(item, MAX_TEXT_CHARS);
        if (!statement || seen.has(statement)) continue;
        seen.add(statement);
        invariants.push(statement);
      } else if (isRecord(item)) {
        const statement = cleanText(item.statement, MAX_TEXT_CHARS);
        if (!statement || seen.has(statement)) continue;
        seen.add(statement);
        invariants.push({
          statement,
          paths: cleanPaths(item.paths),
          authority: item.authority === "human" || item.authority === "assistant"
            ? item.authority
            : "assistant",
        });
      }
    }
  }

  const dead_ends: GraftDeltaFields["dead_ends"] = [];
  if (Array.isArray(raw.dead_ends)) {
    const seen = new Set<string>();
    for (const item of raw.dead_ends) {
      if (dead_ends.length >= MAX_DEAD_ENDS) break;
      if (!isRecord(item)) continue;
      const approach = cleanText(item.approach, MAX_TEXT_CHARS);
      const reason = cleanText(item.reason, MAX_TEXT_CHARS);
      if (!approach || !reason) continue;
      const key = `${approach}::${reason}`;
      if (seen.has(key)) continue;
      seen.add(key);
      dead_ends.push({ approach, reason, paths: cleanPaths(item.paths) });
    }
  }

  const key_files: LedgerKeyFile[] = [];
  if (Array.isArray(raw.key_files)) {
    const seenPaths = new Set<string>();
    for (const item of raw.key_files) {
      if (key_files.length >= MAX_KEY_FILES) break;
      if (!isRecord(item)) continue;
      const path = typeof item.path === "string" ? item.path.trim().replace(/^\.\//, "") : "";
      if (!path || seenPaths.has(path)) continue;
      seenPaths.add(path);
      const rawRole = typeof item.role === "string" ? item.role.trim().toLowerCase() : "reference";
      const role: KeyFileRole = KEY_FILE_ROLE_SET.has(rawRole)
        ? (rawRole as KeyFileRole)
        : "reference";
      key_files.push({ path: path.slice(0, 240), role });
    }
  }

  const rs = raw.rolling_state;
  const rolling_state: RollingState = {
    goal: cleanText(rs.goal, MAX_TEXT_CHARS),
    completed: cleanStringList(rs.completed, MAX_ROLLING_ITEMS, MAX_SHORT_CHARS * 2),
    in_progress: cleanStringList(rs.in_progress, MAX_ROLLING_ITEMS, MAX_SHORT_CHARS * 2),
    open_issues: cleanStringList(rs.open_issues, MAX_ROLLING_ITEMS, MAX_SHORT_CHARS * 2),
    next_step: cleanText(rs.next_step, MAX_TEXT_CHARS),
  };

  const recover_hints = cleanRecoverHints(raw.recover_hints);
  return { topics, decisions, pitfalls, invariants, dead_ends, key_files, rolling_state, ...(recover_hints ? { recover_hints } : {}) };
}

function normalizeDeltaInvariants(
  items: GraftDeltaFields["invariants"],
  hasHumanTurn: boolean,
): LedgerInvariant[] {
  const out: LedgerInvariant[] = [];
  for (const item of items) {
    if (typeof item === "string") {
      out.push({
        statement: item,
        paths: [],
        authority: hasHumanTurn ? "human" : "assistant",
      });
    } else {
      out.push({
        statement: item.statement,
        paths: item.paths ?? [],
        authority: cleanAuthority(item.authority, hasHumanTurn),
      });
    }
  }
  return out;
}

function normalizeDeltaDeadEnds(items: GraftDeltaFields["dead_ends"]): LedgerDeadEnd[] {
  return items.map((d) => ({
    approach: d.approach,
    reason: d.reason,
    paths: d.paths ?? [],
  }));
}

/**
 * Deterministically merges a delta onto previous state, preserving prior
 * verbatim statements so multi-hook runs never suffer paraphrasing drift.
 *
 * Human-authority lock: a newly proposed invariant on a delta without a
 * human user turn is downgraded to a pitfall. Human invariants sort first
 * when clamping to MAX_INVARIANTS so assistant items can never evict them.
 */
export function mergeGraftFields(
  previous: ReducedGraft | undefined,
  delta: GraftDeltaFields,
  hasHumanTurn: boolean,
): ReducedGraft {
  if (!previous) {
    const invariants = normalizeDeltaInvariants(delta.invariants, hasHumanTurn);
    const human: LedgerInvariant[] = [];
    const asst: LedgerInvariant[] = [];
    const demoted: LedgerPitfall[] = [];
    for (const inv of invariants) {
      if (inv.authority === "human") human.push(inv);
      else {
        // Downgrade non-human invariants proposed without human turn.
        if (!hasHumanTurn) demoted.push({ statement: inv.statement, paths: inv.paths });
        else asst.push(inv);
      }
    }
    return {
      topics: delta.topics.slice(0, MAX_TOPICS),
      decisions: delta.decisions.filter((d) => Boolean(d.statement)).slice(-MAX_DECISIONS),
      pitfalls: capPitfalls([...delta.pitfalls, ...demoted]),
      invariants: [...human, ...asst].slice(0, MAX_INVARIANTS),
      dead_ends: normalizeDeltaDeadEnds(delta.dead_ends).slice(-MAX_DEAD_ENDS),
      key_files: delta.key_files.slice(-MAX_KEY_FILES),
      rolling_state: delta.rolling_state,
      ...(delta.recover_hints ? { recover_hints: delta.recover_hints } : {}),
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
    const existing = decisionsById.get(item.id);
    if (existing) {
      if (item.status !== existing.status) existing.status = item.status;
      if (item.paths.length > 0) existing.paths = cleanPaths([...existing.paths, ...item.paths]);
      continue;
    }
    if (!item.statement) continue;
    if (existingStatements.has(item.statement)) continue;
    existingStatements.add(item.statement);
    decisionsById.set(item.id, item);
    decisionOrder.push(item.id);
  }
  const decisions = decisionOrder.map((id) => decisionsById.get(id)!).slice(-MAX_DECISIONS);

  const pitfalls: LedgerPitfall[] = [];
  const seenPitfalls = new Map<string, LedgerPitfall>();
  for (const item of [...previous.pitfalls, ...delta.pitfalls]) {
    const existing = seenPitfalls.get(item.statement);
    if (existing) {
      existing.paths = cleanPaths([...existing.paths, ...item.paths]);
      continue;
    }
    const copy: LedgerPitfall = { statement: item.statement, paths: [...item.paths] };
    seenPitfalls.set(item.statement, copy);
    pitfalls.push(copy);
  }
  // Human-authority lock on the merge path: demote non-human invariants.
  for (const inv of normalizeDeltaInvariants(delta.invariants, hasHumanTurn)) {
    if (inv.authority === "human") continue;
    if (hasHumanTurn) continue;
    const existing = seenPitfalls.get(inv.statement);
    if (existing) {
      existing.paths = cleanPaths([...existing.paths, ...inv.paths]);
      continue;
    }
    const copy: LedgerPitfall = { statement: inv.statement, paths: [...inv.paths] };
    seenPitfalls.set(inv.statement, copy);
    pitfalls.push(copy);
  }

  const candidateInvariants: LedgerInvariant[] = [...previous.invariants];
  for (const inv of normalizeDeltaInvariants(delta.invariants, hasHumanTurn)) {
    if (inv.authority !== "human" && !hasHumanTurn) continue; // demoted above
    if (candidateInvariants.some((p) => p.statement === inv.statement)) {
      const prev = candidateInvariants.find((p) => p.statement === inv.statement)!;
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
  for (const item of [...previous.dead_ends, ...normalizeDeltaDeadEnds(delta.dead_ends)]) {
    const key = `${item.approach}::${item.reason}`;
    if (seenDeadEnds.has(key)) continue;
    seenDeadEnds.add(key);
    dead_ends.push(item);
  }

  const keyFilesByPath = new Map<string, LedgerKeyFile>();
  for (const item of previous.key_files) keyFilesByPath.set(item.path, item);
  for (const item of delta.key_files) keyFilesByPath.set(item.path, item);
  const key_files = Array.from(keyFilesByPath.values()).slice(-MAX_KEY_FILES);

  const rolling_state: RollingState = {
    goal: delta.rolling_state.goal || previous.rolling_state.goal,
    completed: delta.rolling_state.completed.length > 0
      ? delta.rolling_state.completed
      : previous.rolling_state.completed,
    in_progress: delta.rolling_state.in_progress,
    open_issues: delta.rolling_state.open_issues,
    next_step: delta.rolling_state.next_step,
  };

  return {
    topics,
    decisions,
    pitfalls: capPitfalls(pitfalls),
    invariants,
    dead_ends: dead_ends.slice(-MAX_DEAD_ENDS),
    key_files,
    rolling_state,
    ...(delta.recover_hints ? { recover_hints: delta.recover_hints } : {}),
  };
}

const MAX_GLOBAL_PITFALLS = 4;

/** Reserves up to 4 slots for global (`paths: []`) pitfalls so file churn cannot evict them. */
function capPitfalls(pitfalls: readonly LedgerPitfall[]): LedgerPitfall[] {
  const globalPitfalls = pitfalls.filter((p) => p.paths.length === 0).slice(-MAX_GLOBAL_PITFALLS);
  const globalSet = new Set(globalPitfalls.map((p) => p.statement));
  const scopedPitfalls = pitfalls
    .filter((p) => !globalSet.has(p.statement))
    .slice(-(MAX_PITFALLS - globalPitfalls.length));
  return [...globalPitfalls, ...scopedPitfalls];
}

/** True when a reduced ledger carries no meaningful state to preserve. */
export function isEmptyReduced(reduced: ReducedGraft): boolean {
  const rs = reduced.rolling_state;
  return (
    !rs.goal.trim() &&
    !rs.next_step.trim() &&
    rs.completed.length === 0 &&
    rs.in_progress.length === 0 &&
    rs.open_issues.length === 0 &&
    reduced.decisions.length === 0 &&
    reduced.invariants.length === 0 &&
    reduced.pitfalls.length === 0 &&
    reduced.dead_ends.length === 0
  );
}

/** `producer_model` of the watermark snapshot splice seeds into each fork. */
export const SEED_PRODUCER = "pi-graft/splice-seed";

export function isSeedEntry(entry: Pick<GraftEntryV1, "producer_model">): boolean {
  return entry.producer_model === SEED_PRODUCER;
}

function cloneReduced(entry: GraftEntryV1): ReducedGraft {
  return structuredClone({
    topics: entry.topics,
    decisions: entry.decisions,
    pitfalls: entry.pitfalls,
    invariants: entry.invariants,
    dead_ends: entry.dead_ends,
    key_files: entry.key_files,
    rolling_state: entry.rolling_state,
  });
}

/**
 * Folds oldest-ancestor-first lineage into one reduced snapshot. A splice
 * seed already carries the fully reduced state at fork time, so it resets
 * the accumulator instead of re-merging (re-merge is not idempotent).
 */
export function reduceGraftEntries(entries: readonly GraftEntryV1[]): ReducedGraft {
  let acc: ReducedGraft | undefined;
  for (const entry of entries) {
    if (isSeedEntry(entry)) {
      acc = cloneReduced(entry);
      continue;
    }
    acc = mergeGraftFields(acc, {
      topics: entry.topics,
      decisions: entry.decisions,
      pitfalls: entry.pitfalls,
      invariants: entry.invariants,
      dead_ends: entry.dead_ends,
      key_files: entry.key_files,
      rolling_state: entry.rolling_state,
      ...(entry.recover_hints ? { recover_hints: entry.recover_hints } : {}),
    }, entry.has_human_turn);
  }
  return acc ?? {
    topics: [],
    decisions: [],
    pitfalls: [],
    invariants: [],
    dead_ends: [],
    key_files: [],
    rolling_state: { goal: "", completed: [], in_progress: [], open_issues: [], next_step: "" },
  };
}

/**
 * Path-anchored reactivation: walk full S1..Sn lineage and recover items
 * evicted by MAX_* caps whenever `workingPaths` touches one of their paths.
 */
export function selectForFork(
  lineage: readonly GraftEntryV1[],
  workingPaths: readonly string[],
): ReducedGraft {
  const reduced = reduceGraftEntries(lineage);
  if (workingPaths.length === 0) return reduced;
  const working = new Set(workingPaths.map((p) => p.trim().replace(/^\.\//, "")));
  const overlaps = (paths: readonly string[]): boolean =>
    paths.some((p) => working.has(p.trim().replace(/^\.\//, "")));

  const collect = <T extends { paths?: readonly string[] }>(items: readonly T[]): T[] =>
    items.filter((i) => i.paths && overlaps(i.paths));

  const reactivated = {
    decisions: [] as LedgerDecision[],
    pitfalls: [] as LedgerPitfall[],
    invariants: [] as LedgerInvariant[],
    dead_ends: [] as LedgerDeadEnd[],
  };
  // Newest-first walk: the first sighting of an id/statement is its latest
  // state, so a later `superseded` can never be undone by an older snapshot
  // that still says `active`. Seen-sets dedupe across repeated snapshots.
  const seenDecisions = new Set<string>(reduced.decisions.map((r) => r.id));
  const seenPitfalls = new Set<string>(reduced.pitfalls.map((r) => r.statement));
  const seenInvariants = new Set<string>(reduced.invariants.map((r) => r.statement));
  const deadEndKey = (x: LedgerDeadEnd): string => `${x.approach}\u0000${x.reason}`;
  const seenDeadEnds = new Set<string>(reduced.dead_ends.map(deadEndKey));
  for (let i = lineage.length - 1; i >= 0; i -= 1) {
    const entry = lineage[i]!;
    for (const d of entry.decisions) {
      if (seenDecisions.has(d.id)) continue;
      seenDecisions.add(d.id);
      if (d.status === "active" && d.paths && overlaps(d.paths)) reactivated.decisions.unshift(d);
    }
    for (const p of collect(entry.pitfalls)) {
      if (seenPitfalls.has(p.statement)) continue;
      seenPitfalls.add(p.statement);
      reactivated.pitfalls.unshift(p);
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
  // Path-scoped fork view: when working paths are given, keep only items
  // touching them (plus reactivated evicted items, which overlap by
  // construction). Items with empty paths are kept fail-open.
  const scoped = <T extends { paths: readonly string[] }>(items: readonly T[]): T[] =>
    items.filter((i) => i.paths.length === 0 || overlaps(i.paths));
  return {
    ...reduced,
    // Tail-kept caps (`slice(-N)`): reactivated, path-relevant items go last
    // so fail-open (empty-path) items can never cap them back out.
    decisions: [...scoped(reduced.decisions), ...reactivated.decisions].filter((d) => d.status === "active").slice(-MAX_DECISIONS),
    pitfalls: [...scoped(reduced.pitfalls), ...reactivated.pitfalls].slice(-MAX_PITFALLS),
    invariants: [...reactivated.invariants, ...scoped(reduced.invariants)].slice(0, MAX_INVARIANTS),
    dead_ends: [...scoped(reduced.dead_ends), ...reactivated.dead_ends].slice(-MAX_DEAD_ENDS),
  };
}
