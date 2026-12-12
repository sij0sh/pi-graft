import assert from "node:assert/strict";
import { describe, it } from "node:test";
import type { Context } from "@earendil-works/pi-ai";
import type { ExtensionAPI, ExtensionContext, SessionEntry } from "@earendil-works/pi-coding-agent";
import { defaultConfig } from "../src/config.ts";
import {
  buildExtractionPrompt,
  type CompletionInterface,
  extractState,
  reconcileWireMessages,
} from "../src/extract.ts";
import { createGraftExtension } from "../src/index.ts";
import { uncoveredWindow } from "../src/lineage.ts";
import { ENTRY_CUSTOM_TYPE, type GraftEntryV1, type StoredGraftEntry } from "../src/schema.ts";

const gitRunner = async () => "";

function msg(id: string, parentId: string | null, role: string, text: string, ts = 1): SessionEntry {
  return {
    type: "message",
    id,
    parentId,
    timestamp: "2026-12-03T10:00:00Z",
    message: { role, content: [{ type: "text", text }], timestamp: ts },
  } as unknown as SessionEntry;
}

const SYSTEM = { role: "system", content: "You are a coding agent.", toolsAdded: [{ name: "read" }], timestamp: 0 };

const DELTA = {
  topics: ["api-safety"],
  decisions: [{ id: "D1", statement: "Keep validation in middleware", status: "active", paths: ["src/api.ts"] }],
  pitfalls: [],
  invariants: [{ statement: "Never mutate req.body", paths: ["src/api.ts"], authority: "assistant" }],
  dead_ends: [],
  key_files: [{ path: "src/api.ts", role: "target" }],
  rolling_state: { goal: "Harden API", completed: [], in_progress: [], open_issues: [], next_step: "Add test" },
};

function reply(text: string, extra: Record<string, unknown> = {}) {
  return {
    role: "assistant",
    content: [{ type: "text", text }],
    stopReason: "stop",
    usage: { input: 100, output: 50, cacheRead: 9_900, cacheWrite: 0 },
    ...extra,
  } as never;
}

function recordingCompletion(replies: unknown[]) {
  const calls: Array<{ context: Context; options: Record<string, unknown> }> = [];
  const completion: CompletionInterface = {
    complete: async (_model, context, options) => {
      calls.push({ context, options: options as Record<string, unknown> });
      const next = replies.shift();
      if (!next) throw new Error("no more replies");
      return next as never;
    },
  };
  return { completion, calls };
}

function baseInput(branch: SessionEntry[], completion: CompletionInterface, previous?: StoredGraftEntry) {
  const projection = [
    SYSTEM,
    ...branch.filter((e) => e.type === "message").map((e) => (e as never as { message: unknown }).message),
  ];
  return {
    cwd: "/repo",
    model: { provider: "anthropic", id: "claude-x" } as never,
    thinkingLevel: "high",
    sessionId: "sess-1",
    projection: projection as never,
    previous,
    window: uncoveredWindow(branch, previous),
    usage: { tokens: 10_000, contextWindow: 200_000 },
    config: { maxTokens: 2_048 },
    completion,
    gitRunner,
  };
}

