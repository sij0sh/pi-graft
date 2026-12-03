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
import type { SessionEntry, SessionMessageEntry } from "@earendil-works/pi-coding-agent";
import {
  extractTailMessages,
  guardSinglePromptOverflow,
  loadLineageEntries,
} from "../shared/lineage.ts";
import { reduceReelEntries, selectForFork } from "../shared/schema.ts";
import { estimateTextTokens, sanitizeForContext } from "../shared/normalize.ts";
import { listDirtyFiles } from "../shared/git.ts";
import { queryRememberCheckpoint } from "./remember.ts";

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
  tailGuard: { engaged: boolean; droppedToEmpty: boolean };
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
        .filter((b): b is Record<string, unknown> => isRecordBlock(b) && b.type === "text" && typeof b.text === "string")
        .map((b) => b.text as string)
        .join("\n");
    }
    const clean = sanitizeForContext(text.trim(), cwd);
    if (clean) return clean.length > 500 ? `${clean.slice(0, 497).trimEnd()}…` : clean;
  }
  return "";
}

interface ForkItem {
  kind: string;
  text: string;
  reason?: string;
}

/** Plain-style Turn 1 (plain/low beats heavy contract headers). */
export function buildGoalBlock(
  goal: string,
  rolling: { in_progress: string[]; next_step: string } | null,
  active: ForkItem[],
  reactivated: ForkItem[],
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

function tailTextLength(entries: readonly SessionMessageEntry[]): number {
  let chars = 0;
  for (const e of entries) {
    const msg = e.message as { content?: unknown };
    const content = msg.content;
    if (typeof content === "string") chars += content.length;
    else if (Array.isArray(content)) {
      for (const b of content) {
        if (isRecordBlock(b) && b.type === "text" && typeof b.text === "string") chars += b.text.length;
      }
    }
  }
  return Math.ceil(chars / 4);
}

export async function compileSplicedFork(input: SpliceBuildInput): Promise<SpliceBuildResult> {
  const thinking = mapThinkingLevel(input.thinking);
  const maxTailTokens = input.maxTailTokens ?? 16_000;
  const loaded = loadLineageEntries(input.sessionFile, input.branch, {
    maxLineageDepth: input.maxLineageDepth ?? 16,
  });
  const lineage = loaded.entries.map((e) => e.data);
  const reduced = reduceReelEntries(lineage);

  const extractedTail = extractTailMessages(input.branch, input.tailRounds);
  // In-package single-prompt autonomous guard (retcon fix out of scope):
  // slice trailing assistant-step groups back-to-front to fit maxTailTokens,
  // inserting the minimal Continue bridge, or drop to [] + warn downstream.
  const guard = guardSinglePromptOverflow(extractedTail.entries, tailTextLength, maxTailTokens);
  const tailEntries = guard.entries;
  const tailMessages = tailEntries.map((e) => e.message as unknown as Msg);
  void estimateTextTokens;

  const repo = gitState(input.cwd);
  const dirtyPaths = repo.repo ? listDirtyFiles(input.cwd) : [];
  const keyPaths = reduced.key_files.map((k) => k.path);
  const workingPaths = new Set<string>([
    ...dirtyPaths,
    ...extractedTail.touchedPaths,
    ...keyPaths,
  ]);
  const forked = selectForFork(lineage, [...workingPaths]);
  const toItems = (): { active: ForkItem[]; reactivated: ForkItem[] } => {
    const active: ForkItem[] = [
      ...forked.decisions.map((d) => ({ kind: "decision", text: `${d.id}: ${d.statement}` })),
      ...forked.pitfalls.map((p) => ({ kind: "pitfall", text: p.statement })),
      ...forked.invariants.map((v) => ({ kind: "invariant", text: v.statement })),
      ...forked.dead_ends.map((x) => ({ kind: "dead_end", text: x.approach, reason: x.reason })),
    ];
    return { active, reactivated: [] };
  };
  const { active, reactivated } = toItems();

  const rawGoal =
    (reduced.rolling_state?.goal.trim() ? reduced.rolling_state.goal : "") ||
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
      ...[...reduced.key_files]
        .sort((a, b) => roleRank(a.role) - roleRank(b.role) || a.path.localeCompare(b.path))
        .map((k) => k.path),
      ...(rem?.files ?? []),
    ]),
  ).slice(0, 16);

  const verifiedInvariants = [...reduced.invariants.map((i) => i.statement)].slice(0, 8);
  const verifiedPitfalls = [
    ...reduced.pitfalls.map((p) => p.statement),
    ...(rem?.verifiedPitfalls ?? []),
  ].slice(0, 6);

  const dialect = resolveDialect({ provider: input.provider, model: input.model, thinking });
  const checkpoint: CuratedCheckpoint = {
    schema_version: 2,
    ...(repo.repo
      ? { repo: { root: input.cwd, head: repo.head, branch: repo.branch, dirty: repo.dirty } }
      : {}),
    task: {
      goal: buildGoalBlock(rawGoal, reduced.rolling_state, active, reactivated, input.userHint),
    },
    recommended_thinking: thinking,
    files,
    ...(verifiedInvariants.length > 0 ? { verified_invariants: verifiedInvariants } : {}),
    ...(verifiedPitfalls.length > 0 ? { verified_pitfalls: verifiedPitfalls } : {}),
    closing_anchor: {
      ...(dialect.kind === "plaintext_inject" && extractedTail.finalThinking
        ? { think: extractedTail.finalThinking }
        : {}),
      say:
        `Context refreshed from session lineage.\n` +
        `- Branch: ${repo.repo ? `${repo.branch} @ ${repo.head.slice(0, 10)}${repo.dirty ? " (dirty)" : ""}` : "non-git"}\n` +
        `- Next: ${reduced.rolling_state?.next_step?.trim() || "continue current task"}`,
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

    return {
      fork: dest,
      approxTokens: compiled.approxTokens,
      messageCount: compiled.messageCount,
      files: compiled.files,
      gitRepo: compiled.gitRepo,
      tailAppended: compiled.tailMessages,
      thinkingStripped: dialect.kind !== "plaintext_inject",
      tailGuard: { engaged: guard.guardEngaged, droppedToEmpty: guard.droppedToEmpty },
    };
  } finally {
    rmSync(tmpRoot, { recursive: true, force: true });
  }
}
