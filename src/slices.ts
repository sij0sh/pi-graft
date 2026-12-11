import { existsSync } from "node:fs";
import { basename, isAbsolute, join } from "node:path";
import { dropPairs, type Msg, pairs, rounds } from "@retcon/core";
import { sanitizeForContext } from "./normalize.ts";
import { listSessionSlices, type PiBranch, type PiSessionFs, type PiSlice, slicesOfBranch } from "./pi-session.ts";
import { type GraftEntry, isEntryCustomType, isSeedEntry, type RecoverHints, toGraftEntry } from "./schema.ts";

/**
 * Prior-slice recovery (compact-to-compact). When the live model signals
 * `recover_hints` (the user pivoted back to work from an earlier slice), pull
 * that slice's context into the next fork in two safe forms:
 *
 *  - Tier 1: its file paths → `CuratedCheckpoint.files`, re-read LIVE by
 *    retcon in Turn 2 (never an implanted stale toolResult).
 *  - Tier 2: its tool-stripped user↔assistant conclusions + recorded
 *    decisions/dead ends → primer lines (hypotheses: unverified against the
 *    current tree), never interleaved into the verbatim tail.
 *
 * Old tool pairs are never replayed (stale-file time travel), old asks are
 * framed as earlier context (obsolete-ask anchoring), and everything is
 * capped by a token budget (shrinkage collapse).
 */

export interface RecoveredContext {
  files: string[];
  hypotheses: string[];
  decisions: string[];
  dead_ends: string[];
  /** Lineage-wide slice indexes used (oldest = 0). */
  slices: number[];
  approxTokens: number;
}

export interface RecoverOptions {
  sessionFile: string | undefined;
  cwd: string;
  hints: RecoverHints | undefined;
  maxLineageDepth?: number;
  /** Budget for tier-2 primer lines. */
  maxRecoveredTokens?: number;
  maxSlices?: number;
  maxFiles?: number;
  fs?: PiSessionFs;
  /** Already-loaded lineage (oldest first); skips re-reading S1..Sn from disk. */
  lineage?: readonly PiBranch[];
  /** Decisions the live lineage already settles (superseded/rejected, or already in Turn 1). */
  skipDecisions?: { ids: ReadonlySet<string>; statements: ReadonlySet<string> };
  /** Dead-end approaches already in Turn 1. */
  skipDeadEnds?: ReadonlySet<string>;
  /** Injected for tests; defaults to `existsSync` under cwd. */
  fileExists?: (absPath: string) => boolean;
}

const MAX_LINE_CHARS = 280;
const MIN_TERM = 4;
/** Path stems are specific enough at 3 chars (`src/api.ts` → "api"). */
const MIN_PATH_STEM = 3;

function clip(text: string, max = MAX_LINE_CHARS): string {
  const t = text.replace(/\s+/g, " ").trim();
  return t.length <= max ? t : `${t.slice(0, max - 1).trimEnd()}…`;
}

function textOf(m: Msg): string {
  if (typeof m.content === "string") return m.content;
  if (!Array.isArray(m.content)) return "";
  return m.content
    .filter((b: Msg) => b?.type === "text" && typeof b.text === "string")
    .map((b: Msg) => b.text as string)
    .join("\n");
}

function graftEntriesOf(slice: PiSlice): GraftEntry[] {
  const out: GraftEntry[] = [];
  for (const e of slice.entries) {
    if (e.type !== "custom" || !isEntryCustomType(String(e.customType))) continue;
    const data = toGraftEntry(e.data);
    if (data) out.push(data);
  }
  return out;
}

/**
 * Messages a slice actually produced. A fork slice starts with retcon's
 * synthetic prefix (goal block, live re-reads, closing anchor) plus the
 * spliced tail: everything up to the seed watermark's `coverage_end_id`.
 */
function liveMessages(slice: PiSlice): Msg[] {
  let start = 0;
  const seed = graftEntriesOf(slice).find(isSeedEntry);
  if (seed) {
    const i = slice.entries.findIndex((e) => e.id === seed.coverage_end_id);
    if (i >= 0) start = i + 1;
  }
  return slice.entries
    .slice(start)
    .filter((e) => e.type === "message" && e.message)
    .map((e) => e.message as Msg);
}

