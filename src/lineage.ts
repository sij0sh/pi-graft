import { readFile } from "node:fs/promises";
import type { CustomEntry, SessionEntry, SessionHeader } from "@earendil-works/pi-coding-agent";
import { type Msg, tailRounds } from "@retcon/core";
import {
  activeBranch,
  loadPiLineage,
  type PiBranch,
  type PiEntry,
  type PiSessionFs,
  parsePiSession,
  stripAbortedTail,
  toolCallPaths,
} from "./pi-session.ts";
import { isEntryCustomType, isSeedEntry, type StoredGraftEntry, toGraftEntry } from "./schema.ts";
import { readSidecar } from "./sidecar.ts";

/**
 * Pi lifecycle adapter over the session walkers in `pi-session.ts` (`loadPiLineage`,
 * `activeBranch`): folds ledger entries (v2; v1 upgraded) across S1..Sn on the active
 * ancestry only, so an entry on an abandoned `/tree` branch never leaks in.
 * Unabsorbed detached-worker records (`<session>.graft.ndjson`) on the live
 * branch are merged in, deduped by `coverage_end_id`.
 */

export interface LineageFileReader {
  readText(filePath: string): Promise<string>;
}

const defaultReader: LineageFileReader = {
  readText: (filePath) => readFile(filePath, "utf8"),
};

export type LineageFs = PiSessionFs;

export interface StoredLineageEntry extends StoredGraftEntry {
  sourceFile: string | null;
  /** True when the entry on disk/branch was schema v1 and upgraded in memory. */
  upgradedFromV1?: boolean;
}

function isOwnEntry(entry: { type: string; customType?: unknown }): boolean {
  return entry.type === "custom" && isEntryCustomType(entry.customType as string);
}

function graftEntryOf(entry: PiEntry | SessionEntry): (StoredGraftEntry & { upgradedFromV1?: boolean }) | undefined {
  if (entry.type !== "custom") return undefined;
  const custom = entry as CustomEntry;
  if (!isEntryCustomType(custom.customType)) return undefined;
  const rawVersion = (custom.data as { schema_version?: unknown } | null | undefined)?.schema_version;
  const data = toGraftEntry(custom.data);
  if (!data) return undefined;
  return {
    entryId: custom.id,
    timestamp: custom.timestamp,
    data,
    ...(rawVersion === 1 ? { upgradedFromV1: true } : {}),
  };
}

function collectEntries(
  branch: readonly (PiEntry | SessionEntry)[],
  sourceFile: string | null,
  into: StoredLineageEntry[],
): void {
  for (const entry of branch) {
    const stored = graftEntryOf(entry);
    if (stored) into.push({ ...stored, sourceFile });
  }
}

export interface LineageEntries {
  /** Oldest ancestor first, ending with the current session file (when known). */
  lineageFiles: string[];
  /** ledger entries (v2; v1 upgraded) oldest -> newest across the whole lineage. */
  entries: StoredLineageEntry[];
  lastCoverageEndId: string | null;
  uncoveredRounds: number;
  /** True when the active reduction span (from latest seed onward) contains a v1-upgraded entry. */
  hasLegacyEntry: boolean;
  /** Parsed active branches S1..Sn as read from disk (reuse instead of re-parsing). */
  branches: PiBranch[];
}

/**
 * Walks S1 -> ... -> Sn and folds every ledger entry on the active
 * ancestry. The current file's entries come from `liveBranch` (Pi's
 * in-memory branch), never from disk. Filesystem access is injectable.
 */
