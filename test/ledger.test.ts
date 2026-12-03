import assert from "node:assert/strict";
import { describe, it } from "node:test";
import type {
  ExtensionAPI,
  ExtensionContext,
  SessionEntry,
} from "@earendil-works/pi-coding-agent";
import { createLedgerExtension } from "../src/ledger/index.ts";
import { distillDelta, findDeltaWindow } from "../src/ledger/distill.ts";
import { evaluateTrigger } from "../src/ledger/triggers.ts";
import { defaultConfig } from "../src/shared/config.ts";
import {
  ENTRY_CUSTOM_TYPE,
  findLatestEntry,
  mergeReelFields,
} from "../src/shared/schema.ts";
import { FLUSH_EVENT, LEGACY_FLUSH_EVENT, requestLedgerFlush } from "../src/shared/flush.ts";

function msg(id: string, parentId: string | null, role: string, text: string): SessionEntry {
  return {
    type: "message",
    id,
    parentId,
    timestamp: "2026-12-03T10:00:00Z",
    message: { role, content: [{ type: "text", text }], timestamp: 1 },
  } as unknown as SessionEntry;
}

function reelEntry(id: string, end: string): SessionEntry {
  return {
    type: "custom",
    id,
    parentId: null,
    timestamp: "2026-12-03T10:00:00Z",
    customType: ENTRY_CUSTOM_TYPE,
    data: {
      schema_version: 1,
      coverage_start_id: null,
      coverage_end_id: end,
      has_human_turn: false,
      git_head: null,
      dirty_files: [],
      producer_model: "m",
      topics: [],
      decisions: [],
      pitfalls: [],
      invariants: [],
      dead_ends: [],
      key_files: [],
      rolling_state: { goal: "", completed: [], in_progress: [], open_issues: [], next_step: "" },
    },
  } as unknown as SessionEntry;
}

function fakePiHost() {
  const bus = new Map<string, Array<(data: unknown) => void>>();
  const handlers = new Map<string, Array<(event: unknown, ctx: ExtensionContext) => unknown>>();
  const branch: SessionEntry[] = [];
  const appended: Array<{ customType: string; data: unknown }> = [];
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
    registerCommand() {},
    appendEntry(customType: string, data?: unknown) {
      appended.push({ customType, data });
      const prev = branch.length > 0 ? branch[branch.length - 1]!.id : null;
      branch.push({
        type: "custom",
        id: `c${appended.length}`,
        parentId: prev,
        timestamp: new Date().toISOString(),
        customType,
        data,
      } as unknown as SessionEntry);
    },
    getSettings() {
      return {};
    },
  } as unknown as ExtensionAPI;
  const ctx = {
    cwd: "/repo",
    model: { provider: "commandcode", id: "m" },
    thinkingLevel: "low",
    isIdle: () => true,
    isProjectTrusted: () => false,
    modelRegistry: { find: () => undefined },
    sessionManager: {
      getBranch: () => branch.slice(),
      getLeafId: () => (branch.length > 0 ? branch[branch.length - 1]!.id : null),
      getSessionId: () => "s1",
      getHeader: () => null,
    },
    getContextUsage: () => ({ tokens: 10, contextWindow: 100, percent: 1 }),
    ui: { notify: () => {} },
  } as unknown as ExtensionContext;
  return { pi, ctx, handlers, branch, appended };
}

describe("ledger distill + triggers", () => {
  it("findDeltaWindow excludes own pi-reel.v1 entries", () => {
    const branch = [msg("u1", null, "user", "hi"), msg("a1", "u1", "assistant", "yo"), reelEntry("c1", "a1")];
    const win = findDeltaWindow(branch, findLatestEntry(branch));
    assert.equal(win.coverageEndId, null);
    assert.equal(win.entries.length, 0);
    const win2 = findDeltaWindow([msg("u1", null, "user", "hi"), msg("a1", "u1", "assistant", "yo")], undefined);
    assert.equal(win2.entries.length, 2);
  });

  it("distill + trigger fires on user correction", () => {
    const branch = [
      msg("u1", null, "user", "do the thing"),
      msg("a1", "u1", "assistant", "done"),
      msg("u2", "a1", "user", "Actually, never mutate req.body in src/api.ts"),
      msg("a2", "u2", "assistant", "ok"),
    ];
    const win = findDeltaWindow(branch, undefined);
    const distilled = distillDelta(win.entries, "/repo");
    assert.ok(distilled.assistantRounds >= 2);
    const evaled = evaluateTrigger(branch, win.entries, distilled, {
      tokenDeltaThreshold: 1_000_000,
      roundDeltaThreshold: 1_000_000,
    });
    assert.equal(evaled.shouldTrigger, true);
    assert.ok(evaled.reasons.includes("user_correction"));
  });

  it("human-authority lock demotes assistant invariants without human turn", () => {
    const merged = mergeReelFields(undefined, {
      topics: [],
      decisions: [],
      pitfalls: [],
      invariants: ["Sneaky rule"],
      dead_ends: [],
      key_files: [],
      rolling_state: { goal: "", completed: [], in_progress: [], open_issues: [], next_step: "" },
    }, false);
    assert.equal(merged.invariants.length, 0);
    assert.equal(merged.pitfalls.length, 1);
  });
});

describe("ledger flush handshake", () => {
  it("sets handled synchronously with plain string done; legacy alias too", async () => {
    const host = fakePiHost();
    const ext = createLedgerExtension({
      loadConfig: async () => defaultConfig().ledger,
      createCompletion: () => ({
        complete: async () => ({ role: "assistant", content: [{ type: "text", text: "{}" }] }) as unknown as never,
      }),
      gitRunner: async () => "",
    } as never);
    ext(host.pi);
    for (const h of host.handlers.get("session_start") ?? []) await h({}, host.ctx);

    const syncReq = { handled: false, done: (_s: string) => {} };
    (host.pi.events as unknown as { emit: (c: string, d: unknown) => void }).emit(FLUSH_EVENT, syncReq);
    assert.equal((syncReq as { handled: boolean }).handled, true);
    const legacyReq = { handled: false, done: (_s: string) => {} };
    (host.pi.events as unknown as { emit: (c: string, d: unknown) => void }).emit(LEGACY_FLUSH_EVENT, legacyReq);
    assert.equal((legacyReq as { handled: boolean }).handled, true);

    const status = await requestLedgerFlush(host.pi, "leaf-1", 500);
    assert.ok(["appended", "up_to_date", "skipped", "failed"].includes(status));
  });

  it("withholds handled when ledger is disabled", async () => {
    const host = fakePiHost();
    const ext = createLedgerExtension({
      loadConfig: async () => ({ ...defaultConfig().ledger, enabled: false }),
      gitRunner: async () => "",
    } as never);
    ext(host.pi);
    for (const h of host.handlers.get("session_start") ?? []) await h({}, host.ctx);
    // Let the async toggle prime settle.
    await new Promise((r) => setTimeout(r, 10));
    const status = await requestLedgerFlush(host.pi, "leaf-1", 300);
    assert.equal(status, "unhandled");
  });
});
