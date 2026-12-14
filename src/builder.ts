import type {
  Api,
  AssistantMessage,
  Context,
  Message,
  Model,
  ModelsSimpleStreamOptions,
  Tool,
  ToolCall,
} from "@earendil-works/pi-ai";
import { LineageHistory } from "./builder-history.ts";
import {
  addUsage,
  CHECKPOINT_SHAPE,
  type CompletionInterface,
  checkpointRules,
  type ExtractUsage,
  formatPitfallIssues,
  isTruncatedReply,
  MAX_RETRY_TOKENS,
  previousStateJson,
  userMessage,
} from "./extract.ts";
import { type GitRunner, probeGitState } from "./git.ts";
import { loadPiLineage, type PiSessionFs } from "./pi-session.ts";
import {
  finalizeCheckpoint,
  findNonCausalPitfalls,
  type GraftDeltaFields,
  type GraftEntry,
  parseGraftDelta,
  type RefRuleReport,
  type StoredGraftEntry,
  semanticOf,
  stampGraftEntry,
} from "./schema.ts";

export { LineageHistory } from "./builder-history.ts";

/**
 * Detached-worker checkpoint builder. Instead of one free-text JSON reply
 * (which providers clamp mid-object), a tool-calling agent pages the raw
 * session lineage S1..Sn (`pi-session.ts`) and ends by calling
 * `submit_checkpoint` with the delta as JSON tool arguments. Every checkpoint
 * re-grounds on original entries (retcon synthetic prefixes flagged, never required).
 */

const DEFAULT_MAX_ROUNDS = 16;
const MAX_DYNAMIC_ROUNDS = 32;
/** Low chars/token estimate: the per-round token ceiling errs high. */
const CHARS_PER_TOKEN = 3;
const MAX_INLINE_PREVIOUS_CHARS = 8_000;
const MAX_SEARCH_HITS = 10;
/** Bounded pre-submit pitfall retries so a stubborn model still fails open. */
const MAX_PITFALL_REJECTIONS = 2;

const READ_TOOLS: Tool[] = [
  {
    name: "session_manifest",
    description: "Lineage overview: turns with flags (correction, error, synthetic, required). Call first.",
    parameters: { type: "object", properties: {}, additionalProperties: false },
  },
  {
    name: "read_turns",
    description:
      "Batch-read specific 1-based turn numbers (raw entries with [ref=...] ids). Prefer this to fetch all remaining required turns in one call.",
    parameters: {
      type: "object",
      properties: {
        turns: {
          type: "array",
          items: { type: "integer", minimum: 1 },
          minItems: 1,
          maxItems: 25,
        },
      },
      required: ["turns"],
      additionalProperties: false,
    },
  },
  {
    name: "read_turn_range",
    description: "Read contiguous whole turns (raw entries with [ref=...] ids) starting at a 1-based turn number.",
    parameters: {
      type: "object",
      properties: { start_turn: { type: "integer", minimum: 1 }, count: { type: "integer", minimum: 1, maximum: 25 } },
      required: ["start_turn", "count"],
      additionalProperties: false,
    },
  },
  {
    name: "search_session_history",
    description: "Case-insensitive substring search over every entry of the lineage, newest first.",
    parameters: {
      type: "object",
      properties: {
        query: { type: "string", minLength: 1 },
        limit: { type: "integer", minimum: 1, maximum: MAX_SEARCH_HITS },
      },
      required: ["query"],
      additionalProperties: false,
    },
  },
  {
    name: "get_previous_checkpoint",
    description: "The previous reduced checkpoint (PREVIOUS STATE) that your delta extends.",
    parameters: { type: "object", properties: {}, additionalProperties: false },
  },
];

const SUBMIT_TOOL: Tool = {
  name: "submit_checkpoint",
  description:
    "Finish: submit the checkpoint delta (shape in the instructions). Rejected until required turns are read.",
  parameters: {
    type: "object",
    properties: { checkpoint: { type: "object", description: "Checkpoint delta object", additionalProperties: true } },
    required: ["checkpoint"],
    additionalProperties: false,
  },
};