export function loadLineageEntries(
  currentSessionFile: string | undefined,
  liveBranch: readonly SessionEntry[],
  options: { maxLineageDepth?: number; includeSidecar?: boolean } & LineageFs = {},
): LineageEntries {
  const lineage = currentSessionFile
    ? loadPiLineage(currentSessionFile, { ...options, maxDepth: options.maxLineageDepth ?? 16 })
    : [];
  const ancestors = lineage.slice(0, -1);

  const entries: StoredLineageEntry[] = [];
  for (const anc of ancestors) collectEntries(anc.entries, anc.file, entries);
  collectEntries(liveBranch, currentSessionFile ?? null, entries);
  if (currentSessionFile && options.includeSidecar !== false) {
    // Detached-worker records not yet absorbed: only those anchored on this branch.
    const onBranch = new Set(liveBranch.map((e) => e.id));
    const seen = new Set(entries.map((e) => e.data.coverage_end_id));
    for (const pending of readSidecar(currentSessionFile)) {
      const end = pending.data.coverage_end_id;
      if (!onBranch.has(end) || seen.has(end)) continue;
      seen.add(end);
      entries.push({ ...pending, sourceFile: currentSessionFile });
    }
  }
  entries.sort((a, b) => (a.timestamp < b.timestamp ? -1 : a.timestamp > b.timestamp ? 1 : 0));

  const lastCoverageEndId = entries.length > 0 ? entries[entries.length - 1]!.data.coverage_end_id : null;
  const uncovered = entriesAfterId(liveBranch, lastCoverageEndId).filter((e) => !isOwnEntry(e as never));
  let seedIdx = -1;
  for (let i = entries.length - 1; i >= 0; i -= 1) {
    if (isSeedEntry(entries[i]!.data)) {
      seedIdx = i;
      break;
    }
  }
  const activeEntries = seedIdx >= 0 ? entries.slice(seedIdx) : entries;
  const hasLegacyEntry = activeEntries.some((e) => e.upgradedFromV1 === true);
  return {
    lineageFiles: [
      ...ancestors.map((a) => a.file),
      ...(currentSessionFile && lineage.length ? [currentSessionFile] : []),
    ],
    entries,
    lastCoverageEndId,
    uncoveredRounds: countCompletedRounds(uncovered),
    hasLegacyEntry,
    branches: lineage,
  };
}

function entriesAfterId(branch: readonly SessionEntry[], id: string | null): SessionEntry[] {
  if (!id) return [...branch];
  const idx = branch.findIndex((e) => e.id === id);
  if (idx === -1) return [...branch];
  return branch.slice(idx + 1);
}

const MAX_PARENT_HOPS = 16;

/**
 * Walks `header.parentSession` links (capped, cycle-safe) and returns the
 * newest valid ledger entry on the nearest ancestor's active branch.
 */
export async function findLatestParentEntry(
  header: SessionHeader | null | undefined,
  reader: LineageFileReader = defaultReader,
): Promise<StoredGraftEntry | undefined> {
  const parentOf = (h: { parentSession?: unknown } | null | undefined): string | null =>
    typeof h?.parentSession === "string" && h.parentSession.trim() ? h.parentSession.trim() : null;
  let currentPath = parentOf(header);
  const visited = new Set<string>();

  for (let hop = 0; hop < MAX_PARENT_HOPS && currentPath; hop += 1) {
    if (visited.has(currentPath)) break;
    visited.add(currentPath);
    let content: string;
    try {
      content = await reader.readText(currentPath);
    } catch {
      break;
    }
    const parsed = parsePiSession(content);
    const branch = activeBranch(parsed.entries);
    for (let i = branch.length - 1; i >= 0; i -= 1) {
      const stored = graftEntryOf(branch[i]!);
      if (stored) return stored;
    }
    currentPath = parentOf(parsed.header);
  }
  return undefined;
}

/** One completed round ≈ one assistant message entry. */
export function countCompletedRounds(entries: readonly SessionEntry[]): number {
  let rounds = 0;
  for (const entry of entries) {
    if (entry.type === "message" && (entry.message as { role?: string }).role === "assistant") rounds += 1;
  }
  return rounds;
}

/** Newest message entry id on the branch (custom entries never count as a leaf move). */
export function lastMessageEntryId(branch: readonly SessionEntry[]): string | null {
  for (let i = branch.length - 1; i >= 0; i -= 1) {
    if (branch[i]!.type === "message") return branch[i]!.id;
  }
  return null;
}

function lastAssistantStopReason(branch: readonly SessionEntry[]): string | undefined {
  for (let i = branch.length - 1; i >= 0; i -= 1) {
    const e = branch[i]!;
    if (e.type !== "message") continue;
    const m = e.message as { role?: string; stopReason?: unknown };
    if (m.role === "assistant") return typeof m.stopReason === "string" ? m.stopReason : undefined;
    if (m.role === "user") return undefined;
  }
  return undefined;
}

