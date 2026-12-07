import type { CustomEntry, SessionEntry, SessionMessageEntry } from "@earendil-works/pi-coding-agent";
import { estimateTextTokens, redactSecretValue, sanitizeForContext } from "../shared/normalize.ts";
import { isEntryCustomType, type StoredGraftEntry } from "../shared/schema.ts";

export interface DeltaWindow {
  coverageStartId: string | null;
  coverageEndId: string | null;
  /** Uncovered entries in chronological order (excluding our own annotation entries). */
  entries: SessionEntry[];
}

export interface DistilledDelta {
  text: string;
  rawEstimatedTokens: number;
  assistantRounds: number;
  userMessages: number;
  truncated: boolean;
}

interface TrackedToolCall {
  name: string;
  args: Record<string, unknown>;
}

const MAX_SUCCESS_BASH_CHARS = 320;
const MAX_FAILED_TOOL_CHARS = 1_200;
const MAX_EDIT_SNIPPET_CHARS = 240;

/**
 * Slices the branch after `latestAnnotation.data.coverage_end_id`, excluding
 * own pi-graft.v1 custom entries so appending an annotation never
 * counts as new uncovered history.
 */
export function findDeltaWindow(
  branch: readonly SessionEntry[],
  latestAnnotation?: StoredGraftEntry,
): DeltaWindow {
  const coverageStartId = latestAnnotation?.data.coverage_end_id ?? null;
  let startIndex = 0;
  if (coverageStartId) {
    const idx = branch.findIndex((entry) => entry.id === coverageStartId);
    if (idx !== -1) {
      startIndex = idx + 1;
    }
  }

  const entries: SessionEntry[] = [];
  for (let i = startIndex; i < branch.length; i += 1) {
    const entry = branch[i];
    if (entry.type === "custom" && isEntryCustomType((entry as CustomEntry).customType)) {
      continue;
    }
    entries.push(entry);
  }

  const coverageEndId = entries.length > 0 ? entries[entries.length - 1].id : null;
  return { coverageStartId, coverageEndId, entries };
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === "object" && !Array.isArray(value);
}

function extractTextFromContent(content: unknown): string {
  if (typeof content === "string") return content;
  if (!Array.isArray(content)) return "";
  const parts: string[] = [];
  for (const block of content) {
    if (!isRecord(block)) continue;
    if (block.type === "text" && typeof block.text === "string") {
      parts.push(block.text);
    }
  }
  return parts.join("\n");
}

function countLines(text: string): number {
  if (!text) return 0;
  return text.split(/\r?\n/).length;
}

function boundExcerpt(text: string, maxChars: number): string {
  const trimmed = text.trim();
  if (trimmed.length <= maxChars) return trimmed;
  const headLen = Math.floor(maxChars * 0.45);
  const tailLen = Math.max(0, maxChars - headLen - 16);
  return `${trimmed.slice(0, headLen).trimEnd()}\n... [clipped] ...\n${trimmed.slice(trimmed.length - tailLen).trimStart()}`;
}

function firstStringArg(args: Record<string, unknown>, keys: readonly string[]): string | undefined {
  for (const key of keys) {
    const val = args[key];
    if (typeof val === "string" && val.trim()) return val.trim();
  }
  return undefined;
}

