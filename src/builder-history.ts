import type { PiBranch, PiEntry } from "./pi-session.ts";
import { buildRefIndex, findSeedEndIndex, type RefIndex } from "./schema.ts";

/**
 * Lineage history for the checkpoint builder: raw entries grouped into
 * turns, required-reading rules, and the synthetic-prefix watermark
 * (everything up to a fork's splice-seed coverage end is never required).
 */

const CORRECTION_SIGNALS =
  /\b(no\b|wrong|incorrect|instead|actually|not that|revert|undo|stop\b|should\b|must\b|never\b|always\b|don't\b|do not\b|prefer)/i;
const MAX_ENTRY_CHARS = 4_000;
const MAX_TOOL_RESULT_CHARS = 2_000;
const MAX_TOOL_ARG_CHARS = 600;
const MAX_PREVIEW_CHARS = 140;
const MAX_REQUIRED_TURNS = 40;
const MAX_MANIFEST_TURNS = 160;
const MAX_SEARCH_HITS = 10;
const DEFAULT_MAX_ROUNDS = 16;
const MAX_DYNAMIC_ROUNDS = 32;
/** Low chars/token estimate: the per-round token ceiling errs high. */
const CHARS_PER_TOKEN = 3;

export interface HistoryEntry {
  ref: string;
  /** Lineage position: 0 = oldest ancestor. */
  session: number;
  role: string;
  text: string;
  isError: boolean;
  /** Retcon synthetic prefix of a fork (brief, orientation reads): never required. */
  synthetic: boolean;
}

export interface HistoryTurn {
  /** 1-based turn number. */
  n: number;
  entries: HistoryEntry[];
  userPreview: string;
  correction: boolean;
  error: boolean;
  synthetic: boolean;
}

function textOfContent(content: unknown): string {
  if (typeof content === "string") return content;
  if (!Array.isArray(content)) return "";
  const out: string[] = [];
  for (const b of content as Array<Record<string, unknown>>) {
    if (b?.type === "text" && typeof b.text === "string") out.push(b.text);
    else if (b?.type === "toolCall") {
      const args = JSON.stringify(b.arguments ?? {});
      out.push(
        `[tool call ${String(b.name)} id=${String(b.id)} ${args.length > MAX_TOOL_ARG_CHARS ? `${args.slice(0, MAX_TOOL_ARG_CHARS)}…` : args}]`,
      );
    }
  }
  return out.join("\n");
}

function clip(text: string, max: number): string {
  if (text.length <= max) return text;
  const head = Math.floor(max * 0.6);
  const tail = max - head;
  return `${text.slice(0, head)}\n… [${text.length - max} chars elided] …\n${text.slice(-tail)}`;
}

function describe(entry: PiEntry): { role: string; text: string; isError: boolean } | undefined {
  if (entry.type !== "message") return undefined;
  const m = (entry.message ?? {}) as Record<string, any>;
  const role = typeof m.role === "string" ? m.role : "unknown";
  if (role === "toolResult") {
    const err = m.isError === true;
    return {
      role,
      text: `tool: ${m.toolName ?? "?"} (call ${m.toolCallId ?? "?"}) status: ${err ? "error" : "ok"}\n${textOfContent(m.content)}`,
      isError: err,
    };
  }
  if (role === "bashExecution") {
    const err = typeof m.exitCode === "number" && m.exitCode !== 0;
    return { role, text: `$ ${m.command ?? ""}\n${m.output ?? ""}`, isError: err };
  }
  const isError = role === "assistant" && m.stopReason === "error";
  return { role, text: textOfContent(m.content), isError };
}

/** Lineage history over raw entries, cut at `coverageEndId`. */
export class LineageHistory {
  readonly entries: HistoryEntry[] = [];
  readonly turns: HistoryTurn[] = [];
  readonly sessions: string[];
  readonly refIndex: RefIndex;
  readonly found: boolean;
  #inspected = new Set<string>();
  #required: Set<number>;

  constructor(branches: readonly PiBranch[], opts: { coverageStartId: string | null; coverageEndId: string }) {
    this.sessions = branches.map((b) => b.file);
    const all: PiEntry[] = [];
    let found = false;
    let startIndex = -1;
    branches.forEach((branch, s) => {
      const last = s === branches.length - 1;
      // A fork's retcon prefix ends at its splice-seed watermark.
      const seedEnd = findSeedEndIndex(branch.entries as never);
      const syntheticUntil = seedEnd > 0 ? seedEnd - 1 : -1;
      for (let i = 0; i < branch.entries.length; i += 1) {
        const e = branch.entries[i]!;
        all.push(e);
        if (last && e.id === opts.coverageStartId) startIndex = this.entries.length;
        const d = describe(e);
        if (d) this.entries.push({ ref: e.id, session: s, ...d, synthetic: i <= syntheticUntil });
        if (last && e.id === opts.coverageEndId) {
          found = true;
          break;
        }
      }
    });
    this.found = found;
    this.refIndex = buildRefIndex(all as never);

    let cur: HistoryTurn | undefined;
    for (const e of this.entries) {
      if (!cur || (e.role === "user" && cur.entries.some((x) => x.role !== "user"))) {
        cur = {
          n: this.turns.length + 1,
          entries: [],
          userPreview: "",
          correction: false,
          error: false,
          synthetic: true,
        };
        this.turns.push(cur);
      }
      cur.entries.push(e);
      if (!e.synthetic) cur.synthetic = false;
      if (e.role === "user" && !e.synthetic) {
        if (!cur.userPreview) cur.userPreview = e.text.replace(/\s+/g, " ").slice(0, MAX_PREVIEW_CHARS);
        if (CORRECTION_SIGNALS.test(e.text)) cur.correction = true;
      }
      if (e.isError) cur.error = true;
    }

    // Required reading (newest kept when over the cap; the first turn always).
    const required = new Set<number>();
    const firstUser = this.turns.find((t) => !t.synthetic && t.userPreview);
    const rest: number[] = [];
    const coverageTurn = startIndex >= 0 ? this.turnOfEntry(startIndex) : 0;
    for (const t of this.turns) {
      if (t.synthetic) continue;
      if (t.correction || t.error || t.n >= coverageTurn) rest.push(t.n);
    }
    if (firstUser) required.add(firstUser.n);
    // Orphaned fork (parent session unavailable on disk): Turn 1's opening brief is the only record of prior facts.
    if (branches.length === 1 && this.turns[0]?.synthetic) required.add(1);
    for (const n of rest.slice(-(MAX_REQUIRED_TURNS - required.size))) required.add(n);
    this.#required = required;
  }

  private turnOfEntry(entryIndex: number): number {
    const ref = this.entries[entryIndex]?.ref;
    for (const t of this.turns) if (t.entries.some((e) => e.ref === ref)) return t.n;
    return 0;
  }

  requiredTurns(): number[] {
    return [...this.#required].sort((a, b) => a - b);
  }

  missingRequired(): number[] {
    return this.requiredTurns().filter((n) => !this.turns[n - 1]!.entries.every((e) => this.#inspected.has(e.ref)));
  }

  manifest(): Record<string, unknown> {
    const required = new Set(this.#required);
    const listed = this.turns.filter((t) => required.has(t.n) || t.n === this.turns.length || t.correction || t.error);
    const turns = (this.turns.length <= MAX_MANIFEST_TURNS ? this.turns : listed.slice(-MAX_MANIFEST_TURNS)).map(
      (t) => ({
        turn: t.n,
        session: t.entries[0]!.session,
        entries: t.entries.length,
        preview: t.userPreview || (t.synthetic ? "(retcon synthetic prefix)" : ""),
        ...(t.synthetic ? { synthetic: true } : {}),
        ...(t.correction ? { correction: true } : {}),
        ...(t.error ? { error: true } : {}),
        ...(required.has(t.n) ? { required: true } : {}),
      }),
    );
    return {
      sessions: this.sessions.length,
      totalTurns: this.turns.length,
      requiredTurns: this.requiredTurns(),
      turns,
      ...(turns.length < this.turns.length ? { omittedTurns: this.turns.length - turns.length } : {}),
    };
  }

  private formatTurn(t: HistoryTurn): string {
    return t.entries
      .map((e) => {
        const cap = e.role === "toolResult" && !e.isError ? MAX_TOOL_RESULT_CHARS : MAX_ENTRY_CHARS;
        return `[ref=${e.ref}] ${e.role}${e.synthetic ? " (synthetic)" : ""}:\n${clip(e.text, cap)}`;
      })
      .join("\n\n");
  }

  readTurns(startTurn: number, count: number, maxChars: number): Record<string, unknown> {
    const start = Math.max(1, Math.min(Math.trunc(startTurn) || 1, this.turns.length));
    const want = Math.max(1, Math.min(Math.trunc(count) || 1, 25));
    const out: Array<Record<string, unknown>> = [];
    let chars = 0;
    let n = start;
    for (; n < start + want && n <= this.turns.length; n += 1) {
      const t = this.turns[n - 1]!;
      const body = this.formatTurn(t);
      if (out.length > 0 && chars + body.length > maxChars) break;
      chars += body.length;
      out.push({ turn: n, session: t.entries[0]!.session, text: body });
      for (const e of t.entries) this.#inspected.add(e.ref);
    }
    return {
      turns: out,
      ...(n <= Math.min(this.turns.length, start + want - 1) ? { nextTurn: n } : {}),
      remainingRequired: this.missingRequired(),
    };
  }

  readTurnsByNumbers(turnNumbers: readonly number[], maxChars: number): Record<string, unknown> {
    const unique = Array.from(
      new Set(
        turnNumbers.map((x) => Math.trunc(x)).filter((n) => Number.isFinite(n) && n >= 1 && n <= this.turns.length),
      ),
    )
      .sort((a, b) => a - b)
      .slice(0, 25);
    const out: Array<Record<string, unknown>> = [];
    const skippedByBudget: number[] = [];
    let chars = 0;
    for (const n of unique) {
      const t = this.turns[n - 1]!;
      const body = this.formatTurn(t);
      if (out.length > 0 && chars + body.length > maxChars) {
        skippedByBudget.push(n);
        continue;
      }
      chars += body.length;
      out.push({ turn: n, session: t.entries[0]!.session, text: body });
      for (const e of t.entries) this.#inspected.add(e.ref);
    }
    return {
      turns: out,
      ...(skippedByBudget.length > 0 ? { skippedByBudget } : {}),
      remainingRequired: this.missingRequired(),
    };
  }

  search(query: string, limit = MAX_SEARCH_HITS): Record<string, unknown> {
    const q = query.trim().toLowerCase();
    if (!q) return { hits: [] };
    const hits: Array<Record<string, unknown>> = [];
    for (let i = this.entries.length - 1; i >= 0 && hits.length < Math.min(limit, MAX_SEARCH_HITS); i -= 1) {
      const e = this.entries[i]!;
      const at = e.text.toLowerCase().indexOf(q);
      if (at < 0) continue;
      hits.push({
        ref: e.ref,
        turn: this.turnOfEntry(i),
        role: e.role,
        snippet: e.text.slice(Math.max(0, at - 120), at + 240),
      });
    }
    return { hits };
  }
}
