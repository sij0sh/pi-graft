import type { ReducedGraft, RollingState } from "../shared/schema.ts";

/**
 * Retcon-free text renderers shared by the fork compiler (Turn 1 goal
 * block) and the `session_before_compact` ledger summary.
 */

export interface ForkItem {
  kind: string;
  text: string;
  reason?: string;
}

type RollingView = Pick<RollingState, "in_progress" | "next_step"> &
  Partial<Pick<RollingState, "open_issues" | "completed">>;

const MAX_COMPLETED_IN_GOAL = 5;

const bullets = (items: readonly string[]): string => items.map((x) => `- ${x}`).join("\n");

/** Plain-style Turn 1 (plain/low beats heavy contract headers). */
export function buildGoalBlock(
  goal: string,
  rolling: RollingView | null,
  active: ForkItem[],
  reactivated: ForkItem[],
  userHint?: string,
): string {
  const parts: string[] = [goal];
  const completed = rolling?.completed ?? [];
  if (completed.length > 0) {
    parts.push(`Already done:\n${bullets(completed.slice(-MAX_COMPLETED_IN_GOAL))}`);
  }
  if (rolling && rolling.in_progress.length > 0) {
    parts.push(`In progress on disk:\n${bullets(rolling.in_progress)}`);
  }
  const openIssues = rolling?.open_issues ?? [];
  if (openIssues.length > 0) {
    parts.push(`Open issues (unresolved):\n${bullets(openIssues)}`);
  }
  const decisions = active.filter((i) => i.kind === "decision");
  if (decisions.length > 0) {
    parts.push(`Settled decisions:\n${bullets(decisions.map((d) => d.text))}`);
  }
  const deadEnds = [...active, ...reactivated].filter((i) => i.kind === "dead_end");
  if (deadEnds.length > 0) {
    parts.push(
      `Abandoned approaches (do not repeat):\n${bullets(deadEnds.map((x) => `${x.text}${x.reason ? ` (${x.reason})` : ""}`))}`,
    );
  }
  if (rolling?.next_step) parts.push(`Next step: ${rolling.next_step}`);
  if (userHint?.trim()) parts.push(`Additional focus: ${userHint.trim()}`);
  return parts.join("\n\n");
}

export interface FileOpsView {
  read?: Iterable<string>;
  written?: Iterable<string>;
  edited?: Iterable<string>;
}

export interface LedgerSummaryOptions {
  focus?: string;
  fileOps?: FileOpsView;
  /** Shown when the ledger trails the live branch (overflow path). */
  uncoveredRounds?: number;
}

const MAX_FILE_OPS = 40;

/** Deterministic markdown compaction summary rendered from the reduced ledger (zero LLM). */
export function renderLedgerSummary(reduced: ReducedGraft, opts: LedgerSummaryOptions = {}): string {
  const rs = reduced.rolling_state;
  const sections: string[] = ["# Session state (pi-graft ledger)"];
  const section = (title: string, items: readonly string[]): void => {
    if (items.length > 0) sections.push(`## ${title}\n${bullets(items)}`);
  };
  if (rs.goal.trim()) sections.push(`## Goal\n${rs.goal.trim()}`);
  section("Completed", rs.completed);
  section("In progress", rs.in_progress);
  section("Open issues", rs.open_issues);
  section(
    "Settled decisions",
    reduced.decisions.filter((d) => d.status === "active").map((d) => `${d.id}: ${d.statement}`),
  );
  section(
    "Invariants",
    reduced.invariants.map((v) => (v.authority === "human" ? v.statement : `${v.statement} (assistant-derived)`)),
  );
  section("Pitfalls", reduced.pitfalls.map((p) => p.statement));
  section("Abandoned approaches (do not repeat)", reduced.dead_ends.map((x) => `${x.approach} (${x.reason})`));
  section("Key files", reduced.key_files.map((k) => `${k.path} [${k.role}]`));
  if (opts.fileOps) {
    const fmt = (label: string, paths: Iterable<string> | undefined): string | undefined => {
      const list = paths ? [...paths].sort().slice(0, MAX_FILE_OPS) : [];
      return list.length > 0 ? `${label}: ${list.join(", ")}` : undefined;
    };
    const ops = [
      fmt("Edited", opts.fileOps.edited),
      fmt("Written", opts.fileOps.written),
      fmt("Read", opts.fileOps.read),
    ].filter((x): x is string => Boolean(x));
    section("Files touched in compacted span", ops);
  }
  if (opts.uncoveredRounds && opts.uncoveredRounds > 0) {
    sections.push(
      `_Note: the last ${opts.uncoveredRounds} round(s) before this point were not yet annotated; re-check recent work on disk._`,
    );
  }
  if (rs.next_step.trim()) sections.push(`## Next step\n${rs.next_step.trim()}`);
  if (opts.focus?.trim()) sections.push(`## Additional focus\n${opts.focus.trim()}`);
  return sections.join("\n\n");
}
