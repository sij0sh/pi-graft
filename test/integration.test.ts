import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, it } from "node:test";
import type {
  ExtensionAPI,
  ExtensionCommandContext,
  ExtensionContext,
  SessionEntry,
} from "@earendil-works/pi-coding-agent";
import { createLedgerExtension } from "../src/ledger/index.ts";
import { createSpliceExtension } from "../src/splice/index.ts";
import { defaultConfig } from "../src/shared/config.ts";
import {
  FLUSH_EVENT,
  LEGACY_FLUSH_EVENTS,
  lastMessageEntryId,
  requestLedgerFlush,
} from "../src/shared/flush.ts";
import { ENTRY_CUSTOM_TYPE, isGraftEntryV1 } from "../src/shared/schema.ts";

// ---------------------------------------------------------------------------
// Shared fake Pi host: one event bus for BOTH reals (zero mocked handshakes).
// ---------------------------------------------------------------------------

interface FakeHost {
  pi: ExtensionAPI;
  ctx: ExtensionContext;
  cmdCtx: ExtensionCommandContext;
  branch: SessionEntry[];
  appended: Array<{ customType: string; data: unknown }>;
  commands: Map<string, (args: string, ctx: ExtensionCommandContext) => Promise<unknown>>;
  handlers: Map<string, Array<(event: unknown, ctx: ExtensionContext) => unknown>>;
  order: string[];
  sessionFile: string;
  sessionDir: string;
}

function textMsg(id: string, parentId: string | null, role: "user" | "assistant", text: string): SessionEntry {
  return {
    type: "message",
    id,
    parentId,
    timestamp: new Date().toISOString(),
    message: { role, content: [{ type: "text", text }], timestamp: Date.now() },
  } as unknown as SessionEntry;
}

function createFakeHost(): FakeHost {
  const bus = new Map<string, Array<(data: unknown) => void>>();
  const handlers = new Map<string, Array<(event: unknown, ctx: ExtensionContext) => unknown>>();
  const commands = new Map<string, (args: string, ctx: ExtensionCommandContext) => Promise<unknown>>();
  const branch: SessionEntry[] = [];
  const appended: Array<{ customType: string; data: unknown }> = [];
  const order: string[] = [];
  const sessionDir = mkdtempSync(join(tmpdir(), "pi-graft-int-"));
  const sessionFile = join(sessionDir, "live.jsonl");
  let sessionId = "session-1";

  const pi = {
    on(event: string, handler: (event: unknown, ctx: ExtensionContext) => unknown) {
      const list = handlers.get(event) ?? [];
      list.push(handler);
      handlers.set(event, list);
      return () => {};
    },
    events: {
      on(channel: string, handler: (data: unknown) => void) {
        const list = bus.get(channel) ?? [];
        list.push(handler);
        bus.set(channel, list);
        return () => {};
      },
      emit(channel: string, data: unknown) {
        for (const h of bus.get(channel) ?? []) h(data);
      },
    },
    registerCommand(name: string, spec: unknown) {
      const handler =
        spec !== null && typeof spec === "object" && "handler" in (spec as Record<string, unknown>)
          ? (spec as { handler: (args: string, ctx: ExtensionCommandContext) => Promise<unknown> }).handler
          : (spec as (args: string, ctx: ExtensionCommandContext) => Promise<unknown>);
      commands.set(name, handler);
    },
    appendEntry(customType: string, data?: unknown) {
      appended.push({ customType, data });
      order.push("append");
      const prevId = branch.length > 0 ? branch[branch.length - 1]!.id : null;
      branch.push({
        type: "custom",
        id: `custom-${appended.length}`,
        parentId: prevId,
        timestamp: new Date().toISOString(),
        customType,
        data,
      } as unknown as SessionEntry);
    },
    getSettings() {
      return {};
    },
  } as unknown as ExtensionAPI;

  const sessionManager = {
    getBranch: () => branch.slice(),
    getLeafId: () => (branch.length > 0 ? branch[branch.length - 1]!.id : null),
    getSessionId: () => sessionId,
    getHeader: () => null,
    getSessionFile: () => sessionFile,
    getSessionDir: () => sessionDir,
  };

  const ctx = {
    cwd: "/repo",
    model: { provider: "commandcode", id: "test-model" },
    thinkingLevel: "low",
    isIdle: () => true,
    isProjectTrusted: () => false,
    modelRegistry: {
      find: (provider: string, id: string) =>
        provider === "commandcode" && id === "test-model"
          ? { provider: "commandcode", id: "test-model" }
          : undefined,
    },
    sessionManager,
    getContextUsage: () => ({ tokens: 100_000, contextWindow: 200_000, percent: 50 }),
    ui: { notify: () => {} },
  } as unknown as ExtensionContext;

  const cmdCtx = {
    ...ctx,
    sessionManager,
    switchSession: async () => {},
  } as unknown as ExtensionCommandContext;

  return { pi, ctx, cmdCtx, branch, appended, commands, handlers, order, sessionFile, sessionDir };
}

