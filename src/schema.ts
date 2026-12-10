import type { CustomEntry, SessionEntry } from "@earendil-works/pi-coding-agent";

/**
 * Ledger wire format. `pi-graft.v2` is written; `pi-graft.v1` and the legacy
 * `pi-reel.v1` are read and upgraded in memory (`toGraftEntry`), so a v1
 * lineage folds into the same v2 reducer with empty new fields.
 */
export const ENTRY_CUSTOM_TYPE = "pi-graft.v2";
export const ENTRY_CUSTOM_TYPE_V1 = "pi-graft.v1";
/** Older wire names accepted on read for mixed-install migration. */
export const LEGACY_ENTRY_CUSTOM_TYPES = [ENTRY_CUSTOM_TYPE_V1, "pi-reel.v1"] as const;
export function isEntryCustomType(value: string): boolean {
  return value === ENTRY_CUSTOM_TYPE || (LEGACY_ENTRY_CUSTOM_TYPES as readonly string[]).includes(value);
}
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
  /** Rationale / cause behind the decision (v2). */
  why?: string;
  /** Session entry ids backing the item (v2). */
  evidence_refs?: string[];
}

export interface LedgerPitfall {
  statement: string;
  paths: string[];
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

/** Causes, thresholds, ids, numbers: facts a resumed agent would otherwise guess (v2). */
export interface CriticalContextItem {
  text: string;
  refs: string[];
}

/** File the session changed, with what changed (v2). `key_files` stays for orientation. */
export interface ModifiedFile {
  path: string;
  change: string;
  refs: string[];
}

/** Command/result ledger (v2). `verified` survives only with a toolResult ref (code check). */
export interface VerificationItem {
  text: string;
  status: VerificationStatus;
  command?: string;
  result?: string;
  refs: string[];
}

/** Replaces v1 `rolling_state.goal` / `next_step`. */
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

/** v1 rolling state (goal/next_step moved to `continuation` in v2). */
export interface RollingStateV1 extends RollingState {
  goal: string;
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

interface EntryEnvelope {
  // Code-owned envelope (never LLM-generated)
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
  continuation: Continuation;
  rolling_state: RollingState;
  recover_hints?: RecoverHints;
}

export interface GraftEntry extends EntryEnvelope, ReducedGraft {
  schema_version: typeof ENTRY_SCHEMA_VERSION;
}

/** Legacy v1 wire shape (read-only). */
export interface GraftEntryV1 extends EntryEnvelope {
  schema_version: 1;
  topics: string[];
  decisions: LedgerDecision[];
  pitfalls: LedgerPitfall[];
  invariants: LedgerInvariant[];
  dead_ends: LedgerDeadEnd[];
  key_files: LedgerKeyFile[];
  rolling_state: RollingStateV1;
  recover_hints?: RecoverHints;
}

export type AnyGraftEntry = GraftEntry | GraftEntryV1;

/**
 * LLM-owned delta fields (annotator JSON or builder `submit_checkpoint`).
 * Lenient: v1-shaped deltas (`rolling_state.goal/next_step`, no new fields)
 * are accepted and normalized by `normalizeDelta`.
 */
export interface GraftDeltaFields {
  topics: string[];
  decisions: LedgerDecision[];
  pitfalls: LedgerPitfall[];
  invariants: Array<string | LedgerInvariant>;
  dead_ends: Array<LedgerDeadEnd | { approach: string; reason: string; paths?: string[]; evidence_refs?: string[] }>;
  key_files: LedgerKeyFile[];
  critical_context?: CriticalContextItem[];
  modified_files?: ModifiedFile[];
  verification?: VerificationItem[];
  continuation?: Continuation;
  rolling_state: RollingState & Partial<Pick<RollingStateV1, "goal" | "next_step">>;
  recover_hints?: RecoverHints;
}

export interface StoredGraftEntry {
  entryId: string;
  timestamp: string;
  data: GraftEntry;
}

export const MAX_TOPICS = 8;
const MAX_RECOVER_PATHS = 12;
const MAX_RECOVER_QUERIES = 4;
export const MAX_DECISIONS = 24;
export const MAX_PITFALLS = 16;
export const MAX_INVARIANTS = 16;
export const MAX_DEAD_ENDS = 16;
const MAX_KEY_FILES = 24;
export const MAX_CRITICAL_CONTEXT = 16;
export const MAX_MODIFIED_FILES = 24;
export const MAX_VERIFICATION = 16;
const MAX_ROLLING_ITEMS = 16;
const MAX_PATHS_PER_ITEM = 12;
const MAX_REFS_PER_ITEM = 8;
const MAX_TEXT_CHARS = 500;
const MAX_WHY_CHARS = 300;
const MAX_SHORT_CHARS = 120;

const DECISION_STATUS_SET = new Set<string>(DECISION_STATUSES);
const KEY_FILE_ROLE_SET = new Set<string>(KEY_FILE_ROLES);

function isRecord(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === "object" && !Array.isArray(value);
}

function isStringArray(value: unknown): value is string[] {
  return Array.isArray(value) && value.every((item) => typeof item === "string");
}

function isOptionalStringArray(value: unknown): boolean {
  return value === undefined || isStringArray(value);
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

function cleanRefs(value: unknown): string[] {
  return cleanStringList(value, MAX_REFS_PER_ITEM, 64);
}

function mergeRefs(a: readonly string[] | undefined, b: readonly string[] | undefined): string[] {
  return cleanRefs([...(a ?? []), ...(b ?? [])]);
}

function cleanAuthority(value: unknown, hasHumanTurn: boolean): "human" | "assistant" {
  if (value === "human" || value === "assistant") return value;
  return hasHumanTurn ? "human" : "assistant";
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
    continuation: emptyContinuation(),
    rolling_state: { completed: [], in_progress: [], open_issues: [] },
  };
}

// ---------------------------------------------------------------- validation

function validCommon(value: Record<string, unknown>): boolean {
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
    if (item.why !== undefined && typeof item.why !== "string") return false;
    if (!isOptionalStringArray(item.evidence_refs)) return false;
  }

