import assert from "node:assert/strict";
import { existsSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, it } from "node:test";
import type {
  ExtensionAPI,
  ExtensionCommandContext,
  ExtensionContext,
  SessionEntry,
} from "@earendil-works/pi-coding-agent";
import { defaultConfig, type SpliceConfig } from "../src/config.ts";
import { checkPreconditions, nextSuppressionFloor, passesAlignedShrinkage, passesShrinkage } from "../src/guards.ts";
import {
  AUTO_PENDING_TTL_MS,
  createGraftExtension,
  ENTRY_CUSTOM_TYPE,
  type GraftDependencies,
  resolveSpliceModel,
  workerFallbackModels,
} from "../src/index.ts";
import { lastMessageEntryId } from "../src/lineage.ts";
import type { GraftEntryV1 } from "../src/schema.ts";

/** Splice-focused harness: extraction disabled, splice config injected. */
function createSpliceExtension(
  deps: Omit<GraftDependencies, "loadConfig"> & { loadConfig: () => Promise<SpliceConfig> },
) {
  const { loadConfig, ...rest } = deps;
  return createGraftExtension({
    logSplice: () => {},
    ...rest,
    loadConfig: async () => ({
      ...defaultConfig(),
      extract: { ...defaultConfig().extract, enabled: false },
      splice: await loadConfig(),
    }),
  });
}

import { AUTO_DISPATCH_FALLBACK_NOTICE, canDispatchCommand } from "../src/switch.ts";

function msg(id: string, role: string): SessionEntry {
  return {
    type: "message",
    id,
    parentId: null,
    timestamp: "2026-12-03T10:00:00Z",
    message: { role, content: [{ type: "text", text: "t" }], timestamp: 1 },
  } as unknown as SessionEntry;
}

function abortedMsg(id: string): SessionEntry {
  const e = msg(id, "assistant") as unknown as { message: Record<string, unknown> };
  e.message.stopReason = "aborted";
  return e as unknown as SessionEntry;
}

function graft(id: string, end: string, goal = "current task"): SessionEntry {
  const data: GraftEntryV1 = {
    schema_version: 1,
    coverage_start_id: null,
    coverage_end_id: end,
    has_human_turn: true,
    git_head: null,
    dirty_files: [],
    producer_model: "test/m",
    topics: ["t"],
    decisions: [],
    pitfalls: [],
    invariants: [],
    dead_ends: [],
    key_files: [],
    rolling_state: { goal, completed: [], in_progress: [], open_issues: [], next_step: "next" },
  };
  return {
    type: "custom",
    id,
    parentId: end,
    timestamp: "2026-12-03T10:00:01Z",
    customType: ENTRY_CUSTOM_TYPE,
    data,
  } as unknown as SessionEntry;
}

function fakeSpliceHost() {
  const handlers = new Map<string, Array<(event: unknown, ctx: ExtensionContext) => unknown>>();
  const commands = new Map<string, (args: string, ctx: ExtensionCommandContext) => Promise<unknown>>();
  const branch: SessionEntry[] = [];
  const notices: string[] = [];
  const sent: Array<{ text: string; opts: unknown }> = [];
  const pi = {
    on(event: string, handler: (event: unknown, ctx: ExtensionContext) => unknown) {
      const list = handlers.get(event) ?? [];
      list.push(handler);
      handlers.set(event, list);
      return () => {};
    },
    events: { on() {}, emit() {} },
    registerCommand(name: string, spec: { handler: (args: string, ctx: ExtensionCommandContext) => Promise<unknown> }) {
      commands.set(name, spec.handler);
    },
    getSettings() {
      return {};
    },
    getThinkingLevel() {
      return "low";
    },
    sendUserMessage: async (text: string, opts: unknown) => {
      sent.push({ text, opts });
    },
  } as unknown as ExtensionAPI;
  const ctx = {
    cwd: "/repo",
    model: { provider: "commandcode", id: "m" },
    thinkingLevel: "low",
    isIdle: () => true,
    isProjectTrusted: () => false,
    sessionManager: {
      getBranch: () => branch.slice(),
      getLeafId: () => (branch.length > 0 ? branch[branch.length - 1]!.id : null),
      getSessionId: () => "s1",
      getSessionFile: () => undefined,
      getSessionDir: () => "/tmp/pi-graft-test",
    },
    getContextUsage: () => ({ tokens: 100_000, contextWindow: 200_000, percent: 50 }),
    ui: {
      notify: (m: string) => {
        notices.push(m);
      },
    },
  } as unknown as ExtensionContext;
  const cmdCtx = { ...ctx, switchSession: async () => {} } as unknown as ExtensionCommandContext;
  return { pi, ctx, cmdCtx, handlers, commands, branch, notices, sent: () => sent };
}

