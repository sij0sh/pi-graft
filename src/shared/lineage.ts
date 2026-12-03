import { existsSync as defaultExistsSync, readFileSync as defaultReadFileSync } from "node:fs";
import { readFile } from "node:fs/promises";
import type {
  CustomEntry,
  SessionEntry,
  SessionHeader,
  SessionMessageEntry,
} from "@earendil-works/pi-coding-agent";
import {
  ENTRY_CUSTOM_TYPE,
  isReelEntryV1,
  type ReelEntryV1,
  type StoredReelEntry,
} from "./schema.ts";

/**
 * Shared active-branch lineage walker. Both ledger (inheriting parent state
 * on `session_start`) and splice (folding S1..Sn for fork compilation) call
 * the same loader built on `parentId` walking, so an annotation on an
 * abandoned `/tree` branch can never bleed into the fork.
 */

export interface LineageFileReader {
  readText(filePath: string): Promise<string>;
}

const defaultReader: LineageFileReader = {
  readText: (filePath) => readFile(filePath, "utf8"),
};

export interface ParsedSessionFile {
  path: string;
  parentSession: string | null;
  header: SessionHeader | null;
  branch: SessionEntry[];
  leafId: string | null;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === "object" && !Array.isArray(value);
}

export function parseSessionLines(text: string): { header: SessionHeader | null; entries: SessionEntry[] } {
  let header: SessionHeader | null = null;
  const entries: SessionEntry[] = [];
  for (const line of text.split("\n")) {
    if (!line.trim()) continue;
    let parsed: unknown;
    try {
      parsed = JSON.parse(line);
    } catch {
      continue;
    }
    if (!isRecord(parsed)) continue;
    if (parsed.type === "session") {
      header = parsed as unknown as SessionHeader;
    } else if (typeof parsed.id === "string") {
      entries.push(parsed as unknown as SessionEntry);
    }
  }
  return { header, entries };
}

/** Reconstructs the active linear branch root -> leaf following parentId links. */
export function activeBranchFromEntries(
  entries: readonly SessionEntry[],
  leafOverride?: string,
): { branch: SessionEntry[]; leafId: string | null } {
  if (entries.length === 0) return { branch: [], leafId: null };
  const byId = new Map(entries.map((e) => [e.id, e]));
  let cursor = leafOverride ? byId.get(leafOverride) : entries[entries.length - 1];
  if (!cursor) cursor = entries[entries.length - 1];
  const chain: SessionEntry[] = [];
  const seen = new Set<string>();
  while (cursor && !seen.has(cursor.id)) {
    seen.add(cursor.id);
    chain.push(cursor);
    cursor = cursor.parentId ? byId.get(cursor.parentId) : undefined;
  }
  chain.reverse();
  return { branch: chain, leafId: chain.length > 0 ? chain[chain.length - 1]!.id : null };
}

export interface LineageFs {
  existsSync?: (path: string) => boolean;
  readFileSync?: (path: string, encoding: "utf8") => string;
}

export function readSessionFile(
  path: string,
  fs: LineageFs = {},
): ParsedSessionFile | undefined {
  const read = fs.readFileSync ?? defaultReadFileSync;
  let text: string;
  try {
    text = read(path, "utf8");
  } catch {
    return undefined;
  }
  const { header, entries } = parseSessionLines(text);
  const { branch, leafId } = activeBranchFromEntries(entries);
  return {
    path,
    parentSession: typeof header?.parentSession === "string" ? header.parentSession : null,
    header,
    branch,
    leafId,
  };
}

export interface StoredLineageEntry extends StoredReelEntry {
  sourceFile: string | null;
}

function collectEntries(
  branch: readonly SessionEntry[],
  sourceFile: string | null,
  into: StoredLineageEntry[],
): void {
  for (const entry of branch) {
    if (entry.type !== "custom") continue;
    const custom = entry as CustomEntry;
    if (custom.customType !== ENTRY_CUSTOM_TYPE) continue;
    if (!isReelEntryV1(custom.data)) continue;
    into.push({
      sourceFile,
      entryId: custom.id,
      timestamp: custom.timestamp,
      data: custom.data,
    });
  }
}

export interface LineageEntries {
  /** Oldest ancestor first, ending with the current session file (when known). */
  lineageFiles: string[];
  /** pi-reel.v1 entries oldest -> newest across the whole lineage. */
  entries: StoredLineageEntry[];
  lastCoverageEndId: string | null;
  uncoveredRounds: number;
}

/**
 * Walks S1 -> ... -> Sn and folds every pi-reel.v1 entry on the active
 * ancestry. Pure filesystem access is injectable for tests.
 */
