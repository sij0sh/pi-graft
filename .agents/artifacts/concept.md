`remember` (v0.5.38) and `retcon` (v0.1.15) now have **genuinely clean core boundaries**—you can delete `pi-ledger` and `pi-splice` from disk today and both core compilers remain intact, tested, and zero-coupled.

Where things still break is at the **seam between `pi-ledger` and `pi-splice**`, plus one tail-slicing edge case in `retcon` that will bite during long autonomous runs.

---

## 1. Layer Scorecard

| Repo | Boundary Health | Status |
| --- | --- | --- |
| **`remember` v0.5.38** | **Solid** | `custom_entries.py` + lazy `plugins.py` (`--plugin` / `$REMEMBER_PLUGINS` / `settings.json`) mirror `SubprocessGraphProvider` cleanly; core never interprets opaque payloads.

 |
| **`retcon` v0.1.15** | **Solid** | Embedded `src/plugins/pi-splice/` and `"pi.extensions"` are gone; `includeGitDiff`, `excludeDiffPaths`, `maxTailTokens`, `refreshTailReads`, and `serve.ts` passthrough are all generic Layer 2 primitives.

 |
| **`pi-ledger`** | **Good internals, leaky seam** | `mergeAnnotationFields()`, `hasTestPassFlip()` reset, `parentSession` inheritance, and `remember_plugin.py` are solid—but the flush handshake and schema namespace drifted from `pi-splice`.

 |
| **`pi-splice`** | **Good refactor, 3 live bugs** | Deleting local JSONL stitching and delegating to `retcon.compileSession()` was a huge win, but the flush lifecycle, single-prompt tail overflow, and auto-command dispatch need fixes before live use.

 |

---

## 2. Four Real Integration Bugs to Fix Before Running Live

### 1. `pi-ledger:flush` Is Broken in Two Opposite Ways

Right now, `pi-splice` and `pi-ledger` fail to coordinate on `pi-ledger:flush`:

* **0ms bail-out:** `pi-splice/src/index.ts` checks `if (!req.handled) return "unhandled"` synchronously after `events.emit("pi-ledger:flush", req)`. `pi-ledger/src/index.ts` listens on `"pi-ledger:flush"` and kicks off `runAnnotation()`, but **never sets `req.handled = true**`—so `pi-splice` immediately ignores the flush and races with the background LLM call.


* **Self-abort if the flush succeeds:** Even after adding `req.handled = true`, `pi-splice/src/index.ts` captures `branch` and `leafId` *before* calling `requestLedgerFlush()`, passes the stale `branch.slice()` to `compile()`, and then checks `if (ctx.sessionManager.getLeafId() !== leafId)` before switching. Because `pi-ledger` appends a `CustomEntry`, `getLeafId()` advances—causing `pi-splice` to think the session diverged, **delete the compiled fork, and abort**.



**Fix:**

* In `pi-ledger`: set `req.handled = true` synchronously at the top of the `"pi-ledger:flush"` handler, and pass a plain status string (`"appended" | "up_to_date" | "skipped" | "failed"`) to `req.done(...)` so it matches `FlushRequest`.


* In `pi-splice`: re-read `branch = ctx.sessionManager.getBranch()` and `leafId = ctx.sessionManager.getLeafId()` *after* `requestLedgerFlush()` resolves, and compare the **last `type === "message"` entry ID** (not raw `leafId`) for the post-compile staleness check so background custom entries never invalidate an in-flight fork.



### 2. Mid-Session 70% Trigger Will Fail on Autonomous Single-Prompt Runs

Look at how both `pi-splice` (`findRoundBoundaryStart`) and `retcon` (`rounds()` in `src/splice.ts`) define a "round": both split strictly on `role === "user"`.

In a real coding session that hits **70% context mid-session**, the agent is almost always inside **one user prompt followed by 25–50 autonomous tool turns**. In that case:

* `extractTailMessages(branch, 4)` sees only 1 `user` message (Turn 1) and lifts the **entire session** into `tail`.


* `retcon`'s `prepareTail()` runs `while (r.length > 1 && approxTokens(r.flat()) > o.maxTailTokens) r.shift()`—since `r.length === 1`, **nothing gets trimmed**.


* The forked session contains `prefix + entire old session`, fails `passesShrinkage (< 0.85)`, gets deleted, and mid-session compaction silently gives up.



**Fix in `retcon/src/splice.ts`:**
When `r.length === 1` and `approxTokens(r[0]) > maxTailTokens` (a single huge autonomous turn), slice by **assistant-step boundaries** (`assistant` + its paired `toolResult`s) from the back until under `maxTailTokens`, and insert one minimal `{ role: "user", content: [{ type: "text", text: "Continue." }] }` seam bridge between `prefix` (`assistant(stop)`) and the sliced `assistant` step (or drop the tail to `[]` if even the final step exceeds the budget).

### 3. Verify `sendUserMessage("/splice --auto", { expandPromptTemplates: true })` Against Real Pi 1.7.0

`pi-splice/src/index.ts` bridges Triggers 2a (`agent_settled` 20%) and 3 (`turn_end` 70%) by calling `pi.sendUserMessage("/splice --auto", { expandPromptTemplates: true })`. Two real-runtime hazards to test directly in Pi (not just the fake-host unit test):

* On Pi 1.7.0, `expandPromptTemplates` expands `.md` prompt templates—confirm whether it actually routes to `pi.registerCommand("splice", ...)`, or sends literal `"/splice --auto"` as a user prompt to the LLM.
* Inside `turn_end` (Trigger 3, 70%), the agent loop is still mid-run; calling `sendUserMessage` without `deliverAs: "steer" | "followUp"` may reject when the session isn't idle.

### 4. Four Smaller Wiring Mismatches

* **Half-migrated schema:** `pi-ledger` still emits `remember.annotation.v1` (using `mergeAnnotationFields()` to stop paraphrasing drift), while `pi-splice` carries ~180 lines of `pi-ledger.delta.v1` schema/reducer code that nothing emits. Pick one and delete the other. Note that `pi-ledger`'s `mergeAnnotationFields()` approach is actually simpler *if* you add optional `paths?: string[]` to `invariants` and `dead_ends`—otherwise those two kinds can never reactivate by path overlap once evicted by `MAX_*` caps.


