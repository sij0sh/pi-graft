import type { PitfallIssue, ReducedGraft } from "./schema.ts";

/** Checkpoint shape emitted by state extraction. */
const CHECKPOINT_SHAPE = `{
  "topics": ["3-6 lowercase canonical subsystem/topic tags"],
  "continuation": { "goal": "current objective reflecting any user pivots", "approach": "how it is being attacked", "next_step": "immediate next action" },
  "critical_context": [ { "text": "cause, threshold, id, count or number a resumed agent would otherwise have to guess", "refs": ["ref"] } ],
  "decisions": [
    { "id": "D1", "statement": "concise architectural or implementation decision", "why": "rationale or cause (<=300 chars)", "status": "active | superseded | rejected", "supersedes": "optional prior decision id", "paths": ["repo-relative/file.ts"], "evidence_refs": ["ref"] }
  ],
  "dead_ends": [ { "approach": "failed approach", "reason": "why it failed or was abandoned", "paths": ["repo-relative/file.ts"], "evidence_refs": ["ref"] } ],
  "verification": [ { "text": "what was checked", "status": "verified | unverified", "command": "e.g. npm test", "result": "e.g. 62/62 pass", "refs": ["ref of the tool result showing it"] } ],
  "modified_files": [ { "path": "repo-relative/file.ts", "change": "what changed", "refs": ["ref"] } ],
  "summary": "concise rolling narrative (<=1500 chars) of session context and progress",
  "critical_tool_calls": [ { "ref": "tool call id", "why": "why this non-file output is needed" } ],
  "pitfalls": [ { "id": "P1", "trigger": "action or condition (e.g. 'closing session while context > 20%')", "consequence": "what fails or happens (e.g. 'triggers another splice')", "status": "active | superseded", "supersedes": "optional prior pitfall id", "paths": ["repo-relative/file.ts"], "evidence_refs": ["ref"] } ],
  "invariants": [ { "statement": "explicit human must/never rule still active", "paths": ["repo-relative/file.ts"], "authority": "human | assistant" } ],
  "key_files": [ { "path": "repo-relative/file.ts", "role": "target | dependency | test | reference" } ],
  "rolling_state": {
    "completed": ["concise settled milestones"],
    "in_progress": ["uncommitted, temporary, or partial work on disk right now"],
    "open_issues": ["unresolved bugs or unverified requirements"]
  }
}`;

/** Extraction rules; `refNoun` names what a ref is. */
function checkpointRules(refNoun: string, hasPrevious: boolean): string {
  const rule1 = hasPrevious
    ? `1. Items in PREVIOUS STATE are preserved verbatim by code: emit ONLY NEW items from the turns after the previous checkpoint (do NOT re-emit unchanged prior items). Decision (D#) and pitfall (P#) ids are stable: never reuse an existing or retired id for a different item.`
    : `1. This is the first checkpoint on this branch (no PREVIOUS STATE): capture the complete session state from the opening user turn through the latest turn. Treat any opening lineage brief or handoff in the transcript as authoritative prior state—carry forward unsuperseded decisions, invariants, exact identifiers, thresholds, and root causes rather than summarizing only recent turns. Decision (D#) and pitfall (P#) ids are stable.`;
  const rule2 = hasPrevious
    ? `2. If those turns reverse or replace an earlier decision (e.g. D1) or refine/replace an earlier pitfall (e.g. P1), emit the replacement with a fresh id and "supersedes": "D1" / "P1". Only mark a prior item "status": "superseded" if its phase is obsolete and its underlying trigger/threshold mechanism no longer applies; never retire a pitfall if doing so drops a still-active threshold or an earlier incident's causal rationale.`
    : `2. Emit pitfalls as "active" unless another active pitfall in this checkpoint explicitly replaces it via "supersedes". Never mark a pitfall "superseded" when its underlying trigger/threshold mechanism can still fire (scope its trigger accurately, e.g. when stale code is loaded) or when retiring it would erase the causal explanation of an earlier incident.`;
  return `Rules:
${rule1}
${rule2}
3. Always emit the full current continuation, rolling_state, summary (concise <=1500-char narrative updating PREVIOUS STATE.summary with high-level context/progress; summary is narrative-only and must NEVER be the sole place an exact id, threshold, or root cause lives—structured fields are the retrieval surface), critical_tool_calls (up to 8 non-file tool call ids—e.g. failing tests, stack traces, diagnostic output—still needed for the remaining task; omit plain file reads since key_files are re-read live), and topics.
4. Record WHY and EXACT DETAILS: record provenance/entity id chains (parent, session, fork, commit, PR/issue ids and which entity produced which), root-cause mechanisms and counts/concurrency for every investigated bug or incident (state what caused it, not just leftover symptoms), and decision rationales/thresholds in "why" / "critical_context". When the session concludes a resource, branch, or fork is healthy and must not be modified or closed, state that as a direct imperative decision (e.g. "Do not modify or close X; leave X untouched") and reflect it in "continuation.next_step". Record every file changed in "modified_files" and every test/build/lint run with its result in "verification".
5. Refs are ${refNoun}. Cite tool call ids for "verification" and "critical_tool_calls" (unknown refs are stripped from semantic items without dropping the item; "verified" requires at least one valid ref to the tool result that shows it, otherwise it downgrades to "unverified"; unresolvable "critical_tool_calls" are dropped).
6. Do NOT record transient typos or generic tool errors as pitfalls; only non-obvious root causes or constraints.
7. Every active pitfall (new or inherited from PREVIOUS STATE) must state trigger → consequence via "trigger" and "consequence" fields (or a causal statement naming the action/condition and what fails/happens). When a failure requires combined conditions (e.g., a trigger threshold plus stale/unpatched code or an active lock), state the combined trigger and concrete failure consequence in one pitfall instead of splitting trigger and failure mechanism across separate pitfalls. A bare fact ("A is at N%, above the M% threshold") is rejected as a pitfall — put bare facts/numbers in "critical_context" instead, and supersede/replace any bare active pitfall inherited from PREVIOUS STATE.
8. Keep every string concise and factual. Never invent file paths, commands, numbers or outcomes not present in the session. All file paths must be relative to the session's repo root (e.g. "src/foo.ts"), never prefixed with the repo directory name.`;
}