export function loadLineageEntries(
  currentSessionFile: string | undefined,
  liveBranch: readonly SessionEntry[],
  options: { maxLineageDepth?: number } & LineageFs = {},
): LineageEntries {
  const maxDepth = options.maxLineageDepth ?? 16;
  const exists = options.existsSync ?? defaultExistsSync;
  const ancestors: ParsedSessionFile[] = [];
  const seenPaths = new Set<string>();

  if (currentSessionFile && exists(currentSessionFile)) {
    seenPaths.add(currentSessionFile);
    const current = readSessionFile(currentSessionFile, options);
    let nextParent = current?.parentSession ?? null;
    let hops = 0;
    while (nextParent && !seenPaths.has(nextParent) && hops < maxDepth) {
      if (!exists(nextParent)) break;
      seenPaths.add(nextParent);
      const parsed = readSessionFile(nextParent, options);
      if (!parsed) break;
      ancestors.unshift(parsed);
      nextParent = parsed.parentSession;
      hops += 1;
    }
  }

  const entries: StoredLineageEntry[] = [];
  for (const anc of ancestors) collectEntries(anc.branch, anc.path, entries);
  collectEntries(liveBranch, currentSessionFile ?? null, entries);
  entries.sort((a, b) => (a.timestamp < b.timestamp ? -1 : a.timestamp > b.timestamp ? 1 : 0));

  const lastCoverageEndId = entries.length > 0 ? entries[entries.length - 1]!.data.coverage_end_id : null;
  const uncovered = entriesAfterId(liveBranch, lastCoverageEndId).filter((e) => !isOwnEntry(e));
  return {
    lineageFiles: [...ancestors.map((a) => a.path), ...(currentSessionFile ? [currentSessionFile] : [])],
    entries,
    lastCoverageEndId,
    uncoveredRounds: countCompletedRounds(uncovered),
  };
}

function entriesAfterId(branch: readonly SessionEntry[], id: string | null): SessionEntry[] {
  if (!id) return [...branch];
  const idx = branch.findIndex((e) => e.id === id);
  if (idx === -1) return [...branch];
  return branch.slice(idx + 1);
}

function isOwnEntry(entry: SessionEntry): boolean {
  return entry.type === "custom" && (entry as CustomEntry).customType === ENTRY_CUSTOM_TYPE;
}

/**
 * Walks `header.parentSession` links on disk (capped, cycle-safe) and
 * returns the newest valid `pi-reel.v1` entry from the nearest ancestor.
 * Reads each ancestor through the active-branch walker so abandoned
 * `/tree` branches never leak in.
 */
const MAX_PARENT_HOPS = 16;

export async function findLatestParentEntry(
  header: SessionHeader | null | undefined,
  reader: LineageFileReader = defaultReader,
): Promise<StoredReelEntry | undefined> {
  let currentPath =
    typeof header?.parentSession === "string" && header.parentSession.trim()
      ? header.parentSession.trim()
      : null;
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
    const { header: parentHeader, entries } = parseSessionLines(content);
    const { branch } = activeBranchFromEntries(entries);
    // Newest entry on the ACTIVE branch of this ancestor.
    for (let i = branch.length - 1; i >= 0; i -= 1) {
      const entry = branch[i]!;
      if (entry.type !== "custom") continue;
      const custom = entry as CustomEntry;
      if (custom.customType !== ENTRY_CUSTOM_TYPE) continue;
      if (!isReelEntryV1(custom.data)) continue;
      return { entryId: custom.id, timestamp: custom.timestamp, data: custom.data as ReelEntryV1 };
    }
    currentPath =
      typeof parentHeader?.parentSession === "string" && parentHeader.parentSession.trim()
        ? parentHeader.parentSession.trim()
        : null;
  }

  return undefined;
}

/** One completed round ≈ one assistant message entry. */
export function countCompletedRounds(entries: readonly SessionEntry[]): number {
  let rounds = 0;
  for (const entry of entries) {
    if (entry.type === "message" && (entry.message as { role?: string }).role === "assistant") {
      rounds += 1;
    }
  }
  return rounds;
}

function messageRole(entry: SessionEntry): string | undefined {
  if (entry.type !== "message") return undefined;
  return (entry.message as { role?: unknown }).role as string | undefined;
}

function assistantToolCallIds(entry: SessionEntry): Set<string> {
  const ids = new Set<string>();
  if (entry.type !== "message") return ids;
  const msg = entry.message as { role?: string; content?: unknown };
  if (msg.role !== "assistant" || !Array.isArray(msg.content)) return ids;
  for (const block of msg.content) {
    if (
      isRecord(block) && block.type === "toolCall" &&
      typeof block.id === "string" && block.id
    ) {
      ids.add(block.id);
    }
  }
  return ids;
}

