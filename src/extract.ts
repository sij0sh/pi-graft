import type {
  Api,
  AssistantMessage,
  Context,
  Message,
  Model,
  ModelsSimpleStreamOptions,
} from "@earendil-works/pi-ai";
import { convertToLlm, type ExtensionContext } from "@earendil-works/pi-coding-agent";
import type { ExtractConfig } from "./config.ts";
import { probeGitState, type GitRunner } from "./git.ts";
import type { UncoveredWindow } from "./lineage.ts";
import {
  ENTRY_SCHEMA_VERSION,
  mergeGraftFields,
  parseGraftDeltaOutput,
  type GraftDeltaFields,
  type GraftEntryV1,
  type ReducedGraft,
  type StoredGraftEntry,
} from "./schema.ts";

/**
 * Cache-warm state extraction. The side call replays the live session's
 * provider-visible prefix byte-for-byte (system prompt + tool declarations
 * travel as `role: "system"` transcript messages in Pi) and appends ONE
 * trailing user message. Model, thinking level and session id stay those of
 * the live session, so the provider's prefix cache covers everything but the
 * extraction prompt. Nothing here touches the history: retcon compiles only
 * after extraction has finished.
 */

type AgentMessages = Parameters<typeof convertToLlm>[0];

export interface CompletionInterface {
  complete(model: Model<Api>, context: Context, options?: ModelsSimpleStreamOptions): Promise<AssistantMessage>;
}

export function createRegistryCompletion(ctx: Pick<ExtensionContext, "modelRegistry">): CompletionInterface {
  return {
    complete(model, context, options) {
      return ctx.modelRegistry.streamSimple(model, context, options).result();
    },
  };
}

const EXTRACTION_INSTRUCTIONS = `[pi-graft state checkpoint — not a task request]
Pause the task. Do NOT call any tools. Record the session state for the conversation above as ONE raw JSON object (no markdown fences, no commentary) with this exact shape:

{
  "topics": ["3-6 lowercase canonical subsystem/topic tags"],
  "decisions": [
    { "id": "D1", "statement": "concise architectural or implementation decision", "status": "active | superseded | rejected", "supersedes": "optional prior decision id", "paths": ["repo-relative/file.ts"] }
  ],
  "pitfalls": [ { "statement": "non-obvious quirk, bug root cause, or gotcha", "paths": ["repo-relative/file.ts"] } ],
  "invariants": [ { "statement": "explicit human must/never rule still active", "paths": ["repo-relative/file.ts"], "authority": "human | assistant" } ],
  "dead_ends": [ { "approach": "failed approach", "reason": "why it failed or was abandoned", "paths": ["repo-relative/file.ts"] } ],
  "key_files": [ { "path": "repo-relative/file.ts", "role": "target | dependency | test | reference" } ],
  "rolling_state": {
    "goal": "current objective reflecting any user pivots",
    "completed": ["concise settled milestones"],
    "in_progress": ["uncommitted, temporary, or partial work on disk right now"],
    "open_issues": ["unresolved bugs or unverified requirements"],
    "next_step": "immediate next action"
  },
  "recover_hints": { "paths": ["repo-relative/file.ts"], "topics": ["older-subsystem"], "queries": ["what earlier context to bring back"] }
}

Rules:
1. Items in PREVIOUS STATE are preserved verbatim by code: emit ONLY NEW items from the turns after the previous checkpoint (do NOT re-emit unchanged prior items).
2. If those turns reverse or replace an earlier decision (e.g. D1), emit the new decision with a fresh id and "supersedes": "D1". If an earlier decision's condition was satisfied or its phase is finished, re-emit its id with "status": "superseded".
3. Always emit the full current rolling_state and current topics.
4. Do NOT record transient typos or generic tool errors as pitfalls; only non-obvious root causes or constraints.
5. Keep every string concise and factual. Never invent file paths, commands, or outcomes not present above.
6. "recover_hints" is OPTIONAL: include it only when the current work returns to something handled much earlier in this session that is no longer visible in detail above (files, subsystems, earlier conclusions). Omit it otherwise.
7. Output raw JSON only.`;

