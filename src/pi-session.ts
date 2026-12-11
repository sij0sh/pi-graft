// Pi session files: active-branch loading, parentSession lineage, and compaction-bounded slices.
// Pure readers (fs injectable). Abandoned `/tree` branches never leak in: everything walks parentId
// from the leaf back to the root. Absorbed from retcon <= 0.1.26 (pi-graft is its only consumer).
import { existsSync as fsExists, readFileSync as fsRead } from "node:fs";
import { approxTokens, type Msg } from "@retcon/core";

export type SliceStartKind = "root" | "compaction";
export type SliceEndKind = "compaction" | "clean_stop" | "tool_turn_end" | "aborted";

export type PiEntry = Record<string, any> & { type: string; id: string; parentId?: string | null; timestamp?: string };

export interface PiSessionFs {
  existsSync?: (path: string) => boolean;
  readFileSync?: (path: string, encoding: "utf8") => string;
}

export interface PiBranch {
  file: string;
  header: Record<string, any> | null;
  parentSession: string | null;
  /** Active branch entries, root → leaf. */
  entries: PiEntry[];
  leafId: string | null;
}

/** Tolerant JSONL parse: header (`type: "session"`) plus every entry with an id. Bad lines are skipped. */
export function parsePiSession(text: string): { header: Record<string, any> | null; entries: PiEntry[] } {
  let header: Record<string, any> | null = null;
  const entries: PiEntry[] = [];
  for (const line of text.split("\n")) {
    if (!line.trim()) continue;
    let v: any;
    try {
      v = JSON.parse(line);
    } catch {
      continue;
    }
    if (!v || typeof v !== "object" || Array.isArray(v)) continue;
    if (v.type === "session") header = v;
    else if (typeof v.id === "string") entries.push(v);
  }
  return { header, entries };
}

/** Root → leaf chain following parentId (cycle-safe). Leaf defaults to the file's last entry. */
export function activeBranch(entries: readonly PiEntry[], leafId?: string): PiEntry[] {
  if (!entries.length) return [];
  const byId = new Map(entries.map((e) => [e.id, e]));
  let cur: PiEntry | undefined = (leafId && byId.get(leafId)) || entries[entries.length - 1];
  const chain: PiEntry[] = [];
  const seen = new Set<string>();
  while (cur && !seen.has(cur.id)) {
    seen.add(cur.id);
    chain.push(cur);
    cur = cur.parentId ? byId.get(cur.parentId) : undefined;
  }
  return chain.reverse();
}

export function loadPiBranch(file: string, opts: { leafId?: string } & PiSessionFs = {}): PiBranch | undefined {
  let text: string;
  try {
    text = (opts.readFileSync ?? fsRead)(file, "utf8");
  } catch {
    return undefined;
  }
  const { header, entries } = parsePiSession(text);
  const branch = activeBranch(entries, opts.leafId);
  const parent =
    typeof header?.parentSession === "string" && header.parentSession.trim() ? header.parentSession.trim() : null;
  return { file, header, parentSession: parent, entries: branch, leafId: branch.at(-1)?.id ?? null };
}

/** `file` plus its `parentSession` ancestors, oldest first (capped, cycle-safe, stops at a missing file). */
export function loadPiLineage(file: string, opts: { maxDepth?: number } & PiSessionFs = {}): PiBranch[] {
  const exists = opts.existsSync ?? fsExists;
  const maxDepth = opts.maxDepth ?? 16;
  if (!exists(file)) return [];
  const cur = loadPiBranch(file, opts);
  if (!cur) return [];
  const out = [cur];
  const seen = new Set([file]);
  let next = cur.parentSession;
  for (let hop = 0; next && hop < maxDepth && !seen.has(next) && exists(next); hop++) {
    seen.add(next);
    const p = loadPiBranch(next, opts);
    if (!p) break;
    out.unshift(p);
    next = p.parentSession;
  }
  return out;
}

/** Drop trailing aborted/errored assistant replies (a stopped run's partial output must never be replayed). */
export function stripAbortedTail(msgs: Msg[]): Msg[] {
  let end = msgs.length;
  while (end > 0) {
    const m = msgs[end - 1];
    if (m.role === "assistant" && (m.stopReason === "aborted" || m.stopReason === "error")) end--;
    else break;
  }
  return end === msgs.length ? msgs : msgs.slice(0, end);
}

const PATH_KEYS = ["path", "file_path", "filePath", "filename"];

/** Repo paths named by toolCall arguments, first-seen order. */
export function toolCallPaths(msgs: Msg[]): string[] {
  const out = new Set<string>();
  for (const m of msgs) {
    if (m.role !== "assistant" || !Array.isArray(m.content)) continue;
    for (const c of m.content) {
      if (c?.type !== "toolCall" || !c.arguments || typeof c.arguments !== "object") continue;
      for (const k of PATH_KEYS) {
        const v = c.arguments[k];
        if (typeof v === "string" && v.trim()) out.add(v.trim().replace(/^\.\//, ""));
      }
    }
  }
  return [...out];
}

export interface PiSlice {
  file: string;
  /** Position across the whole lineage (0 = oldest). */
  index: number;
  start_entry_id: string;
  end_entry_id: string;
  start_kind: SliceStartKind;
  end_kind: SliceEndKind;
  /** Raw active-branch entries in the span (compaction boundary entry excluded). */
  entries: PiEntry[];
  /** Message payloads of the span, in order. */
  messages: Msg[];
  files_touched: string[];
  est_tokens: number;
}

function endKind(msgs: Msg[], closedByCompaction: boolean): SliceEndKind {
  if (closedByCompaction) return "compaction";
  const last = msgs.at(-1);
  if (last?.role === "assistant") {
    if (last.stopReason === "aborted" || last.stopReason === "error") return "aborted";
    if (last.stopReason === "stop") return "clean_stop";
  }
  return "tool_turn_end";
}

/** Split one active branch on its `compaction` entries. */
export function slicesOfBranch(branch: PiBranch, startIndex = 0): PiSlice[] {
  const spans: { entries: PiEntry[]; start: SliceStartKind; closed: boolean }[] = [];
  let cur: PiEntry[] = [];
  let start: SliceStartKind = "root";
  for (const e of branch.entries) {
    if (e.type === "compaction") {
      spans.push({ entries: cur, start, closed: true });
      cur = [];
      start = "compaction";
    } else cur.push(e);
  }
  spans.push({ entries: cur, start, closed: false });
  const out: PiSlice[] = [];
  for (const s of spans) {
    if (!s.entries.length) continue;
    const messages = s.entries.filter((e) => e.type === "message" && e.message).map((e) => e.message as Msg);
    out.push({
      file: branch.file,
      index: startIndex + out.length,
      start_entry_id: s.entries[0].id,
      end_entry_id: s.entries.at(-1)!.id,
      start_kind: s.start,
      end_kind: endKind(messages, s.closed),
      entries: s.entries,
      messages,
      files_touched: toolCallPaths(messages),
      est_tokens: approxTokens(messages),
    });
  }
  return out;
}

/**
 * Every compaction-bounded slice across `file`'s parentSession lineage, oldest first. A fork boundary
 * (new file) also starts a new slice; its `start_kind` is "root" (the fork's own synthetic prefix).
 */
export function listSessionSlices(file: string, opts: { maxDepth?: number } & PiSessionFs = {}): PiSlice[] {
  const out: PiSlice[] = [];
  for (const b of loadPiLineage(file, opts)) out.push(...slicesOfBranch(b, out.length));
  return out;
}