describe("cache-warm extraction request shape", () => {
  it("replays the live projection verbatim and appends exactly one user message", async () => {
    const branch = [msg("u1", null, "user", "fix the api"), msg("a1", "u1", "assistant", "done")];
    const { completion, calls } = recordingCompletion([reply(JSON.stringify(DELTA))]);
    const out = await extractState(baseInput(branch, completion));
    assert.equal(out.status, "appended");
    assert.equal(calls.length, 1);
    const { context, options } = calls[0]!;
    // No separate systemPrompt/tools: they ride in the transcript's system message.
    assert.equal(context.systemPrompt, undefined);
    assert.equal(context.tools, undefined);
    assert.equal(context.messages.length, 4);
    assert.deepEqual(context.messages[0], SYSTEM);
    assert.equal(context.messages[1]!.role, "user");
    assert.equal(context.messages[2]!.role, "assistant");
    assert.equal(context.messages[3]!.role, "user");
    assert.match(JSON.stringify(context.messages[3]), /Do NOT call any tools/);
    // Same session cache key + thinking, never continuing the live thread.
    assert.equal(options.sessionId, "sess-1");
    assert.equal(options.disableContinuation, true);
    assert.equal(options.reasoning, "high");
    assert.equal(options.maxTokens, 2_048);
  });

  it("thinking off sends no reasoning option (same as the agent loop)", async () => {
    const branch = [msg("u1", null, "user", "x"), msg("a1", "u1", "assistant", "y")];
    const { completion, calls } = recordingCompletion([reply(JSON.stringify(DELTA))]);
    await extractState({ ...baseInput(branch, completion), thinkingLevel: "off" });
    assert.equal("reasoning" in calls[0]!.options, false);
  });

  it("stamps coverage, human turn, producer and usage", async () => {
    const branch = [msg("u1", null, "user", "x"), msg("a1", "u1", "assistant", "y")];
    const { completion } = recordingCompletion([reply(JSON.stringify(DELTA))]);
    const out = await extractState(baseInput(branch, completion));
    const entry = out.entry!;
    assert.equal(entry.coverage_end_id, "a1");
    assert.equal(entry.coverage_start_id, null);
    assert.equal(entry.has_human_turn, true);
    assert.equal(entry.producer_model, "anthropic/claude-x");
    assert.equal(out.usage?.cacheRead, 9_900);
  });

  it("human-authority lock: assistant invariant without a human turn is demoted", async () => {
    const branch = [msg("a0", null, "assistant", "solo")];
    const { completion } = recordingCompletion([reply(JSON.stringify(DELTA))]);
    const out = await extractState(baseInput(branch, completion));
    assert.equal(out.entry!.has_human_turn, false);
    assert.equal(out.entry!.invariants.length, 0);
    assert.ok(out.entry!.pitfalls.some((p) => /req\.body/.test(p.statement)));
  });
});