function pushTurn(host: FakeHost, userId: string, userText: string, asstId: string, asstText: string): void {
  const prev = host.branch.length > 0 ? host.branch[host.branch.length - 1]!.id : null;
  host.branch.push(textMsg(userId, prev, "user", userText));
  host.branch.push(textMsg(asstId, userId, "assistant", asstText));
}

function annotatorCompletion() {
  return {
    complete: async () =>
      ({
        role: "assistant",
        content: [
          {
            type: "text",
            text: JSON.stringify({
              topics: ["api-safety"],
              decisions: [{ id: "D1", statement: "Keep request validation in middleware", status: "active", paths: ["src/api.ts"] }],
              pitfalls: [],
              invariants: [
                { statement: "Never mutate req.body in src/api.ts", paths: ["src/api.ts"], authority: "human" },
              ],
              dead_ends: [],
              key_files: [{ path: "src/api.ts", role: "target" }],
              rolling_state: {
                goal: "Harden API",
                completed: ["Turn 1"],
                in_progress: ["Turn 2"],
                open_issues: [],
                next_step: "Add regression test",
              },
            }),
          },
        ],
      }) as unknown,
  };
}

function graftConfig(overrides: { ledgerEnabled?: boolean; spliceEnabled?: boolean } = {}) {
  const base = defaultConfig();
  return {
    ...base,
    ledger: { ...base.ledger, enabled: overrides.ledgerEnabled ?? true },
    splice: {
      ...base.splice,
      enabled: overrides.spliceEnabled ?? true,
      minRoundsSinceFork: 1,
      ledgerFlushTimeoutMs: 5000,
      flushLedgerBeforeSplice: true,
    },
  };
}

async function invokeSplice(host: FakeHost, args = ""): Promise<void> {
  const entry =
    host.commands.get("splice") ??
    host.commands.get("fork-compact") ??
    host.commands.get("/splice");
  assert.ok(entry, "splice command must be registered");
  await entry(args, host.cmdCtx);
}

