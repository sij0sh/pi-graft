import { parsePitfalls } from "./pitfalls.ts";
import { cleanPaths, cleanRefs, cleanStringList, cleanText, mergeRefs } from "./schema-clean.ts";
import {
  type CriticalContextItem,
  type CriticalToolCall,
  DECISION_STATUS_SET,
  type DecisionStatus,
  type GraftDeltaFields,
  isRecord,
  KEY_FILE_ROLE_SET,
  type KeyFileRole,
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
  MAX_SHORT_CHARS,
  MAX_SUMMARY_CHARS,
  MAX_TEXT_CHARS,
  MAX_TOOL_WHY_CHARS,
  MAX_TOPICS,
  MAX_VERIFICATION,
  MAX_WHY_CHARS,
  type ModifiedFile,
  type VerificationItem,
} from "./schema-types.ts";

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

function collectList<T>(
  raw: unknown,
  max: number,
  key: (item: Record<string, unknown>) => string,
  build: (item: Record<string, unknown>) => T | undefined,
): T[] {
  const out: T[] = [];
  if (!Array.isArray(raw)) return out;
  const seen = new Set<string>();
  for (const item of raw) {
    if (out.length >= max) break;
    if (!isRecord(item)) continue;
    const k = key(item);
    if (!k || seen.has(k)) continue;
    seen.add(k);
    const built = build(item);
    if (built !== undefined) out.push(built);
  }
  return out;
}

export function parseGraftDeltaOutput(rawText: string): GraftDeltaFields {
  return parseGraftDelta(extractJsonObject(rawText));
}

/** Same as `parseGraftDeltaOutput`, over an already-parsed object (builder tool args). Strict v2 shape. */
export function parseGraftDelta(raw: Record<string, unknown>): GraftDeltaFields {
  if (!isRecord(raw.continuation) || !isRecord(raw.rolling_state)) {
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
      const decision: LedgerDecision = { id, statement, status, paths: cleanPaths(item.paths) };
      if (supersedes) decision.supersedes = supersedes;
      if (why) decision.why = why;
      if (item.evidence_refs !== undefined) decision.evidence_refs = cleanRefs(item.evidence_refs);
      decisions.push(decision);
    }
  }

  const pitfalls = parsePitfalls(raw.pitfalls, {
    cleanText,
    cleanPaths,
    cleanRefs,
    mergeRefs,
    maxTextChars: MAX_TEXT_CHARS,
    maxWhyChars: MAX_WHY_CHARS,
  });

  const invariants: LedgerInvariant[] = collectList(
    raw.invariants,
    MAX_INVARIANTS,
    (item) => cleanText(item.statement, MAX_TEXT_CHARS),
    (item) => ({
      statement: cleanText(item.statement, MAX_TEXT_CHARS),
      paths: cleanPaths(item.paths),
      authority: item.authority === "human" ? ("human" as const) : ("assistant" as const),
      ...(item.evidence_refs !== undefined ? { evidence_refs: cleanRefs(item.evidence_refs) } : {}),
    }),
  );

  const dead_ends: LedgerDeadEnd[] = collectList(
    raw.dead_ends,
    MAX_DEAD_ENDS,
    (item) => `${cleanText(item.approach, MAX_TEXT_CHARS)}::${cleanText(item.reason, MAX_TEXT_CHARS)}`,
    (item) => {
      const approach = cleanText(item.approach, MAX_TEXT_CHARS);
      const reason = cleanText(item.reason, MAX_TEXT_CHARS);
      if (!approach || !reason) return undefined;
      return {
        approach,
        reason,
        paths: cleanPaths(item.paths),
        ...(item.evidence_refs !== undefined ? { evidence_refs: cleanRefs(item.evidence_refs) } : {}),
      };
    },
  );

  const key_files: LedgerKeyFile[] = collectList(
    raw.key_files,
    MAX_KEY_FILES,
    (item) => (typeof item.path === "string" ? item.path.trim().replace(/^\.\//, "") : ""),
    (item) => {
      const rawRole = typeof item.role === "string" ? item.role.trim().toLowerCase() : "reference";
      const role: KeyFileRole = KEY_FILE_ROLE_SET.has(rawRole) ? (rawRole as KeyFileRole) : "reference";
      return { path: cleanText(item.path, 240), role };
    },
  );

  const critical_context: CriticalContextItem[] = collectList(
    raw.critical_context,
    MAX_CRITICAL_CONTEXT,
    (item) => cleanText(item.text, MAX_TEXT_CHARS),
    (item) => ({ text: cleanText(item.text, MAX_TEXT_CHARS), refs: cleanRefs(item.refs) }),
  );

  const modified_files: ModifiedFile[] = collectList(
    raw.modified_files,
    MAX_MODIFIED_FILES,
    (item) => (typeof item.path === "string" ? item.path.trim().replace(/^\.\//, "").slice(0, 240) : ""),
    (item) => ({
      path: (typeof item.path === "string" ? item.path.trim().replace(/^\.\//, "") : "").slice(0, 240),
      change: cleanText(item.change, MAX_SHORT_CHARS * 2),
      refs: cleanRefs(item.refs),
    }),
  );

  const verification: VerificationItem[] = collectList(
    raw.verification,
    MAX_VERIFICATION,
    (item) => cleanText(item.text, MAX_TEXT_CHARS),
    (item) => {
      const command = cleanText(item.command, 240);
      const result = cleanText(item.result, MAX_SHORT_CHARS * 2);
      return {
        text: cleanText(item.text, MAX_TEXT_CHARS),
        status: item.status === "verified" ? ("verified" as const) : ("unverified" as const),
        ...(command ? { command } : {}),
        ...(result ? { result } : {}),
        refs: cleanRefs(item.refs),
      };
    },
  );

  const summary = cleanText(raw.summary, MAX_SUMMARY_CHARS);
  const critical_tool_calls: CriticalToolCall[] = collectList(
    raw.critical_tool_calls,
    MAX_CRITICAL_TOOL_CALLS,
    (item) => cleanText(item.ref, 64),
    (item) => ({
      ref: cleanText(item.ref, 64),
      why: cleanText(item.why, MAX_TOOL_WHY_CHARS),
    }),
  );

  const rs = raw.rolling_state;
  const c = raw.continuation;
  const rolling_state = {
    completed: cleanStringList(rs.completed, MAX_ROLLING_ITEMS, MAX_SHORT_CHARS * 2),
    in_progress: cleanStringList(rs.in_progress, MAX_ROLLING_ITEMS, MAX_SHORT_CHARS * 2),
    open_issues: cleanStringList(rs.open_issues, MAX_ROLLING_ITEMS, MAX_SHORT_CHARS * 2),
  };
  const continuation = {
    goal: cleanText(c.goal, MAX_TEXT_CHARS),
    approach: cleanText(c.approach, MAX_TEXT_CHARS),
    next_step: cleanText(c.next_step, MAX_TEXT_CHARS),
  };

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
    summary,
    critical_tool_calls,
    continuation,
    rolling_state,
  };
}