/**
 * True when the branch ends mid-task: the last assistant turn was aborted or
 * still owed a tool round. False once the agent finished on its own (`stop`)
 * or a user turn came after it.
 */
export function endsMidTask(branch: readonly SessionEntry[]): boolean {
  const reason = lastAssistantStopReason(branch);
  return reason === "aborted" || reason === "toolUse";
}

/**
 * True when another run took over after `beforeId` (the last message before
 * an abort): a user turn, or an assistant turn that is not the aborted one.
 * Unknown `beforeId` counts as taken over.
 */
export function runTookOver(branch: readonly SessionEntry[], beforeId: string | null): boolean {
  if (!beforeId) return true;
  const at = branch.findIndex((e) => e.id === beforeId);
  if (at < 0) return true;
  for (const e of branch.slice(at + 1)) {
    if (e.type !== "message") continue;
    const m = e.message as { role?: string; stopReason?: unknown };
    if (m.role === "user") return true;
    if (m.role === "assistant" && m.stopReason !== "aborted") return true;
  }
  return false;
}

export function hasUnresolvedToolCalls(branch: readonly SessionEntry[]): boolean {
  const calls = new Set<string>();
  const results = new Set<string>();
  for (const entry of branch) {
    if (entry.type !== "message") continue;
    const msg = entry.message as { role?: string; content?: unknown; toolCallId?: unknown };
    if (msg.role === "assistant" && Array.isArray(msg.content)) {
      for (const b of msg.content as Record<string, unknown>[]) {
        if (b?.type === "toolCall" && typeof b.id === "string" && b.id) calls.add(b.id);
      }
    } else if (msg.role === "toolResult" && typeof msg.toolCallId === "string") {
      results.add(msg.toolCallId);
    }
  }
  for (const id of calls) if (!results.has(id)) return true;
  return false;
}

export interface UncoveredWindow {
  coverageStartId: string | null;
  coverageEndId: string | null;
  /** Uncovered entries in order, excluding own ledger entries (v2; v1 upgraded). */
  entries: SessionEntry[];
  /** Completed assistant rounds in the window. */
  rounds: number;
  /** The window contains a real user message (human-authority lock input). */
  hasHumanTurn: boolean;
}

/**
 * Entries after `latest.coverage_end_id` (whole branch when unknown),
 * excluding own entries so appending a record never counts as new history.
 */
export function uncoveredWindow(branch: readonly SessionEntry[], latest?: StoredGraftEntry): UncoveredWindow {
  const coverageStartId = latest?.data.coverage_end_id ?? null;
  const entries = entriesAfterId(branch, coverageStartId).filter((e) => !isOwnEntry(e as never));
  return {
    coverageStartId,
    coverageEndId: entries.length > 0 ? entries[entries.length - 1]!.id : null,
    entries,
    rounds: countCompletedRounds(entries),
    hasHumanTurn: entries.some((e) => e.type === "message" && (e.message as { role?: string }).role === "user"),
  };
}

export interface TailMessages {
  messages: Msg[];
  touchedPaths: string[];
}

/**
 * Last `rounds` complete rounds (each starts at a user message) after the
 * latest splice-seed watermark, as raw messages, minus a stopped run's aborted/errored partial reply. Orphaned
 * results and dangling calls are left to retcon `prepareTail`.
 */
export function extractTailMessages(branch: readonly SessionEntry[], rounds: number): TailMessages {
  if (rounds <= 0) return { messages: [], touchedPaths: [] };
  // Start past the latest splice-seed watermark (as slices.ts liveMessages does):
  // the synthetic prefix it covers must not replay into the next fork.
  let start = 0;
  for (let i = branch.length - 1; i >= 0; i -= 1) {
    const stored = graftEntryOf(branch[i]!);
    if (!stored || !isSeedEntry(stored.data)) continue;
    const end = branch.findIndex((e) => e.id === stored.data.coverage_end_id);
    if (end >= 0) start = end + 1;
    break;
  }
  const msgs = branch
    .slice(start)
    .filter((e) => e.type === "message")
    .map((e) => (e as { message: unknown }).message as Msg);
  const tail = stripAbortedTail(tailRounds(msgs, rounds));
  return { messages: tail, touchedPaths: toolCallPaths(tail) };
}