/** Retired (superseded/rejected) decisions ride as ids only: keeps PREVIOUS STATE small, ids never reused. */
function compactPrior(previous: ReducedGraft): Record<string, unknown> {
  const retired = previous.decisions.filter((d) => d.status !== "active").map((d) => d.id);
  return {
    ...previous,
    decisions: previous.decisions.filter((d) => d.status === "active"),
    ...(retired.length > 0 ? { retired_decision_ids: retired } : {}),
  };
}

export function buildExtractionPrompt(previous: ReducedGraft | undefined, window: Pick<UncoveredWindow, "rounds">): string {
  const prior = previous
    ? `PREVIOUS STATE:\n${JSON.stringify(compactPrior(previous))}`
    : "PREVIOUS STATE: (none — first checkpoint on this branch)";
  const scope = previous
    ? `New since the previous checkpoint: the last ${window.rounds} assistant round(s).`
    : "Everything above is new.";
  return `${EXTRACTION_INSTRUCTIONS}\n\n${prior}\n\n${scope}`;
}

const CORRECTION_PROMPT =
  "That was not a valid checkpoint. Do NOT call tools. Reply with the single raw JSON object only, exactly matching the shape above.";

const TRUNCATED_CORRECTION_PROMPT =
  "Your previous reply hit the output limit before the JSON was complete. Do NOT call tools. Reply with ONE raw JSON object holding only concise NEW delta items.";
/** Ceiling for the truncation retry's output budget. */
const MAX_RETRY_TOKENS = 16_384;

type MessageKey = { role?: unknown; timestamp?: unknown; toolCallId?: unknown };

function sameMessage(a: MessageKey, b: MessageKey): boolean {
  if (a.role !== b.role) return false;
  // Parallel tool results can share a millisecond: the call id is the identity.
  if (a.role === "toolResult" && (a.toolCallId !== undefined || b.toolCallId !== undefined)) {
    return a.toolCallId === b.toolCallId;
  }
  return a.timestamp !== undefined && a.timestamp === b.timestamp;
}

/**
 * Prefers the last wire snapshot (`context_with_system`, i.e. after other
 * extensions' context transforms) as the cached prefix, extended with the
 * projection's messages that arrived after it. Anchors on the newest
 * snapshot message the projection still holds, so a trailing synthetic
 * message (another extension's reminder) only costs itself, not the prefix.
 * Falls back to the projection alone (flagged `coldRisk`) when nothing anchors.
 */
export function reconcileWireMessages(
  snapshot: AgentMessages | undefined,
  projection: AgentMessages,
): { messages: AgentMessages; coldRisk: boolean } {
  if (!snapshot || snapshot.length === 0) return { messages: projection, coldRisk: false };
  for (let j = snapshot.length - 1; j >= 0; j -= 1) {
    const anchor = snapshot[j] as MessageKey;
    for (let i = projection.length - 1; i >= 0; i -= 1) {
      if (sameMessage(projection[i] as never, anchor)) {
        return { messages: [...snapshot.slice(0, j + 1), ...projection.slice(i + 1)], coldRisk: false };
      }
    }
  }
  return { messages: projection, coldRisk: true };
}

function assistantText(message: AssistantMessage): string {
  return message.content
    .filter((b): b is { type: "text"; text: string } => b.type === "text" && typeof b.text === "string")
    .map((b) => b.text)
    .join("\n")
    .trim();
}

function hasToolCall(message: AssistantMessage): boolean {
  return message.content.some((b) => b.type === "toolCall");
}

function userMessage(text: string): Message {
  return { role: "user", content: [{ type: "text", text }], timestamp: Date.now() };
}

