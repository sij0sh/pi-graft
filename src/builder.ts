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
import {
  CHECKPOINT_SHAPE,
  type CompletionInterface,
  checkpointRules,
  type ExtractUsage,
  formatPitfallIssues,
  isTruncatedReply,
  previousStateJson,
} from "./extract.ts";
import { type GitRunner, probeGitState } from "./git.ts";
import { loadPiLineage, type PiBranch, type PiEntry, type PiSessionFs } from "./pi-session.ts";
import {
  applyRefRules,
  buildRefIndex,
  ENTRY_SCHEMA_VERSION,
  findNonCausalPitfalls,
  type GraftDeltaFields,
  type GraftEntry,
  isEntryCustomType,
  isSeedEntry,
  mergeGraftFields,
  parseGraftDelta,
  type RefIndex,
  type RefRuleReport,
  type StoredGraftEntry,
  semanticOf,
  toGraftEntry,
} from "./schema.ts";

/**
 * Detached-worker checkpoint builder. Instead of one free-text JSON reply
 * (which providers clamp mid-object), a tool-calling agent pages the raw
 * session lineage S1..Sn (`pi-session.ts`) and ends by calling
 * `submit_checkpoint` with the delta as JSON tool arguments. Every checkpoint
 * re-grounds on original entries, not on a prior fork's brief: the retcon
 * synthetic prefix of each fork is flagged and never required reading.
 *
 * Before submitting it must have read: the lineage's first user turn, every
 * correction/error turn, and every turn past the previous coverage end.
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
const MAX_INLINE_PREVIOUS_CHARS = 8_000;
const MAX_RETRY_TOKENS = 16_384;
/** Bounded pre-submit pitfall retries so a stubborn model still fails open. */
const MAX_PITFALL_REJECTIONS = 2;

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
      let syntheticUntil = -1;
      branch.entries.forEach((e, i) => {
        if (e.type === "custom" && isEntryCustomType(String(e.customType))) {
          const data = toGraftEntry(e.data);
          if (data && isSeedEntry(data)) {
            const end = branch.entries.findIndex((x) => x.id === data.coverage_end_id);
            if (end >= 0 && end < i) syntheticUntil = end;
          }
        }
      });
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

function userText(text: string): Message {
  return { role: "user", content: [{ type: "text", text }], timestamp: Date.now() };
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
    userText(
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
      messages.push(userText("No tool call. Continue with the read tools, then finish with submit_checkpoint."));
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
        const entry: GraftEntry = {
          schema_version: ENTRY_SCHEMA_VERSION,
          coverage_start_id: input.coverageStartId,
          coverage_end_id: input.coverageEndId,
          has_human_turn: input.hasHumanTurn,
          git_head: git.git_head,
          dirty_files: git.dirty_files,
          producer_model: `${input.model.provider}/${input.model.id}`,
          ...semantic,
        };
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
  | { delta: GraftDeltaFields; semantic: ReturnType<typeof mergeGraftFields>; report: RefRuleReport }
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
  const checked = applyRefRules(delta, history.refIndex);
  const semantic = mergeGraftFields(previous, checked.delta, hasHumanTurn);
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
