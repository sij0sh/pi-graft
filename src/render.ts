import { normalizeReduced, type ReducedGraft } from "./schema.ts";

/**
 * One renderer, two consumers: the fork compiler's Turn 1 (`mode: "fork"`)
 * and the `session_before_compact` summary (`mode: "compact"`). Both draw
 * from the same reduced ledger checkpoint; they differ only in framing
 * (plain labels vs markdown headings) and in compact-only extras.
 */

export type CheckpointMode = "fork" | "compact";

export interface FileOpsView {
  read?: Iterable<string>;
  written?: Iterable<string>;
  edited?: Iterable<string>;
}

export interface CheckpointRenderOptions {
  /** Goal override (fork: resolved goal with fallbacks). Default: `continuation.goal`. */
  goal?: string;
  /** Native-summary text placed right after the goal block (`Earlier context`). */
  earlierContext?: string;
  /** Extra decision lines (e.g. recovered from prior slices). */
  extraDecisions?: readonly string[];
  /** Extra dead-end lines. */
  extraDeadEnds?: readonly string[];
  /** User focus / `/compact` custom instructions. */
  focus?: string;
  /** compact: files touched in the compacted span. */
  fileOps?: FileOpsView;
  /** compact: shown when the ledger trails the live branch (overflow path). */
  uncoveredRounds?: number;
  /** Extra pitfall lines (e.g. `remember` verified pitfalls). */
  extraPitfalls?: readonly string[];
}

const MAX_COMPLETED = 5;
const MAX_FILE_OPS = 40;

const bullets = (items: readonly string[]): string => items.map((x) => `- ${x}`).join("\n");

/** Renders the reduced ledger in the canonical section order. */
export function renderCheckpoint(
  reducedIn: ReducedGraft,
  mode: CheckpointMode,
  opts: CheckpointRenderOptions = {},
): string {
  const reduced = normalizeReduced(reducedIn);
  const fork = mode === "fork";
  const parts: string[] = fork ? [] : ["# Session state (pi-graft ledger)"];
  const block = (title: string, body: string): void => {
    if (!body.trim()) return;
    parts.push(fork ? `${title}:\n${body}` : `## ${title}\n${body}`);
  };
  const line = (title: string, text: string): void => {
    if (!text.trim()) return;
    parts.push(fork ? `${title}: ${text.trim()}` : `## ${title}\n${text.trim()}`);
  };
  const list = (title: string, items: readonly string[]): void => {
    if (items.length > 0) block(title, bullets(items));
  };

  const c = reduced.continuation;
  const rs = reduced.rolling_state;

  // 1. Goal / approach / next
  const goal = (opts.goal ?? c.goal).trim();
  if (goal) parts.push(fork ? goal : `## Goal\n${goal}`);
  line("Approach", c.approach);
  list("Already done", fork ? rs.completed.slice(-MAX_COMPLETED) : rs.completed);
  list("In progress on disk", rs.in_progress);
  line("Next step", c.next_step);

  // 2. Earlier context (native summary)
  if (opts.earlierContext?.trim()) block("Earlier context", opts.earlierContext.trim());

  // 3. Critical context
  list(
    "Critical context",
    reduced.critical_context.map((x) => x.text),
  );

  // 4. Decisions (with why)
  const successor = new Map(
    reduced.decisions.filter((d) => d.status === "active" && d.supersedes).map((d) => [d.supersedes!, d.id]),
  );
  list("Settled decisions", [
    ...reduced.decisions
      .filter((d) => d.status === "active")
      .map((d) => `${d.id}: ${d.statement}${d.why ? ` (why: ${d.why})` : ""}`),
    ...(opts.extraDecisions ?? []),
    // Retired ids as one-liners: every id the session used stays resolvable.
    ...reduced.decisions
      .filter((d) => d.status !== "active")
      .map((d) => {
        const by = successor.get(d.id);
        return `${d.id} (${d.status}${by ? ` by ${by}` : ""}): ${d.statement}`;
      }),
  ]);

  // 5. Dead ends
  list("Abandoned approaches (do not repeat)", [
    ...reduced.dead_ends.map((x) => `${x.approach} (${x.reason})`),
    ...(opts.extraDeadEnds ?? []),
  ]);

  // 6. Verification
  list(
    "Verification",
    reduced.verification.map((v) => {
      const cmd = v.command ? `\`${v.command}\`` : "";
      const res = v.result ? ` → ${v.result}` : "";
      const head = cmd ? `${cmd}${res}` : v.text;
      const tail = cmd && v.text !== v.command ? ` — ${v.text}` : "";
      return `[${v.status}] ${head}${tail}`;
    }),
  );

  // 7. Modified files
  list(
    "Modified files",
    reduced.modified_files.map((m) => (m.change ? `${m.path} — ${m.change}` : m.path)),
  );

  // 8. Open issues
  list("Open issues (unresolved)", rs.open_issues);

  // 9. Invariants
  list(
    "Invariants",
    reduced.invariants.map((v) => (v.authority === "human" ? v.statement : `${v.statement} (assistant-derived)`)),
  );

  // 10. Pitfalls
  list("Pitfalls", [
    ...reduced.pitfalls.filter((p) => p.status !== "superseded").map((p) => p.statement),
    ...(opts.extraPitfalls ?? []),
  ]);

  if (!fork) {
    list(
      "Key files",
      reduced.key_files.map((k) => `${k.path} [${k.role}]`),
    );
    if (opts.fileOps) {
      const fmt = (label: string, paths: Iterable<string> | undefined): string | undefined => {
        const files = paths ? [...paths].sort().slice(0, MAX_FILE_OPS) : [];
        return files.length > 0 ? `${label}: ${files.join(", ")}` : undefined;
      };
      list(
        "Files touched in compacted span",
        [
          fmt("Edited", opts.fileOps.edited),
          fmt("Written", opts.fileOps.written),
          fmt("Read", opts.fileOps.read),
        ].filter((x): x is string => Boolean(x)),
      );
    }
    if (opts.uncoveredRounds && opts.uncoveredRounds > 0) {
      parts.push(
        `_Note: the last ${opts.uncoveredRounds} round(s) before this point were not yet annotated; re-check recent work on disk._`,
      );
    }
  }

  line("Additional focus", opts.focus ?? "");
  return parts.join("\n\n");
}

/** Fork Turn 1 goal block: thin wrapper over `renderCheckpoint(…, "fork")`. */
export function buildGoalBlock(
  goal: string,
  reduced: ReducedGraft,
  opts: Omit<CheckpointRenderOptions, "goal"> = {},
): string {
  return renderCheckpoint(reduced, "fork", { ...opts, goal });
}

export interface LedgerSummaryOptions {
  focus?: string;
  fileOps?: FileOpsView;
  uncoveredRounds?: number;
}

/** Deterministic `/compact` summary: thin wrapper over `renderCheckpoint(…, "compact")` (zero LLM). */
export function renderLedgerSummary(reduced: ReducedGraft, opts: LedgerSummaryOptions = {}): string {
  return renderCheckpoint(reduced, "compact", opts);
}