describe("extraction retry + gates", () => {
  it("retries once with a correction turn on malformed JSON (prefix only grows)", async () => {
    const branch = [msg("u1", null, "user", "x"), msg("a1", "u1", "assistant", "y")];
    const { completion, calls } = recordingCompletion([reply("sure! here it is"), reply(JSON.stringify(DELTA))]);
    const out = await extractState(baseInput(branch, completion));
    assert.equal(out.status, "appended");
    assert.equal(calls.length, 2);
    const first = calls[0]!.context.messages;
    const second = calls[1]!.context.messages;
    assert.deepEqual(second.slice(0, first.length), first);
    assert.equal(second.length, first.length + 2);
    assert.equal(out.usage?.cacheRead, 19_800);
  });

  it("a tool-call reply is retried with the call withheld", async () => {
    const branch = [msg("u1", null, "user", "x"), msg("a1", "u1", "assistant", "y")];
    const toolReply = {
      role: "assistant",
      content: [{ type: "toolCall", id: "c1", name: "read", arguments: {} }],
      stopReason: "toolUse",
    };
    const { completion, calls } = recordingCompletion([toolReply, reply(JSON.stringify(DELTA))]);
    const out = await extractState(baseInput(branch, completion));
    assert.equal(out.status, "appended");
    const echoed = calls[1]!.context.messages.at(-2)!;
    assert.ok(!JSON.stringify(echoed).includes("toolCall"));
  });

  it("truncated reply: retry widens maxTokens but keeps reasoning (cache-warm)", async () => {
    const branch = [msg("u1", null, "user", "x"), msg("a1", "u1", "assistant", "y")];
    const { completion, calls } = recordingCompletion([
      reply('{"topics": ["a"', { stopReason: "length" }),
      reply(JSON.stringify(DELTA)),
    ]);
    const out = await extractState(baseInput(branch, completion));
    assert.equal(out.status, "appended");
    assert.equal(calls[0]!.options.maxTokens, 2_048);
    assert.equal(calls[1]!.options.maxTokens, 4_096);
    assert.equal(calls[1]!.options.reasoning, calls[0]!.options.reasoning);
    assert.match(JSON.stringify(calls[1]!.context.messages.at(-1)), /output limit/);
  });

  it("truncation retry budget stays inside context headroom", async () => {
    const branch = [msg("u1", null, "user", "x"), msg("a1", "u1", "assistant", "y")];
    const { completion, calls } = recordingCompletion([
      reply("{", { stopReason: "length" }),
      reply(JSON.stringify(DELTA)),
    ]);
    const input = { ...baseInput(branch, completion), usage: { tokens: 194_000, contextWindow: 200_000 } };
    await extractState(input);
    assert.ok((calls[1]!.options.maxTokens as number) < 4_096);
    assert.ok((calls[1]!.options.maxTokens as number) >= 2_048);
  });

  it("aborts truncation retry when remaining headroom is below 512 tokens", async () => {
    const branch = [msg("u1", null, "user", "x"), msg("a1", "u1", "assistant", "y")];
    const { completion, calls } = recordingCompletion([
      reply('{"topics": ["a"', { stopReason: "length" }),
      reply(JSON.stringify(DELTA)),
    ]);
    // With maxTokens=2048 and prompt ~900 tokens (~3600 chars), first call fits in 200_000 at tokens=196_500,
    // but subtracting base (2048) + 256 leaves negative room (< 512), so the retry must abort.
    const input = { ...baseInput(branch, completion), usage: { tokens: 196_500, contextWindow: 200_000 } };
    const out = await extractState(input);
    assert.equal(out.status, "failed");
    assert.equal(calls.length, 1);
  });

  it("fails after two bad replies", async () => {
    const branch = [msg("u1", null, "user", "x"), msg("a1", "u1", "assistant", "y")];
    const { completion } = recordingCompletion([reply("nope"), reply("still nope")]);
    const out = await extractState(baseInput(branch, completion));
    assert.equal(out.status, "failed");
  });

  it("no headroom: never calls the model", async () => {
    const branch = [msg("u1", null, "user", "x"), msg("a1", "u1", "assistant", "y")];
    const { completion, calls } = recordingCompletion([]);
    const out = await extractState({
      ...baseInput(branch, completion),
      usage: { tokens: 199_000, contextWindow: 200_000 },
    });
    assert.equal(out.status, "no_headroom");
    assert.equal(calls.length, 0);
  });

  it("up to date: never calls the model", async () => {
    const branch = [msg("u1", null, "user", "x"), msg("a1", "u1", "assistant", "y")];
    const prev = { entryId: "c1", timestamp: "t", data: { ...(DELTA as object), coverage_end_id: "a1" } as never };
    const { completion, calls } = recordingCompletion([]);
    const out = await extractState(baseInput(branch, completion, prev));
    assert.equal(out.status, "up_to_date");
    assert.equal(calls.length, 0);
  });

  it("nudges once on a bare threshold pitfall and accepts the causal rewrite", async () => {
    const branch = [msg("u1", null, "user", "x"), msg("a1", "u1", "assistant", "y")];
    const bare = {
      ...DELTA,
      pitfalls: [{ id: "P1", statement: "Context is at 24%, above the 20% idle threshold", paths: [] }],
    };
    const causal = {
      ...DELTA,
      pitfalls: [
        {
          id: "P1",
          trigger: "closing session while context > 20%",
          consequence: "triggers another splice",
          paths: [],
        },
      ],
    };
    const { completion, calls } = recordingCompletion([reply(JSON.stringify(bare)), reply(JSON.stringify(causal))]);
    const out = await extractState(baseInput(branch, completion));
    assert.equal(out.status, "appended");
    assert.equal(calls.length, 2);
    assert.equal(out.entry?.pitfalls[0]?.statement, "closing session while context > 20% → triggers another splice");
  });

  it("nudges once when an inherited pitfall from previous state is bare even if delta pitfalls are empty", async () => {
    const branch = [msg("u1", null, "user", "x"), msg("a1", "u1", "assistant", "y")];
    const superseded = {
      ...DELTA,
      pitfalls: [
        {
          id: "P2",
          supersedes: "P1",
          trigger: "closing session while context > 20%",
          consequence: "triggers another splice",
          paths: [],
        },
      ],
    };
    const { completion, calls } = recordingCompletion([
      reply(JSON.stringify(DELTA)),
      reply(JSON.stringify(superseded)),
    ]);
    const out = await extractState({
      ...baseInput(branch, completion),
      previous: {
        entryId: "prev1",
        timestamp: "2026-12-10T00:00:00Z",
        data: {
          schema_version: 2,
          coverage_start_id: null,
          coverage_end_id: "u0",
          has_human_turn: true,
          git_head: null,
          dirty_files: [],
          producer_model: "p/m",
          ...DELTA,
          pitfalls: [{ id: "P1", statement: "Context is at 24%, above 20% threshold", status: "active", paths: [] }],
        },
      } as never,
    });
    assert.equal(out.status, "appended");
    assert.equal(calls.length, 2);
    assert.equal(out.entry?.pitfalls.find((p) => p.id === "P1")?.status, "superseded");
    assert.equal(
      out.entry?.pitfalls.find((p) => p.id === "P2")?.statement,
      "closing session while context > 20% → triggers another splice",
    );
  });
});