function extractionInstructions(hasPrevious: boolean): string {
  return `[pi-graft state checkpoint — not a task request]
Pause the task. Do NOT call any tools. Record the session state for the conversation above as ONE raw JSON object (no markdown fences, no commentary) with this exact shape:

${CHECKPOINT_SHAPE}

${checkpointRules("tool call ids from the conversation above (the id of the tool call whose result is the evidence)", hasPrevious)}
9. Output raw JSON only.`;
}

function compactPrior(previous: ReducedGraft): Record<string, unknown> {
  const retiredDecisions = previous.decisions.filter((d) => d.status !== "active").map((d) => d.id);
  const retiredPitfalls = previous.pitfalls.filter((p) => p.status === "superseded").map((p) => p.id);
  return {
    ...previous,
    decisions: previous.decisions.filter((d) => d.status === "active"),
    pitfalls: previous.pitfalls.filter((p) => p.status !== "superseded"),
    ...(retiredDecisions.length > 0 ? { retired_decision_ids: retiredDecisions } : {}),
    ...(retiredPitfalls.length > 0 ? { retired_pitfall_ids: retiredPitfalls } : {}),
  };
}

/** Actionable rejection message for non-causal pitfall retries. */
export function formatPitfallIssues(issues: readonly PitfallIssue[]): string {
  const list = issues.map((x) => `${x.id} ("${x.statement}")`).join("; ");
  return (
    `Non-causal pitfall(s) rejected: ${list}. ` +
    `Every active pitfall must state trigger → consequence (provide non-empty "trigger" and "consequence" fields, or a causal statement naming the action/condition and what fails/happens). ` +
    `If it is a bare fact/number, move it to "critical_context" or retire it with "status": "superseded". ` +
    `For an inherited pitfall from PREVIOUS STATE, emit a causal replacement with "supersedes": "<id>" or retire it with {"id": "<id>", "status": "superseded", "paths": []}.`
  );
}

export function buildExtractionPrompt(previous: ReducedGraft | undefined, window: { rounds: number }): string {
  const hasPrevious = Boolean(previous);
  const prior = previous
    ? `PREVIOUS STATE:\n${JSON.stringify(compactPrior(previous))}`
    : "PREVIOUS STATE: (none — first checkpoint on this branch)";
  const scope = previous
    ? `New since the previous checkpoint: the last ${window.rounds} assistant round(s).`
    : "Everything above is new.";
  return `${extractionInstructions(hasPrevious)}\n\n${prior}\n\n${scope}`;
}

export const CORRECTION_PROMPT =
  "That was not a valid checkpoint. Do NOT call tools. Reply with the single raw JSON object only, exactly matching the shape above.";

export function truncatedCorrectionPrompt(hasPrevious: boolean): string {
  const scope = hasPrevious
    ? "emit all new/updated items since PREVIOUS STATE concisely without dropping decisions, pitfalls, invariants, or exact ids/thresholds"
    : "this is the first checkpoint (no PREVIOUS STATE is saved), so emit the complete session checkpoint concisely—do not omit earlier decisions, pitfalls, invariants, or exact ids/thresholds from the opening context";
  return `Your previous reply hit the output limit before the JSON was complete; the output limit has been raised. Do NOT call tools. Reply with ONE raw JSON object only: ${scope}.`;
}