function norm(p: string): string {
  return p.trim().replace(/^\.\//, "");
}

function terms(hints: RecoverHints): string[] {
  const out = new Set<string>();
  for (const q of [...hints.queries, ...hints.topics]) {
    for (const w of q.toLowerCase().split(/[^a-z0-9_]+/)) if (w.length >= MIN_TERM) out.add(w);
  }
  for (const p of hints.paths) {
    const base = basename(norm(p)).toLowerCase();
    if (base) out.add(base);
    const stem = base.replace(/\.[a-z0-9]+$/i, "");
    if (stem.length >= MIN_PATH_STEM) out.add(stem);
  }
  return [...out];
}

function termHits(text: string, ts: readonly string[]): number {
  const lower = text.toLowerCase();
  let n = 0;
  for (const t of ts) if (lower.includes(t)) n += 1;
  return n;
}

interface Scored {
  slice: PiSlice;
  entries: GraftEntry[];
  paths: Set<string>;
  score: number;
}

export function scoreSlice(slice: PiSlice, hints: RecoverHints, ts: readonly string[]): Scored {
  const entries = graftEntriesOf(slice);
  const paths = new Set(slice.files_touched.map(norm));
  const topics = new Set<string>();
  for (const e of entries) {
    for (const k of e.key_files) paths.add(norm(k.path));
    for (const t of e.topics) topics.add(t.toLowerCase());
  }
  const pathHits = hints.paths.filter((p) => paths.has(norm(p))).length;
  const topicHits = hints.topics.filter((t) => topics.has(t.toLowerCase())).length;
  const text = liveMessages(slice)
    .filter((m) => m.role === "user" || m.role === "assistant")
    .map(textOf)
    .join("\n");
  const score = 3 * pathHits + 2 * topicHits + 0.5 * termHits(text, ts);
  return { slice, entries, paths, score };
}

/** Rounds reduced to (user ask, final assistant text), every tool pair removed. */
function exchanges(msgs: Msg[]): Array<{ ask: string; answer: string }> {
  const stripped = dropPairs(msgs, new Set(pairs(msgs).map((p) => p.id)));
  const out: Array<{ ask: string; answer: string }> = [];
  for (const r of rounds(stripped)) {
    const ask = textOf(r[0]!);
    const answer = [...r].reverse().find((m) => m.role === "assistant" && textOf(m).trim());
    if (ask.trim() && answer) out.push({ ask, answer: textOf(answer) });
  }
  return out;
}

export function recoverFromPriorSlices(opts: RecoverOptions): RecoveredContext | undefined {
  const hints = opts.hints;
  if (!hints || !opts.sessionFile) return undefined;
  let all: PiSlice[];
  try {
    if (opts.lineage) {
      all = [];
      for (const b of opts.lineage) all.push(...slicesOfBranch(b, all.length));
    } else {
      all = listSessionSlices(opts.sessionFile, { maxDepth: opts.maxLineageDepth ?? 16, ...(opts.fs ?? {}) });
    }
  } catch {
    return undefined;
  }
  // The newest slice is the live one: its tail is already carried verbatim.
  const prior = all.slice(0, -1);
  if (prior.length === 0) return undefined;

  const ts = terms(hints);
  const top = prior
    .map((s) => scoreSlice(s, hints, ts))
    .filter((s) => s.score > 0)
    .sort((a, b) => b.score - a.score || b.slice.index - a.slice.index)
    .slice(0, opts.maxSlices ?? 2);
  if (top.length === 0) return undefined;

  // Tier 1: requested paths first, then the top slice's target files; only
  // files that still exist (retcon re-reads them live).
  const exists = opts.fileExists ?? existsSync;
  const onDisk = (p: string) => exists(isAbsolute(p) ? p : join(opts.cwd, p));
  const files: string[] = [];
  const addFile = (p: string) => {
    const n = norm(p);
    if (n && !files.includes(n) && onDisk(n)) files.push(n);
  };
  const known = new Set(top.flatMap((s) => [...s.paths]));
  for (const p of hints.paths) if (known.has(norm(p))) addFile(p);
  const before = files.length;
  for (const e of top[0]!.entries) for (const k of e.key_files) if (k.role === "target") addFile(k.path);
  if (files.length === before) {
    // Unannotated slice (e.g. ended in native compaction): fall back to the
    // paths its tool calls touched, term matches (full path / basename) first.
    const touched = top[0]!.slice.files_touched;
    const matches = (p: string) => termHits(norm(p), ts) > 0;
    for (const p of [...touched.filter(matches), ...touched.filter((p) => !matches(p))]) addFile(p);
  }
  const maxFiles = opts.maxFiles ?? 6;

  // Tier 2: structured items recorded in those slices, then conclusions.
  const budget = opts.maxRecoveredTokens ?? 800;
  let used = 0;
  const fits = (line: string): boolean => {
    const cost = Math.ceil(line.length / 3.6);
    if (used + cost > budget) return false;
    used += cost;
    return true;
  };
  const decisions: string[] = [];
  const dead_ends: string[] = [];
  const hypotheses: string[] = [];
  const seen = new Set<string>();
  const clean = (text: string): string => sanitizeForContext(text, opts.cwd);
  const settled = (d: { id: string; statement: string }): boolean =>
    Boolean(opts.skipDecisions?.ids.has(d.id) || opts.skipDecisions?.statements.has(d.statement));
  for (const s of top) {
    const latest = s.entries.at(-1);
    if (!latest) continue;
    for (const d of latest.decisions) {
      if (d.status !== "active" || seen.has(d.statement) || settled(d)) continue;
      const line = clip(clean(`${d.statement} (earlier, slice ${s.slice.index + 1})`));
      if (fits(line)) {
        seen.add(d.statement);
        decisions.push(line);
      }
    }
    for (const x of latest.dead_ends) {
      if (opts.skipDeadEnds?.has(x.approach)) continue;
      const line = clip(clean(`${x.approach}: ${x.reason}`));
      if (!seen.has(line) && fits(line)) {
        seen.add(line);
        dead_ends.push(line);
      }
    }
  }
  for (const s of top) {
    const ranked = exchanges(liveMessages(s.slice))
      .map((x) => ({ ...x, hits: termHits(`${x.ask}\n${x.answer}`, ts) }))
      .filter((x) => x.hits > 0)
      .sort((a, b) => b.hits - a.hits);
    for (const x of ranked) {
      const ask = clean(x.ask).trim();
      const isContinuation = /^(continue|retry|yes|ok|okay|proceed|go)\.?$/i.test(ask);
      const line = clip(
        isContinuation
          ? `Earlier (slice ${s.slice.index + 1}), concluded: ${clean(x.answer)}`
          : `Earlier (slice ${s.slice.index + 1}), asked "${clip(ask, 100)}" → concluded: ${clean(x.answer)}`,
      );
      if (!fits(line)) break;
      hypotheses.push(line);
    }
  }

  return {
    files: files.slice(0, maxFiles),
    hypotheses,
    decisions,
    dead_ends,
    slices: top.map((s) => s.slice.index),
    approxTokens: used,
  };
}