describe("wire snapshot reconciliation", () => {
  const a = { role: "user", content: "a", timestamp: 1 };
  const b = { role: "assistant", content: [], timestamp: 2 };
  const c = { role: "toolResult", content: [], timestamp: 3 };
  it("uses the transformed snapshot plus later projection messages", () => {
    const transformed = { ...a, content: "a (rewritten by another extension)" };
    const out = reconcileWireMessages([SYSTEM, transformed, b] as never, [SYSTEM, a, b, c] as never);
    assert.equal(out.coldRisk, false);
    assert.deepEqual(out.messages, [SYSTEM, transformed, b, c]);
  });
  it("anchors past a trailing synthetic snapshot message (keeps the cached prefix)", () => {
    const reminder = { role: "user", content: "<reminder>", timestamp: 50 };
    const out = reconcileWireMessages([SYSTEM, a, b, reminder] as never, [SYSTEM, a, b, c] as never);
    assert.equal(out.coldRisk, false);
    assert.deepEqual(out.messages, [SYSTEM, a, b, c]);
  });
  it("matches tool results by toolCallId, not same-millisecond timestamps", () => {
    const r1 = { role: "toolResult", toolCallId: "t1", content: [], timestamp: 7 };
    const r2 = { role: "toolResult", toolCallId: "t2", content: [], timestamp: 7 };
    const out = reconcileWireMessages([a, r1] as never, [a, r1, r2] as never);
    assert.deepEqual(out.messages, [a, r1, r2]);
  });
  it("falls back to the projection with a cold-risk flag when unanchored", () => {
    const out = reconcileWireMessages([{ role: "user", content: "x", timestamp: 99 }] as never, [a, b] as never);
    assert.equal(out.coldRisk, true);
    assert.deepEqual(out.messages, [a, b]);
  });
  it("prompt carries previous state only when present", () => {
    assert.match(buildExtractionPrompt(undefined, { rounds: 0 }), /first checkpoint/);
    assert.match(buildExtractionPrompt(DELTA as never, { rounds: 3 }), /last 3 assistant round/);
  });
  it("prompt asks pitfalls for trigger → consequence, not bare facts", () => {
    const prompt = buildExtractionPrompt(undefined, { rounds: 0 });
    assert.match(prompt, /trigger → consequence/);
    assert.match(prompt, /"trigger":/);
    assert.match(prompt, /"consequence":/);
    assert.match(prompt, /A bare fact .* is rejected as a pitfall/);
  });

  it("retired decisions and pitfalls ride as ids only in PREVIOUS STATE", () => {
    const prev = {
      ...DELTA,
      decisions: [
        { id: "D1", statement: "Investigate only; do not patch yet", status: "superseded" },
        { id: "D2", statement: "Patch meshops.py", status: "active" },
      ],
      pitfalls: [
        { id: "P1", statement: "Context is at 24%, above 20% threshold", status: "superseded", paths: [] },
        {
          id: "P2",
          statement: "Closing while context > 20% → triggers another splice",
          status: "active",
          supersedes: "P1",
          paths: [],
        },
      ],
    };
    const prompt = buildExtractionPrompt(prev as never, { rounds: 1 });
    assert.ok(!prompt.includes("Investigate only"));
    assert.ok(prompt.includes("Patch meshops.py"));
    assert.match(prompt, /"retired_decision_ids":\["D1"\]/);
    assert.ok(!prompt.includes("Context is at 24%"));
    assert.ok(prompt.includes("triggers another splice"));
    assert.match(prompt, /"retired_pitfall_ids":\["P1"\]/);
  });
});

// ---------------------------------------------------------------- extension wiring

