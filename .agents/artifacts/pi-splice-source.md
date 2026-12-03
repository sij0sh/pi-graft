# pi-splice extension - source bundle

- generated: 2026-12-03T20:47:56+00:00
- commit: none (not a git repository)
- local changes: none
- files: 17
- total: 3,133 lines / 112,738 bytes
- scope: extension package only (no node_modules, no package-lock, no design notes)

## contents

| file | lines | bytes | sha256 |
| --- | ---: | ---: | --- |
| [package.json](#packagejson) | 40 | 938 | `083f2b99c7cd8962` |
| [tsconfig.json](#tsconfigjson) | 14 | 331 | `1c30fe833242ffc0` |
| [README.md](#readmemd) | 71 | 3,541 | `4d38bd0e51f0fbeb` |
| [src/assemble.ts](#srcassemblets) | 307 | 10,264 | `c8e9060220cc339f` |
| [src/config.ts](#srcconfigts) | 249 | 9,257 | `fea1f3fecd0694e7` |
| [src/guards.ts](#srcguardsts) | 76 | 2,392 | `69fa7ffd9d68ff27` |
| [src/index.ts](#srcindexts) | 314 | 11,597 | `84a75f6dd2ca19eb` |
| [src/ledger-reduce.ts](#srcledger-reducets) | 319 | 10,233 | `d335946bb0751812` |
| [src/lineage.ts](#srclineagets) | 567 | 20,609 | `f142e8f86e5fdf62` |
| [src/normalize.ts](#srcnormalizets) | 72 | 3,110 | `704d8a1b0221bbf4` |
| [src/remember.ts](#srcrememberts) | 72 | 2,237 | `0e813358e0d95654` |
| [src/switch.ts](#srcswitchts) | 66 | 2,148 | `3ef29558bdc83186` |
| [test/assemble.test.ts](#testassembletestts) | 179 | 7,440 | `6136ece3ed019985` |
| [test/extension.test.ts](#testextensiontestts) | 226 | 8,334 | `450c538f9651e6ae` |
| [test/guards.test.ts](#testguardstestts) | 81 | 2,663 | `0de6159a98d6bf78` |
| [test/ledger-reduce.test.ts](#testledger-reducetestts) | 186 | 7,246 | `99dfc895e048fff4` |
| [test/lineage.test.ts](#testlineagetestts) | 294 | 10,398 | `3aa26d2fbc0a544e` |

## `package.json`

```json
{
  "name": "pi-splice",
  "version": "0.1.0",
  "type": "module",
  "description": "Layer-3 fork-compactor Pi extension: compiles a fresh Pi session via retcon from session lineage and switches Pi onto it",
  "keywords": [
    "pi-package"
  ],
  "license": "MIT",
  "engines": {
    "node": ">=22.19"
  },
  "files": [
    "src",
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
  "dependencies": {
    "retcon": "file:../../retcon"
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

## `README.md`

````markdown
# pi-splice

Layer-3 fork-compactor Pi extension. Instead of mutating the live context
mid-turn, pi-splice compiles a clean forked Pi session through
[`retcon`](https://github.com/) `compileSession()` and switches Pi onto it —
retiring `pi-shadow-compact`'s swap machinery without rebuilding it.

It holds **no database** and never imports `pi-ledger` runtime code. State
flows through Pi's native append-only JSONL:

```text
Active Pi Session (append-only JSONL)
   │──[pi-ledger annotates]──▶ remember.annotation.v1 entries (invisible to model)
   │──[read-only scan]───────▶ pi-splice: lineage walk S1..Sn + fold deltas
   │──[compile]──────────────▶ retcon.compileSession() -> fork JSONL + verbatim tail splice
   └─────────────────────────▶ switchSession(fork) — old session kept as durable history
```

## Install

This package is consumed from source by Pi (`"pi.extensions": ["./src/index.ts"]`).
It depends on `retcon` via `file:../../retcon`; run `npm install` once.

Zero hard dependency on `pi-ledger`: when `remember.annotation.v1` entries
exist on the lineage they drive goal/decisions/pitfalls/key-files; when they
don't (or `remember` is absent), the fork compiles cleanly from `git` state +
the verbatim tail alone.

## Triggers

| Trigger | Event | Gate |
| --- | --- | --- |
| Manual | `/splice [hint]` (alias `/fork-compact [hint]`) | Always; optional `--no-tail` not needed — tail is verbatim |
| Idle / session end | `agent_settled` / `session_shutdown` | `percent >= 20%` and `>= 2` rounds since fork |
| Mid-session | `turn_end` | `percent >= 70%`, `>= 2` rounds since fork, all tool calls resolved |

Anti-loop / fail-closed guards (see `src/guards.ts`):

- **Fresh-fork immunity** — a new fork starts at `newRoundsSinceFork = 0`.
- **Net-shrinkage gate** — fork must shrink context below `0.85×`; otherwise
  the candidate is deleted and auto-triggers suppress until `+8000` tokens.
- **Single-flight + staleness lock** — concurrent splices rejected; the branch
  leaf must be unchanged before switching.
- **Per-leaf backoff** — a failed leaf never retries on automatic triggers.
- **Fail-closed fallback** — any error leaves the session untouched for Pi's
  native compaction. Shutdown writes the fork to disk without switching.

## Thinking safety

Verbatim tail turns keep their original `thinking` blocks only on
plaintext-inject dialects (DeepSeek/Qwen/local). Signed-boundary dialects
(Claude/Gemini/Responses) and `thinking: off` strip all thinking blocks and
re-close the final assistant turn with `stopReason: "stop"`, since a rewritten
prefix invalidates signed thought signatures.

## Layout

- `src/config.ts` — thresholds (`~/.pi/agent/pi-splice.json`, `.pi/pi-splice.json`, `PI_SPLICE_*` env)
- `src/lineage.ts` — `header.parentSession` walk, active-branch ancestry, tail extraction with pair guards
- `src/ledger-reduce.ts` — delta fold; superseded/rejected decisions excluded; dormant reactivation
- `src/remember.ts` — bounded, fail-open `remember checkpoint --include-current` bridge
- `src/assemble.ts` — `CuratedCheckpoint` v2 (plain style) + `compileSession` + local splice
- `src/switch.ts` — capability-checked session-switch adapter
- `src/guards.ts` — pure trigger/shrinkage decisions (unit-covered)
- `src/index.ts` — extension entrypoint, 3-trigger state machine

## Checks

```sh
npm run check   # tsc --noEmit + node --test
```
````

## `src/assemble.ts`

```typescript
import { execFileSync } from "node:child_process";
import { copyFileSync, mkdirSync, mkdtempSync, renameSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { randomUUID } from "node:crypto";
import {
  compileSession,
  gitState,
  resolveDialect,
  type CuratedCheckpoint,
  type Msg,
  type ThinkingLevel as RetconThinking,
} from "retcon";
import type { SessionEntry } from "@earendil-works/pi-coding-agent";
import { extractTailMessages, loadLineageLedger } from "./lineage.ts";
import { reduceLedger, selectForFork, type ReducedItem } from "./ledger-reduce.ts";
import { sanitizeForContext } from "./normalize.ts";
import { queryRememberCheckpoint } from "./remember.ts";

/**
 * Compiler assembly: whole-lineage ledger + `remember` enrichment + live
 * tail -> a single `retcon.compileSession({ tail, tailPrune, maxTailTokens,
 * includeGitDiff, parentSession })` call, moved atomically into `sessionDir`.
 */

export interface SpliceBuildInput {
  cwd: string;
  sessionFile: string | undefined;
  sessionDir: string;
  branch: SessionEntry[];
  provider: string;
  model: string;
  /** Pi thinking level; mapped onto retcon's narrower scale. */
  thinking: string;
  tailRounds: number;
  userHint?: string;
  rememberScript?: string;
  rememberTimeoutMs?: number;
  maxTailTokens?: number;
  maxLineageDepth?: number;
}

export interface SpliceBuildResult {
  /** Final fork path inside the Pi session dir, ready to switch onto. */
  fork: string;
  approxTokens: number;
  messageCount: number;
  files: string[];
  gitRepo: boolean;
  tailAppended: number;
  thinkingStripped: boolean;
}

function isRecordBlock(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === "object" && !Array.isArray(value);
}

/** Pi's 7-step scale onto retcon's 4-step scale (AB1: never force `off`). */
export function mapThinkingLevel(level: string | undefined): RetconThinking {
  switch ((level ?? "").trim().toLowerCase()) {
    case "off":
      return "off";
    case "medium":
    case "high":
    case "xhigh":
      return "high";
    case "max":
      return "max";
    default:
      return "low";
  }
}

function roleRank(role: string): number {
  switch (role) {
    case "target":
      return 0;
    case "dependency":
      return 1;
    case "test":
      return 2;
    case "reference":
      return 3;
    default:
      return 4;
  }
}

/** Best-effort dirty file list; never throws (non-git cwd -> []). */
export function listDirtyFiles(cwd: string): string[] {
  let stdout: string;
  try {
    stdout = execFileSync("git", ["status", "--porcelain"], {
      cwd,
      encoding: "utf8",
      stdio: ["ignore", "pipe", "ignore"],
    });
  } catch {
    return [];
  }
  const seen = new Set<string>();
  const files: string[] = [];
  for (const rawLine of stdout.split(/\r?\n/)) {
    if (rawLine.length < 4) continue;
    let part = rawLine.slice(3).trim();
    if (!part) continue;
    const arrow = part.indexOf(" -> ");
    if (arrow !== -1) part = part.slice(arrow + 4).trim();
    if (part.startsWith('"') && part.endsWith('"') && part.length >= 2) part = part.slice(1, -1);
    if (!part || seen.has(part)) continue;
    seen.add(part);
    files.push(part);
    if (files.length >= 100) break;
  }
  return files;
}

function firstUserGoal(branch: readonly SessionEntry[], cwd: string): string {
  for (const entry of branch) {
    if (entry.type !== "message") continue;
    const msg = entry.message as unknown as Record<string, unknown>;
    if (msg.role !== "user") continue;
    const content = msg.content;
    let text = "";
    if (typeof content === "string") text = content;
    else if (Array.isArray(content)) {
      text = content
        .filter((b): b is Record<string, unknown> => isRecordBlock(b) && b.type === "text" && typeof b.text === "string")
        .map((b) => b.text as string)
        .join("\n");
    }
    const clean = sanitizeForContext(text.trim(), cwd);
    if (clean) return clean.length > 500 ? `${clean.slice(0, 497).trimEnd()}…` : clean;
  }
  return "";
}

/** Plain-style Turn 1 (AB1 findings: plain/low beats heavy contract headers). */
export function buildGoalBlock(
  goal: string,
  rolling: { in_progress: string[]; next_step: string } | null,
  active: ReducedItem[],
  reactivated: ReducedItem[],
  userHint?: string,
): string {
  const parts: string[] = [goal];
  if (rolling && rolling.in_progress.length > 0) {
    parts.push(`In progress on disk:\n${rolling.in_progress.map((x) => `- ${x}`).join("\n")}`);
  }
  const decisions = active.filter((i) => i.kind === "decision");
  if (decisions.length > 0) {
    parts.push(`Settled decisions:\n${decisions.map((d) => `- ${d.text}`).join("\n")}`);
  }
  const deadEnds = [...active, ...reactivated].filter((i) => i.kind === "dead_end");
  if (deadEnds.length > 0) {
    parts.push(
      `Abandoned approaches (do not repeat):\n${deadEnds.map((x) => `- ${x.text}${x.reason ? ` (${x.reason})` : ""}`).join("\n")}`,
    );
  }
  if (rolling?.next_step) parts.push(`Next step: ${rolling.next_step}`);
  if (userHint?.trim()) parts.push(`Additional focus: ${userHint.trim()}`);
  return parts.join("\n\n");
}

function forkFileName(): string {
  const ts = new Date().toISOString().replace(/[:.]/g, "-");
  return `${ts}_${randomUUID()}.jsonl`;
}

/** Moves `src` into `dest` atomically on the destination filesystem (handles cross-device EXDEV). */
function moveFileAtomic(src: string, dest: string): void {
  try {
    renameSync(src, dest);
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code !== "EXDEV") throw err;
    const staging = `${dest}.tmp-${randomUUID()}`;
    try {
      copyFileSync(src, staging);
      renameSync(staging, dest);
    } catch (copyErr) {
      rmSync(staging, { force: true });
      throw copyErr;
    }
    rmSync(src, { force: true });
  }
}

export async function compileSplicedFork(input: SpliceBuildInput): Promise<SpliceBuildResult> {
  const thinking = mapThinkingLevel(input.thinking);
  const loaded = loadLineageLedger(input.sessionFile, input.branch, {
    maxLineageDepth: input.maxLineageDepth ?? 16,
  });
  const ledger = reduceLedger(loaded.deltas);

  const extractedTail = extractTailMessages(input.branch, input.tailRounds);
  const tailMessages = extractedTail.entries.map((e) => e.message as unknown as Msg);

  const repo = gitState(input.cwd);
  const dirtyPaths = repo.repo ? listDirtyFiles(input.cwd) : [];
  const workingPaths = new Set<string>([
    ...dirtyPaths,
    ...extractedTail.touchedPaths,
    ...ledger.keyFiles.keys(),
  ]);
  const recentTopics = new Set(ledger.topics.slice(0, 6));
  const { active, reactivated } = selectForFork(ledger, workingPaths, recentTopics, 4);

  const rawGoal =
    (ledger.rollingState?.goal.trim() ? ledger.rollingState.goal : "") ||
    firstUserGoal(input.branch, input.cwd) ||
    (input.userHint?.trim() ? input.userHint.trim() : "") ||
    "Continue current session work.";

  const rem = input.rememberScript
    ? await queryRememberCheckpoint({
        cwd: input.cwd,
        goal: rawGoal,
        paths: [...workingPaths],
        script: input.rememberScript,
        timeoutMs: input.rememberTimeoutMs ?? 8_000,
      })
    : undefined;

  const files = Array.from(
    new Set([
      ...dirtyPaths,
      ...[...ledger.keyFiles.entries()]
        .sort((a, b) => roleRank(a[1].role) - roleRank(b[1].role) || a[0].localeCompare(b[0]))
        .map(([p]) => p),
      ...(rem?.files ?? []),
    ]),
  ).slice(0, 16);

  const verifiedInvariants = [
    ...active.filter((i) => i.kind === "invariant").map((i) => i.text),
    ...reactivated.filter((i) => i.kind === "invariant").map((i) => i.text),
  ];
  const verifiedPitfalls = [
    ...active.filter((i) => i.kind === "pitfall").map((i) => i.text),
    ...reactivated.filter((i) => i.kind === "pitfall").map((i) => i.text),
    ...(rem?.verifiedPitfalls ?? []),
  ];

  const dialect = resolveDialect({ provider: input.provider, model: input.model, thinking });
  const checkpoint: CuratedCheckpoint = {
    schema_version: 2,
    ...(repo.repo
      ? { repo: { root: input.cwd, head: repo.head, branch: repo.branch, dirty: repo.dirty } }
      : {}),
    task: {
      goal: buildGoalBlock(rawGoal, ledger.rollingState, active, reactivated, input.userHint),
    },
    recommended_thinking: thinking,
    files,
    ...(verifiedInvariants.length > 0 ? { verified_invariants: verifiedInvariants.slice(0, 8) } : {}),
    ...(verifiedPitfalls.length > 0 ? { verified_pitfalls: verifiedPitfalls.slice(0, 6) } : {}),
    closing_anchor: {
      ...(dialect.kind === "plaintext_inject" && extractedTail.finalThinking
        ? { think: extractedTail.finalThinking }
        : {}),
      say:
        `Context refreshed from session lineage.\n` +
        `- Branch: ${repo.repo ? `${repo.branch} @ ${repo.head.slice(0, 10)}${repo.dirty ? " (dirty)" : ""}` : "non-git"}\n` +
        `- Next: ${ledger.rollingState?.next_step?.trim() || "continue current task"}`,
    },
    options: { maxReadBytes: 48_000, prompt_style: "plain" },
  };

  const tmpRoot = mkdtempSync(join(tmpdir(), "pi-splice-"));
  try {
    const compiled = await compileSession({
      cwd: input.cwd,
      checkpoint,
      outDir: tmpRoot,
      format: "file",
      tail: tailMessages,
      tailPrune: true,
      maxTailTokens: input.maxTailTokens ?? 16_000,
      includeGitDiff: repo.dirty,
      parentSession: input.sessionFile,
      target: {
        harness: "pi",
        provider: input.provider,
        model: input.model,
        thinking,
        dialect: dialect.name,
      },
    });
    if (!compiled.fork) throw new Error("retcon did not emit a fork file");

    mkdirSync(input.sessionDir, { recursive: true });
    const dest = join(input.sessionDir, forkFileName());
    moveFileAtomic(compiled.fork, dest);

    return {
      fork: dest,
      approxTokens: compiled.approxTokens,
      messageCount: compiled.messageCount,
      files: compiled.files,
      gitRepo: compiled.gitRepo,
      tailAppended: compiled.tailMessages,
      thinkingStripped: dialect.kind !== "plaintext_inject",
    };
  } finally {
    rmSync(tmpRoot, { recursive: true, force: true });
  }
}
```

## `src/config.ts`

```typescript
import { readFile } from "node:fs/promises";
import { join } from "node:path";
import {
  CONFIG_DIR_NAME,
  getAgentDir,
  type ExtensionContext,
} from "@earendil-works/pi-coding-agent";

export interface SpliceConfig {
  enabled: boolean;
  /** Idle/session-end threshold, percent of context window. */
  idleThresholdPercent: number;
  /** Mid-session threshold, percent of context window. */
  midSessionThresholdPercent: number;
  /** Fresh-fork immunity: real assistant/tool rounds required before auto-triggers fire. */
  minRoundsSinceFork: number;
  /** Compiled fork must shrink context below this ratio of current tokens. */
  shrinkageRatio: number;
  /** Skip auto-triggers until usage climbs past suppression point + this many tokens. */
  suppressedBypassTokens: number;
  /** Verbatim splice tail size (complete rounds) for idle/shutdown forks. */
  idleTailRounds: number;
  /** Verbatim splice tail size (complete rounds) for mid-session forks. */
  midSessionTailRounds: number;
  /** Upper bound on spliced tail tokens; tail rounds shrink to fit. */
  maxTailTokens: number;
  /** Cap on parentSession ancestry walk (S1..Sn). */
  maxLineageDepth: number;
  /** Pre-fork pi-ledger flush budget in ms (skipped on shutdown). */
  ledgerFlushTimeoutMs: number;
  /** Emit a best-effort pi-ledger flush before compiling (except shutdown). */
  flushLedgerBeforeSplice: boolean;
  /** Optional path to a `remember` script for static graph impact + verified pitfalls. */
  rememberScript?: string;
  /** Bounded `remember checkpoint` budget in ms; failures fall open. */
  rememberTimeoutMs: number;
  defaultProvider: string;
  defaultModel: string;
  /** Fallback session dir when the manager exposes no session file (tests). */
  fallbackSessionDir?: string;
}

export function defaultConfig(): SpliceConfig {
  return {
    enabled: true,
    idleThresholdPercent: 20,
    midSessionThresholdPercent: 70,
    minRoundsSinceFork: 2,
    shrinkageRatio: 0.85,
    suppressedBypassTokens: 8_000,
    idleTailRounds: 4,
    midSessionTailRounds: 4,
    maxTailTokens: 16_000,
    maxLineageDepth: 16,
    ledgerFlushTimeoutMs: 8_000,
    flushLedgerBeforeSplice: true,
    rememberScript: undefined,
    rememberTimeoutMs: 8_000,
    defaultProvider: "commandcode",
    defaultModel: "deepseek/deepseek-v4.1-flash",
    fallbackSessionDir: undefined,
  };
}

function parsePositiveInt(value: unknown, label: string): number {
  if (typeof value !== "number" || !Number.isInteger(value) || value <= 0) {
    throw new Error(`${label} must be a positive integer`);
  }
  return value;
}

function parsePercent(value: unknown, label: string): number {
  if (typeof value !== "number" || !Number.isFinite(value) || value <= 0 || value > 100) {
    throw new Error(`${label} must be a number in (0, 100]`);
  }
  return value;
}

function parseRatio(value: unknown, label: string): number {
  if (typeof value !== "number" || !Number.isFinite(value) || value <= 0 || value >= 1) {
    throw new Error(`${label} must be a number in (0, 1)`);
  }
  return value;
}

export function mergeConfig(
  base: SpliceConfig,
  raw: Record<string, unknown>,
  sourceLabel: string,
): SpliceConfig {
  const next: SpliceConfig = { ...base };
  const allowed = new Set([
    "enabled",
    "idleThresholdPercent",
    "midSessionThresholdPercent",
    "minRoundsSinceFork",
    "shrinkageRatio",
    "suppressedBypassTokens",
    "idleTailRounds",
    "midSessionTailRounds",
    "maxTailTokens",
    "maxLineageDepth",
    "ledgerFlushTimeoutMs",
    "flushLedgerBeforeSplice",
    "rememberScript",
    "rememberTimeoutMs",
    "defaultProvider",
    "defaultModel",
    "fallbackSessionDir",
  ]);
  for (const key of Object.keys(raw)) {
    if (!allowed.has(key)) {
      throw new Error(`${sourceLabel}: unknown setting "${key}"`);
    }
  }

  if (raw.enabled !== undefined) {
    if (typeof raw.enabled !== "boolean") throw new Error(`${sourceLabel}.enabled must be a boolean`);
    next.enabled = raw.enabled;
  }
  if (raw.idleThresholdPercent !== undefined) {
    next.idleThresholdPercent = parsePercent(raw.idleThresholdPercent, `${sourceLabel}.idleThresholdPercent`);
  }
  if (raw.midSessionThresholdPercent !== undefined) {
    next.midSessionThresholdPercent = parsePercent(
      raw.midSessionThresholdPercent,
      `${sourceLabel}.midSessionThresholdPercent`,
    );
  }
  if (raw.minRoundsSinceFork !== undefined) {
    next.minRoundsSinceFork = parsePositiveInt(raw.minRoundsSinceFork, `${sourceLabel}.minRoundsSinceFork`);
  }
  if (raw.shrinkageRatio !== undefined) {
    next.shrinkageRatio = parseRatio(raw.shrinkageRatio, `${sourceLabel}.shrinkageRatio`);
  }
  if (raw.suppressedBypassTokens !== undefined) {
    next.suppressedBypassTokens = parsePositiveInt(
      raw.suppressedBypassTokens,
      `${sourceLabel}.suppressedBypassTokens`,
    );
  }
  if (raw.idleTailRounds !== undefined) {
    next.idleTailRounds = parsePositiveInt(raw.idleTailRounds, `${sourceLabel}.idleTailRounds`);
  }
  if (raw.midSessionTailRounds !== undefined) {
    next.midSessionTailRounds = parsePositiveInt(raw.midSessionTailRounds, `${sourceLabel}.midSessionTailRounds`);
  }
  if (raw.maxTailTokens !== undefined) {
    next.maxTailTokens = parsePositiveInt(raw.maxTailTokens, `${sourceLabel}.maxTailTokens`);
  }
  if (raw.maxLineageDepth !== undefined) {
    next.maxLineageDepth = parsePositiveInt(raw.maxLineageDepth, `${sourceLabel}.maxLineageDepth`);
  }
  if (raw.ledgerFlushTimeoutMs !== undefined) {
    next.ledgerFlushTimeoutMs = parsePositiveInt(
      raw.ledgerFlushTimeoutMs,
      `${sourceLabel}.ledgerFlushTimeoutMs`,
    );
  }
  if (raw.flushLedgerBeforeSplice !== undefined) {
    if (typeof raw.flushLedgerBeforeSplice !== "boolean") {
      throw new Error(`${sourceLabel}.flushLedgerBeforeSplice must be a boolean`);
    }
    next.flushLedgerBeforeSplice = raw.flushLedgerBeforeSplice;
  }
  if (raw.rememberScript !== undefined) {
    if (typeof raw.rememberScript !== "string") {
      throw new Error(`${sourceLabel}.rememberScript must be a string path`);
    }
    next.rememberScript = raw.rememberScript.trim() || undefined;
  }
  if (raw.rememberTimeoutMs !== undefined) {
    next.rememberTimeoutMs = parsePositiveInt(raw.rememberTimeoutMs, `${sourceLabel}.rememberTimeoutMs`);
  }
  if (raw.defaultProvider !== undefined) {
    if (typeof raw.defaultProvider !== "string" || !raw.defaultProvider.trim()) {
      throw new Error(`${sourceLabel}.defaultProvider must be a non-empty string`);
    }
    next.defaultProvider = raw.defaultProvider.trim();
  }
  if (raw.defaultModel !== undefined) {
    if (typeof raw.defaultModel !== "string" || !raw.defaultModel.trim()) {
      throw new Error(`${sourceLabel}.defaultModel must be a non-empty string`);
    }
    next.defaultModel = raw.defaultModel.trim();
  }
  if (raw.fallbackSessionDir !== undefined) {
    if (typeof raw.fallbackSessionDir !== "string") {
      throw new Error(`${sourceLabel}.fallbackSessionDir must be a string path`);
    }
    next.fallbackSessionDir = raw.fallbackSessionDir.trim() || undefined;
  }
  return next;
}

function applyEnvOverrides(config: SpliceConfig, env: NodeJS.ProcessEnv = process.env): SpliceConfig {
  const next: SpliceConfig = { ...config };
  const enabledEnv = env.PI_SPLICE_ENABLED?.trim().toLowerCase();
  if (enabledEnv === "0" || enabledEnv === "false") next.enabled = false;
  else if (enabledEnv === "1" || enabledEnv === "true") next.enabled = true;

  const idle = env.PI_SPLICE_IDLE_THRESHOLD?.trim();
  if (idle && /^\d+(\.\d+)?$/.test(idle)) {
    const v = Number(idle);
    if (v > 0 && v <= 100) next.idleThresholdPercent = v;
  }
  const mid = env.PI_SPLICE_MID_THRESHOLD?.trim();
  if (mid && /^\d+(\.\d+)?$/.test(mid)) {
    const v = Number(mid);
    if (v > 0 && v <= 100) next.midSessionThresholdPercent = v;
  }
  const remember = env.PI_SPLICE_REMEMBER_SCRIPT?.trim();
  if (remember) next.rememberScript = remember;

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

/** Loads `~/.pi/agent/pi-splice.json`, then `.pi/pi-splice.json` (trusted projects), then env overrides. */
export async function loadConfig(
  ctx: Pick<ExtensionContext, "cwd" | "isProjectTrusted">,
): Promise<SpliceConfig> {
  let config = defaultConfig();
  const globalPath = join(getAgentDir(), "pi-splice.json");
  const globalRaw = await readOptionalJson(globalPath);
  if (globalRaw) config = mergeConfig(config, globalRaw, globalPath);

  if (ctx.isProjectTrusted()) {
    const projectPath = join(ctx.cwd, CONFIG_DIR_NAME, "pi-splice.json");
    const projectRaw = await readOptionalJson(projectPath);
    if (projectRaw) config = mergeConfig(config, projectRaw, projectPath);
  }

  return applyEnvOverrides(config);
}
```

## `src/guards.ts`

```typescript
/**
 * Pure, testable auto-trigger guards. All Pi SDK access stays in index.ts;
 * this module decides only, so the anti-loop state machine is unit-covered.
 */

export type TriggerKind = "manual" | "idle" | "shutdown" | "mid_session";

export interface TriggerThresholds {
  idleThresholdPercent: number;
  midSessionThresholdPercent: number;
  minRoundsSinceFork: number;
  shrinkageRatio: number;
  suppressedBypassTokens: number;
}

export interface TriggerSnapshot {
  percent: number | null;
  tokens: number | null;
  newRoundsSinceFork: number;
  suppressedUntilTokens?: number;
  leafId: string;
  failedAtLeafId?: string;
}

export interface TriggerDecision {
  fire: boolean;
  reason: string;
}

/** Pre-compile gates: fresh-fork immunity, per-leaf backoff, suppression window. */
export function checkPreconditions(
  kind: TriggerKind,
  snap: TriggerSnapshot,
  thresholds: TriggerThresholds,
): TriggerDecision {
  if (kind !== "manual" && snap.failedAtLeafId === snap.leafId) {
    return { fire: false, reason: "backoff_same_leaf" };
  }
  if (kind !== "manual" && snap.newRoundsSinceFork < thresholds.minRoundsSinceFork) {
    return { fire: false, reason: "fresh_fork_immunity" };
  }
  if (
    kind !== "manual" &&
    snap.suppressedUntilTokens !== undefined &&
    snap.tokens !== null &&
    snap.tokens < snap.suppressedUntilTokens
  ) {
    return { fire: false, reason: "suppressed_no_shrinkage" };
  }
  if (kind === "idle" || kind === "shutdown") {
    if (snap.percent === null || snap.percent < thresholds.idleThresholdPercent) {
      return { fire: false, reason: "below_idle_threshold" };
    }
  }
  if (kind === "mid_session") {
    if (snap.percent === null || snap.percent < thresholds.midSessionThresholdPercent) {
      return { fire: false, reason: "below_mid_session_threshold" };
    }
  }
  return { fire: true, reason: "gates_passed" };
}

/** Post-compile net-shrinkage gate: the fork must earn its switch. */
export function passesShrinkage(
  currentTokens: number | null,
  compiledTokens: number,
  ratio: number,
): boolean {
  if (currentTokens === null || currentTokens <= 0) return true;
  return compiledTokens < currentTokens * ratio;
}

/** Token floor that lifts a prior no-shrinkage suppression. */
export function nextSuppressionFloor(currentTokens: number, bypassTokens: number): number {
  return currentTokens + bypassTokens;
}
```

## `src/index.ts`

```typescript
import { dirname } from "node:path";
import { rmSync } from "node:fs";
import type {
  ExtensionAPI,
  ExtensionCommandContext,
  ExtensionContext,
} from "@earendil-works/pi-coding-agent";
import { compileSplicedFork } from "./assemble.ts";
import { loadConfig, type SpliceConfig } from "./config.ts";
import { checkPreconditions, nextSuppressionFloor, passesShrinkage, type TriggerKind } from "./guards.ts";
import { hasUnresolvedToolCalls } from "./lineage.ts";
import { canDispatchCommand, canSwitchDirectly, isContextStale, switchToFork } from "./switch.ts";

export const FLUSH_EVENT = "pi-ledger:flush";

export type FlushStatus = "appended" | "up_to_date" | "skipped" | "failed";

export interface FlushRequest {
  /** Target leaf to annotate through (defaults to current branch leaf). */
  leafId?: string;
  /** Set to true synchronously by pi-ledger if a listener is attached; lets callers bail in 0ms when pi-ledger is absent. */
  handled?: boolean;
  /** Called by pi-ledger once the flush appends, skips (up-to-date), or fails. */
  done: (status: FlushStatus) => void;
}

export interface SpliceDependencies {
  loadConfig?: (ctx: ExtensionContext) => Promise<SpliceConfig>;
  compile?: typeof compileSplicedFork;
  switchToFork?: typeof switchToFork;
}

const NO_SHRINKAGE_NOTICE = "pi-splice: fork skipped (net shrinkage < 15%); continuing on current session";
const AUTO_DISPATCH_ARG = "--auto";

/**
 * Emits `pi-ledger:flush` with the `handled` handshake. Resolves in 0ms if no
 * listener sets `req.handled = true` synchronously; otherwise awaits `done`
 * capped at `timeoutMs`.
 */
export async function requestLedgerFlush(
  pi: ExtensionAPI,
  leafId: string,
  timeoutMs: number,
): Promise<FlushStatus | "unhandled"> {
  const events = (pi as unknown as { events?: { emit?: (channel: string, data: unknown) => void } }).events;
  if (!events?.emit) return "unhandled";
  let settled = false;
  let resolveFlush!: (status: FlushStatus | "unhandled") => void;
  const promise = new Promise<FlushStatus | "unhandled">((resolve) => {
    resolveFlush = resolve;
  });
  const req: FlushRequest = {
    leafId,
    handled: false,
    done: (status) => {
      if (settled) return;
      settled = true;
      resolveFlush(status);
    },
  };
  try {
    events.emit(FLUSH_EVENT, req);
  } catch {
    return "failed";
  }
  if (!req.handled) return "unhandled";
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([
      promise,
      new Promise<FlushStatus>((resolve) => {
        timer = setTimeout(() => {
          if (!settled) {
            settled = true;
            resolve("skipped");
          }
        }, Math.max(1, timeoutMs));
      }),
    ]);
  } finally {
    if (timer !== undefined) clearTimeout(timer);
  }
}

/**
 * Thin Layer-3 fork-compactor. Holds no database and never imports pi-ledger
 * runtime code: it reads `pi-ledger.delta.v1` (and legacy `remember.annotation.v1`)
 * entries off Pi's append-only session lineage, compiles a fresh session through
 * retcon, and switches Pi onto the fork.
 */
export function createSpliceExtension(deps: SpliceDependencies = {}) {
  const resolveConfig = deps.loadConfig ?? loadConfig;
  const compile = deps.compile ?? compileSplicedFork;
  const switchFork = deps.switchToFork ?? switchToFork;

  return function piSplice(pi: ExtensionAPI): void {
    let inFlight = false;
    let newRoundsSinceFork = 0;
    let suppressedUntilTokens: number | undefined;
    let failedAtLeafId: string | undefined;
    let shrinkageNotified = false;
    let pendingAutoSplice: { trigger: "idle" | "mid_session"; leafId: string } | undefined;

    const resetSessionCounters = (): void => {
      inFlight = false;
      newRoundsSinceFork = 0;
      suppressedUntilTokens = undefined;
      failedAtLeafId = undefined;
      shrinkageNotified = false;
      pendingAutoSplice = undefined;
    };

    const runSplice = async (
      ctx: ExtensionContext,
      trigger: TriggerKind,
      opts: { userHint?: string; cmdCtx?: ExtensionCommandContext } = {},
    ): Promise<boolean> => {
      if (inFlight) return false;
      if (isContextStale(ctx)) return false;
      const branch = ctx.sessionManager.getBranch();
      const leafId = ctx.sessionManager.getLeafId();
      if (!leafId || branch.length === 0) return false;

      let config: SpliceConfig;
      try {
        config = await resolveConfig(ctx);
      } catch {
        return false;
      }
      if (!config.enabled && trigger !== "manual") return false;

      const usage = ctx.getContextUsage();
      const decision = checkPreconditions(
        trigger,
        {
          percent: usage?.percent ?? null,
          tokens: usage?.tokens ?? null,
          newRoundsSinceFork,
          suppressedUntilTokens,
          leafId,
          failedAtLeafId,
        },
        {
          idleThresholdPercent: config.idleThresholdPercent,
          midSessionThresholdPercent: config.midSessionThresholdPercent,
          minRoundsSinceFork: config.minRoundsSinceFork,
          shrinkageRatio: config.shrinkageRatio,
          suppressedBypassTokens: config.suppressedBypassTokens,
        },
      );
      if (!decision.fire) return false;

      const switchCtx = opts.cmdCtx ?? (canSwitchDirectly(ctx) ? ctx : undefined);
      if (!switchCtx && trigger !== "shutdown") {
        // Automatic triggers run on ExtensionContext (no switchSession). On Pi 1.7.0+,
        // dispatch `/splice --auto` via sendUserMessage({ expandPromptTemplates: true })
        // so the command handler receives a real ExtensionCommandContext.
        if ((trigger === "idle" || trigger === "mid_session") && canDispatchCommand(pi)) {
          if (pendingAutoSplice?.leafId === leafId) return false;
          pendingAutoSplice = { trigger, leafId };
          try {
            pi.sendUserMessage(`/splice ${AUTO_DISPATCH_ARG}`, { expandPromptTemplates: true });
            return true;
          } catch {
            pendingAutoSplice = undefined;
            return false;
          }
        }
        return false;
      }

      const currentTokens = usage?.tokens ?? null;
      const sessionFile = ctx.sessionManager.getSessionFile?.();
      const sessionDir = sessionFile
        ? dirname(sessionFile)
        : (config.fallbackSessionDir ?? ctx.sessionManager.getSessionDir());

      inFlight = true;
      try {
        // Best-effort pi-ledger flush so the fork sees fresh annotations.
        // Skipped on shutdown (<500ms deterministic budget) and 0ms when pi-ledger is absent.
        if (trigger !== "shutdown" && config.flushLedgerBeforeSplice) {
          await requestLedgerFlush(pi, leafId, config.ledgerFlushTimeoutMs);
        }

        const result = await compile({
          cwd: ctx.cwd,
          sessionFile,
          sessionDir,
          branch: branch.slice(),
          provider: ctx.model?.provider ?? config.defaultProvider,
          model: ctx.model?.id ?? config.defaultModel,
          thinking: ctx.thinkingLevel ?? pi.getThinkingLevel() ?? "low",
          tailRounds: trigger === "mid_session" ? config.midSessionTailRounds : config.idleTailRounds,
          userHint: opts.userHint,
          rememberScript: config.rememberScript,
          rememberTimeoutMs: config.rememberTimeoutMs,
          maxTailTokens: config.maxTailTokens,
          maxLineageDepth: config.maxLineageDepth,
        });

        if (trigger !== "manual" && currentTokens !== null) {
          if (!passesShrinkage(currentTokens, result.approxTokens, config.shrinkageRatio)) {
            rmSync(result.fork, { force: true });
            suppressedUntilTokens = nextSuppressionFloor(currentTokens, config.suppressedBypassTokens);
            if (!shrinkageNotified && !isContextStale(ctx)) {
              shrinkageNotified = true;
              ctx.ui.notify(NO_SHRINKAGE_NOTICE, "warning");
            }
            return false;
          }
        }

        // Shutdown trigger: leave the pre-compacted fork on disk so the next
        // `pi --continue` opens it directly; never switch mid-shutdown.
        if (trigger === "shutdown") return true;

        if (!switchCtx) return false;
        if (isContextStale(ctx) || ctx.sessionManager.getLeafId() !== leafId) {
          rmSync(result.fork, { force: true });
          return false;
        }

        const switched = await switchFork(switchCtx, result.fork, {
          ...(trigger === "mid_session" ? { resumePrompt: "Continue with the task." } : {}),
        });
        if (!switched) {
          failedAtLeafId = leafId;
          return false;
        }
        resetSessionCounters();
        if (!isContextStale(ctx)) {
          const before = currentTokens !== null ? `${currentTokens}` : "?";
          ctx.ui.notify(`pi-splice: forked (${trigger}) ${before} -> ~${result.approxTokens} tok`, "info");
        }
        return true;
      } catch (error) {
        // Fail-closed: leave the current session untouched for native compaction.
        failedAtLeafId = leafId;
        if (trigger === "manual" && !isContextStale(ctx)) {
          const msg = error instanceof Error ? error.message : String(error);
          ctx.ui.notify(`pi-splice failed: ${msg}`, "error");
        }
        return false;
      } finally {
        inFlight = false;
      }
    };

    const scheduleSplice = (ctx: ExtensionContext, trigger: TriggerKind): void => {
      void runSplice(ctx, trigger).catch(() => {
        // Background triggers must never crash the host on rejection.
      });
    };

    pi.on("session_start", () => {
      resetSessionCounters();
    });

    pi.on("session_tree", () => {
      resetSessionCounters();
    });

    const spliceCommand = {
      description: "Compile a fresh retcon fork from session lineage and switch to it",
      handler: async (args: string, cmdCtx: ExtensionCommandContext) => {
        const trimmed = args.trim();
        if (trimmed === AUTO_DISPATCH_ARG && pendingAutoSplice) {
          const pending = pendingAutoSplice;
          pendingAutoSplice = undefined;
          if (cmdCtx.sessionManager.getLeafId() !== pending.leafId) return;
          await runSplice(cmdCtx, pending.trigger, { cmdCtx });
          return;
        }
        pendingAutoSplice = undefined;
        await runSplice(cmdCtx, "manual", { userHint: trimmed || undefined, cmdCtx });
      },
    };
    pi.registerCommand("splice", spliceCommand);
    pi.registerCommand("fork-compact", spliceCommand);

    // Trigger 3: mid-session high threshold. Never fork mid-tool-call: all
    // calls in the current round must be resolved first.
    pi.on("turn_end", (_event, ctx) => {
      newRoundsSinceFork += 1;
      if (hasUnresolvedToolCalls(ctx.sessionManager.getBranch())) return;
      void (async () => {
        let config: SpliceConfig;
        try {
          config = await resolveConfig(ctx);
        } catch {
          return;
        }
        const usage = ctx.getContextUsage();
        if ((usage?.percent ?? 0) < config.midSessionThresholdPercent) return;
        scheduleSplice(ctx, "mid_session");
      })().catch(() => {});
    });

    // Trigger 2a: idle settle over the low threshold.
    pi.on("agent_settled", (_event, ctx) => {
      scheduleSplice(ctx, "idle");
    });

    // Trigger 2b: session end over the low threshold — deterministic
    // write-only fork for the next `pi --continue`.
    pi.on("session_shutdown", (_event, ctx) => {
      void runSplice(ctx, "shutdown").catch(() => {});
    });
  };
}

export default createSpliceExtension();
```

## `src/ledger-reduce.ts`

```typescript
import { isLedgerDeltaV1, type StoredDelta } from "./lineage.ts";

/**
 * Folds ledger deltas (oldest -> newest) into a single reduced ledger.
 * Supports canonical `pi-ledger.delta.v1` event-sourced deltas (`add[]` +
 * `transitions[]` with uniform `paths[]` and human-invariant authority lock)
 * as well as legacy `remember.annotation.v1` rolling snapshots.
 */

export type ReducedItemKind = "decision" | "pitfall" | "invariant" | "dead_end";

export interface ReducedItem {
  kind: ReducedItemKind;
  text: string;
  reason?: string;
  paths: string[];
  /** Newest delta index that carries this item (for dormant reactivation). */
  sourceIndex: number;
  /** Item id or text key for dedupe. */
  key: string;
}

export interface ReducedKeyFile {
  path: string;
  role: string;
  sourceIndex: number;
}

export interface ReducedRolling {
  goal: string;
  completed: string[];
  in_progress: string[];
  open_issues: string[];
  next_step: string;
}

export interface ReducedLedger {
  topics: string[];
  /** Active (non-superseded, non-rejected) decisions, latest statement per id. */
  decisions: ReducedItem[];
  pitfalls: ReducedItem[];
  invariants: ReducedItem[];
  deadEnds: ReducedItem[];
  keyFiles: Map<string, ReducedKeyFile>;
  rollingState: ReducedRolling | null;
  lastCoverageEndId: string | null;
  annotationCount: number;
}

const EMPTY_ROLLING: ReducedRolling = {
  goal: "",
  completed: [],
  in_progress: [],
  open_issues: [],
  next_step: "",
};

function isNonEmpty(value: unknown): value is string {
  return typeof value === "string" && value.trim().length > 0;
}

function normPath(p: string): string {
  return p.trim().replace(/^\.\//, "");
}

function cleanPaths(paths: readonly string[] | undefined): string[] {
  if (!Array.isArray(paths)) return [];
  const seen = new Set<string>();
  const out: string[] = [];
  for (const p of paths) {
    if (typeof p !== "string") continue;
    const cleaned = normPath(p);
    if (!cleaned || seen.has(cleaned)) continue;
    seen.add(cleaned);
    out.push(cleaned);
  }
  return out;
}

interface EventItemState {
  id: string;
  kind: ReducedItemKind;
  text: string;
  reason?: string;
  paths: string[];
  authority: "human" | "assistant";
  status: "active" | "superseded" | "resolved" | "rejected";
  sourceIndex: number;
}

export function reduceLedger(deltas: readonly StoredDelta[]): ReducedLedger {
  const eventItems = new Map<string, EventItemState>();
  const decisionsById = new Map<string, { text: string; reason?: string; paths: string[]; status: string; sourceIndex: number }>();
  const itemSeen = new Map<string, ReducedItem>();
  const keyFiles = new Map<string, ReducedKeyFile>();
  const topicCounts = new Map<string, { count: number; lastIndex: number }>();
  const rollingStates: ReducedRolling[] = [];
  let rollingGoalFallback = "";

  deltas.forEach((delta, index) => {
    const d = delta.data;

    for (const topic of d.topics) {
      const t = topic.trim().toLowerCase();
      if (!t) continue;
      const prev = topicCounts.get(t);
      topicCounts.set(t, { count: (prev?.count ?? 0) + 1, lastIndex: index });
    }

    if (isLedgerDeltaV1(d)) {
      for (const item of d.add) {
        if (item.kind === "open_issue") continue;
        const text = item.text.trim();
        if (!text) continue;
        // Human-authority lock: non-human invariants downgrade to pitfall.
        const effectiveKind: ReducedItemKind =
          item.kind === "invariant" && item.authority !== "human" ? "pitfall" : item.kind;
        eventItems.set(item.id, {
          id: item.id,
          kind: effectiveKind,
          text,
          ...(item.reason?.trim() ? { reason: item.reason.trim() } : {}),
          paths: cleanPaths(item.paths),
          authority: item.authority,
          status: "active",
          sourceIndex: index,
        });
      }

      for (const tr of d.transitions) {
        const target = eventItems.get(tr.target_id);
        if (!target) continue;
        // Human-authority lock: non-human turns cannot supersede or reject human invariants.
        if (
          target.kind === "invariant" &&
          target.authority === "human" &&
          (tr.action === "supersede" || tr.action === "reject") &&
          !d.has_human_turn
        ) {
          continue;
        }
        if (tr.action === "supersede") target.status = "superseded";
        else if (tr.action === "resolve") target.status = "resolved";
        else if (tr.action === "reject") target.status = "rejected";
        else if (tr.action === "reopen") {
          target.status = "active";
          target.sourceIndex = index;
        }
      }
    } else {
      for (const decision of d.decisions) {
        const id = decision.id.trim() || `D${decisionsById.size + 1}`;
        decisionsById.set(id, {
          text: decision.statement,
          paths: cleanPaths(decision.paths),
          status: decision.status,
          sourceIndex: index,
        });
      }

      const upsert = (key: string, item: ReducedItem) => {
        itemSeen.set(key, item);
      };

      for (const pit of d.pitfalls) {
        if (!isNonEmpty(pit.statement)) continue;
        upsert(`pitfall::${pit.statement.trim()}`, {
          kind: "pitfall",
          text: pit.statement.trim(),
          paths: cleanPaths(pit.paths),
          sourceIndex: index,
          key: pit.statement.trim(),
        });
      }
      for (const inv of d.invariants) {
        const statement = typeof inv === "string" ? inv : inv?.statement;
        const invPaths = typeof inv === "string" ? [] : cleanPaths(inv?.paths);
        if (!isNonEmpty(statement)) continue;
        upsert(`invariant::${statement.trim()}`, {
          kind: "invariant",
          text: statement.trim(),
          paths: invPaths,
          sourceIndex: index,
          key: statement.trim(),
        });
      }
      for (const dead of d.dead_ends) {
        if (!isNonEmpty(dead.approach) || !isNonEmpty(dead.reason)) continue;
        upsert(`dead_end::${dead.approach.trim()}`, {
          kind: "dead_end",
          text: dead.approach.trim(),
          reason: dead.reason.trim(),
          paths: cleanPaths(dead.paths),
          sourceIndex: index,
          key: dead.approach.trim(),
        });
      }
    }

    for (const kf of d.key_files) {
      const p = normPath(kf.path);
      if (!p) continue;
      keyFiles.set(p, { path: p, role: kf.role || "reference", sourceIndex: index });
    }

    const rs = d.rolling_state;
    if (isNonEmpty(rs.goal)) rollingGoalFallback = rs.goal.trim();
    rollingStates.push({
      goal: rs.goal.trim(),
      completed: [...rs.completed],
      in_progress: [...rs.in_progress],
      open_issues: [...rs.open_issues],
      next_step: rs.next_step.trim(),
    });
  });

  let rollingState: ReducedRolling | null =
    rollingStates.length > 0 ? rollingStates[rollingStates.length - 1] : null;
  if (rollingState && !rollingState.goal && rollingGoalFallback) {
    rollingState = { ...rollingState, goal: rollingGoalFallback };
  }

  const decisions: ReducedItem[] = [];
  const pitfalls: ReducedItem[] = [];
  const invariants: ReducedItem[] = [];
  const deadEnds: ReducedItem[] = [];

  for (const item of eventItems.values()) {
    if (item.status !== "active") continue;
    const reduced: ReducedItem = {
      kind: item.kind,
      text: item.kind === "decision" ? `${item.id}: ${item.text}` : item.text,
      ...(item.reason ? { reason: item.reason } : {}),
      paths: item.paths,
      sourceIndex: item.sourceIndex,
      key: item.id,
    };
    if (item.kind === "decision") decisions.push(reduced);
    else if (item.kind === "pitfall") pitfalls.push(reduced);
    else if (item.kind === "invariant") invariants.push(reduced);
    else deadEnds.push(reduced);
  }

  for (const [id, dec] of decisionsById) {
    if (dec.status === "superseded" || dec.status === "rejected") continue;
    decisions.push({
      kind: "decision",
      text: `${id}: ${dec.text}`,
      paths: dec.paths,
      sourceIndex: dec.sourceIndex,
      key: id,
    });
  }

  for (const item of itemSeen.values()) {
    if (item.kind === "pitfall") pitfalls.push(item);
    else if (item.kind === "invariant") invariants.push(item);
    else deadEnds.push(item);
  }

  const topics = [...topicCounts.entries()]
    .sort((a, b) => b[1].count - a[1].count || b[1].lastIndex - a[1].lastIndex)
    .map(([t]) => t)
    .slice(0, 12);

  return {
    topics,
    decisions,
    pitfalls,
    invariants,
    deadEnds,
    keyFiles,
    rollingState,
    lastCoverageEndId: deltas.length > 0 ? deltas[deltas.length - 1].data.coverage_end_id : null,
    annotationCount: deltas.length,
  };
}

export interface ForkSelection {
  /** Current leads: items carried by the newest annotation. */
  active: ReducedItem[];
  /** Dormant items (older annotations) reactivated by working-set overlap. */
  reactivated: ReducedItem[];
}

/**
 * Splits reduced items into current leads vs dormant-but-relevant context.
 * Dormant = last seen before the newest annotation AND touching the live
 * working set (dirty files, tail paths, ledger key files) or recent topics.
 */
export function selectForFork(
  ledger: ReducedLedger,
  workingPaths: ReadonlySet<string>,
  recentTopics: ReadonlySet<string>,
  dormantLimit = 4,
): ForkSelection {
  const newestIndex = ledger.annotationCount - 1;
  const normalizedWorking = new Set<string>([...workingPaths].map(normPath));
  const active: ReducedItem[] = [];
  const dormant: ReducedItem[] = [];
  const all: ReducedItem[] = [...ledger.decisions, ...ledger.pitfalls, ...ledger.invariants, ...ledger.deadEnds];

  for (const item of all) {
    if (item.sourceIndex >= newestIndex) {
      active.push(item);
      continue;
    }
    const touchesWork = item.paths.some((p) => normalizedWorking.has(normPath(p)));
    const touchesTopic =
      recentTopics.size > 0 &&
      [...recentTopics].some((t) => item.text.toLowerCase().includes(t));
    if (touchesWork || touchesTopic) dormant.push(item);
  }

  dormant.sort((a, b) => b.sourceIndex - a.sourceIndex);
  return { active, reactivated: dormant.slice(0, Math.max(0, dormantLimit)) };
}

export { EMPTY_ROLLING };
```

## `src/lineage.ts`

```typescript
import { existsSync as defaultExistsSync, readFileSync as defaultReadFileSync } from "node:fs";
import type {
  CustomEntry,
  SessionEntry,
  SessionHeader,
  SessionMessageEntry,
} from "@earendil-works/pi-coding-agent";

/**
 * Whole-session lineage loader. Walks `header.parentSession` backward from
 * the current session file (S1..Sn, capped) and folds every pi-ledger
 * delta found on the active ancestry of each file, so abandoned `/tree`
 * branches never pollute the reduced ledger.
 *
 * Supports canonical `pi-ledger.delta.v1` (event-sourced `add[]` +
 * `transitions[]` with uniform `paths[]`) and legacy `remember.annotation.v1`
 * rolling snapshots for backward compatibility with older sessions.
 */

export const LEDGER_DELTA_TYPE = "pi-ledger.delta.v1";
export const LEGACY_ANNOTATION_TYPE = "remember.annotation.v1";
export const ANNOTATION_TYPES = [LEDGER_DELTA_TYPE, LEGACY_ANNOTATION_TYPE] as const;

export type DeltaItemKind = "invariant" | "decision" | "pitfall" | "dead_end" | "open_issue";
export type DeltaTransitionAction = "supersede" | "resolve" | "reject" | "reopen";

export interface LedgerDeltaAddItem {
  id: string;
  kind: DeltaItemKind;
  text: string;
  paths: string[];
  reason?: string;
  authority: "human" | "assistant";
}

export interface LedgerDeltaTransition {
  target_id: string;
  action: DeltaTransitionAction;
  by_id?: string;
  reason: string;
}

export interface LedgerDeltaV1 {
  schema_version: 1;
  delta_seq: number;
  session_id: string;
  parent_session: string | null;
  coverage_start_id: string | null;
  coverage_end_id: string;
  has_human_turn: boolean;
  git_head: string | null;
  dirty_files: string[];
  trigger: string;
  producer_model: string;
  created_at: string;
  topics: string[];
  add: LedgerDeltaAddItem[];
  transitions: LedgerDeltaTransition[];
  key_files: Array<{ path: string; role: string }>;
  rolling_state: {
    goal: string;
    completed: string[];
    in_progress: string[];
    open_issues: string[];
    next_step: string;
  };
  rejected_ops?: number;
}

export interface AnnotationDecisionLike {
  id: string;
  statement: string;
  status: string;
  supersedes?: string;
  paths: string[];
}

export interface AnnotationLike {
  schema_version: number;
  coverage_start_id: string | null;
  coverage_end_id: string;
  git_head: string | null;
  dirty_files: string[];
  producer_model: string;
  topics: string[];
  decisions: AnnotationDecisionLike[];
  pitfalls: Array<{ statement: string; paths: string[] }>;
  invariants: Array<string | { statement: string; paths?: string[] }>;
  dead_ends: Array<{ approach: string; reason: string; paths?: string[] }>;
  key_files: Array<{ path: string; role: string }>;
  rolling_state: {
    goal: string;
    completed: string[];
    in_progress: string[];
    open_issues: string[];
    next_step: string;
  };
}

export interface StoredDelta {
  /** Session file the annotation was read from (lineage provenance). */
  sourceFile: string | null;
  entryId: string;
  timestamp: string;
  data: LedgerDeltaV1 | AnnotationLike;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === "object" && !Array.isArray(value);
}

function isStringArray(value: unknown): value is string[] {
  return Array.isArray(value) && value.every((item) => typeof item === "string");
}

function isRollingStateLike(value: unknown): boolean {
  if (!isRecord(value)) return false;
  return (
    typeof value.goal === "string" &&
    isStringArray(value.completed) &&
    isStringArray(value.in_progress) &&
    isStringArray(value.open_issues) &&
    typeof value.next_step === "string"
  );
}

const VALID_DELTA_KINDS = new Set(["invariant", "decision", "pitfall", "dead_end", "open_issue"]);
const VALID_TRANSITION_ACTIONS = new Set(["supersede", "resolve", "reject", "reopen"]);

/** Structural guard for canonical `pi-ledger.delta.v1` event-sourced entries. */
export function isLedgerDeltaV1(value: unknown): value is LedgerDeltaV1 {
  if (!isRecord(value)) return false;
  if (value.schema_version !== 1) return false;
  if (typeof value.delta_seq !== "number" || !Number.isInteger(value.delta_seq) || value.delta_seq < 1) return false;
  if (typeof value.session_id !== "string" || !value.session_id) return false;
  if (value.parent_session !== null && typeof value.parent_session !== "string") return false;
  if (value.coverage_start_id !== null && typeof value.coverage_start_id !== "string") return false;
  if (typeof value.coverage_end_id !== "string" || !value.coverage_end_id) return false;
  if (typeof value.has_human_turn !== "boolean") return false;
  if (!isStringArray(value.topics)) return false;
  if (!Array.isArray(value.add)) return false;
  for (const item of value.add) {
    if (!isRecord(item)) return false;
    if (typeof item.id !== "string" || !item.id) return false;
    if (typeof item.kind !== "string" || !VALID_DELTA_KINDS.has(item.kind)) return false;
    if (typeof item.text !== "string" || !item.text) return false;
    if (!isStringArray(item.paths)) return false;
    if (item.authority !== "human" && item.authority !== "assistant") return false;
  }
  if (!Array.isArray(value.transitions)) return false;
  for (const tr of value.transitions) {
    if (!isRecord(tr)) return false;
    if (typeof tr.target_id !== "string" || !tr.target_id) return false;
    if (typeof tr.action !== "string" || !VALID_TRANSITION_ACTIONS.has(tr.action)) return false;
    if (typeof tr.reason !== "string" || !tr.reason) return false;
  }
  if (!Array.isArray(value.key_files)) return false;
  return isRollingStateLike(value.rolling_state);
}

/** Minimal structural guard for legacy `remember.annotation.v1` snapshots. */
export function isAnnotationLike(value: unknown): value is AnnotationLike {
  if (!isRecord(value)) return false;
  if (value.schema_version !== 1) return false;
  if (value.coverage_start_id !== null && typeof value.coverage_start_id !== "string") return false;
  if (typeof value.coverage_end_id !== "string" || !value.coverage_end_id) return false;
  if (!isStringArray(value.topics)) return false;
  if (!Array.isArray(value.decisions)) return false;
  if (!Array.isArray(value.pitfalls)) return false;
  if (!Array.isArray(value.invariants)) return false;
  if (!Array.isArray(value.dead_ends)) return false;
  if (!Array.isArray(value.key_files)) return false;
  return isRollingStateLike(value.rolling_state);
}

export interface ParsedSessionFile {
  path: string;
  parentSession: string | null;
  header: SessionHeader | null;
  /** Active linear branch, root -> leaf, via parentId links. */
  branch: SessionEntry[];
  leafId: string | null;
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
  return { branch: chain, leafId: chain.length > 0 ? chain[chain.length - 1].id : null };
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

function collectDeltas(
  branch: readonly SessionEntry[],
  sourceFile: string | null,
  into: StoredDelta[],
): void {
  for (const entry of branch) {
    if (entry.type !== "custom") continue;
    const custom = entry as CustomEntry;
    if (custom.customType === LEDGER_DELTA_TYPE) {
      if (isLedgerDeltaV1(custom.data) || isAnnotationLike(custom.data)) {
        into.push({ sourceFile, entryId: custom.id, timestamp: custom.timestamp, data: custom.data });
      }
    } else if (custom.customType === LEGACY_ANNOTATION_TYPE && isAnnotationLike(custom.data)) {
      into.push({ sourceFile, entryId: custom.id, timestamp: custom.timestamp, data: custom.data });
    }
  }
}

function entriesAfterId(branch: readonly SessionEntry[], id: string | null): SessionEntry[] {
  if (!id) return [...branch];
  const idx = branch.findIndex((e) => e.id === id);
  if (idx === -1) return [...branch];
  return branch.slice(idx + 1);
}

function isOwnAnnotation(entry: SessionEntry): boolean {
  return (
    entry.type === "custom" &&
    (ANNOTATION_TYPES as readonly string[]).includes((entry as CustomEntry).customType)
  );
}

export interface LineageLedger {
  /** Oldest ancestor first, ending with the current session file (when known). */
  lineageFiles: string[];
  /** Annotation deltas oldest -> newest across the whole lineage. */
  deltas: StoredDelta[];
  lastCoverageEndId: string | null;
  /** Assistant rounds on the live branch not covered by any annotation. */
  uncoveredRounds: number;
}

/**
 * Walks S1 -> ... -> Sn and folds every annotation on the active ancestry.
 * Pure filesystem access is injectable for tests.
 */
export function loadLineageLedger(
  currentSessionFile: string | undefined,
  liveBranch: readonly SessionEntry[],
  options: { maxLineageDepth?: number } & LineageFs = {},
): LineageLedger {
  const maxDepth = options.maxLineageDepth ?? 16;
  const exists = options.existsSync ?? defaultExistsSync;
  const ancestors: ParsedSessionFile[] = [];
  const seenPaths = new Set<string>();

  if (currentSessionFile && exists(currentSessionFile)) {
    seenPaths.add(currentSessionFile);
    const current = readSessionFile(currentSessionFile, options);
    let nextParent = current?.parentSession ?? null;
    while (nextParent && !seenPaths.has(nextParent) && ancestors.length < maxDepth) {
      if (!exists(nextParent)) break;
      seenPaths.add(nextParent);
      const parsed = readSessionFile(nextParent, options);
      if (!parsed) break;
      ancestors.unshift(parsed);
      nextParent = parsed.parentSession;
    }
  }

  const deltas: StoredDelta[] = [];
  for (const anc of ancestors) collectDeltas(anc.branch, anc.path, deltas);
  collectDeltas(liveBranch, currentSessionFile ?? null, deltas);

  // Oldest -> newest: file mtime is unreliable across copies; entry
  // timestamps order within a file, ancestors precede the live branch.
  deltas.sort((a, b) => (a.timestamp < b.timestamp ? -1 : a.timestamp > b.timestamp ? 1 : 0));

  const lastCoverageEndId =
    deltas.length > 0 ? deltas[deltas.length - 1].data.coverage_end_id : null;

  const uncovered = entriesAfterId(liveBranch, lastCoverageEndId).filter((e) => !isOwnAnnotation(e));
  return {
    lineageFiles: [...ancestors.map((a) => a.path), ...(currentSessionFile ? [currentSessionFile] : [])],
    deltas,
    lastCoverageEndId,
    uncoveredRounds: countCompletedRounds(uncovered),
  };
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
    if (isRecord(block) && block.type === "toolCall" && typeof block.id === "string") {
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

/**
 * True when splicing `entries` verbatim would break tool pairing: a
 * toolResult whose toolCall is outside the window, or a toolCall whose
 * result is outside the window.
 */
export function hasOrphanedToolResult(entries: readonly SessionEntry[]): boolean {
  const calls = new Set<string>();
  const results = new Set<string>();
  for (const entry of entries) {
    for (const id of assistantToolCallIds(entry)) calls.add(id);
    const rid = toolResultCallId(entry);
    if (rid) results.add(rid);
  }
  for (const id of results) if (!calls.has(id)) return true;
  for (const id of calls) if (!results.has(id)) return true;
  return false;
}

/** True when the live branch ends mid-turn (a toolCall still awaiting its result). */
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
 * splitting a toolCall/toolResult pair: the start edge extends backward past
 * any toolResult whose call sits outside the window.
 */
export function findRoundBoundaryStart(messages: readonly SessionEntry[], rounds: number): number {
  if (rounds <= 0 || messages.length === 0) return messages.length;
  const userIdx: number[] = [];
  for (let i = 0; i < messages.length; i += 1) {
    if (messageRole(messages[i]) === "user") userIdx.push(i);
  }
  let start = userIdx.length > 0 ? (userIdx[Math.max(0, userIdx.length - rounds)] ?? 0) : 0;

  // Never start on a toolResult whose call is outside the window.
  for (;;) {
    const calls = new Set<string>();
    for (let i = start; i < messages.length; i += 1) {
      for (const id of assistantToolCallIds(messages[i])) calls.add(id);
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
  /** Message entries, chronological, pair-checked, ready to append to a fork. */
  entries: SessionMessageEntry[];
  finalThinking?: string;
  touchedPaths: string[];
}

function isRecordBlock(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === "object" && !Array.isArray(value);
}

function collectToolPaths(entries: readonly SessionEntry[]): string[] {
  const seen = new Set<string>();
  const paths: string[] = [];
  for (const entry of entries) {
    if (entry.type !== "message") continue;
    const msg = entry.message as { role?: string; content?: unknown };
    if (msg.role !== "assistant" || !Array.isArray(msg.content)) continue;
    for (const block of msg.content) {
      if (!isRecordBlock(block) || block.type !== "toolCall") continue;
      const args = isRecordBlock(block.arguments) ? block.arguments : {};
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
    const entry = entries[i];
    if (entry.type !== "message") continue;
    const msg = entry.message as { role?: string; content?: unknown };
    if (msg.role !== "assistant" || !Array.isArray(msg.content)) continue;
    for (const block of msg.content) {
      if (isRecordBlock(block) && block.type === "thinking" && typeof block.thinking === "string") {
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
 * the live edge (callers should still prefer settled boundaries).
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

  // Drop leading orphan toolResults whose call sits outside the window
  // (abandoned pre-window history when rounds exceed the branch length).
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

  // Drop a dangling live-edge toolCall (call without result inside the tail).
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
          (b) => !(isRecordBlock(b) && b.type === "toolCall" && typeof b.id === "string" && danglingSet.has(b.id)),
        );
        const hasText = kept.some((b) => isRecordBlock(b) && b.type === "text");
        const hasCalls = kept.some((b) => isRecordBlock(b) && b.type === "toolCall");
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
```

## `src/normalize.ts`

```typescript
/**
 * Canonical text sanitization helpers, salvaged from pi-shadow-compact's
 * normalize.ts (same role as pi-ledger's normalize.ts). pi-splice holds no
 * database and never imports pi-ledger runtime code, so the tiny pure
 * functions it needs are duplicated here to keep the boundary strict.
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

/** Secret redaction plus cwd normalization for any session text re-entering model context. */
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

## `src/remember.ts`

```typescript
import { execFile } from "node:child_process";
import { promisify } from "node:util";

const execFileAsync = promisify(execFile);

/**
 * Optional, strictly bounded `remember checkpoint` bridge. Enriches the fork
 * with static graph impact (targets -> tests -> direct consumers) and
 * verified pitfalls. Fail-open: any error, timeout, or shape mismatch yields
 * `undefined` and the fork compiles cleanly from pi-ledger + git + tail.
 */

export interface RememberEnrichment {
  files: string[];
  verifiedPitfalls: string[];
}

export interface RememberQuery {
  cwd: string;
  goal: string;
  paths: string[];
  script: string;
  timeoutMs?: number;
}

function isStringArray(value: unknown): value is string[] {
  return Array.isArray(value) && value.every((item) => typeof item === "string");
}

function cleanPaths(paths: string[]): string[] {
  const seen = new Set<string>();
  const out: string[] = [];
  for (const p of paths) {
    const trimmed = p.trim().replace(/^\.\//, "");
    if (!trimmed || seen.has(trimmed)) continue;
    seen.add(trimmed);
    out.push(trimmed);
    if (out.length >= 24) break;
  }
  return out;
}

export async function queryRememberCheckpoint(query: RememberQuery): Promise<RememberEnrichment | undefined> {
  if (!query.goal.trim()) return undefined;
  const argv = [
    query.script,
    "checkpoint",
    query.goal,
    "--repo",
    query.cwd,
    "--include-current",
    "--no-baseline",
    ...query.paths.slice(0, 6).flatMap((p) => ["--path", p]),
  ];
  try {
    const { stdout } = await execFileAsync("python3", argv, {
      timeout: query.timeoutMs ?? 8_000,
      maxBuffer: 2 * 1024 * 1024,
    });
    const parsed: unknown = JSON.parse(stdout);
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return undefined;
    const rec = parsed as Record<string, unknown>;
    const files = isStringArray(rec.files) ? cleanPaths(rec.files) : [];
    const verifiedPitfalls = isStringArray(rec.verified_pitfalls)
      ? rec.verified_pitfalls.map((s) => s.trim()).filter(Boolean).slice(0, 8)
      : [];
    if (files.length === 0 && verifiedPitfalls.length === 0) return undefined;
    return { files, verifiedPitfalls };
  } catch {
    return undefined;
  }
}
```

## `src/switch.ts`

```typescript
import type {
  ExtensionAPI,
  ExtensionCommandContext,
  ExtensionContext,
} from "@earendil-works/pi-coding-agent";

/**
 * Isolated Pi session-switch adapter. `switchSession` exists only on
 * command context (user-invoked commands); event-handler context
 * (`turn_end`, `agent_settled`) dispatches via `pi.sendUserMessage` with
 * `expandPromptTemplates: true` to obtain a real `ExtensionCommandContext`.
 */

/** Pi invalidates a captured context after session replacement or reload. */
export function isContextStale(ctx: ExtensionContext): boolean {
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

/** Capability check: only command context can switch sessions directly. */
export function canSwitchDirectly(ctx: ExtensionContext): ctx is ExtensionCommandContext {
  return "switchSession" in ctx && typeof (ctx as ExtensionCommandContext).switchSession === "function";
}

/** Capability check: Pi 1.7.0+ can dispatch extension commands via `sendUserMessage({ expandPromptTemplates: true })`. */
export function canDispatchCommand(pi: ExtensionAPI): boolean {
  return typeof (pi as unknown as { sendUserMessage?: unknown }).sendUserMessage === "function";
}

export interface SwitchOptions {
  /** Sent once on the new fork so a mid-flight agent resumes instead of idling. */
  resumePrompt?: string;
}

/**
 * Switches Pi onto a pre-compiled fork. Returns false (fail-closed, current
 * session untouched) when the host denies the switch or it throws.
 */
export async function switchToFork(
  cmdCtx: ExtensionCommandContext,
  forkPath: string,
  opts: SwitchOptions = {},
): Promise<boolean> {
  try {
    if (opts.resumePrompt) {
      const prompt = opts.resumePrompt;
      await cmdCtx.switchSession(forkPath, {
        withSession: async (replaced) => {
          await replaced.sendUserMessage(prompt, { deliverAs: "followUp" });
        },
      });
    } else {
      await cmdCtx.switchSession(forkPath);
    }
    return true;
  } catch {
    return false;
  }
}
```

## `test/assemble.test.ts`

```typescript
import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { execFileSync } from "node:child_process";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, it } from "node:test";
import type { SessionEntry, SessionMessageEntry } from "@earendil-works/pi-coding-agent";
import {
  buildGoalBlock,
  compileSplicedFork,
  listDirtyFiles,
  mapThinkingLevel,
} from "../src/assemble.ts";

function user(id: string, parentId: string | null, text: string, ts = 1): SessionMessageEntry {
  return {
    type: "message",
    id,
    parentId,
    timestamp: "2026-12-03T10:00:00Z",
    message: { role: "user", content: [{ type: "text", text }], timestamp: ts } as unknown as SessionMessageEntry["message"],
  };
}

function assistant(
  id: string,
  parentId: string | null,
  blocks: Array<Record<string, unknown>>,
  stopReason = "stop",
  ts = 2,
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
      model: "m",
      usage: {
        input: 1,
        output: 1,
        cacheRead: 0,
        cacheWrite: 0,
        totalTokens: 2,
        cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
      },
      stopReason,
      rawStopReason: stopReason,
      timestamp: ts,
    } as unknown as SessionMessageEntry["message"],
  };
}

describe("mapThinkingLevel", () => {
  it("maps Pi's 7-step scale onto retcon's 4-step scale", () => {
    assert.equal(mapThinkingLevel("off"), "off");
    assert.equal(mapThinkingLevel("minimal"), "low");
    assert.equal(mapThinkingLevel("low"), "low");
    assert.equal(mapThinkingLevel("medium"), "high");
    assert.equal(mapThinkingLevel("high"), "high");
    assert.equal(mapThinkingLevel("xhigh"), "high");
    assert.equal(mapThinkingLevel("max"), "max");
    assert.equal(mapThinkingLevel(undefined), "low");
  });
});

describe("buildGoalBlock", () => {
  it("renders plain-style Turn 1 with decisions, dead ends, and next step", () => {
    const text = buildGoalBlock(
      "Fix the queue",
      { in_progress: ["editing cache.js"], next_step: "run tests" },
      [{ kind: "decision", text: "D1: use redis", paths: [], sourceIndex: 1, key: "D1" }],
      [{ kind: "dead_end", text: "rewrite parser", reason: "no time", paths: [], sourceIndex: 0, key: "x" }],
      "focus on latency",
    );
    assert.ok(text.startsWith("Fix the queue"));
    assert.ok(text.includes("editing cache.js"));
    assert.ok(text.includes("D1: use redis"));
    assert.ok(text.includes("rewrite parser (no time)"));
    assert.ok(text.includes("Next step: run tests"));
    assert.ok(text.includes("Additional focus: focus on latency"));
  });
});

describe("listDirtyFiles", () => {
  it("returns [] outside a git repo and never throws", () => {
    const dir = mkdtempSync(join(tmpdir(), "pi-splice-nogit-"));
    try {
      assert.deepEqual(listDirtyFiles(dir), []);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe("compileSplicedFork (wire)", () => {
  it("delegates splicing to retcon: excludes tail-edited files from prefix, rebases timestamps, links parentSession", async () => {
    const repoDir = mkdtempSync(join(tmpdir(), "pi-splice-repo-"));
    const sessionDir = mkdtempSync(join(tmpdir(), "pi-splice-sess-"));
    try {
      execFileSync("git", ["init", "-q"], { cwd: repoDir });
      execFileSync("git", ["config", "user.email", "t@t.t"], { cwd: repoDir });
      execFileSync("git", ["config", "user.name", "t"], { cwd: repoDir });
      writeFileSync(join(repoDir, "app.ts"), "export const x = 1;\n");
      writeFileSync(join(repoDir, "edited.ts"), "export const y = 1;\n");
      execFileSync("git", ["add", "."], { cwd: repoDir });
      execFileSync("git", ["commit", "-qm", "init"], { cwd: repoDir });
      // Dirty both files: app.ts is NOT edited in tail (should be pre-read);
      // edited.ts IS edited in tail (must NOT be pre-read in Turn 2).
      writeFileSync(join(repoDir, "app.ts"), "export const x = 2;\n");
      writeFileSync(join(repoDir, "edited.ts"), "export const y = 2;\n");

      const branch: SessionEntry[] = [
        user("u1", null, "bump the constants", 100),
        assistant("a1", "u1", [
          { type: "toolCall", id: "t1", name: "read", arguments: { path: "app.ts" } },
        ], "toolUse", 101),
        {
          type: "message", id: "r1", parentId: "a1", timestamp: "2026-12-03T10:00:02Z",
          message: { role: "toolResult", toolCallId: "t1", toolName: "read", content: [{ type: "text", text: "export const x = 1;" }], isError: false, timestamp: 102 } as unknown as SessionMessageEntry["message"],
        },
        assistant("a1b", "r1", [{ type: "text", text: "saw it" }], "stop", 103),
        user("u2", "a1b", "edit edited.ts now", 200),
        assistant("a2a", "u2", [
          { type: "toolCall", id: "t2", name: "edit", arguments: { path: "edited.ts", oldText: "1", newText: "2" } },
        ], "toolUse", 201),
        {
          type: "message", id: "r2", parentId: "a2a", timestamp: "2026-12-03T10:00:05Z",
          message: { role: "toolResult", toolCallId: "t2", toolName: "edit", content: [{ type: "text", text: "ok" }], isError: false, timestamp: 202 } as unknown as SessionMessageEntry["message"],
        },
        assistant("a2", "r2", [{ type: "text", text: "edited.ts updated" }], "stop", 203),
      ];

      const result = await compileSplicedFork({
        cwd: repoDir,
        sessionFile: "/sessions/parent-s1.jsonl",
        sessionDir,
        branch,
        provider: "commandcode",
        model: "deepseek/deepseek-v4.1-flash",
        thinking: "low",
        tailRounds: 4,
      });

      assert.ok(result.fork.startsWith(sessionDir));
      assert.ok(result.messageCount > 0);
      assert.ok(result.tailAppended > 0);
      // app.ts was pre-read in prefix, edited.ts was excluded by retcon (no time-travel paradox).
      assert.ok(result.files.includes("app.ts"));
      assert.ok(!result.files.includes("edited.ts"));
      assert.equal(result.gitRepo, true);
      assert.equal(result.thinkingStripped, false);

      const lines = readFileSync(result.fork, "utf8").split("\n").filter(Boolean).map((l) => JSON.parse(l));
      const header = lines.find((e) => e.type === "session");
      assert.ok(header);
      assert.equal(header.parentSession, "/sessions/parent-s1.jsonl");

      // Linear parentId chain and strictly monotonic rebased timestamps across prefix + tail.
      const nonHeader = lines.filter((e) => e.type !== "session");
      const ids = new Set(nonHeader.map((e) => e.id));
      for (let i = 1; i < nonHeader.length; i += 1) {
        assert.ok(ids.has(nonHeader[i].parentId) || nonHeader[i].parentId === header.id);
      }
      const msgs = nonHeader.filter((e) => e.type === "message").map((e) => e.message);
      assert.equal(msgs.at(-1).content.at(-1).text, "edited.ts updated");
      for (let i = 1; i < msgs.length; i += 1) {
        assert.ok(msgs[i].timestamp > msgs[i - 1].timestamp, `expected monotonic timestamps at index ${i}`);
      }
    } finally {
      rmSync(repoDir, { recursive: true, force: true });
      rmSync(sessionDir, { recursive: true, force: true });
    }
  });
});
```

## `test/extension.test.ts`

```typescript
import assert from "node:assert/strict";
import { describe, it } from "node:test";
import type {
  ExtensionAPI,
  ExtensionCommandContext,
  ExtensionContext,
  SessionEntry,
} from "@earendil-works/pi-coding-agent";
import { defaultConfig } from "../src/config.ts";
import { createSpliceExtension, FLUSH_EVENT, requestLedgerFlush, type FlushRequest } from "../src/index.ts";

function userMsg(id: string, parentId: string | null, text: string): SessionEntry {
  return {
    type: "message",
    id,
    parentId,
    timestamp: "2026-12-03T10:00:00Z",
    message: { role: "user", content: [{ type: "text", text }], timestamp: 1 },
  } as unknown as SessionEntry;
}

interface FakeHost {
  api: ExtensionAPI;
  commands: Map<string, { handler: (args: string, ctx: ExtensionCommandContext) => Promise<void> }>;
  handlers: Map<string, (event: unknown, ctx: ExtensionContext) => void>;
  sentMessages: Array<{ content: string; options?: Record<string, unknown> }>;
  eventListeners: Map<string, (data: unknown) => void>;
}

function fakeHost(opts: { enableSendUserMessage?: boolean } = {}): FakeHost {
  const commands = new Map();
  const handlers = new Map();
  const sentMessages: Array<{ content: string; options?: Record<string, unknown> }> = [];
  const eventListeners = new Map<string, (data: unknown) => void>();
  const api: Record<string, unknown> = {
    on: (event: string, handler: (...a: never[]) => void) => {
      handlers.set(event, handler);
      return () => {};
    },
    registerCommand: (name: string, cmdOpts: { handler: (...a: never[]) => Promise<void> }) => {
      commands.set(name, cmdOpts);
    },
    getThinkingLevel: () => "low",
    appendEntry: () => {},
    events: {
      emit: (channel: string, data: unknown) => {
        eventListeners.get(channel)?.(data);
      },
    },
  };
  if (opts.enableSendUserMessage) {
    api.sendUserMessage = (content: string, options?: Record<string, unknown>) => {
      sentMessages.push({ content, options });
    };
  }
  return { api: api as unknown as ExtensionAPI, commands, handlers, sentMessages, eventListeners };
}

function fakeCtx(branch: SessionEntry[], overrides: Record<string, unknown> = {}): ExtensionContext {
  return {
    cwd: "/repo",
    thinkingLevel: "low",
    model: { provider: "commandcode", id: "m" },
    sessionManager: {
      getBranch: () => branch,
      getLeafId: () => branch[branch.length - 1]?.id ?? null,
      getSessionFile: () => "/sessions/live.jsonl",
      getSessionDir: () => "/sessions",
    },
    getContextUsage: () => ({ tokens: 100_000, contextWindow: 200_000, percent: 50 }),
    ui: { notify: () => {} },
    isIdle: () => true,
    isProjectTrusted: () => true,
  } as unknown as ExtensionContext;
}

describe("pi-splice wiring", () => {
  it("registers /splice and /fork-compact and switches on manual run", async () => {
    const host = fakeHost();
    const seen: Array<{ fork: string; resume?: string }> = [];
    const ext = createSpliceExtension({
      loadConfig: async () => defaultConfig(),
      compile: async () => ({
        fork: "/sessions/fork.jsonl",
        approxTokens: 10_000,
        messageCount: 12,
        files: [],
        gitRepo: false,
        tailAppended: 2,
        thinkingStripped: false,
      }),
      switchToFork: async (_ctx, fork, opts) => {
        seen.push({ fork, resume: opts?.resumePrompt });
        return true;
      },
    });
    ext(host.api);
    assert.ok(host.commands.has("splice"));
    assert.ok(host.commands.has("fork-compact"));

    const branch = [userMsg("u1", null, "do the thing")];
    const cmdCtx = { ...fakeCtx(branch), switchSession: async () => {} } as unknown as ExtensionCommandContext;
    await host.commands.get("splice")!.handler("focus on latency", cmdCtx);
    assert.equal(seen.length, 1);
    assert.equal(seen[0].fork, "/sessions/fork.jsonl");
    // Manual trigger never auto-resumes.
    assert.equal(seen[0].resume, undefined);
  });

  it("auto-triggers respect fresh-fork immunity", async () => {
    const host = fakeHost();
    let compiles = 0;
    const ext = createSpliceExtension({
      loadConfig: async () => defaultConfig(),
      compile: async () => {
        compiles += 1;
        return {
          fork: "/sessions/f.jsonl",
          approxTokens: 10_000,
          messageCount: 1,
          files: [],
          gitRepo: false,
          tailAppended: 0,
          thinkingStripped: false,
        };
      },
    });
    ext(host.api);

    // agent_settled at 50% with zero rounds since fork -> immunity holds.
    host.handlers.get("agent_settled")!({}, fakeCtx([userMsg("u1", null, "hi")]));
    await new Promise((r) => setTimeout(r, 50));
    assert.equal(compiles, 0);
  });

  it("records per-leaf backoff when the switch is denied", async () => {
    const host = fakeHost();
    let compiles = 0;
    const ext = createSpliceExtension({
      loadConfig: async () => ({ ...defaultConfig(), idleThresholdPercent: 1, minRoundsSinceFork: 0 }),
      compile: async () => {
        compiles += 1;
        return {
          fork: "/sessions/f.jsonl",
          approxTokens: 10_000,
          messageCount: 1,
          files: [],
          gitRepo: false,
          tailAppended: 0,
          thinkingStripped: false,
        };
      },
      switchToFork: async () => false,
    });
    ext(host.api);

    const branch = [userMsg("u1", null, "hi")];
    const cmdCtx = { ...fakeCtx(branch), switchSession: async () => {} } as unknown as ExtensionCommandContext;
    await host.commands.get("splice")!.handler("", cmdCtx);
    assert.equal(compiles, 1);
    // Same leaf, automatic trigger afterwards would back off (manual bypasses).
    await host.commands.get("splice")!.handler("", cmdCtx);
    assert.equal(compiles, 2);
  });

  it("requestLedgerFlush bails in 0ms when no listener handles the event, and awaits done() when handled", async () => {
    const host = fakeHost();
    const t0 = Date.now();
    const unhandled = await requestLedgerFlush(host.api, "leaf1", 5_000);
    assert.equal(unhandled, "unhandled");
    assert.ok(Date.now() - t0 < 100, "unhandled flush must not sleep");

    host.eventListeners.set(FLUSH_EVENT, (raw) => {
      const req = raw as FlushRequest;
      req.handled = true;
      setTimeout(() => req.done("appended"), 10);
    });
    const handled = await requestLedgerFlush(host.api, "leaf1", 5_000);
    assert.equal(handled, "appended");
  });

  it("dispatches idle and mid_session auto-triggers via sendUserMessage({ expandPromptTemplates: true })", async () => {
    const host = fakeHost({ enableSendUserMessage: true });
    const switches: Array<{ fork: string; resume?: string }> = [];
    const ext = createSpliceExtension({
      loadConfig: async () => ({
        ...defaultConfig(),
        idleThresholdPercent: 20,
        midSessionThresholdPercent: 70,
        minRoundsSinceFork: 1,
      }),
      compile: async () => ({
        fork: "/sessions/auto-fork.jsonl",
        approxTokens: 10_000,
        messageCount: 10,
        files: [],
        gitRepo: false,
        tailAppended: 2,
        thinkingStripped: false,
      }),
      switchToFork: async (_ctx, fork, opts) => {
        switches.push({ fork, resume: opts?.resumePrompt });
        return true;
      },
    });
    ext(host.api);

    const branch = [userMsg("u1", null, "work")];
    const eventCtx = fakeCtx(branch);
    // Simulate 1 completed turn (below 70%, so mid_session does not fire yet)
    host.handlers.get("turn_end")!({}, eventCtx);
    // Now agent_settled fires at 50% (> 20%) on ExtensionContext without switchSession:
    host.handlers.get("agent_settled")!({}, eventCtx);
    await new Promise((r) => setTimeout(r, 20));
    assert.equal(host.sentMessages.length, 1);
    assert.equal(host.sentMessages[0].content, "/splice --auto");
    assert.equal(host.sentMessages[0].options?.expandPromptTemplates, true);

    // Host dispatches `/splice --auto` with a real ExtensionCommandContext:
    const cmdCtx = { ...eventCtx, switchSession: async () => {} } as unknown as ExtensionCommandContext;
    await host.commands.get("splice")!.handler("--auto", cmdCtx);
    assert.equal(switches.length, 1);
    assert.equal(switches[0].fork, "/sessions/auto-fork.jsonl");
    assert.equal(switches[0].resume, undefined);
  });
});
```

## `test/guards.test.ts`

```typescript
import assert from "node:assert/strict";
import { describe, it } from "node:test";
import {
  checkPreconditions,
  nextSuppressionFloor,
  passesShrinkage,
} from "../src/guards.ts";

const THRESHOLDS = {
  idleThresholdPercent: 20,
  midSessionThresholdPercent: 70,
  minRoundsSinceFork: 2,
  shrinkageRatio: 0.85,
  suppressedBypassTokens: 8_000,
};

describe("checkPreconditions", () => {
  it("manual always fires (no immunity, no thresholds)", () => {
    const d = checkPreconditions("manual", {
      percent: 1,
      tokens: 10,
      newRoundsSinceFork: 0,
      leafId: "L",
      failedAtLeafId: "L",
    }, THRESHOLDS);
    assert.equal(d.fire, true);
  });

  it("enforces fresh-fork immunity on automatic triggers", () => {
    const d = checkPreconditions("idle", {
      percent: 50,
      tokens: 50_000,
      newRoundsSinceFork: 1,
      leafId: "L",
    }, THRESHOLDS);
    assert.deepEqual(d, { fire: false, reason: "fresh_fork_immunity" });
  });

  it("backs off the failed leaf without blocking manual runs", () => {
    const d = checkPreconditions("mid_session", {
      percent: 90,
      tokens: 90_000,
      newRoundsSinceFork: 5,
      leafId: "L",
      failedAtLeafId: "L",
    }, THRESHOLDS);
    assert.deepEqual(d, { fire: false, reason: "backoff_same_leaf" });
  });

  it("honors the no-shrinkage suppression window", () => {
    const d = checkPreconditions("idle", {
      percent: 50,
      tokens: 50_000,
      newRoundsSinceFork: 5,
      suppressedUntilTokens: 60_000,
      leafId: "L",
    }, THRESHOLDS);
    assert.deepEqual(d, { fire: false, reason: "suppressed_no_shrinkage" });
  });

  it("applies idle vs mid-session thresholds", () => {
    const idleLow = checkPreconditions("idle", { percent: 10, tokens: 1, newRoundsSinceFork: 5, leafId: "L" }, THRESHOLDS);
    assert.equal(idleLow.reason, "below_idle_threshold");
    const midLow = checkPreconditions("mid_session", { percent: 50, tokens: 1, newRoundsSinceFork: 5, leafId: "L" }, THRESHOLDS);
    assert.equal(midLow.reason, "below_mid_session_threshold");
    const midOk = checkPreconditions("mid_session", { percent: 70, tokens: 1, newRoundsSinceFork: 5, leafId: "L" }, THRESHOLDS);
    assert.equal(midOk.fire, true);
  });
});

describe("passesShrinkage", () => {
  it("requires >=15% shrinkage by default ratio", () => {
    assert.equal(passesShrinkage(100_000, 84_999, 0.85), true);
    assert.equal(passesShrinkage(100_000, 85_000, 0.85), false);
    assert.equal(passesShrinkage(null, 10, 0.85), true);
  });

  it("lifts suppression by the bypass window", () => {
    assert.equal(nextSuppressionFloor(100_000, 8_000), 108_000);
  });
});
```

## `test/ledger-reduce.test.ts`

```typescript
import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { reduceLedger, selectForFork } from "../src/ledger-reduce.ts";
import type { LedgerDeltaV1, StoredDelta } from "../src/lineage.ts";

function delta(
  coverageEnd: string,
  patch: Record<string, unknown>,
  ts = "2026-12-03T10:00:00Z",
): StoredDelta {
  return {
    sourceFile: null,
    entryId: `c-${coverageEnd}`,
    timestamp: ts,
    data: {
      schema_version: 1,
      coverage_start_id: null,
      coverage_end_id: coverageEnd,
      git_head: null,
      dirty_files: [],
      producer_model: "test",
      topics: [],
      decisions: [],
      pitfalls: [],
      invariants: [],
      dead_ends: [],
      key_files: [],
      rolling_state: { goal: "", completed: [], in_progress: [], open_issues: [], next_step: "" },
      ...patch,
    },
  };
}

describe("reduceLedger", () => {
  it("excludes superseded/rejected decisions and keeps latest-wins", () => {
    const ledger = reduceLedger([
      delta("u1", {
        decisions: [
          { id: "D1", statement: "use redis", status: "active", paths: [] },
          { id: "D2", statement: "use sqlite", status: "active", paths: [] },
        ],
      }, "2026-12-03T10:00:00Z"),
      delta("u2", {
        decisions: [
          { id: "D1", statement: "use redis cluster", status: "active", paths: [] },
          { id: "D2", statement: "use sqlite", status: "superseded", supersedes: "D1", paths: [] },
          { id: "D3", statement: "drop memcached", status: "rejected", paths: [] },
        ],
      }, "2026-12-03T11:00:00Z"),
    ]);
    const texts = ledger.decisions.map((d) => d.text);
    assert.deepEqual(texts, ["D1: use redis cluster"]);
    assert.equal(ledger.lastCoverageEndId, "u2");
    assert.equal(ledger.annotationCount, 2);
  });

  it("merges topics by frequency and rolls rolling_state forward", () => {
    const ledger = reduceLedger([
      delta("u1", { topics: ["queue", "sdk"], rolling_state: { goal: "old", completed: [], in_progress: ["x"], open_issues: [], next_step: "n" } }),
      delta("u2", { topics: ["queue"], rolling_state: { goal: "", completed: [], in_progress: [], open_issues: [], next_step: "" } }),
    ]);
    assert.deepEqual(ledger.topics, ["queue", "sdk"]);
    // Empty newest goal falls back to the older non-empty goal.
    assert.equal(ledger.rollingState?.goal, "old");
    assert.deepEqual(ledger.rollingState?.in_progress, []);
  });

  it("dedupes key files latest-wins and carries dead ends", () => {
    const ledger = reduceLedger([
      delta("u1", { key_files: [{ path: "./a.ts", role: "target" }], dead_ends: [{ approach: "A", reason: "slow" }] }),
      delta("u2", { key_files: [{ path: "a.ts", role: "test" }] }),
    ]);
    assert.equal(ledger.keyFiles.get("a.ts")?.role, "test");
    assert.equal(ledger.deadEnds.length, 1);
  });
});

describe("selectForFork", () => {
  it("reactivates dormant items that touch the working set", () => {
    const ledger = reduceLedger([
      delta("u1", {
        pitfalls: [{ statement: "cache.js bypass lies", paths: ["src/cache.js"] }],
        dead_ends: [{ approach: "rewrite parser", reason: "no time" }],
        invariants: ["never touch prod"],
      }, "2026-12-03T10:00:00Z"),
      delta("u2", {
        decisions: [{ id: "D9", statement: "ship it", status: "active", paths: [] }],
      }, "2026-12-03T11:00:00Z"),
    ]);
    const { active, reactivated } = selectForFork(
      ledger,
      new Set(["src/cache.js"]),
      new Set(["queue"]),
      4,
    );
    assert.ok(active.some((i) => i.text.startsWith("D9:")));
    assert.ok(reactivated.some((i) => i.text.includes("cache.js bypass")));
    // No path/topic overlap -> stays dormant.
    assert.ok(!reactivated.some((i) => i.text.includes("rewrite parser")));
    assert.ok(!reactivated.some((i) => i.text.includes("never touch")));
  });

  it("caps dormant reactivation", () => {
    const ledger = reduceLedger([
      delta("u1", {
        pitfalls: ["a", "b", "c", "d", "e", "f"].map((s) => ({ statement: `pit ${s}`, paths: ["w.ts"] })),
      }),
      delta("u2", {}),
    ]);
    const { reactivated } = selectForFork(ledger, new Set(["w.ts"]), new Set(), 2);
    assert.equal(reactivated.length, 2);
  });
});

function eventDelta(
  seq: number,
  coverageEnd: string,
  patch: Partial<LedgerDeltaV1>,
  ts = "2026-12-03T10:00:00Z",
): StoredDelta {
  return {
    sourceFile: null,
    entryId: `d-${seq}`,
    timestamp: ts,
    data: {
      schema_version: 1,
      delta_seq: seq,
      session_id: "s1",
      parent_session: null,
      coverage_start_id: null,
      coverage_end_id: coverageEnd,
      has_human_turn: false,
      git_head: null,
      dirty_files: [],
      trigger: "round_delta",
      producer_model: "test",
      created_at: ts,
      topics: [],
      add: [],
      transitions: [],
      key_files: [],
      rolling_state: { goal: "", completed: [], in_progress: [], open_issues: [], next_step: "" },
      ...patch,
    },
  };
}

describe("pi-ledger.delta.v1 reducer & reactivation", () => {
  it("folds add[] + transitions[], enforces human-authority lock, and reactivates dormant invariants and dead ends by paths[]", () => {
    const ledger = reduceLedger([
      eventDelta(1, "u1", {
        has_human_turn: true,
        add: [
          { id: "I1", kind: "invariant", text: "Never mutate req.body", paths: ["src/api.ts"], authority: "human" },
          { id: "I2", kind: "invariant", text: "Assistant guess", paths: ["src/api.ts"], authority: "assistant" },
          { id: "D1", kind: "decision", text: "Use sqlite", paths: ["src/db.ts"], authority: "assistant" },
          { id: "X1", kind: "dead_end", text: "Custom parser", reason: "too brittle", paths: ["src/api.ts"], authority: "assistant" },
        ],
      }, "2026-12-03T10:00:00Z"),
      eventDelta(2, "u2", {
        has_human_turn: false,
        add: [
          { id: "D2", kind: "decision", text: "Use postgres", paths: ["src/db.ts"], authority: "assistant" },
        ],
        transitions: [
          { target_id: "D1", action: "supersede", by_id: "D2", reason: "switched db" },
          // Non-human turn attempting to reject human invariant I1 -> must be ignored!
          { target_id: "I1", action: "reject", reason: "assistant tried to drop it" },
        ],
      }, "2026-12-03T11:00:00Z"),
    ]);

    assert.deepEqual(ledger.decisions.map((d) => d.text), ["D2: Use postgres"]);
    assert.deepEqual(ledger.invariants.map((i) => i.text), ["Never mutate req.body"]);
    // Non-human invariant downgraded to pitfall.
    assert.deepEqual(ledger.pitfalls.map((p) => p.text), ["Assistant guess"]);
    assert.deepEqual(ledger.deadEnds.map((x) => x.text), ["Custom parser"]);

    // Dormant reactivation via uniform paths[] overlap on src/api.ts:
    const { active, reactivated } = selectForFork(ledger, new Set(["src/api.ts"]), new Set(), 4);
    assert.deepEqual(active.map((a) => a.key), ["D2"]);
    assert.ok(reactivated.some((r) => r.key === "I1" && r.kind === "invariant"));
    assert.ok(reactivated.some((r) => r.key === "X1" && r.kind === "dead_end"));
    assert.ok(reactivated.some((r) => r.key === "I2" && r.kind === "pitfall"));
  });
});
```

## `test/lineage.test.ts`

```typescript
import assert from "node:assert/strict";
import { describe, it } from "node:test";
import type {
  CustomEntry,
  SessionEntry,
  SessionMessageEntry,
} from "@earendil-works/pi-coding-agent";
import {
  activeBranchFromEntries,
  countCompletedRounds,
  extractTailMessages,
  findRoundBoundaryStart,
  hasOrphanedToolResult,
  hasUnresolvedToolCalls,
  isAnnotationLike,
  loadLineageLedger,
  parseSessionLines,
} from "../src/lineage.ts";

function user(id: string, parentId: string | null, text: string): SessionMessageEntry {
  return {
    type: "message",
    id,
    parentId,
    timestamp: "2026-12-03T10:00:00Z",
    message: {
      role: "user",
      content: [{ type: "text", text }],
      timestamp: 1,
    } as unknown as SessionMessageEntry["message"],
  };
}

function assistant(
  id: string,
  parentId: string | null,
  blocks: Array<Record<string, unknown>>,
  extra: Record<string, unknown> = {},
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
      model: "m",
      usage: {
        input: 1,
        output: 1,
        cacheRead: 0,
        cacheWrite: 0,
        totalTokens: 2,
        cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
      },
      stopReason: "stop",
      rawStopReason: "stop",
      timestamp: 2,
      ...extra,
    } as unknown as SessionMessageEntry["message"],
  };
}

function toolResult(id: string, parentId: string | null, toolCallId: string, text: string): SessionMessageEntry {
  return {
    type: "message",
    id,
    parentId,
    timestamp: "2026-12-03T10:00:02Z",
    message: {
      role: "toolResult",
      toolCallId,
      toolName: "test-tool",
      content: [{ type: "text", text }],
      isError: false,
      timestamp: 3,
    } as unknown as SessionMessageEntry["message"],
  };
}

function annotationEntry(id: string, parentId: string | null, coverageEnd: string, goal: string) {
  return {
    type: "custom",
    id,
    parentId,
    timestamp: "2026-12-03T10:01:00Z",
    customType: "remember.annotation.v1",
    data: {
      schema_version: 1,
      coverage_start_id: null,
      coverage_end_id: coverageEnd,
      git_head: null,
      dirty_files: [],
      producer_model: "test",
      topics: ["queue"],
      decisions: [],
      pitfalls: [],
      invariants: [],
      dead_ends: [],
      key_files: [],
      rolling_state: { goal, completed: [], in_progress: [], open_issues: [], next_step: "next" },
    },
  } as unknown as CustomEntry;
}

describe("parseSessionLines + activeBranchFromEntries", () => {
  it("reconstructs the active branch and drops abandoned /tree branches", () => {
    const header = JSON.stringify({ type: "session", id: "s", timestamp: "t", cwd: "/x" });
    const lines = [
      header,
      JSON.stringify(user("u1", null, "start")),
      JSON.stringify(assistant("a1", "u1", [{ type: "text", text: "working" }])),
      // Abandoned tree branch off u1 (never on the path to the leaf).
      JSON.stringify(user("uX", "u1", "abandoned tangent")),
      JSON.stringify(user("u2", "a1", "continue")),
      JSON.stringify(assistant("a2", "u2", [{ type: "text", text: "done" }])),
    ].join("\n");
    const { header: h, entries } = parseSessionLines(lines);
    assert.equal(h?.id, "s");
    assert.equal(entries.length, 5);
    const { branch, leafId } = activeBranchFromEntries(entries);
    assert.deepEqual(branch.map((e) => e.id), ["u1", "a1", "u2", "a2"]);
    assert.equal(leafId, "a2");
  });

  it("honors an explicit leaf override", () => {
    const entries = [user("u1", null, "a"), assistant("a1", "u1", []), user("uX", "u1", "b")];
    const { branch } = activeBranchFromEntries(entries, "a1");
    assert.deepEqual(branch.map((e) => e.id), ["u1", "a1"]);
  });
});

describe("isAnnotationLike", () => {
  it("accepts the pi-ledger shape and rejects impostors", () => {
    const good = (annotationEntry("c1", null, "a1", "g").data as unknown);
    assert.equal(isAnnotationLike(good), true);
    assert.equal(isAnnotationLike({ schema_version: 2 }), false);
    assert.equal(isAnnotationLike(null), false);
  });
});

describe("loadLineageLedger", () => {
  it("folds ancestor annotations and counts uncovered rounds on the live branch", () => {
    const s1 = [
      JSON.stringify({ type: "session", id: "s1", timestamp: "t", cwd: "/x" }),
      JSON.stringify(user("u1", null, "first")),
      JSON.stringify(annotationEntry("c1", "u1", "u1", "old goal")),
    ].join("\n");
    const live: SessionEntry[] = [
      user("u1", null, "first"),
      annotationEntry("c1", "u1", "u1", "old goal"),
      user("u2", "c1", "more work"),
      assistant("a2", "u2", [{ type: "text", text: "did it" }]),
      user("u3", "a2", "even more"),
      assistant("a3", "u3", [{ type: "text", text: "did that" }]),
    ];
    const fs = {
      existsSync: (p: string) => p === "/s/s1.jsonl",
      readFileSync: (p: string, _e: "utf8") => {
        assert.equal(p, "/s/s1.jsonl");
        return s1;
      },
    };
    const out = loadLineageLedger("/s/s2.jsonl", live, { ...fs, maxLineageDepth: 4 });
    // Ancestor file itself is not the current file, so no parentSession walk;
    // deltas come from the live branch only here (c1 appears once).
    assert.equal(out.deltas.length, 1);
    assert.equal(out.lastCoverageEndId, "u1");
    // u2/a2 and u3/a3 are uncovered -> 2 assistant rounds.
    assert.equal(out.uncoveredRounds, 2);
    assert.deepEqual(out.lineageFiles, ["/s/s2.jsonl"]);
  });

  it("walks header.parentSession ancestry oldest-first", () => {
    const s1 = [
      JSON.stringify({ type: "session", id: "s1", timestamp: "t", cwd: "/x" }),
      JSON.stringify(user("u1", null, "first")),
      JSON.stringify(annotationEntry("c1", "u1", "u1", "goal one")),
    ].join("\n");
    const s2 = [
      JSON.stringify({ type: "session", id: "s2", timestamp: "t", cwd: "/x", parentSession: "/s/s1.jsonl" }),
      JSON.stringify(user("u9", null, "continued")),
      JSON.stringify(annotationEntry("c2", "u9", "u9", "goal two")),
    ].join("\n");
    const s3 = [
      JSON.stringify({ type: "session", id: "s3", timestamp: "t", cwd: "/x", parentSession: "/s/s2.jsonl" }),
      JSON.stringify(user("u9", null, "continued")),
    ].join("\n");
    const store = new Map([["/s/s1.jsonl", s1], ["/s/s2.jsonl", s2], ["/s/s3.jsonl", s3]]);
    const fs = {
      existsSync: (p: string) => store.has(p) || p === "/s/s3.jsonl",
      readFileSync: (p: string, _e: "utf8") => {
        const v = store.get(p);
        if (!v) throw new Error(`missing ${p}`);
        return v;
      },
    };
    const live: SessionEntry[] = [user("u9", null, "continued")];
    const out = loadLineageLedger("/s/s3.jsonl", live, { ...fs, maxLineageDepth: 8 });
    assert.deepEqual(out.lineageFiles, ["/s/s1.jsonl", "/s/s2.jsonl", "/s/s3.jsonl"]);
    assert.equal(out.deltas.length, 2);
    assert.equal(out.deltas[0].data.rolling_state.goal, "goal one");
    assert.equal(out.lastCoverageEndId, "u9");
    assert.equal(out.uncoveredRounds, 0);
  });

  it("stops at missing parents and caps depth", () => {
    const out = loadLineageLedger("/s/gone.jsonl", [user("u1", null, "hi")], {
      existsSync: () => false,
      readFileSync: () => { throw new Error("unreachable"); },
      maxLineageDepth: 2,
    });
    assert.equal(out.deltas.length, 0);
    assert.equal(out.lastCoverageEndId, null);
    assert.equal(out.uncoveredRounds, 0);
  });
});

describe("extractTailMessages", () => {
  const branch: SessionEntry[] = [
    user("u1", null, "task one"),
    assistant("a1", "u1", [{ type: "toolCall", id: "t1", name: "read", arguments: { path: "a.ts" } }]),
    toolResult("r1", "a1", "t1", "contents"),
    assistant("a1b", "r1", [{ type: "text", text: "noted" }]),
    user("u2", "a1b", "task two"),
    assistant("a2", "u2", [
      { type: "thinking", thinking: "hmm two" },
      { type: "toolCall", id: "t2", name: "bash", arguments: { command: "npm test" } },
    ]),
    toolResult("r2", "a2", "t2", "ok"),
    assistant("a2b", "r2", [{ type: "text", text: "done two" }]),
  ];

  it("lifts the last N complete rounds with pairing intact", () => {
    const tail = extractTailMessages(branch, 1);
    assert.deepEqual(tail.entries.map((e) => e.id), ["u2", "a2", "r2", "a2b"]);
    assert.equal(tail.finalThinking, "hmm two");
    assert.equal(hasOrphanedToolResult(tail.entries), false);
  });

  it("returns everything when rounds exceed history", () => {
    const tail = extractTailMessages(branch, 9);
    assert.equal(tail.entries.length, 8);
  });

  it("collects touched tool paths", () => {
    const tail = extractTailMessages(branch, 2);
    assert.ok(tail.touchedPaths.includes("a.ts"));
  });

  it("drops a dangling live-edge toolCall", () => {
    const live: SessionEntry[] = [
      ...branch,
      user("u3", "a2b", "task three"),
      assistant("a3", "u3", [{ type: "toolCall", id: "t3", name: "bash", arguments: { command: "sleep 60" } }]),
    ];
    const tail = extractTailMessages(live, 1);
    assert.deepEqual(tail.entries.map((e) => e.id), ["u3"]);
    assert.equal(hasUnresolvedToolCalls(live), true);
    assert.equal(hasUnresolvedToolCalls(branch), false);
  });
});

describe("findRoundBoundaryStart", () => {
  it("starts at the user boundary, excluding pre-window orphans", () => {
    const msgs = [
      toolResult("r0", null, "t0", "early"),
      user("u1", "r0", "q"),
      assistant("a1", "u1", [{ type: "text", text: "a" }]),
    ];
    assert.equal(findRoundBoundaryStart(msgs, 1), 1);
  });

  it("extractTailMessages drops a leading orphan when rounds exceed history", () => {
    const branch: SessionEntry[] = [
      toolResult("r0", null, "t0", "early"),
      user("u1", "r0", "q"),
      assistant("a1", "u1", [{ type: "text", text: "a" }]),
    ];
    const tail = extractTailMessages(branch, 9);
    assert.deepEqual(tail.entries.map((e) => e.id), ["u1", "a1"]);
    assert.equal(hasOrphanedToolResult(tail.entries), false);
  });
});

describe("countCompletedRounds", () => {
  it("counts assistant messages", () => {
    assert.equal(countCompletedRounds([user("u", null, "x")]), 0);
    assert.equal(countCompletedRounds([assistant("a", null, [])]), 1);
  });
});
```

