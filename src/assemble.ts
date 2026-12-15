import { randomUUID } from "node:crypto";
import { mkdirSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { SessionEntry } from "@earendil-works/pi-coding-agent";
import {
  approxTokens,
  type CuratedCheckpoint,
  compileSession,
  gitState,
  inferApiFor,
  type Msg,
  type ThinkingLevel as RetconThinking,
} from "@retcon/core";
import { seedFork } from "./fork-gate.ts";
import { listDirtyFiles, repoAliases } from "./git.ts";
import { activeCompactionSpan, extractTailMessages, loadLineageEntries } from "./lineage.ts";
import { sanitizeForContext } from "./normalize.ts";
import { resolveOrientPath } from "./orient.ts";
import { queryRememberContext } from "./remember.ts";
import { renderCheckpoint } from "./render.ts";
import { createReplayPlugin, resolveCriticalTools } from "./replay.ts";
import { reduceGraftEntries, selectForFork } from "./schema.ts";

export { compileAndGateFork } from "./fork-gate.ts";
export { resolveOrientPath } from "./orient.ts";

/**
 * Compiler assembly: whole-lineage ledger + `remember` enrichment + live
 * tail + replayed critical tool pairs -> a single `retcon.compileSession`
 * call, moved atomically into `sessionDir`.
 */

export interface SpliceBuildInput {
  cwd: string;
  sessionFile: string | undefined;
  sessionDir: string;
  branch: SessionEntry[];
  /** Pi api id for provider/model (e.g. "openai-responses"); inferred from the tail when omitted. */
  api?: string;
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
  /** Parent Pi session name; re-applied to the fork via `session_info`. */
  sessionName?: string;
}

export interface SpliceBuildResult {
  /** Final fork path inside the Pi session dir, ready to switch onto. */
  fork: string;
  /** Parent's active span on retcon's approxTokens clock (like-for-like shrink gate). */
  parentApproxTokens?: number;
  approxTokens: number;
  messageCount: number;
  files: string[];
  gitRepo: boolean;
  tailAppended: number;
  thinkingStripped: boolean;
  tailGuard: { engaged: boolean; droppedToEmpty: boolean };
}

/**
 * Parent's live context (post latest compaction: summary + kept messages) on
 * retcon's approxTokens clock, so the shrink gate compares like with like.
 */
export function activeParentTokens(branch: readonly SessionEntry[]): number {
  const { start, previousSummary } = activeCompactionSpan(branch);
  const summaryTok = previousSummary ? Math.round(previousSummary.length / 3.6) : 0;
  const msgs = branch
    .slice(start)
    .filter((e) => e.type === "message")
    .map((e) => (e as { message: unknown }).message as Msg);
  return summaryTok + approxTokens(msgs);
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

function firstUserGoal(branch: readonly SessionEntry[], cwd: string): string {
  for (const entry of branch) {
    if (entry.type !== "message") continue;
    const msg = entry.message as unknown as Record<string, unknown>;
    if (msg.role !== "user") continue;
    const content = msg.content;
    let text = "";
    if (typeof content === "string") {
      text = content;
    } else if (Array.isArray(content)) {
      text = content
        .filter(
          (b): b is Record<string, unknown> => isRecordBlock(b) && b.type === "text" && typeof b.text === "string",
        )
        .map((b) => b.text as string)
        .join("\n");
    }
    const clean = sanitizeForContext(text.trim(), cwd);
    if (clean) return clean.length > 500 ? `${clean.slice(0, 497).trimEnd()}…` : clean;
  }
  return "";
}

function forkFileName(): string {
  const ts = new Date().toISOString().replace(/[:.]/g, "-");
  return `${ts}_${randomUUID()}.jsonl`;
}

export async function compileSplicedFork(input: SpliceBuildInput): Promise<SpliceBuildResult> {
  const thinking = mapThinkingLevel(input.thinking);
  const maxTailTokens = input.maxTailTokens ?? 16_000;
  const loaded = loadLineageEntries(input.sessionFile, input.branch, {
    maxLineageDepth: input.maxLineageDepth ?? 16,
  });
  const lineage = loaded.entries.map((e) => e.data);
  const reduced = reduceGraftEntries(lineage);

  const extractedTail = extractTailMessages(input.branch, input.tailRounds);
  // retcon owns pair integrity and single-round overflow trimming
  // (prepareTail inside compileSession); pi-graft passes the tail through.
  const tailMessages: Msg[] = extractedTail.messages;

  const repo = gitState(input.cwd);
  const aliases = repoAliases(input.cwd);
  const dirtyPaths = repo.repo ? listDirtyFiles(input.cwd) : [];
  const keyPaths = reduced.key_files.map((k) => resolveOrientPath(input.cwd, k.path, aliases) ?? k.path);
  const workingPaths = new Set<string>([...dirtyPaths, ...extractedTail.touchedPaths, ...keyPaths]);
  const forked = selectForFork(lineage, [...workingPaths]);
  const effectiveApi =
    typeof input.api === "string" && input.api.trim()
      ? input.api.trim()
      : inferApiFor(tailMessages, input.provider, input.model);

  const rawGoal =
    (reduced.continuation.goal.trim() ? reduced.continuation.goal : "") ||
    firstUserGoal(input.branch, input.cwd) ||
    (input.userHint?.trim() ? input.userHint.trim() : "") ||
    "Continue current session work.";

  const rem = input.rememberScript
    ? await queryRememberContext({
        cwd: input.cwd,
        goal: rawGoal,
        paths: [...workingPaths],
        script: input.rememberScript,
        timeoutMs: input.rememberTimeoutMs ?? 8_000,
      })
    : undefined;

  const { recordedCalls, promotedReadPaths } = resolveCriticalTools(
    forked.critical_tool_calls,
    loaded.branches.slice(0, -1),
    input.branch,
    tailMessages,
    input.cwd,
  );
  const replayPlugin = createReplayPlugin(recordedCalls);

  const files = Array.from(
    new Set(
      [
        ...dirtyPaths,
        ...promotedReadPaths,
        ...[...reduced.key_files]
          .sort((a, b) => roleRank(a.role) - roleRank(b.role) || a.path.localeCompare(b.path))
          .map((k) => k.path),
        ...(rem?.files ?? []),
      ]
        .map((p) => resolveOrientPath(input.cwd, p, aliases))
        .filter((p): p is string => Boolean(p)),
    ),
  ).slice(0, 16);

  const humanInvariants = forked.invariants.filter((v) => v.authority === "human").map((v) => v.statement);
  const verifiedPitfalls = (rem?.verifiedPitfalls ?? []).slice(0, 6);
  const turn1Goal = input.userHint?.trim() ? `${rawGoal}\n\nAdditional focus: ${input.userHint.trim()}` : rawGoal;
  const branchLine = repo.repo
    ? `${repo.branch} @ ${repo.head.slice(0, 10)}${repo.dirty ? " (dirty)" : ""}`
    : "non-git";
  const brief = renderCheckpoint(forked, "fork", {
    goal: rawGoal,
    ...(input.userHint?.trim() ? { focus: input.userHint } : {}),
  });

  const checkpoint: CuratedCheckpoint = {
    schema_version: 2,
    ...(repo.repo ? { repo: { root: input.cwd, head: repo.head, branch: repo.branch, dirty: repo.dirty } } : {}),
    task: { goal: turn1Goal },
    recommended_thinking: thinking,
    files,
    ...(humanInvariants.length > 0 ? { verified_invariants: humanInvariants } : {}),
    ...(verifiedPitfalls.length > 0 ? { verified_pitfalls: verifiedPitfalls } : {}),
    // Turn 3 carries the background checkpoint summary right after live reads + replayed tool outputs.
    closing_anchor: {
      say: `Context refreshed from session lineage (${branchLine}).\n\n${brief}`,
    },
    options: { maxReadBytes: 48_000, prompt_style: "plain" },
  };

  const compiled = await compileSession({
    cwd: input.cwd,
    checkpoint,
    format: "jsonl",
    tail: tailMessages,
    tailPrune: true,
    maxTailTokens,
    refreshTailReads: true,
    includeGitDiff: repo.dirty,
    parentSession: input.sessionFile,
    ...(replayPlugin ? { plugins: [replayPlugin] } : {}),
    target: {
      harness: "pi",
      // No forced dialect: @retcon/core resolves from { api, provider, model, thinking }
      // (and fails closed on a signed api under plaintext_inject), so the two
      // layers cannot lock in a stale name/heuristic.
      ...(effectiveApi ? { api: effectiveApi } : {}),
      provider: input.provider,
      model: input.model,
      thinking,
    },
  });
  if (!compiled.jsonl) throw new Error("retcon did not emit fork jsonl");

  // Stage inside the destination dir and rename: fork creation stays atomic
  // on the destination filesystem without a temp tree or cross-device move.
  mkdirSync(input.sessionDir, { recursive: true });
  const dest = join(input.sessionDir, forkFileName());
  const staging = `${dest}.tmp-${randomUUID()}`;
  try {
    writeFileSync(staging, compiled.jsonl, "utf8");
    renameSync(staging, dest);
  } catch (error) {
    rmSync(staging, { force: true });
    throw error;
  }
  seedFork(dest, input.sessionDir, reduced, {
    gitHead: repo.repo ? repo.head : null,
    dirtyFiles: dirtyPaths,
    sessionName: input.sessionName,
  });

  return {
    fork: dest,
    parentApproxTokens: activeParentTokens(input.branch),
    approxTokens: compiled.approxTokens,
    messageCount: compiled.messageCount,
    files: compiled.files,
    gitRepo: compiled.gitRepo,
    tailAppended: compiled.tailMessages,
    thinkingStripped: compiled.dialect !== "plaintext_inject",
    tailGuard: {
      engaged: (compiled.tailReport?.trimmed ?? 0) > 0,
      droppedToEmpty: tailMessages.length > 0 && compiled.tailMessages === 0,
    },
  };
}
