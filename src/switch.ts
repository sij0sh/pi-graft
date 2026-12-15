import type { ExtensionAPI, ExtensionCommandContext, ExtensionContext } from "@earendil-works/pi-coding-agent";

/** Capability check: only command context can switch sessions directly. */
export function canSwitchDirectly(ctx: ExtensionContext): ctx is ExtensionCommandContext {
  return "switchSession" in ctx && typeof (ctx as ExtensionCommandContext).switchSession === "function";
}

/** Capability check: Pi 1.7.0+ can dispatch extension commands via `sendUserMessage({ expandPromptTemplates: true })`. */
export function canDispatchCommand(pi: ExtensionAPI): boolean {
  return typeof (pi as unknown as { sendUserMessage?: unknown }).sendUserMessage === "function";
}

export const AUTO_DISPATCH_COMMAND = "pi-graft-auto";
export const AUTO_DISPATCH_ARG = "--auto";
export const AUTO_DISPATCH_TEXT = `/${AUTO_DISPATCH_COMMAND} ${AUTO_DISPATCH_ARG}`;
/** A queued internal auto-splice older than this never fires. */
export const AUTO_PENDING_TTL_MS = 60_000;
export const AUTO_DISPATCH_FALLBACK_NOTICE =
  "pi-graft: auto-splice unavailable (host cannot route internal splice command); continuing without fork";

export type DispatchResult = "dispatched" | "unsupported";

export interface DispatchOptions {
  /** Optional queue mode. Unused by Pi 1.8 for routed commands, which run immediately even mid-stream. */
  deliverAs?: "steer" | "followUp";
  expandPromptTemplates?: boolean;
  /** Fallback-notice sink; the caller gates it to once per session. */
  notify?: () => void;
}

/**
 * Safe auto-dispatch for idle/mid-session triggers that lack a command
 * context. Detection predicate: `canDispatchCommand(pi)`. On unsupported
 * hosts, calls `notify` and returns `"unsupported"` WITHOUT sending bare
 * command text to the LLM.
 */
export async function dispatchAutoSplice(pi: ExtensionAPI, sendOptions: DispatchOptions = {}): Promise<DispatchResult> {
  const notify = (): void => {
    try {
      sendOptions.notify?.();
    } catch {
      // notify is best-effort
    }
  };
  if (!canDispatchCommand(pi)) {
    notify();
    return "unsupported";
  }
  const send = (
    pi as unknown as {
      sendUserMessage: (text: string, opts?: Record<string, unknown>) => Promise<unknown>;
    }
  ).sendUserMessage;
  const opts: Record<string, unknown> = {
    expandPromptTemplates: sendOptions.expandPromptTemplates ?? true,
  };
  if (sendOptions.deliverAs) opts.deliverAs = sendOptions.deliverAs;
  try {
    await send.call(pi, AUTO_DISPATCH_TEXT, opts);
  } catch {
    notify();
    return "unsupported";
  }
  return "dispatched";
}

export interface SwitchOptions {
  /** Sent once on the new fork so a mid-flight agent resumes instead of idling. */
  resumePrompt?: string;
}

/**
 * Switches Pi onto a pre-compiled fork. Returns false (fail-closed, current
 * session untouched) when the host denies the switch or it throws.
 */
export async function switchToFork(
  cmdCtx: ExtensionCommandContext,
  forkPath: string,
  opts: SwitchOptions = {},
): Promise<boolean> {
  try {
    if (opts.resumePrompt) {
      const prompt = opts.resumePrompt;
      await cmdCtx.switchSession(forkPath, {
        withSession: async (replaced) => {
          await replaced.sendUserMessage(prompt, { deliverAs: "followUp" });
        },
      });
    } else {
      await cmdCtx.switchSession(forkPath);
    }
    return true;
  } catch {
    return false;
  }
}

/** `waitForIdle` bounded by `ms`; false on timeout (the run is still going). */
export async function settlesWithin(ctx: ExtensionCommandContext, ms: number): Promise<boolean> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const timeout = new Promise<false>((resolve) => {
    timer = setTimeout(() => resolve(false), ms);
  });
  try {
    return await Promise.race([ctx.waitForIdle().then(() => true as const), timeout]);
  } finally {
    if (timer) clearTimeout(timer);
  }
}