function fakeHost(opts: { completion?: CompletionInterface; enabled?: boolean; usage?: { percent: number } } = {}) {
  const handlers = new Map<string, Array<(event: unknown, ctx: ExtensionContext) => unknown>>();
  const commands = new Map<string, (args: string, ctx: ExtensionContext) => Promise<unknown>>();
  const branch: SessionEntry[] = [];
  const appended: Array<{ customType: string; data: GraftEntryV1 }> = [];
  const notices: string[] = [];
  const pi = {
    on(event: string, handler: (event: unknown, ctx: ExtensionContext) => unknown) {
      handlers.set(event, [...(handlers.get(event) ?? []), handler]);
      return () => {};
    },
    registerCommand(name: string, spec: { handler: (args: string, ctx: ExtensionContext) => Promise<unknown> }) {
      commands.set(name, spec.handler);
    },
    appendEntry(customType: string, data: GraftEntryV1) {
      appended.push({ customType, data });
      branch.push({
        type: "custom",
        id: `c${appended.length}`,
        parentId: branch.at(-1)?.id ?? null,
        timestamp: new Date().toISOString(),
        customType,
        data,
      } as unknown as SessionEntry);
    },
    getSettings: () => ({}),
    getThinkingLevel: () => "low",
  } as unknown as ExtensionAPI;
  const ctx = {
    cwd: "/repo",
    model: { provider: "anthropic", id: "claude-x" },
    thinkingLevel: "low",
    isIdle: () => true,
    isProjectTrusted: () => false,
    sessionManager: {
      getBranch: () => branch.slice(),
      getLeafId: () => branch.at(-1)?.id ?? null,
      getSessionId: () => "s1",
      getHeader: () => null,
      buildSessionProjection: () => ({
        messages: [
          SYSTEM,
          ...branch.filter((e) => e.type === "message").map((e) => (e as never as { message: unknown }).message),
        ],
      }),
    },
    getContextUsage: () => ({ tokens: 1_000, contextWindow: 200_000, percent: opts.usage?.percent ?? 0.5 }),
    ui: { notify: (m: string) => notices.push(m) },
  } as unknown as ExtensionContext;
  const config = defaultConfig();
  createGraftExtension({
    loadConfig: async () => ({
      ...config,
      extract: { ...config.extract, enabled: opts.enabled ?? true },
      splice: { ...config.splice, enabled: false },
    }),
    createCompletion: () => opts.completion ?? recordingCompletion([reply(JSON.stringify(DELTA))]).completion,
    gitRunner,
  })(pi);
  return { pi, ctx, handlers, commands, branch, appended, notices };
}

describe("/annotate + /graft", () => {
  it("/annotate records a pi-graft.v1 entry on the parent session, then reports up to date", async () => {
    const host = fakeHost();
    host.branch.push(msg("u1", null, "user", "x"), msg("a1", "u1", "assistant", "y"));
    await host.commands.get("annotate")!("", host.ctx);
    assert.equal(host.appended.length, 1);
    assert.equal(host.appended[0]!.customType, ENTRY_CUSTOM_TYPE);
    assert.equal(host.appended[0]!.data.coverage_end_id, "a1");
    assert.ok(host.notices.some((n) => /recorded .*cache 99%/.test(n)));
    await host.commands.get("annotate")!("", host.ctx);
    assert.equal(host.appended.length, 1);
    assert.ok(host.notices.some((n) => /already up to date/.test(n)));
    await host.commands.get("graft")!("", host.ctx);
    assert.ok(host.notices.some((n) => /goal: Harden API/.test(n)));
  });

  it("disabled extraction never calls the model", async () => {
    const { completion, calls } = recordingCompletion([]);
    const host = fakeHost({ completion, enabled: false });
    host.branch.push(msg("u1", null, "user", "x"), msg("a1", "u1", "assistant", "y"));
    await host.commands.get("annotate")!("", host.ctx);
    assert.equal(calls.length, 0);
    assert.ok(host.notices.some((n) => /disabled/.test(n)));
  });

  it("uses the context_with_system snapshot as the prefix", async () => {
    const { completion, calls } = recordingCompletion([reply(JSON.stringify(DELTA))]);
    const host = fakeHost({ completion });
    host.branch.push(msg("u1", null, "user", "x", 10), msg("a1", "u1", "assistant", "y", 11));
    const wire = [
      { ...SYSTEM, content: "transformed prompt" },
      (host.branch[0] as never as { message: unknown }).message,
    ];
    for (const h of host.handlers.get("context_with_system") ?? []) {
      assert.equal(h({ type: "context_with_system", messages: wire }, host.ctx), undefined);
    }
    await host.commands.get("annotate")!("", host.ctx);
    const sent = calls[0]!.context.messages;
    assert.equal((sent[0] as { content: string }).content, "transformed prompt");
    assert.equal(sent.length, 4);
  });

  it("never extracts while a tool call is unresolved", async () => {
    const { completion, calls } = recordingCompletion([]);
    const host = fakeHost({ completion });
    host.branch.push(msg("u1", null, "user", "x"), {
      type: "message",
      id: "a1",
      parentId: "u1",
      timestamp: "t",
      message: {
        role: "assistant",
        content: [{ type: "toolCall", id: "t1", name: "read", arguments: {} }],
        timestamp: 2,
      },
    } as unknown as SessionEntry);
    await host.commands.get("annotate")!("", host.ctx);
    assert.equal(calls.length, 0);
  });
});