* **`pi-ledger/src/lineage.ts` ignores `/tree` branches:** `parseSessionJsonl()` scans lines linearly and takes the last annotation in the file rather than walking `parentId` links like `pi-splice/src/lineage.ts` does. If you `/tree`-rewound `S1` before forking into `S2`, `pi-ledger` can inherit an annotation from the abandoned branch.


* **Missed wiring flags in `pi-splice`:** `src/assemble.ts` doesn't pass `refreshTailReads: true` into `retcon.compileSession()` (even though `retcon` just added it), and `src/remember.ts` omits `--include-pitfalls` when calling `remember.py checkpoint`.


* **`remember` plugin config dirties the skill git repo:** `configured_plugins()` reads `settings.json` inside the skill repo, `$REMEMBER_PLUGINS`, or `--plugin`. Adding a user-level file (`$XDG_CONFIG_HOME/remember/plugins.json` / `~/.config/remember/plugins.json`) lets you enable/remove `pi-ledger`'s `remember_plugin.py` without editing tracked files in `~/.agents/skills/remember`.



---

## 3. Consolidation Recommendations

Keep **`remember`** (Layer 1, Python) and **`retcon`** (Layer 2, TypeScript compiler) as **strictly separate repositories**. Their language, runtime, and responsibility boundaries are now sharp and paying dividends.

Where consolidation *would* immediately cut bugs and boilerplate is **combining `pi-ledger` and `pi-splice` into a single Layer 3 Pi package/workspace** (e.g., `pi-continuity` or an npm workspace with two independently loadable extensions):

| Concern | Two Separate Repos (`pi-ledger` + `pi-splice`) | Single Layer 3 Workspace (`packages/shared`, `packages/ledger`, `packages/splice`) |
| --- | --- | --- |
| **Duplicated code** | Duplicates `normalize.ts` (byte-identical), `parentSession` active-branch lineage walking, schema guards, and `FlushRequest` types across both repos.

 | Single source of truth in `shared/` (~200 lines total); impossible for `FlushRequest` or schema types to drift out of sync. |
| **Cross-extension testing** | Each repo mocks the other, which is how the `req.handled` + `leafId` bugs passed both test suites green.

 | One integration test mounts real `pi-ledger` + real `pi-splice` on the same harness and catches flush/schema/lineage regressions automatically. |
| **Independent removability** | Install/remove separately. | Still independently toggleable in Pi (`"pi.extensions"` can load either or both, or publish as two workspace packages), while `remember` and `retcon` remain 100% oblivious to both. |

Also two quick cleanup trims while you're consolidating:

* **`retcon/src/compile.ts`:** Once `retcon-bench` and any scripts call `compileSession()` directly, delete the `compileCheckpoint()` back-compat wrapper.


