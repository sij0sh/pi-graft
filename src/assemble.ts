import { randomUUID } from "node:crypto";
import { mkdirSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { type SessionEntry, SessionManager } from "@earendil-works/pi-coding-agent";
import {
  apiFor,
  approxTokens,
  type CuratedCheckpoint,
  compileSession,
  gitState,
  inferApiFor,
  type Msg,
  prepareTail,
  type ThinkingLevel as RetconThinking,
  resolveDialect,
} from "@retcon/core";
import { seedFork } from "./fork-gate.ts";
import { listDirtyFiles, repoAliases } from "./git.ts";
import { extractTailMessages, loadLineageEntries } from "./lineage.ts";
import {
  activeCompactionSpan,
  type NativeSummaryInput,
  type NativeSummaryOutcome,
  nativeSummaryInput,
  nativeSummaryReason,
  survivingTailDropCount,
} from "./native-summary.ts";
import { sanitizeForContext } from "./normalize.ts";
import { resolveOrientPath } from "./orient.ts";
import { queryRememberContext } from "./remember.ts";
import { buildGoalBlock } from "./render.ts";
import { isEmptyReduced, reduceGraftEntries, selectForFork } from "./schema.ts";

export { compileAndGateFork } from "./fork-gate.ts";
export { resolveOrientPath } from "./orient.ts";

/**
 * Compiler assembly: whole-lineage ledger + `remember` enrichment + live
 * tail -> a single `retcon.compileSession({ tail, refreshTailReads, ... })`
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
  /** Pi native summary under `Earlier context:` (brief step 1). */
  nativeSummary?: NativeSummaryInput;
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
  /** Set when a native summary was wanted for this fork. */
  nativeSummary?: NativeSummaryOutcome;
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
  // Explicit api wins; else infer from the tail so the local dialect decision
  // (native-summary prep, thinkingStripped) and retcon's cannot drift apart.
  const effectiveApi =
    typeof input.api === "string" && input.api.trim()
      ? input.api.trim()
      : inferApiFor(tailMessages, input.provider, input.model);
  const dialect = resolveDialect({
    ...(effectiveApi ? { api: effectiveApi } : {}),
    provider: input.provider,
    model: input.model,
    thinking,
  });

  // Step 1: Pi native summary (always by default, or fallback when empty/stale).
  let earlierContext: string | undefined;
  let nativeOutcome: NativeSummaryOutcome | undefined;
  const ns = input.nativeSummary;
  const nsReason = ns
    ? nativeSummaryReason(
        ns.mode,
        {
          entries: loaded.entries.length,
          empty: isEmptyReduced(reduced),
          uncoveredRounds: loaded.uncoveredRounds,
        },
        ns.staleRounds,
      )
    : undefined;
  if (ns && nsReason) {
    if (!ns.summarize) {
      nativeOutcome = { reason: nsReason, status: "unavailable" };
    } else {
      try {
        const prepared =
          tailMessages.length > 0
            ? prepareTail(tailMessages, {
                dialect: thinking === "off" ? "none" : dialect.kind,
                prune: true,
                maxTailTokens,
                // Same identity compileSession stamps, so signed-api stripping here matches the fork.
                closingIdentity: {
                  api: effectiveApi ?? apiFor(input.provider, input.model),
                  provider: input.provider,
                  model: input.model,
                },
              })
            : { messages: [] as Msg[] };
        const dropTail = survivingTailDropCount(tailMessages, prepared.messages);
        const span = nativeSummaryInput(input.branch, dropTail);
        if (span.messages.length === 0 && !span.previousSummary) throw new Error("nothing to summarize");
        const out = await ns.summarize({ ...span, maxTokens: ns.maxTokens, signal: ns.signal });
        earlierContext = out.text;
        nativeOutcome = {
          reason: nsReason,
          status: "ok",
          chars: out.text.length,
          rawChars: out.rawChars,
          clipped: out.clipped,
        };
      } catch (error) {
        // Fail closed: the brief goes out without it.
        nativeOutcome = {
          reason: nsReason,
          status: "failed",
          error: error instanceof Error ? error.message : String(error),
        };
      }
    }
  }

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

  const files = Array.from(
    new Set(
      [
        ...dirtyPaths,
        ...[...reduced.key_files]
          .sort((a, b) => roleRank(a.role) - roleRank(b.role) || a.path.localeCompare(b.path))
          .map((k) => k.path),
        ...(rem?.files ?? []),
      ]
        .map((p) => resolveOrientPath(input.cwd, p, aliases))
        .filter((p): p is string => Boolean(p)),
    ),
  ).slice(0, 16);

  // Ledger invariants/pitfalls render in the brief (one renderer); only
  // `remember`'s graph-verified pitfalls ride as retcon verified_pitfalls.
  const verifiedPitfalls = (rem?.verifiedPitfalls ?? []).slice(0, 6);

  const checkpoint: CuratedCheckpoint = {
    schema_version: 2,
    ...(repo.repo ? { repo: { root: input.cwd, head: repo.head, branch: repo.branch, dirty: repo.dirty } } : {}),
    task: {
      goal: buildGoalBlock(rawGoal, forked, {
        ...(earlierContext ? { earlierContext } : {}),
        ...(input.userHint?.trim() ? { focus: input.userHint } : {}),
      }),
    },
    recommended_thinking: thinking,
    files,
    ...(verifiedPitfalls.length > 0 ? { verified_pitfalls: verifiedPitfalls } : {}),
    // No tail-derived `think`: Turn 4 precedes the replayed tail, so the
    // tail's final thought would appear before the rounds that produced it.
    closing_anchor: {
      say:
        `Context refreshed from session lineage.\n` +
        `- Branch: ${repo.repo ? `${repo.branch} @ ${repo.head.slice(0, 10)}${repo.dirty ? " (dirty)" : ""}` : "non-git"}\n` +
        `- Next: ${reduced.continuation.next_step.trim() || "continue current task"}`,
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
    ...(nativeOutcome ? { nativeSummary: nativeOutcome } : {}),
    thinkingStripped: compiled.dialect !== "plaintext_inject",
    tailGuard: {
      engaged: (compiled.tailReport?.trimmed ?? 0) > 0,
      droppedToEmpty: tailMessages.length > 0 && compiled.tailMessages === 0,
    },
  };
}