describe("splice guards", () => {
  it("fresh-fork immunity + thresholds + shrinkage", () => {
    const base = {
      idleThresholdPercent: 20,
      midSessionThresholdPercent: 70,
      minRoundsSinceFork: 2,
      shrinkageRatio: 0.85,
      suppressedBypassTokens: 8000,
    };
    assert.equal(
      checkPreconditions("idle", { percent: 50, tokens: 1, newRoundsSinceFork: 0, leafId: "a" }, base).fire,
      false,
    );
    assert.equal(
      checkPreconditions("idle", { percent: 50, tokens: 1, newRoundsSinceFork: 2, leafId: "a" }, base).fire,
      true,
    );
    assert.equal(
      checkPreconditions("mid_session", { percent: 50, tokens: 1, newRoundsSinceFork: 5, leafId: "a" }, base).fire,
      false,
    );
    assert.equal(passesShrinkage(1000, 900, 0.85), false);
    assert.equal(passesShrinkage(1000, 800, 0.85), true);
    assert.equal(nextSuppressionFloor(1000, 8000), 9000);
  });

  it("per-trigger gates: enabled, own threshold, token floor (AND), own round immunity", () => {
    const base = {
      idleThresholdPercent: 20,
      midSessionThresholdPercent: 70,
      minRoundsSinceFork: 2,
      shrinkageRatio: 0.85,
      suppressedBypassTokens: 8000,
      onIdle: { enabled: true, minimumTokens: 20_000 },
      onShutdown: { enabled: true, thresholdPercent: 40, minimumTokens: 0, minRoundsSinceFork: 1 },
      onMidSession: { enabled: false, minimumTokens: 0 },
    };
    const snap = (percent: number, tokens: number, rounds = 2) => ({
      percent,
      tokens,
      newRoundsSinceFork: rounds,
      leafId: "a",
    });
    // Idle: percent met but below the token floor; both met fires.
    assert.equal(checkPreconditions("idle", snap(50, 10_000), base).reason, "below_minimum_tokens");
    assert.equal(checkPreconditions("idle", snap(50, 30_000), base).fire, true);
    // Token floor alone never fires below the percent threshold.
    assert.equal(checkPreconditions("idle", snap(10, 90_000), base).reason, "below_idle_threshold");
    // Shutdown: own threshold, decoupled from idle; one round suffices.
    assert.equal(checkPreconditions("shutdown", snap(30, 30_000, 1), base).reason, "below_shutdown_threshold");
    assert.equal(checkPreconditions("shutdown", snap(45, 30_000, 1), base).fire, true);
    assert.equal(checkPreconditions("idle", snap(45, 30_000, 1), base).reason, "fresh_fork_immunity");
    // Disabled trigger; manual is never gated by triggers.
    assert.equal(checkPreconditions("mid_session", snap(90, 90_000), base).reason, "trigger_disabled");
    assert.equal(checkPreconditions("manual", snap(1, 1, 0), base).fire, true);
    // Shutdown falls back to the flat idle threshold when unset.
    const flat = { ...base, onShutdown: { enabled: true, minimumTokens: 0 } };
    assert.equal(checkPreconditions("shutdown", snap(25, 1), flat).fire, true);
  });

  it("aligned shrinkage compares on one clock (system overhead on both sides)", () => {
    // Provider 120k = 100k span + 20k overhead; fork 90k approx is NOT a shrink at 0.85.
    assert.equal(passesShrinkage(120_000, 90_000, 0.85), true, "raw gate is fooled");
    assert.equal(passesAlignedShrinkage(120_000, 100_000, 90_000, 0.85), false);
    assert.equal(passesAlignedShrinkage(120_000, 100_000, 40_000, 0.85), true);
    // Unknown parent span falls back to the raw gate.
    assert.equal(passesAlignedShrinkage(120_000, undefined, 90_000, 0.85), true);
    // Overhead is clamped: poisoned provider usage cannot inflate the baseline unboundedly.
    assert.equal(passesAlignedShrinkage(209_334, 20_000, 30_000, 0.85), false);
  });

  it("message-leaf guard ignores custom entries", () => {
    const branch = [msg("u1", "user"), msg("a1", "assistant")];
    assert.equal(lastMessageEntryId(branch), "a1");
    // Both the canonical and the legacy custom types are ignored by the message-leaf guard.
    const withLegacyCustom = [
      ...branch,
      { type: "custom", id: "c0", customType: "pi-reel.v1" } as unknown as SessionEntry,
    ];
    assert.equal(lastMessageEntryId(withLegacyCustom), "a1");
    const withCustom = [...branch, { type: "custom", id: "c1", customType: "pi-graft.v1" } as unknown as SessionEntry];
    assert.equal(lastMessageEntryId(withCustom), "a1");
  });
});

