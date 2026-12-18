import assert from "node:assert/strict";
import { existsSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { describe, it } from "node:test";
import { defaultConfig } from "../src/config.ts";
import { compileAndGateFork } from "../src/fork-gate.ts";
import { checkPreconditions, passesAlignedShrinkage, type TriggerThresholds } from "../src/guards.ts";
import { createGraftExtension, resolveSpliceModel } from "../src/index.ts";
import { AUTO_DISPATCH_COMMAND, AUTO_DISPATCH_TEXT, AUTO_PENDING_TTL_MS } from "../src/switch.ts";
import {
  flush,
  makeAssistantEntry,
  makeGraftCustomEntry,
  makeGraftData,
  makeMockHost,
  makeToolResultEntry,
  makeUserEntry,
  withTempDir,
} from "./_helpers.ts";

const THRESHOLDS: TriggerThresholds = {
  minRoundsSinceFork: 2,
  shrinkageRatio: 0.85,
  suppressedBypassTokens: 8_000,
  onIdle: { enabled: true, thresholdPercent: 20, minimumTokens: 20_000 },
  onShutdown: { enabled: true, thresholdPercent: 20, minimumTokens: 0, minRoundsSinceFork: 1 },
  onMidSession: { enabled: true, thresholdPercent: 70, minimumTokens: 0 },
};

describe("guards & fork-gate", () => {
  it("evaluates trigger preconditions (disabled, backoff, immunity, suppression, percent + floor)", () => {
    const base = { percent: 50, tokens: 50_000, newRoundsSinceFork: 3, leafId: "a3" };
    const cases: Array<
      [
        Parameters<typeof checkPreconditions>[0],
        Partial<typeof base> & { failedAtLeafId?: string; suppressedUntilTokens?: number },
        boolean,
        string,
      ]
    > = [
      ["idle", {}, true, "gates_passed"],
      ["idle", { failedAtLeafId: "a3" }, false, "backoff_same_leaf"],
      ["idle", { newRoundsSinceFork: 1 }, false, "fresh_fork_immunity"],
      ["idle", { suppressedUntilTokens: 60_000 }, false, "suppressed_no_shrinkage"],
      ["idle", { percent: 15 }, false, "below_idle_threshold"],
      ["idle", { tokens: 10_000 }, false, "below_minimum_tokens"],
      ["shutdown", { newRoundsSinceFork: 1, tokens: 10_000 }, true, "gates_passed"],
    ];
    for (const [kind, patch, fire, reason] of cases) {
      const dec = checkPreconditions(kind, { ...base, ...patch }, THRESHOLDS);
      assert.equal(dec.fire, fire, `${kind} ${reason}`);
      assert.equal(dec.reason, reason);
    }
    assert.equal(
      checkPreconditions("idle", base, { ...THRESHOLDS, onIdle: { ...THRESHOLDS.onIdle, enabled: false } }).reason,
      "trigger_disabled",
    );
  });

  it("compares aligned shrinkage on one clock and deletes forks failing compileAndGateFork", async () => {
    assert.equal(passesAlignedShrinkage(50_000, 40_000, 20_000, 0.85), true);
    assert.equal(passesAlignedShrinkage(50_000, 40_000, 38_000, 0.85), false);

    await withTempDir(async (dir) => {
      const fork = join(dir, "fork.jsonl");
      writeFileSync(fork, "{}\n");
      const out = await compileAndGateFork(
        {} as never,
        { emptyLedger: false, currentTokens: 50_000, shrinkageRatio: 0.85 },
        async () => ({
          fork,
          parentApproxTokens: 40_000,
          approxTokens: 39_000,
          messageCount: 4,
          files: [],
          gitRepo: false,
          tailAppended: 2,
          thinkingStripped: false,
          tailGuard: { engaged: false, droppedToEmpty: false },
        }),
      );
      assert.ok("skip" in out && out.skip === "no_shrinkage");
      assert.equal(existsSync(fork), false);
    });
  });

  it("resolves splice model strictly: splice.model > session > Pi default > undefined", () => {
    assert.equal(
      resolveSpliceModel(
        { model: { provider: "s", id: "m", api: "openai-responses" } as never },
        { model: { provider: "c", id: "cm" } },
        undefined,
      )?.api,
      undefined,
    );
    assert.equal(
      resolveSpliceModel({ model: { provider: "s", id: "m", api: "openai-responses" } as never }, {}, undefined)?.api,
      "openai-responses",
    );
    assert.equal(resolveSpliceModel({ model: undefined }, {}, undefined), undefined);
  });
});

describe("extension lifecycle, auto-splice & mid-session safety", () => {
  it("swallows stray /pi-graft-auto --auto input and respects TTL", async () => {
    await withTempDir(async (dir) => {
      let clock = 1_000;
      const forkPath = join(dir, "expired.jsonl");
      const host = makeMockHost({
        cwd: dir,
        sessionDir: dir,
        branch: [
          makeUserEntry("u1", null, "work"),
          makeAssistantEntry("a1", "u1", "ok"),
          makeGraftCustomEntry(
            "g1",
            "a1",
            makeGraftData({ coverage_end_id: "a1", continuation: { goal: "g", approach: "", next_step: "n" } }),
          ),
        ],
      });
      const ext = createGraftExtension({
        now: () => clock,
        loadConfig: async () => ({ ...defaultConfig(), extract: { ...defaultConfig().extract, enabled: false } }),
        compile: async () => {
          writeFileSync(forkPath, "{}\n");
          return {
            fork: forkPath,
            parentApproxTokens: 40_000,
            approxTokens: 10_000,
            messageCount: 4,
            files: ["src/a.ts"],
            gitRepo: false,
            tailAppended: 2,
            thinkingStripped: false,
            tailGuard: { engaged: false, droppedToEmpty: false },
          };
        },
      });
      ext(host.pi);

      // Only the internal trampoline is registered; stray dispatch text is swallowed.
      assert.deepEqual([...host.commands.keys()], [AUTO_DISPATCH_COMMAND]);
      const [inputRes] = await host.emit("input", { text: AUTO_DISPATCH_TEXT });
      assert.deepEqual(inputRes, { action: "handled" });

      // Expired /pi-graft-auto --auto does nothing
      host.setUsage({ tokens: 80_000, contextWindow: 100_000, percent: 80 });
      await host.emit("turn_end", {});
      await host.emit("turn_end", {});
      await flush();
      clock += AUTO_PENDING_TTL_MS + 1;
      await host.commands.get(AUTO_DISPATCH_COMMAND)!.handler("--auto", host.ctx);
      assert.equal(host.switched.length, 0);
      assert.equal(existsSync(forkPath), false);
    });
  });

  it("mid-session auto-splice aborts, skips on run_took_over or wait_idle_timeout, and resumes only when aborted mid-task", async () => {
    await withTempDir(async (dir) => {
      const logs: Array<Record<string, unknown>> = [];
      let waitBehavior: "timeout" | "takeover" | "fail_compile" = "timeout";
      const host = makeMockHost({
        cwd: dir,
        sessionDir: dir,
        branch: [
          makeUserEntry("u1", null, "work"),
          makeAssistantEntry("a1", "u1", "step 1"),
          makeGraftCustomEntry(
            "g1",
            "a1",
            makeGraftData({ coverage_end_id: "a1", continuation: { goal: "g", approach: "", next_step: "n" } }),
          ),
        ],
        onWaitForIdle: async () => {
          if (waitBehavior === "timeout") {
            await new Promise((r) => setTimeout(r, 100));
            return;
          }
          if (waitBehavior === "takeover") {
            host.branch.push(makeUserEntry("u2", "g1", "injected hook prompt"));
            return;
          }
          host.branch.push(makeAssistantEntry("a2", "g1", "partial", { stopReason: "aborted" }));
        },
      });
      host.setIdle(false);
      host.setUsage({ tokens: 80_000, contextWindow: 100_000, percent: 80 });

      const ext = createGraftExtension({
        autoWaitIdleMs: 25,
        logSplice: (e) => logs.push(e),
        loadConfig: async () => ({ ...defaultConfig(), extract: { ...defaultConfig().extract, enabled: false } }),
        compile: async () => {
          throw new Error("boom");
        },
      });
      ext(host.pi);

      // Build immunity rounds (2 turns)
      await host.emit("turn_end", {});
      await host.emit("turn_end", {});
      await flush();

      // 1) wait_idle_timeout skips without resume
      await host.commands.get(AUTO_DISPATCH_COMMAND)!.handler("--auto", host.ctx);
      assert.equal(logs.at(-1)?.reason, "wait_idle_timeout");
      assert.equal(host.sent.filter((s) => s.text === "Continue with the task.").length, 0);

      // 2) run_took_over skips without resume
      waitBehavior = "takeover";
      await host.emit("turn_end", {});
      await flush();
      await host.commands.get(AUTO_DISPATCH_COMMAND)!.handler("--auto", host.ctx);
      assert.equal(logs.at(-1)?.reason, "run_took_over");

      // 3) compile failure after aborting mid-task resumes via sendUserMessage
      waitBehavior = "fail_compile";
      await host.emit("turn_end", {});
      await flush();
      await host.commands.get(AUTO_DISPATCH_COMMAND)!.handler("--auto", host.ctx);
      assert.equal(logs.at(-1)?.reason, "error");
      assert.equal(host.sent.filter((s) => s.text === "Continue with the task.").length, 1);
    });
  });

  it("blocks auto events during unresolved tool calls and discards fork if conversation moved", async () => {
    await withTempDir(async (dir) => {
      const forkPath = join(dir, "moved.jsonl");
      const logs: Array<Record<string, unknown>> = [];
      const host = makeMockHost({
        cwd: dir,
        sessionDir: dir,
        branch: [
          makeUserEntry("u1", null, "edit"),
          makeAssistantEntry("a1", "u1", "", {
            toolCalls: [{ type: "toolCall", id: "open-1", name: "read", arguments: { path: "a.ts" } }],
          }),
        ],
      });
      host.setUsage({ tokens: 80_000, contextWindow: 100_000, percent: 80 });
      const ext = createGraftExtension({
        logSplice: (e) => logs.push(e),
        loadConfig: async () => ({ ...defaultConfig(), extract: { ...defaultConfig().extract, enabled: false } }),
        compile: async () => {
          writeFileSync(forkPath, "{}\n");
          host.branch.push(makeUserEntry("u_new", "t1", "user typed during compile"));
          return {
            fork: forkPath,
            parentApproxTokens: 50_000,
            approxTokens: 10_000,
            messageCount: 4,
            files: [],
            gitRepo: false,
            tailAppended: 1,
            thinkingStripped: false,
            tailGuard: { engaged: false, droppedToEmpty: false },
          };
        },
      });
      ext(host.pi);

      // Unresolved tool call blocks auto-splice on turn_end.
      await host.emit("turn_end", {});
      await host.emit("turn_end", {});
      await flush();
      assert.equal(logs.length, 0);
      assert.equal(host.switched.length, 0);

      // Resolve tool call, add a non-empty ledger entry, then splice while conversation moves mid-compile.
      host.branch.push(makeToolResultEntry("t1", "a1", "open-1", "read", "contents"));
      host.branch.push(
        makeGraftCustomEntry(
          "g1",
          "t1",
          makeGraftData({ coverage_end_id: "a1", continuation: { goal: "g", approach: "", next_step: "n" } }),
        ),
      );
      await host.emit("turn_end", {});
      await flush();
      await host.commands.get(AUTO_DISPATCH_COMMAND)!.handler("--auto", host.ctx);
      assert.equal(existsSync(forkPath), false);
      assert.equal(host.switched.length, 0);
      assert.equal(logs.at(-1)?.reason, "conversation_moved");
    });
  });

  it("latches auto-splice off on a fatal compile error and notifies on the first failure", async () => {
    await withTempDir(async (dir) => {
      const logs: Array<Record<string, unknown>> = [];
      let compileCalls = 0;
      const host = makeMockHost({
        cwd: dir,
        sessionDir: dir,
        branch: [
          makeUserEntry("u1", null, "work"),
          makeAssistantEntry("a1", "u1", "ok"),
          makeGraftCustomEntry(
            "g1",
            "a1",
            makeGraftData({ coverage_end_id: "a1", continuation: { goal: "g", approach: "", next_step: "n" } }),
          ),
        ],
      });
      host.setUsage({ tokens: 80_000, contextWindow: 100_000, percent: 80 });
      createGraftExtension({
        logSplice: (e) => logs.push(e),
        loadConfig: async () => ({ ...defaultConfig(), extract: { ...defaultConfig().extract, enabled: false } }),
        compile: async () => {
          compileCalls += 1;
          throw Object.assign(
            new Error("@earendil-works/pi-coding-agent is required for piRunner (install it or use nodeRunner)"),
            { code: "EXECUTION_FAILED" },
          );
        },
      })(host.pi);

      await host.emit("turn_end", {});
      await host.emit("turn_end", {});
      await flush();
      await host.commands.get(AUTO_DISPATCH_COMMAND)!.handler("--auto", host.ctx);
      assert.equal(compileCalls, 1);
      assert.equal(logs.at(-1)?.reason, "fatal_error");
      assert.ok(host.notices.some((n) => n.level === "error" && n.text.includes("auto-splice disabled")));

      host.branch.push(makeUserEntry("u2", "g1", "more"), makeAssistantEntry("a2", "u2", "ok"));
      host.setUsage({ tokens: 95_000, contextWindow: 100_000, percent: 95 });
      await host.emit("turn_end", {});
      await host.emit("turn_end", {});
      await flush();
      await host.commands.get(AUTO_DISPATCH_COMMAND)!.handler("--auto", host.ctx);
      assert.equal(compileCalls, 1, "circuit breaker must stop further compiles");
    });
  });

  it("fails fast with no_model before running an extraction", async () => {
    await withTempDir(async (dir) => {
      const logs: Array<Record<string, unknown>> = [];
      let completions = 0;
      const host = makeMockHost({
        cwd: dir,
        sessionDir: dir,
        branch: [makeUserEntry("u1", null, "work"), makeAssistantEntry("a1", "u1", "ok")],
      });
      (host.ctx as { model: unknown }).model = undefined;
      host.setUsage({ tokens: 80_000, contextWindow: 100_000, percent: 80 });
      createGraftExtension({
        logSplice: (e) => logs.push(e),
        getPiDefaults: () => undefined,
        createCompletion: () =>
          ({
            complete: async () => {
              completions += 1;
              throw new Error("extraction must not run");
            },
          }) as never,
        compile: async () => {
          throw new Error("compile must not run");
        },
      })(host.pi);

      await host.emit("turn_end", {});
      await host.emit("turn_end", {});
      await flush();
      await host.commands.get(AUTO_DISPATCH_COMMAND)!.handler("--auto", host.ctx);
      assert.equal(completions, 0);
      assert.equal(logs.at(-1)?.reason, "no_model");
    });
  });

  it("ignores aborted agent_settled and skips maybeRecord while a splice is active", async () => {
    await withTempDir(async (dir) => {
      let completions = 0;
      let releaseWait!: () => void;
      const waitGate = new Promise<void>((r) => {
        releaseWait = r;
      });
      const host = makeMockHost({
        cwd: dir,
        sessionDir: dir,
        branch: [
          makeUserEntry("u1", null, "work"),
          makeAssistantEntry("a1", "u1", "ok"),
          makeUserEntry("u2", "a1", "more"),
          makeAssistantEntry("a2", "u2", "ok"),
          makeUserEntry("u3", "a2", "even more"),
          makeAssistantEntry("a3", "u3", "ok"),
        ],
        onWaitForIdle: () => waitGate,
      });
      host.setUsage({ tokens: 80_000, contextWindow: 100_000, percent: 80 });
      createGraftExtension({
        autoWaitIdleMs: 5_000,
        createCompletion: () =>
          ({
            complete: async () => {
              completions += 1;
              throw new Error("unexpected extraction");
            },
          }) as never,
      })(host.pi);

      // Build immunity rounds (2 turns). Reset counter after setup because turn_end #1
      // legitimately invokes record-only mid_session extraction at 80%.
      await host.emit("turn_end", {});
      await host.emit("turn_end", {});
      await flush();
      completions = 0;

      // Aborted agent_settled must not dispatch idle auto-splice or trigger extraction.
      await host.emit("agent_settled", { aborted: true });
      await flush();
      assert.equal(host.sent.length, 1, "only turn_end mid_session dispatch should have been sent");
      assert.equal(completions, 0);

      // While mid_session auto-splice is waiting on abort, even non-aborted agent_settled must not fall through to maybeRecord.
      host.setIdle(false);
      const activeRun = host.commands.get(AUTO_DISPATCH_COMMAND)!.handler("--auto", host.ctx);
      await flush();
      await host.emit("agent_settled", { aborted: false });
      await flush();
      assert.equal(completions, 0);
      releaseWait();
      await activeRun;
    });
  });

  it("guards idle auto-splice against non-idle host, pre-dispatch drift, drift during extract, and streaming during compile", async () => {
    await withTempDir(async (dir) => {
      const logs: Array<Record<string, unknown>> = [];
      const forkPath = join(dir, "stale-idle.jsonl");
      let compileCalls = 0;
      let moveDuringExtract = false;
      let busyDuringCompile = false;
      const host = makeMockHost({
        cwd: dir,
        sessionDir: dir,
        branch: [
          makeUserEntry("u1", null, "work"),
          makeAssistantEntry("a1", "u1", "ok"),
          makeGraftCustomEntry(
            "g1",
            "a1",
            makeGraftData({ coverage_end_id: "a1", continuation: { goal: "g", approach: "", next_step: "n" } }),
          ),
        ],
      });
      host.setUsage({ tokens: 30_000, contextWindow: 100_000, percent: 30 });
      createGraftExtension({
        logSplice: (e) => logs.push(e),
        createCompletion: () =>
          ({
            complete: async () => {
              if (moveDuringExtract) {
                host.branch.push(makeUserEntry("u_extract", "a1", "interleaved run"));
              }
              return { text: "{}" };
            },
          }) as never,
        compile: async () => {
          compileCalls += 1;
          writeFileSync(forkPath, "{}\n");
          if (busyDuringCompile) host.setIdle(false);
          return {
            fork: forkPath,
            parentApproxTokens: 30_000,
            approxTokens: 10_000,
            messageCount: 4,
            files: [],
            gitRepo: false,
            tailAppended: 1,
            thinkingStripped: false,
            tailGuard: { engaged: false, droppedToEmpty: false },
          };
        },
      })(host.pi);

      // Build immunity rounds (percent 30 >= idle 20, < mid_session 70)
      await host.emit("turn_end", {});
      await host.emit("turn_end", {});
      await flush();

      // 1) Host became busy before /pi-graft-auto executed.
      await host.emit("agent_settled", { aborted: false });
      await flush();
      host.setIdle(false);
      await host.commands.get(AUTO_DISPATCH_COMMAND)!.handler("--auto", host.ctx);
      assert.equal(logs.at(-1)?.reason, "not_idle");
      assert.equal(compileCalls, 0);
      host.setIdle(true);

      // 2) Branch moved before /pi-graft-auto executed.
      await host.emit("agent_settled", { aborted: false });
      await flush();
      host.branch.push(makeUserEntry("u_move", "g1", "new turn"));
      await host.commands.get(AUTO_DISPATCH_COMMAND)!.handler("--auto", host.ctx);
      assert.equal(logs.at(-1)?.reason, "conversation_moved");
      assert.equal(compileCalls, 0);

      // 3) Branch moved during extraction (anchor must remain pre-extract initialMessageId).
      moveDuringExtract = true;
      await host.emit("agent_settled", { aborted: false });
      await flush();
      await host.commands.get(AUTO_DISPATCH_COMMAND)!.handler("--auto", host.ctx);
      assert.equal(logs.at(-1)?.reason, "conversation_moved");
      assert.equal(compileCalls, 0);
      moveDuringExtract = false;

      // 4) Streaming turn began during compile (branch unchanged, isIdle() === false).
      busyDuringCompile = true;
      host.setUsage({ tokens: 45_000, contextWindow: 100_000, percent: 45 });
      await host.emit("agent_settled", { aborted: false });
      await flush();
      await host.commands.get(AUTO_DISPATCH_COMMAND)!.handler("--auto", host.ctx);
      assert.equal(compileCalls, 1);
      assert.equal(existsSync(forkPath), false);
      assert.equal(host.switched.length, 0);
      assert.equal(logs.at(-1)?.reason, "not_idle");
    });
  });
});
