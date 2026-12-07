import assert from "node:assert/strict";
import { describe, it } from "node:test";
import type {
  ExtensionAPI,
  ExtensionContext,
  SessionEntry,
} from "@earendil-works/pi-coding-agent";
import { createLedgerExtension } from "../src/ledger/index.ts";
import { resolveAnnotatorModel } from "../src/ledger/annotator.ts";
import { distillDelta, findDeltaWindow } from "../src/ledger/distill.ts";
import { evaluateTrigger } from "../src/ledger/triggers.ts";
import { defaultConfig, loadConfig } from "../src/shared/config.ts";
import {
  ENTRY_CUSTOM_TYPE,
  findLatestEntry,
  mergeGraftFields,
} from "../src/shared/schema.ts";
import { FLUSH_EVENT, LEGACY_FLUSH_EVENTS, requestLedgerFlush } from "../src/shared/flush.ts";

function msg(id: string, parentId: string | null, role: string, text: string): SessionEntry {
  return {
    type: "message",
    id,
    parentId,
    timestamp: "2026-12-03T10:00:00Z",
    message: { role, content: [{ type: "text", text }], timestamp: 1 },
  } as unknown as SessionEntry;
}

function graftEntry(id: string, end: string): SessionEntry {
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
  it("findDeltaWindow excludes own pi-graft.v1 entries", () => {
    const branch = [msg("u1", null, "user", "hi"), msg("a1", "u1", "assistant", "yo"), graftEntry("c1", "a1")];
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
    const merged = mergeGraftFields(undefined, {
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
    for (const legacyEvent of LEGACY_FLUSH_EVENTS) {
      const legacyReq = { handled: false, done: (_s: string) => {} };
      (host.pi.events as unknown as { emit: (c: string, d: unknown) => void }).emit(legacyEvent, legacyReq);
      assert.equal((legacyReq as { handled: boolean }).handled, true, `legacy ${legacyEvent} handled`);
    }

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

type AnnotatorCtx = Parameters<typeof resolveAnnotatorModel>[0];

function registryCtx(
  found: Record<string, { provider: string; id: string }>,
  sessionModel?: { provider: string; id: string },
): AnnotatorCtx {
  return {
    model: sessionModel,
    modelRegistry: {
      find: (provider: string, id: string) => found[`${provider}/${id}`],
    },
  } as unknown as AnnotatorCtx;
}

async function withEnv(vars: Record<string, string | undefined>, fn: () => Promise<void>): Promise<void> {
  const saved: Record<string, string | undefined> = {};
  for (const key of Object.keys(vars)) saved[key] = process.env[key];
  try {
    for (const [key, value] of Object.entries(vars)) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
    // Await inside try so finally restores env only after fn settles;
    // bare `return fn()` would restore before the async body runs.
    return await fn();
  } finally {
    for (const key of Object.keys(vars)) {
      if (saved[key] === undefined) delete process.env[key];
      else process.env[key] = saved[key] as string;
    }
  }
}

const LEDGER_ENV_KEYS = [
  "PI_GRAFT_LEDGER_PROVIDER",
  "PI_GRAFT_LEDGER_MODEL",
  "PI_REEL_LEDGER_PROVIDER",
  "PI_REEL_LEDGER_MODEL",
  "PI_LEDGER_PROVIDER",
  "PI_LEDGER_MODEL",
];

function noFileCtx() {
  return { cwd: "/nonexistent-pi-graft-ledger-test", isProjectTrusted: () => true };
}

describe("ledger model regression (frozen behavior)", () => {
  it("resolveAnnotatorModel order: config.model > Pi defaults > session model", () => {
    const cfgM = { provider: "cfg", id: "c" };
    const piM = { provider: "pi", id: "p" };
    const sessM = { provider: "sess", id: "s" };
    const ctx = registryCtx({ "cfg/c": cfgM, "pi/p": piM }, sessM);
    assert.equal(
      resolveAnnotatorModel(ctx, { model: { provider: "cfg", id: "c" } }, { provider: "pi", id: "p" }),
      cfgM,
    );
    assert.equal(resolveAnnotatorModel(ctx, {}, { provider: "pi", id: "p" }), piM);
    assert.equal(resolveAnnotatorModel(ctx, {}, undefined), sessM);
  });

  it("unknown config.model falls through to Pi defaults, then session", () => {
    const piM = { provider: "pi", id: "p" };
    const sessM = { provider: "sess", id: "s" };
    const ctx = registryCtx({ "pi/p": piM }, sessM);
    assert.equal(
      resolveAnnotatorModel(ctx, { model: { provider: "nope", id: "n" } }, { provider: "pi", id: "p" }),
      piM,
    );
    assert.equal(
      resolveAnnotatorModel(ctx, { model: { provider: "nope", id: "n" } }, undefined),
      sessM,
    );
  });

  it("PI_GRAFT_LEDGER_PROVIDER/MODEL env sets ledger.model", async () => {
    await withEnv(
      {
        PI_GRAFT_LEDGER_PROVIDER: "E",
        PI_GRAFT_LEDGER_MODEL: "e",
        PI_REEL_LEDGER_PROVIDER: undefined,
        PI_REEL_LEDGER_MODEL: undefined,
        PI_LEDGER_PROVIDER: undefined,
        PI_LEDGER_MODEL: undefined,
      },
      async () => {
        const config = await loadConfig(noFileCtx());
        assert.deepEqual(config.ledger.model, { provider: "E", id: "e" });
      },
    );
    for (const key of LEDGER_ENV_KEYS) assert.equal(process.env[key], undefined);
  });

  it("PI_REEL_* env still works as a fallback when PI_GRAFT_* is absent", async () => {
    await withEnv(
      {
        PI_GRAFT_LEDGER_PROVIDER: undefined,
        PI_GRAFT_LEDGER_MODEL: undefined,
        PI_REEL_LEDGER_PROVIDER: "R",
        PI_REEL_LEDGER_MODEL: "r",
        PI_LEDGER_PROVIDER: undefined,
        PI_LEDGER_MODEL: undefined,
      },
      async () => {
        const config = await loadConfig(noFileCtx());
        assert.deepEqual(config.ledger.model, { provider: "R", id: "r" });
      },
    );
    for (const key of LEDGER_ENV_KEYS) assert.equal(process.env[key], undefined);
  });

  it("PI_LEDGER_* legacy aliases still work", async () => {
    await withEnv(
      {
        PI_GRAFT_LEDGER_PROVIDER: undefined,
        PI_GRAFT_LEDGER_MODEL: undefined,
        PI_REEL_LEDGER_PROVIDER: undefined,
        PI_REEL_LEDGER_MODEL: undefined,
        PI_LEDGER_PROVIDER: "L",
        PI_LEDGER_MODEL: "l",
      },
      async () => {
        const config = await loadConfig(noFileCtx());
        assert.deepEqual(config.ledger.model, { provider: "L", id: "l" });
      },
    );
    for (const key of LEDGER_ENV_KEYS) assert.equal(process.env[key], undefined);
  });

  it("settings.json pi-graft/pi-reel keys are ignored; only defaultProvider/defaultModel feed Pi defaults", () => {
    const settings = {
      "pi-graft": {
        ledger: { model: { provider: "X", id: "x" } },
        splice: { model: { provider: "X", id: "x" } },
      },
      // Legacy key stays inert too.
      "pi-reel": {
        ledger: { model: { provider: "X", id: "x" } },
        splice: { model: { provider: "X", id: "x" } },
      },
      defaultProvider: "S",
      defaultModel: "s",
    };
    // Same extraction the ledger uses (ledger/index.ts configuredDefaultModel):
    // only the two Pi-native fields, never the pi-graft key.
    const s = settings as unknown as { defaultProvider?: unknown; defaultModel?: unknown };
    const provider = typeof s.defaultProvider === "string" ? s.defaultProvider.trim() : "";
    const id = typeof s.defaultModel === "string" ? s.defaultModel.trim() : "";
    const pair = provider && id ? { provider, id } : undefined;
    assert.deepEqual(pair, { provider: "S", id: "s" });

    // The X/x pair from the pi-graft / pi-reel keys is inert: even when it
    // is the only registered model, resolution never selects it.
    const xM = { provider: "X", id: "x" };
    const sessM = { provider: "sess", id: "s" };
    assert.equal(resolveAnnotatorModel(registryCtx({ "X/x": xM }, sessM), {}, pair), sessM);
    // And the honored S/s defaults win over the session model when registered.
    const sM = { provider: "S", id: "s" };
    assert.equal(resolveAnnotatorModel(registryCtx({ "S/s": sM, "X/x": xM }, sessM), {}, pair), sM);
  });
});

describe("ledger stale context guards", () => {
  const STALE_MESSAGE = "Context is stale after session replacement";
  type Handler = (event: unknown, ctx: ExtensionContext) => unknown;
  type CommandHandler = (args: string, ctx: ExtensionContext) => Promise<unknown>;

  function staleLedgerHost() {
    const handlers = new Map<string, Handler[]>();
    const commands = new Map<string, { handler: CommandHandler }>();
    const mkStaleCtx = () => {
      const staleError = new Error(STALE_MESSAGE);
      const ctx = {
        cwd: "/repo",
        isIdle: () => {
          throw staleError;
        },
        isProjectTrusted: () => false,
        ui: { notify: () => {} },
      } as unknown as ExtensionContext;
      // The sessionManager getter itself throws once Pi invalidates the ctx.
      Object.defineProperty(ctx, "sessionManager", {
        get() {
          throw staleError;
        },
      });
      return ctx;
    };
    const pi = {
      on(event: string, handler: Handler) {
        const list = handlers.get(event) ?? [];
        list.push(handler);
        handlers.set(event, list);
        return () => {};
      },
      events: { on() {}, emit() {} },
      registerCommand(name: string, spec: { handler: CommandHandler }) {
        commands.set(name, spec);
      },
      appendEntry() {
        throw new Error("must not append on a stale ctx");
      },
      getSettings() {
        return {};
      },
    } as unknown as ExtensionAPI;
    return { pi, handlers, commands, mkStaleCtx };
  }

  it("/reel with a stale ctx resolves without touching the session", async () => {
    const host = staleLedgerHost();
    const ext = createLedgerExtension({
      loadConfig: async () => defaultConfig().ledger,
    } as never);
    ext(host.pi);
    const reel = host.commands.get("reel");
    assert.ok(reel);
    await reel.handler("", host.mkStaleCtx());
  });

  it("/annotate with a stale ctx resolves without touching the session", async () => {
    const host = staleLedgerHost();
    const ext = createLedgerExtension({
      loadConfig: async () => defaultConfig().ledger,
    } as never);
    ext(host.pi);
    const annotate = host.commands.get("annotate");
    assert.ok(annotate);
    await annotate.handler("", host.mkStaleCtx());
  });

  it("session_start with a stale ctx settles with no unhandled rejection", async () => {
    const host = staleLedgerHost();
    let release!: (value: unknown) => void;
    const gate = new Promise<unknown>((resolve) => {
      release = resolve;
    });
    const ext = createLedgerExtension({
      loadConfig: () => gate.then(() => defaultConfig().ledger),
    } as never);
    ext(host.pi);
    const failures: unknown[] = [];
    const onUnhandled = (reason: unknown) => {
      failures.push(reason);
    };
    process.on("unhandledRejection", onUnhandled);
    try {
      // Fire session_start while config is still loading, then let the load
      // finish after the ctx has gone stale (the `pi -p` replacement order).
      const stale = host.mkStaleCtx();
      for (const h of host.handlers.get("session_start") ?? []) await h({}, stale);
      release(undefined);
      await new Promise((r) => setTimeout(r, 20));
      assert.equal(failures.length, 0);
    } finally {
      process.removeListener("unhandledRejection", onUnhandled);
    }
  });
});