function toolResultCallId(entry: SessionEntry): string | null {
  if (entry.type !== "message") return null;
  const msg = entry.message as { role?: string; toolCallId?: unknown };
  if (msg.role !== "toolResult" || typeof msg.toolCallId !== "string") return null;
  return msg.toolCallId;
}

export function hasOrphanedToolResult(entries: readonly SessionEntry[]): boolean {
  const calls = new Set<string>();
  for (const entry of entries) {
    for (const id of assistantToolCallIds(entry)) calls.add(id);
  }
  for (const entry of entries) {
    const rid = toolResultCallId(entry);
    if (rid && !calls.has(rid)) return true;
  }
  return false;
}

export function hasUnresolvedToolCalls(branch: readonly SessionEntry[]): boolean {
  const calls = new Set<string>();
  const results = new Set<string>();
  for (const entry of branch) {
    for (const id of assistantToolCallIds(entry)) calls.add(id);
    const rid = toolResultCallId(entry);
    if (rid) results.add(rid);
  }
  for (const id of calls) if (!results.has(id)) return true;
  return false;
}

/**
 * Walks back N complete rounds (user-message boundaries) without ever
 * splitting a toolCall/toolResult pair.
 */
export function findRoundBoundaryStart(messages: readonly SessionEntry[], rounds: number): number {
  if (rounds <= 0 || messages.length === 0) return messages.length;
  const userIdx: number[] = [];
  for (let i = 0; i < messages.length; i += 1) {
    if (messageRole(messages[i]) === "user") userIdx.push(i);
  }
  let start = userIdx.length > 0 ? (userIdx[Math.max(0, userIdx.length - rounds)] ?? 0) : 0;
  for (;;) {
    const calls = new Set<string>();
    for (let i = start; i < messages.length; i += 1) {
      for (const id of assistantToolCallIds(messages[i]!)) calls.add(id);
    }
    const first = messages[start];
    const rid = first ? toolResultCallId(first) : null;
    if (rid && !calls.has(rid) && start > 0) {
      start -= 1;
      continue;
    }
    break;
  }
  return start;
}

export interface TailMessages {
  entries: SessionMessageEntry[];
  finalThinking?: string;
  touchedPaths: string[];
}

