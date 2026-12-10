#!/usr/bin/env -S node --experimental-strip-types --no-warnings
import { randomUUID } from "node:crypto";
/**
 * Offline compaction stress harness over real (old) Pi sessions.
 *
 * For each session: copy it (originals are never touched), cut the active
 * branch right before every native `compaction` entry, backfill a real
 * pi-graft ledger up to the cut with the real extraction step
 * (`extractState`: full projection + one appended prompt, Pi's global
 * default model; gate: every `--every` new rounds), then compare at the cut:
 *   native  — the summary Pi actually wrote
 *   ledger  — `buildLedgerCompaction` (session_before_compact takeover)
 *   fork    — `compileSplicedFork` (retcon synthetic fork), analyzed on disk
 *
 * Usage:
 *   node --experimental-strip-types --no-warnings scripts/stress-compact.ts \
 *     [--work <dir>] [--report <file.md>] [--max-annotations N] [--every N] <session.jsonl>...
 */
import { copyFileSync, mkdirSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, join, resolve } from "node:path";
import {
  buildSessionContext,
  buildSessionProjection,
  createAgentSessionServices,
  DEFAULT_COMPACTION_SETTINGS,
  estimateTokens,
  ModelRegistry,
  type SessionEntry,
  SessionManager,
} from "@earendil-works/pi-coding-agent";
import { hasOrphanedToolResult } from "retcon";
import { compileSplicedFork } from "../src/assemble.ts";
import { buildLedgerCompaction } from "../src/compact.ts";
import { defaultConfig } from "../src/config.ts";
import { createRegistryCompletion, extractState } from "../src/extract.ts";
import { hasUnresolvedToolCalls, lastMessageEntryId, uncoveredWindow } from "../src/lineage.ts";
import { ENTRY_CUSTOM_TYPE, findLatestEntry, SEED_PRODUCER } from "../src/schema.ts";

// prepareCompaction is not re-exported from the package root.
const compactionModule = (await import(
  new URL("../node_modules/@earendil-works/pi-coding-agent/dist/core/compaction/compaction.js", import.meta.url).href
)) as { prepareCompaction: (entries: SessionEntry[], settings: unknown) => PrepLike | undefined };

interface PrepLike {
  firstKeptEntryId: string;
  tokensBefore: number;
  messagesToSummarize: unknown[];
  turnPrefixMessages: unknown[];
  isSplitTurn: boolean;
  fileOps: { read: Set<string>; written: Set<string>; edited: Set<string> };
}

// ---------- args ----------
const argv = process.argv.slice(2);
const opt = (name: string): string | undefined => {
  const i = argv.indexOf(name);
  if (i === -1) return undefined;
  const v = argv[i + 1];
  argv.splice(i, 2);
  return v;
};
const stamp = new Date().toISOString().replace(/[:.]/g, "-");
const workRoot = resolve(opt("--work") ?? join(tmpdir(), `pi-graft-stress-${stamp}`));
const reportPath = resolve(opt("--report") ?? `.agents/artifacts/stress-compact-${stamp}.md`);
const maxAnnotations = Number(opt("--max-annotations") ?? "60");
const everyRounds = Number(opt("--every") ?? "6");
const sessions = argv.map((p) => resolve(p));
if (sessions.length === 0) {
  console.error(
    "usage: stress-compact.ts [--work dir] [--report file.md] [--max-annotations N] [--every N] <session.jsonl>...",
  );
  process.exit(2);
}

// ---------- model (Pi global default) ----------
const services = await createAgentSessionServices({ cwd: process.cwd() });
const registry = new ModelRegistry(services.modelRuntime);
await registry.refresh();
const settings = services.settingsManager as unknown as {
  getDefaultProvider(): string | undefined;
  getDefaultModel(): string | undefined;
};
const provider = settings.getDefaultProvider?.() ?? "";
const modelId = settings.getDefaultModel?.() ?? "";
const annotatorModel = registry.find(provider, modelId);
if (!annotatorModel || !registry.hasConfiguredAuth(annotatorModel)) {
  console.error(`annotator model ${provider}/${modelId} not found or has no auth`);
  process.exit(1);
}
const completion = createRegistryCompletion({ modelRegistry: registry } as never);
const extractCfg = defaultConfig().extract;
const spliceCfg = defaultConfig().splice;
console.log(`annotator: ${provider}/${modelId} | work: ${workRoot}`);

