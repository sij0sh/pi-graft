import type { SessionEntry } from "@earendil-works/pi-coding-agent";
import type { Msg, RecordedCall, RetconPlugin, Step } from "@retcon/core";
import { sanitizeForContext } from "./normalize.ts";
import type { PiBranch, PiEntry } from "./pi-session.ts";
import type { CriticalToolCall } from "./schema.ts";

const MAX_SINGLE_OUTPUT_BYTES = 4_000;
const MAX_TOTAL_OUTPUT_BYTES = 12_000;

function extractResultText(content: unknown): string {
  if (typeof content === "string") return content;
  if (!Array.isArray(content)) return "";
  return content
    .filter(
      (b): b is { type: "text"; text: string } =>
        Boolean(b) &&
        typeof b === "object" &&
        (b as { type?: unknown }).type === "text" &&
        typeof (b as { text?: unknown }).text === "string",
    )
    .map((b) => b.text)
    .join("\n");
}

function truncateUtf8(text: string, maxBytes: number): string {
  const buf = Buffer.from(text, "utf8");
  if (buf.byteLength <= maxBytes) return text;
  return `${buf
    .subarray(0, Math.max(0, maxBytes - 16))
    .toString("utf8")
    .trimEnd()}\n…[truncated]`;
}

type IndexedTool = { tool: string; args: Record<string, unknown>; content: string; isError: boolean };

function indexBranchEntries(
  entries: readonly (PiEntry | SessionEntry)[],
  callsById: Map<string, { name: string; args: Record<string, unknown> }>,
  resultsByEntryId: Map<
    string,
    { toolCallId?: string; toolName: string; args?: Record<string, unknown>; content: unknown; isError: boolean }
  >,
): void {
  for (const e of entries) {
    if (e.type === "bashExecution") {
      const b = e as unknown as { id: string; command?: unknown; output?: unknown; exitCode?: unknown };
      resultsByEntryId.set(b.id, {
        toolName: "bash",
        args: { command: typeof b.command === "string" ? b.command : "" },
        content: typeof b.output === "string" ? b.output : "",
        isError: typeof b.exitCode === "number" && b.exitCode !== 0,
      });
      continue;
    }
    if (e.type !== "message" || !("message" in e) || !e.message || typeof e.message !== "object") continue;
    const m = e.message as unknown as Record<string, unknown>;
    if (m.role === "assistant" && Array.isArray(m.content)) {
      for (const blk of m.content as Array<Record<string, unknown>>) {
        if (blk?.type === "toolCall" && typeof blk.id === "string" && typeof blk.name === "string") {
          callsById.set(blk.id, {
            name: blk.name,
            args: blk.arguments && typeof blk.arguments === "object" ? (blk.arguments as Record<string, unknown>) : {},
          });
        }
      }
    } else if (m.role === "toolResult" && typeof m.toolCallId === "string") {
      resultsByEntryId.set(e.id, {
        toolCallId: m.toolCallId,
        toolName: typeof m.toolName === "string" ? m.toolName : "tool",
        content: m.content,
        isError: Boolean(m.isError),
      });
    }
  }
}

/**
 * Resolves `critical_tool_calls` (canonical toolResult/bashExecution entry ids)
 * against ancestor branches plus the live branch.
 * - Skips pairs already present in `tailMessages`.
 * - Promotes `read` calls into `promotedReadPaths` so Turn 2a reads fresh disk content.
 * - Sanitizes and byte-caps non-file outputs for Turn 2b replay.
 */
export function resolveCriticalTools(
  items: readonly CriticalToolCall[],
  ancestorBranches: readonly PiBranch[],
  liveBranch: readonly SessionEntry[],
  tailMessages: readonly Msg[],
  cwd: string,
): { recordedCalls: RecordedCall[]; promotedReadPaths: string[] } {
  if (items.length === 0) return { recordedCalls: [], promotedReadPaths: [] };

  const tailCallIds = new Set<string>();
  for (const m of tailMessages) {
    if (m.role === "toolResult" && typeof m.toolCallId === "string") tailCallIds.add(m.toolCallId);
  }

  const callsById = new Map<string, { name: string; args: Record<string, unknown> }>();
  const resultsByEntryId = new Map<
    string,
    { toolCallId?: string; toolName: string; args?: Record<string, unknown>; content: unknown; isError: boolean }
  >();
  for (const b of ancestorBranches) indexBranchEntries(b.entries, callsById, resultsByEntryId);
  indexBranchEntries(liveBranch, callsById, resultsByEntryId);

  const recordedCalls: RecordedCall[] = [];
  const promotedReadPaths: string[] = [];
  let totalBytes = 0;

  for (const item of items) {
    const res = resultsByEntryId.get(item.ref);
    if (!res || (res.toolCallId && tailCallIds.has(res.toolCallId))) continue;
    const call = res.toolCallId ? callsById.get(res.toolCallId) : undefined;
    const tool = call?.name ?? res.toolName;
    const args = call?.args ?? res.args ?? {};
    if (tool === "read" && typeof args.path === "string" && args.path.trim()) {
      promotedReadPaths.push(args.path.trim());
      continue;
    }
    const raw = sanitizeForContext(extractResultText(res.content).trim(), cwd);
    if (!raw) continue;
    const remaining = MAX_TOTAL_OUTPUT_BYTES - totalBytes;
    if (remaining < 128) break;
    const clipped = truncateUtf8(raw, Math.min(MAX_SINGLE_OUTPUT_BYTES, remaining));
    totalBytes += Buffer.byteLength(clipped, "utf8");
    const entry: IndexedTool = { tool, args, content: clipped, isError: res.isError };
    recordedCalls.push({
      tool: entry.tool,
      args: entry.args,
      recorded: { content: entry.content, isError: entry.isError },
    });
  }
  return { recordedCalls, promotedReadPaths };
}

export function createReplayPlugin(recordedCalls: RecordedCall[]): RetconPlugin | undefined {
  if (recordedCalls.length === 0) return undefined;
  return {
    name: "pi-graft-critical-tools",
    steps(steps: Step[], ctx) {
      const closing = steps.at(-1);
      const before = steps.slice(0, -1);
      const step: Step = {
        ...(ctx.thinking !== "off" ? { think: "Recalling critical command outputs from earlier in the session." } : {}),
        calls: recordedCalls,
        expectError: true,
      };
      return closing ? [...before, step, closing] : [...before, step];
    },
  };
}