function formatToolCallSummary(
  name: string,
  args: Record<string, unknown>,
  cwd: string,
): string | null {
  const lower = name.toLowerCase();
  const path = firstStringArg(args, ["path", "file_path", "filePath", "filename"]);
  const safePath = path ? sanitizeForContext(path, cwd).replace(/^\.\//, "") : undefined;

  if (lower === "read" || lower === "read_file") {
    // Result line carries `{ path, lines }`; skip noisy call echo.
    return null;
  }

  if (lower === "edit" || lower === "edit_file") {
    const oldText = firstStringArg(args, ["oldText", "old_string", "target", "Target"]) ?? "";
    const newText = firstStringArg(args, ["newText", "new_string", "replacement", "Replacement"]) ?? "";
    const removed = oldText ? countLines(oldText) : 0;
    const added = newText ? countLines(newText) : 0;
    const header = safePath ? `edit ${safePath}` : "edit";
    const diffStat = removed || added ? ` (-${removed}/+${added} lines)` : "";
    const preview = newText
      ? ` -> ${boundExcerpt(sanitizeForContext(newText, cwd).replace(/\s+/g, " "), MAX_EDIT_SNIPPET_CHARS)}`
      : "";
    return `[call ${header}${diffStat}]${preview}`;
  }

  if (lower === "write" || lower === "write_file") {
    const content = firstStringArg(args, ["content", "Content"]) ?? "";
    const lines = content ? ` (${countLines(content)} lines)` : "";
    return `[call write ${safePath ?? "<unknown>"}${lines}]`;
  }

  if (lower === "bash" || lower === "run_command" || lower === "shell") {
    const cmd = firstStringArg(args, ["command", "cmd", "CommandLine"]) ?? "";
    return `[call bash: ${boundExcerpt(sanitizeForContext(cmd, cwd), 240)}]`;
  }

  const redacted = redactSecretValue(args);
  const compact = JSON.stringify(redacted);
  return `[call ${name}: ${boundExcerpt(compact, 200)}]`;
}

function formatToolResultSummary(
  toolName: string,
  args: Record<string, unknown> | undefined,
  rawText: string,
  isError: boolean,
  cwd: string,
): string {
  const lower = toolName.toLowerCase();
  const sanitized = sanitizeForContext(rawText, cwd);
  const path = args ? firstStringArg(args, ["path", "file_path", "filePath", "filename"]) : undefined;
  const safePath = path ? sanitizeForContext(path, cwd).replace(/^\.\//, "") : "<file>";

  if (lower === "read" || lower === "read_file") {
    if (isError) {
      return `[read ${safePath} FAILED: ${boundExcerpt(sanitized, 300)}]`;
    }
    return `[read ${safePath} (${countLines(rawText)} lines)]`;
  }

  if (lower === "edit" || lower === "edit_file" || lower === "write" || lower === "write_file") {
    if (isError) {
      return `[${lower} ${safePath} FAILED: ${boundExcerpt(sanitized, MAX_FAILED_TOOL_CHARS)}]`;
    }
    return `[${lower} ${safePath} ok]`;
  }

  if (isError) {
    return `[${toolName} FAILED]\n${boundExcerpt(sanitized, MAX_FAILED_TOOL_CHARS)}`;
  }

  const trimmed = sanitized.trim();
  if (!trimmed) {
    return `[${toolName} ok]`;
  }
  return `[${toolName} ok] ${boundExcerpt(trimmed, MAX_SUCCESS_BASH_CHARS)}`;
}

function estimateRawMessageTokens(entry: SessionMessageEntry): number {
  const msg = entry.message as unknown;
  if (!isRecord(msg)) return 0;
  const content = msg.content;
  if (typeof content === "string") return estimateTextTokens(content);
  if (!Array.isArray(content)) return 0;
  let total = 0;
  for (const block of content) {
    if (!isRecord(block)) continue;
    if (typeof block.text === "string") total += estimateTextTokens(block.text);
    else if (typeof block.thinking === "string") total += estimateTextTokens(block.thinking);
    else if (block.type === "toolCall" && block.arguments !== undefined) {
      total += estimateTextTokens(JSON.stringify(block.arguments));
    }
  }
  return total;
}

/**
 * Deterministically distills a delta window of Pi session entries into a compact,
 * sanitized transcript suitable for a single-shot cheap LLM call.
 */
export function distillDelta(
  entries: readonly SessionEntry[],
  cwd: string,
  maxChars = 32_000,
): DistilledDelta {
  const toolCalls = new Map<string, TrackedToolCall>();
  const chunks: string[] = [];
  let rawEstimatedTokens = 0;
  let assistantRounds = 0;
  let userMessages = 0;

  for (const entry of entries) {
    if (entry.type === "compaction") {
      chunks.push("[session compaction occurred]");
      continue;
    }
    if (entry.type === "branch_summary") {
      const summaryText = sanitizeForContext(entry.summary, cwd);
      chunks.push(`[branch summary]\n${boundExcerpt(summaryText, 600)}`);
      continue;
    }
    if (entry.type !== "message") continue;

    rawEstimatedTokens += estimateRawMessageTokens(entry);
    const msg = entry.message as unknown as Record<string, unknown>;
    const role = typeof msg.role === "string" ? msg.role : "";

    if (role === "user") {
      const text = sanitizeForContext(extractTextFromContent(msg.content), cwd).trim();
      if (text) {
        userMessages += 1;
        chunks.push(`USER:\n${text}`);
      }
      continue;
    }

    if (role === "assistant") {
      assistantRounds += 1;
      const lines: string[] = [];
      const content = msg.content;
      if (typeof content === "string" && content.trim()) {
        lines.push(sanitizeForContext(content, cwd).trim());
      } else if (Array.isArray(content)) {
        for (const block of content) {
          if (!isRecord(block)) continue;
          if (block.type === "text" && typeof block.text === "string" && block.text.trim()) {
            lines.push(sanitizeForContext(block.text, cwd).trim());
          } else if (block.type === "toolCall" && typeof block.name === "string") {
            const args = isRecord(block.arguments) ? block.arguments : {};
            if (typeof block.id === "string" && block.id) {
              toolCalls.set(block.id, { name: block.name, args });
            }
            const summary = formatToolCallSummary(block.name, args, cwd);
            if (summary) lines.push(summary);
          }
        }
      }
      if (lines.length > 0) {
        chunks.push(`ASSISTANT:\n${lines.join("\n")}`);
      }
      continue;
    }

    if (role === "toolResult") {
      const toolCallId = typeof msg.toolCallId === "string" ? msg.toolCallId : "";
      const tracked = toolCallId ? toolCalls.get(toolCallId) : undefined;
      const toolName =
        (typeof msg.toolName === "string" && msg.toolName) || tracked?.name || "tool";
      const rawText = extractTextFromContent(msg.content);
      const isError = Boolean(msg.isError);
      chunks.push(formatToolResultSummary(toolName, tracked?.args, rawText, isError, cwd));
    }
  }

  const joined = chunks.join("\n\n");
  if (joined.length <= maxChars) {
    return {
      text: joined,
      rawEstimatedTokens,
      assistantRounds,
      userMessages,
      truncated: false,
    };
  }

  // Keep leading context and most recent turns when clamping to maxChars.
  const headBudget = Math.floor(maxChars * 0.35);
  const marker = "\n\n[... earlier distilled turns truncated ...]\n\n";
  const tailBudget = Math.max(0, maxChars - headBudget - marker.length);
  const clamped = `${joined.slice(0, headBudget).trimEnd()}${marker}${joined.slice(joined.length - tailBudget).trimStart()}`;

  return {
    text: clamped,
    rawEstimatedTokens,
    assistantRounds,
    userMessages,
    truncated: true,
  };
}