/** Assistant reply re-sent on retry: text only (a toolCall without its result would be rejected). */
function retryEcho(reply: AssistantMessage): Message {
  const text = assistantText(reply) || "(no JSON produced)";
  return { ...reply, content: [{ type: "text", text }], stopReason: "stop", rawStopReason: "stop" } as Message;
}

export interface ExtractUsage {
  input: number;
  output: number;
  cacheRead: number;
  cacheWrite: number;
}

export type ExtractStatus = "appended" | "up_to_date" | "no_headroom" | "no_model" | "failed" | "aborted";

export interface ExtractResult {
  status: ExtractStatus;
  entry?: GraftEntryV1;
  usage?: ExtractUsage;
  coldRisk?: boolean;
  error?: string;
}

export interface ExtractInput {
  cwd: string;
  model: Model<Api> | undefined;
  /** Live session thinking level ("off" → no reasoning option, exactly like the agent loop). */
  thinkingLevel: string | undefined;
  sessionId: string;
  /** Projection messages (`sessionManager.buildSessionProjection().messages`). */
  projection: AgentMessages;
  /** Last `context_with_system` snapshot, if captured this session. */
  snapshot?: AgentMessages;
  previous?: StoredGraftEntry;
  window: UncoveredWindow;
  /** Context usage right now; `tokens: null` (just compacted) skips the headroom gate. */
  usage?: { tokens: number | null; contextWindow: number };
  config: Pick<ExtractConfig, "maxTokens">;
  completion: CompletionInterface;
  thinkingBudgets?: ModelsSimpleStreamOptions["thinkingBudgets"];
  gitRunner?: GitRunner;
  signal?: AbortSignal;
  force?: boolean;
  /** Debug hook: observe the provider payload (never modifies it). */
  onPayload?: (payload: unknown) => void;
}

function reducedOf(previous: StoredGraftEntry | undefined): ReducedGraft | undefined {
  if (!previous) return undefined;
  const d = previous.data;
  return {
    topics: d.topics,
    decisions: d.decisions,
    pitfalls: d.pitfalls,
    invariants: d.invariants,
    dead_ends: d.dead_ends,
    key_files: d.key_files,
    rolling_state: d.rolling_state,
  };
}

function addUsage(acc: ExtractUsage | undefined, u: AssistantMessage["usage"] | undefined): ExtractUsage | undefined {
  if (!u) return acc;
  const base = acc ?? { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 };
  return {
    input: base.input + (u.input ?? 0),
    output: base.output + (u.output ?? 0),
    cacheRead: base.cacheRead + (u.cacheRead ?? 0),
    cacheWrite: base.cacheWrite + (u.cacheWrite ?? 0),
  };
}

/** Estimated tokens the extraction adds on top of the live context. */
export function extractionOverheadTokens(prompt: string, maxTokens: number): number {
  return Math.ceil(prompt.length / 4) + maxTokens + 64;
}

/** Doubled output budget for a truncated reply, or undefined when remaining headroom cannot fit a retry. */
function retryMaxTokens(input: ExtractInput, prompt: string): number | undefined {
  const base = input.config.maxTokens;
  const next = Math.max(base, Math.min(MAX_RETRY_TOKENS, base * 2));
  const u = input.usage;
  if (u && u.tokens !== null && u.contextWindow > 0) {
    // Reply echo + nudge ride along: budget the first reply's size too.
    const room = u.contextWindow - u.tokens - extractionOverheadTokens(prompt, 0) - base - 256;
    if (room < 512) return undefined;
    return Math.min(next, room);
  }
  return next;
}

/**
 * Runs the cache-warm extraction and returns a stamped `pi-graft.v1` entry.
 * Does not append: the caller re-checks staleness and appends on the parent.
 */
