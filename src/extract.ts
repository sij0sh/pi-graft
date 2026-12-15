import type { Api, AssistantMessage, Context, Message, Model, ModelsSimpleStreamOptions } from "@earendil-works/pi-ai";
import { convertToLlm, type ExtensionContext } from "@earendil-works/pi-coding-agent";
import { carryFirstCheckpointAnchors, extractOpeningUserText } from "./anchors.ts";
import type { ExtractConfig } from "./config.ts";
import {
  buildExtractionPrompt,
  CORRECTION_PROMPT,
  formatPitfallIssues,
  truncatedCorrectionPrompt,
} from "./extract-prompt.ts";
import { type GitRunner, probeGitState } from "./git.ts";
import type { UncoveredWindow } from "./lineage.ts";
import {
  finalizeCheckpoint,
  findNonCausalPitfalls,
  type GraftDeltaFields,
  type GraftEntry,
  looksTruncatedJson,
  parseGraftDeltaOutput,
  type ReducedGraft,
  type RefIndex,
  type RefRuleReport,
  type StoredGraftEntry,
  semanticOf,
  stampGraftEntry,
} from "./schema.ts";

export { buildExtractionPrompt } from "./extract-prompt.ts";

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

const MAX_RETRY_TOKENS = 24_576;
const effectiveMaxTokens = (requested: number, model: Pick<Model<Api>, "maxTokens">): number =>
  model.maxTokens > 0 ? Math.min(requested, model.maxTokens) : requested;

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

const hasToolCall = (message: AssistantMessage): boolean => message.content.some((b) => b.type === "toolCall");
const userMessage = (text: string): Message => ({
  role: "user",
  content: [{ type: "text", text }],
  timestamp: Date.now(),
});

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
  entry?: GraftEntry;
  usage?: ExtractUsage;
  coldRisk?: boolean;
  error?: string;
  /** Last reply's stop reason (truncation diagnosis). */
  stopReason?: string;
  /** Some reply was judged truncated (length stop, output at cap, or unclosed JSON). */
  truncated?: boolean;
  /** Evidence-ref rule outcome. */
  refs?: RefRuleReport;
}

export interface ExtractInput {
  cwd: string;
  model: Model<Api> | undefined;
  /** Live session thinking level ("off" → no reasoning option, exactly like the agent loop). */
  thinkingLevel: string | undefined;
  /** Session id for provider-side caching; omitted when `crossModel`. */
  sessionId?: string;
  /**
   * Target model differs from the session model: no shared KV prefix. Omits
   * `sessionId` and `thinkingBudgets` (no cross-model thread/budget state) and
   * flags the result `coldRisk`. Callers clamp `usage.contextWindow`.
   */
  crossModel?: boolean;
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
  /** Entry/tool-call ids refs may cite (branch). Absent: refs unchecked, `verified` downgraded. */
  refIndex?: RefIndex;
}

const reducedOf = (previous: StoredGraftEntry | undefined): ReducedGraft | undefined =>
  previous ? semanticOf(previous.data) : undefined;

/**
 * Output-cap detection: an explicit `length` stop, output that reached the
 * effective cap (some providers clamp below the requested budget and still
 * report `stop`), or JSON that opens but never closes.
 */