function collectToolPaths(entries: readonly SessionEntry[]): string[] {
  const seen = new Set<string>();
  const paths: string[] = [];
  for (const entry of entries) {
    if (entry.type !== "message") continue;
    const msg = entry.message as { role?: string; content?: unknown };
    if (msg.role !== "assistant" || !Array.isArray(msg.content)) continue;
    for (const block of msg.content) {
      if (!isRecord(block) || block.type !== "toolCall") continue;
      const args = isRecord(block.arguments) ? block.arguments : {};
      for (const key of ["path", "file_path", "filePath", "filename"]) {
        const val = args[key];
        if (typeof val === "string" && val.trim() && !seen.has(val.trim())) {
          seen.add(val.trim());
          paths.push(val.trim().replace(/^\.\//, ""));
        }
      }
    }
  }
  return paths;
}

function extractFinalThinking(entries: readonly SessionEntry[]): string | undefined {
  const parts: string[] = [];
  for (let i = entries.length - 1; i >= 0; i -= 1) {
    const entry = entries[i]!;
    if (entry.type !== "message") continue;
    const msg = entry.message as { role?: string; content?: unknown };
    if (msg.role !== "assistant" || !Array.isArray(msg.content)) continue;
    for (const block of msg.content) {
      if (isRecord(block) && block.type === "thinking" && typeof block.thinking === "string") {
        parts.unshift(block.thinking);
      }
    }
    if (parts.length > 0) break;
  }
  if (parts.length === 0) return undefined;
  return parts.join("\n");
}

/**
 * Lifts the last `rounds` complete assistant/tool rounds from the live
 * branch as raw message entries, dropping a dangling in-flight toolCall at
 * the live edge.
 */
export function extractTailMessages(
  branch: readonly SessionEntry[],
  rounds: number,
): TailMessages {
  if (rounds <= 0) return { entries: [], touchedPaths: [] };
  const msgs = branch.filter(
    (e): e is SessionMessageEntry => e.type === "message",
  );
  if (msgs.length === 0) return { entries: [], touchedPaths: [] };

  const startIdx = findRoundBoundaryStart(msgs, rounds);
  let tail = msgs.slice(startIdx);

  for (;;) {
    const calls = new Set<string>();
    for (const entry of tail) {
      for (const id of assistantToolCallIds(entry)) calls.add(id);
    }
    const first = tail[0];
    const rid = first ? toolResultCallId(first) : null;
    if (rid && !calls.has(rid)) {
      tail = tail.slice(1);
      continue;
    }
    break;
  }
  if (tail.length === 0) return { entries: [], touchedPaths: [] };

  const tailCallIds = new Set<string>();
  const tailResultIds = new Set<string>();
  for (const entry of tail) {
    for (const id of assistantToolCallIds(entry)) tailCallIds.add(id);
    const rid = toolResultCallId(entry);
    if (rid) tailResultIds.add(rid);
  }
  const dangling = [...tailCallIds].filter((id) => !tailResultIds.has(id));
  if (dangling.length > 0) {
    const danglingSet = new Set(dangling);
    const trimmed: SessionMessageEntry[] = [];
    for (const entry of tail) {
      if (entry.type !== "message") continue;
      const msg = entry.message as { role?: string; content?: unknown[] };
      if (msg.role === "assistant" && Array.isArray(msg.content)) {
        const kept = msg.content.filter(
          (b) => !(isRecord(b) && b.type === "toolCall" && typeof b.id === "string" && danglingSet.has(b.id)),
        );
        const hasText = kept.some((b) => isRecord(b) && b.type === "text");
        const hasCalls = kept.some((b) => isRecord(b) && b.type === "toolCall");
        if (!hasText && !hasCalls) continue;
        trimmed.push({ ...entry, message: { ...(msg as object), content: kept } as SessionMessageEntry["message"] });
      } else if (msg.role === "toolResult" && typeof (msg as { toolCallId?: unknown }).toolCallId === "string") {
        trimmed.push(entry);
      } else {
        trimmed.push(entry);
      }
    }
    tail = trimmed;
  }

  const finalThinking = extractFinalThinking(tail);
  const touchedPaths = collectToolPaths(tail);
  return {
    entries: tail,
    ...(finalThinking ? { finalThinking } : {}),
    touchedPaths,
  };
}

export { collectToolPaths };

/**
 * Single-prompt autonomous guard: when the tail holds one user round with a
 * long autonomous tail that still exceeds `maxTailTokens`, slice trailing
 * assistant-step groups back-to-front to fit. Returns the trimmed entries
 * plus whether the overflow guard engaged.
 *
 * retcon's own `prepareTail` fix is out of scope here; this keeps pi-reel
 * from forking an oversize session that would trip `passesShrinkage`.
 */
export function guardSinglePromptOverflow(
  tailEntries: readonly SessionMessageEntry[],
  estimateTokens: (entries: readonly SessionMessageEntry[]) => number,
  maxTailTokens: number,
): { entries: SessionMessageEntry[]; guardEngaged: boolean; droppedToEmpty: boolean } {
  if (maxTailTokens <= 0) return { entries: [], guardEngaged: true, droppedToEmpty: true };
  if (estimateTokens(tailEntries) <= maxTailTokens) {
    return { entries: [...tailEntries], guardEngaged: false, droppedToEmpty: false };
  }
  const userCount = tailEntries.filter((e) => (e.message as { role?: string }).role === "user").length;
  if (userCount !== 1) return { entries: [...tailEntries], guardEngaged: false, droppedToEmpty: false };
  // Partition after the leading user turn into assistant-step groups.
  const steps: SessionMessageEntry[][] = [];
  for (const m of tailEntries.slice(1)) {
    const role = (m.message as { role?: string }).role;
    if (role === "assistant") steps.push([m]);
    else if (steps.length > 0) steps[steps.length - 1]!.push(m);
  }
  while (steps.length > 1 && estimateTokens(steps.flat() as SessionMessageEntry[]) > maxTailTokens) {
    steps.shift();
  }
  const kept = steps.flat() as SessionMessageEntry[];
  if (kept.length === 0 || estimateTokens(kept) > maxTailTokens) {
    return { entries: [], guardEngaged: true, droppedToEmpty: true };
  }
  const first = kept[0]!;
  const bridgeTs = typeof (first as unknown as { timestamp?: unknown }).timestamp === "number"
    ? ((first as unknown as { timestamp: number }).timestamp - 1)
    : 0;
  const bridge = {
    id: "pi-reel-continue-bridge",
    type: "message",
    timestamp: new Date(bridgeTs).toISOString(),
    message: { role: "user", content: [{ type: "text", text: "Continue." }] },
  } as unknown as SessionMessageEntry;
  return { entries: [bridge, ...kept], guardEngaged: true, droppedToEmpty: false };
}