// ---------- helpers ----------
const tok = (s: string): number => Math.ceil(s.length / 4);
const ctxTokens = (entries: SessionEntry[]): number => {
  if (entries.length === 0) return 0;
  const ctx = buildSessionContext(entries, entries[entries.length - 1]!.id);
  return ctx.messages.reduce((n, m) => n + estimateTokens(m as never), 0);
};
/** Re-parent a linear entry list so Pi's tree builders see a single chain. */
const chain = (entries: SessionEntry[]): SessionEntry[] => {
  let parent: string | null = null;
  return entries.map((e) => {
    const out = { ...e, parentId: parent } as SessionEntry;
    parent = e.id;
    return out;
  });
};
const isTurnBoundary = (branch: SessionEntry[], i: number): boolean => {
  const e = branch[i]!;
  if (e.type !== "message") return false;
  const role = (e.message as { role?: string }).role;
  if (role !== "assistant" && role !== "toolResult") return false;
  const next = branch[i + 1];
  if (next?.type === "message" && (next.message as { role?: string }).role === "toolResult") return false;
  return !hasUnresolvedToolCalls(branch.slice(0, i + 1));
};
const lastModel = (entries: SessionEntry[]): { provider: string; model: string } => {
  for (let i = entries.length - 1; i >= 0; i -= 1) {
    const e = entries[i] as unknown as {
      type: string;
      provider?: string;
      modelId?: string;
      message?: { provider?: string; model?: string };
    };
    if (e.type === "model_change" && e.provider && e.modelId) return { provider: e.provider, model: e.modelId };
    if (e.type === "message" && e.message?.provider && e.message.model)
      return { provider: e.message.provider, model: e.message.model };
  }
  return { provider, model: modelId };
};

interface Annotation {
  atIndex: number;
  rounds: number;
  promptTokens: number;
  cacheRead: number;
  ms: number;
  ok: boolean;
  error?: string;
}

// ---------- ledger backfill ----------
async function backfill(
  cwd: string,
  base: SessionEntry[],
  budget: { left: number },
  log: Annotation[],
): Promise<SessionEntry[]> {
  const out: SessionEntry[] = [];
  for (let i = 0; i < base.length; i += 1) {
    out.push(base[i]!);
    if (!isTurnBoundary(base, i) || budget.left <= 0) continue;
    const latest = findLatestEntry(out);
    const window = uncoveredWindow(out, latest);
    if (!window.coverageEndId || window.rounds < everyRounds) continue;
    budget.left -= 1;
    const chained = chain(out);
    const projection = buildSessionProjection(chained, chained[chained.length - 1]!.id).messages;
    const t0 = Date.now();
    const res = await extractState({
      cwd,
      model: annotatorModel!,
      thinkingLevel: "low",
      sessionId: randomUUID(),
      projection,
      previous: latest,
      window,
      config: extractCfg,
      completion,
    });
    const promptTokens = res.usage ? res.usage.input + res.usage.cacheRead : 0;
    if (res.status === "appended" && res.entry) {
      out.push({
        type: "custom",
        id: randomUUID().slice(0, 8),
        parentId: null,
        timestamp: base[i]!.timestamp,
        customType: ENTRY_CUSTOM_TYPE,
        data: res.entry,
      } as unknown as SessionEntry);
      log.push({
        atIndex: i,
        rounds: window.rounds,
        promptTokens,
        cacheRead: res.usage?.cacheRead ?? 0,
        ms: Date.now() - t0,
        ok: true,
      });
      process.stdout.write(
        `  recorded @${i} (${window.rounds} rounds, ${promptTokens} prompt tok) ${Date.now() - t0}ms\n`,
      );
    } else {
      const msg = res.error ?? res.status;
      log.push({
        atIndex: i,
        rounds: window.rounds,
        promptTokens,
        cacheRead: res.usage?.cacheRead ?? 0,
        ms: Date.now() - t0,
        ok: false,
        error: msg,
      });
      process.stdout.write(`  extraction FAILED @${i}: ${msg}\n`);
    }
  }
  return out;
}

// ---------- fork analysis ----------
function analyzeFork(forkPath: string, dir: string) {
  const sm = SessionManager.open(forkPath, dir);
  const branch = sm.getBranch();
  const messages = branch.filter((e) => e.type === "message");
  const last = messages[messages.length - 1]?.message as { role?: string; stopReason?: string } | undefined;
  const latest = findLatestEntry(branch);
  const win = latest ? uncoveredWindow(branch, latest) : undefined;
  const roles: string[] = messages.map((e) => (e.message as { role: string }).role);
  let alternationOk = true;
  for (let i = 1; i < roles.length; i += 1) {
    if (roles[i] === "user" && roles[i - 1] === "user") alternationOk = false;
  }
  return {
    entries: branch.length,
    messages: messages.length,
    tokens: ctxTokens(branch),
    seedPresent: latest?.data.producer_model === SEED_PRODUCER,
    seedCoversLastMessage: latest?.data.coverage_end_id === lastMessageEntryId(branch),
    firstLedgerWindowMessages: win ? win.entries.filter((e) => e.type === "message").length : null,
    unresolvedToolCalls: hasUnresolvedToolCalls(branch),
    orphanedToolResults: hasOrphanedToolResult(messages.map((e) => e.message as never)),
    endsOn: last ? `${last.role}/${last.stopReason ?? "-"}` : "none",
    noDoubleUser: alternationOk,
    sessionName: sm.getSessionName() ?? null,
  };
}

