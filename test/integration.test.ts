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
import { defaultConfig } from "../src/config.ts";
import { createGraftExtension, type GraftDependencies } from "../src/index.ts";
import { lastMessageEntryId } from "../src/lineage.ts";
import { ENTRY_CUSTOM_TYPE, type GraftEntryV1, isGraftEntry } from "../src/schema.ts";
import { appendSidecar, sidecarPathFor, writeWorkerFailure } from "../src/sidecar.ts";
import type { WorkerJob } from "../src/spawn.ts";

// ---------------------------------------------------------------------------
// Fake Pi host driving the REAL unified pipeline: extract -> record -> compile -> switch.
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
  const sessionId = "session-1";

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
    getSessionName: () => undefined,
    buildSessionProjection: () => ({
      messages: branch.filter((e) => e.type === "message").map((e) => (e as unknown as { message: unknown }).message),
    }),
  };

  const ctx = {
    cwd: "/repo",
    model: { provider: "commandcode", id: "test-model" },
    thinkingLevel: "low",
    isIdle: () => true,
    isProjectTrusted: () => false,
    modelRegistry: {
      find: (provider: string, id: string) =>
        provider === "commandcode" && id === "test-model" ? { provider: "commandcode", id: "test-model" } : undefined,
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

function annotatorCompletion(calls: string[] = []) {
  return {
    complete: async () => (
      calls.push("extract"),
      {
        role: "assistant",
        content: [
          {
            type: "text",
            text: JSON.stringify({
              topics: ["api-safety"],
              decisions: [
                {
                  id: "D1",
                  statement: "Keep request validation in middleware",
                  status: "active",
                  paths: ["src/api.ts"],
                },
              ],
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
        stopReason: "stop",
        usage: { input: 10, output: 10, cacheRead: 990, cacheWrite: 0 },
      } as unknown
    ),
  };
}

function graftConfig(overrides: { extractEnabled?: boolean; spliceEnabled?: boolean } = {}) {
  const base = defaultConfig();
  return {
    ...base,
    extract: { ...base.extract, enabled: overrides.extractEnabled ?? true },
    splice: { ...base.splice, enabled: overrides.spliceEnabled ?? true, minRoundsSinceFork: 1 },
  };
}

type Compile = NonNullable<GraftDependencies["compile"]>;
type SwitchFork = NonNullable<GraftDependencies["switchToFork"]>;

async function invokeSplice(host: FakeHost, args = ""): Promise<void> {
  const entry = host.commands.get("splice") ?? host.commands.get("fork-compact") ?? host.commands.get("/splice");
  assert.ok(entry, "splice command must be registered");
  await entry(args, host.cmdCtx);
}

describe("unified pipeline: extract -> record -> compile -> switch", () => {
  it("records before compiling, compile sees the entry, no message-leaf self-abort, fork + switch", async () => {
    const host = createFakeHost();
    const compileCalls: Array<{ atAppends: number; branchLen: number }> = [];
    const switchCalls: string[] = [];
    let forkPath = "";

    const ext = createGraftExtension({
      loadConfig: async () => graftConfig(),
      createCompletion: () => annotatorCompletion(host.order) as never,
      gitRunner: async (args: string[]) => (args[0] === "rev-parse" ? "deadbeef1234567\n" : ""),
      compile: (async (input: unknown) => {
        host.order.push("compile");
        compileCalls.push({ atAppends: host.appended.length, branchLen: host.branch.length });
        const live = (input as { branch?: SessionEntry[] } | undefined)?.branch ?? host.branch.slice();
        const graftEntries = live.filter(
          (e) => e.type === "custom" && (e as unknown as { customType: string }).customType === ENTRY_CUSTOM_TYPE,
        );
        assert.ok(graftEntries.length >= 1, "compile must see the freshly recorded pi-graft.v1 entry");
        const latest = graftEntries[graftEntries.length - 1]!;
        const payload = (latest as unknown as { data: unknown }).data;
        assert.equal(isGraftEntry(payload), true);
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
          message: {
            role: "user",
            content: [{ type: "text", text: `Goal: Harden API\nInvariant: ${inv}` }],
            timestamp: 1,
          },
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
          tailGuard: { engaged: false, droppedToEmpty: false },
        };
      }) as unknown as Compile,
      switchToFork: (async (_ctx: unknown, fork: string) => {
        switchCalls.push(fork);
        return true;
      }) as unknown as SwitchFork,
    });
    ext(host.pi);

    // Two turns including a user correction.
    pushTurn(host, "u1", "Add validation to the API", "a1", "Added basic validation.");
    pushTurn(host, "u2", "Actually, never mutate req.body in src/api.ts", "a2", "Understood, will copy instead.");
    for (const h of host.handlers.get("session_start") ?? []) await h({}, host.ctx);

    const leafBefore = host.ctx.sessionManager.getLeafId();
    const msgBefore = lastMessageEntryId(host.ctx.sessionManager.getBranch());
    assert.equal(msgBefore, "a2");

    await invokeSplice(host, "harden api");

    // extract -> record strictly before compile.
    assert.deepEqual(host.order, ["extract", "append", "compile"]);
    assert.equal(host.appended.length, 1, "exactly one record expected");
    assert.equal(host.appended[0]!.customType, ENTRY_CUSTOM_TYPE);
    assert.equal(isGraftEntry(host.appended[0]!.data), true);
    const payload = host.appended[0]!.data as { invariants: Array<{ statement: string; authority: string }> };
    assert.ok(
      payload.invariants.some((i) => /never mutate req\.body/i.test(i.statement)),
      "fresh invariant from correction",
    );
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
    const lines = forkText
      .split("\n")
      .filter(Boolean)
      .map((l) => JSON.parse(l) as Record<string, unknown>);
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
  });

  it("disabled extraction still splices without calling a model", async () => {
    const host = createFakeHost();
    const calls: string[] = [];
    let compiles = 0;
    createGraftExtension({
      loadConfig: async () => graftConfig({ extractEnabled: false }),
      createCompletion: () => annotatorCompletion(calls) as never,
      compile: (async () => {
        compiles += 1;
        const fork = join(host.sessionDir, "f2.jsonl");
        writeFileSync(fork, "", "utf8");
        return {
          fork,
          approxTokens: 1,
          messageCount: 0,
          files: [],
          gitRepo: false,
          tailAppended: 0,
          thinkingStripped: false,
          tailGuard: { engaged: false, droppedToEmpty: false },
        };
      }) as unknown as Compile,
      switchToFork: (async () => true) as unknown as SwitchFork,
    })(host.pi);
    pushTurn(host, "u1", "hi", "a1", "yo");
    await invokeSplice(host);
    assert.equal(calls.length, 0);
    assert.equal(host.appended.length, 0);
    assert.equal(compiles, 1);
  });

  it("models.extract: in-process extract runs isolated on the configured model; missing model fails loud", async () => {
    const run = async (registryHas: boolean, contextWindow = 400_000) => {
      const host = createFakeHost();
      const seen: Array<{ model: { provider: string; id: string }; options: Record<string, unknown> }> = [];
      const inner = annotatorCompletion();
      const extractModel = { provider: "x", id: "y", contextWindow };
      const registry = {
        find: (p: string, id: string) => (registryHas && p === "x" && id === "y" ? extractModel : undefined),
      };
      (host.ctx as unknown as { modelRegistry: unknown }).modelRegistry = registry;
      (host.cmdCtx as unknown as { modelRegistry: unknown }).modelRegistry = registry;
      const notices: string[] = [];
      (host.cmdCtx as unknown as { ui: unknown }).ui = { notify: (t: string) => notices.push(t) };
      createGraftExtension({
        loadConfig: async () => ({ ...graftConfig(), models: { extract: { provider: "x", id: "y" } } }),
        createCompletion: () =>
          ({
            complete: async (model: never, context: never, options: Record<string, unknown>) => {
              seen.push({ model, options });
              return inner.complete();
            },
          }) as never,
        gitRunner: async () => "",
      })(host.pi);
      pushTurn(host, "u1", "hi", "a1", "yo");
      await host.commands.get("annotate")!("", host.cmdCtx);
      return { seen, host, notices };
    };
    const ok = await run(true);
    assert.equal(ok.seen.length, 1);
    assert.equal(ok.seen[0]!.model.provider, "x");
    assert.equal(ok.seen[0]!.options.sessionId, undefined, "no cross-model thread state");
    assert.equal(ok.host.appended.length, 1);

    // 100k used of the session's 200k, but the extract model only has 64k: clamped, no call.
    const small = await run(true, 64_000);
    assert.equal(small.seen.length, 0);
    assert.equal(small.host.appended.length, 0);

    const missing = await run(false);
    assert.equal(missing.seen.length, 0, "never silently bills the session model");
    assert.equal(missing.host.appended.length, 0);
    assert.ok(missing.notices.some((n) => /model_not_found \(x\/y, configured\)/.test(n)));
  });

  it("disabled splice no-ops (no compile, no switch)", async () => {
    const host = createFakeHost();
    let compiles = 0;
    const spliceExt = createGraftExtension({
      loadConfig: async () => graftConfig({ spliceEnabled: false, extractEnabled: false }),
      compile: (async () => {
        compiles += 1;
        return {
          fork: "/tmp/never.jsonl",
          approxTokens: 1,
          messageCount: 0,
          files: [],
          gitRepo: false,
          tailAppended: 0,
          thinkingStripped: false,
        };
      }) as unknown as Compile,
      switchToFork: (async () => true) as unknown as SwitchFork,
    });
    spliceExt(host.pi);
    pushTurn(host, "u1", "hi", "a1", "yo");
    const entry = host.commands.get("splice") ?? host.commands.get("fork-compact");
    if (entry) await entry("", host.cmdCtx);
    // Auto triggers must also stay quiet.
    for (const h of host.handlers.get("turn_end") ?? []) await h({}, host.ctx);
    for (const h of host.handlers.get("agent_settled") ?? []) await h({}, host.ctx);
    assert.equal(compiles, 0);
  });

  it("manifest exposes one entrypoint, the schema, and the retcon dep", async () => {
    const raw = readFileSync(new URL("../package.json", import.meta.url), "utf8");
    const pkg = JSON.parse(raw) as {
      name: string;
      pi?: { extensions?: string[] };
      exports?: Record<string, string>;
      dependencies?: Record<string, string>;
    };
    assert.equal(pkg.name, "pi-graft");
    assert.deepEqual(pkg.pi?.extensions, ["./dist/index.js"]);
    assert.equal(pkg.exports?.["."], "./dist/index.js");
    assert.deepEqual(Object.keys(pkg.exports ?? {}).sort(), [".", "./remember-plugin", "./schema"]);
    assert.ok(pkg.exports?.["./schema"]?.endsWith(".json"));
    assert.equal(pkg.exports?.["./remember-plugin"], "./dist/remember-plugin.js");
    // @retcon/core must be a distributable published semver range, never a
    // local file dep or git URL (its tarball ships prebuilt dist/).
    const dep = pkg.dependencies?.["@retcon/core"] ?? "";
    assert.equal(pkg.dependencies?.retcon, undefined, "old unscoped retcon dep must be gone");
    assert.equal(dep.startsWith("file:"), false, "@retcon/core must not be a local file dep");
    assert.ok(/^[\^~]?\d+\.\d+\.\d+/.test(dep), `@retcon/core dep must be a semver range, got ${dep}`);
  });
});

describe("detached worker wiring", () => {
  const settle = () => new Promise((r) => setTimeout(r, 30));
  const fire = async (host: FakeHost, event: string) => {
    for (const h of host.handlers.get(event) ?? []) await h({}, host.ctx);
    await settle();
  };

  it("mid-session record spawns a frozen record job once per leaf (no in-process model call)", async () => {
    const host = createFakeHost();
    const jobs: WorkerJob[] = [];
    let compiles = 0;
    createGraftExtension({
      loadConfig: async () => graftConfig({ spliceEnabled: false }),
      spawnWorker: (job) => (jobs.push(job), undefined),
      compile: (async () => (compiles += 1)) as never,
    })(host.pi);
    pushTurn(host, "u1", "hi", "a1", "yo");
    pushTurn(host, "u2", "more", "a2", "ok");
    for (const h of host.handlers.get("context_with_system") ?? [])
      h({ messages: [{ role: "system", content: "S", timestamp: 0 }] }, host.ctx);
    await fire(host, "turn_end");
    assert.equal(jobs.length, 1);
    const job = jobs[0]!;
    assert.equal(job.mode, "record");
    assert.equal(job.parentPid, process.pid);
    assert.equal(job.sessionFile, host.sessionFile);
    assert.equal(job.extract.enabled, true);
    assert.equal(job.extract.coverageEndId, "a2");
    assert.equal(job.extract.provider, "commandcode");
    assert.equal(host.appended.length, 0);
    assert.equal(compiles, 0);
    // Same leaf, same band: no second job.
    await fire(host, "agent_settled");
    assert.equal(jobs.length, 1);
  });

  it("absorbs a finished sidecar record into the live session on the next event", async () => {
    const host = createFakeHost();
    createGraftExtension({
      loadConfig: async () => graftConfig({ spliceEnabled: false }),
      spawnWorker: () => undefined,
    })(host.pi);
    pushTurn(host, "u1", "hi", "a1", "yo");
    const entry = {
      schema_version: 1,
      coverage_start_id: null,
      coverage_end_id: "a1",
      has_human_turn: true,
      git_head: null,
      dirty_files: [],
      producer_model: "w/m",
      topics: [],
      decisions: [],
      pitfalls: [],
      invariants: [],
      dead_ends: [],
      key_files: [],
      rolling_state: { goal: "bg", completed: [], in_progress: [], open_issues: [], next_step: "" },
    } as unknown as GraftEntryV1;
    appendSidecar(host.sessionFile, entry);
    await fire(host, "agent_settled");
    assert.equal(host.appended.length, 1);
    assert.equal(host.appended[0]!.customType, ENTRY_CUSTOM_TYPE);
    assert.equal(existsSync(sidecarPathFor(host.sessionFile)), false);
  });

  it("session_shutdown hands a shutdown_splice job to the worker and compiles nothing in-process", async () => {
    const host = createFakeHost();
    const jobs: WorkerJob[] = [];
    let compiles = 0;
    createGraftExtension({
      loadConfig: async () => graftConfig({ extractEnabled: true }),
      spawnWorker: (job) => (jobs.push(job), undefined),
      compile: (async () => (compiles += 1)) as never,
      getPiDefaults: () => undefined,
    })(host.pi);
    pushTurn(host, "u1", "hi", "a1", "yo");
    for (const h of host.handlers.get("context_with_system") ?? []) h({ messages: [] }, host.ctx);
    await fire(host, "turn_end");
    for (const h of host.handlers.get("session_shutdown") ?? []) await h({}, host.ctx);
    const shutdown = jobs.find((j) => j.mode === "shutdown_splice");
    assert.ok(shutdown, "shutdown job spawned");
    assert.equal(shutdown.splice?.provider, "commandcode");
    assert.equal(shutdown.extract.enabled, true, "warm cache: extraction rides along");
    assert.equal(compiles, 0);
  });

  it("cold cache at shutdown: fork job without extraction", async () => {
    const host = createFakeHost();
    const jobs: WorkerJob[] = [];
    let t = 0;
    createGraftExtension({
      loadConfig: async () => graftConfig(),
      spawnWorker: (job) => (jobs.push(job), undefined),
      now: () => t,
    })(host.pi);
    pushTurn(host, "u1", "hi", "a1", "yo");
    for (const h of host.handlers.get("context_with_system") ?? []) h({ messages: [] }, host.ctx);
    await fire(host, "turn_end");
    t = 10 * 60_000;
    for (const h of host.handlers.get("session_shutdown") ?? []) await h({}, host.ctx);
    const shutdown = jobs.filter((j) => j.mode === "shutdown_splice");
    assert.equal(shutdown.length, 1);
    assert.equal(shutdown[0]!.extract.enabled, false);
  });

  it("cold cache + configured builder model: shutdown still extracts, on the configured model, isolated", async () => {
    const host = createFakeHost();
    const jobs: WorkerJob[] = [];
    let t = 0;
    createGraftExtension({
      loadConfig: async () => ({
        ...graftConfig(),
        models: {
          background: { provider: "cc", id: "bg/flash", thinkingLevel: "minimal" },
          summary: { provider: "sum", id: "s" },
        },
      }),
      spawnWorker: (job) => (jobs.push(job), undefined),
      getPiDefaults: () => undefined,
      now: () => t,
    })(host.pi);
    pushTurn(host, "u1", "hi", "a1", "yo");
    for (const h of host.handlers.get("context_with_system") ?? []) h({ messages: [] }, host.ctx);
    await fire(host, "turn_end");
    t = 10 * 60_000;
    for (const h of host.handlers.get("session_shutdown") ?? []) await h({}, host.ctx);
    const shutdown = jobs.find((j) => j.mode === "shutdown_splice");
    assert.ok(shutdown);
    const ex = shutdown.extract;
    assert.equal(ex.enabled, true, "cold session cache is irrelevant to a background model");
    assert.equal(ex.provider, "cc");
    assert.equal(ex.modelId, "bg/flash");
    assert.equal(ex.thinkingLevel, "minimal");
    assert.equal(ex.explicitModel, true);
    assert.equal(ex.isolated, true);
    assert.equal(ex.fallbackModels, undefined);
    assert.equal(ex.thinkingBudgets, undefined);
    const ns = shutdown.splice?.nativeSummary;
    assert.equal(ns?.provider, "sum");
    assert.equal(ns?.explicitModel, true);
    assert.equal(ns?.fallbackModels, undefined);
  });

  it("onShutdown disabled: no shutdown job", async () => {
    const host = createFakeHost();
    const jobs: WorkerJob[] = [];
    createGraftExtension({
      loadConfig: async () => {
        const c = graftConfig();
        return { ...c, splice: { ...c.splice, onShutdown: { ...c.splice.onShutdown, enabled: false } } };
      },
      spawnWorker: (job) => (jobs.push(job), undefined),
    })(host.pi);
    pushTurn(host, "u1", "hi", "a1", "yo");
    for (const h of host.handlers.get("context_with_system") ?? []) h({ messages: [] }, host.ctx);
    await fire(host, "turn_end");
    for (const h of host.handlers.get("session_shutdown") ?? []) await h({}, host.ctx);
    assert.equal(
      jobs.some((j) => j.mode === "shutdown_splice"),
      false,
    );
  });

  it("does not advance recordedMidBand until absorb() lands an entry, and notifies once on consecutive worker failures", async () => {
    const host = createFakeHost();
    const notices: Array<{ text: string; level: string }> = [];
    (host.ctx as unknown as { ui: unknown }).ui = {
      notify: (text: string, level: string) => notices.push({ text, level }),
    };
    let percent = 50;
    (host.ctx as unknown as { getContextUsage: unknown }).getContextUsage = () => ({
      tokens: 100_000,
      contextWindow: 200_000,
      percent,
    });
    const jobs: WorkerJob[] = [];
    createGraftExtension({
      loadConfig: async () => graftConfig({ spliceEnabled: false }),
      spawnWorker: (job) => (jobs.push(job), undefined),
    })(host.pi);

    // 1) Spawn at 50%: worker fails on leaf a2 -> band 50 is NOT marked covered.
    pushTurn(host, "u1", "hi", "a1", "yo");
    pushTurn(host, "u2", "more", "a2", "ok");
    for (const h of host.handlers.get("context_with_system") ?? []) h({ messages: [] }, host.ctx);
    await fire(host, "turn_end");
    assert.equal(jobs.length, 1);
    writeWorkerFailure(host.sessionFile, { error: "Stream ended without finish_reason", coverageEndId: "a2" });

    // 2) Next turn at 55% (still band 50): retries because recordedMidBand stayed 0; first failure does not notify yet.
    percent = 55;
    pushTurn(host, "u3", "more2", "a3", "ok2");
    pushTurn(host, "u4", "more3", "a4", "ok3");
    await fire(host, "turn_end");
    assert.equal(jobs.length, 2, "band 50 retried after failed worker");
    assert.equal(notices.filter((n) => n.level === "warning").length, 0, "single failure stays silent");

    // 3) Second consecutive worker failure surfaces one warning; third does not spam.
    writeWorkerFailure(host.sessionFile, { error: "Stream ended without finish_reason", coverageEndId: "a4" });
    pushTurn(host, "u5", "more4", "a5", "ok4");
    pushTurn(host, "u6", "more5", "a6", "ok5");
    await fire(host, "turn_end");
    assert.equal(notices.filter((n) => /background extraction failed/.test(n.text)).length, 1);

    writeWorkerFailure(host.sessionFile, { error: "Stream ended without finish_reason", coverageEndId: "a6" });
    pushTurn(host, "u7", "more6", "a7", "ok6");
    pushTurn(host, "u8", "more7", "a8", "ok7");
    await fire(host, "turn_end");
    assert.equal(
      notices.filter((n) => /background extraction failed/.test(n.text)).length,
      1,
      "notifies once per failure streak",
    );

    // 4) Once a sidecar entry is absorbed at 55%, recordedMidBand advances to 50 and blocks another spawn in band 50.
    const entry = {
      schema_version: 1,
      coverage_start_id: null,
      coverage_end_id: "a8",
      has_human_turn: true,
      git_head: null,
      dirty_files: [],
      producer_model: "w/m",
      topics: [],
      decisions: [],
      pitfalls: [],
      invariants: [],
      dead_ends: [],
      key_files: [],
      rolling_state: { goal: "bg", completed: [], in_progress: [], open_issues: [], next_step: "" },
    } as unknown as GraftEntryV1;
    appendSidecar(host.sessionFile, entry);
    pushTurn(host, "u9", "more8", "a9", "ok8");
    pushTurn(host, "u10", "more9", "a10", "ok9");
    const countBeforeAbsorb = jobs.length;
    await fire(host, "turn_end");
    assert.equal(jobs.length, countBeforeAbsorb, "band 50 covered after absorb");
  });
});
