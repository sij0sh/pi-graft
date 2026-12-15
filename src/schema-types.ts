import type { CustomEntry, SessionEntry } from "@earendil-works/pi-coding-agent";
import { type LedgerPitfall, PITFALL_STATUS_SET } from "./pitfalls.ts";

/** Ledger wire format: `pi-graft.v2` is the only schema. */
export const ENTRY_CUSTOM_TYPE = "pi-graft.v2";
export const ENTRY_SCHEMA_VERSION = 2 as const;

export const DECISION_STATUSES = ["active", "superseded", "rejected"] as const;
export type DecisionStatus = (typeof DECISION_STATUSES)[number];

export const KEY_FILE_ROLES = ["target", "dependency", "test", "reference"] as const;
export type KeyFileRole = (typeof KEY_FILE_ROLES)[number];

export const VERIFICATION_STATUSES = ["verified", "unverified"] as const;
export type VerificationStatus = (typeof VERIFICATION_STATUSES)[number];

export interface LedgerDecision {
  id: string;
  statement: string;
  status: DecisionStatus;
  supersedes?: string;
  paths: string[];
  why?: string;
  evidence_refs?: string[];
}

export interface LedgerInvariant {
  statement: string;
  paths: string[];
  /** Stamped deterministically by code from whether the delta had human user prose. */
  authority: "human" | "assistant";
  evidence_refs?: string[];
}

export interface LedgerDeadEnd {
  approach: string;
  reason: string;
  paths: string[];
  evidence_refs?: string[];
}

export interface LedgerKeyFile {
  path: string;
  role: KeyFileRole;
}

/** Causes, thresholds, ids, numbers: facts a resumed agent would otherwise guess. */
export interface CriticalContextItem {
  text: string;
  refs: string[];
}

export interface ModifiedFile {
  path: string;
  change: string;
  refs: string[];
}

export interface VerificationItem {
  text: string;
  status: VerificationStatus;
  command?: string;
  result?: string;
  refs: string[];
}

export interface CriticalToolCall {
  /** Tool call id on model output; canonicalized to its toolResult/bashExecution entryId by applyRefRules. */
  ref: string;
  why: string;
}

export interface Continuation {
  goal: string;
  approach: string;
  next_step: string;
}

export interface RollingState {
  completed: string[];
  in_progress: string[];
  open_issues: string[];
}

interface EntryEnvelope {
  coverage_start_id: string | null;
  coverage_end_id: string;
  has_human_turn: boolean;
  git_head: string | null;
  dirty_files: string[];
  producer_model: string;
}

/** Reduced semantic payload: what the reducer, renderer and fork compiler consume. */
export interface ReducedGraft {
  topics: string[];
  decisions: LedgerDecision[];
  pitfalls: LedgerPitfall[];
  invariants: LedgerInvariant[];
  dead_ends: LedgerDeadEnd[];
  key_files: LedgerKeyFile[];
  critical_context: CriticalContextItem[];
  modified_files: ModifiedFile[];
  verification: VerificationItem[];
  summary: string;
  critical_tool_calls: CriticalToolCall[];
  continuation: Continuation;
  rolling_state: RollingState;
}

export interface GraftEntry extends EntryEnvelope, ReducedGraft {
  schema_version: typeof ENTRY_SCHEMA_VERSION;
}

/** LLM-owned delta fields: canonical v2 shape, all required. */
export type GraftDeltaFields = ReducedGraft;

export interface StoredGraftEntry {
  entryId: string;
  timestamp: string;
  data: GraftEntry;
}

export const MAX_TOPICS = 8;
export const MAX_DECISIONS = 24;
export const MAX_INVARIANTS = 16;
export const MAX_DEAD_ENDS = 16;
export const MAX_KEY_FILES = 24;
export const MAX_CRITICAL_CONTEXT = 16;
export const MAX_MODIFIED_FILES = 24;
export const MAX_VERIFICATION = 16;
export const MAX_ROLLING_ITEMS = 16;
export const MAX_PATHS_PER_ITEM = 12;
export const MAX_REFS_PER_ITEM = 8;
export const MAX_TEXT_CHARS = 500;
export const MAX_WHY_CHARS = 300;
export const MAX_SHORT_CHARS = 120;
export const MAX_SUMMARY_CHARS = 1_500;
export const MAX_CRITICAL_TOOL_CALLS = 8;
export const MAX_TOOL_WHY_CHARS = 160;

export const DECISION_STATUS_SET = new Set<string>(DECISION_STATUSES);
export const KEY_FILE_ROLE_SET = new Set<string>(KEY_FILE_ROLES);

export function isRecord(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === "object" && !Array.isArray(value);
}

function isStringArray(value: unknown): value is string[] {
  return Array.isArray(value) && value.every((item) => typeof item === "string");
}

