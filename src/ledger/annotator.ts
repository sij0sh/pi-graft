import type {
  Api,
  AssistantMessage,
  Context,
  Model,
  ModelsSimpleStreamOptions,
} from "@earendil-works/pi-ai";
import type { ExtensionContext } from "@earendil-works/pi-coding-agent";
import type { LedgerConfig, ModelPair } from "../shared/config.ts";
import { probeGitState, type GitRunner } from "../shared/git.ts";
import {
  ENTRY_SCHEMA_VERSION,
  mergeGraftFields,
  parseGraftDeltaOutput,
  type GraftDeltaFields,
  type GraftEntryV1,
  type ReducedGraft,
  type StoredGraftEntry,
} from "../shared/schema.ts";

export interface CompletionInterface {
  complete(
    model: Model<Api>,
    context: Context,
    options?: ModelsSimpleStreamOptions,
  ): Promise<AssistantMessage>;
}

export function createRegistryCompletion(
  ctx: Pick<ExtensionContext, "modelRegistry">,
): CompletionInterface {
  return {
    complete(model, context, options) {
      return ctx.modelRegistry.streamSimple(model, context, options).result();
    },
  };
}

/**
 * Resolves the annotator model in priority order:
 * 1. Explicit pi-graft config / env model
 * 2. Pi's configured default model (`defaultProvider` / `defaultModel`)
 * 3. Active session model (`ctx.model`)
 */
export function resolveAnnotatorModel(
  ctx: Pick<ExtensionContext, "model" | "modelRegistry">,
  config: Pick<LedgerConfig, "model">,
  defaultModel?: ModelPair,
): Model<Api> | undefined {
  for (const pair of [config.model, defaultModel]) {
    if (!pair?.provider || !pair.id) continue;
    const found = ctx.modelRegistry.find(pair.provider, pair.id);
    if (found) return found;
  }
  return ctx.model ?? undefined;
}

const SYSTEM_PROMPT = `You are a silent background session annotator for a coding agent ledger.
Given the previous annotation state (if any) and a distilled delta of recent session turns, emit ONLY a single valid JSON object (no markdown fences, no commentary) with this exact shape:

{
  "topics": ["3-6 lowercase canonical subsystem/topic tags"],
  "decisions": [
    {
      "id": "D1",
      "statement": "concise architectural or implementation decision",
      "status": "active | superseded | rejected",
      "supersedes": "optional prior decision id",
      "paths": ["repo-relative/file.ts"]
    }
  ],
  "pitfalls": [
    { "statement": "non-obvious quirk, bug root cause, or gotcha", "paths": ["repo-relative/file.ts"] }
  ],
  "invariants": [
    { "statement": "explicit human must/never rule still active", "paths": ["repo-relative/file.ts"], "authority": "human | assistant" }
  ],
  "dead_ends": [
    { "approach": "failed approach", "reason": "why it failed or was abandoned", "paths": ["repo-relative/file.ts"] }
  ],
  "key_files": [
    { "path": "repo-relative/file.ts", "role": "target | dependency | test | reference" }
  ],
  "rolling_state": {
    "goal": "current objective reflecting any user pivots",
    "completed": ["concise settled milestones"],
    "in_progress": ["uncommitted, temporary, or partial work on disk right now"],
    "open_issues": ["unresolved bugs or unverified requirements"],
    "next_step": "immediate next action"
  }
}

Rules:
1. Prior decisions, pitfalls, invariants, dead_ends, and key_files are automatically preserved verbatim by code—emit ONLY NEW items discovered in the delta (do NOT re-emit unchanged prior items).
2. If the delta reverses or replaces an earlier decision (e.g. D1), emit the new decision with a fresh id and "supersedes": "D1".
3. Always emit the full current rolling_state (goal, completed, in_progress, open_issues, next_step) and current topics.
4. Do NOT record transient typos or generic tool errors in pitfalls; only non-obvious root causes or constraints.
5. Keep every string concise and factual. Never invent file paths, commands, or outcomes not present in the delta or previous state.
6. Output raw JSON only.`;

export function buildAnnotatorContext(
  previousAnnotation: StoredGraftEntry | undefined,
  distilledDelta: string,
): Context {
  const sections: string[] = [];
  if (previousAnnotation) {
    const { ...semantic } = previousAnnotation.data;
    sections.push(`PREVIOUS ANNOTATION STATE:\n${JSON.stringify(semantic, null, 2)}`);
  } else {
    sections.push("PREVIOUS ANNOTATION STATE:\n(none — first annotation on this branch)");
  }
  sections.push(`SESSION DELTA:\n${distilledDelta}`);

  return {
    systemPrompt: SYSTEM_PROMPT,
    messages: [
      {
        role: "user",
        content: sections.join("\n\n"),
        timestamp: Date.now(),
      },
    ],
  };
}

function extractAssistantText(message: AssistantMessage): string {
  const parts: string[] = [];
  for (const block of message.content) {
    if (block.type === "text" && typeof block.text === "string") {
      parts.push(block.text);
    }
  }
  return parts.join("\n").trim();
}

export interface AnnotateDeltaOptions {
  cwd: string;
  model: Model<Api>;
  config: Pick<LedgerConfig, "thinkingLevel" | "maxTokens">;
  coverageStartId: string | null;
  coverageEndId: string;
  previousAnnotation?: StoredGraftEntry;
  distilledDelta: string;
  hasHumanTurn: boolean;
  completion: CompletionInterface;
  gitRunner?: GitRunner;
  signal?: AbortSignal;
}

/**
 * Runs a single-shot cheap LLM call over the distilled delta and stamps
 * deterministic metadata (`schema_version`, coverage IDs, git state, producer_model).
 */
export async function annotateDelta(options: AnnotateDeltaOptions): Promise<GraftEntryV1> {
  const context = buildAnnotatorContext(options.previousAnnotation, options.distilledDelta);
  const streamOptions: ModelsSimpleStreamOptions = {
    maxTokens: options.config.maxTokens,
    signal: options.signal,
  };
  if (options.config.thinkingLevel !== "off") {
    streamOptions.reasoning = options.config.thinkingLevel;
  }

  const [gitState, response] = await Promise.all([
    probeGitState(options.cwd, options.gitRunner),
    options.completion.complete(options.model, context, streamOptions),
  ]);

  if (response.stopReason === "aborted") {
    throw new Error("Annotation aborted");
  }
  if (response.stopReason === "error") {
    throw new Error(response.errorMessage || "Annotator model returned an error");
  }

  const rawText = extractAssistantText(response);
  const deltaSemantic: GraftDeltaFields = parseGraftDeltaOutput(rawText);
  const previousFields: ReducedGraft | undefined = options.previousAnnotation
    ? {
        topics: options.previousAnnotation.data.topics,
        decisions: options.previousAnnotation.data.decisions,
        pitfalls: options.previousAnnotation.data.pitfalls,
        invariants: options.previousAnnotation.data.invariants,
        dead_ends: options.previousAnnotation.data.dead_ends,
        key_files: options.previousAnnotation.data.key_files,
        rolling_state: options.previousAnnotation.data.rolling_state,
      }
    : undefined;
  const semantic = mergeGraftFields(previousFields, deltaSemantic, options.hasHumanTurn);

  return {
    schema_version: ENTRY_SCHEMA_VERSION,
    coverage_start_id: options.coverageStartId,
    coverage_end_id: options.coverageEndId,
    has_human_turn: options.hasHumanTurn,
    git_head: gitState.git_head,
    dirty_files: gitState.dirty_files,
    producer_model: `${options.model.provider}/${options.model.id}`,
    ...semantic,
  };
}
