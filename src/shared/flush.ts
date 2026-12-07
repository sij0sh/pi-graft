import type { ExtensionAPI, SessionEntry } from "@earendil-works/pi-coding-agent";

export const FLUSH_EVENT = "pi-graft:flush";
/** Legacy wire names subscribed once for mixed-install migration. */
export const LEGACY_FLUSH_EVENTS = ["pi-reel:flush", "pi-ledger:flush"] as const;
export type FlushStatus = "appended" | "up_to_date" | "skipped" | "failed";

export interface FlushRequest {
  leafId?: string;
  /** Set synchronously to true by the ledger listener; lets splice bail in 0ms when ledger is off. */
  handled: boolean;
  /** Called by pi-graft ledger once the flush appends, skips (up-to-date), or fails. */
  done: (status: FlushStatus) => void;
}

/** Last conversational message ID on the branch (ignores appended CustomEntry metadata). */
export function lastMessageEntryId(branch: readonly SessionEntry[]): string | null {
  for (let i = branch.length - 1; i >= 0; i -= 1) {
    if (branch[i].type === "message") return branch[i].id;
  }
  return null;
}

export async function requestLedgerFlush(
  pi: ExtensionAPI,
  leafId: string,
  timeoutMs: number,
): Promise<FlushStatus | "unhandled"> {
  const events = (pi as unknown as { events?: { emit?: (ch: string, data: unknown) => void } }).events;
  if (!events?.emit) return "unhandled";

  let settled = false;
  let resolveFlush!: (status: FlushStatus | "unhandled") => void;
  const pending = new Promise<FlushStatus | "unhandled">((resolve) => {
    resolveFlush = resolve;
  });

  const req: FlushRequest = {
    leafId,
    handled: false,
    done: (status) => {
      if (settled) return;
      settled = true;
      resolveFlush(status);
    },
  };

  try {
    events.emit(FLUSH_EVENT, req);
    // Migration shims: also notify legacy listeners that only know the old names.
    for (const legacyEvent of LEGACY_FLUSH_EVENTS) {
      if (!req.handled) events.emit(legacyEvent, req);
    }
  } catch {
    return "failed";
  }
  if (!req.handled) return "unhandled"; // 0ms bail when ledger isn't mounted

  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([
      pending,
      new Promise<FlushStatus>((resolve) => {
        timer = setTimeout(() => {
          if (!settled) {
            settled = true;
            resolve("skipped");
          }
        }, Math.max(1, timeoutMs));
      }),
    ]);
  } finally {
    if (timer !== undefined) clearTimeout(timer);
  }
}
