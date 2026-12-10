import { randomUUID } from "node:crypto";
import { copyFileSync, mkdirSync, mkdtempSync, renameSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { type SessionEntry, SessionManager } from "@earendil-works/pi-coding-agent";
import {
  approxTokens,
  type CuratedCheckpoint,
  compileSession,
  gitState,
  type Msg,
  type ThinkingLevel as RetconThinking,
  resolveDialect,
} from "retcon";
import { isBinaryFile } from "retcon/manifest";
import type { NativeSummaryMode } from "./config.ts";
import { listDirtyFiles } from "./git.ts";
import { extractTailMessages, lastMessageEntryId, loadLineageEntries } from "./lineage.ts";
import { type NativeSummarizer, nativeSummaryInput } from "./native-summary.ts";
import { sanitizeForContext } from "./normalize.ts";
import { queryRememberContext } from "./remember.ts";
import { buildGoalBlock } from "./render.ts";
import {
  ENTRY_CUSTOM_TYPE,
  ENTRY_SCHEMA_VERSION,
  type GraftEntry,
  isEmptyReduced,
  type ReducedGraft,
  reduceGraftEntries,
  SEED_PRODUCER,
  selectForFork,
} from "./schema.ts";
import { recoverFromPriorSlices } from "./slices.ts";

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
  /** Token budget for prior-slice primer lines (recover_hints). */
  maxRecoveredTokens?: number;
  /** Pi native summary under `Earlier context:` (brief step 1). */
  nativeSummary?: NativeSummaryInput;
}

export interface NativeSummaryInput {
  mode: NativeSummaryMode;
  maxTokens: number;
  /** Uncovered rounds past the last ledger entry that make the ledger stale. */
  staleRounds: number;
  /** Absent: no model to summarize with (mode then has no effect). */
  summarize?: NativeSummarizer;
  signal?: AbortSignal;
}

export interface NativeSummaryOutcome {
  reason: "always" | "empty_ledger" | "stale_ledger";
  status: "ok" | "failed" | "unavailable";
  chars?: number;
  rawChars?: number;
  clipped?: boolean;
  error?: string;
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
  /** Prior-slice indexes folded into the fork (empty when none). */
  recoveredSlices?: number[];
  /** Set when a native summary was wanted for this fork. */
  nativeSummary?: NativeSummaryOutcome;
}

/** Orient read slot candidate: an existing text file (retcon's extension + NUL-byte probe). */
export const isReadableOrientPath = (cwd: string, p: string): boolean =>
  Boolean(p) && !p.endsWith("/") && !isBinaryFile(join(cwd, p));

/**
 * Parent's live context (post latest compaction: summary + kept messages) on
 * retcon's approxTokens clock, so the shrink gate compares like with like.
 */
