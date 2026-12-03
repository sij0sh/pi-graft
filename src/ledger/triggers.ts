import type { SessionEntry } from "@earendil-works/pi-coding-agent";
import type { DistilledDelta } from "./distill.ts";

export type TriggerReason =
  | "token_delta"
  | "round_delta"
  | "git_commit"
  | "test_pass_flip"
  | "user_correction";

export interface TriggerThresholds {
  tokenDeltaThreshold: number;
  roundDeltaThreshold: number;
}

export interface TriggerEvaluation {
  shouldTrigger: boolean;
  reasons: TriggerReason[];
}

const GIT_COMMIT_RE = /\bgit\s+(?:-[^\s]+\s+)*commit\b/i;
const GIT_COMMIT_NOOP_RE = /\b(?:nothing to commit|no changes added to commit|aborting commit|working tree clean)\b/i;
const TEST_CMD_RE =
  /\b(?:pytest|vitest|jest|mocha|rspec|phpunit|unittest|cargo\s+test|go\s+test|bun\s+test|make\s+test|ctest|gradle\s+test|mvn\s+test|(?:npm|pnpm|yarn)\s+(?:run\s+)?test\b|node\b[^\n]*--test\b)/i;
const USER_CORRECTION_RE =
  /\b(?:actually|instead|scratch that|never\s*mind|don't\s+do|do\s+not\s+(?:use|do|modify|touch|change|add)|stop\s+doing|wait,?\s+no|wrong\s+approach|switch\s+to|change\s+of\s+plan|pivot\s+to|revert\s+that|must\s+never|hard\s+rule|invariant)\b/i;

function isRecord(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === "object" && !Array.isArray(value);
}

function extractText(content: unknown): string {
  if (typeof content === "string") return content;
  if (!Array.isArray(content)) return "";
  return content
    .filter((b): b is Record<string, unknown> => isRecord(b) && b.type === "text" && typeof b.text === "string")
    .map((b) => b.text as string)
    .join("\n");
}

function bashCommandFromCall(block: Record<string, unknown>): string | null {
  const name = typeof block.name === "string" ? block.name.toLowerCase() : "";
  if (name !== "bash" && name !== "run_command" && name !== "shell") return null;
  const args = isRecord(block.arguments) ? block.arguments : {};
  for (const key of ["command", "cmd", "CommandLine"]) {
    if (typeof args[key] === "string" && (args[key] as string).trim()) {
      return (args[key] as string).trim();
    }
  }
  return null;
}

interface BashOutcome {
  entryId: string;
  command: string;
  isError: boolean;
  output: string;
}

function collectBashOutcomes(entries: readonly SessionEntry[]): BashOutcome[] {
  const commands = new Map<string, string>();
  const outcomes: BashOutcome[] = [];

  for (const entry of entries) {
    if (entry.type !== "message") continue;
    const msg = entry.message as unknown as Record<string, unknown>;
    if (msg.role === "assistant" && Array.isArray(msg.content)) {
      for (const block of msg.content) {
        if (!isRecord(block) || block.type !== "toolCall") continue;
        const cmd = bashCommandFromCall(block);
        if (cmd && typeof block.id === "string" && block.id) {
          commands.set(block.id, cmd);
        }
      }
    } else if (msg.role === "toolResult") {
      const id = typeof msg.toolCallId === "string" ? msg.toolCallId : "";
      const command = id ? commands.get(id) : undefined;
      if (!command) continue;
      outcomes.push({
        entryId: entry.id,
        command,
        isError: Boolean(msg.isError),
        output: extractText(msg.content),
      });
    }
  }
  return outcomes;
}

function hasGitCommit(deltaOutcomes: readonly BashOutcome[]): boolean {
  return deltaOutcomes.some((outcome) => {
    if (outcome.isError) return false;
    if (!GIT_COMMIT_RE.test(outcome.command)) return false;
    if (/--dry-run\b/i.test(outcome.command)) return false;
    if (GIT_COMMIT_NOOP_RE.test(outcome.output)) return false;
    return true;
  });
}

function hasTestPassFlip(
  fullBranch: readonly SessionEntry[],
  deltaIds: ReadonlySet<string>,
): boolean {
  const allOutcomes = collectBashOutcomes(fullBranch);
  let sawFailure = false;
  for (const outcome of allOutcomes) {
    if (!TEST_CMD_RE.test(outcome.command)) continue;
    if (outcome.isError) {
      sawFailure = true;
    } else if (sawFailure) {
      if (deltaIds.has(outcome.entryId)) {
        return true;
      }
      sawFailure = false;
    }
  }
  return false;
}

function hasUserCorrection(deltaEntries: readonly SessionEntry[]): boolean {
  for (const entry of deltaEntries) {
    if (entry.type !== "message") continue;
    const msg = entry.message as unknown as Record<string, unknown>;
    if (msg.role !== "user") continue;
    const text = extractText(msg.content);
    if (USER_CORRECTION_RE.test(text)) {
      return true;
    }
  }
  return false;
}

/**
 * Evaluates all deterministic trigger gates over the uncovered delta window.
 * Returns `{ shouldTrigger: false, reasons: [] }` if there is no actionable
 * conversation activity in the delta window.
 */
export function evaluateTrigger(
  fullBranch: readonly SessionEntry[],
  deltaEntries: readonly SessionEntry[],
  distilled: DistilledDelta,
  thresholds: TriggerThresholds,
): TriggerEvaluation {
  if (distilled.assistantRounds === 0 && distilled.userMessages === 0) {
    return { shouldTrigger: false, reasons: [] };
  }

  const reasons: TriggerReason[] = [];

  if (distilled.rawEstimatedTokens >= thresholds.tokenDeltaThreshold) {
    reasons.push("token_delta");
  }
  if (distilled.assistantRounds >= thresholds.roundDeltaThreshold) {
    reasons.push("round_delta");
  }

  const deltaOutcomes = collectBashOutcomes(deltaEntries);
  if (hasGitCommit(deltaOutcomes)) {
    reasons.push("git_commit");
  }

  const deltaIds = new Set(deltaEntries.map((entry) => entry.id));
  if (hasTestPassFlip(fullBranch, deltaIds)) {
    reasons.push("test_pass_flip");
  }

  if (hasUserCorrection(deltaEntries)) {
    reasons.push("user_correction");
  }

  return {
    shouldTrigger: reasons.length > 0,
    reasons,
  };
}