describe("mid-session band bookkeeping", () => {
  const settle = () => new Promise((r) => setTimeout(r, 20));
  const twoRounds = (host: ReturnType<typeof fakeHost>, n: number) => {
    const p = host.branch.at(-1)?.id ?? null;
    host.branch.push(msg(`u${n}`, p, "user", "x"), msg(`a${n}`, `u${n}`, "assistant", "y"));
    host.branch.push(msg(`u${n}b`, `a${n}`, "user", "x"), msg(`a${n}b`, `u${n}b`, "assistant", "y"));
  };
  const turnEnd = async (host: ReturnType<typeof fakeHost>) => {
    for (const h of host.handlers.get("turn_end") ?? []) await h({}, host.ctx);
    await settle();
  };

  it("a manual record satisfies the current band; compaction resets bands", async () => {
    const replies = Array.from({ length: 4 }, () => reply(JSON.stringify(DELTA)));
    const { completion, calls } = recordingCompletion(replies);
    const usage = { percent: 55 };
    const host = fakeHost({ completion, usage });
    twoRounds(host, 1);
    await host.commands.get("annotate")!("", host.ctx);
    assert.equal(calls.length, 1);
    twoRounds(host, 2);
    await turnEnd(host);
    assert.equal(calls.length, 1, "band 50 already recorded by /annotate");
    for (const h of host.handlers.get("session_compact") ?? []) await h({}, host.ctx);
    await turnEnd(host);
    assert.equal(calls.length, 2, "post-compaction span records again");
  });

  it("mid-session records need minNewRounds uncovered rounds", async () => {
    const { completion, calls } = recordingCompletion([reply(JSON.stringify(DELTA)), reply(JSON.stringify(DELTA))]);
    const usage = { percent: 55 };
    const host = fakeHost({ completion, usage });
    twoRounds(host, 1);
    await turnEnd(host);
    assert.equal(calls.length, 1);
    usage.percent = 65;
    const p = host.branch.at(-1)!.id;
    host.branch.push(msg("u9", p, "user", "x"), msg("a9", "u9", "assistant", "y"));
    await turnEnd(host);
    assert.equal(calls.length, 1, "one new round < minNewRounds");
  });
});

describe("stale context guards", () => {
  const STALE = "Context is stale after session replacement";
  function staleCtx(): ExtensionContext {
    const err = new Error(STALE);
    const ctx = {
      cwd: "/repo",
      isIdle: () => {
        throw err;
      },
      isProjectTrusted: () => false,
      ui: { notify: () => {} },
    };
    Object.defineProperty(ctx, "sessionManager", {
      get() {
        throw err;
      },
    });
    return ctx as unknown as ExtensionContext;
  }

  it("/annotate, /graft and /reel resolve on a stale ctx without touching the session", async () => {
    const host = fakeHost();
    for (const name of ["annotate", "graft", "reel"]) await host.commands.get(name)!("", staleCtx());
    assert.equal(host.appended.length, 0);
  });

  it("automatic events on a stale ctx produce no unhandled rejection", async () => {
    const host = fakeHost();
    const failures: unknown[] = [];
    const onUnhandled = (r: unknown) => failures.push(r);
    process.on("unhandledRejection", onUnhandled);
    try {
      for (const ev of ["session_start", "turn_end", "agent_settled"]) {
        for (const h of host.handlers.get(ev) ?? []) await h({}, staleCtx());
      }
      await new Promise((r) => setTimeout(r, 20));
      assert.equal(failures.length, 0);
    } finally {
      process.removeListener("unhandledRejection", onUnhandled);
    }
  });
});