describe("splice wiring flags", () => {
  it("assemble passes refreshTailReads:true", () => {
    const src = readFileSync(new URL("../src/assemble.ts", import.meta.url), "utf8");
    assert.match(src, /refreshTailReads:\s*true/);
  });

  it("remember passes --include-pitfalls", () => {
    const src = readFileSync(new URL("../src/remember.ts", import.meta.url), "utf8");
    assert.match(src, /--include-pitfalls/);
  });
});

describe("splice model resolution", () => {
  const base = defaultConfig().splice;
  const ctxWith = (model: unknown) => ({ model }) as never;

  it("file splice.model wins over Pi defaults and session model", () => {
    assert.deepEqual(
      resolveSpliceModel(
        ctxWith({ provider: "S", id: "s" }),
        { ...base, model: { provider: "A", id: "a" } },
        { provider: "P", id: "p" },
      ),
      { provider: "A", model: "a" },
    );
  });

  it("session model (/model) beats Pi settings defaults", () => {
    assert.deepEqual(resolveSpliceModel(ctxWith({ provider: "S", id: "s" }), base, { provider: "P", id: "p" }), {
      provider: "S",
      model: "s",
    });
  });

  it("Pi settings defaults beat the builtin when no session model", () => {
    assert.deepEqual(resolveSpliceModel(ctxWith(undefined), base, { provider: "P", id: "p" }), {
      provider: "P",
      model: "p",
    });
  });

  it("session model beats the builtin default", () => {
    assert.deepEqual(resolveSpliceModel(ctxWith({ provider: "S", id: "s" }), base, undefined), {
      provider: "S",
      model: "s",
    });
  });

  it("builtin defaultProvider/defaultModel is last", () => {
    assert.deepEqual(resolveSpliceModel(ctxWith(undefined), base, undefined), {
      provider: "commandcode",
      model: "deepseek/deepseek-v4.1-flash",
    });
  });

  it("well-formed unknown pair passes through without registry gating", () => {
    assert.deepEqual(
      resolveSpliceModel(ctxWith(undefined), { ...base, model: { provider: "ZZZ", id: "zzz" } }, undefined),
      { provider: "ZZZ", model: "zzz" },
    );
  });

  it("session model api travels with the session model", () => {
    assert.deepEqual(
      resolveSpliceModel(ctxWith({ api: "openai-responses", provider: "meta", id: "muse-ember-1.1" }), base, {
        provider: "P",
        id: "p",
      }),
      { api: "openai-responses", provider: "meta", model: "muse-ember-1.1" },
    );
  });

  it("config splice.model does not inherit the session model's api (different model)", () => {
    const resolved = resolveSpliceModel(
      ctxWith({ api: "openai-responses", provider: "meta", id: "muse-ember-1.1" }),
      { ...base, model: { provider: "A", id: "a" } },
      undefined,
    );
    assert.deepEqual(resolved, { provider: "A", model: "a" });
    assert.equal(resolved.api, undefined);
  });

  it("config splice.model.api and Pi-defaults api propagate on their own branches", () => {
    assert.deepEqual(
      resolveSpliceModel(
        ctxWith(undefined),
        { ...base, model: { provider: "meta", id: "muse-ember-1.1", api: "openai-responses" } },
        undefined,
      ),
      { api: "openai-responses", provider: "meta", model: "muse-ember-1.1" },
    );
    assert.deepEqual(
      resolveSpliceModel(ctxWith(undefined), base, { provider: "P", id: "p", api: "anthropic-messages" }),
      { api: "anthropic-messages", provider: "P", model: "p" },
    );
  });

  it("manual splice passes the session model api to compile", async () => {
    const host = fakeSpliceHost();
    host.branch.push(msg("u1", "user"), msg("a1", "assistant"));
    (host.cmdCtx as unknown as { model: unknown }).model = {
      api: "openai-responses",
      provider: "meta",
      id: "muse-ember-1.1",
    };
    let seen: { api?: string; provider: string; model: string } | undefined;
    const ext = createSpliceExtension({
      loadConfig: async () => ({ ...defaultConfig().splice, minRoundsSinceFork: 1 }),
      getPiDefaults: () => ({ provider: "P", id: "p" }),
      compile: (async (input: { api?: string; provider: string; model: string }) => {
        seen = { api: input.api, provider: input.provider, model: input.model };
        return {
          fork: "/tmp/pi-graft-fork.jsonl",
          approxTokens: 10,
          messageCount: 1,
          files: [],
          gitRepo: false,
          tailAppended: 1,
          thinkingStripped: true,
          tailGuard: { engaged: false, droppedToEmpty: false },
        };
      }) as never,
      switchToFork: (async () => true) as never,
    } as never);
    ext(host.pi);
    await host.commands.get("splice")!("", host.cmdCtx);
    assert.deepEqual(seen, { api: "openai-responses", provider: "meta", model: "muse-ember-1.1" });
  });

  it("manual splice passes file model to compile ahead of injected Pi defaults", async () => {
    const host = fakeSpliceHost();
    host.branch.push(msg("u1", "user"), msg("a1", "assistant"));
    let seen: { provider: string; model: string } | undefined;
    const ext = createSpliceExtension({
      loadConfig: async () => ({
        ...defaultConfig().splice,
        model: { provider: "A", id: "a" },
        minRoundsSinceFork: 1,
      }),
      getPiDefaults: () => ({ provider: "P", id: "p" }),
      compile: (async (input: { provider: string; model: string }) => {
        seen = { provider: input.provider, model: input.model };
        return {
          fork: "/tmp/pi-graft-fork.jsonl",
          approxTokens: 10,
          messageCount: 1,
          files: [],
          gitRepo: false,
          tailAppended: 1,
          thinkingStripped: false,
          tailGuard: { engaged: false, droppedToEmpty: false },
        };
      }) as never,
      switchToFork: (async () => true) as never,
    } as never);
    ext(host.pi);
    const entry = host.commands.get("splice");
    assert.ok(entry);
    await entry("", host.cmdCtx);
    assert.deepEqual(seen, { provider: "A", model: "a" });
  });

  it("default Pi-defaults seam falls through to the session model", async () => {
    const host = fakeSpliceHost();
    host.branch.push(msg("u1", "user"), msg("a1", "assistant"));
    let seen: { provider: string; model: string } | undefined;
    const ext = createSpliceExtension({
      loadConfig: async () => ({
        ...defaultConfig().splice,
        minRoundsSinceFork: 1,
      }),
      compile: (async (input: { provider: string; model: string }) => {
        seen = { provider: input.provider, model: input.model };
        return {
          fork: "/tmp/pi-graft-fork.jsonl",
          approxTokens: 10,
          messageCount: 1,
          files: [],
          gitRepo: false,
          tailAppended: 1,
          thinkingStripped: false,
          tailGuard: { engaged: false, droppedToEmpty: false },
        };
      }) as never,
      switchToFork: (async () => true) as never,
    } as never);
    ext(host.pi);
    const entry = host.commands.get("splice");
    assert.ok(entry);
    await entry("", host.cmdCtx);
    // Fake host pi.getSettings() returns {} (no Pi defaults), so the
    // session model (commandcode/m) wins over the builtin default.
    assert.deepEqual(seen, { provider: "commandcode", model: "m" });
  });
});