// ---------- main ----------
interface CutResult {
  cut: number;
  entriesBeforeCut: number;
  contextTokensBefore: number;
  native: { tokensBefore: number; summaryTokens: number; keptTokens: number; after: number; summary: string };
  ledger:
    | { entries: number; summaryTokens: number; keptTokens: number; after: number; summary: string; uncovered?: number }
    | { deferred: true; reason: string };
  fork:
    | (ReturnType<typeof analyzeFork> & {
        approxTokens: number;
        compileMs: number;
        tailAppended: number;
        tailGuard: unknown;
        files: number;
        shrinkOk: boolean;
      })
    | { error: string };
  annotations: Annotation[];
}

const results: Array<{ session: string; cwd: string; cuts: CutResult[] }> = [];
const budget = { left: maxAnnotations };

for (const src of sessions) {
  const dir = join(workRoot, basename(src, ".jsonl"));
  mkdirSync(join(dir, "forks"), { recursive: true });
  const copy = join(dir, "source.jsonl");
  copyFileSync(src, copy);
  const sm = SessionManager.open(copy, dir);
  const cwd = sm.getCwd();
  const branch = sm.getBranch();
  const cutIdx = branch.flatMap((e, i) => (e.type === "compaction" ? [i] : []));
  console.log(`\n${basename(src)}  cwd=${cwd}  entries=${branch.length}  native compactions=${cutIdx.length}`);
  const cuts: CutResult[] = [];

  for (const [n, ci] of cutIdx.entries()) {
    const native = branch[ci] as unknown as { summary: string; tokensBefore: number; firstKeptEntryId: string };
    const before = chain(branch.slice(0, ci));
    console.log(` cut #${n + 1} @${ci}: backfilling ledger…`);
    const annotations: Annotation[] = [];
    const withLedger = chain(await backfill(cwd, before, budget, annotations));

    // native baseline: summary + kept span from Pi's own cut point
    const nativeKeptFrom = before.findIndex((e) => e.id === native.firstKeptEntryId);
    const nativeKept = nativeKeptFrom >= 0 ? ctxTokens(chain(before.slice(nativeKeptFrom))) : 0;
    const nativeRes = {
      tokensBefore: native.tokensBefore,
      summaryTokens: tok(native.summary),
      keptTokens: nativeKept,
      after: tok(native.summary) + nativeKept,
      summary: native.summary,
    };

    // ledger takeover through Pi's own preparation
    const prep = compactionModule.prepareCompaction(withLedger, DEFAULT_COMPACTION_SETTINGS);
    let ledgerRes: CutResult["ledger"];
    if (!prep) {
      ledgerRes = { deferred: true, reason: "prepareCompaction returned undefined" };
    } else {
      const res = buildLedgerCompaction(
        { preparation: prep as never, branchEntries: withLedger, reason: "threshold", customInstructions: undefined },
        undefined,
        spliceCfg,
      );
      if (!res?.compaction) {
        ledgerRes = { deferred: true, reason: "ledger empty or stale -> native" };
      } else {
        const keptFrom = withLedger.findIndex((e) => e.id === prep.firstKeptEntryId);
        const kept = keptFrom >= 0 ? ctxTokens(chain(withLedger.slice(keptFrom))) : 0;
        ledgerRes = {
          entries: withLedger.filter((e) => e.type === "custom").length,
          summaryTokens: tok(res.compaction.summary),
          keptTokens: kept,
          after: tok(res.compaction.summary) + kept,
          summary: res.compaction.summary,
          uncovered: (res.compaction.details as { uncovered_rounds?: number }).uncovered_rounds,
        };
      }
    }

    // retcon fork
    let forkRes: CutResult["fork"];
    const contextTokensBefore = ctxTokens(withLedger);
    try {
      const t0 = Date.now();
      const m = lastModel(before);
      const compiled = await compileSplicedFork({
        cwd,
        sessionFile: copy,
        sessionDir: join(dir, "forks"),
        branch: withLedger,
        provider: m.provider,
        model: m.model,
        thinking: "low",
        tailRounds: spliceCfg.idleTailRounds,
        maxTailTokens: spliceCfg.maxTailTokens,
        maxLineageDepth: spliceCfg.maxLineageDepth,
        sessionName: sm.getSessionName(),
      });
      const analysis = analyzeFork(compiled.fork, join(dir, "forks"));
      forkRes = {
        ...analysis,
        approxTokens: compiled.approxTokens,
        compileMs: Date.now() - t0,
        tailAppended: compiled.tailAppended,
        tailGuard: compiled.tailGuard,
        files: compiled.files.length,
        shrinkOk: compiled.approxTokens < contextTokensBefore * spliceCfg.shrinkageRatio,
      };
    } catch (error) {
      forkRes = { error: error instanceof Error ? (error.stack ?? error.message) : String(error) };
    }

    cuts.push({
      cut: n + 1,
      entriesBeforeCut: ci,
      contextTokensBefore,
      native: nativeRes,
      ledger: ledgerRes,
      fork: forkRes,
      annotations,
    });
    // Continue from the real compaction for the next cut (native state is what really happened).
  }
  results.push({ session: src, cwd, cuts });
}