function isTruncatedReply(reply: AssistantMessage, requestedMax: number | undefined, model: Model<Api>): boolean {
  if (reply.stopReason === "length") return true;
  const cap = Math.min(requestedMax ?? Infinity, model.maxTokens > 0 ? model.maxTokens : Infinity);
  const out = reply.usage?.output ?? 0;
  if (Number.isFinite(cap) && out >= cap) return true;
  return looksTruncatedJson(assistantText(reply));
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

/** Headroom on a non-session model: gate on the smaller of the two windows. */
export function clampUsage(
  usage: { tokens: number | null; contextWindow: number } | undefined,
  model: Pick<Model<Api>, "contextWindow">,
): { tokens: number | null; contextWindow: number } | undefined {
  if (!usage) return usage;
  return {
    tokens: usage.tokens,
    contextWindow: Math.min(usage.contextWindow, model.contextWindow || usage.contextWindow),
  };
}

/** Estimated tokens the extraction adds on top of the live context. */
export function extractionOverheadTokens(prompt: string, maxTokens: number): number {
  return Math.ceil(prompt.length / 4) + maxTokens + 64;
}

/** Widened output budget for a truncated reply, or undefined when remaining headroom cannot fit a retry. */
function retryMaxTokens(input: ExtractInput, model: Pick<Model<Api>, "maxTokens">, prompt: string, currentMax: number) {
  const next = effectiveMaxTokens(Math.max(currentMax, Math.min(MAX_RETRY_TOKENS, currentMax * 2)), model);
  const u = input.usage;
  if (!u || u.tokens === null || u.contextWindow <= 0) return next;
  // Reply echo + nudge ride along: budget the first reply's size too.
  const room = u.contextWindow - u.tokens - extractionOverheadTokens(prompt, 0) - currentMax - 256;
  return room < 512 ? undefined : Math.min(next, room);
}

/**
 * Runs the cache-warm extraction and returns a stamped `pi-graft.v2` entry.
 * Does not append: the caller re-checks staleness and appends on the parent.
 */
export async function extractState(input: ExtractInput): Promise<ExtractResult> {
  const { window } = input;
  if ((!window.coverageEndId || window.entries.length === 0) && !input.force) return { status: "up_to_date" };
  if (!input.model) return { status: "no_model" };

  const previous = reducedOf(input.previous);
  const prompt = buildExtractionPrompt(previous, window);
  const initialMaxTokens = effectiveMaxTokens(input.config.maxTokens, input.model);
  if (input.usage && input.usage.tokens !== null && input.usage.contextWindow > 0) {
    const need = input.usage.tokens + extractionOverheadTokens(prompt, initialMaxTokens);
    if (need >= input.usage.contextWindow) return { status: "no_headroom" };
  }

  const reconciled = reconcileWireMessages(input.snapshot, input.projection);
  const wire = reconciled.messages;
  const coldRisk = reconciled.coldRisk || Boolean(input.crossModel);
  const messages: Message[] = [...convertToLlm(wire), userMessage(prompt)];
  const options: ModelsSimpleStreamOptions = {
    maxTokens: initialMaxTokens,
    ...(input.sessionId && !input.crossModel ? { sessionId: input.sessionId } : {}),
    // Never continue (or hijack) the main conversation's server-side thread.
    disableContinuation: true,
    signal: input.signal,
  };
  if (input.thinkingLevel && input.thinkingLevel !== "off") {
    options.reasoning = input.thinkingLevel as ModelsSimpleStreamOptions["reasoning"];
  }
  if (input.thinkingBudgets && !input.crossModel) options.thinkingBudgets = input.thinkingBudgets;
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
  let finalized: ReturnType<typeof finalizeCheckpoint> | undefined;
  let finalizedDelta: GraftDeltaFields | undefined;
  let lastError = "no reply";
  let context: Context = { messages };
  let attemptOptions = options;
  let stopReason: string | undefined;
  let anyTruncated = false;
  let pitfallRejected = false;
  const MAX_ATTEMPTS = 3;
  for (let attempt = 0; attempt < MAX_ATTEMPTS && !delta; attempt += 1) {
    let reply: AssistantMessage;
    try {
      reply = await input.completion.complete(input.model, context, attemptOptions);
    } catch (error) {
      if (input.signal?.aborted) return { status: "aborted", usage, coldRisk };
      return { status: "failed", usage, coldRisk, error: error instanceof Error ? error.message : String(error) };
    }
    usage = addUsage(usage, reply.usage);
    stopReason = reply.stopReason;
    if (reply.stopReason === "aborted" || input.signal?.aborted) return { status: "aborted", usage, coldRisk };
    if (reply.stopReason === "error") {
      return { status: "failed", usage, coldRisk, error: reply.errorMessage || "model returned an error" };
    }
    try {
      if (hasToolCall(reply) && !assistantText(reply)) throw new Error("model attempted a tool call");
      const parsed = parseGraftDeltaOutput(assistantText(reply));
      if (!pitfallRejected && attempt < MAX_ATTEMPTS - 1) {
        finalized = finalizeCheckpoint(previous, parsed, {
          hasHumanTurn: window.hasHumanTurn,
          refIndex: input.refIndex,
        });
        finalizedDelta = parsed;
        const pitfallIssues = findNonCausalPitfalls(finalized.semantic);
        if (pitfallIssues.length > 0) {
          pitfallRejected = true;
          context = {
            messages: [
              ...context.messages,
              retryEcho(reply),
              userMessage(
                `${formatPitfallIssues(pitfallIssues)} Do NOT call tools. Reply with ONE raw JSON object only.`,
              ),
            ],
          };
          continue;
        }
      }
      delta = parsed;
    } catch (error) {
      lastError = error instanceof Error ? error.message : String(error);
      // Still cache-warm: the retry only extends the prefix. Never toggle reasoning here
      // (DeepSeek encodes effort at token 0; changing it busts the KV prefix): on
      // truncation only widen maxTokens, within the context headroom.
      const truncated = isTruncatedReply(reply, attemptOptions.maxTokens, input.model);
      if (truncated) {
        anyTruncated = true;
        const currentMax = attemptOptions.maxTokens ?? initialMaxTokens;
        const widened = retryMaxTokens(input, input.model, prompt, currentMax);
        if (widened === undefined) break;
        attemptOptions = { ...options, maxTokens: widened };
      }
      const nudge = truncated ? truncatedCorrectionPrompt(Boolean(previous)) : CORRECTION_PROMPT;
      context = { messages: [...context.messages, retryEcho(reply), userMessage(nudge)] };
    }
  }
  const diag = { ...(stopReason ? { stopReason } : {}), ...(anyTruncated ? { truncated: true } : {}) };
  if (!delta) return { status: "failed", usage, coldRisk, error: lastError, ...diag };

  const checked =
    finalizedDelta === delta && finalized
      ? finalized
      : finalizeCheckpoint(previous, delta, {
          hasHumanTurn: window.hasHumanTurn,
          refIndex: input.refIndex,
        });
  const semantic = previous
    ? checked.semantic
    : carryFirstCheckpointAnchors(checked.semantic, extractOpeningUserText(wire as never), input.cwd).semantic;
  const git = await gitPromise;
  const entry: GraftEntry = stampGraftEntry(semantic, {
    coverageStartId: window.coverageStartId,
    coverageEndId: window.coverageEndId ?? input.previous?.data.coverage_end_id ?? "",
    hasHumanTurn: window.hasHumanTurn,
    gitHead: git.git_head,
    dirtyFiles: git.dirty_files,
    producerModel: `${input.model.provider}/${input.model.id}`,
  });
  return { status: "appended", entry, usage, coldRisk, refs: checked.report, ...diag };
}