const SYSTEM_PROMPT = `You build a pi-graft ledger checkpoint for a coding session so a fresh agent can resume it without guessing.
Read the session with the read tools (raw entries, oldest session first), then call submit_checkpoint exactly once with a delta of this shape:

${CHECKPOINT_SHAPE}

${checkpointRules("the [ref=...] ids shown in read_turns / read_turn_range / search results (tool call ids also work)")}
10. Before submitting, read every required turn. Batch reads with read_turns (passing all remaining required turn numbers at once) so you finish in as few rounds as possible. Never re-read a turn you already inspected or that was elided. Turns marked "synthetic" are a prior fork's generated brief: prefer original entries when available.`;

export interface BuilderInput {
  cwd: string;
  sessionFile: string;
  model: Model<Api>;
  completion: CompletionInterface;
  thinkingLevel?: string;
  previous?: StoredGraftEntry;
  coverageStartId: string | null;
  coverageEndId: string;
  hasHumanTurn: boolean;
  maxTokens: number;
  maxLineageDepth?: number;
  maxRounds?: number;
  /**
   * Cumulative input token cap (input + cacheRead + cacheWrite) before failing to fallback.
   * Default: maxRounds × per-round context ceiling (elision budget), so it only trips on runaway.
   */
  maxInputTokens?: number;
  signal?: AbortSignal;
  gitRunner?: GitRunner;
  fs?: PiSessionFs;
}

export interface BuilderResult {
  status: "appended" | "failed" | "aborted";
  entry?: GraftEntry;
  usage?: ExtractUsage;
  rounds?: number;
  stopReason?: string;
  truncated?: boolean;
  refs?: RefRuleReport;
  error?: string;
}

function toolResult(call: ToolCall, text: string, isError: boolean): Message {
  return {
    role: "toolResult",
    toolCallId: call.id,
    toolName: call.name,
    content: [{ type: "text", text }],
    isError,
    timestamp: Date.now(),
  } as Message;
}

function totalInputTokens(usage: ExtractUsage | undefined): number {
  if (!usage) return 0;
  return usage.input + usage.cacheRead + usage.cacheWrite;
}

