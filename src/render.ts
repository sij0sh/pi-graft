import type { ReducedGraft } from "./schema.ts";

/**
 * One renderer, two consumers: the fork compiler's Turn 1 (`mode: "fork"`)
 * and the `session_before_compact` overflow shim (`mode: "compact"`).
 * Both draw from the same reduced ledger checkpoint; they differ only in
 * framing (plain labels vs markdown headings) and compact-only extras.
 */

export type CheckpointMode = "fork" | "compact";

export interface CheckpointRenderOptions {
  /** Goal override (fork: resolved goal with fallbacks). Default: `continuation.goal`. */
  goal?: string;
  /** User focus / `/compact` custom instructions. */
  focus?: string;
  /** compact: shown when the ledger trails the live branch (overflow path). */
  uncoveredRounds?: number;
  /** Extra pitfall lines (e.g. `remember` verified pitfalls). */
  extraPitfalls?: readonly string[];
  /** fork: key_files not preloaded in Turn 2a, rendered as a lightweight path index. */
  unloadedKeyFiles?: readonly ReducedGraft["key_files"][number][];
}

const MAX_COMPLETED = 12;

const bullets = (items: readonly string[]): string => items.map((x) => `- ${x}`).join("\n");

/** Renders the reduced ledger in the canonical section order. */
export function renderCheckpoint(
  reduced: ReducedGraft,
  mode: CheckpointMode,
  opts: CheckpointRenderOptions = {},
): string {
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

  // 2. Critical context
  list(
    "Critical context",
    reduced.critical_context.map((x) => x.text),
  );

  // 3. Decisions (with why)
  const successor = new Map(
    reduced.decisions.filter((d) => d.status === "active" && d.supersedes).map((d) => [d.supersedes!, d.id]),
  );
  list("Settled decisions", [
    ...reduced.decisions
      .filter((d) => d.status === "active")
      .map((d) => `${d.id}: ${d.statement}${d.why ? ` (why: ${d.why})` : ""}`),
    // Retired ids as one-liners: every id the session used stays resolvable.
    ...reduced.decisions
      .filter((d) => d.status !== "active")
      .map((d) => {
        const by = successor.get(d.id);
        return `${d.id} (${d.status}${by ? ` by ${by}` : ""}): ${d.statement}`;
      }),
  ]);

  // 4. Dead ends
  list(
    "Abandoned approaches (do not repeat)",
    reduced.dead_ends.map((x) => `${x.approach} (${x.reason})`),
  );

  // 5. Verification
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

  // 6. Modified files
  list(
    "Modified files",
    reduced.modified_files.map((m) => (m.change ? `${m.path} — ${m.change}` : m.path)),
  );

  // 7. Open issues
  list("Open issues (unresolved)", rs.open_issues);

  // 8. Invariants
  list(
    "Invariants",
    reduced.invariants.map((v) => (v.authority === "human" ? v.statement : `${v.statement} (assistant-derived)`)),
  );

  // 9. Pitfalls
  list("Pitfalls", [
    ...reduced.pitfalls.filter((p) => p.status !== "superseded").map((p) => p.statement),
    ...(opts.extraPitfalls ?? []),
  ]);

  // 10. Summary (placed after Pitfalls so narrative prose never dilutes causal pitfalls or decisions)
  if (reduced.summary.trim()) block("Summary", reduced.summary.trim());

  if (fork) {
    if (opts.unloadedKeyFiles && opts.unloadedKeyFiles.length > 0) {
      list(
        "Key files on disk",
        opts.unloadedKeyFiles.map((k) => `${k.path} [${k.role}]`),
      );
    }
  } else {
    list(
      "Key files",
      reduced.key_files.map((k) => `${k.path} [${k.role}]`),
    );
    if (opts.uncoveredRounds && opts.uncoveredRounds > 0) {
      parts.push(
        `_Note: the last ${opts.uncoveredRounds} round(s) before this point were not yet annotated; re-check recent work on disk._`,
      );
    }
  }

  line("Additional focus", opts.focus ?? "");
  return parts.join("\n\n");
}