describe("splice extension", () => {
  it("manual splice compiles from post-flush branch and switches (no self-abort)", async () => {
    const host = fakeSpliceHost();
    host.branch.push(msg("u1", "user"), msg("a1", "assistant"));
    let seenBranchLen = 0;
    let fork = "";
    const ext = createSpliceExtension({
      loadConfig: async () => ({
        ...defaultConfig().splice,
        minRoundsSinceFork: 1,
      }),
      compile: (async (input: { branch: SessionEntry[] }) => {
        seenBranchLen = input.branch.length;
        fork = "/tmp/pi-graft-fork.jsonl";
        return {
          fork,
          approxTokens: 10,
          messageCount: 1,
          files: [],
          gitRepo: false,
          tailAppended: 1,
          thinkingStripped: false,
          tailGuard: { engaged: false, droppedToEmpty: false },
        };
      }) as never,
      switchToFork: (async () => true) as never,
    } as never);
    ext(host.pi);
    // Custom entries (canonical and legacy) bump raw leafId but not the message leaf.
    host.branch.push({ type: "custom", id: "c0", customType: "pi-reel.v1", data: {} } as unknown as SessionEntry);
    host.branch.push({ type: "custom", id: "c1", customType: "pi-graft.v1", data: {} } as unknown as SessionEntry);
    const entry = host.commands.get("splice");
    assert.ok(entry);
    await entry("", host.cmdCtx);
    assert.equal(seenBranchLen, 4);
  });

  it("disabled splice no-ops", async () => {
    const host = fakeSpliceHost();
    host.branch.push(msg("u1", "user"), msg("a1", "assistant"));
    let compiles = 0;
    const ext = createSpliceExtension({
      loadConfig: async () => ({ ...defaultConfig().splice, enabled: false }),
      compile: (async () => {
        compiles += 1;
        return {
          fork: "/tmp/x",
          approxTokens: 1,
          messageCount: 0,
          files: [],
          gitRepo: false,
          tailAppended: 0,
          thinkingStripped: false,
        };
      }) as never,
      switchToFork: (async () => true) as never,
    } as never);
    ext(host.pi);
    const entry = host.commands.get("splice");
    assert.ok(entry);
    await entry("", host.cmdCtx);
    assert.equal(compiles, 0);
    assert.ok(host.notices.some((n) => /disabled/.test(n)));
  });

  it("auto-dispatch falls back with notice on unsupported hosts", async () => {
    assert.equal(canDispatchCommand({} as ExtensionAPI), false);
    // Unsupported host: no sendUserMessage -> fallback notice, no throw.
    const host = fakeSpliceHost();
    delete (host.pi as unknown as Record<string, unknown>).sendUserMessage;
    host.branch.push(msg("u1", "user"), msg("a1", "assistant"));
    let compiles = 0;
    const ext = createSpliceExtension({
      loadConfig: async () => ({
        ...defaultConfig().splice,
        minRoundsSinceFork: 1,
        midSessionThresholdPercent: 10,
      }),
      compile: (async () => {
        compiles += 1;
        return {
          fork: "/tmp/x",
          approxTokens: 1,
          messageCount: 0,
          files: [],
          gitRepo: false,
          tailAppended: 0,
          thinkingStripped: false,
        };
      }) as never,
      switchToFork: (async () => true) as never,
    } as never);
    ext(host.pi);
    for (const h of host.handlers.get("turn_end") ?? []) await h({}, host.ctx);
    await new Promise((r) => setTimeout(r, 20));
    // turn_end path requires unresolved-tool check pass (branch has no tool calls) and
    // auto-dispatch unsupported -> fallback notice, no compile via auto path.
    assert.ok(host.notices.some((n) => n === AUTO_DISPATCH_FALLBACK_NOTICE) || compiles === 0);
  });

  it("stale ctx manual splice resolves false without touching the session", async () => {
    const host = fakeSpliceHost();
    host.branch.push(msg("u1", "user"), msg("a1", "assistant"));
    let compiles = 0;
    const ext = createSpliceExtension({
      loadConfig: async () => ({ ...defaultConfig().splice, minRoundsSinceFork: 1 }),
      compile: (async () => {
        compiles += 1;
        return {
          fork: "/tmp/x",
          approxTokens: 1,
          messageCount: 0,
          files: [],
          gitRepo: false,
          tailAppended: 0,
          thinkingStripped: false,
        };
      }) as never,
      switchToFork: (async () => true) as never,
    } as never);
    ext(host.pi);
    const staleError = new Error("Context is stale after session replacement");
    const staleCmdCtx = {
      cwd: "/repo",
      isIdle: () => {
        throw staleError;
      },
      ui: { notify: () => {} },
    } as unknown as ExtensionCommandContext;
    Object.defineProperty(staleCmdCtx, "sessionManager", {
      get() {
        throw staleError;
      },
    });
    const entry = host.commands.get("splice");
    assert.ok(entry);
    await entry("", staleCmdCtx);
    assert.equal(compiles, 0);
  });

  const fakeResult = (fork = "/tmp/pi-graft-fork.jsonl", approxTokens = 10) => ({
    fork,
    approxTokens,
    messageCount: 1,
    files: [],
    gitRepo: false,
    tailAppended: 1,
    thinkingStripped: false,
    tailGuard: { engaged: false, droppedToEmpty: false },
  });

  it("fallback notice is shown once per session, not on every qualifying turn", async () => {
    const host = fakeSpliceHost();
    delete (host.pi as unknown as Record<string, unknown>).sendUserMessage;
    host.branch.push(msg("u1", "user"), msg("a1", "assistant"));
    const ext = createSpliceExtension({
      loadConfig: async () => ({ ...defaultConfig().splice, minRoundsSinceFork: 1, midSessionThresholdPercent: 10 }),
      compile: (async () => fakeResult()) as never,
      switchToFork: (async () => true) as never,
    } as never);
    ext(host.pi);
    for (let i = 0; i < 3; i += 1) {
      host.branch.push(msg(`a${i + 2}`, "assistant"));
      for (const h of host.handlers.get("turn_end") ?? []) await h({}, host.ctx);
      await new Promise((r) => setTimeout(r, 10));
    }
    assert.equal(host.notices.filter((n) => n === AUTO_DISPATCH_FALLBACK_NOTICE).length, 1);
  });

  it("input guard swallows a stray /splice --auto with a structured result", async () => {
    const host = fakeSpliceHost();
    createSpliceExtension({ loadConfig: async () => defaultConfig().splice })(host.pi);
    const [guard] = host.handlers.get("input") ?? [];
    assert.ok(guard);
    assert.deepEqual(await guard({ type: "input", text: "/splice --auto", source: "extension" }, host.ctx), {
      action: "handled",
    });
    assert.deepEqual(await guard({ type: "input", text: "hello", source: "interactive" }, host.ctx), {
      action: "continue",
    });
    assert.equal(host.handlers.get("before_agent_start"), undefined);
  });

  it("dispatched --auto still fires after the leaf advanced (fresh re-check, no strict leaf gate)", async () => {
    const host = fakeSpliceHost();
    host.branch.push(msg("u1", "user"), msg("a1", "assistant"), graft("g1", "a1"));
    let compiles = 0;
    let switched = 0;
    const ext = createSpliceExtension({
      loadConfig: async () => ({ ...defaultConfig().splice, minRoundsSinceFork: 1 }),
      compile: (async () => {
        compiles += 1;
        return fakeResult();
      }) as never,
      switchToFork: (async () => {
        switched += 1;
        return true;
      }) as never,
    } as never);
    // Simulate Pi routing: the command runs immediately, after the agent appended another message.
    (host.pi as unknown as { sendUserMessage: unknown }).sendUserMessage = async (text: string) => {
      host.branch.push(msg("a2", "assistant"));
      const [cmd, ...rest] = text.slice(1).split(" ");
      await host.commands.get(cmd!)!(rest.join(" "), host.cmdCtx);
    };
    ext(host.pi);
    for (const h of host.handlers.get("turn_end") ?? []) await h({}, host.ctx);
    for (const h of host.handlers.get("agent_settled") ?? []) await h({}, host.ctx);
    await new Promise((r) => setTimeout(r, 20));
    assert.equal(compiles, 1);
    assert.equal(switched, 1);
  });

  it("stray or expired --auto never compiles", async () => {
    const host = fakeSpliceHost();
    host.branch.push(msg("u1", "user"), msg("a1", "assistant"));
    let compiles = 0;
    let clock = 1_000;
    const ext = createSpliceExtension({
      now: () => clock,
      loadConfig: async () => ({ ...defaultConfig().splice, minRoundsSinceFork: 1 }),
      compile: (async () => {
        compiles += 1;
        return fakeResult();
      }) as never,
      switchToFork: (async () => true) as never,
    } as never);
    ext(host.pi);
    const cmd = host.commands.get("splice")!;
    await cmd("--auto", host.cmdCtx); // no pending
    assert.equal(compiles, 0);
    for (const h of host.handlers.get("turn_end") ?? []) await h({}, host.ctx);
    for (const h of host.handlers.get("agent_settled") ?? []) await h({}, host.ctx);
    await new Promise((r) => setTimeout(r, 20));
    assert.equal(host.sent().length, 1);
    clock += AUTO_PENDING_TTL_MS + 1;
    await cmd("--auto", host.cmdCtx);
    assert.equal(compiles, 0);
  });

  it("mid-session --auto stops the run, and resumes the current session if no fork happens", async () => {
    const host = fakeSpliceHost();
    host.branch.push(msg("u1", "user"), msg("a1", "assistant"), graft("g1", "a1"));
    let idle = false;
    let aborted = 0;
    const resumes: string[] = [];
    const cmdCtx = {
      ...host.cmdCtx,
      isIdle: () => idle,
      abort: () => {
        aborted += 1;
        idle = true;
        host.branch.push(abortedMsg(`ab${aborted}`));
      },
      waitForIdle: async () => {},
      getContextUsage: () => ({ tokens: 100_000, contextWindow: 200_000, percent: 80 }),
    } as unknown as ExtensionCommandContext;
    const ext = createSpliceExtension({
      loadConfig: async () => ({ ...defaultConfig().splice, minRoundsSinceFork: 1 }),
      // No shrinkage -> fork discarded -> run must resume on the current session.
      compile: (async () => fakeResult(join(mkdtempSync(join(tmpdir(), "pg-")), "f.jsonl"), 99_000)) as never,
      switchToFork: (async () => true) as never,
    } as never);
    (host.pi as unknown as { sendUserMessage: unknown }).sendUserMessage = async (text: string) => {
      if (text.startsWith("/")) {
        await host.commands.get("splice")!("--auto", cmdCtx);
      } else {
        resumes.push(text);
      }
    };
    ext(host.pi);
    const ctx80 = {
      ...host.ctx,
      getContextUsage: () => ({ tokens: 100_000, contextWindow: 200_000, percent: 80 }),
    } as unknown as ExtensionContext;
    for (const h of host.handlers.get("turn_end") ?? []) await h({}, ctx80);
    await new Promise((r) => setTimeout(r, 30));
    assert.equal(aborted, 1);
    assert.deepEqual(resumes, ["Continue with the task."]);
  });

  it("agent_settled fired during --auto waitForIdle never triggers a second compile", async () => {
    const host = fakeSpliceHost();
    host.branch.push(msg("u1", "user"), msg("a1", "assistant"), graft("g1", "a1"));
    let idle = false;
    let compiles = 0;
    let dispatches = 0;
    const cmdCtx = {
      ...host.cmdCtx,
      isIdle: () => idle,
      abort: () => {},
      // Pi fires agent_settled while the aborted run winds down.
      waitForIdle: async () => {
        idle = true;
        for (const h of host.handlers.get("agent_settled") ?? []) await h({}, host.ctx);
        await new Promise((r) => setTimeout(r, 10));
      },
      getContextUsage: () => ({ tokens: 100_000, contextWindow: 200_000, percent: 80 }),
    } as unknown as ExtensionCommandContext;
    const ext = createSpliceExtension({
      loadConfig: async () => ({ ...defaultConfig().splice, minRoundsSinceFork: 1 }),
      compile: (async () => {
        compiles += 1;
        return fakeResult();
      }) as never,
      switchToFork: (async () => true) as never,
    } as never);
    (host.pi as unknown as { sendUserMessage: unknown }).sendUserMessage = async (text: string) => {
      if (!text.startsWith("/")) return;
      dispatches += 1;
      if (dispatches === 1) await host.commands.get("splice")!("--auto", cmdCtx);
    };
    ext(host.pi);
    const ctx80 = {
      ...host.ctx,
      getContextUsage: () => ({ tokens: 100_000, contextWindow: 200_000, percent: 80 }),
    } as unknown as ExtensionContext;
    for (const h of host.handlers.get("turn_end") ?? []) await h({}, ctx80);
    await new Promise((r) => setTimeout(r, 40));
    assert.equal(compiles, 1);
    assert.equal(dispatches, 1, "no duplicate /splice --auto dispatched from agent_settled");
  });

  it("/splice --dry compiles, reports, deletes the fork, and never switches", async () => {
    const host = fakeSpliceHost();
    host.branch.push(msg("u1", "user"), msg("a1", "assistant"));
    const fork = join(mkdtempSync(join(tmpdir(), "pg-")), "dry.jsonl");
    writeFileSync(fork, "{}\n");
    let switched = 0;
    let hint: string | undefined;
    const ext = createSpliceExtension({
      loadConfig: async () => ({ ...defaultConfig().splice }),
      compile: (async (input: { userHint?: string }) => {
        hint = input.userHint;
        return fakeResult(fork, 42);
      }) as never,
      switchToFork: (async () => {
        switched += 1;
        return true;
      }) as never,
    } as never);
    ext(host.pi);
    await host.commands.get("splice")!("--dry focus here", host.cmdCtx);
    assert.equal(switched, 0);
    assert.equal(existsSync(fork), false);
    assert.equal(hint, "focus here");
    assert.ok(host.notices.some((n) => n.startsWith("pi-splice --dry:") && n.includes("~42 tok")));
  });

  it("registers a session_before_compact takeover", () => {
    const host = fakeSpliceHost();
    createSpliceExtension({ loadConfig: async () => defaultConfig().splice })(host.pi);
    assert.equal((host.handlers.get("session_before_compact") ?? []).length, 1);
  });

  it("automatic splice skips when the lineage has no ledger state, while manual /splice still runs", async () => {
    const host = fakeSpliceHost();
    host.branch.push(msg("u1", "user"), msg("a1", "assistant"));
    let compiles = 0;
    const ext = createSpliceExtension({
      loadConfig: async () => ({ ...defaultConfig().splice, minRoundsSinceFork: 1 }),
      compile: (async () => {
        compiles += 1;
        return fakeResult();
      }) as never,
      switchToFork: (async () => true) as never,
    } as never);
    (host.pi as unknown as { sendUserMessage: unknown }).sendUserMessage = async (text: string) => {
      const [cmd, ...rest] = text.slice(1).split(" ");
      await host.commands.get(cmd!)!(rest.join(" "), host.cmdCtx);
    };
    ext(host.pi);
    for (const h of host.handlers.get("agent_settled") ?? []) await h({}, host.ctx);
    await new Promise((r) => setTimeout(r, 20));
    assert.equal(compiles, 0, "auto splice skipped on empty ledger");

    await host.commands.get("splice")!("", host.cmdCtx);
    assert.equal(compiles, 1, "manual /splice still compiles on empty ledger");
  });

  /** Mid-session host: turn_end at 80% dispatches `/splice --auto` on `cmdCtx`; plain texts land in `resumes`. */
  function midSessionHarness(over: {
    waitForIdle?: (host: ReturnType<typeof fakeSpliceHost>) => Promise<void>;
    compile?: () => Promise<unknown>;
    autoWaitIdleMs?: number;
  }) {
    const host = fakeSpliceHost();
    host.branch.push(msg("u1", "user"), msg("a1", "assistant"), graft("g1", "a1"));
    let idle = false;
    let tokens = 100_000;
    const state = { aborted: 0, compiles: 0, resumes: [] as string[], log: [] as Array<Record<string, unknown>> };
    const usage = () => ({ tokens, contextWindow: 200_000, percent: 80 });
    const cmdCtx = {
      ...host.cmdCtx,
      isIdle: () => idle,
      abort: () => {
        state.aborted += 1;
        idle = true;
        host.branch.push(abortedMsg(`ab${state.aborted}`));
      },
      waitForIdle: async () => over.waitForIdle?.(host),
      getContextUsage: usage,
    } as unknown as ExtensionCommandContext;
    const ext = createSpliceExtension({
      loadConfig: async () => ({ ...defaultConfig().splice, minRoundsSinceFork: 1 }),
      compile: (async () => {
        state.compiles += 1;
        return over.compile ? over.compile() : fakeResult();
      }) as never,
      switchToFork: (async () => true) as never,
      logSplice: (e: Record<string, unknown>) => state.log.push(e),
      ...(over.autoWaitIdleMs !== undefined ? { autoWaitIdleMs: over.autoWaitIdleMs } : {}),
    } as never);
    (host.pi as unknown as { sendUserMessage: unknown }).sendUserMessage = async (text: string) => {
      if (text.startsWith("/")) await host.commands.get("splice")!("--auto", cmdCtx);
      else state.resumes.push(text);
    };
    ext(host.pi);
    let turns = 0;
    const turn = async () => {
      idle = false;
      if (turns++ > 0) host.branch.push(msg(`t${turns}`, "assistant"));
      const ctx = { ...host.ctx, getContextUsage: usage } as unknown as ExtensionContext;
      for (const h of host.handlers.get("turn_end") ?? []) await h({}, ctx);
      await new Promise((r) => setTimeout(r, 30));
    };
    return { host, state, turn, grow: (n: number) => (tokens += n) };
  }

  it("mid-session --auto bails without compile or resume when another run took over after the abort", async () => {
    const h = midSessionHarness({
      // Another extension's run-end hook started a run that finished on its own.
      waitForIdle: async (host) => {
        host.branch.push(msg("a-other", "assistant"));
      },
    });
    await h.turn();
    assert.equal(h.state.aborted, 1);
    assert.equal(h.state.compiles, 0);
    assert.deepEqual(h.state.resumes, []);
    assert.equal(h.state.log.at(-1)?.reason, "run_took_over");
  });

  it("mid-session --auto gives up when the aborted run does not settle in time", async () => {
    const h = midSessionHarness({ waitForIdle: () => new Promise(() => {}), autoWaitIdleMs: 5 });
    await h.turn();
    assert.equal(h.state.compiles, 0);
    assert.deepEqual(h.state.resumes, []);
    assert.equal(h.state.log.at(-1)?.reason, "wait_idle_timeout");
  });

  it("never resumes an agent that finished on its own while the splice ran", async () => {
    let host: ReturnType<typeof fakeSpliceHost> | undefined;
    const h = midSessionHarness({
      compile: async () => {
        // The run ended normally before the switch: the fork is discarded.
        const s = msg("a-done", "assistant") as unknown as { message: Record<string, unknown> };
        s.message.stopReason = "stop";
        host!.branch.push(s as unknown as SessionEntry);
        return fakeResult();
      },
    });
    host = h.host;
    await h.turn();
    assert.equal(h.state.compiles, 1);
    assert.deepEqual(h.state.resumes, []);
    assert.equal(h.state.log.at(-1)?.reason, "conversation_moved");
  });

  it("any auto-splice failure pauses splicing until context grows, logs it, and warns on the 2nd in a row", async () => {
    const h = midSessionHarness({
      compile: async () => {
        throw new Error("git exploded");
      },
    });
    await h.turn();
    assert.equal(h.state.compiles, 1);
    assert.deepEqual(h.state.resumes, ["Continue with the task."], "stopped mid-task -> resumed");
    assert.deepEqual(
      { outcome: h.state.log.at(-1)?.outcome, reason: h.state.log.at(-1)?.reason, error: h.state.log.at(-1)?.error },
      { outcome: "failed", reason: "error", error: "git exploded" },
    );
    await h.turn(); // same tokens: suppressed, no abort, no compile
    assert.equal(h.state.compiles, 1);
    assert.equal(h.state.aborted, 1);
    assert.ok(!h.host.notices.some((n) => n.includes("auto-splice failed")));
    h.grow(defaultConfig().splice.suppressedBypassTokens);
    await h.turn();
    assert.equal(h.state.compiles, 2);
    assert.equal(h.host.notices.filter((n) => n.includes("auto-splice failed 2x in a row (error)")).length, 1);
  });

  it("a successful auto splice is logged and resets the failure streak", async () => {
    const h = midSessionHarness({});
    await h.turn();
    assert.equal(h.state.log.at(-1)?.outcome, "forked");
    assert.deepEqual(h.state.resumes, []);
  });
});

describe("worker fallback models", () => {
  it("dedupes, drops blanks and the session model, keeps priority order", () => {
    assert.deepEqual(
      workerFallbackModels({ provider: "mistral-vibe", id: "glm" }, [
        undefined,
        { provider: "mistral-vibe", id: "glm" },
        { provider: "a", id: "1" },
        { provider: " ", id: "x" },
        { provider: "a", id: "1" },
        { provider: "commandcode", id: "deepseek/deepseek-v4.1-flash" },
      ]),
      [
        { provider: "a", modelId: "1" },
        { provider: "commandcode", modelId: "deepseek/deepseek-v4.1-flash" },
      ],
    );
  });
});