export async function runCheckpointBuilder(input: BuilderInput): Promise<BuilderResult> {
  const branches = loadPiLineage(input.sessionFile, { maxDepth: input.maxLineageDepth ?? 16, ...(input.fs ?? {}) });
  const history = new LineageHistory(branches, {
    coverageStartId: input.coverageStartId,
    coverageEndId: input.coverageEndId,
  });
  if (!history.found) return { status: "failed", error: "coverage end not on disk branch" };

  const previous = input.previous ? semanticOf(input.previous.data) : undefined;
  const previousJson = previous ? previousStateJson(previous) : undefined;
  const pageChars = Math.max(16_000, Math.min(48_000, (input.model.contextWindow || 128_000) * 0.4));
  const budgetChars = Math.min(160_000, Math.max(60_000, (input.model.contextWindow || 128_000) * 1.2));
  const tools = [...READ_TOOLS, SUBMIT_TOOL];
  const prevNote = previousJson
    ? previousJson.length <= MAX_INLINE_PREVIOUS_CHARS
      ? `Previous checkpoint (emit ONLY the delta):\n${previousJson}`
      : "A previous checkpoint exists (call get_previous_checkpoint): emit only the delta."
    : "No previous checkpoint: everything is new.";
  const messages: Message[] = [
    userMessage(
      `Build the checkpoint. Repo root (cwd): ${input.cwd}. Lineage: ${history.sessions.length} session(s), ${history.turns.length} turns.\n` +
        `Required turns: ${history.requiredTurns().join(", ") || "(none)"}. Call read_turns with these numbers directly.\n` +
        prevNote,
    ),
  ];
  const baseOptions: ModelsSimpleStreamOptions = {
    maxTokens: input.maxTokens,
    signal: input.signal,
    disableContinuation: true,
    ...(input.thinkingLevel && input.thinkingLevel !== "off" && input.model.reasoning
      ? { reasoning: input.thinkingLevel as ModelsSimpleStreamOptions["reasoning"] }
      : {}),
  };
  let options = baseOptions;
  let usage: ExtractUsage | undefined;
  let stopReason: string | undefined;
  let truncated = false;
  let textOnly = 0;
  let pitfallRejections = 0;
  const reads: Message[] = [];
  const maxRounds =
    input.maxRounds ?? Math.min(MAX_DYNAMIC_ROUNDS, Math.max(DEFAULT_MAX_ROUNDS, history.requiredTurns().length + 8));
  const maxInputTokens = input.maxInputTokens ?? maxRounds * Math.ceil(budgetChars / CHARS_PER_TOKEN);
  const gitPromise = probeGitState(input.cwd, input.gitRunner);

  for (let round = 0; round < maxRounds; round += 1) {
    if (input.signal?.aborted) return { status: "aborted", usage, rounds: round };
    const context: Context = { systemPrompt: SYSTEM_PROMPT, messages, tools };
    let reply: AssistantMessage;
    try {
      reply = await input.completion.complete(input.model, context, options);
    } catch (error) {
      if (input.signal?.aborted) return { status: "aborted", usage, rounds: round };
      return {
        status: "failed",
        usage,
        rounds: round,
        stopReason,
        error: error instanceof Error ? error.message : String(error),
      };
    }
    usage = addUsage(usage, reply.usage);
    stopReason = reply.stopReason;
    if (reply.stopReason === "aborted" || input.signal?.aborted) return { status: "aborted", usage, rounds: round };
    if (reply.stopReason === "error") {
      return {
        status: "failed",
        usage,
        rounds: round,
        stopReason,
        error: reply.errorMessage || "model returned an error",
      };
    }
    const calls = reply.content.filter((b): b is ToolCall => b.type === "toolCall");
    // Cut-off tool arguments: retry the round wider instead of parsing a fragment.
    if (
      reply.stopReason === "length" ||
      (calls.some((c) => c.argumentsError) && isTruncatedReply(reply, options.maxTokens, input.model))
    ) {
      truncated = true;
      const widened = Math.max(input.maxTokens, Math.min(MAX_RETRY_TOKENS, (options.maxTokens ?? input.maxTokens) * 2));
      if (widened === options.maxTokens) {
        return {
          status: "failed",
          usage,
          rounds: round + 1,
          stopReason,
          truncated,
          error: "output cap reached at retry ceiling",
        };
      }
      options = { ...baseOptions, maxTokens: widened };
      continue;
    }
    messages.push(reply);
    if (calls.length === 0) {
      if (textOnly++ >= 1)
        return {
          status: "failed",
          usage,
          rounds: round + 1,
          stopReason,
          truncated,
          error: "builder replied without a tool call",
        };
      messages.push(userMessage("No tool call. Continue with the read tools, then finish with submit_checkpoint."));
      continue;
    }
    for (const call of calls) {
      const args = (call.arguments ?? {}) as Record<string, unknown>;
      if (call.name === SUBMIT_TOOL.name) {
        const enforceCausal = pitfallRejections < MAX_PITFALL_REJECTIONS && round < maxRounds - 1;
        const outcome = submit(history, args, enforceCausal, previous, input.hasHumanTurn);
        if ("error" in outcome) {
          if (outcome.pitfallRejected) pitfallRejections += 1;
          messages.push(toolResult(call, outcome.error, true));
          continue;
        }
        const git = await gitPromise;
        const semantic = outcome.semantic;
        const entry: GraftEntry = stampGraftEntry(semantic, {
          coverageStartId: input.coverageStartId,
          coverageEndId: input.coverageEndId,
          hasHumanTurn: input.hasHumanTurn,
          gitHead: git.git_head,
          dirtyFiles: git.dirty_files,
          producerModel: `${input.model.provider}/${input.model.id}`,
        });
        return {
          status: "appended",
          entry,
          usage,
          rounds: round + 1,
          stopReason,
          ...(truncated ? { truncated } : {}),
          refs: outcome.report,
        };
      }
      let result: unknown;
      switch (call.name) {
        case "session_manifest":
          result = history.manifest();
          break;
        case "read_turns":
          result = history.readTurnsByNumbers(Array.isArray(args.turns) ? (args.turns as number[]) : [], pageChars);
          break;
        case "read_turn_range":
          result = history.readTurns(Number(args.start_turn), Number(args.count), pageChars);
          break;
        case "search_session_history":
          result = history.search(String(args.query ?? ""), Number(args.limit) || undefined);
          break;
        case "get_previous_checkpoint":
          result = previousJson ? JSON.parse(previousJson) : { none: true };
          break;
        default:
          messages.push(toolResult(call, `unknown tool ${call.name}`, true));
          continue;
      }
      const msg = toolResult(call, JSON.stringify(result), false);
      messages.push(msg);
      reads.push(msg);
    }
    if (totalInputTokens(usage) >= maxInputTokens) {
      return {
        status: "failed",
        usage,
        rounds: round + 1,
        stopReason,
        truncated,
        error: `builder exceeded input token budget (${totalInputTokens(usage)} >= ${maxInputTokens})`,
      };
    }
    elideOldReads(messages, reads, budgetChars);
  }
  return {
    status: "failed",
    usage,
    rounds: maxRounds,
    stopReason,
    truncated,
    error: `builder exceeded ${maxRounds} rounds`,
  };
}

