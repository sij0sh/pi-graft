# pi-ledger extension - source bundle

- generated: 2026-12-03T20:47:47+00:00
- files: 16
- total: 3,140 lines / 108,047 bytes
- scope: extension package only (no node_modules, no package-lock, no design notes)

## contents

| file | lines | bytes | sha256 |
| --- | ---: | ---: | --- |
| [package.json](#packagejson) | 40 | 902 | `9af3a67f328cfbd9` |
| [tsconfig.json](#tsconfigjson) | 15 | 331 | `1c30fe833242ffc0` |
| [mise.toml](#misetoml) | 3 | 25 | `9ac6bc51f4d21212` |
| [README.md](#READMEmd) | 60 | 2,414 | `971e48d988211ec2` |
| [src/annotator.ts](#srcannotatorts) | 190 | 6,698 | `b4950c7e19860fca` |
| [src/config.ts](#srcconfigts) | 217 | 6,740 | `d6590f16f9c67072` |
| [src/distill.ts](#srcdistillts) | 299 | 10,459 | `0b31f5cb985b9a81` |
| [src/git.ts](#srcgitts) | 80 | 2,279 | `5f32122c62045927` |
| [src/index.ts](#srcindexts) | 413 | 15,278 | `ad61250b3a38fef4` |
| [src/lineage.ts](#srclineagets) | 93 | 2,673 | `a4e7b1d49736a6ce` |
| [src/normalize.ts](#srcnormalizets) | 75 | 3,051 | `3801f850c2fcdb05` |
| [src/schema.ts](#srcschemats) | 491 | 17,172 | `0c64ff3108f47932` |
| [src/triggers.ts](#srctriggersts) | 176 | 5,735 | `875a75c372e468d0` |
| [test/distill-and-triggers.test.ts](#testdistill-and-triggerstestts) | 256 | 9,040 | `9aff6f463f71705c` |
| [test/extension.test.ts](#testextensiontestts) | 520 | 17,907 | `6beb64c77f2bf54b` |
| [test/schema.test.ts](#testschematestts) | 212 | 7,343 | `d12e68c37601b18b` |

## `package.json`

```json
{
  "name": "pi-ledger",
  "version": "0.1.0",
  "type": "module",
  "description": "Deterministic-first background delta annotator for Pi sessions emitting remember.annotation.v1 entries",
  "keywords": [
    "pi-package"
  ],
  "license": "MIT",
  "engines": {
    "node": ">=22.19"
  },
  "files": [
    "src",
    "schemas",
    "remember_plugin.py",
    "README.md"
  ],
  "pi": {
    "extensions": [
      "./src/index.ts"
    ]
  },
  "scripts": {
    "typecheck": "tsc --noEmit",
    "test": "node --experimental-strip-types --no-warnings --test test/*.test.ts",
    "check": "npm run typecheck && npm test"
  },
  "peerDependencies": {
    "@earendil-works/pi-ai": "*",
    "@earendil-works/pi-coding-agent": "*"
  },
  "devDependencies": {
    "@earendil-works/pi-ai": "^1.7.0",
    "@earendil-works/pi-coding-agent": "^1.7.0",
    "@types/node": "^22.19.0",
    "typescript": "^5.8.0"
  }
}
```

## `tsconfig.json`

```json
{
  "compilerOptions": {
    "target": "ES2024",
    "module": "NodeNext",
    "moduleResolution": "NodeNext",
    "strict": true,
    "noEmit": true,
    "allowImportingTsExtensions": true,
    "isolatedModules": true,
    "verbatimModuleSyntax": true,
    "skipLibCheck": true
  },
  "include": ["src/**/*.ts", "test/**/*.ts"]
}
```

## `mise.toml`

```toml
[tools]
node = "24.22.3"
```

## `README.md`

````markdown
# pi-ledger

Deterministic-first background delta annotator for Pi sessions.

`pi-ledger` watches an active Pi session on `turn_end` and `agent_settled`, deterministically distills new turns since the last annotation, runs a single-shot structured call against a fast/cheap model, and appends a `remember.annotation.v1` `CustomEntry` via `pi.appendEntry()`.

Because annotations live as native Pi `CustomEntry` records:
- They are invisible to the acting model during live turns.
- They automatically inherit Pi's append-only branch lineage (`id`, `parentId`, `timestamp`).
- They require zero sidecar databases and write zero files into the analyzed repository.
- Downstream tools (`remember` and fork-compactors) can consume them directly from Pi's session JSONL.

## Commands

- `/annotate` — Immediately run a delta annotation over uncovered entries on the current branch (`--force` re-annotates even when already up to date).
- `/ledger` — Show the latest `remember.annotation.v1` summary and uncovered delta metrics on the current branch.

## Deterministic Triggers

Background annotation fires asynchronously when at least one gate trips since the previous `coverage_end_id`:
1. **Token delta** ≥ `12,000` estimated tokens (default), or
2. **Round delta** ≥ `6` assistant rounds (default), or
3. **Git commit witnessed** (successful `git commit` command), or
4. **Test flip** (test command failed earlier on the branch and passed in the delta), or
5. **User correction / pivot** (explicit correction/invariant phrasing in a user message).

## Configuration

Works out of the box with zero configuration (falls back to Pi's default model or the active session model at `thinkingLevel: "low"`).

Optional JSON config in `~/.pi/agent/pi-ledger.json` or `.pi/pi-ledger.json` (when the project is trusted):

```json
{
  "enabled": true,
  "model": { "provider": "deepseek", "id": "deepseek-v4.1-flash" },
  "thinkingLevel": "low",
  "maxTokens": 2048,
  "tokenDeltaThreshold": 12000,
  "roundDeltaThreshold": 6,
  "maxDistilledChars": 32000,
  "notifyOnAnnotate": false
}
```

Environment variable overrides:
- `PI_LEDGER_ENABLED` (`true` / `false`)
- `PI_LEDGER_PROVIDER` + `PI_LEDGER_MODEL`
- `PI_LEDGER_THINKING_LEVEL` (`off`, `minimal`, `low`, `medium`, `high`, `xhigh`, `max`)
- `PI_LEDGER_TOKEN_DELTA`
- `PI_LEDGER_ROUND_DELTA`

## Development

```bash
npm run typecheck
npm test
npm run check
```
````

## `src/annotator.ts`

```typescript
import type {
  Api,
  AssistantMessage,
  Context,
  Model,
  ModelsSimpleStreamOptions,
} from "@earendil-works/pi-ai";
import type { ExtensionContext } from "@earendil-works/pi-coding-agent";
import type { LedgerConfig, ModelPair } from "./config.ts";
import { probeGitState, type GitRunner } from "./git.ts";
import {
  ANNOTATION_SCHEMA_VERSION,
  extractLlmFields,
  mergeAnnotationFields,
  parseLlmAnnotationOutput,
  type RememberAnnotationV1,
  type StoredAnnotation,
} from "./schema.ts";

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
 * 1. Explicit pi-ledger config / env model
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
  "invariants": ["explicit human must/never rules still active"],
  "dead_ends": [
    { "approach": "failed approach", "reason": "why it failed or was abandoned" }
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
2. If the delta reverses or replaces an earlier decision (e.g. D1), emit the new decision with a fresh id and "supersedes": "D1" (or emit { "id": "D1", "statement": "...", "status": "rejected", "paths": [] } to reject it without a replacement).
3. Always emit the full current rolling_state (goal, completed, in_progress, open_issues, next_step) and current topics.
4. Do NOT record transient typos or generic tool errors in pitfalls; only non-obvious root causes or constraints.
5. Keep every string concise and factual. Never invent file paths, commands, or outcomes not present in the delta or previous state.
6. Output raw JSON only.`;

export function buildAnnotatorContext(
  previousAnnotation: StoredAnnotation | undefined,
  distilledDelta: string,
): Context {
  const sections: string[] = [];
  if (previousAnnotation) {
    sections.push(
      `PREVIOUS ANNOTATION STATE:\n${JSON.stringify(extractLlmFields(previousAnnotation.data), null, 2)}`,
    );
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
  previousAnnotation?: StoredAnnotation;
  distilledDelta: string;
  completion: CompletionInterface;
  gitRunner?: GitRunner;
  signal?: AbortSignal;
}

/**
 * Runs a single-shot cheap LLM call over the distilled delta and stamps
 * deterministic metadata (`schema_version`, coverage IDs, git state, producer_model).
 */
export async function annotateDelta(options: AnnotateDeltaOptions): Promise<RememberAnnotationV1> {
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
  const deltaSemantic = parseLlmAnnotationOutput(rawText);
  const previousFields = options.previousAnnotation
    ? extractLlmFields(options.previousAnnotation.data)
    : undefined;
  const semantic = mergeAnnotationFields(previousFields, deltaSemantic);

  return {
    schema_version: ANNOTATION_SCHEMA_VERSION,
    coverage_start_id: options.coverageStartId,
    coverage_end_id: options.coverageEndId,
    git_head: gitState.git_head,
    dirty_files: gitState.dirty_files,
    producer_model: `${options.model.provider}/${options.model.id}`,
    ...semantic,
  };
}
```

## `src/config.ts`

```typescript
import { readFile } from "node:fs/promises";
import { join } from "node:path";
import type { ModelThinkingLevel } from "@earendil-works/pi-ai";
import {
  CONFIG_DIR_NAME,
  getAgentDir,
  type ExtensionContext,
} from "@earendil-works/pi-coding-agent";

export const DEFAULT_TOKEN_DELTA_THRESHOLD = 12_000;
export const DEFAULT_ROUND_DELTA_THRESHOLD = 6;
export const DEFAULT_MAX_DISTILLED_CHARS = 32_000;
export const DEFAULT_MAX_TOKENS = 2_048;
export const DEFAULT_THINKING_LEVEL: ModelThinkingLevel = "low";

export const THINKING_LEVELS = [
  "off",
  "minimal",
  "low",
  "medium",
  "high",
  "xhigh",
  "max",
] as const satisfies readonly ModelThinkingLevel[];

const THINKING_LEVEL_SET = new Set<string>(THINKING_LEVELS);

export interface ModelPair {
  provider: string;
  id: string;
}

export interface LedgerConfig {
  enabled: boolean;
  model?: ModelPair;
  thinkingLevel: ModelThinkingLevel;
  maxTokens: number;
  tokenDeltaThreshold: number;
  roundDeltaThreshold: number;
  maxDistilledChars: number;
  notifyOnAnnotate: boolean;
}

export function defaultConfig(): LedgerConfig {
  return {
    enabled: true,
    thinkingLevel: DEFAULT_THINKING_LEVEL,
    maxTokens: DEFAULT_MAX_TOKENS,
    tokenDeltaThreshold: DEFAULT_TOKEN_DELTA_THRESHOLD,
    roundDeltaThreshold: DEFAULT_ROUND_DELTA_THRESHOLD,
    maxDistilledChars: DEFAULT_MAX_DISTILLED_CHARS,
    notifyOnAnnotate: false,
  };
}

function parsePositiveInt(value: unknown, label: string): number {
  if (typeof value !== "number" || !Number.isInteger(value) || value <= 0) {
    throw new Error(`${label} must be a positive integer`);
  }
  return value;
}

function parseModelPair(value: unknown, label: string): ModelPair | undefined {
  if (value === undefined || value === null) return undefined;
  if (typeof value !== "object" || Array.isArray(value)) {
    throw new Error(`${label} must be an object with provider and id`);
  }
  const rec = value as Record<string, unknown>;
  const provider = typeof rec.provider === "string" ? rec.provider.trim() : "";
  const id = typeof rec.id === "string" ? rec.id.trim() : "";
  if (!provider && !id) return undefined;
  if (!provider || !id) {
    throw new Error(`${label} must specify both provider and id`);
  }
  return { provider, id };
}

export function mergeConfig(
  base: LedgerConfig,
  raw: Record<string, unknown>,
  sourceLabel: string,
): LedgerConfig {
  const next: LedgerConfig = { ...base };
  const allowed = new Set([
    "enabled",
    "model",
    "thinkingLevel",
    "maxTokens",
    "tokenDeltaThreshold",
    "roundDeltaThreshold",
    "maxDistilledChars",
    "notifyOnAnnotate",
  ]);
  for (const key of Object.keys(raw)) {
    if (!allowed.has(key)) {
      throw new Error(`${sourceLabel}: unknown setting "${key}"`);
    }
  }

  if (raw.enabled !== undefined) {
    if (typeof raw.enabled !== "boolean") {
      throw new Error(`${sourceLabel}.enabled must be a boolean`);
    }
    next.enabled = raw.enabled;
  }
  if (raw.model !== undefined) {
    next.model = parseModelPair(raw.model, `${sourceLabel}.model`);
  }
  if (raw.thinkingLevel !== undefined) {
    if (typeof raw.thinkingLevel !== "string" || !THINKING_LEVEL_SET.has(raw.thinkingLevel)) {
      throw new Error(
        `${sourceLabel}.thinkingLevel must be one of: ${THINKING_LEVELS.join(", ")}`,
      );
    }
    next.thinkingLevel = raw.thinkingLevel as ModelThinkingLevel;
  }
  if (raw.maxTokens !== undefined) {
    next.maxTokens = parsePositiveInt(raw.maxTokens, `${sourceLabel}.maxTokens`);
  }
  if (raw.tokenDeltaThreshold !== undefined) {
    next.tokenDeltaThreshold = parsePositiveInt(
      raw.tokenDeltaThreshold,
      `${sourceLabel}.tokenDeltaThreshold`,
    );
  }
  if (raw.roundDeltaThreshold !== undefined) {
    next.roundDeltaThreshold = parsePositiveInt(
      raw.roundDeltaThreshold,
      `${sourceLabel}.roundDeltaThreshold`,
    );
  }
  if (raw.maxDistilledChars !== undefined) {
    next.maxDistilledChars = parsePositiveInt(
      raw.maxDistilledChars,
      `${sourceLabel}.maxDistilledChars`,
    );
  }
  if (raw.notifyOnAnnotate !== undefined) {
    if (typeof raw.notifyOnAnnotate !== "boolean") {
      throw new Error(`${sourceLabel}.notifyOnAnnotate must be a boolean`);
    }
    next.notifyOnAnnotate = raw.notifyOnAnnotate;
  }

  return next;
}

function applyEnvOverrides(config: LedgerConfig, env: NodeJS.ProcessEnv = process.env): LedgerConfig {
  const next: LedgerConfig = { ...config };
  const enabledEnv = env.PI_LEDGER_ENABLED?.trim().toLowerCase();
  if (enabledEnv === "0" || enabledEnv === "false") next.enabled = false;
  else if (enabledEnv === "1" || enabledEnv === "true") next.enabled = true;

  const provider = env.PI_LEDGER_PROVIDER?.trim();
  const id = env.PI_LEDGER_MODEL?.trim();
  if (provider && id) {
    next.model = { provider, id };
  }

  const thinking = env.PI_LEDGER_THINKING_LEVEL?.trim();
  if (thinking && THINKING_LEVEL_SET.has(thinking)) {
    next.thinkingLevel = thinking as ModelThinkingLevel;
  }

  const tokenDelta = env.PI_LEDGER_TOKEN_DELTA?.trim();
  if (tokenDelta && /^\d+$/.test(tokenDelta) && Number(tokenDelta) > 0) {
    next.tokenDeltaThreshold = Number(tokenDelta);
  }

  const roundDelta = env.PI_LEDGER_ROUND_DELTA?.trim();
  if (roundDelta && /^\d+$/.test(roundDelta) && Number(roundDelta) > 0) {
    next.roundDeltaThreshold = Number(roundDelta);
  }

  return next;
}

async function readOptionalJson(filePath: string): Promise<Record<string, unknown> | undefined> {
  let raw: string;
  try {
    raw = await readFile(filePath, "utf8");
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return undefined;
    throw error;
  }
  const parsed: unknown = JSON.parse(raw);
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
    throw new Error(`${filePath} must contain a JSON object`);
  }
  return parsed as Record<string, unknown>;
}

/**
 * Loads configuration from `~/.pi/agent/pi-ledger.json`, then `.pi/pi-ledger.json`
 * (when the project is trusted), then environment variable overrides.
 */
export async function loadConfig(
  ctx: Pick<ExtensionContext, "cwd" | "isProjectTrusted">,
): Promise<LedgerConfig> {
  let config = defaultConfig();
  const globalPath = join(getAgentDir(), "pi-ledger.json");
  const globalRaw = await readOptionalJson(globalPath);
  if (globalRaw) {
    config = mergeConfig(config, globalRaw, globalPath);
  }

  if (ctx.isProjectTrusted()) {
    const projectPath = join(ctx.cwd, CONFIG_DIR_NAME, "pi-ledger.json");
    const projectRaw = await readOptionalJson(projectPath);
    if (projectRaw) {
      config = mergeConfig(config, projectRaw, projectPath);
    }
  }

  return applyEnvOverrides(config);
}
```

## `src/distill.ts`

```typescript
import type { CustomEntry, SessionEntry, SessionMessageEntry } from "@earendil-works/pi-coding-agent";
import { estimateTextTokens, redactSecretValue, sanitizeForContext } from "./normalize.ts";
import { ANNOTATION_CUSTOM_TYPE, type StoredAnnotation } from "./schema.ts";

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
 * `remember.annotation.v1` custom entries so appending an annotation never
 * counts as new uncovered history.
 */
export function findDeltaWindow(
  branch: readonly SessionEntry[],
  latestAnnotation?: StoredAnnotation,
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
    if (entry.type === "custom" && (entry as CustomEntry).customType === ANNOTATION_CUSTOM_TYPE) {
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
```

## `src/git.ts`

```typescript
import { execFile } from "node:child_process";
import { promisify } from "node:util";

const execFileAsync = promisify(execFile);
const GIT_TIMEOUT_MS = 3_000;
const MAX_DIRTY_FILES = 100;

export interface GitState {
  git_head: string | null;
  dirty_files: string[];
}

export type GitRunner = (args: string[], cwd: string) => Promise<string>;

async function defaultGitRunner(args: string[], cwd: string): Promise<string> {
  const { stdout } = await execFileAsync("git", args, {
    cwd,
    timeout: GIT_TIMEOUT_MS,
    maxBuffer: 512 * 1024,
  });
  return stdout;
}

/**
 * Parses `git status --porcelain` output into repo-relative file paths.
 * Handles renames (`old -> new`) and quoted paths cleanly.
 */
export function parsePorcelainDirtyFiles(stdout: string): string[] {
  const seen = new Set<string>();
  const files: string[] = [];
  for (const rawLine of stdout.split(/\r?\n/)) {
    if (rawLine.length < 4) continue;
    let pathPart = rawLine.slice(3).trim();
    if (!pathPart) continue;
    const renameArrow = pathPart.indexOf(" -> ");
    if (renameArrow !== -1) {
      pathPart = pathPart.slice(renameArrow + 4).trim();
    }
    if (pathPart.startsWith('"') && pathPart.endsWith('"') && pathPart.length >= 2) {
      pathPart = pathPart.slice(1, -1);
    }
    if (!pathPart || seen.has(pathPart)) continue;
    seen.add(pathPart);
    files.push(pathPart);
    if (files.length >= MAX_DIRTY_FILES) break;
  }
  return files;
}

/**
 * Deterministically collects `git_head` and `dirty_files` at annotation time.
 * Never throws: returns `{ git_head: null, dirty_files: [] }` outside git repos.
 */
export async function probeGitState(
  cwd: string,
  runGit: GitRunner = defaultGitRunner,
): Promise<GitState> {
  let git_head: string | null = null;
  let dirty_files: string[] = [];

  try {
    const headOut = await runGit(["rev-parse", "HEAD"], cwd);
    const trimmed = headOut.trim();
    if (/^[0-9a-f]{7,40}$/i.test(trimmed)) {
      git_head = trimmed;
    }
  } catch {
    // Not a git repo or unborn HEAD.
  }

  try {
    const statusOut = await runGit(["status", "--porcelain"], cwd);
    dirty_files = parsePorcelainDirtyFiles(statusOut);
  } catch {
    // Not a git repo or git unavailable.
  }

  return { git_head, dirty_files };
}
```

## `src/index.ts`

```typescript
import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import {
  annotateDelta,
  createRegistryCompletion,
  resolveAnnotatorModel,
  type CompletionInterface,
} from "./annotator.ts";
import { loadConfig, type LedgerConfig, type ModelPair } from "./config.ts";
import { distillDelta, findDeltaWindow } from "./distill.ts";
import type { GitRunner } from "./git.ts";
import { findLatestParentAnnotation, type LineageFileReader } from "./lineage.ts";
import {
  ANNOTATION_CUSTOM_TYPE,
  findLatestAnnotation,
  type RememberAnnotationV1,
  type StoredAnnotation,
} from "./schema.ts";
import { evaluateTrigger } from "./triggers.ts";

export interface LedgerDependencies {
  loadConfig?: (ctx: ExtensionContext) => Promise<LedgerConfig>;
  createCompletion?: (ctx: ExtensionContext) => CompletionInterface;
  gitRunner?: GitRunner;
  lineageReader?: LineageFileReader;
}

export interface FlushRequest {
  ctx?: ExtensionContext;
  leafId?: string;
  timeoutMs?: number;
  force?: boolean;
  resolve?: (result: unknown) => void;
  callback?: (err: Error | null, result?: unknown) => void;
  done?: (result?: unknown) => void;
}

/**
 * Pi invalidates a captured ExtensionContext after session replacement or reload.
 * Background completions must probe before touching ctx or appending entries.
 */
function isContextStale(ctx: ExtensionContext): boolean {
  try {
    ctx.isIdle();
  } catch (error) {
    if (error instanceof Error && error.message.includes("is stale after session replacement")) {
      return true;
    }
    throw error;
  }
  return false;
}

export function createLedgerExtension(deps: LedgerDependencies = {}) {
  const resolveConfig = deps.loadConfig ?? loadConfig;
  const resolveCompletion = deps.createCompletion ?? createRegistryCompletion;

  return function piLedger(pi: ExtensionAPI): void {
    let configPromise: Promise<LedgerConfig> | undefined;
    let generation = 0;
    let inFlightAbort: AbortController | null = null;
    let inFlightPromise: Promise<RememberAnnotationV1 | null> | null = null;
    let lastFailedLeafId: string | null = null;
    let configErrorReported = false;
    let lastCtx: ExtensionContext | null = null;
    let inheritedPromise: Promise<StoredAnnotation | undefined> | null = null;
    let inheritedLoadedForSession: string | null = null;

    const resetSessionState = (): void => {
      generation += 1;
      if (inFlightAbort) {
        inFlightAbort.abort();
        inFlightAbort = null;
      }
      inFlightPromise = null;
      lastFailedLeafId = null;
    };

    const ensureInheritedAnnotation = (ctx: ExtensionContext): Promise<StoredAnnotation | undefined> => {
      const sid = ctx.sessionManager.getSessionId();
      if (inheritedLoadedForSession === sid && inheritedPromise) {
        return inheritedPromise;
      }
      inheritedLoadedForSession = sid;
      const header = typeof ctx.sessionManager.getHeader === "function"
        ? ctx.sessionManager.getHeader()
        : null;
      inheritedPromise = findLatestParentAnnotation(header, deps.lineageReader);
      return inheritedPromise;
    };

    const getConfig = (ctx: ExtensionContext): Promise<LedgerConfig> => {
      if (!configPromise) {
        configPromise = resolveConfig(ctx);
      }
      return configPromise;
    };

    const configuredDefaultModel = (): ModelPair | undefined => {
      const settings = pi.getSettings();
      const provider = settings.defaultProvider?.trim();
      const id = settings.defaultModel?.trim();
      return provider && id ? { provider, id } : undefined;
    };

    const runAnnotation = async (
      ctx: ExtensionContext,
      options: { manual: boolean; force?: boolean },
    ): Promise<{ status: "appended"; annotation: RememberAnnotationV1 } | { status: "skipped"; reason: string }> => {
      let config: LedgerConfig;
      try {
        config = await getConfig(ctx);
      } catch (error) {
        const message = error instanceof Error ? error.message : String(error);
        if (options.manual || !configErrorReported) {
          configErrorReported = true;
          if (!isContextStale(ctx)) {
            ctx.ui.notify(`pi-ledger: invalid config (${message})`, "warning");
          }
        }
        return { status: "skipped", reason: "invalid_config" };
      }

      if (!config.enabled && !options.manual) {
        return { status: "skipped", reason: "disabled" };
      }

      if (inFlightPromise) {
        if (options.manual) {
          await inFlightPromise;
        } else {
          return { status: "skipped", reason: "in_flight" };
        }
      }

      if (isContextStale(ctx)) {
        return { status: "skipped", reason: "stale_context" };
      }

      const branch = ctx.sessionManager.getBranch();
      const latestOnBranch = findLatestAnnotation(branch);
      const previousAnnotation = latestOnBranch ?? (await ensureInheritedAnnotation(ctx));
      const delta = findDeltaWindow(branch, latestOnBranch);

      if (!delta.coverageEndId || delta.entries.length === 0) {
        if (!options.force) {
          return { status: "skipped", reason: "up_to_date" };
        }
        const fallbackLeaf = ctx.sessionManager.getLeafId() ?? branch[branch.length - 1]?.id ?? null;
        if (!fallbackLeaf) {
          return { status: "skipped", reason: "empty_session" };
        }
        delta.coverageEndId = fallbackLeaf;
        delta.entries = branch.filter(
          (entry) => !(entry.type === "custom" && entry.customType === ANNOTATION_CUSTOM_TYPE),
        );
      }

      if (!options.manual && lastFailedLeafId === delta.coverageEndId) {
        return { status: "skipped", reason: "backoff_same_leaf" };
      }

      const distilled = distillDelta(delta.entries, ctx.cwd, config.maxDistilledChars);
      if (!distilled.text.trim()) {
        return { status: "skipped", reason: "empty_delta" };
      }

      if (!options.manual) {
        const trigger = evaluateTrigger(branch, delta.entries, distilled, {
          tokenDeltaThreshold: config.tokenDeltaThreshold,
          roundDeltaThreshold: config.roundDeltaThreshold,
        });
        if (!trigger.shouldTrigger) {
          return { status: "skipped", reason: "threshold_not_met" };
        }
      }

      const model = resolveAnnotatorModel(ctx, config, configuredDefaultModel());
      if (!model) {
        if (options.manual) {
          ctx.ui.notify("pi-ledger: no model available for annotation", "warning");
        }
        return { status: "skipped", reason: "no_model" };
      }

      const runGeneration = generation;
      const runSessionId = ctx.sessionManager.getSessionId();
      const targetCoverageEndId = delta.coverageEndId;
      const abort = new AbortController();
      inFlightAbort = abort;

      const task = (async (): Promise<RememberAnnotationV1 | null> => {
        try {
          const annotation = await annotateDelta({
            cwd: ctx.cwd,
            model,
            config,
            coverageStartId: delta.coverageStartId,
            coverageEndId: targetCoverageEndId,
            previousAnnotation,
            distilledDelta: distilled.text,
            completion: resolveCompletion(ctx),
            gitRunner: deps.gitRunner,
            signal: abort.signal,
          });

          if (abort.signal.aborted || runGeneration !== generation || isContextStale(ctx)) {
            return null;
          }

          // Confirm session and branch lineage still contain coverage_end_id before appending.
          if (ctx.sessionManager.getSessionId() !== runSessionId) {
            return null;
          }
          const currentBranch = ctx.sessionManager.getBranch();
          if (!currentBranch.some((entry) => entry.id === targetCoverageEndId)) {
            return null;
          }

          pi.appendEntry(ANNOTATION_CUSTOM_TYPE, annotation);
          lastFailedLeafId = null;

          if (config.notifyOnAnnotate && !options.manual) {
            ctx.ui.notify(
              `pi-ledger: annotated through ${targetCoverageEndId.slice(0, 8)} (${annotation.topics.join(", ") || "no topics"})`,
              "info",
            );
          }

          return annotation;
        } catch (error) {
          if (!abort.signal.aborted) {
            lastFailedLeafId = targetCoverageEndId;
            if (options.manual && !isContextStale(ctx)) {
              const msg = error instanceof Error ? error.message : String(error);
              ctx.ui.notify(`pi-ledger: annotation failed (${msg})`, "warning");
            }
          }
          return null;
        } finally {
          if (inFlightAbort === abort) {
            inFlightAbort = null;
            inFlightPromise = null;
          }
        }
      })();

      inFlightPromise = task;
      const annotation = await task;
      if (!annotation) {
        return { status: "skipped", reason: "aborted_or_failed" };
      }
      return { status: "appended", annotation };
    };

    const scheduleBackgroundAnnotation = (ctx: ExtensionContext): void => {
      void runAnnotation(ctx, { manual: false }).catch(() => {
        // Never allow an unhandled rejection from background annotation to crash Pi.
      });
    };

    pi.on("session_start", (_event, ctx) => {
      resetSessionState();
      configPromise = undefined;
      configErrorReported = false;
      lastCtx = ctx;
      inheritedPromise = null;
      inheritedLoadedForSession = null;
      void ensureInheritedAnnotation(ctx).catch(() => {
        // Best-effort parent lineage preload; never crash session_start.
      });
    });

    pi.on("session_tree", (_event, ctx) => {
      resetSessionState();
      lastCtx = ctx;
    });

    pi.on("session_shutdown", () => {
      resetSessionState();
      lastCtx = null;
      inheritedPromise = null;
      inheritedLoadedForSession = null;
    });

    pi.on("turn_end", (_event, ctx) => {
      lastCtx = ctx;
      scheduleBackgroundAnnotation(ctx);
    });

    pi.on("agent_settled", (_event, ctx) => {
      lastCtx = ctx;
      scheduleBackgroundAnnotation(ctx);
    });

    // Synchronous/async flush bridge for Layer 3 extensions (e.g. pi-splice before forking).
    if (pi.events && typeof pi.events.on === "function") {
      pi.events.on("pi-ledger:flush", (raw: unknown) => {
        const req: FlushRequest =
          raw && typeof raw === "object" && !Array.isArray(raw) ? (raw as FlushRequest) : {};
        const targetCtx = req.ctx ?? lastCtx;

        const finish = (err: Error | null, result?: unknown): void => {
          try {
            if (req.callback) req.callback(err, result);
            else if (req.resolve) req.resolve(result);
            else if (req.done) req.done(result);
          } catch {
            // Never let a caller's callback crash the event bus.
          }
          if (pi.events && typeof pi.events.emit === "function") {
            pi.events.emit("pi-ledger:flushed", {
              leafId: req.leafId ?? null,
              error: err ? err.message : null,
              result: result ?? null,
            });
          }
        };

        if (!targetCtx || isContextStale(targetCtx)) {
          finish(null, { status: "skipped", reason: "no_active_context" });
          return;
        }

        const work = runAnnotation(targetCtx, { manual: true, force: Boolean(req.force) });
        const guarded =
          typeof req.timeoutMs === "number" && req.timeoutMs > 0
            ? Promise.race([
                work,
                new Promise<{ status: "skipped"; reason: string }>((resolve) =>
                  setTimeout(() => resolve({ status: "skipped", reason: "timeout" }), req.timeoutMs),
                ),
              ])
            : work;

        void guarded.then(
          (res) => finish(null, res),
          (err) => finish(err instanceof Error ? err : new Error(String(err))),
        );
      });
    }

    pi.registerCommand("annotate", {
      description: "Run an immediate delta annotation and append remember.annotation.v1 to the session",
      handler: async (args, cmdCtx) => {
        const force = args.split(/\s+/).includes("--force");
        const result = await runAnnotation(cmdCtx, { manual: true, force });
        if (isContextStale(cmdCtx)) return;
        if (result.status === "appended") {
          const { annotation } = result;
          const activeDecisions = annotation.decisions.filter((d) => d.status === "active").length;
          const topics = annotation.topics.length > 0 ? annotation.topics.join(", ") : "none";
          cmdCtx.ui.notify(
            `pi-ledger: appended annotation (${topics}; ${activeDecisions} active decisions; goal: ${annotation.rolling_state.goal || "n/a"})`,
            "info",
          );
        } else if (result.reason === "up_to_date") {
          cmdCtx.ui.notify("pi-ledger: already up to date (use /annotate --force to re-run)", "info");
        } else if (result.reason === "empty_session" || result.reason === "empty_delta") {
          cmdCtx.ui.notify("pi-ledger: nothing to annotate yet", "info");
        }
      },
    });

    pi.registerCommand("ledger", {
      description: "Show the latest remember.annotation.v1 state and uncovered delta on this branch",
      handler: async (_args, cmdCtx) => {
        const branch = cmdCtx.sessionManager.getBranch();
        const latestOnBranch = findLatestAnnotation(branch);
        const latest = latestOnBranch ?? (await ensureInheritedAnnotation(cmdCtx));
        const delta = findDeltaWindow(branch, latestOnBranch);
        const distilled = distillDelta(delta.entries, cmdCtx.cwd);

        if (!latest) {
          cmdCtx.ui.notify(
            `pi-ledger: no annotations on this branch yet (uncovered: ~${distilled.rawEstimatedTokens} tokens, ${distilled.assistantRounds} rounds)`,
            "info",
          );
          return;
        }

        const data = latest.data;
        const activeDecisions = data.decisions.filter((d) => d.status === "active").length;
        const sourceTag = latestOnBranch ? "" : " [inherited from parent]";
        const lines = [
          `pi-ledger (${data.producer_model}, leaf ${data.coverage_end_id.slice(0, 8)})${sourceTag}:`,
          `  goal: ${data.rolling_state.goal || "(none)"}`,
          `  next: ${data.rolling_state.next_step || "(none)"}`,
          `  topics: ${data.topics.join(", ") || "(none)"}`,
          `  decisions: ${activeDecisions} active / ${data.decisions.length} total | pitfalls: ${data.pitfalls.length} | invariants: ${data.invariants.length} | dead_ends: ${data.dead_ends.length}`,
          `  git: ${data.git_head ? data.git_head.slice(0, 8) : "n/a"} (${data.dirty_files.length} dirty) | uncovered: ~${distilled.rawEstimatedTokens} tokens, ${distilled.assistantRounds} rounds`,
        ];
        cmdCtx.ui.notify(lines.join("\n"), "info");
      },
    });
  };
}

export default createLedgerExtension();

export {
  ANNOTATION_CUSTOM_TYPE,
  ANNOTATION_SCHEMA_VERSION,
  findLatestAnnotation,
  isRememberAnnotationV1,
  type RememberAnnotationV1,
  type LlmAnnotationFields,
  type RollingState,
  type AnnotationDecision,
  type AnnotationPitfall,
  type AnnotationDeadEnd,
  type AnnotationKeyFile,
} from "./schema.ts";
```

## `src/lineage.ts`

```typescript
import { readFile } from "node:fs/promises";
import type { SessionHeader } from "@earendil-works/pi-coding-agent";
import {
  ANNOTATION_CUSTOM_TYPE,
  isRememberAnnotationV1,
  type StoredAnnotation,
} from "./schema.ts";

export interface LineageFileReader {
  readText(filePath: string): Promise<string>;
}

const defaultReader: LineageFileReader = {
  readText: (filePath) => readFile(filePath, "utf8"),
};

const MAX_PARENT_HOPS = 16;

interface ParsedSessionFile {
  parentSession: string | null;
  latestAnnotation: StoredAnnotation | undefined;
}

function parseSessionJsonl(content: string): ParsedSessionFile {
  let parentSession: string | null = null;
  let latestAnnotation: StoredAnnotation | undefined;

  for (const rawLine of content.split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line) continue;
    let parsed: unknown;
    try {
      parsed = JSON.parse(line);
    } catch {
      continue;
    }
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) continue;
    const rec = parsed as Record<string, unknown>;
    if (rec.type === "session" && parentSession === null && typeof rec.parentSession === "string" && rec.parentSession.trim()) {
      parentSession = rec.parentSession.trim();
      continue;
    }
    if (
      rec.type === "custom" &&
      rec.customType === ANNOTATION_CUSTOM_TYPE &&
      typeof rec.id === "string" &&
      typeof rec.timestamp === "string" &&
      isRememberAnnotationV1(rec.data)
    ) {
      latestAnnotation = {
        entryId: rec.id,
        timestamp: rec.timestamp,
        data: rec.data,
      };
    }
  }

  return { parentSession, latestAnnotation };
}

/**
 * Walks `header.parentSession` links on disk (up to MAX_PARENT_HOPS, with cycle protection)
 * and returns the newest valid `remember.annotation.v1` from the nearest ancestor session.
 */
export async function findLatestParentAnnotation(
  header: SessionHeader | null | undefined,
  reader: LineageFileReader = defaultReader,
): Promise<StoredAnnotation | undefined> {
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
    const parsed = parseSessionJsonl(content);
    if (parsed.latestAnnotation) {
      return parsed.latestAnnotation;
    }
    currentPath = parsed.parentSession;
  }

  return undefined;
}
```

## `src/normalize.ts`

```typescript
/**
 * Canonical text sanitization and token-estimation helpers.
 * Salvaged from pi-shadow-compact's normalize.ts so session text re-entering
 * the annotator prompt is always redacted and cwd-normalized.
 */

export const CHARS_PER_TOKEN = 4;

export function estimateTextTokens(text: string): number {
  if (!text) return 0;
  return Math.ceil(text.length / CHARS_PER_TOKEN);
}

const SECRET_KEY =
  /(?:api[_-]?key|access[_-]?token|auth(?:orization)?|client[_-]?secret|credential|password|passwd|secret|token)/i;

/** Redacts a structured value whose key names a secret (tool arguments, metadata). */
export function redactSecretValue(value: unknown, key = ""): unknown {
  if (SECRET_KEY.test(key)) return "[REDACTED]";
  if (typeof value === "string") return sanitizeForContext(value, "");
  if (Array.isArray(value)) return value.map((item) => redactSecretValue(item, key));
  if (value && typeof value === "object") {
    return Object.fromEntries(
      Object.entries(value as Record<string, unknown>)
        .sort(([left], [right]) => left.localeCompare(right))
        .map(([childKey, child]) => [childKey, redactSecretValue(child, childKey)]),
    );
  }
  return value;
}

/**
 * Canonical sanitization for any session text re-entering model context:
 * secret redaction plus cwd normalization.
 */
export function sanitizeForContext(value: string, cwd: string): string {
  let result = value.replace(/\r\n?/g, "\n");
  result = result.replace(
    /-----BEGIN [^-]*PRIVATE KEY-----[\s\S]*?-----END [^-]*PRIVATE KEY-----/g,
    "[REDACTED PRIVATE KEY]",
  );
  result = result.replace(/\b((?:Bearer|Basic)\s+)[A-Za-z0-9._~+/=-]+/gi, "$1[REDACTED]");
  result = result.replace(
    /\b(?:sk-[A-Za-z0-9_-]{16,}|gh[pousr]_[A-Za-z0-9]{16,}|AKIA[A-Z0-9]{16})\b/g,
    "[REDACTED]",
  );
  result = result.replace(
    /\beyJ[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+\b/g,
    "[REDACTED JWT]",
  );
  result = result.replace(/(https?:\/\/)[^\s/@:]+:[^\s/@]+@/gi, "$1[REDACTED]@");
  result = result.replace(
    /\b([A-Z][A-Z0-9_]*(?:API[_-]?KEY|ACCESS[_-]?TOKEN|AUTH[_-]?TOKEN|CLIENT[_-]?SECRET|PASSWORD|PASSWD|SECRET|TOKEN|CREDENTIALS?)[A-Z0-9_]*)(\s*[=:]\s*)(?:["'][^\r\n]*?["']|[^\s,;]+)/g,
    "$1$2[REDACTED]",
  );
  result = result.replace(
    /\b([A-Za-z0-9_]*(?:api[_-]?key|access[_-]?token|auth[_-]?token|client[_-]?secret|password|passwd|secret|token)[A-Za-z0-9_]*)(\s*[=:]\s*)(?:["'][^\r\n]*?["']|[^\s,;]+)/gi,
    "$1$2[REDACTED]",
  );
  result = result.replace(
    /(["'][A-Za-z0-9_-]*(?:api[_-]?key|access[_-]?token|authorization|client[_-]?secret|password|passwd|secret|token|credential)[A-Za-z0-9_-]*["']\s*:\s*)"(?:\\.|[^"\\])*"/gi,
    '$1"[REDACTED]"',
  );
  const normalizedCwd = cwd.replace(/\\/g, "/").replace(/\/$/, "");
  if (normalizedCwd) {
    result = result.replace(/\\/g, "/");
    result = result.replace(new RegExp(`${escapeRegExp(normalizedCwd)}(?=/|\\b)`, "g"), ".");
  }
  return result;
}

function escapeRegExp(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}
```

## `src/schema.ts`

````typescript
import type { CustomEntry, SessionEntry } from "@earendil-works/pi-coding-agent";

export const ANNOTATION_CUSTOM_TYPE = "remember.annotation.v1";
export const ANNOTATION_SCHEMA_VERSION = 1 as const;

export const DECISION_STATUSES = ["active", "superseded", "rejected"] as const;
export type DecisionStatus = (typeof DECISION_STATUSES)[number];

export const KEY_FILE_ROLES = ["target", "dependency", "test", "reference"] as const;
export type KeyFileRole = (typeof KEY_FILE_ROLES)[number];

export interface AnnotationDecision {
  id: string;
  statement: string;
  status: DecisionStatus;
  supersedes?: string;
  paths: string[];
}

export interface AnnotationPitfall {
  statement: string;
  paths: string[];
}

export interface AnnotationDeadEnd {
  approach: string;
  reason: string;
}

export interface AnnotationKeyFile {
  path: string;
  role: KeyFileRole;
}

export interface RollingState {
  goal: string;
  completed: string[];
  in_progress: string[];
  open_issues: string[];
  next_step: string;
}

/** LLM-owned semantic fields emitted by the 1-shot cheap model. */
export interface LlmAnnotationFields {
  topics: string[];
  decisions: AnnotationDecision[];
  pitfalls: AnnotationPitfall[];
  invariants: string[];
  dead_ends: AnnotationDeadEnd[];
  key_files: AnnotationKeyFile[];
  rolling_state: RollingState;
}

/** Deterministically code-owned metadata (never LLM-generated). */
export interface AnnotationMetadata {
  schema_version: typeof ANNOTATION_SCHEMA_VERSION;
  coverage_start_id: string | null;
  coverage_end_id: string;
  git_head: string | null;
  dirty_files: string[];
  producer_model: string;
}

/** Full payload persisted via `pi.appendEntry("remember.annotation.v1", payload)`. */
export type RememberAnnotationV1 = AnnotationMetadata & LlmAnnotationFields;

export interface StoredAnnotation {
  entryId: string;
  timestamp: string;
  data: RememberAnnotationV1;
}

const MAX_TOPICS = 8;
const MAX_DECISIONS = 24;
const MAX_PITFALLS = 16;
const MAX_INVARIANTS = 16;
const MAX_DEAD_ENDS = 16;
const MAX_KEY_FILES = 24;
const MAX_ROLLING_ITEMS = 16;
const MAX_PATHS_PER_ITEM = 12;
const MAX_TEXT_CHARS = 500;
const MAX_SHORT_CHARS = 120;

const DECISION_STATUS_SET = new Set<string>(DECISION_STATUSES);
const KEY_FILE_ROLE_SET = new Set<string>(KEY_FILE_ROLES);

function isRecord(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === "object" && !Array.isArray(value);
}

function isStringArray(value: unknown): value is string[] {
  return Array.isArray(value) && value.every((item) => typeof item === "string");
}

function cleanText(value: unknown, maxChars: number): string {
  if (typeof value !== "string") return "";
  const collapsed = value.replace(/\s+/g, " ").trim();
  if (collapsed.length <= maxChars) return collapsed;
  return `${collapsed.slice(0, Math.max(0, maxChars - 1)).trimEnd()}…`;
}

function cleanStringList(value: unknown, maxItems: number, maxChars: number): string[] {
  if (!Array.isArray(value)) return [];
  const seen = new Set<string>();
  const result: string[] = [];
  for (const item of value) {
    const cleaned = cleanText(item, maxChars);
    if (!cleaned || seen.has(cleaned)) continue;
    seen.add(cleaned);
    result.push(cleaned);
    if (result.length >= maxItems) break;
  }
  return result;
}

function cleanPaths(value: unknown): string[] {
  if (!Array.isArray(value)) return [];
  const seen = new Set<string>();
  const result: string[] = [];
  for (const item of value) {
    if (typeof item !== "string") continue;
    const cleaned = item.trim().replace(/^\.\//, "");
    if (!cleaned || seen.has(cleaned)) continue;
    seen.add(cleaned);
    result.push(cleaned.slice(0, 240));
    if (result.length >= MAX_PATHS_PER_ITEM) break;
  }
  return result;
}

/** Structural validation for `remember.annotation.v1` entries read from a session branch. */
export function isRememberAnnotationV1(value: unknown): value is RememberAnnotationV1 {
  if (!isRecord(value)) return false;
  if (value.schema_version !== ANNOTATION_SCHEMA_VERSION) return false;
  if (value.coverage_start_id !== null && typeof value.coverage_start_id !== "string") return false;
  if (typeof value.coverage_end_id !== "string" || value.coverage_end_id.length === 0) return false;
  if (value.git_head !== null && typeof value.git_head !== "string") return false;
  if (!isStringArray(value.dirty_files)) return false;
  if (typeof value.producer_model !== "string" || value.producer_model.length === 0) return false;

  if (!isStringArray(value.topics)) return false;
  if (!isStringArray(value.invariants)) return false;

  if (!Array.isArray(value.decisions)) return false;
  for (const item of value.decisions) {
    if (!isRecord(item)) return false;
    if (typeof item.id !== "string" || item.id.length === 0) return false;
    if (typeof item.statement !== "string" || item.statement.length === 0) return false;
    if (typeof item.status !== "string" || !DECISION_STATUS_SET.has(item.status)) return false;
    if (item.supersedes !== undefined && typeof item.supersedes !== "string") return false;
    if (!isStringArray(item.paths)) return false;
  }

  if (!Array.isArray(value.pitfalls)) return false;
  for (const item of value.pitfalls) {
    if (!isRecord(item)) return false;
    if (typeof item.statement !== "string" || item.statement.length === 0) return false;
    if (!isStringArray(item.paths)) return false;
  }

  if (!Array.isArray(value.dead_ends)) return false;
  for (const item of value.dead_ends) {
    if (!isRecord(item)) return false;
    if (typeof item.approach !== "string" || item.approach.length === 0) return false;
    if (typeof item.reason !== "string" || item.reason.length === 0) return false;
  }

  if (!Array.isArray(value.key_files)) return false;
  for (const item of value.key_files) {
    if (!isRecord(item)) return false;
    if (typeof item.path !== "string" || item.path.length === 0) return false;
    if (typeof item.role !== "string" || !KEY_FILE_ROLE_SET.has(item.role)) return false;
  }

  if (!isRecord(value.rolling_state)) return false;
  const rs = value.rolling_state;
  if (typeof rs.goal !== "string") return false;
  if (!isStringArray(rs.completed)) return false;
  if (!isStringArray(rs.in_progress)) return false;
  if (!isStringArray(rs.open_issues)) return false;
  if (typeof rs.next_step !== "string") return false;

  return true;
}

/** Finds the newest structurally valid `remember.annotation.v1` on a branch. */
export function findLatestAnnotation(branch: readonly SessionEntry[]): StoredAnnotation | undefined {
  for (let i = branch.length - 1; i >= 0; i -= 1) {
    const entry = branch[i];
    if (entry.type !== "custom") continue;
    const custom = entry as CustomEntry;
    if (custom.customType !== ANNOTATION_CUSTOM_TYPE) continue;
    if (!isRememberAnnotationV1(custom.data)) continue;
    return {
      entryId: custom.id,
      timestamp: custom.timestamp,
      data: custom.data,
    };
  }
  return undefined;
}

/** Extracts only the LLM-owned semantic fields from a full annotation (for incremental carry-forward). */
export function extractLlmFields(annotation: RememberAnnotationV1): LlmAnnotationFields {
  return {
    topics: annotation.topics,
    decisions: annotation.decisions,
    pitfalls: annotation.pitfalls,
    invariants: annotation.invariants,
    dead_ends: annotation.dead_ends,
    key_files: annotation.key_files,
    rolling_state: annotation.rolling_state,
  };
}

/**
 * Extracts a JSON object from raw LLM output (tolerating markdown code fences
 * or brief surrounding prose).
 */
export function extractJsonObject(rawText: string): Record<string, unknown> {
  const trimmed = rawText.trim();
  if (!trimmed) {
    throw new Error("Annotator model returned empty output");
  }

  // 1. Direct parse
  try {
    const parsed: unknown = JSON.parse(trimmed);
    if (isRecord(parsed)) return parsed;
  } catch {
    // Fall through to fence/brace extraction.
  }

  // 2. Markdown code fence (```json ... ``` or ``` ... ```)
  const fenceMatch = /```(?:json)?\s*([\s\S]*?)```/i.exec(trimmed);
  if (fenceMatch?.[1]) {
    try {
      const parsed: unknown = JSON.parse(fenceMatch[1].trim());
      if (isRecord(parsed)) return parsed;
    } catch {
      // Fall through to outermost brace scan.
    }
  }

  // 3. Outermost balanced-ish `{ ... }` substring
  const firstBrace = trimmed.indexOf("{");
  const lastBrace = trimmed.lastIndexOf("}");
  if (firstBrace !== -1 && lastBrace > firstBrace) {
    const candidate = trimmed.slice(firstBrace, lastBrace + 1);
    try {
      const parsed: unknown = JSON.parse(candidate);
      if (isRecord(parsed)) return parsed;
    } catch (error) {
      throw new Error(
        `Annotator model returned invalid JSON: ${error instanceof Error ? error.message : String(error)}`,
      );
    }
  }

  throw new Error("Annotator model output did not contain a JSON object");
}

/**
 * Parses and normalizes the LLM-owned annotation fields from raw model text.
 * Rejects output missing `rolling_state`; clamps and deduplicates arrays so
 * noisy completions cannot bloat the session JSONL.
 */
export function parseLlmAnnotationOutput(rawText: string): LlmAnnotationFields {
  const raw = extractJsonObject(rawText);
  if (!isRecord(raw.rolling_state)) {
    throw new Error("Annotator JSON is missing required 'rolling_state' object");
  }

  const topics = cleanStringList(
    Array.isArray(raw.topics)
      ? raw.topics.map((t) => (typeof t === "string" ? t.toLowerCase() : t))
      : raw.topics,
    MAX_TOPICS,
    64,
  );

  const decisions: AnnotationDecision[] = [];
  if (Array.isArray(raw.decisions)) {
    const seenIds = new Set<string>();
    for (let i = 0; i < raw.decisions.length && decisions.length < MAX_DECISIONS; i += 1) {
      const item = raw.decisions[i];
      if (!isRecord(item)) continue;
      const statement = cleanText(item.statement, MAX_TEXT_CHARS);
      if (!statement) continue;
      const rawId = cleanText(item.id, 24) || `D${decisions.length + 1}`;
      const id = seenIds.has(rawId) ? `D${decisions.length + 1}` : rawId;
      seenIds.add(id);
      const rawStatus = typeof item.status === "string" ? item.status.trim().toLowerCase() : "active";
      const status: DecisionStatus = DECISION_STATUS_SET.has(rawStatus)
        ? (rawStatus as DecisionStatus)
        : "active";
      const supersedes = cleanText(item.supersedes, 24);
      const decision: AnnotationDecision = {
        id,
        statement,
        status,
        paths: cleanPaths(item.paths),
      };
      if (supersedes) {
        decision.supersedes = supersedes;
      }
      decisions.push(decision);
    }
  }

  const pitfalls: AnnotationPitfall[] = [];
  if (Array.isArray(raw.pitfalls)) {
    const seen = new Set<string>();
    for (const item of raw.pitfalls) {
      if (pitfalls.length >= MAX_PITFALLS) break;
      if (!isRecord(item)) continue;
      const statement = cleanText(item.statement, MAX_TEXT_CHARS);
      if (!statement || seen.has(statement)) continue;
      seen.add(statement);
      pitfalls.push({ statement, paths: cleanPaths(item.paths) });
    }
  }

  const invariants = cleanStringList(raw.invariants, MAX_INVARIANTS, MAX_TEXT_CHARS);

  const dead_ends: AnnotationDeadEnd[] = [];
  if (Array.isArray(raw.dead_ends)) {
    const seen = new Set<string>();
    for (const item of raw.dead_ends) {
      if (dead_ends.length >= MAX_DEAD_ENDS) break;
      if (!isRecord(item)) continue;
      const approach = cleanText(item.approach, MAX_TEXT_CHARS);
      const reason = cleanText(item.reason, MAX_TEXT_CHARS);
      if (!approach || !reason) continue;
      const key = `${approach}::${reason}`;
      if (seen.has(key)) continue;
      seen.add(key);
      dead_ends.push({ approach, reason });
    }
  }

  const key_files: AnnotationKeyFile[] = [];
  if (Array.isArray(raw.key_files)) {
    const seenPaths = new Set<string>();
    for (const item of raw.key_files) {
      if (key_files.length >= MAX_KEY_FILES) break;
      if (!isRecord(item)) continue;
      const path = typeof item.path === "string" ? item.path.trim().replace(/^\.\//, "") : "";
      if (!path || seenPaths.has(path)) continue;
      seenPaths.add(path);
      const rawRole = typeof item.role === "string" ? item.role.trim().toLowerCase() : "reference";
      const role: KeyFileRole = KEY_FILE_ROLE_SET.has(rawRole)
        ? (rawRole as KeyFileRole)
        : "reference";
      key_files.push({ path: path.slice(0, 240), role });
    }
  }

  const rs = raw.rolling_state;
  const rolling_state: RollingState = {
    goal: cleanText(rs.goal, MAX_TEXT_CHARS),
    completed: cleanStringList(rs.completed, MAX_ROLLING_ITEMS, MAX_SHORT_CHARS * 2),
    in_progress: cleanStringList(rs.in_progress, MAX_ROLLING_ITEMS, MAX_SHORT_CHARS * 2),
    open_issues: cleanStringList(rs.open_issues, MAX_ROLLING_ITEMS, MAX_SHORT_CHARS * 2),
    next_step: cleanText(rs.next_step, MAX_TEXT_CHARS),
  };

  return {
    topics,
    decisions,
    pitfalls,
    invariants,
    dead_ends,
    key_files,
    rolling_state,
  };
}

/**
 * Deterministically merges a delta LLM output onto a previous annotation state.
 * Preserves prior verbatim statements for decisions, pitfalls, invariants, dead_ends,
 * and key_files so multi-hook runs never suffer recursive paraphrasing drift.
 */
export function mergeAnnotationFields(
  previous: LlmAnnotationFields | undefined,
  delta: LlmAnnotationFields,
): LlmAnnotationFields {
  if (!previous) return delta;

  const topics = cleanStringList([...delta.topics, ...previous.topics], MAX_TOPICS, 64);

  // Preserve prior decisions verbatim; apply status transitions from delta by id or `supersedes`.
  const decisionsById = new Map<string, AnnotationDecision>();
  const decisionOrder: string[] = [];
  for (const prev of previous.decisions) {
    decisionsById.set(prev.id, { ...prev, paths: [...prev.paths] });
    decisionOrder.push(prev.id);
  }
  const existingStatements = new Set(previous.decisions.map((d) => d.statement));

  for (const item of delta.decisions) {
    if (item.supersedes && decisionsById.has(item.supersedes)) {
      const target = decisionsById.get(item.supersedes)!;
      if (target.status === "active") {
        target.status = "superseded";
      }
    }
    const existing = decisionsById.get(item.id);
    if (existing) {
      // Status transition on an existing ID: preserve original verbatim statement, update status & merge paths.
      if (item.status !== existing.status) {
        existing.status = item.status;
      }
      if (item.paths.length > 0) {
        existing.paths = cleanPaths([...existing.paths, ...item.paths]);
      }
      continue;
    }
    if (existingStatements.has(item.statement)) {
      continue;
    }
    existingStatements.add(item.statement);
    decisionsById.set(item.id, item);
    decisionOrder.push(item.id);
  }
  const decisions = decisionOrder
    .map((id) => decisionsById.get(id)!)
    .slice(-MAX_DECISIONS);

  // Pitfalls: append new verbatim entries without rewriting prior ones.
  const pitfalls: AnnotationPitfall[] = [];
  const seenPitfalls = new Map<string, AnnotationPitfall>();
  for (const item of [...previous.pitfalls, ...delta.pitfalls]) {
    const existing = seenPitfalls.get(item.statement);
    if (existing) {
      existing.paths = cleanPaths([...existing.paths, ...item.paths]);
      continue;
    }
    const copy: AnnotationPitfall = { statement: item.statement, paths: [...item.paths] };
    seenPitfalls.set(item.statement, copy);
    pitfalls.push(copy);
  }

  // Invariants: preserve all prior verbatim invariants + append new ones.
  const invariants = cleanStringList(
    [...previous.invariants, ...delta.invariants],
    MAX_INVARIANTS,
    MAX_TEXT_CHARS,
  );

  // Dead ends: append new entries without rewriting prior ones.
  const dead_ends: AnnotationDeadEnd[] = [];
  const seenDeadEnds = new Set<string>();
  for (const item of [...previous.dead_ends, ...delta.dead_ends]) {
    const key = `${item.approach}::${item.reason}`;
    if (seenDeadEnds.has(key)) continue;
    seenDeadEnds.add(key);
    dead_ends.push(item);
  }

  // Key files: merge by path, letting newer role win if updated.
  const keyFilesByPath = new Map<string, AnnotationKeyFile>();
  for (const item of previous.key_files) {
    keyFilesByPath.set(item.path, item);
  }
  for (const item of delta.key_files) {
    keyFilesByPath.set(item.path, item);
  }
  const key_files = Array.from(keyFilesByPath.values()).slice(-MAX_KEY_FILES);

  const rolling_state: RollingState = {
    goal: delta.rolling_state.goal || previous.rolling_state.goal,
    completed: delta.rolling_state.completed.length > 0
      ? delta.rolling_state.completed
      : previous.rolling_state.completed,
    in_progress: delta.rolling_state.in_progress,
    open_issues: delta.rolling_state.open_issues,
    next_step: delta.rolling_state.next_step,
  };

  return {
    topics,
    decisions,
    pitfalls: pitfalls.slice(-MAX_PITFALLS),
    invariants,
    dead_ends: dead_ends.slice(-MAX_DEAD_ENDS),
    key_files,
    rolling_state,
  };
}
````

## `src/triggers.ts`

```typescript
import type { SessionEntry } from "@earendil-works/pi-coding-agent";
import type { DistilledDelta } from "./distill.ts";

export type TriggerReason =
  | "token_delta"
  | "round_delta"
  | "git_commit"
  | "test_pass_flip"
  | "user_correction";

export interface TriggerThresholds {
  tokenDeltaThreshold: number;
  roundDeltaThreshold: number;
}

export interface TriggerEvaluation {
  shouldTrigger: boolean;
  reasons: TriggerReason[];
}

const GIT_COMMIT_RE = /\bgit\s+(?:-[^\s]+\s+)*commit\b/i;
const GIT_COMMIT_NOOP_RE = /\b(?:nothing to commit|no changes added to commit|aborting commit|working tree clean)\b/i;
const TEST_CMD_RE =
  /\b(?:pytest|vitest|jest|mocha|rspec|phpunit|unittest|cargo\s+test|go\s+test|bun\s+test|make\s+test|ctest|gradle\s+test|mvn\s+test|(?:npm|pnpm|yarn)\s+(?:run\s+)?test\b|node\b[^\n]*--test\b)/i;
const USER_CORRECTION_RE =
  /\b(?:actually|instead|scratch that|never\s*mind|don't\s+do|do\s+not\s+(?:use|do|modify|touch|change|add)|stop\s+doing|wait,?\s+no|wrong\s+approach|switch\s+to|change\s+of\s+plan|pivot\s+to|revert\s+that|must\s+never|hard\s+rule|invariant)\b/i;

function isRecord(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === "object" && !Array.isArray(value);
}

function extractText(content: unknown): string {
  if (typeof content === "string") return content;
  if (!Array.isArray(content)) return "";
  return content
    .filter((b): b is Record<string, unknown> => isRecord(b) && b.type === "text" && typeof b.text === "string")
    .map((b) => b.text as string)
    .join("\n");
}

function bashCommandFromCall(block: Record<string, unknown>): string | null {
  const name = typeof block.name === "string" ? block.name.toLowerCase() : "";
  if (name !== "bash" && name !== "run_command" && name !== "shell") return null;
  const args = isRecord(block.arguments) ? block.arguments : {};
  for (const key of ["command", "cmd", "CommandLine"]) {
    if (typeof args[key] === "string" && (args[key] as string).trim()) {
      return (args[key] as string).trim();
    }
  }
  return null;
}

interface BashOutcome {
  entryId: string;
  command: string;
  isError: boolean;
  output: string;
}

function collectBashOutcomes(entries: readonly SessionEntry[]): BashOutcome[] {
  const commands = new Map<string, string>();
  const outcomes: BashOutcome[] = [];

  for (const entry of entries) {
    if (entry.type !== "message") continue;
    const msg = entry.message as unknown as Record<string, unknown>;
    if (msg.role === "assistant" && Array.isArray(msg.content)) {
      for (const block of msg.content) {
        if (!isRecord(block) || block.type !== "toolCall") continue;
        const cmd = bashCommandFromCall(block);
        if (cmd && typeof block.id === "string" && block.id) {
          commands.set(block.id, cmd);
        }
      }
    } else if (msg.role === "toolResult") {
      const id = typeof msg.toolCallId === "string" ? msg.toolCallId : "";
      const command = id ? commands.get(id) : undefined;
      if (!command) continue;
      outcomes.push({
        entryId: entry.id,
        command,
        isError: Boolean(msg.isError),
        output: extractText(msg.content),
      });
    }
  }
  return outcomes;
}

function hasGitCommit(deltaOutcomes: readonly BashOutcome[]): boolean {
  return deltaOutcomes.some((outcome) => {
    if (outcome.isError) return false;
    if (!GIT_COMMIT_RE.test(outcome.command)) return false;
    if (/--dry-run\b/i.test(outcome.command)) return false;
    if (GIT_COMMIT_NOOP_RE.test(outcome.output)) return false;
    return true;
  });
}

function hasTestPassFlip(
  fullBranch: readonly SessionEntry[],
  deltaIds: ReadonlySet<string>,
): boolean {
  const allOutcomes = collectBashOutcomes(fullBranch);
  let sawFailure = false;
  for (const outcome of allOutcomes) {
    if (!TEST_CMD_RE.test(outcome.command)) continue;
    if (outcome.isError) {
      sawFailure = true;
    } else if (sawFailure) {
      if (deltaIds.has(outcome.entryId)) {
        return true;
      }
      sawFailure = false;
    }
  }
  return false;
}

function hasUserCorrection(deltaEntries: readonly SessionEntry[]): boolean {
  for (const entry of deltaEntries) {
    if (entry.type !== "message") continue;
    const msg = entry.message as unknown as Record<string, unknown>;
    if (msg.role !== "user") continue;
    const text = extractText(msg.content);
    if (USER_CORRECTION_RE.test(text)) {
      return true;
    }
  }
  return false;
}

/**
 * Evaluates all deterministic trigger gates over the uncovered delta window.
 * Returns `{ shouldTrigger: false, reasons: [] }` if there is no actionable
 * conversation activity in the delta window.
 */
export function evaluateTrigger(
  fullBranch: readonly SessionEntry[],
  deltaEntries: readonly SessionEntry[],
  distilled: DistilledDelta,
  thresholds: TriggerThresholds,
): TriggerEvaluation {
  if (distilled.assistantRounds === 0 && distilled.userMessages === 0) {
    return { shouldTrigger: false, reasons: [] };
  }

  const reasons: TriggerReason[] = [];

  if (distilled.rawEstimatedTokens >= thresholds.tokenDeltaThreshold) {
    reasons.push("token_delta");
  }
  if (distilled.assistantRounds >= thresholds.roundDeltaThreshold) {
    reasons.push("round_delta");
  }

  const deltaOutcomes = collectBashOutcomes(deltaEntries);
  if (hasGitCommit(deltaOutcomes)) {
    reasons.push("git_commit");
  }

  const deltaIds = new Set(deltaEntries.map((entry) => entry.id));
  if (hasTestPassFlip(fullBranch, deltaIds)) {
    reasons.push("test_pass_flip");
  }

  if (hasUserCorrection(deltaEntries)) {
    reasons.push("user_correction");
  }

  return {
    shouldTrigger: reasons.length > 0,
    reasons,
  };
}
```

## `test/distill-and-triggers.test.ts`

```typescript
import assert from "node:assert/strict";
import { describe, it } from "node:test";
import type { SessionEntry, SessionMessageEntry } from "@earendil-works/pi-coding-agent";
import { distillDelta, findDeltaWindow } from "../src/distill.ts";
import { ANNOTATION_CUSTOM_TYPE, ANNOTATION_SCHEMA_VERSION } from "../src/schema.ts";
import { evaluateTrigger } from "../src/triggers.ts";

function userEntry(id: string, parentId: string | null, text: string): SessionMessageEntry {
  return {
    type: "message",
    id,
    parentId,
    timestamp: "2026-12-03T10:00:00Z",
    message: {
      role: "user",
      content: [{ type: "text", text }],
      timestamp: 1,
    },
  };
}

function assistantEntry(
  id: string,
  parentId: string | null,
  blocks: Array<Record<string, unknown>>,
): SessionMessageEntry {
  return {
    type: "message",
    id,
    parentId,
    timestamp: "2026-12-03T10:00:01Z",
    message: {
      role: "assistant",
      content: blocks,
      api: "openai-completions",
      provider: "deepseek",
      model: "deepseek-v4.1-flash",
      usage: {
        input: 100,
        output: 50,
        cacheRead: 0,
        cacheWrite: 0,
        totalTokens: 150,
        cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
      },
      stopReason: "stop",
      timestamp: 2,
    } as unknown as SessionMessageEntry["message"],
  };
}

function toolResultEntry(
  id: string,
  parentId: string | null,
  toolCallId: string,
  toolName: string,
  text: string,
  isError = false,
): SessionMessageEntry {
  return {
    type: "message",
    id,
    parentId,
    timestamp: "2026-12-03T10:00:02Z",
    message: {
      role: "toolResult",
      toolCallId,
      toolName,
      content: [{ type: "text", text }],
      isError,
      timestamp: 3,
    } as unknown as SessionMessageEntry["message"],
  };
}

describe("distillDelta & findDeltaWindow", () => {
  it("collapses successful read outputs to path + line count and keeps edit headers & failed bash excerpts", () => {
    const bigFile = Array.from({ length: 200 }, (_, i) => `const line${i} = ${i};`).join("\n");
    const entries: SessionEntry[] = [
      userEntry("e1", null, "Fix the parser bug in /repo/src/parser.ts"),
      assistantEntry("e2", "e1", [
        { type: "thinking", thinking: "Internal hidden chain of thought" },
        { type: "text", text: "Let me inspect src/parser.ts first." },
        { type: "toolCall", id: "tc-read", name: "read", arguments: { path: "/repo/src/parser.ts" } },
      ]),
      toolResultEntry("e3", "e2", "tc-read", "read", bigFile, false),
      assistantEntry("e4", "e3", [
        {
          type: "toolCall",
          id: "tc-edit",
          name: "edit",
          arguments: {
            path: "/repo/src/parser.ts",
            oldText: "return null;",
            newText: "return parsed;\n// fixed",
          },
        },
        { type: "toolCall", id: "tc-bash", name: "bash", arguments: { command: "npm test" } },
      ]),
      toolResultEntry("e5", "e4", "tc-edit", "edit", "Edited", false),
      toolResultEntry(
        "e6",
        "e5",
        "tc-bash",
        "bash",
        "AssertionError: expected 2 to equal 3\n  at test/parser.test.ts:14",
        true,
      ),
    ];

    const distilled = distillDelta(entries, "/repo");
    assert.equal(distilled.userMessages, 1);
    assert.equal(distilled.assistantRounds, 2);
    assert.match(distilled.text, /\[read src\/parser\.ts \(200 lines\)\]/);
    assert.doesNotMatch(distilled.text, /const line150/);
    assert.doesNotMatch(distilled.text, /Internal hidden chain of thought/);
    assert.match(distilled.text, /\[call edit src\/parser\.ts \(-1\/\+2 lines\)\]/);
    assert.match(distilled.text, /\[bash FAILED\]/);
    assert.match(distilled.text, /AssertionError: expected 2 to equal 3/);
  });

  it("excludes remember.annotation.v1 entries from uncovered delta window", () => {
    const branch: SessionEntry[] = [
      userEntry("e1", null, "Hello"),
      assistantEntry("e2", "e1", [{ type: "text", text: "Hi" }]),
      {
        type: "custom",
        id: "e3",
        parentId: "e2",
        timestamp: "2026-12-03T10:00:03Z",
        customType: ANNOTATION_CUSTOM_TYPE,
        data: {
          schema_version: ANNOTATION_SCHEMA_VERSION,
          coverage_start_id: null,
          coverage_end_id: "e2",
          git_head: null,
          dirty_files: [],
          producer_model: "test/model",
          topics: [],
          decisions: [],
          pitfalls: [],
          invariants: [],
          dead_ends: [],
          key_files: [],
          rolling_state: { goal: "", completed: [], in_progress: [], open_issues: [], next_step: "" },
        },
      },
    ];

    const delta = findDeltaWindow(branch, {
      entryId: "e3",
      timestamp: "2026-12-03T10:00:03Z",
      data: (branch[2] as { data: unknown }).data as never,
    });
    assert.equal(delta.coverageStartId, "e2");
    assert.equal(delta.coverageEndId, null);
    assert.equal(delta.entries.length, 0);
  });
});

describe("deterministic triggers", () => {
  it("fires on git_commit, test_pass_flip, user_correction, token_delta, and round_delta", () => {
    // 1. Test fail -> pass flip across earlier branch and delta
    const branch: SessionEntry[] = [
      userEntry("e1", null, "Run tests"),
      assistantEntry("e2", "e1", [
        { type: "toolCall", id: "t1", name: "bash", arguments: { command: "npm test" } },
      ]),
      toolResultEntry("e3", "e2", "t1", "bash", "1 failing", true),
      // Delta starts at e4
      assistantEntry("e4", "e3", [
        { type: "toolCall", id: "t2", name: "bash", arguments: { command: "npm test" } },
      ]),
      toolResultEntry("e5", "e4", "t2", "bash", "all 10 passing", false),
    ];

    const delta = branch.slice(3);
    const distilled = distillDelta(delta, "/repo");
    const eval1 = evaluateTrigger(branch, delta, distilled, {
      tokenDeltaThreshold: 12_000,
      roundDeltaThreshold: 6,
    });
    assert.equal(eval1.shouldTrigger, true);
    assert.deepEqual(eval1.reasons, ["test_pass_flip"]);

    // 2. Git commit witnessed
    const commitEntries: SessionEntry[] = [
      assistantEntry("c1", null, [
        { type: "toolCall", id: "g1", name: "bash", arguments: { command: "git commit -m 'feat'" } },
      ]),
      toolResultEntry("c2", "c1", "g1", "bash", "[main abc1234] feat", false),
    ];
    const evalCommit = evaluateTrigger(
      commitEntries,
      commitEntries,
      distillDelta(commitEntries, "/repo"),
      { tokenDeltaThreshold: 12_000, roundDeltaThreshold: 6 },
    );
    assert.equal(evalCommit.shouldTrigger, true);
    assert.ok(evalCommit.reasons.includes("git_commit"));

    // 3. User correction regex
    const corrEntries: SessionEntry[] = [
      userEntry("u1", null, "Actually, switch to SQLite instead of JSON files."),
      assistantEntry("a1", "u1", [{ type: "text", text: "Understood." }]),
    ];
    const evalCorr = evaluateTrigger(corrEntries, corrEntries, distillDelta(corrEntries, "/repo"), {
      tokenDeltaThreshold: 12_000,
      roundDeltaThreshold: 6,
    });
    assert.equal(evalCorr.shouldTrigger, true);
    assert.ok(evalCorr.reasons.includes("user_correction"));

    // 4. Below thresholds with no high-signal event does NOT trigger
    const quietEntries: SessionEntry[] = [
      userEntry("q1", null, "Can you read src/index.ts?"),
      assistantEntry("q2", "q1", [{ type: "text", text: "Sure, looking at it." }]),
    ];
    const evalQuiet = evaluateTrigger(
      quietEntries,
      quietEntries,
      distillDelta(quietEntries, "/repo"),
      { tokenDeltaThreshold: 12_000, roundDeltaThreshold: 6 },
    );
    assert.equal(evalQuiet.shouldTrigger, false);
    assert.deepEqual(evalQuiet.reasons, []);

    // 5. test_pass_flip resets after a passing test so later passes do NOT latch-trigger
    const latchedBranch: SessionEntry[] = [
      userEntry("l1", null, "Run tests"),
      assistantEntry("l2", "l1", [
        { type: "toolCall", id: "lt1", name: "bash", arguments: { command: "npm test" } },
      ]),
      toolResultEntry("l3", "l2", "lt1", "bash", "1 failing", true),
      assistantEntry("l4", "l3", [
        { type: "toolCall", id: "lt2", name: "bash", arguments: { command: "npm test" } },
      ]),
      toolResultEntry("l5", "l4", "lt2", "bash", "all passing", false),
      // Delta starts at l6: another passing test run after already passing
      assistantEntry("l6", "l5", [
        { type: "toolCall", id: "lt3", name: "bash", arguments: { command: "npm test" } },
      ]),
      toolResultEntry("l7", "l6", "lt3", "bash", "all passing again", false),
    ];
    const latchedDelta = latchedBranch.slice(5);
    const evalLatched = evaluateTrigger(
      latchedBranch,
      latchedDelta,
      distillDelta(latchedDelta, "/repo"),
      { tokenDeltaThreshold: 12_000, roundDeltaThreshold: 6 },
    );
    assert.equal(evalLatched.shouldTrigger, false);
    assert.deepEqual(evalLatched.reasons, []);
  });
});
```

## `test/extension.test.ts`

```typescript
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import { dirname, join } from "node:path";
import { describe, it } from "node:test";
import type { Api, AssistantMessage, Model } from "@earendil-works/pi-ai";
import type { ExtensionAPI, ExtensionContext, SessionEntry } from "@earendil-works/pi-coding-agent";
import { defaultConfig } from "../src/config.ts";
import {
  ANNOTATION_CUSTOM_TYPE,
  createLedgerExtension,
  isRememberAnnotationV1,
  type RememberAnnotationV1,
} from "../src/index.ts";

function fakeModel(): Model<Api> {
  return {
    id: "deepseek-v4.1-flash",
    name: "DeepSeek V4.1 Flash",
    api: "openai-completions",
    provider: "deepseek",
    baseUrl: "https://example.invalid",
    reasoning: true,
    input: ["text"],
    cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
    contextWindow: 128_000,
    maxTokens: 8_192,
  } as Model<Api>;
}

function fakeAssistantMessage(text: string): AssistantMessage {
  return {
    role: "assistant",
    content: [{ type: "text", text }],
    api: "openai-completions",
    provider: "deepseek",
    model: "deepseek-v4.1-flash",
    usage: {
      input: 100,
      output: 80,
      cacheRead: 0,
      cacheWrite: 0,
      totalTokens: 180,
      cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
    },
    stopReason: "stop",
    timestamp: Date.now(),
  };
}

function createHarness(options: { parentSession?: string } = {}) {
  const handlers = new Map<string, Array<(event: unknown, ctx: ExtensionContext) => unknown>>();
  const busHandlers = new Map<string, Array<(data: unknown) => void>>();
  const emittedEvents: Array<{ channel: string; data: unknown }> = [];
  const commands = new Map<string, (args: string, ctx: ExtensionContext) => Promise<void>>();
  const appended: Array<{ customType: string; data: unknown }> = [];
  const notifications: Array<{ msg: string; level: string }> = [];
  const branch: SessionEntry[] = [];
  let sessionId = "session-1";
  let stale = false;
  let nextEntryNum = 1;

  const pi = {
    events: {
      on(channel: string, handler: (data: unknown) => void) {
        const list = busHandlers.get(channel) ?? [];
        list.push(handler);
        busHandlers.set(channel, list);
        return () => {
          const cur = busHandlers.get(channel) ?? [];
          busHandlers.set(channel, cur.filter((h) => h !== handler));
        };
      },
      emit(channel: string, data: unknown) {
        emittedEvents.push({ channel, data });
        for (const h of busHandlers.get(channel) ?? []) h(data);
      },
    },
    on(event: string, handler: (event: unknown, ctx: ExtensionContext) => unknown) {
      const list = handlers.get(event) ?? [];
      list.push(handler);
      handlers.set(event, list);
    },
    registerCommand(
      name: string,
      spec: { description: string; handler: (args: string, ctx: ExtensionContext) => Promise<void> },
    ) {
      commands.set(name, spec.handler);
    },
    appendEntry(customType: string, data?: unknown) {
      appended.push({ customType, data });
      const prevId = branch.length > 0 ? branch[branch.length - 1].id : null;
      branch.push({
        type: "custom",
        id: `custom-${nextEntryNum++}`,
        parentId: prevId,
        timestamp: new Date().toISOString(),
        customType,
        data,
      });
    },
    getSettings() {
      return {};
    },
  } as unknown as ExtensionAPI;

  const model = fakeModel();
  const ctx = {
    cwd: "/repo",
    model,
    isIdle() {
      if (stale) throw new Error("ExtensionContext is stale after session replacement");
      return true;
    },
    isProjectTrusted: () => false,
    modelRegistry: {
      find: (provider: string, id: string) =>
        provider === model.provider && id === model.id ? model : undefined,
    },
    sessionManager: {
      getBranch: () => branch.slice(),
      getLeafId: () => (branch.length > 0 ? branch[branch.length - 1].id : null),
      getSessionId: () => sessionId,
      getHeader: () =>
        options.parentSession
          ? {
              type: "session",
              version: 3,
              id: sessionId,
              timestamp: new Date().toISOString(),
              cwd: "/repo",
              parentSession: options.parentSession,
            }
          : null,
    },
    ui: {
      notify(msg: string, level: string) {
        notifications.push({ msg, level });
      },
    },
  } as unknown as ExtensionContext;

  const pushUser = (id: string, text: string) => {
    const prevId = branch.length > 0 ? branch[branch.length - 1].id : null;
    branch.push({
      type: "message",
      id,
      parentId: prevId,
      timestamp: new Date().toISOString(),
      message: { role: "user", content: [{ type: "text", text }], timestamp: Date.now() },
    });
  };

  const pushAssistant = (id: string, text: string) => {
    const prevId = branch.length > 0 ? branch[branch.length - 1].id : null;
    branch.push({
      type: "message",
      id,
      parentId: prevId,
      timestamp: new Date().toISOString(),
      message: fakeAssistantMessage(text),
    });
  };

  return {
    pi,
    ctx,
    branch,
    appended,
    notifications,
    handlers,
    emittedEvents,
    commands,
    pushUser,
    pushAssistant,
    setStale: (v: boolean) => {
      stale = v;
    },
    setSessionId: (id: string) => {
      sessionId = id;
    },
  };
}

describe("pi-ledger extension integration", () => {
  it("triggers on turn_end when a high-signal event fires and stamps deterministic metadata", async () => {
    const harness = createHarness();
    let llmCalls = 0;

    const ext = createLedgerExtension({
      loadConfig: async () => defaultConfig(),
      gitRunner: async (args) => {
        if (args[0] === "rev-parse") return "deadbeef1234567\n";
        return " M src/annotator.ts\n";
      },
      createCompletion: () => ({
        async complete() {
          llmCalls += 1;
          return fakeAssistantMessage(
            JSON.stringify({
              topics: ["pi-ledger", "annotations"],
              decisions: [
                {
                  id: "D1",
                  statement: "Emit remember.annotation.v1 via appendEntry",
                  status: "active",
                  paths: ["src/index.ts"],
                },
              ],
              pitfalls: [],
              invariants: ["Never write sidecar files into repo"],
              dead_ends: [],
              key_files: [{ path: "src/annotator.ts", role: "target" }],
              rolling_state: {
                goal: "Build pi-ledger",
                completed: ["Core modules"],
                in_progress: ["Tests"],
                open_issues: [],
                next_step: "Run check",
              },
            }),
          );
        },
      }),
    });

    ext(harness.pi);

    // User correction triggers high-signal gate
    harness.pushUser("u1", "Actually, let's switch to single-shot JSON annotations.");
    harness.pushAssistant("a1", "Done, switching to single-shot JSON annotations.");

    const turnEndHandlers = harness.handlers.get("turn_end") ?? [];
    for (const h of turnEndHandlers) h({}, harness.ctx);

    // Wait for async background task to settle
    await new Promise((resolve) => setTimeout(resolve, 25));

    assert.equal(llmCalls, 1);
    assert.equal(harness.appended.length, 1);
    assert.equal(harness.appended[0].customType, ANNOTATION_CUSTOM_TYPE);
    const payload = harness.appended[0].data as RememberAnnotationV1;
    assert.equal(isRememberAnnotationV1(payload), true);
    assert.equal(payload.coverage_start_id, null);
    assert.equal(payload.coverage_end_id, "a1");
    assert.equal(payload.git_head, "deadbeef1234567");
    assert.deepEqual(payload.dirty_files, ["src/annotator.ts"]);
    assert.equal(payload.producer_model, "deepseek/deepseek-v4.1-flash");

    // Second turn_end with no new entries does NOT re-trigger
    for (const h of turnEndHandlers) h({}, harness.ctx);
    await new Promise((resolve) => setTimeout(resolve, 25));
    assert.equal(llmCalls, 1);

    // /ledger command displays status cleanly
    const ledgerCmd = harness.commands.get("ledger");
    assert.ok(ledgerCmd);
    await ledgerCmd("", harness.ctx);
    assert.equal(harness.notifications.length, 1);
    assert.match(harness.notifications[0].msg, /Build pi-ledger/);
  });

  it("carries forward coverage_start_id on incremental /annotate and aborts cleanly on session_tree", async () => {
    const harness = createHarness();
    let resolvePending: ((msg: AssistantMessage) => void) | undefined;
    let callCount = 0;

    const ext = createLedgerExtension({
      loadConfig: async () => defaultConfig(),
      gitRunner: async () => "",
      createCompletion: () => ({
        async complete(_model, _context, options) {
          callCount += 1;
          if (callCount === 1) {
            return fakeAssistantMessage(
              JSON.stringify({
                topics: ["init"],
                decisions: [],
                pitfalls: [],
                invariants: [],
                dead_ends: [],
                key_files: [],
                rolling_state: {
                  goal: "First step",
                  completed: [],
                  in_progress: [],
                  open_issues: [],
                  next_step: "Next",
                },
              }),
            );
          }
          // Second call waits until aborted or resolved
          return new Promise<AssistantMessage>((resolve, reject) => {
            resolvePending = resolve;
            options?.signal?.addEventListener("abort", () => reject(new Error("aborted")));
          });
        },
      }),
    });

    ext(harness.pi);
    harness.pushUser("u1", "Start working");
    harness.pushAssistant("a1", "Working on it");

    const annotateCmd = harness.commands.get("annotate");
    assert.ok(annotateCmd);
    await annotateCmd("", harness.ctx);

    assert.equal(harness.appended.length, 1);
    assert.equal((harness.appended[0].data as RememberAnnotationV1).coverage_end_id, "a1");

    // Add more turns and start a second annotation, then fire session_tree mid-flight
    harness.pushUser("u2", "Actually, pivot to the second approach");
    harness.pushAssistant("a2", "Pivoting now");

    const secondRun = annotateCmd("", harness.ctx);
    await new Promise((resolve) => setTimeout(resolve, 10));

    for (const h of harness.handlers.get("session_tree") ?? []) h({}, harness.ctx);
    resolvePending?.(
      fakeAssistantMessage(
        JSON.stringify({
          topics: ["stale"],
          decisions: [],
          pitfalls: [],
          invariants: [],
          dead_ends: [],
          key_files: [],
          rolling_state: {
            goal: "Should not append",
            completed: [],
            in_progress: [],
            open_issues: [],
            next_step: "",
          },
        }),
      ),
    );
    await secondRun;

    // Must not have appended the aborted/cross-branch annotation
    assert.equal(harness.appended.length, 1);
  });

  it("inherits parentSession annotation on session_start and responds to pi-ledger:flush", async () => {
    const parentJsonl = [
      JSON.stringify({ type: "session", version: 3, id: "s1", timestamp: "2026-12-01T10:00:00Z", cwd: "/repo" }),
      JSON.stringify({
        type: "custom",
        id: "p-ann-1",
        parentId: null,
        timestamp: "2026-12-01T10:05:00Z",
        customType: ANNOTATION_CUSTOM_TYPE,
        data: {
          schema_version: 1,
          coverage_start_id: null,
          coverage_end_id: "p-e2",
          git_head: "abc1234",
          dirty_files: [],
          producer_model: "deepseek/deepseek-v4.1-flash",
          topics: ["lineage"],
          decisions: [
            { id: "D1", statement: "Keep remember stateless", status: "active", paths: ["src/index.ts"] },
          ],
          pitfalls: [],
          invariants: ["Never write sidecar DBs"],
          dead_ends: [],
          key_files: [{ path: "src/index.ts", role: "target" }],
          rolling_state: {
            goal: "Ship fork lineage",
            completed: ["S1 done"],
            in_progress: ["S2 start"],
            open_issues: [],
            next_step: "Continue in S2",
          },
        },
      }),
    ].join("\n");

    const harness = createHarness({ parentSession: "/sessions/s1.jsonl" });
    let capturedPrompt = "";

    const ext = createLedgerExtension({
      loadConfig: async () => defaultConfig(),
      gitRunner: async () => "",
      lineageReader: {
        async readText(filePath: string) {
          assert.equal(filePath, "/sessions/s1.jsonl");
          return parentJsonl;
        },
      },
      createCompletion: () => ({
        async complete(_model, context) {
          const firstMsg = context.messages[0];
          capturedPrompt = typeof firstMsg.content === "string" ? firstMsg.content : "";
          return fakeAssistantMessage(
            JSON.stringify({
              topics: ["flush"],
              decisions: [
                { id: "D2", statement: "Add flush event listener", status: "active", paths: ["src/index.ts"] },
              ],
              pitfalls: [],
              invariants: [],
              dead_ends: [],
              key_files: [],
              rolling_state: {
                goal: "Ship fork lineage",
                completed: ["S1 done", "Flush added"],
                in_progress: [],
                open_issues: [],
                next_step: "Done",
              },
            }),
          );
        },
      }),
    });

    ext(harness.pi);
    for (const h of harness.handlers.get("session_start") ?? []) h({}, harness.ctx);
    harness.pushUser("u1", "Continue work in forked session S2");
    harness.pushAssistant("a1", "Added flush handler.");

    const flushResult = await new Promise<unknown>((resolve) => {
      harness.pi.events.emit("pi-ledger:flush", { leafId: "a1", timeoutMs: 2000, resolve });
    });

    assert.equal((flushResult as { status: string }).status, "appended");
    assert.match(capturedPrompt, /Keep remember stateless/);
    assert.equal(harness.appended.length, 1);
    const merged = harness.appended[0].data as RememberAnnotationV1;
    // Inherited D1 preserved verbatim + new D2 merged!
    assert.deepEqual(merged.decisions.map((d) => d.id), ["D1", "D2"]);
    assert.deepEqual(merged.invariants, ["Never write sidecar DBs"]);
    assert.ok(harness.emittedEvents.some((e) => e.channel === "pi-ledger:flushed"));
  });

  it("remember_plugin.py reduces lineage annotations into tables, leads, and checkpoint_hints", () => {
    const repoDir = dirname(dirname(fileURLToPath(import.meta.url)));
    const pluginPath = join(repoDir, "remember_plugin.py");
    const req = {
      schema_version: 1,
      repo: { root: "/repo", head: "deadbeef" },
      parent_sessions: { s2: "s1" },
      entries: [
        {
          recording_id: "/sessions/s1.jsonl",
          session: "s1",
          entry_id: "c1",
          parent_id: "m1",
          lane: "main",
          order: 5,
          timestamp: "2026-12-01T10:05:00Z",
          custom_type: ANNOTATION_CUSTOM_TYPE,
          cite: "s1@5#aaaa",
          payload: {
            schema_version: 1,
            coverage_start_id: null,
            coverage_end_id: "m1",
            git_head: "aaaa111",
            dirty_files: [],
            producer_model: "deepseek/deepseek-v4.1-flash",
            topics: ["ledger"],
            decisions: [{ id: "D1", statement: "Initial choice", status: "active", paths: ["src/a.ts"] }],
            pitfalls: [{ statement: "Watch out for latch bug", paths: ["src/triggers.ts"] }],
            invariants: ["Zero core coupling"],
            dead_ends: [],
            key_files: [{ path: "src/triggers.ts", role: "target" }],
            rolling_state: { goal: "G1", completed: [], in_progress: ["step1"], open_issues: [], next_step: "step2" },
          },
        },
        {
          recording_id: "/sessions/s2.jsonl",
          session: "s2",
          entry_id: "c2",
          parent_id: "m2",
          lane: "main",
          order: 3,
          timestamp: "2026-12-01T11:00:00Z",
          custom_type: ANNOTATION_CUSTOM_TYPE,
          cite: "s2@3#bbbb",
          payload: {
            schema_version: 1,
            coverage_start_id: null,
            coverage_end_id: "m2",
            git_head: "bbbb222",
            dirty_files: [],
            producer_model: "deepseek/deepseek-v4.1-flash",
            topics: ["plugin"],
            decisions: [
              { id: "D2", statement: "Better choice", status: "active", supersedes: "D1", paths: ["src/b.ts"] },
            ],
            pitfalls: [],
            invariants: [],
            dead_ends: [],
            key_files: [{ path: "src/b.ts", role: "dependency" }],
            rolling_state: { goal: "G2", completed: ["step1"], in_progress: [], open_issues: [], next_step: "verify" },
          },
        },
      ],
    };

    const stdout = execFileSync("python3", [pluginPath], {
      input: JSON.stringify(req),
      encoding: "utf8",
    });
    const out = JSON.parse(stdout);
    assert.equal(out.schema_version, 1);
    assert.equal(out.tables.ledger_deltas.rows.length, 2);
    const d1 = out.tables.ledger_items.rows.find((r: { id: string }) => r.id === "D1");
    const d2 = out.tables.ledger_items.rows.find((r: { id: string }) => r.id === "D2");
    assert.equal(d1.status, "superseded");
    assert.equal(d2.status, "active");
    assert.ok(out.checkpoint_hints.files.includes("src/triggers.ts"));
    assert.ok(out.checkpoint_hints.files.includes("src/b.ts"));
    assert.equal(out.checkpoint_hints.verified_pitfalls.length, 1);
  });
});
```

## `test/schema.test.ts`

````typescript
import assert from "node:assert/strict";
import { describe, it } from "node:test";
import type { SessionEntry } from "@earendil-works/pi-coding-agent";
import { parsePorcelainDirtyFiles, probeGitState } from "../src/git.ts";
import { sanitizeForContext } from "../src/normalize.ts";
import {
  ANNOTATION_CUSTOM_TYPE,
  ANNOTATION_SCHEMA_VERSION,
  extractLlmFields,
  findLatestAnnotation,
  isRememberAnnotationV1,
  mergeAnnotationFields,
  parseLlmAnnotationOutput,
  type RememberAnnotationV1,
} from "../src/schema.ts";

function sampleAnnotation(overrides: Partial<RememberAnnotationV1> = {}): RememberAnnotationV1 {
  return {
    schema_version: ANNOTATION_SCHEMA_VERSION,
    coverage_start_id: null,
    coverage_end_id: "entry-10",
    git_head: "abc1234",
    dirty_files: ["src/index.ts"],
    producer_model: "deepseek/deepseek-v4.1-flash",
    topics: ["pi-ledger", "delta-annotator"],
    decisions: [
      {
        id: "D1",
        statement: "Use pi.appendEntry for remember.annotation.v1",
        status: "active",
        paths: ["src/index.ts"],
      },
    ],
    pitfalls: [{ statement: "Strip thinking blocks on signed providers", paths: ["src/distill.ts"] }],
    invariants: ["Never write sidecar files into the analyzed repo"],
    dead_ends: [{ approach: "60-round builder loop", reason: "Too slow for incremental annotations" }],
    key_files: [{ path: "src/index.ts", role: "target" }],
    rolling_state: {
      goal: "Implement pi-ledger extension",
      completed: ["Schema defined"],
      in_progress: ["Writing tests"],
      open_issues: [],
      next_step: "Run npm run check",
    },
    ...overrides,
  };
}

describe("schema & validation", () => {
  it("validates well-formed RememberAnnotationV1 and rejects malformed entries", () => {
    const valid = sampleAnnotation();
    assert.equal(isRememberAnnotationV1(valid), true);
    assert.equal(isRememberAnnotationV1({ ...valid, schema_version: 2 }), false);
    assert.equal(isRememberAnnotationV1({ ...valid, coverage_end_id: "" }), false);
    assert.equal(
      isRememberAnnotationV1({
        ...valid,
        decisions: [{ id: "D1", statement: "x", status: "bogus", paths: [] }],
      }),
      false,
    );
    assert.equal(
      isRememberAnnotationV1({
        ...valid,
        key_files: [{ path: "a.ts", role: "invalid" }],
      }),
      false,
    );
  });

  it("parses raw JSON, fenced JSON, and normalizes fields safely", () => {
    const fenced = [
      "Here is the annotation:",
      "```json",
      JSON.stringify({
        topics: ["Pi-SDK", "pi-sdk", "  Queue-Bug  "],
        decisions: [
          { id: "D1", statement: "Old choice", status: "SUPERSEDED", paths: ["./src/a.ts"] },
          {
            id: "D2",
            statement: "New choice",
            status: "active",
            supersedes: "D1",
            paths: ["src/a.ts", "src/a.ts"],
          },
        ],
        pitfalls: [{ statement: "Watch out", paths: ["./src/b.ts"] }],
        invariants: ["Keep repo clean"],
        dead_ends: [{ approach: "Sidecar DB", reason: "Breaks stateless remember" }],
        key_files: [
          { path: "./src/a.ts", role: "target" },
          { path: "src/a.ts", role: "test" },
        ],
        rolling_state: {
          goal: "Finish Project 1",
          completed: ["Step 1"],
          in_progress: ["Step 2"],
          open_issues: [],
          next_step: "Verify tests",
        },
      }),
      "```",
    ].join("\n");

    const parsed = parseLlmAnnotationOutput(fenced);
    assert.deepEqual(parsed.topics, ["pi-sdk", "queue-bug"]);
    assert.equal(parsed.decisions.length, 2);
    assert.equal(parsed.decisions[0].status, "superseded");
    assert.deepEqual(parsed.decisions[0].paths, ["src/a.ts"]);
    assert.equal(parsed.decisions[1].supersedes, "D1");
    assert.deepEqual(parsed.decisions[1].paths, ["src/a.ts"]);
    assert.deepEqual(parsed.key_files, [{ path: "src/a.ts", role: "target" }]);
    assert.equal(parsed.rolling_state.goal, "Finish Project 1");
  });

  it("findLatestAnnotation skips corrupt newer entries and returns newest valid", () => {
    const older = sampleAnnotation({ coverage_end_id: "e-5" });
    const branch: SessionEntry[] = [
      {
        type: "custom",
        id: "c-1",
        parentId: null,
        timestamp: "2026-12-03T10:00:00Z",
        customType: ANNOTATION_CUSTOM_TYPE,
        data: older,
      },
      {
        type: "custom",
        id: "c-2",
        parentId: "c-1",
        timestamp: "2026-12-03T10:05:00Z",
        customType: ANNOTATION_CUSTOM_TYPE,
        data: { schema_version: 1, broken: true },
      },
    ];

    const latest = findLatestAnnotation(branch);
    assert.ok(latest);
    assert.equal(latest.entryId, "c-1");
    assert.equal(latest.data.coverage_end_id, "e-5");
  });

  it("mergeAnnotationFields preserves prior verbatim items and applies supersedes transitions", () => {
    const prev = extractLlmFields(sampleAnnotation());
    const merged = mergeAnnotationFields(prev, {
      topics: ["new-topic"],
      decisions: [
        {
          id: "D2",
          statement: "Emit delta-only items and merge deterministically",
          status: "active",
          supersedes: "D1",
          paths: ["src/schema.ts"],
        },
      ],
      pitfalls: [{ statement: "Reset sawFailure on passing test", paths: ["src/triggers.ts"] }],
      invariants: ["Walk parentSession on session_start"],
      dead_ends: [],
      key_files: [{ path: "src/schema.ts", role: "target" }],
      rolling_state: {
        goal: "Harden pi-ledger",
        completed: ["Schema defined", "Merge added"],
        in_progress: [],
        open_issues: [],
        next_step: "Run tests",
      },
    });

    assert.equal(merged.decisions.length, 2);
    assert.equal(merged.decisions[0].id, "D1");
    assert.equal(merged.decisions[0].statement, prev.decisions[0].statement);
    assert.equal(merged.decisions[0].status, "superseded");
    assert.equal(merged.decisions[1].id, "D2");
    assert.equal(merged.decisions[1].status, "active");
    assert.equal(merged.invariants.length, 2);
    assert.equal(merged.invariants[0], prev.invariants[0]);
    assert.equal(merged.pitfalls.length, 2);
    assert.equal(merged.key_files.length, 2);
  });
});

describe("git probe & sanitizer", () => {
  it("parses git status --porcelain including renames and quoted paths", () => {
    const out = [
      " M src/index.ts",
      "?? test/new file.ts",
      "R  src/old.ts -> src/new.ts",
      ' M "docs/quoted path.md"',
    ].join("\n");
    assert.deepEqual(parsePorcelainDirtyFiles(out), [
      "src/index.ts",
      "test/new file.ts",
      "src/new.ts",
      "docs/quoted path.md",
    ]);
  });

  it("probeGitState returns null/empty gracefully when git fails", async () => {
    const state = await probeGitState("/tmp", async () => {
      throw new Error("not a git repo");
    });
    assert.deepEqual(state, { git_head: null, dirty_files: [] });
  });

  it("sanitizeForContext redacts secrets and normalizes cwd", () => {
    const raw =
      "Read /home/user/repo/src/app.ts with OPENAI_API_KEY=sk-1234567890abcdef1234567890";
    const clean = sanitizeForContext(raw, "/home/user/repo");
    assert.equal(clean, "Read ./src/app.ts with OPENAI_API_KEY=[REDACTED]");
  });
});
````

