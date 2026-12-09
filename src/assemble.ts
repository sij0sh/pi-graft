import { copyFileSync, mkdirSync, mkdtempSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { randomUUID } from "node:crypto";
import {
  apiFor,
  approxTokens,
  compileSession,
  gitState,
  resolveDialect,
  type CuratedCheckpoint,
  type Msg,
  type ThinkingLevel as RetconThinking,
} from "retcon";
import { SessionManager, type SessionEntry } from "@earendil-works/pi-coding-agent";
import {
  extractTailMessages,
  lastMessageEntryId,
  loadLineageEntries,
} from "./lineage.ts";
import {
  ENTRY_CUSTOM_TYPE,
  ENTRY_SCHEMA_VERSION,
  SEED_PRODUCER,
  reduceGraftEntries,
  selectForFork,
  type GraftEntryV1,
  type ReducedGraft,
} from "./schema.ts";
import { buildGoalBlock, type ForkItem } from "./render.ts";
import { sanitizeForContext } from "./normalize.ts";
import { listDirtyFiles } from "./git.ts";
import { queryRememberCheckpoint } from "./remember.ts";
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
}

/** Non-text artifacts never worth an orient read slot (retcon also NUL-probes on disk). */
const NON_TEXT_EXT =
  /\.(?:glb|gltf|png|jpe?g|webp|gif|bmp|ico|pdf|zip|gz|tar|bz2|xz|7z|wasm|bin|exe|dll|so|dylib|o|a|pyc|mp[34]|wav|ogg|mov|avi|ttf|otf|woff2?|sqlite3?|db)$/i;

export const isReadableOrientPath = (p: string): boolean => Boolean(p) && !p.endsWith("/") && !NON_TEXT_EXT.test(p);

function zeroUsage() {
  return {
    input: 0,
    output: 0,
    cacheRead: 0,
    cacheWrite: 0,
    totalTokens: 0,
    cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
  };
}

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
        .filter((b): b is Record<string, unknown> => isRecordBlock(b) && b.type === "text" && typeof b.text === "string")
        .map((b) => b.text as string)
        .join("\n");
    }
    const clean = sanitizeForContext(text.trim(), cwd);
    if (clean) return clean.length > 500 ? `${clean.slice(0, 497).trimEnd()}…` : clean;
  }
  return "";
}

export { buildGoalBlock } from "./render.ts";

/**
 * Decisions prior-slice recovery must not resurrect: every id/statement whose
 * latest status across the whole lineage is not active (or that an active
 * decision supersedes), plus decisions Turn 1 already carries.
 */