export function activeParentTokens(branch: readonly SessionEntry[]): number {
  let start = 0;
  let summaryTok = 0;
  for (let i = branch.length - 1; i >= 0; i -= 1) {
    const e = branch[i]!;
    if (e.type !== "compaction") continue;
    const c = e as { firstKeptEntryId?: string; summary?: string };
    const kept = c.firstKeptEntryId ? branch.findIndex((x) => x.id === c.firstKeptEntryId) : -1;
    start = kept >= 0 ? kept : i + 1;
    if (typeof c.summary === "string") summaryTok = Math.round(c.summary.length / 3.6);
    break;
  }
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

export { buildGoalBlock } from "./render.ts";

/** Why (if at all) this fork wants a native summary. */
export function nativeSummaryReason(
  mode: NativeSummaryMode,
  ledger: { entries: number; empty: boolean; uncoveredRounds: number },
  staleRounds: number,
): NativeSummaryOutcome["reason"] | undefined {
  if (mode === "off") return undefined;
  if (mode === "always") return "always";
  if (ledger.entries === 0 || ledger.empty) return "empty_ledger";
  if (ledger.uncoveredRounds > staleRounds) return "stale_ledger";
  return undefined;
}

/**
 * Decisions prior-slice recovery must not resurrect: every id/statement whose
 * latest status across the whole lineage is not active (or that an active
 * decision supersedes), plus decisions Turn 1 already carries.
 */
function settledDecisions(
  lineage: readonly GraftEntry[],
  inTurn1: readonly { id: string; statement: string }[],
): { ids: Set<string>; statements: Set<string> } {
  const byId = new Map<string, string>();
  const byStatement = new Map<string, string>();
  const superseded = new Set<string>();
  for (const entry of lineage) {
    for (const d of entry.decisions) {
      byId.set(d.id, d.status);
      byStatement.set(d.statement, d.status);
      if (d.supersedes) superseded.add(d.supersedes);
    }
  }
  const ids = new Set(superseded);
  for (const [id, status] of byId) if (status !== "active") ids.add(id);
  const statements = new Set(inTurn1.map((d) => d.statement));
  for (const [statement, status] of byStatement) if (status !== "active") statements.add(statement);
  return { ids, statements };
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
  const dirtyPaths = repo.repo ? listDirtyFiles(input.cwd) : [];
  const keyPaths = reduced.key_files.map((k) => k.path);
  const workingPaths = new Set<string>([...dirtyPaths, ...extractedTail.touchedPaths, ...keyPaths]);
  const forked = selectForFork(lineage, [...workingPaths]);

  // Step 1: Pi native summary when the ledger is empty/stale (or always).
  let earlierContext: string | undefined;
  let nativeOutcome: NativeSummaryOutcome | undefined;
  const ns = input.nativeSummary;
  const nsReason = ns
    ? nativeSummaryReason(
        ns.mode,
        { entries: loaded.entries.length, empty: isEmptyReduced(reduced), uncoveredRounds: loaded.uncoveredRounds },
        ns.staleRounds,
      )
    : undefined;
  if (ns && nsReason) {
    if (!ns.summarize) {
      nativeOutcome = { reason: nsReason, status: "unavailable" };
    } else {
      try {
        const span = nativeSummaryInput(input.branch, tailMessages.length);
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

  // Prior-slice recovery, only when the live model asked for it.
  const recovered = reduced.recover_hints
    ? recoverFromPriorSlices({
        sessionFile: input.sessionFile,
        cwd: input.cwd,
        hints: reduced.recover_hints,
        maxLineageDepth: input.maxLineageDepth ?? 16,
        maxRecoveredTokens: input.maxRecoveredTokens,
        lineage: loaded.branches,
        skipDecisions: settledDecisions(lineage, forked.decisions),
        skipDeadEnds: new Set(forked.dead_ends.map((x) => x.approach)),
      })
    : undefined;

  const files = Array.from(
    new Set([
      ...dirtyPaths,
      ...(recovered?.files ?? []),
      ...[...reduced.key_files]
        .sort((a, b) => roleRank(a.role) - roleRank(b.role) || a.path.localeCompare(b.path))
        .map((k) => k.path),
      ...(rem?.files ?? []),
    ]),
  )
    .filter((p) => isReadableOrientPath(input.cwd, p))
    .slice(0, 16);

  // Ledger invariants/pitfalls render in the brief (one renderer); only
  // `remember`'s graph-verified pitfalls ride as retcon verified_pitfalls.
  const verifiedPitfalls = (rem?.verifiedPitfalls ?? []).slice(0, 6);

  // retcon rejects a primer with neither diagnosis nor hypotheses: without
  // recovered conclusions, recovered decisions/dead ends go to Turn 1.
  const primer =
    recovered && recovered.hypotheses.length > 0
      ? {
          diagnosis: [],
          hypotheses: recovered.hypotheses,
          ...(recovered.decisions.length ? { decisions: recovered.decisions } : {}),
          ...(recovered.dead_ends.length ? { dead_ends: recovered.dead_ends } : {}),
          edit_plan: [],
        }
      : undefined;

  const dialect = resolveDialect({ provider: input.provider, model: input.model, thinking });
  const checkpoint: CuratedCheckpoint = {
    schema_version: 2,
    ...(repo.repo ? { repo: { root: input.cwd, head: repo.head, branch: repo.branch, dirty: repo.dirty } } : {}),
    task: {
      goal: buildGoalBlock(rawGoal, forked, {
        ...(earlierContext ? { earlierContext } : {}),
        ...(recovered && !primer ? { extraDecisions: recovered.decisions, extraDeadEnds: recovered.dead_ends } : {}),
        ...(input.userHint?.trim() ? { focus: input.userHint } : {}),
      }),
    },
    recommended_thinking: thinking,
    files,
    ...(verifiedPitfalls.length > 0 ? { verified_pitfalls: verifiedPitfalls } : {}),
    ...(primer ? { primer } : {}),
    // No tail-derived `think`: Turn 4 precedes the replayed tail, so the
    // tail's final thought would appear before the rounds that produced it.
    closing_anchor: {
      ...(primer
        ? {
            think:
              "Earlier context from prior slices is recovered but unverified against the current tree; files above were re-read live.",
          }
        : {}),
      say:
        `Context refreshed from session lineage.\n` +
        `- Branch: ${repo.repo ? `${repo.branch} @ ${repo.head.slice(0, 10)}${repo.dirty ? " (dirty)" : ""}` : "non-git"}\n` +
        `- Next: ${reduced.continuation.next_step.trim() || "continue current task"}`,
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
      maxTailTokens,
      refreshTailReads: true,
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
      recoveredSlices: recovered?.slices ?? [],
      ...(nativeOutcome ? { nativeSummary: nativeOutcome } : {}),
      thinkingStripped: dialect.kind !== "plaintext_inject",
      tailGuard: {
        engaged: (compiled.tailReport?.trimmed ?? 0) > 0,
        droppedToEmpty: tailMessages.length > 0 && compiled.tailMessages === 0,
      },
    };
  } finally {
    rmSync(tmpRoot, { recursive: true, force: true });
  }
}

/**
 * Appends the ledger watermark (and session name) to a compiled fork so the
 * ledger's first delta window starts after the synthetic prefix + spliced
 * tail instead of re-annotating them as uncovered (and as human-authored).
 */
export function seedFork(
  forkPath: string,
  sessionDir: string,
  reduced: ReducedGraft,
  meta: { gitHead: string | null; dirtyFiles: string[]; sessionName?: string },
): void {
  const manager = SessionManager.open(forkPath, sessionDir);
  const coverageEndId = lastMessageEntryId(manager.getBranch());
  if (!coverageEndId) return;
  // Hints are consumed by this fork; never carried forward in the seed.
  const { recover_hints: _consumed, ...carried } = reduced;
  const seed: GraftEntry = {
    schema_version: ENTRY_SCHEMA_VERSION,
    coverage_start_id: null,
    coverage_end_id: coverageEndId,
    has_human_turn: false,
    git_head: meta.gitHead,
    dirty_files: meta.dirtyFiles,
    producer_model: SEED_PRODUCER,
    ...structuredClone(carried),
  };
  manager.appendCustomEntry(ENTRY_CUSTOM_TYPE, seed);
  const name = meta.sessionName?.trim();
  if (name) manager.appendSessionInfo(name);
}
