import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { Api, AssistantMessage, Model, ToolCall } from "@earendil-works/pi-ai";
import type {
  ExtensionAPI,
  ExtensionCommandContext,
  ExtensionContext,
  SessionEntry,
} from "@earendil-works/pi-coding-agent";
import {
  ENTRY_CUSTOM_TYPE,
  ENTRY_SCHEMA_VERSION,
  emptyReduced,
  type GraftDeltaFields,
  type GraftEntry,
} from "../src/schema.ts";

export async function withTempDir(fn: (dir: string) => Promise<void> | void): Promise<void> {
  const dir = mkdtempSync(join(tmpdir(), "pi-graft-test-"));
  try {
    await fn(dir);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

export const flush = (ms = 20): Promise<void> => new Promise((r) => setTimeout(r, ms));

export function makeModel(overrides: Partial<Model<Api>> = {}): Model<Api> {
  return {
    id: "test-model",
    name: "Test Model",
    api: "openai-completions",
    provider: "test",
    baseUrl: "https://example.invalid",
    reasoning: true,
    input: ["text"],
    cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
    contextWindow: 100_000,
    maxTokens: 8_192,
    ...overrides,
  } as Model<Api>;
}

export function makeUsage(
  overrides: Partial<{ input: number; output: number; cacheRead: number; cacheWrite: number }> = {},
) {
  const input = overrides.input ?? 100;
  const output = overrides.output ?? 50;
  const cacheRead = overrides.cacheRead ?? 0;
  const cacheWrite = overrides.cacheWrite ?? 0;
  return {
    input,
    output,
    cacheRead,
    cacheWrite,
    totalTokens: input + output + cacheRead + cacheWrite,
    cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
  };
}

export function makeAssistantReply(
  text: string,
  opts: {
    stopReason?: AssistantMessage["stopReason"];
    toolCalls?: ToolCall[];
    usage?: Partial<{ input: number; output: number; cacheRead: number; cacheWrite: number }>;
    errorMessage?: string;
    api?: string;
    provider?: string;
    model?: string;
  } = {},
): AssistantMessage {
  const content: AssistantMessage["content"] = [];
  if (text) content.push({ type: "text", text });
  if (opts.toolCalls) content.push(...opts.toolCalls);
  return {
    role: "assistant",
    content,
    api: (opts.api ?? "openai-completions") as Api,
    provider: opts.provider ?? "test",
    model: opts.model ?? "test-model",
    usage: makeUsage(opts.usage),
    stopReason: opts.stopReason ?? (opts.toolCalls?.length ? "toolUse" : "stop"),
    ...(opts.errorMessage ? { errorMessage: opts.errorMessage } : {}),
    timestamp: Date.now(),
  } as AssistantMessage;
}

export function makeUserEntry(id: string, parentId: string | null, text: string, ts = 1000): SessionEntry {
  return {
    type: "message",
    id,
    parentId,
    timestamp: new Date(ts).toISOString(),
    message: { role: "user", content: [{ type: "text", text }], timestamp: ts },
  } as unknown as SessionEntry;
}

export function makeAssistantEntry(
  id: string,
  parentId: string | null,
  text: string,
  opts: {
    ts?: number;
    stopReason?: AssistantMessage["stopReason"];
    toolCalls?: ToolCall[];
    api?: string;
    provider?: string;
    model?: string;
  } = {},
): SessionEntry {
  const ts = opts.ts ?? 2000;
  return {
    type: "message",
    id,
    parentId,
    timestamp: new Date(ts).toISOString(),
    message: { ...makeAssistantReply(text, opts), timestamp: ts },
  } as unknown as SessionEntry;
}

export function makeToolResultEntry(
  id: string,
  parentId: string | null,
  toolCallId: string,
  toolName: string,
  text: string,
  isError = false,
  ts = 2500,
): SessionEntry {
  return {
    type: "message",
    id,
    parentId,
    timestamp: new Date(ts).toISOString(),
    message: {
      role: "toolResult",
      toolCallId,
      toolName,
      content: [{ type: "text", text }],
      isError,
      timestamp: ts,
    },
  } as unknown as SessionEntry;
}

export function makeDelta(overrides: Partial<GraftDeltaFields> = {}): GraftDeltaFields {
  return { ...emptyReduced(), ...overrides };
}

export function makeGraftData(overrides: Partial<GraftEntry> = {}): GraftEntry {
  return {
    schema_version: ENTRY_SCHEMA_VERSION,
    coverage_start_id: null,
    coverage_end_id: "e2",
    has_human_turn: true,
    git_head: null,
    dirty_files: [],
    producer_model: "test/test-model",
    ...emptyReduced(),
    ...overrides,
  };
}

export function makeGraftCustomEntry(
  id: string,
  parentId: string | null,
  data: GraftEntry,
  timestamp = "2026-12-14T00:00:00.000Z",
): SessionEntry {
  return {
    type: "custom",
    id,
    parentId,
    timestamp,
    customType: ENTRY_CUSTOM_TYPE,
    data,
  } as unknown as SessionEntry;
}

export function writeSessionJsonl(
  filePath: string,
  header: { id: string; cwd: string; parentSession?: string },
  entries: readonly unknown[],
): void {
  const lines = [
    JSON.stringify({
      type: "session",
      version: 3,
      id: header.id,
      timestamp: "2026-12-14T00:00:00.000Z",
      cwd: header.cwd,
      ...(header.parentSession ? { parentSession: header.parentSession } : {}),
    }),
    ...entries.map((e) => JSON.stringify(e)),
  ];
  writeFileSync(filePath, `${lines.join("\n")}\n`, "utf8");
}

export interface MockHost {
  pi: ExtensionAPI;
  ctx: ExtensionCommandContext;
  eventCtx: ExtensionContext;
  branch: SessionEntry[];
  handlers: Map<string, Array<(...args: any[]) => any>>;
  commands: Map<string, { handler: (args: string, ctx: ExtensionCommandContext) => Promise<void> }>;
  notices: Array<{ text: string; level: string }>;
  sent: Array<{ text: string; opts?: Record<string, unknown> }>;
  switched: string[];
  appended: Array<{ type: string; data: unknown }>;
  setUsage(u: { tokens: number | null; contextWindow: number; percent: number | null } | null): void;
  setIdle(idle: boolean): void;
  setStale(stale: boolean): void;
  emit(event: string, payload?: unknown, ctx?: ExtensionContext): Promise<unknown[]>;
}

export function makeMockHost(
  opts: {
    cwd?: string;
    sessionDir?: string;
    sessionFile?: string;
    sessionId?: string;
    model?: Model<Api>;
    branch?: SessionEntry[];
    onWaitForIdle?: () => Promise<void>;
    onAbort?: () => void;
    onSendUserMessage?: (text: string, opts?: Record<string, unknown>) => Promise<void>;
  } = {},
): MockHost {
  const branch: SessionEntry[] = opts.branch ? [...opts.branch] : [];
  const handlers = new Map<string, Array<(...args: any[]) => any>>();
  const commands = new Map<string, { handler: (args: string, ctx: ExtensionCommandContext) => Promise<void> }>();
  const notices: Array<{ text: string; level: string }> = [];
  const sent: Array<{ text: string; opts?: Record<string, unknown> }> = [];
  const switched: string[] = [];
  const appended: Array<{ type: string; data: unknown }> = [];
  let usage: { tokens: number | null; contextWindow: number; percent: number | null } | null = {
    tokens: 50_000,
    contextWindow: 100_000,
    percent: 50,
  };
  let idle = true;
  let stale = false;
  let seq = 1;

  const pi = {
    on(event: string, fn: (...args: any[]) => any) {
      const list = handlers.get(event) ?? [];
      list.push(fn);
      handlers.set(event, list);
    },
    registerCommand(name: string, cmd: { handler: (args: string, ctx: ExtensionCommandContext) => Promise<void> }) {
      commands.set(name, cmd);
    },
    appendEntry(type: string, data: unknown) {
      appended.push({ type, data });
      const parentId = branch.at(-1)?.id ?? null;
      branch.push({
        type: "custom",
        id: `c${seq++}`,
        parentId,
        timestamp: new Date().toISOString(),
        customType: type,
        data,
      } as unknown as SessionEntry);
    },
    getSettings: () => ({ defaultProvider: "pi-default", defaultModel: "pi-model" }),
    getThinkingLevel: () => "low",
    async sendUserMessage(text: string, sendOpts?: Record<string, unknown>) {
      sent.push({ text, opts: sendOpts });
      await opts.onSendUserMessage?.(text, sendOpts);
    },
  } as unknown as ExtensionAPI;

  const ctx = {
    cwd: opts.cwd ?? "/tmp/repo",
    model: opts.model ?? makeModel(),
    thinkingLevel: "low",
    isProjectTrusted: () => false,
    isIdle() {
      if (stale) throw new Error("context is stale after session replacement");
      return idle;
    },
    getContextUsage: () => usage,
    ui: {
      notify(text: string, level: string) {
        notices.push({ text, level });
      },
    },
    sessionManager: {
      getBranch: () => branch,
      getLeafId: () => branch.at(-1)?.id ?? null,
      getSessionId: () => opts.sessionId ?? "sess-1",
      getSessionDir: () => opts.sessionDir ?? "/tmp/sessions",
      getSessionFile: () => opts.sessionFile,
      getSessionName: () => undefined,
      getHeader: () => null,
      buildSessionProjection: () => ({
        messages: branch.filter((e) => e.type === "message").map((e) => (e as { message: unknown }).message),
      }),
    },
    abort() {
      opts.onAbort?.();
    },
    async waitForIdle() {
      if (opts.onWaitForIdle) await opts.onWaitForIdle();
    },
    async switchSession(forkPath: string, switchOpts?: { withSession?: (r: any) => Promise<void> }) {
      switched.push(forkPath);
      if (switchOpts?.withSession) {
        await switchOpts.withSession({
          sendUserMessage: async (text: string, sendOpts?: Record<string, unknown>) => {
            sent.push({ text, opts: sendOpts });
          },
        });
      }
    },
    modelRegistry: {
      find: () => undefined,
      streamSimple: () => {
        throw new Error("unexpected streamSimple");
      },
    },
  } as unknown as ExtensionCommandContext;

  // Event handlers get a context without switchSession (Pi only exposes it
  // on command context); auto-splice must dispatch /pi-graft-auto --auto to get one.
  const eventCtx = { ...(ctx as unknown as Record<string, unknown>) } as unknown as Record<string, unknown>;
  delete eventCtx.switchSession;

  return {
    pi,
    ctx,
    eventCtx: eventCtx as unknown as ExtensionContext,
    branch,
    handlers,
    commands,
    notices,
    sent,
    switched,
    appended,
    setUsage: (u) => {
      usage = u;
    },
    setIdle: (v) => {
      idle = v;
    },
    setStale: (v) => {
      stale = v;
    },
    async emit(event: string, payload?: unknown, emitCtx: ExtensionContext = eventCtx as unknown as ExtensionContext) {
      const results: unknown[] = [];
      for (const fn of handlers.get(event) ?? []) {
        results.push(await fn(payload, emitCtx));
      }
      return results;
    },
  };
}