describe("REAL ledger + REAL splice on one fake bus", () => {
  it("flush handshake sync, ledger-before-compile, no message-leaf self-abort, fork + switch", async () => {
    const host = createFakeHost();
    const compileCalls: Array<{ atAppends: number; branchLen: number }> = [];
    const switchCalls: string[] = [];
    let forkPath = "";

    const ledgerExt = createLedgerExtension({
      loadConfig: async () => graftConfig(),
      createCompletion: annotatorCompletion,
      gitRunner: async (args: string[]) => {
        if (args[0] === "rev-parse") return "deadbeef1234567\n";
        return "";
      },
    } as unknown as Parameters<typeof createLedgerExtension>[0]);

    const spliceExt = createSpliceExtension({
      loadConfig: async () => graftConfig(),
      compile: (async (input: unknown) => {
        compileCalls.push({ atAppends: host.appended.length, branchLen: host.branch.length });
        const live = (input as { branch?: SessionEntry[] } | undefined)?.branch ?? host.branch.slice();
        const graftEntries = live.filter(
          (e) => e.type === "custom" && (e as unknown as { customType: string }).customType === ENTRY_CUSTOM_TYPE,
        );
        assert.ok(graftEntries.length >= 1, "compile must see the freshly flushed pi-graft.v1 entry");
        const latest = graftEntries[graftEntries.length - 1]!;
        const payload = (latest as unknown as { data: unknown }).data;
        assert.equal(isGraftEntryV1(payload), true);
        const inv = (payload as { invariants: Array<{ statement: string }> }).invariants[0]!.statement;

        forkPath = join(host.sessionDir, "fork.jsonl");
        const header = {
          type: "session",
          version: 3,
          id: "forked-1",
          timestamp: new Date().toISOString(),
          cwd: "/repo",
          parentSession: host.sessionFile,
        };
        const turn1 = {
          type: "message",
          id: "f-u1",
          parentId: null,
          timestamp: new Date().toISOString(),
          message: { role: "user", content: [{ type: "text", text: `Goal: Harden API\nInvariant: ${inv}` }], timestamp: 1 },
        };
        writeFileSync(forkPath, `${JSON.stringify(header)}\n${JSON.stringify(turn1)}\n`, "utf8");
        return {
          fork: forkPath,
          approxTokens: 1000,
          messageCount: 1,
          files: [],
          gitRepo: false,
          tailAppended: 0,
          thinkingStripped: false,
        };
      }) as unknown as NonNullable<Parameters<typeof createSpliceExtension>[0]>["compile"],
      switchToFork: (async (_ctx: unknown, fork: string) => {
        switchCalls.push(fork);
        return true;
      }) as unknown as NonNullable<Parameters<typeof createSpliceExtension>[0]>["switchToFork"],
    } as unknown as Parameters<typeof createSpliceExtension>[0]);

    ledgerExt(host.pi);
    spliceExt(host.pi);

    // Canonical flush handshake is synchronous.
    const syncReq = { handled: false, done: () => {} };
    (host.pi.events as { emit: (c: string, d: unknown) => void }).emit(FLUSH_EVENT, syncReq);
    assert.equal((syncReq as { handled: boolean }).handled, true, "canonical pi-graft:flush handled sync");

    // Legacy aliases still handled for mixed installs: each legacy event drives a handled flush.
    for (const legacyEvent of LEGACY_FLUSH_EVENTS) {
      const legacyReq = { handled: false, done: () => {} };
      (host.pi.events as { emit: (c: string, d: unknown) => void }).emit(legacyEvent, legacyReq);
      assert.equal((legacyReq as { handled: boolean }).handled, true, `legacy ${legacyEvent} alias handled`);
    }

    // Two turns including a user correction.
    pushTurn(host, "u1", "Add validation to the API", "a1", "Added basic validation.");
    pushTurn(host, "u2", "Actually, never mutate req.body in src/api.ts", "a2", "Understood, will copy instead.");
    for (const h of host.handlers.get("session_start") ?? []) await h({}, host.ctx);

    const leafBefore = host.ctx.sessionManager.getLeafId();
    const msgBefore = lastMessageEntryId(host.ctx.sessionManager.getBranch());
    assert.equal(msgBefore, "a2");

    await invokeSplice(host, "harden api");

    // Ledger appended pi-graft.v1 before compile ran.
    assert.equal(host.appended.length, 1, "exactly one ledger append expected");
    assert.equal(host.appended[0]!.customType, ENTRY_CUSTOM_TYPE);
    assert.equal(isGraftEntryV1(host.appended[0]!.data), true);
    const payload = host.appended[0]!.data as { invariants: Array<{ statement: string; authority: string }> };
    assert.ok(payload.invariants.some((i) => /never mutate req\.body/i.test(i.statement)), "fresh invariant from correction");
    assert.equal(host.order[0], "append", "append recorded before compile");
    assert.equal(compileCalls.length, 1);
    assert.equal(compileCalls[0]!.atAppends, 1, "compile saw the ledger append");

    // leafId bumped by the custom entry but the message leaf did not move.
    const leafAfter = host.ctx.sessionManager.getLeafId();
    assert.notEqual(leafAfter, leafBefore, "custom entry must bump raw leafId");
    assert.equal(lastMessageEntryId(host.ctx.sessionManager.getBranch()), "a2");

    // No self-abort: switch still happened.
    assert.equal(switchCalls.length, 1);
    assert.equal(switchCalls[0], forkPath);

    // Fork Turn 1 carries the fresh invariant; header stamps parentSession.
    const forkText = readFileSync(forkPath, "utf8");
    const lines = forkText.split("\n").filter(Boolean).map((l) => JSON.parse(l) as Record<string, unknown>);
    const header = lines.find((l) => l.type === "session") as { parentSession?: string } | undefined;
    assert.ok(header);
    assert.equal(header.parentSession, host.sessionFile);
    const firstUser = lines.find(
      (l) => l.type === "message" && (l.message as { role?: string }).role === "user",
    ) as unknown as { message: { content: Array<{ text: string }> } };
    assert.ok(firstUser);
    assert.match(firstUser.message.content.map((b) => b.text).join("\n"), /never mutate req\.body/i);
    // Prefix is a compacted goal block, not a verbatim copy of the tail.
    assert.doesNotMatch(firstUser.message.content.map((b) => b.text).join("\n"), /Added basic validation\./);

    // requestLedgerFlush resolves (not unhandled) when ledger is on.
    const status = await requestLedgerFlush(host.pi as ExtensionAPI, leafAfter ?? "x", 2000);
    assert.ok(["appended", "up_to_date", "skipped"].includes(status), `flush status ok, got ${status}`);
  });

  it("disabled ledger yields unhandled (0ms bail)", async () => {
    const host = createFakeHost();
    const ledgerExt = createLedgerExtension({
      loadConfig: async () => graftConfig({ ledgerEnabled: false }),
      createCompletion: annotatorCompletion,
      gitRunner: async () => "",
    } as unknown as Parameters<typeof createLedgerExtension>[0]);
    ledgerExt(host.pi);
    for (const h of host.handlers.get("session_start") ?? []) await h({}, host.ctx);
    await new Promise((r) => setTimeout(r, 10));
    const status = await requestLedgerFlush(host.pi as ExtensionAPI, "leaf-1", 500);
    assert.equal(status, "unhandled");
  });

  it("disabled splice no-ops (no compile, no switch)", async () => {
    const host = createFakeHost();
    let compiles = 0;
    const spliceExt = createSpliceExtension({
      loadConfig: async () => graftConfig({ spliceEnabled: false }),
      compile: (async () => {
        compiles += 1;
        return { fork: "/tmp/never.jsonl", approxTokens: 1, messageCount: 0, files: [], gitRepo: false, tailAppended: 0, thinkingStripped: false };
      }) as unknown as NonNullable<Parameters<typeof createSpliceExtension>[0]>["compile"],
      switchToFork: (async () => true) as unknown as NonNullable<Parameters<typeof createSpliceExtension>[0]>["switchToFork"],
    } as unknown as Parameters<typeof createSpliceExtension>[0]);
    spliceExt(host.pi);
    pushTurn(host, "u1", "hi", "a1", "yo");
    const entry = host.commands.get("splice") ?? host.commands.get("fork-compact");
    if (entry) await entry("", host.cmdCtx);
    // Auto triggers must also stay quiet.
    for (const h of host.handlers.get("turn_end") ?? []) await h({}, host.ctx);
    for (const h of host.handlers.get("agent_settled") ?? []) await h({}, host.ctx);
    assert.equal(compiles, 0);
  });

  it("manifest exposes dual entrypoints, schema, and retcon dep", async () => {
    const raw = readFileSync(new URL("../package.json", import.meta.url), "utf8");
    const pkg = JSON.parse(raw) as {
      name: string;
      pi?: { extensions?: string[] };
      exports?: Record<string, string>;
      dependencies?: Record<string, string>;
    };
    assert.equal(pkg.name, "pi-graft");
    assert.deepEqual(pkg.pi?.extensions, ["./src/index.ts"]);
    assert.equal(pkg.exports?.["."], "./src/index.ts");
    assert.equal(pkg.exports?.["./ledger"], "./src/ledger/index.ts");
    assert.equal(pkg.exports?.["./splice"], "./src/splice/index.ts");
    assert.ok(pkg.exports?.["./schema"]?.endsWith(".json"));
    assert.ok(pkg.dependencies?.retcon?.startsWith("file:"), "retcon file dep required");
  });
});