function submit(
  history: LineageHistory,
  args: Record<string, unknown>,
  enforceCausal: boolean,
  previous: ReturnType<typeof semanticOf> | undefined,
  hasHumanTurn: boolean,
):
  | { semantic: ReturnType<typeof finalizeCheckpoint>["semantic"]; report: RefRuleReport }
  | { error: string; pitfallRejected?: boolean } {
  const missing = history.missingRequired();
  if (missing.length > 0) {
    return {
      error: `Read required turns first: ${missing.slice(0, 12).join(", ")}${missing.length > 12 ? ` (+${missing.length - 12} more)` : ""}`,
    };
  }
  const raw = args.checkpoint;
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return { error: "checkpoint must be an object" };
  let delta: GraftDeltaFields;
  try {
    delta = parseGraftDelta(raw as Record<string, unknown>);
  } catch (error) {
    return { error: error instanceof Error ? error.message : String(error) };
  }
  const checked = finalizeCheckpoint(previous, delta, { hasHumanTurn, refIndex: history.refIndex });
  const semantic = checked.semantic;
  if (enforceCausal) {
    const pitfallIssues = findNonCausalPitfalls(semantic);
    if (pitfallIssues.length > 0) {
      return { error: formatPitfallIssues(pitfallIssues), pitfallRejected: true };
    }
  }
  return { ...checked, semantic };
}

function sizeOf(m: Message): number {
  return JSON.stringify((m as { content?: unknown }).content ?? "").length;
}

/** Keeps the private transcript bounded: oldest read results collapse to a stub. */
function elideOldReads(messages: Message[], reads: Message[], budgetChars: number): void {
  let total = messages.reduce((n, m) => n + sizeOf(m), 0);
  while (total > budgetChars && reads.length > 1) {
    const oldest = reads.shift()! as { content: Array<{ type: "text"; text: string }> };
    const before = sizeOf(oldest as Message);
    oldest.content = [
      { type: "text", text: "[already inspected and elided — do NOT re-read; rely on notes already extracted]" },
    ];
    total -= before - sizeOf(oldest as Message);
  }
}