* **Shared `remember` custom-entry namespace:** Rename `remember.annotation.v1` → `pi-ledger.v1` (updating `remember_plugin.py`'s `custom_types` to match) so the namespace reflects its actual owner (`pi-ledger`), not `remember`.



Would you like to merge `pi-ledger` + `pi-splice` into a shared Layer 3 workspace (fixing the flush handshake, `leafId` guard, and schema duplication at the same time), or keep them as separate repos and patch the four bugs in place?

Merging `pi-ledger` and `pi-splice` into a single flat Layer 3 TypeScript package—rather than an npm monorepo with sub-packages—eliminates all duplicated code (`normalize.ts`, `git.ts`, lineage walking, schema guards, and `FlushRequest`) while keeping both extensions independently loadable and leaving `remember` and `retcon` 100% oblivious to the package.

---

## 1. Rename Options

Matching the crisp, single-word continuity/systems naming of `remember`, `retcon`, and `pi-worq`:

| Name | Metaphor | Commands / Config | Vibe |
| --- | --- | --- | --- |
| **`pi-reel`** *(top pick)* | Film reel: passively logs continuity notes as the reel rolls, then splices a clean reel on fork. | `/reel`, `/splice` · `pi-reel.json` · `customType: "pi-reel.v1"` | Pairs directly with `retcon`; short, memorable, covers both passive capture and fork-compaction. |
| **`pi-stitch`** | Tracks margin stitches during a run and stitches a clean continuation fork. | `/stitch`, `/ledger` · `pi-stitch.json` · `customType: "pi-stitch.v1"` | Very concrete; immediately implies seamless joins. |
| **`pi-slate`** | Film clapperboard / continuity supervisor: stamps scene metadata and cuts clean takes. | `/slate`, `/splice` · `pi-slate.json` · `customType: "pi-slate.v1"` | Clean editorial tone; slightly more passive-leaning. |
| **`pi-recut`** | Director's recut of a long session using logged continuity notes. | `/recut`, `/ledger` · `pi-recut.json` · `customType: "pi-recut.v1"` | Strong match for `retcon`, slightly more compactor-leaning. |
| **`pi-folio`** | Ledger folios + rebinding a bloated book into a clean volume. | `/folio`, `/rebind` · `pi-folio.json` · `customType: "pi-folio.v1"` | Matches `remember`'s archival feel. |

The layout and code below use **`pi-reel`** as the working name (easy to find-and-replace if you prefer another).

---

## 2. Consolidated Layout & Independent Loadability

One `package.json`, one `npm run check`, zero workspace-hoisting friction with `retcon`, and strict internal import direction (`shared/` → `ledger/` and `splice/`, never `ledger/` ↔ `splice/` directly):

```text
pi-reel/
├── package.json              # Exports root (both), ./ledger, and ./splice
├── tsconfig.json
├── mise.toml
├── schemas/
│   └── pi-reel-entry.v1.json # Single canonical JSON Schema (SSOT)
├── remember_plugin.py        # Stdlib Fact-Plugin for `remember` (reads `pi-reel.v1`)
├── src/
│   ├── index.ts              # Registers both extensions (each toggleable in pi-reel.json)
│   ├── shared/
│   │   ├── config.ts         # Unified ~/.pi/agent/pi-reel.json ({ ledger: {...}, splice: {...} })
│   │   ├── flush.ts          # Single FlushRequest + FLUSH_EVENT + lastMessageEntryId()
│   │   ├── git.ts            # Single probeGitState / listDirtyFiles implementation
│   │   ├── lineage.ts        # Single parentId active-branch + parentSession S1..Sn walker
│   │   ├── normalize.ts      # Single sanitizeForContext / redactSecretValue
│   │   └── schema.ts         # Single `pi-reel.v1` schema, human-authority lock, merge & selectForFork
│   ├── ledger/
│   │   ├── index.ts          # Standalone Pi extension entrypoint (zero `retcon` import)
│   │   ├── annotator.ts      # 1-shot cheap LLM delta call -> mergeAnnotationFields()
│   │   ├── distill.ts        # Deterministic delta distiller
│   │   └── triggers.ts       # Token/round/commit/test_flip (fixed)/correction gates
│   └── splice/
│       ├── index.ts          # Standalone Pi extension entrypoint (3 triggers + anti-loop guards)
│       ├── assemble.ts       # Lineage + remember -> retcon.compileSession({ tail, refreshTailReads, ... })
│       ├── guards.ts         # Pure precondition & shrinkage guards
│       ├── remember.ts       # Fail-open `remember checkpoint --include-current --include-pitfalls`
│       └── switch.ts         # Capability-checked session switcher + safe auto-dispatch
└── test/
    ├── schema.test.ts        # Schema, human-authority lock, merge, dormant reactivation
    ├── lineage.test.ts       # S1..Sn active-branch walk, /tree exclusion, tail extraction
    ├── ledger.test.ts        # Distill, triggers (incl. test_pass_flip reset), parent inheritance
    ├── splice.test.ts        # Guards, assemble wire test with real retcon
    ├── integration.test.ts   # Mounts REAL ledger + REAL splice on one host (tests flush + leafId!)
    └── remember-plugin.test.ts # Validates remember_plugin.py against real schema.ts output

```

### `package.json` Entrypoints (All-in-One or À La Carte)

```json
{
  "name": "pi-reel",
  "version": "0.1.0",
  "type": "module",
  "description": "Layer-3 session continuity for Pi: passive ledger annotations + retcon fork-compaction",
  "keywords": ["pi-package"],
  "engines": { "node": ">=22.19" },
  "files": ["src", "schemas", "remember_plugin.py", "README.md"],
  "pi": {
    "extensions": ["./src/index.ts"]
  },
  "exports": {
    ".": "./src/index.ts",
    "./ledger": "./src/ledger/index.ts",
    "./splice": "./src/splice/index.ts",
    "./schema": "./schemas/pi-reel-entry.v1.json"
  },
  "scripts": {
    "typecheck": "tsc --noEmit",
    "test": "node --experimental-strip-types --no-warnings --test test/*.test.ts",
    "check": "npm run typecheck && npm test"
  },
  "peerDependencies": {
    "@earendil-works/pi-ai": "*",
    "@earendil-works/pi-coding-agent": "*"
  },
  "dependencies": {
    "retcon": "file:../retcon"
  }
}

```

* Loading `./src/index.ts` activates both `ledger` and `splice` (either can be disabled via `ledger.enabled: false` or `splice.enabled: false` in `pi-reel.json`).
* Loading `./src/ledger/index.ts` alone never imports `retcon`; loading `./src/splice/index.ts` alone bails out of flush in `0ms` and compiles cleanly from `git` + `remember` + verbatim tail.

---

## 3. Shared Contracts & Bug Fixes (`src/shared/`)

### A. One Canonical Schema — Drop the Dual-Schema Split (`src/shared/schema.ts`)

`pi-ledger`'s existing **delta-prompt → code-merged verbatim snapshot** (`mergeAnnotationFields`) already stops multi-hook paraphrasing drift while keeping the reducer tiny. Standardize on it, delete the unused `pi-ledger.delta.v1` replay engine and `remember.annotation.v1` shim from `pi-splice`, rename the namespace to `pi-reel.v1` (removing the inverted `remember.*` ownership), and fix the two remaining gaps: uniform `paths[]` on `invariants` and `dead_ends`, plus a human-authority lock.

```typescript
// src/shared/schema.ts
export const ENTRY_CUSTOM_TYPE = "pi-reel.v1";
export const ENTRY_SCHEMA_VERSION = 1 as const;

export interface LedgerDecision {
  id: string;
  statement: string;
  status: "active" | "superseded" | "rejected";
  supersedes?: string;
  paths: string[];
}

export interface LedgerInvariant {
  statement: string;
  paths: string[];
  /** Stamped deterministically by code from whether the delta had human user prose. */
  authority: "human" | "assistant";
}

export interface LedgerPitfall {
  statement: string;
  paths: string[];
}

export interface LedgerDeadEnd {
  approach: string;
  reason: string;
  paths: string[];
}

export interface LedgerKeyFile {
  path: string;
  role: "target" | "dependency" | "test" | "reference";
}

export interface RollingState {
  goal: string;
  completed: string[];
  in_progress: string[];
  open_issues: string[];
  next_step: string;
}

export interface ReelEntryV1 {
  schema_version: typeof ENTRY_SCHEMA_VERSION;
  // Code-owned envelope (never LLM-generated)
  coverage_start_id: string | null;
  coverage_end_id: string;
  has_human_turn: boolean;
  git_head: string | null;
  dirty_files: string[];
  producer_model: string;
  // Verbatim-merged semantic payload
  topics: string[];
  decisions: LedgerDecision[];
  pitfalls: LedgerPitfall[];
  invariants: LedgerInvariant[];
  dead_ends: LedgerDeadEnd[];
  key_files: LedgerKeyFile[];
  rolling_state: RollingState;
}

```

Key deterministic rules in `mergeAnnotationFields(previous, delta, hasHumanTurn)`:

* **Human-authority lock:** Any new invariant proposed on a delta with `hasHumanTurn === false` is downgraded to a `pitfall` instead of an `invariant`. Human invariants (`authority: "human"`) are kept first when clamping to `MAX_INVARIANTS` so assistant items can never evict them.
* **Uniform path-anchored reactivation (`selectForFork`):** Because `decisions`, `pitfalls`, `invariants`, and `dead_ends` all carry `paths[]`, walking the full `S1..Sn` lineage recovers any older item evicted by `MAX_*` caps whenever `workingPaths` touches one of its paths.

### B. Fixed Flush Handshake & Message-Leaf Staleness Guard (`src/shared/flush.ts`)

Fixes both bugs from the previous review in ~55 lines: `ledger` sets `req.handled = true` synchronously, and `splice` checks the last **`type === "message"`** entry ID instead of raw `getLeafId()` so appending a custom entry never self-aborts a fork.

```typescript
// src/shared/flush.ts
import type { ExtensionAPI, SessionEntry } from "@earendil-works/pi-coding-agent";

export const FLUSH_EVENT = "pi-reel:flush";
export type FlushStatus = "appended" | "up_to_date" | "skipped" | "failed";

export interface FlushRequest {
  leafId?: string;
  /** Set synchronously to true by the ledger listener; lets splice bail in 0ms when ledger is off. */
  handled: boolean;
  done: (status: FlushStatus) => void;
}

/** Last conversational message ID on the branch (ignores appended CustomEntry metadata). */
export function lastMessageEntryId(branch: readonly SessionEntry[]): string | null {
  for (let i = branch.length - 1; i >= 0; i -= 1) {
    if (branch[i].type === "message") return branch[i].id;
  }
  return null;
}

export async function requestLedgerFlush(
  pi: ExtensionAPI,
  leafId: string,
  timeoutMs: number,
): Promise<FlushStatus | "unhandled"> {
  const events = (pi as unknown as { events?: { emit?: (ch: string, data: unknown) => void } }).events;
  if (!events?.emit) return "unhandled";

  let settled = false;
  let resolveFlush!: (status: FlushStatus | "unhandled") => void;
  const pending = new Promise<FlushStatus | "unhandled">((resolve) => {
    resolveFlush = resolve;
  });

  const req: FlushRequest = {
    leafId,
    handled: false,
    done: (status) => {
      if (settled) return;
      settled = true;
      resolveFlush(status);
    },
  };

  try {
    events.emit(FLUSH_EVENT, req);
  } catch {
    return "failed";
  }
  if (!req.handled) return "unhandled"; // 0ms bail when ledger isn't mounted

  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([
      pending,
      new Promise<FlushStatus>((resolve) => {
        timer = setTimeout(() => {
          if (!settled) {
            settled = true;
            resolve("skipped");
          }
        }, Math.max(1, timeoutMs));
      }),
    ]);
  } finally {
    if (timer !== undefined) clearTimeout(timer);
  }
}

```

**On the `ledger` listener (`src/ledger/index.ts`):**

```typescript
pi.events.on(FLUSH_EVENT, (raw: unknown) => {
  if (!raw || typeof raw !== "object") return;
  const req = raw as FlushRequest;
  req.handled = true; // Synchronous handshake — prevents 0ms bail-out
  if (!lastCtx || isContextStale(lastCtx)) {
    req.done("skipped");
    return;
  }
  void runAnnotation(lastCtx, { manual: true }).then(
    (res) => {
      if (res.status === "appended") req.done("appended");
      else if (res.reason === "up_to_date") req.done("up_to_date");
      else req.done("skipped");
    },
    () => req.done("failed"),
  );
});

```

**On the `splice` caller (`src/splice/index.ts`):**

```typescript
// 1. Flush ledger BEFORE snapshotting branch for compilation
if (trigger !== "shutdown" && config.splice.flushLedgerBeforeSplice) {
  await requestLedgerFlush(pi, initialLeafId, config.splice.ledgerFlushTimeoutMs);
}
if (isContextStale(ctx)) return false;

// 2. Re-read branch AFTER flush so compile() sees the freshly appended pi-reel.v1 entry
const freshBranch = ctx.sessionManager.getBranch();
const anchorMessageId = lastMessageEntryId(freshBranch);
if (!anchorMessageId) return false;

const result = await compile({ /* ... branch: freshBranch.slice() ... */ });

// 3. Check message-level staleness (background CustomEntries no longer abort the switch)
if (isContextStale(ctx) || lastMessageEntryId(ctx.sessionManager.getBranch()) !== anchorMessageId) {
  rmSync(result.fork, { force: true });
  return false;
}

```

### C. Shared Active-Branch Lineage Walker (`src/shared/lineage.ts`)

Both `ledger` (inheriting parent state on `session_start`) and `splice` (folding `S1..Sn` for fork compilation) call the same `loadLineageEntries()` built on `activeBranchFromEntries()` (`parentId` walking). This directly fixes `pi-ledger/src/lineage.ts`'s linear-scan bug where an annotation on an abandoned `/tree` branch of `S1` could bleed into `S2`.

---

## 4. Remaining Fixes Across `splice`, `retcon`, and `remember`

### A. `pi-reel/src/splice/` Wiring Fixes

* **Enable `refreshTailReads: true**` in `src/splice/assemble.ts` when calling `retcon.compileSession()` so unedited tail reads stay fresh against disk.


* **Pass `--include-pitfalls**` in `src/splice/remember.ts` when invoking `remember.py checkpoint`, since `remember`'s `verified_pitfalls` output is opt-in.


* **Guard auto-command dispatch against LLM prose leakage:** Until you verify live on Pi 1.7.0 whether `pi.sendUserMessage("/splice --auto", { expandPromptTemplates: true })` routes to registered extension commands (or falls through to the LLM as literal user text), add a 4-line `before_agent_start` / `input` guard in `src/splice/index.ts`—and pass `deliverAs: "followUp"` when `trigger === "mid_session"` (since `turn_end` fires while the agent is still active). If the host does not route `sendUserMessage` to `/splice`, fall back explicitly to a one-time notice + Pi native compaction near 90% instead of silently sending `"/splice --auto"` to the model.



### B. `retcon/src/splice.ts`: Fix Single-Prompt Autonomous Tail Overflow (~25 lines)

Right now `prepareTail()` drops rounds only when `rounds(msgs).length > 1`. If a 70% mid-session trigger fires inside a single user prompt with 35 autonomous tool turns, `rounds(msgs).length === 1` and `maxTailTokens` drops nothing. Add an inner step-level fallback right after the existing `while (r.length > 1 ...)` loop in `retcon/src/splice.ts`:

```typescript
// Inside prepareTail() in retcon/src/splice.ts
if (o.maxTailTokens !== undefined) {
  if (o.maxTailTokens <= 0) return { messages: [], report };
  const r = rounds(msgs);
  while (r.length > 1 && approxTokens(r.flat()) > o.maxTailTokens) r.shift();
  msgs = r.flat();

  // Single-prompt autonomous run: one user message followed by dozens of tool turns.
  // Partition after the leading user turn into atomic assistant-step groups (assistant + paired toolResults).
  if (approxTokens(msgs) > o.maxTailTokens && r.length === 1) {
    const steps: Msg[][] = [];
    for (const m of msgs.slice(1)) {
      if (m.role === "assistant") steps.push([m]);
      else if (steps.length) steps.at(-1)!.push(m);
    }
    while (steps.length > 1 && approxTokens(steps.flat()) > o.maxTailTokens) steps.shift();
    const kept = steps.flat();
    if (!kept.length || approxTokens(kept) > o.maxTailTokens) {
      msgs = [];
    } else {
      const bridgeTs = typeof kept[0].timestamp === "number" ? kept[0].timestamp - 1 : 0;
      msgs = [{ role: "user", content: [{ type: "text", text: "Continue." }], timestamp: bridgeTs }, ...kept];
    }
  }
}

```

### C. `remember`: User-Level Plugin Config (`~/.config/remember/plugins.json`)

Add one 8-line lookup in `remember/scripts/helper/facts/plugins.py` (`configured_plugins()`) between `$REMEMBER_PLUGINS` and `settings.json` reading `$XDG_CONFIG_HOME/remember/plugins.json` (default `~/.config/remember/plugins.json`). Then registering `pi-reel/remember_plugin.py` (with `custom_types: ["pi-reel.v1"]`) never dirties the `remember` skill's git working tree, and uninstalling `pi-reel` is a 1-line JSON edit.

---

## 5. Mandatory Cross-Extension Integration Gate (`test/integration.test.ts`)

Add one deterministic test mounting **real `createLedgerExtension()` + real `createSpliceExtension()**` on the same fake Pi event bus (zero mocked handshakes):

1. Push 2 turns with a user correction (`"Actually, never mutate req.body in src/api.ts"`).
2. Trigger `/splice` (or `agent_settled` at 50% with `minRoundsSinceFork: 1`).
3. Assert in one pass:
* `pi-reel:flush` fired and `req.handled === true` synchronously.
* `ledger` appended `pi-reel.v1` **before** `splice` called `retcon.compileSession()`.
* `splice` did **not** self-abort on the `leafId` bump caused by the appended `pi-reel.v1` entry.
* The compiled fork's Turn 1 contains the freshly annotated invariant, excludes tail-edited files from prefix reads, stamps `header.parentSession`, and switches Pi cleanly.
* Passing the parent + fork JSONL through `remember_plugin.py` emits active `ledger_items`, `leads`, and `checkpoint_hints`.



Would you like me to write out the concrete `src/shared/` modules (`schema.ts`, `flush.ts`, `lineage.ts`, `config.ts`) and updated `remember_plugin.py` for `pi-reel` so you can drop them straight into the merged repo?

Here is the complete `remember_plugin.py` (picking up where the previous turn cut off), along with the canonical `schemas/pi-reel-entry.v1.json` schema, the root `src/index.ts` entrypoint, and the `remember` plugin registration block.

---

## 1. `remember_plugin.py` (Python 3.11+ Stdlib Fact-Plugin)

Conforms to `remember/scripts/helper/facts/plugins.py` (`PROTOCOL_SCHEMA = 1`): reads `{schema_version, repo, parent_sessions, entries}` on stdin, orders `pi-reel.v1` entries by parent-session lineage (`S1 → S2 → ...`), enforces the same human-authority rule as `src/shared/schema.ts`, and emits `tables` (`reel_deltas`, `reel_items`), `leads`, and `checkpoint_hints`.

```python
#!/usr/bin/env python3
"""Stateless remember Fact-Plugin for pi-reel.v1 custom entries (Python 3.11+ stdlib only)."""
from __future__ import annotations

import json
import sys
from typing import Any

PROTOCOL_SCHEMA = 1
CUSTOM_TYPE = "pi-reel.v1"
ROLE_RANK = {"target": 0, "dependency": 1, "test": 2, "reference": 3}
AGENT_STATE_PREFIXES = (".agents/", ".claude/", ".pi/", ".codex/", ".gemini/")

DELTAS_COLUMNS = {
    "recording_id": "TEXT",
    "session": "TEXT",
    "entry_id": "TEXT",
    "coverage_start_id": "TEXT",
    "coverage_end_id": "TEXT",
    "has_human_turn": "INTEGER",
    "git_head": "TEXT",
    "producer_model": "TEXT",
    "topics": "JSON",
    "goal": "TEXT",
    "next_step": "TEXT",
    "timestamp": "TEXT",
    "cite": "TEXT",
}

ITEMS_COLUMNS = {
    "id": "TEXT",
    "kind": "TEXT",
    "status": "TEXT",
    "authority": "TEXT",
    "text": "TEXT",
    "reason": "TEXT",
    "paths": "JSON",
    "session": "TEXT",
    "git_head": "TEXT",
    "timestamp": "TEXT",
    "cite": "TEXT",
}


def _norm_path(raw: Any) -> str:
    if not isinstance(raw, str):
        return ""
    cleaned = raw.strip().replace("\\", "/")
    while cleaned.startswith("./"):
        cleaned = cleaned[2:]
    if not cleaned or cleaned.startswith("../"):
        return ""
    if any(cleaned.startswith(prefix) for prefix in AGENT_STATE_PREFIXES):
        return ""
    return cleaned[:240]


def _clean_paths(raw: Any) -> list[str]:
    if not isinstance(raw, list):
        return []
    seen: set[str] = set()
    out: list[str] = []
    for item in raw:
        p = _norm_path(item)
        if p and p not in seen:
            seen.add(p)
            out.append(p)
    return out


def _lineage_depth(session: str | None, parent_map: dict[str, str]) -> int:
    """Distance from root session (S1=0, S2=1, ...), cycle-safe."""
    if not session:
        return 0
    depth = 0
    seen: set[str] = {session}
    cur = parent_map.get(session)
    while isinstance(cur, str) and cur and cur not in seen and depth < 32:
        seen.add(cur)
        depth += 1
        cur = parent_map.get(cur)
    return depth


def _valid_payload(payload: Any) -> bool:
    return (
        isinstance(payload, dict)
        and payload.get("schema_version") == 1
        and isinstance(payload.get("coverage_end_id"), str)
        and bool(payload.get("coverage_end_id"))
        and isinstance(payload.get("rolling_state"), dict)
    )


def reduce_entries(
    entries: list[dict[str, Any]],
    parent_sessions: dict[str, str],
) -> dict[str, Any]:
    valid = [
        row
        for row in entries
        if isinstance(row, dict)
        and row.get("custom_type") == CUSTOM_TYPE
        and _valid_payload(row.get("payload"))
    ]

    # Fold oldest ancestor first, then chronological order within each session.
    valid.sort(
        key=lambda r: (
            _lineage_depth(r.get("session"), parent_sessions),
            str(r.get("timestamp") or ""),
            int(r.get("order") or 0),
        )
    )

    delta_rows: list[dict[str, Any]] = []
    decisions: dict[str, dict[str, Any]] = {}
    pitfalls: dict[str, dict[str, Any]] = {}
    invariants: dict[str, dict[str, Any]] = {}
    dead_ends: dict[str, dict[str, Any]] = {}
    key_files: dict[str, tuple[str, int]] = {}
    topic_counts: dict[str, tuple[int, int]] = {}
    latest_rolling: dict[str, Any] | None = None
    latest_meta: dict[str, Any] = {}

    for idx, row in enumerate(valid):
        data = row["payload"]
        session = row.get("session")
        ts = row.get("timestamp")
        cite = row.get("cite")
        ref = row.get("ref")
        git_head = data.get("git_head") if isinstance(data.get("git_head"), str) else None
        has_human_turn = bool(data.get("has_human_turn"))
        rs = data.get("rolling_state") or {}
        topics = [
            t.strip().lower()
            for t in (data.get("topics") or [])
            if isinstance(t, str) and t.strip()
        ]

        delta_rows.append(
            {
                "recording_id": row.get("recording_id"),
                "session": session,
                "entry_id": row.get("entry_id"),
                "coverage_start_id": data.get("coverage_start_id"),
                "coverage_end_id": data.get("coverage_end_id"),
                "has_human_turn": 1 if has_human_turn else 0,
                "git_head": git_head,
                "producer_model": data.get("producer_model"),
                "topics": topics,
                "goal": str(rs.get("goal") or "").strip(),
                "next_step": str(rs.get("next_step") or "").strip(),
                "timestamp": ts,
                "cite": cite,
            }
        )

        for topic in topics:
            count, _ = topic_counts.get(topic, (0, -1))
            topic_counts[topic] = (count + 1, idx)

        for dec in data.get("decisions") or []:
            if not isinstance(dec, dict):
                continue
            did = str(dec.get("id") or "").strip()
            stmt = str(dec.get("statement") or "").strip()
            status = str(dec.get("status") or "active").strip().lower()
            if not did or not stmt or status not in ("active", "superseded", "rejected"):
                continue
            supersedes = str(dec.get("supersedes") or "").strip()
            if supersedes and supersedes in decisions and decisions[supersedes]["status"] == "active":
                decisions[supersedes]["status"] = "superseded"
            prev = decisions.get(did)
            merged_paths = _clean_paths((prev["paths"] if prev else []) + (dec.get("paths") or []))
            decisions[did] = {
                "id": did,
                "kind": "decision",
                "status": status,
                "authority": "human" if has_human_turn else (prev["authority"] if prev else "assistant"),
                "text": prev["text"] if prev else stmt,
                "reason": None,
                "paths": merged_paths,
                "session": session,
                "git_head": git_head,
                "timestamp": ts,
                "cite": cite,
                "ref": ref,
            }

        for pit in data.get("pitfalls") or []:
            if not isinstance(pit, dict):
                continue
            stmt = str(pit.get("statement") or "").strip()
            if not stmt:
                continue
            prev = pitfalls.get(stmt)
            pitfalls[stmt] = {
                "id": f"P{len(pitfalls) + 1}" if not prev else prev["id"],
                "kind": "pitfall",
                "status": "active",
                "authority": "assistant",
                "text": stmt,
                "reason": None,
                "paths": _clean_paths((prev["paths"] if prev else []) + (pit.get("paths") or [])),
                "session": session,
                "git_head": git_head,
                "timestamp": ts,
                "cite": cite,
                "ref": ref,
            }

        for inv in data.get("invariants") or []:
            if isinstance(inv, str):
                stmt, raw_paths, raw_auth = inv.strip(), [], "human" if has_human_turn else "assistant"
            elif isinstance(inv, dict):
                stmt = str(inv.get("statement") or "").strip()
                raw_paths = inv.get("paths") or []
                raw_auth = str(inv.get("authority") or ("human" if has_human_turn else "assistant"))
            else:
                continue
            if not stmt:
                continue
            # Mirror TS human-authority lock: non-human invariants downgrade to pitfall.
            if raw_auth != "human":
                prev = pitfalls.get(stmt)
                pitfalls[stmt] = {
                    "id": f"P{len(pitfalls) + 1}" if not prev else prev["id"],
                    "kind": "pitfall",
                    "status": "active",
                    "authority": "assistant",
                    "text": stmt,
                    "reason": None,
                    "paths": _clean_paths((prev["paths"] if prev else []) + raw_paths),
                    "session": session,
                    "git_head": git_head,
                    "timestamp": ts,
                    "cite": cite,
                    "ref": ref,
                }
                continue
            prev = invariants.get(stmt)
            invariants[stmt] = {
                "id": f"I{len(invariants) + 1}" if not prev else prev["id"],
                "kind": "invariant",
                "status": "active",
                "authority": "human",
                "text": stmt,
                "reason": None,
                "paths": _clean_paths((prev["paths"] if prev else []) + raw_paths),
                "session": session,
                "git_head": git_head,
                "timestamp": ts,
                "cite": cite,
                "ref": ref,
            }

        for dead in data.get("dead_ends") or []:
            if not isinstance(dead, dict):
                continue
            approach = str(dead.get("approach") or "").strip()
            reason = str(dead.get("reason") or "").strip()
            if not approach or not reason:
                continue
            prev = dead_ends.get(approach)
            dead_ends[approach] = {
                "id": f"X{len(dead_ends) + 1}" if not prev else prev["id"],
                "kind": "dead_end",
                "status": "active",
                "authority": "assistant",
                "text": approach,
                "reason": reason,
                "paths": _clean_paths((prev["paths"] if prev else []) + (dead.get("paths") or [])),
                "session": session,
                "git_head": git_head,
                "timestamp": ts,
                "cite": cite,
                "ref": ref,
            }

        for kf in data.get("key_files") or []:
            if not isinstance(kf, dict):
                continue
            path = _norm_path(kf.get("path"))
            role = str(kf.get("role") or "reference").strip().lower()
            if path:
                key_files[path] = (role if role in ROLE_RANK else "reference", idx)

        latest_rolling = rs
        latest_meta = {"session": session, "timestamp": ts, "cite": cite, "ref": ref}

    all_items = [
        *invariants.values(),
        *decisions.values(),
        *pitfalls.values(),
        *dead_ends.values(),
    ]

    item_rows = [
        {k: item.get(k) for k in ITEMS_COLUMNS}
        for item in all_items
    ]

    leads: list[dict[str, Any]] = []
    for item in all_items:
        kind = item["kind"]
        category = "pitfall" if kind == "dead_end" else kind
        text = (
            f"Dead end: {item['text']} ({item['reason']})"
            if kind == "dead_end" and item.get("reason")
            else item["text"]
        )
        leads.append(
            {
                "category": category,
                "status": item["status"],
                "text": text,
                "paths": item["paths"],
                "cite": item.get("cite"),
                "ref": item.get("ref"),
                "session": item.get("session"),
                "timestamp": item.get("timestamp"),
            }
        )

    if latest_rolling:
        for open_item in latest_rolling.get("open_issues") or []:
            if isinstance(open_item, str) and open_item.strip():
                leads.append(
                    {
                        "category": "task",
                        "status": "active",
                        "text": open_item.strip(),
                        "paths": [],
                        "cite": latest_meta.get("cite"),
                        "ref": latest_meta.get("ref"),
                        "session": latest_meta.get("session"),
                        "timestamp": latest_meta.get("timestamp"),
                    }
                )

    ranked_files = [
        path
        for path, _ in sorted(
            key_files.items(),
            key=lambda kv: (ROLE_RANK.get(kv[1][0], 4), -kv[1][1], kv[0]),
        )
    ][:16]

    ranked_topics = [
        topic
        for topic, _ in sorted(
            topic_counts.items(),
            key=lambda kv: (-kv[1][0], -kv[1][1], kv[0]),
        )
    ][:12]

    verified_pitfalls = [
        {
            "text": item["text"],
            "paths": item["paths"],
            "timestamp": item.get("timestamp"),
            "cite": item.get("cite"),
        }
        for item in pitfalls.values()
        if item["paths"]
    ][:8]

    return {
        "schema_version": PROTOCOL_SCHEMA,
        "tables": {
            "reel_deltas": {"columns": DELTAS_COLUMNS, "rows": delta_rows},
            "reel_items": {"columns": ITEMS_COLUMNS, "rows": item_rows},
        },
        "leads": leads,
        "checkpoint_hints": {
            "files": ranked_files,
            "verified_pitfalls": verified_pitfalls,
            "topics": ranked_topics,
        },
    }


def main() -> int:
    raw = sys.stdin.read()
    request = json.loads(raw) if raw.strip() else {}
    if not isinstance(request, dict) or request.get("schema_version") != PROTOCOL_SCHEMA:
        sys.stderr.write(f"unsupported protocol schema_version: {request.get('schema_version')!r}\n")
        return 2
    entries = request.get("entries") or []
    parent_sessions = request.get("parent_sessions") or {}
    if not isinstance(entries, list) or not isinstance(parent_sessions, dict):
        sys.stderr.write("invalid plugin request: expected entries[] and parent_sessions{}\n")
        return 2
    result = reduce_entries(entries, parent_sessions)
    sys.stdout.write(json.dumps(result, ensure_ascii=True) + "\n")
    return 0


if __name__ == "__main__":
    raise SystemExit(main())

```

---

## 2. `schemas/pi-reel-entry.v1.json`

Canonical JSON Schema (SSOT) matching `ReelEntryV1` in `src/shared/schema.ts` and `remember_plugin.py`:

```json
{
  "$schema": "https://json-schema.org/draft/2020-12/schema",
  "$id": "https://pi-reel.local/schemas/pi-reel-entry.v1.json",
  "title": "PiReelEntryV1",
  "type": "object",
  "additionalProperties": false,
  "required": [
    "schema_version",
    "coverage_start_id",
    "coverage_end_id",
    "has_human_turn",
    "git_head",
    "dirty_files",
    "producer_model",
    "topics",
    "decisions",
    "pitfalls",
    "invariants",
    "dead_ends",
    "key_files",
    "rolling_state"
  ],
  "properties": {
    "schema_version": { "const": 1 },
    "coverage_start_id": { "type": ["string", "null"] },
    "coverage_end_id": { "type": "string", "minLength": 1 },
    "has_human_turn": { "type": "boolean" },
    "git_head": { "type": ["string", "null"], "pattern": "^[0-9a-fA-F]{7,40}$" },
    "dirty_files": {
      "type": "array",
      "items": { "type": "string", "minLength": 1 }
    },
    "producer_model": { "type": "string", "minLength": 1 },
    "topics": {
      "type": "array",
      "maxItems": 8,
      "items": { "type": "string", "minLength": 1, "maxLength": 64 }
    },
    "decisions": {
      "type": "array",
      "maxItems": 24,
      "items": {
        "type": "object",
        "additionalProperties": false,
        "required": ["id", "statement", "status", "paths"],
        "properties": {
          "id": { "type": "string", "minLength": 1, "maxLength": 24 },
          "statement": { "type": "string", "minLength": 1, "maxLength": 500 },
          "status": { "type": "string", "enum": ["active", "superseded", "rejected"] },
          "supersedes": { "type": "string", "minLength": 1, "maxLength": 24 },
          "paths": { "type": "array", "maxItems": 12, "items": { "type": "string", "minLength": 1 } }
        }
      }
    },
    "pitfalls": {
      "type": "array",
      "maxItems": 16,
      "items": {
        "type": "object",
        "additionalProperties": false,
        "required": ["statement", "paths"],
        "properties": {
          "statement": { "type": "string", "minLength": 1, "maxLength": 500 },
          "paths": { "type": "array", "maxItems": 12, "items": { "type": "string", "minLength": 1 } }
        }
      }
    },
    "invariants": {
      "type": "array",
      "maxItems": 16,
      "items": {
        "type": "object",
        "additionalProperties": false,
        "required": ["statement", "paths", "authority"],
        "properties": {
          "statement": { "type": "string", "minLength": 1, "maxLength": 500 },
          "paths": { "type": "array", "maxItems": 12, "items": { "type": "string", "minLength": 1 } },
          "authority": { "type": "string", "enum": ["human", "assistant"] }
        }
      }
    },
    "dead_ends": {
      "type": "array",
      "maxItems": 16,
      "items": {
        "type": "object",
        "additionalProperties": false,
        "required": ["approach", "reason", "paths"],
        "properties": {
          "approach": { "type": "string", "minLength": 1, "maxLength": 500 },
          "reason": { "type": "string", "minLength": 1, "maxLength": 500 },
          "paths": { "type": "array", "maxItems": 12, "items": { "type": "string", "minLength": 1 } }
        }
      }
    },
    "key_files": {
      "type": "array",
      "maxItems": 24,
      "items": {
        "type": "object",
        "additionalProperties": false,
        "required": ["path", "role"],
        "properties": {
          "path": { "type": "string", "minLength": 1, "maxLength": 240 },
          "role": { "type": "string", "enum": ["target", "dependency", "test", "reference"] }
        }
      }
    },
    "rolling_state": {
      "type": "object",
      "additionalProperties": false,
      "required": ["goal", "completed", "in_progress", "open_issues", "next_step"],
      "properties": {
        "goal": { "type": "string", "maxLength": 500 },
        "completed": { "type": "array", "maxItems": 16, "items": { "type": "string", "maxLength": 240 } },
        "in_progress": { "type": "array", "maxItems": 16, "items": { "type": "string", "maxLength": 240 } },
        "open_issues": { "type": "array", "maxItems": 16, "items": { "type": "string", "maxLength": 240 } },
        "next_step": { "type": "string", "maxLength": 500 }
      }
    }
  }
}

```

---

## 3. `src/index.ts` (Root Extension Entrypoint)

Mounts both halves onto Pi without coupling their internals; each sub-extension can still be loaded standalone via `pi-reel/ledger` or `pi-reel/splice`.

```typescript
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { createLedgerExtension, type LedgerDependencies } from "./ledger/index.ts";
import { createSpliceExtension, type SpliceDependencies } from "./splice/index.ts";

export interface ReelDependencies {
  ledger?: LedgerDependencies;
  splice?: SpliceDependencies;
}

export function createReelExtension(deps: ReelDependencies = {}) {
  const mountLedger = createLedgerExtension(deps.ledger);
  const mountSplice = createSpliceExtension(deps.splice);

  return function piReel(pi: ExtensionAPI): void {
    mountLedger(pi);
    mountSplice(pi);
  };
}

export default createReelExtension();

export { createLedgerExtension, type LedgerDependencies } from "./ledger/index.ts";
export { createSpliceExtension, type SpliceDependencies } from "./splice/index.ts";
export {
  ENTRY_CUSTOM_TYPE,
  ENTRY_SCHEMA_VERSION,
  findLatestEntry,
  isReelEntryV1,
  mergeReelFields,
  reduceReelEntries,
  selectForFork,
  type ReelEntryV1,
  type ReducedReel,
} from "./shared/schema.ts";
export { FLUSH_EVENT, requestLedgerFlush, type FlushRequest, type FlushStatus } from "./shared/flush.ts";

```

---

## 4. `remember` Registration Snippet

Register `pi-reel`'s Fact-Plugin via `$REMEMBER_PLUGINS`, `--plugin`, or `settings.json` (and `~/.config/remember/plugins.json` once you add the XDG config lookup to `remember/scripts/helper/facts/plugins.py`):

```json
{
  "plugins": [
    {
      "name": "pi-reel",
      "custom_types": ["pi-reel.v1"],
      "command": ["python3", "~/.pi/agent/extensions/pi-reel/remember_plugin.py"],
      "tables": {
        "reel_deltas": {
          "recording_id": "TEXT",
          "session": "TEXT",
          "entry_id": "TEXT",
          "coverage_start_id": "TEXT",
          "coverage_end_id": "TEXT",
          "has_human_turn": "INTEGER",
          "git_head": "TEXT",
          "producer_model": "TEXT",
          "topics": "JSON",
          "goal": "TEXT",
          "next_step": "TEXT",
          "timestamp": "TEXT",
          "cite": "TEXT"
        },
        "reel_items": {
          "id": "TEXT",
          "kind": "TEXT",
          "status": "TEXT",
          "authority": "TEXT",
          "text": "TEXT",
          "reason": "TEXT",
          "paths": "JSON",
          "session": "TEXT",
          "git_head": "TEXT",
          "timestamp": "TEXT",
          "cite": "TEXT"
        }
      }
    }
  ]
}

```

Declaring the `tables` column map upfront in the descriptor lets `remember query --plan` and `remember describe reel_items` work without spawning `remember_plugin.py`, while SQL queries and `investigate`/`checkpoint` only spawn it when `reel_deltas`/`reel_items` are queried or `pi-reel.v1` entries exist in the scanned recordings.

Would you like the updated `src/ledger/index.ts`, `src/splice/index.ts`, and `test/integration.test.ts` next so you have the full end-to-end wire test proving the flush handshake and message-leaf guard together?