// ---------- report ----------
const pct = (a: number, b: number): string => (b > 0 ? `${((1 - a / b) * 100).toFixed(1)}%` : "-");
const lines: string[] = [
  `# Compaction stress test — ${new Date().toISOString()}`,
  "",
  `- annotator: \`${provider}/${modelId}\` · extractState every ${everyRounds} new rounds (full projection + 1 prompt)`,
  `- work dir (copies, forks): \`${workRoot}\``,
  `- tokens: chars/4 estimate (Pi \`estimateTokens\`); repo state: current disk`,
  "",
];
for (const r of results) {
  lines.push(`## ${basename(r.session)}`, "", `cwd \`${r.cwd}\``, "");
  for (const c of r.cuts) {
    const okAnn = c.annotations.filter((a) => a.ok).length;
    lines.push(`### Cut #${c.cut} (before native compaction @ entry ${c.entriesBeforeCut})`, "");
    lines.push(
      `Ledger backfill: ${okAnn}/${c.annotations.length} annotations ok, ${c.annotations.reduce((n, a) => n + a.ms, 0)} ms total`,
      "",
    );
    lines.push("| variant | before | summary/prefix | kept/tail | after | reduction |", "|---|---|---|---|---|---|");
    lines.push(
      `| native (Pi) | ${c.native.tokensBefore} | ${c.native.summaryTokens} | ${c.native.keptTokens} | ${c.native.after} | ${pct(c.native.after, c.native.tokensBefore)} |`,
    );
    if ("deferred" in c.ledger) lines.push(`| ledger | — | deferred: ${c.ledger.reason} | | | |`);
    else
      lines.push(
        `| ledger | ${c.contextTokensBefore} | ${c.ledger.summaryTokens} | ${c.ledger.keptTokens} | ${c.ledger.after} | ${pct(c.ledger.after, c.contextTokensBefore)} |`,
      );
    if ("error" in c.fork) lines.push(`| retcon fork | ${c.contextTokensBefore} | error | | | |`);
    else
      lines.push(
        `| retcon fork | ${c.contextTokensBefore} | ${c.fork.approxTokens} (retcon) | tail ${c.fork.tailAppended} msgs | ${c.fork.tokens} (Pi est.) | ${pct(c.fork.tokens, c.contextTokensBefore)} |`,
      );
    lines.push("");
    if (!("error" in c.fork)) {
      const f = c.fork;
      lines.push("Fork state:", "");
      lines.push(
        `- entries ${f.entries}, messages ${f.messages}, files read ${f.files}, compile ${f.compileMs} ms, tailGuard ${JSON.stringify(f.tailGuard)}`,
      );
      lines.push(
        `- seed present: ${f.seedPresent}; covers last msg: ${f.seedCoversLastMessage}; first ledger window msgs: ${f.firstLedgerWindowMessages}`,
      );
      lines.push(
        `- unresolved tool calls: ${f.unresolvedToolCalls}; orphaned results: ${f.orphanedToolResults}; ends on: ${f.endsOn}; no double-user: ${f.noDoubleUser}`,
      );
      lines.push(`- shrinkage gate (<${spliceCfg.shrinkageRatio}×): ${f.shrinkOk ? "pass" : "FAIL"}`, "");
    } else {
      lines.push("```", c.fork.error, "```", "");
    }
    const failed = c.annotations.filter((a) => !a.ok);
    if (failed.length)
      lines.push(`Annotation failures: ${failed.map((a) => `@${a.atIndex}: ${a.error}`).join("; ")}`, "");
    lines.push("<details><summary>Native summary</summary>", "", "```", c.native.summary, "```", "</details>", "");
    if (!("deferred" in c.ledger)) {
      lines.push("<details><summary>Ledger summary</summary>", "", "```", c.ledger.summary, "```", "</details>", "");
    }
  }
}
mkdirSync(resolve(reportPath, ".."), { recursive: true });
writeFileSync(reportPath, lines.join("\n") + "\n");
writeFileSync(join(workRoot, "results.json"), JSON.stringify(results, null, 2));
console.log(`\nreport: ${reportPath}\njson:   ${join(workRoot, "results.json")}`);