export async function extractState(input: ExtractInput): Promise<ExtractResult> {
  const { window } = input;
  if ((!window.coverageEndId || window.entries.length === 0) && !input.force) return { status: "up_to_date" };
  if (!input.model) return { status: "no_model" };

  const previous = reducedOf(input.previous);
  const prompt = buildExtractionPrompt(previous, window);
  if (input.usage && input.usage.tokens !== null && input.usage.contextWindow > 0) {
    const need = input.usage.tokens + extractionOverheadTokens(prompt, input.config.maxTokens);
    if (need >= input.usage.contextWindow) return { status: "no_headroom" };
  }

  const { messages: wire, coldRisk } = reconcileWireMessages(input.snapshot, input.projection);
  const messages: Message[] = [...convertToLlm(wire), userMessage(prompt)];
  const options: ModelsSimpleStreamOptions = {
    maxTokens: input.config.maxTokens,
    sessionId: input.sessionId,
    // Never continue (or hijack) the main conversation's server-side thread.
    disableContinuation: true,
    signal: input.signal,
  };
  if (input.thinkingLevel && input.thinkingLevel !== "off") {
    options.reasoning = input.thinkingLevel as ModelsSimpleStreamOptions["reasoning"];
  }
  if (input.thinkingBudgets) options.thinkingBudgets = input.thinkingBudgets;
  if (input.onPayload) {
    const observe = input.onPayload;
    options.onPayload = (payload) => {
      observe(payload);
      return undefined;
    };
  }

  const gitPromise = probeGitState(input.cwd, input.gitRunner);
  let usage: ExtractUsage | undefined;
  let delta: GraftDeltaFields | undefined;
  let lastError = "no reply";
  let context: Context = { messages };
  let attemptOptions = options;
  for (let attempt = 0; attempt < 2 && !delta; attempt += 1) {
    let reply: AssistantMessage;
    try {
      reply = await input.completion.complete(input.model, context, attemptOptions);
    } catch (error) {
      if (input.signal?.aborted) return { status: "aborted", usage, coldRisk };
      return { status: "failed", usage, coldRisk, error: error instanceof Error ? error.message : String(error) };
    }
    usage = addUsage(usage, reply.usage);
    if (reply.stopReason === "aborted" || input.signal?.aborted) return { status: "aborted", usage, coldRisk };
    if (reply.stopReason === "error") {
      return { status: "failed", usage, coldRisk, error: reply.errorMessage || "model returned an error" };
    }
    try {
      if (hasToolCall(reply) && !assistantText(reply)) throw new Error("model attempted a tool call");
      delta = parseGraftDeltaOutput(assistantText(reply));
    } catch (error) {
      lastError = error instanceof Error ? error.message : String(error);
      // Still cache-warm: the retry only extends the prefix. Never toggle reasoning here
      // (DeepSeek encodes effort at token 0; changing it busts the KV prefix): on
      // truncation only widen maxTokens, within the context headroom.
      const truncated = reply.stopReason === "length";
      if (truncated) {
        const widened = retryMaxTokens(input, prompt);
        if (widened === undefined) break;
        attemptOptions = { ...options, maxTokens: widened };
      }
      const nudge = truncated ? TRUNCATED_CORRECTION_PROMPT : CORRECTION_PROMPT;
      context = { messages: [...context.messages, retryEcho(reply), userMessage(nudge)] };
    }
  }
  if (!delta) return { status: "failed", usage, coldRisk, error: lastError };

  const git = await gitPromise;
  const semantic = mergeGraftFields(previous, delta, window.hasHumanTurn);
  const entry: GraftEntryV1 = {
    schema_version: ENTRY_SCHEMA_VERSION,
    coverage_start_id: window.coverageStartId,
    coverage_end_id: window.coverageEndId ?? input.previous?.data.coverage_end_id ?? "",
    has_human_turn: window.hasHumanTurn,
    git_head: git.git_head,
    dirty_files: git.dirty_files,
    producer_model: `${input.model.provider}/${input.model.id}`,
    ...semantic,
  };
  return { status: "appended", entry, usage, coldRisk };
}