  if (!Array.isArray(value.pitfalls)) return false;
  for (const item of value.pitfalls) {
    if (!isRecord(item)) return false;
    if (typeof item.statement !== "string" || item.statement.length === 0) return false;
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

  if (value.recover_hints !== undefined) {
    const h = value.recover_hints;
    if (!isRecord(h) || !isStringArray(h.paths) || !isStringArray(h.topics) || !isStringArray(h.queries)) return false;
  }
  return true;
}

function validRolling(rs: unknown, v1: boolean): boolean {
  if (!isRecord(rs)) return false;
  if (!isStringArray(rs.completed) || !isStringArray(rs.in_progress) || !isStringArray(rs.open_issues)) return false;
  if (v1 && (typeof rs.goal !== "string" || typeof rs.next_step !== "string")) return false;
  return true;
}

/** Structural validation for legacy `pi-graft.v1` entries. */
export function isGraftEntryV1(value: unknown): value is GraftEntryV1 {
  if (!isRecord(value) || value.schema_version !== 1) return false;
  return validCommon(value) && validRolling(value.rolling_state, true);
}

/** Structural validation for `pi-graft.v2` entries. */
export function isGraftEntry(value: unknown): value is GraftEntry {
  if (!isRecord(value) || value.schema_version !== ENTRY_SCHEMA_VERSION) return false;
  if (!validCommon(value) || !validRolling(value.rolling_state, false)) return false;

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
  const c = value.continuation;
  if (!isRecord(c) || typeof c.goal !== "string" || typeof c.approach !== "string" || typeof c.next_step !== "string") {
    return false;
  }
  return true;
}

/** v1 → v2 in memory: goal/next_step move to `continuation`, new fields start empty. */
export function upgradeEntry(entry: AnyGraftEntry): GraftEntry {
  if (entry.schema_version === ENTRY_SCHEMA_VERSION) return entry;
  const { rolling_state, schema_version: _v, ...rest } = entry;
  return {
    ...rest,
    schema_version: ENTRY_SCHEMA_VERSION,
    critical_context: [],
    modified_files: [],
    verification: [],
    continuation: { goal: rolling_state.goal, approach: "", next_step: rolling_state.next_step },
    rolling_state: {
      completed: rolling_state.completed,
      in_progress: rolling_state.in_progress,
      open_issues: rolling_state.open_issues,
    },
  };
}

/** Validates v2 (or v1, upgraded) entry data; `undefined` when neither. */
export function toGraftEntry(value: unknown): GraftEntry | undefined {
  if (isGraftEntry(value)) return value;
  if (isGraftEntryV1(value)) return upgradeEntry(value);
  return undefined;
}

/** Normalizes optional `recover_hints`; `undefined` when absent or empty. */
export function cleanRecoverHints(value: unknown): RecoverHints | undefined {
  if (!isRecord(value)) return undefined;
  const hints: RecoverHints = {
    paths: cleanPaths(value.paths).slice(0, MAX_RECOVER_PATHS),
    topics: cleanStringList(
      Array.isArray(value.topics)
        ? value.topics.map((t) => (typeof t === "string" ? t.toLowerCase() : t))
        : value.topics,
      MAX_TOPICS,
      64,
    ),
    queries: cleanStringList(value.queries, MAX_RECOVER_QUERIES, 240),
  };
  return hints.paths.length + hints.topics.length + hints.queries.length > 0 ? hints : undefined;
}

/** Finds the newest structurally valid ledger entry on a branch (v1/legacy upgraded). */
export function findLatestEntry(branch: readonly SessionEntry[]): StoredGraftEntry | undefined {
  for (let i = branch.length - 1; i >= 0; i -= 1) {
    const entry = branch[i];
    if (entry.type !== "custom") continue;
    const custom = entry as CustomEntry;
    if (!isEntryCustomType(custom.customType)) continue;
    const data = toGraftEntry(custom.data);
    if (!data) continue;
    return { entryId: custom.id, timestamp: custom.timestamp, data };
  }
  return undefined;
}

// ---------------------------------------------------------------- evidence refs

export interface RefTarget {
  entryId: string;
  /** Message role (`user`, `assistant`, `toolResult`, `bashExecution`, ...) or entry type. */
  role: string;
}

/** Ref key (entry id or tool call id) → canonical entry. */
export type RefIndex = ReadonlyMap<string, RefTarget>;

/** Serializable form for detached-worker jobs. */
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
  /** Items dropped for citing an unknown ref. */
  rejected: number;
  /** `verified` items downgraded for lacking a toolResult ref. */
  downgraded: number;
}

/**
 * Code-side evidence rules (no LLM):
 *  - any ref unknown to `index` rejects its item; known refs canonicalize
 *    to entry ids;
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
  for (const item of delta.verification ?? []) {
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
      invariants: keep(
        delta.invariants,
        (i) => (typeof i === "string" ? undefined : i.evidence_refs),
        (i, refs) => (typeof i === "string" ? i : { ...i, evidence_refs: refs }),
      ),
      dead_ends: keep(delta.dead_ends, (d) => d.evidence_refs, withRefs),
      critical_context: keep(
        delta.critical_context ?? [],
        (c) => c.refs,
        (c, refs) => ({ ...c, refs }),
      ),
      modified_files: keep(
        delta.modified_files ?? [],
        (m) => m.refs,
        (m, refs) => ({ ...m, refs }),
      ),
      verification,
    },
  };
}

// ---------------------------------------------------------------- parsing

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
 * True when text opens a JSON object that never closes: the signature of an
 * output-capped reply even when the provider reports `stop` (silent clamp).
 */
export function looksTruncatedJson(rawText: string): boolean {
  const text = rawText.trim().replace(/^```(?:json)?\s*/i, "");
  const start = text.indexOf("{");
  if (start === -1) return false;
  let depth = 0;
  let inString = false;
  let escaped = false;
  for (let i = start; i < text.length; i += 1) {
    const ch = text[i];
    if (inString) {
      if (escaped) escaped = false;
      else if (ch === "\\") escaped = true;
      else if (ch === '"') inString = false;
      continue;
    }
    if (ch === '"') inString = true;
    else if (ch === "{" || ch === "[") depth += 1;
    else if (ch === "}" || ch === "]") {
      depth -= 1;
      if (depth === 0) return false;
    }
  }
  return depth > 0;
}

/**
 * Parses and normalizes LLM-owned delta fields from raw text. Rejects output
 * missing both `continuation` and `rolling_state`; clamps so noisy
 * completions cannot bloat the session JSONL.
 */
export function parseGraftDeltaOutput(rawText: string): GraftDeltaFields {
  return parseGraftDelta(extractJsonObject(rawText));
}

/** Same as `parseGraftDeltaOutput`, over an already-parsed object (builder tool args). */
export function parseGraftDelta(raw: Record<string, unknown>): GraftDeltaFields {
  if (!isRecord(raw.rolling_state) && !isRecord(raw.continuation)) {
    throw new Error("Checkpoint JSON is missing required 'continuation' / 'rolling_state' object");
  }

  const topics = cleanStringList(
    Array.isArray(raw.topics) ? raw.topics.map((t) => (typeof t === "string" ? t.toLowerCase() : t)) : raw.topics,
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
      const status: DecisionStatus = DECISION_STATUS_SET.has(rawStatus) ? (rawStatus as DecisionStatus) : "active";
      const rawId = cleanText(item.id, 24);
      const statement = cleanText(item.statement, MAX_TEXT_CHARS);
      const isRetirementStub = !statement && Boolean(rawId) && (status === "superseded" || status === "rejected");
      if (!statement && !isRetirementStub) continue;
      const candidateId = rawId || `D${decisions.length + 1}`;
      const id = seenIds.has(candidateId) ? `D${decisions.length + 1}` : candidateId;
      seenIds.add(id);
      const supersedes = cleanText(item.supersedes, 24);
      const why = cleanText(item.why, MAX_WHY_CHARS);
      const decision: LedgerDecision = {
        id,
        statement,
        status,
        paths: cleanPaths(item.paths),
      };
      if (supersedes) decision.supersedes = supersedes;
      if (why) decision.why = why;
      if (item.evidence_refs !== undefined) decision.evidence_refs = cleanRefs(item.evidence_refs);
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
      pitfalls.push({
        statement,
        paths: cleanPaths(item.paths),
        ...(item.evidence_refs !== undefined ? { evidence_refs: cleanRefs(item.evidence_refs) } : {}),
      });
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
          authority: item.authority === "human" || item.authority === "assistant" ? item.authority : "assistant",
          ...(item.evidence_refs !== undefined ? { evidence_refs: cleanRefs(item.evidence_refs) } : {}),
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
      dead_ends.push({
        approach,
        reason,
        paths: cleanPaths(item.paths),
        ...(item.evidence_refs !== undefined ? { evidence_refs: cleanRefs(item.evidence_refs) } : {}),
      });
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
      const role: KeyFileRole = KEY_FILE_ROLE_SET.has(rawRole) ? (rawRole as KeyFileRole) : "reference";
      key_files.push({ path: path.slice(0, 240), role });
    }
  }

  const critical_context: CriticalContextItem[] = [];
  if (Array.isArray(raw.critical_context)) {
    const seen = new Set<string>();
    for (const item of raw.critical_context) {
      if (critical_context.length >= MAX_CRITICAL_CONTEXT) break;
      const text = cleanText(isRecord(item) ? item.text : item, MAX_TEXT_CHARS);
      if (!text || seen.has(text)) continue;
      seen.add(text);
      critical_context.push({ text, refs: cleanRefs(isRecord(item) ? item.refs : undefined) });
    }
  }

  const modified_files: ModifiedFile[] = [];
  if (Array.isArray(raw.modified_files)) {
    const seen = new Set<string>();
    for (const item of raw.modified_files) {
      if (modified_files.length >= MAX_MODIFIED_FILES) break;
      if (!isRecord(item)) continue;
      const path = typeof item.path === "string" ? item.path.trim().replace(/^\.\//, "").slice(0, 240) : "";
      if (!path || seen.has(path)) continue;
      seen.add(path);
      modified_files.push({ path, change: cleanText(item.change, MAX_SHORT_CHARS * 2), refs: cleanRefs(item.refs) });
    }
  }

  const verification: VerificationItem[] = [];
  if (Array.isArray(raw.verification)) {
    const seen = new Set<string>();
    for (const item of raw.verification) {
      if (verification.length >= MAX_VERIFICATION) break;
      if (!isRecord(item)) continue;
      const text = cleanText(item.text, MAX_TEXT_CHARS);
      if (!text || seen.has(text)) continue;
      seen.add(text);
      const command = cleanText(item.command, 240);
      const result = cleanText(item.result, MAX_SHORT_CHARS * 2);
      verification.push({
        text,
        status: item.status === "verified" ? "verified" : "unverified",
        ...(command ? { command } : {}),
        ...(result ? { result } : {}),
        refs: cleanRefs(item.refs),
      });
    }
  }

  const rs = isRecord(raw.rolling_state) ? raw.rolling_state : {};
  const c = isRecord(raw.continuation) ? raw.continuation : {};
  const rolling_state: GraftDeltaFields["rolling_state"] = {
    completed: cleanStringList(rs.completed, MAX_ROLLING_ITEMS, MAX_SHORT_CHARS * 2),
    in_progress: cleanStringList(rs.in_progress, MAX_ROLLING_ITEMS, MAX_SHORT_CHARS * 2),
    open_issues: cleanStringList(rs.open_issues, MAX_ROLLING_ITEMS, MAX_SHORT_CHARS * 2),
  };
  // v1-shaped output: goal/next_step under rolling_state.
  const continuation: Continuation = {
    goal: cleanText(c.goal, MAX_TEXT_CHARS) || cleanText(rs.goal, MAX_TEXT_CHARS),
    approach: cleanText(c.approach, MAX_TEXT_CHARS),
    next_step: cleanText(c.next_step, MAX_TEXT_CHARS) || cleanText(rs.next_step, MAX_TEXT_CHARS),
  };

  const recover_hints = cleanRecoverHints(raw.recover_hints);
  return {
    topics,
    decisions,
    pitfalls,
    invariants,
    dead_ends,
    key_files,
    critical_context,
    modified_files,
    verification,
    continuation,
    rolling_state,
    ...(recover_hints ? { recover_hints } : {}),
  };
}

// ---------------------------------------------------------------- merge

function normalizeDeltaInvariants(items: GraftDeltaFields["invariants"], hasHumanTurn: boolean): LedgerInvariant[] {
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
        ...(item.evidence_refs?.length ? { evidence_refs: item.evidence_refs } : {}),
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
    ...(d.evidence_refs?.length ? { evidence_refs: d.evidence_refs } : {}),
  }));
}

/** Delta continuation: explicit `continuation`, else v1 `rolling_state.goal/next_step`. */
function deltaContinuation(delta: GraftDeltaFields): Continuation {
  return {
    goal: delta.continuation?.goal ?? delta.rolling_state.goal ?? "",
    approach: delta.continuation?.approach ?? "",
    next_step: delta.continuation?.next_step ?? delta.rolling_state.next_step ?? "",
  };
}

function rollingOf(rs: GraftDeltaFields["rolling_state"]): RollingState {
  return { completed: rs.completed, in_progress: rs.in_progress, open_issues: rs.open_issues };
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
    // Latest change wins and moves to the end (newest last).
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
    // A re-run replaces the earlier record (status/result are point-in-time).
    byKey.delete(keyOf(item));
    byKey.set(keyOf(item), { ...item, refs: [...item.refs] });
  }
  return [...byKey.values()].slice(-MAX_VERIFICATION);
}

/** Tolerates v1-shaped reduced state (callers outside the reducer, older fixtures). */
export function normalizeReduced(r: ReducedGraft): ReducedGraft {
  const rs = r.rolling_state as RollingState & Partial<RollingStateV1>;
  return {
    ...r,
    critical_context: r.critical_context ?? [],
    modified_files: r.modified_files ?? [],
    verification: r.verification ?? [],
    continuation: r.continuation ?? { goal: rs.goal ?? "", approach: "", next_step: rs.next_step ?? "" },
    rolling_state: {
      completed: rs.completed ?? [],
      in_progress: rs.in_progress ?? [],
      open_issues: rs.open_issues ?? [],
    },
  };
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
 *
 * Decision ids are stable across the lineage: a delta that reuses an id for
 * a different active statement gets a fresh id instead of overwriting.
 *
 * Human-authority lock: a newly proposed invariant on a delta without a
 * human user turn is downgraded to a pitfall. Human invariants sort first
 * when clamping to MAX_INVARIANTS so assistant items can never evict them.
 */
export function mergeGraftFields(
  previousIn: ReducedGraft | undefined,
  delta: GraftDeltaFields,
  hasHumanTurn: boolean,
): ReducedGraft {
  const previous = previousIn ? normalizeReduced(previousIn) : undefined;
  const continuation = deltaContinuation(delta);
  const critical = delta.critical_context ?? [];
  const modified = delta.modified_files ?? [];
  const verification = delta.verification ?? [];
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
      critical_context: mergeCritical([], critical),
      modified_files: mergeModified([], modified),
      verification: mergeVerification([], verification),
      continuation,
      rolling_state: rollingOf(delta.rolling_state),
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
      // Id reused for a different decision: never overwrite, allocate a fresh id.
      incoming = { ...item, id: nextDecisionId(decisionsById.keys()) };
    }
    if (!incoming.statement) continue;
    if (existingStatements.has(incoming.statement)) continue;
    existingStatements.add(incoming.statement);
    decisionsById.set(incoming.id, incoming);
    decisionOrder.push(incoming.id);
  }
  const decisions = decisionOrder.map((id) => decisionsById.get(id)!).slice(-MAX_DECISIONS);

  const pitfalls: LedgerPitfall[] = [];
  const seenPitfalls = new Map<string, LedgerPitfall>();
  for (const item of [...previous.pitfalls, ...delta.pitfalls]) {
    const existing = seenPitfalls.get(item.statement);
    if (existing) {
      existing.paths = cleanPaths([...existing.paths, ...item.paths]);
      if (item.evidence_refs?.length) existing.evidence_refs = mergeRefs(existing.evidence_refs, item.evidence_refs);
      continue;
    }
    const copy: LedgerPitfall = {
      statement: item.statement,
      paths: [...item.paths],
      ...(item.evidence_refs?.length ? { evidence_refs: [...item.evidence_refs] } : {}),
    };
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

  const candidateInvariants: LedgerInvariant[] = previous.invariants.map((i) => ({ ...i }));
  for (const inv of normalizeDeltaInvariants(delta.invariants, hasHumanTurn)) {
    if (inv.authority !== "human" && !hasHumanTurn) continue; // demoted above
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
    completed:
      delta.rolling_state.completed.length > 0 ? delta.rolling_state.completed : previous.rolling_state.completed,
    in_progress: delta.rolling_state.in_progress,
    open_issues: delta.rolling_state.open_issues,
  };

  return {
    topics,
    decisions,
    pitfalls: capPitfalls(pitfalls),
    invariants,
    dead_ends: dead_ends.slice(-MAX_DEAD_ENDS),
    key_files,
    critical_context: mergeCritical(previous.critical_context, critical),
    modified_files: mergeModified(previous.modified_files, modified),
    verification: mergeVerification(previous.verification, verification),
    continuation: {
      goal: continuation.goal || previous.continuation.goal,
      approach: continuation.approach || previous.continuation.approach,
      next_step: continuation.next_step,
    },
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
    reduced.verification.length === 0
  );
}

/** `producer_model` of the watermark snapshot splice seeds into each fork. */
export const SEED_PRODUCER = "pi-graft/splice-seed";

export function isSeedEntry(entry: Pick<GraftEntry, "producer_model">): boolean {
  return entry.producer_model === SEED_PRODUCER;
}

/** Semantic payload of an entry (envelope and momentary hints stripped unless asked). */
export function semanticOf(entry: GraftEntry, withHints = false): ReducedGraft {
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
    continuation: entry.continuation,
    rolling_state: entry.rolling_state,
    ...(withHints && entry.recover_hints ? { recover_hints: entry.recover_hints } : {}),
  };
}

/**
 * Folds oldest-ancestor-first lineage into one reduced snapshot. A splice
 * seed already carries the fully reduced state at fork time, so it resets
 * the accumulator instead of re-merging (re-merge is not idempotent).
 * v1 entries are upgraded first.
 */
export function reduceGraftEntries(entries: readonly AnyGraftEntry[]): ReducedGraft {
  let acc: ReducedGraft | undefined;
  for (const raw of entries) {
    const entry = upgradeEntry(raw);
    if (isSeedEntry(entry)) {
      acc = structuredClone(semanticOf(entry));
      continue;
    }
    acc = mergeGraftFields(acc, semanticOf(entry, true), entry.has_human_turn);
  }
  return acc ?? emptyReduced();
}

/**
 * Fork view. Nothing is path-filtered: decisions (active, plus retired ones
 * so every issued id stays visible), pitfalls, invariants, dead ends, critical
 * context, verification and modified files are always kept (count caps, newest
 * first) so facts about files not currently in play survive the fork.
 * `workingPaths` only orders pitfalls (in-scope win the cap) and drives
 * reactivation.
 *
 * Path-anchored reactivation: walk full S1..Sn lineage and recover items
 * evicted by MAX_* caps whenever `workingPaths` touches one of their paths.
 */
/** Pitfall statements about a numeric threshold/limit (e.g. "20% splice threshold"). */
const THRESHOLD_PITFALL = /\d\s*%|\b(threshold|limit)s?\b/i;

export function selectForFork(lineageIn: readonly AnyGraftEntry[], workingPaths: readonly string[]): ReducedGraft {
  const lineage = lineageIn.map(upgradeEntry);
  const reduced = reduceGraftEntries(lineage);
  const activeDecisions = reduced.decisions.filter((d) => d.status === "active");
  // Retired ids ride first so the tail cap drops them before any active one.
  const retiredDecisions = reduced.decisions.filter((d) => d.status !== "active");
  if (workingPaths.length === 0)
    return { ...reduced, decisions: [...retiredDecisions, ...activeDecisions].slice(-MAX_DECISIONS) };
  const working = new Set(workingPaths.map((p) => p.trim().replace(/^\.\//, "")));
  const overlaps = (paths: readonly string[]): boolean => paths.some((p) => working.has(p.trim().replace(/^\.\//, "")));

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
  // Pitfalls: all kept; off-scope ride first so the tail cap drops them
  // before in-scope (empty paths and threshold/limit pitfalls count as in
  // scope: they constrain the session, not the file they cite) or reactivated ones.
  const inScope = (p: LedgerPitfall): boolean =>
    p.paths.length === 0 || overlaps(p.paths) || THRESHOLD_PITFALL.test(p.statement);
  return {
    ...reduced,
    // Tail-kept caps (`slice(-N)`): reactivated items go last so they survive.
    decisions: [...retiredDecisions, ...activeDecisions, ...reactivated.decisions].slice(-MAX_DECISIONS),
    pitfalls: [
      ...reduced.pitfalls.filter((p) => !inScope(p)),
      ...reduced.pitfalls.filter(inScope),
      ...reactivated.pitfalls,
    ].slice(-MAX_PITFALLS),
    invariants: [...reduced.invariants, ...reactivated.invariants].slice(0, MAX_INVARIANTS),
    dead_ends: [...reduced.dead_ends, ...reactivated.dead_ends].slice(-MAX_DEAD_ENDS),
  };
}
