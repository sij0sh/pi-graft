import { sanitizeForContext } from "./normalize.ts";
import { cleanText } from "./schema-clean.ts";
import { MAX_CRITICAL_CONTEXT, MAX_TEXT_CHARS, type ReducedGraft } from "./schema-types.ts";

/**
 * Pure first-checkpoint anchor carry-forward.
 *
 * When a session starts from a structured handoff brief (a prior fork,
 * native compaction summary, or user-pasted brief) and has no v2 `previous`
 * ledger entry yet, single-shot extraction over a long transcript can drop
 * an early root cause or identifier. This module deterministically carries
 * up to `MAX_CARRIED_ANCHORS` uncovered causal/constraint bullets from
 * immutable prior-brief sections into free `critical_context` slots without
 * adding an LLM call, touching legacy schemas, or evicting extracted items.
 */

export interface TextMessageLike {
  role?: unknown;
  content?: unknown;
}

const MAX_CARRIED_ANCHORS = 4;
const MIN_ANCHOR_CHARS = 25;
const MAX_CANDIDATE_CHARS = 360;

const HIGH_PRIORITY_SECTION =
  /^(?:#{1,3}\s+)?(verified notes|critical context|pitfalls|hard constraints|constraints(?:\s*&\s*preferences)?|invariants)\s*:?\s*$/i;
const LOW_PRIORITY_SECTION =
  /^(?:#{1,3}\s+)?(settled decisions|key decisions|abandoned approaches(?:\s*\([^)]*\))?|already done|done)\s*:?\s*$/i;
const ANY_SECTION_HEADER = /^(?:#{1,3}\s+\S|[A-Z][A-Za-z0-9 /&()-]{2,45}:\s*$)/;

const CAUSAL_SIGNAL =
  /(?:\b(because|caused|causes|root cause|traced|produced|triggers?|crashes?|corrupts?|concurrent|threshold|violating|must|never|preserve|abandoned|fallback|identical|prevents?|blocks?|breaks?|fails?)\b|→|->)/i;
const CAUSAL_SPLIT = /\s*(?:;|→|->|\bbecause\b)\s*/i;
const HARD_TOKEN = /\b[0-9a-f]{8,12}\b|\b\d+(?:\.\d+)?%/gi;
const WORD_RE = /[a-z0-9][a-z0-9._%-]{1,}/g;
const EDGE_PUNCT = /^[.,;:!?()[\]'"`]+|[.,;:!?()[\]'"`]+$/g;

const STOP_WORDS = new Set([
  "this",
  "that",
  "with",
  "from",
  "were",
  "have",
  "been",
  "into",
  "only",
  "also",
  "when",
  "they",
  "them",
  "their",
  "than",
  "then",
  "each",
  "more",
  "some",
  "such",
  "very",
  "still",
  "here",
  "there",
  "about",
  "after",
  "before",
  "under",
  "over",
  "while",
  "where",
  "which",
  "would",
  "should",
  "could",
  "does",
  "doing",
  "done",
  "used",
  "using",
  "same",
  "both",
  "made",
  "make",
  "just",
  "most",
  "actually",
]);

function salientTokens(text: string): Set<string> {
  const out = new Set<string>();
  for (const raw of text.toLowerCase().match(WORD_RE) ?? []) {
    const token = raw.replace(EDGE_PUNCT, "");
    if (!token) continue;
    if (/^\d+(?:\.\d+)?%$/.test(token) || (token.length >= 4 && !STOP_WORDS.has(token))) {
      out.add(token);
    }
  }
  return out;
}

function tokenCoverage(candidate: ReadonlySet<string>, covered: ReadonlySet<string>): number {
  if (candidate.size === 0) return 1;
  let hits = 0;
  for (const t of candidate) if (covered.has(t)) hits += 1;
  return hits / candidate.size;
}

function hasMissingHardToken(text: string, corpusLower: string): boolean {
  for (const match of text.match(HARD_TOKEN) ?? []) {
    const lower = match.toLowerCase();
    const isPercent = lower.endsWith("%");
    const isMixedHexId = lower.length >= 8 && /^[0-9a-f]+$/.test(lower) && /[a-f]/.test(lower) && /\d/.test(lower);
    if ((isPercent || isMixedHexId) && !corpusLower.includes(lower)) return true;
  }
  return false;
}

function hasUncoveredCausalClause(text: string, covered: ReadonlySet<string>): boolean {
  const parts = text
    .split(CAUSAL_SPLIT)
    .map((p) => p.trim())
    .filter(Boolean);
  if (parts.length < 2) return false;
  for (const clause of parts.slice(1)) {
    const tokens = salientTokens(clause);
    if (tokens.size >= 4 && tokenCoverage(tokens, covered) < 0.6) return true;
  }
  return false;
}

/** Plain text of the first user message in `messages` (empty when absent). */
export function extractOpeningUserText(messages: readonly TextMessageLike[]): string {
  for (const m of messages) {
    if (m?.role !== "user") continue;
    if (typeof m.content === "string") return m.content.trim();
    if (Array.isArray(m.content)) {
      const text = m.content
        .filter(
          (b): b is { type: string; text: string } =>
            Boolean(b) &&
            typeof b === "object" &&
            (b as { type?: unknown }).type === "text" &&
            typeof (b as { text?: unknown }).text === "string",
        )
        .map((b) => b.text)
        .join("\n")
        .trim();
      if (text) return text;
    }
  }
  return "";
}

/** High-signal causal/constraint bullets from immutable sections of an opening brief. */
export function extractBriefCandidates(openingText: string): string[] {
  if (!openingText.trim()) return [];
  const high: string[] = [];
  const low: string[] = [];
  const seen = new Set<string>();
  let priority: 0 | 1 | 2 = 0;

  for (const rawLine of openingText.split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line) continue;
    if (HIGH_PRIORITY_SECTION.test(line)) {
      priority = 1;
      continue;
    }
    if (LOW_PRIORITY_SECTION.test(line)) {
      priority = 2;
      continue;
    }
    if (!line.startsWith("- ") && !line.startsWith("* ") && ANY_SECTION_HEADER.test(line)) {
      priority = 0;
      continue;
    }
    if (priority === 0 || (!line.startsWith("- ") && !line.startsWith("* "))) continue;
    const body = line.replace(/^[-*]\s+(?:\[[xX]\]\s+)?/, "").trim();
    if (body.length < MIN_ANCHOR_CHARS || body.length > MAX_CANDIDATE_CHARS) continue;
    if (!CAUSAL_SIGNAL.test(body) || seen.has(body)) continue;
    seen.add(body);
    if (priority === 1) high.push(body);
    else low.push(body);
  }
  return [...high, ...low];
}

function activeCorpusText(semantic: ReducedGraft): string {
  const parts: string[] = [
    semantic.continuation.goal,
    semantic.continuation.approach,
    semantic.continuation.next_step,
    ...semantic.critical_context.map((c) => c.text),
    ...semantic.decisions.filter((d) => d.status === "active").map((d) => `${d.statement} ${d.why ?? ""}`),
    ...semantic.pitfalls.filter((p) => p.status !== "superseded").map((p) => p.statement),
    ...semantic.invariants.map((i) => i.statement),
    ...semantic.dead_ends.map((d) => `${d.approach} ${d.reason}`),
    ...semantic.rolling_state.completed,
  ];
  return parts.filter(Boolean).join(" ");
}

/**
 * First-checkpoint deterministic coverage net: carries uncovered causal bullets
 * from the opening brief (plus any unreplaced causal `superseded` pitfalls
 * emitted on a first checkpoint) into free `critical_context` slots.
 */
export function carryFirstCheckpointAnchors(
  semantic: ReducedGraft,
  openingText: string,
  cwd: string,
): { semantic: ReducedGraft; carried: number } {
  const room = Math.min(MAX_CARRIED_ANCHORS, MAX_CRITICAL_CONTEXT - semantic.critical_context.length);
  if (room <= 0) return { semantic, carried: 0 };

  const replacedIds = new Set(
    semantic.pitfalls
      .filter((p) => p.status !== "superseded")
      .map((p) => p.supersedes)
      .filter((id): id is string => typeof id === "string" && id.length > 0),
  );
  const unreplacedSuperseded = semantic.pitfalls
    .filter(
      (p) =>
        p.status === "superseded" &&
        !replacedIds.has(p.id) &&
        p.statement.length >= MIN_ANCHOR_CHARS &&
        CAUSAL_SIGNAL.test(p.statement),
    )
    .map((p) => p.statement);

  const candidates = [...unreplacedSuperseded, ...extractBriefCandidates(openingText)];
  if (candidates.length === 0) return { semantic, carried: 0 };

  let corpusLower = activeCorpusText(semantic).toLowerCase();
  const covered = salientTokens(corpusLower);
  const existingTexts = new Set(semantic.critical_context.map((c) => c.text));
  const added: { text: string; refs: string[] }[] = [];

  for (const raw of candidates) {
    if (added.length >= room) break;
    const text = cleanText(sanitizeForContext(raw, cwd), MAX_TEXT_CHARS);
    if (!text || existingTexts.has(text)) continue;
    const tokens = salientTokens(text);
    if (tokens.size < 4) continue;
    const uncovered =
      tokenCoverage(tokens, covered) < 0.55 ||
      hasUncoveredCausalClause(text, covered) ||
      hasMissingHardToken(text, corpusLower);
    if (!uncovered) continue;
    added.push({ text, refs: [] });
    existingTexts.add(text);
    for (const t of tokens) covered.add(t);
    corpusLower += ` ${text.toLowerCase()}`;
  }

  if (added.length === 0) return { semantic, carried: 0 };
  return {
    semantic: {
      ...semantic,
      critical_context: [...semantic.critical_context, ...added],
    },
    carried: added.length,
  };
}