function settledDecisions(
  lineage: readonly GraftEntryV1[],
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

/**
 * Retcon's synthetic closing turn (a tail ending on a complete toolResult) is
 * emitted without Pi's required AssistantMessage usage. Fill it, plus any
 * other legacy usage-less assistant turn, before the fork is seeded: Pi reads
 * `usage.input` in the footer and `usage.totalTokens` in context estimation.
 */
export function normalizeForkAssistantMessages(
  forkPath: string,
  target: { provider: string; model: string },
  tailMessages = 0,
): number {
  const lines = readFileSync(forkPath, "utf8").split("\n");
  const api = apiFor(target.provider, target.model);
  const isMessageLine = (l: string) => {
    if (!l.trim()) return false;
    try {
      const e = JSON.parse(l) as Record<string, unknown>;
      return e.type === "message" && isRecordBlock(e.message);
    } catch {
      return false;
    }
  };
  const tailStart = tailMessages > 0 ? lines.filter(isMessageLine).length - tailMessages : Number.POSITIVE_INFINITY;
  let repaired = 0;
  let msgIdx = 0;
  for (let i = 0; i < lines.length; i += 1) {
    const line = lines[i]!;
    if (!line.trim()) continue;
    let entry: Record<string, unknown>;
    try {
      entry = JSON.parse(line) as Record<string, unknown>;
    } catch {
      continue;
    }
    if (entry.type !== "message" || !isRecordBlock(entry.message)) continue;
    const inTail = msgIdx >= tailStart;
    msgIdx += 1;
    const message = entry.message;
    if (message.role !== "assistant") continue;
    // Replayed tail turns carry the parent's provider usage: Pi would anchor the
    // fork's context estimate on the parent's pre-fork size. Zero them so Pi
    // anchors on the prefix's honest usage + trailing chars.
    if (!inTail && isRecordBlock(message.usage)) continue;
    entry.message = {
      ...message,
      api: typeof message.api === "string" && message.api ? message.api : api,
      provider: typeof message.provider === "string" && message.provider ? message.provider : target.provider,
      model: typeof message.model === "string" && message.model ? message.model : target.model,
      usage: zeroUsage(),
    };
    lines[i] = JSON.stringify(entry);
    repaired += 1;
  }
  if (repaired === 0) return 0;
  const tmp = `${forkPath}.tmp-${randomUUID()}`;
  try {
    writeFileSync(tmp, lines.join("\n"));
    renameSync(tmp, forkPath);
  } catch (err) {
    rmSync(tmp, { force: true });
    throw err;
  }
  return repaired;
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
  const workingPaths = new Set<string>([
    ...dirtyPaths,
    ...extractedTail.touchedPaths,
    ...keyPaths,
  ]);
  const forked = selectForFork(lineage, [...workingPaths]);
  const activeDecisions = forked.decisions.filter((d) => d.status === "active");
  // Turn 1 renders only decisions and dead ends; pitfalls/invariants travel
  // as verified_pitfalls / verified_invariants.
  const active: ForkItem[] = [
    ...activeDecisions.map((d) => ({ kind: "decision", text: `${d.id}: ${d.statement}` })),
    ...forked.dead_ends.map((x) => ({ kind: "dead_end", text: x.approach, reason: x.reason })),
  ];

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

  // Prior-slice recovery, only when the live model asked for it.
  const recovered = reduced.recover_hints
    ? recoverFromPriorSlices({
        sessionFile: input.sessionFile,
        cwd: input.cwd,
        hints: reduced.recover_hints,
        maxLineageDepth: input.maxLineageDepth ?? 16,
        maxRecoveredTokens: input.maxRecoveredTokens,
        lineage: loaded.branches,
        skipDecisions: settledDecisions(lineage, reduced.decisions.filter((d) => d.status === "active")),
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
    .filter(isReadableOrientPath)
    .slice(0, 16);

  const verifiedInvariants = [...forked.invariants.map((i) => i.statement)].slice(0, 8);
  const verifiedPitfalls = [
    ...forked.pitfalls.map((p) => p.statement),
    ...(rem?.verifiedPitfalls ?? []),
  ].slice(0, 6);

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
  if (recovered && !primer) {
    active.push(
      ...recovered.decisions.map((text) => ({ kind: "decision", text })),
      ...recovered.dead_ends.map((text) => ({ kind: "dead_end", text })),
    );
  }

  const dialect = resolveDialect({ provider: input.provider, model: input.model, thinking });
  const checkpoint: CuratedCheckpoint = {
    schema_version: 2,
    ...(repo.repo
      ? { repo: { root: input.cwd, head: repo.head, branch: repo.branch, dirty: repo.dirty } }
      : {}),
    task: {
      goal: buildGoalBlock(rawGoal, reduced.rolling_state, active, input.userHint),
    },
    recommended_thinking: thinking,
    files,
    ...(verifiedInvariants.length > 0 ? { verified_invariants: verifiedInvariants } : {}),
    ...(verifiedPitfalls.length > 0 ? { verified_pitfalls: verifiedPitfalls } : {}),
    ...(primer ? { primer } : {}),
    // No tail-derived `think`: Turn 4 precedes the replayed tail, so the
    // tail's final thought would appear before the rounds that produced it.
    closing_anchor: {
      ...(primer
        ? { think: "Earlier context from prior slices is recovered but unverified against the current tree; files above were re-read live." }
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
    normalizeForkAssistantMessages(dest, { provider: input.provider, model: input.model }, compiled.tailMessages);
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
  const seed: GraftEntryV1 = {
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