function isOptionalStringArray(value: unknown): boolean {
  return value === undefined || isStringArray(value);
}

export function emptyContinuation(): Continuation {
  return { goal: "", approach: "", next_step: "" };
}

export function emptyReduced(): ReducedGraft {
  return {
    topics: [],
    decisions: [],
    pitfalls: [],
    invariants: [],
    dead_ends: [],
    key_files: [],
    critical_context: [],
    modified_files: [],
    verification: [],
    summary: "",
    critical_tool_calls: [],
    continuation: emptyContinuation(),
    rolling_state: { completed: [], in_progress: [], open_issues: [] },
  };
}

function validRolling(rs: unknown): boolean {
  return isRecord(rs) && isStringArray(rs.completed) && isStringArray(rs.in_progress) && isStringArray(rs.open_issues);
}

/** Structural validation for `pi-graft.v2` entries. */
export function isGraftEntry(value: unknown): value is GraftEntry {
  if (!isRecord(value) || value.schema_version !== ENTRY_SCHEMA_VERSION) return false;
  if (value.coverage_start_id !== null && typeof value.coverage_start_id !== "string") return false;
  if (typeof value.coverage_end_id !== "string" || value.coverage_end_id.length === 0) return false;
  if (typeof value.has_human_turn !== "boolean") return false;
  if (value.git_head !== null && typeof value.git_head !== "string") return false;
  if (!isStringArray(value.dirty_files)) return false;
  if (typeof value.producer_model !== "string" || value.producer_model.length === 0) return false;
  if (!isStringArray(value.topics)) return false;
  if (!validRolling(value.rolling_state)) return false;

  if (!Array.isArray(value.decisions)) return false;
  for (const item of value.decisions) {
    if (!isRecord(item)) return false;
    if (typeof item.id !== "string" || item.id.length === 0) return false;
    if (typeof item.statement !== "string" || item.statement.length === 0) return false;
    if (typeof item.status !== "string" || !DECISION_STATUS_SET.has(item.status)) return false;
    if (item.supersedes !== undefined && typeof item.supersedes !== "string") return false;
    if (!isStringArray(item.paths)) return false;
    if (item.why !== undefined && typeof item.why !== "string") return false;
    if (!isOptionalStringArray(item.evidence_refs)) return false;
  }

  if (!Array.isArray(value.pitfalls)) return false;
  for (const item of value.pitfalls) {
    if (!isRecord(item)) return false;
    if (typeof item.id !== "string" || item.id.length === 0) return false;
    if (typeof item.statement !== "string" || item.statement.length === 0) return false;
    if (item.trigger !== undefined && typeof item.trigger !== "string") return false;
    if (item.consequence !== undefined && typeof item.consequence !== "string") return false;
    if (typeof item.status !== "string" || !PITFALL_STATUS_SET.has(item.status)) return false;
    if (item.supersedes !== undefined && typeof item.supersedes !== "string") return false;
    if (!isStringArray(item.paths)) return false;
    if (!isOptionalStringArray(item.evidence_refs)) return false;
  }

  if (!Array.isArray(value.invariants)) return false;
  for (const item of value.invariants) {
    if (!isRecord(item)) return false;
    if (typeof item.statement !== "string" || item.statement.length === 0) return false;
    if (!isStringArray(item.paths)) return false;
    if (item.authority !== "human" && item.authority !== "assistant") return false;
    if (!isOptionalStringArray(item.evidence_refs)) return false;
  }

  if (!Array.isArray(value.dead_ends)) return false;
  for (const item of value.dead_ends) {
    if (!isRecord(item)) return false;
    if (typeof item.approach !== "string" || item.approach.length === 0) return false;
    if (typeof item.reason !== "string" || item.reason.length === 0) return false;
    if (!isStringArray(item.paths)) return false;
    if (!isOptionalStringArray(item.evidence_refs)) return false;
  }

  if (!Array.isArray(value.key_files)) return false;
  for (const item of value.key_files) {
    if (!isRecord(item)) return false;
    if (typeof item.path !== "string" || item.path.length === 0) return false;
    if (typeof item.role !== "string" || !KEY_FILE_ROLE_SET.has(item.role)) return false;
  }

  if (!Array.isArray(value.critical_context)) return false;
  for (const item of value.critical_context) {
    if (!isRecord(item) || typeof item.text !== "string" || !item.text || !isStringArray(item.refs)) return false;
  }
  if (!Array.isArray(value.modified_files)) return false;
  for (const item of value.modified_files) {
    if (!isRecord(item) || typeof item.path !== "string" || !item.path) return false;
    if (typeof item.change !== "string" || !isStringArray(item.refs)) return false;
  }
  if (!Array.isArray(value.verification)) return false;
  for (const item of value.verification) {
    if (!isRecord(item) || typeof item.text !== "string" || !item.text) return false;
    if (item.status !== "verified" && item.status !== "unverified") return false;
    if (item.command !== undefined && typeof item.command !== "string") return false;
    if (item.result !== undefined && typeof item.result !== "string") return false;
    if (!isStringArray(item.refs)) return false;
  }
  if (value.summary !== undefined && typeof value.summary !== "string") return false;
  if (value.critical_tool_calls !== undefined) {
    if (!Array.isArray(value.critical_tool_calls)) return false;
    for (const item of value.critical_tool_calls) {
      if (!isRecord(item) || typeof item.ref !== "string" || !item.ref || typeof item.why !== "string") return false;
    }
  }
  const c = value.continuation;
  if (!isRecord(c) || typeof c.goal !== "string" || typeof c.approach !== "string" || typeof c.next_step !== "string")
    return false;
  return true;
}

/** Finds the newest structurally valid ledger entry on a branch. */
export function findLatestEntry(branch: readonly SessionEntry[]): StoredGraftEntry | undefined {
  for (let i = branch.length - 1; i >= 0; i -= 1) {
    const entry = branch[i];
    if (entry.type !== "custom") continue;
    const custom = entry as CustomEntry;
    if (custom.customType !== ENTRY_CUSTOM_TYPE) continue;
    if (!isGraftEntry(custom.data)) continue;
    return { entryId: custom.id, timestamp: custom.timestamp, data: custom.data };
  }
  return undefined;
}

/** True when a reduced ledger carries no meaningful state to preserve. */
export function isEmptyReduced(reduced: ReducedGraft): boolean {
  const rs = reduced.rolling_state;
  const c = reduced.continuation;
  return (
    !c.goal.trim() &&
    !c.approach.trim() &&
    !c.next_step.trim() &&
    rs.completed.length === 0 &&
    rs.in_progress.length === 0 &&
    rs.open_issues.length === 0 &&
    reduced.decisions.length === 0 &&
    reduced.invariants.length === 0 &&
    reduced.pitfalls.length === 0 &&
    reduced.dead_ends.length === 0 &&
    reduced.critical_context.length === 0 &&
    reduced.modified_files.length === 0 &&
    reduced.verification.length === 0 &&
    !reduced.summary.trim() &&
    reduced.critical_tool_calls.length === 0
  );
}

/** `producer_model` of the watermark snapshot splice seeds into each fork. */
export const SEED_PRODUCER = "pi-graft/splice-seed";

export function isSeedEntry(entry: Pick<GraftEntry, "producer_model">): boolean {
  return entry.producer_model === SEED_PRODUCER;
}

/** Semantic payload of an entry (envelope stripped). */
export function semanticOf(entry: GraftEntry): ReducedGraft {
  return {
    topics: entry.topics,
    decisions: entry.decisions,
    pitfalls: entry.pitfalls,
    invariants: entry.invariants,
    dead_ends: entry.dead_ends,
    key_files: entry.key_files,
    critical_context: entry.critical_context,
    modified_files: entry.modified_files,
    verification: entry.verification,
    summary: entry.summary ?? "",
    critical_tool_calls: entry.critical_tool_calls ?? [],
    continuation: entry.continuation,
    rolling_state: entry.rolling_state,
  };
}

/**
 * Index just past the latest splice-seed watermark on a branch (0 when none):
 * entries before it are the fork's synthetic prefix + spliced tail.
 */
export function findSeedEndIndex(
  branch: readonly { id: string; type: string; customType?: unknown; data?: unknown }[],
): number {
  for (let i = branch.length - 1; i >= 0; i -= 1) {
    const e = branch[i]!;
    if (e.type !== "custom" || e.customType !== ENTRY_CUSTOM_TYPE) continue;
    const data = e.data;
    if (!isGraftEntry(data) || !isSeedEntry(data)) continue;
    const end = branch.findIndex((x) => x.id === data.coverage_end_id);
    if (end >= 0) return end + 1;
  }
  return 0;
}

export interface StampInput {
  coverageStartId: string | null;
  coverageEndId: string;
  hasHumanTurn: boolean;
  gitHead: string | null;
  dirtyFiles: string[];
  producerModel: string;
}

/** Stamps a reduced semantic payload into a full `pi-graft.v2` entry. */
export function stampGraftEntry(semantic: ReducedGraft, stamp: StampInput): GraftEntry {
  return {
    schema_version: ENTRY_SCHEMA_VERSION,
    coverage_start_id: stamp.coverageStartId,
    coverage_end_id: stamp.coverageEndId,
    has_human_turn: stamp.hasHumanTurn,
    git_head: stamp.gitHead,
    dirty_files: stamp.dirtyFiles,
    producer_model: stamp.producerModel,
    ...semantic,
  };
}
