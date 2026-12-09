<div align="center">

# pi-graft

**Long Pi coding sessions that pick up exactly where they left off.**

<sub>A Pi extension · session continuity · v0.2.13</sub>

[The problem](#the-problem) · [How it works](#how-it-works) · [The fresh session](#what-the-assistant-sees-after-the-switch) · [Why it's better](#why-its-better) · [When it runs](#when-it-runs) · [Example](#example-one-session-start-to-finish) · [Get started](#get-started) · [FAQ](#faq)

</div>

---

When the context window fills up, Pi normally writes a summary and throws the old turns away. pi-graft does something different. It keeps structured notes as you work, then starts a fresh, smaller session in which the assistant has *already* re-read the files it needs. The assistant carries on instead of re-checking everything.

## The problem

**Summaries make the assistant start over.** A summary reads like a stranger's notes: "auth.ts was fixed." The assistant can't trust that, so it opens the files and re-runs the commands to check, which fills the window again. And every new summary is a summary of the last one, so details fade over time.

<table>
<tr>
<th width="50%">Normal compaction</th>
<th width="50%">pi-graft</th>
</tr>
<tr>
<td>"Summary: we were editing <code>auth.ts</code> to fix the login redirect…"<br><br><sub>Assistant: "Let me open auth.ts and check."</sub></td>
<td><code>[assistant: read auth.ts]</code> → <code>[result: actual current file]</code><br><br><sub>Assistant: "I just looked at it." It starts editing straight away.</sub></td>
</tr>
</table>

## How it works

Four steps, and why each one is there.

| | Step | What happens | Why |
| :-: | --- | --- | --- |
| **1** | **Take notes, cheaply** | As the session grows, pi-graft briefly asks the *same model* one extra question: what's the goal, what's been decided, what failed, which files matter? | The question rides on top of the conversation the provider has already cached, so it costs about as much as one short extra turn. A separate "cheap" model would have to re-read the whole window from scratch. |
| **2** | **Keep them as a ledger** | The notes are saved into the session file as structured entries: decisions, dead ends, rules, key files, next step. The model never sees them, so they use no context. | New notes are merged in by code, not rewritten by the model. Earlier items are copied forward word for word, so nothing gets watered down. |
| **3** | **Build a fresh session** | When the window gets full, pi-graft compiles a new, much smaller session: a short brief, live reads of the important files, and your last few exchanges word for word. | The file reads are real tool calls run at that moment, so the assistant sees current contents and has no reason to check again. |
| **4** | **Switch over** | Pi moves onto the new session and tells the assistant to continue. If it was mid-task, it resumes at a clean turn boundary, never in the middle of a tool call. | You don't have to do anything. The old session stays on disk, linked to the new one. |

## What the assistant sees after the switch

| # | Part | Contents |
| :-: | --- | --- |
| 1 | **Brief** | Goal, what's done, what's in progress, settled decisions, **approaches that already failed (don't repeat)**, your rules, and the next step. |
| 2 | **Real file reads** | `git status`, the current diff, and up to 16 relevant files, read from disk at that moment. |
| 3 | **Hand-off** | "Context refreshed. Branch main (dirty). Next: run the refund tests." |
| 4 | **Your last few exchanges** | The most recent rounds, word for word, so tone and in-flight detail carry over exactly. |
| – | <sub>Hidden state marker</sub> | <sub>The full notes, so the next round of note-taking picks up where this one left off.</sub> |

> [!TIP]
> **The key idea:** the assistant isn't told what the files say. It sees itself reading them, with the real results. That's the difference between trusting a note and having just looked.

## Why it's better

<table>
<tr>
<td width="33%" valign="top"><b>Less re-checking</b><br>The assistant goes straight back to work. Experiments on the fork engine measured up to 85% less re-verification before the first real edit.</td>
<td width="33%" valign="top"><b>Cheap note-taking</b><br>Notes reuse the provider's cache of your conversation, so a checkpoint costs about one short turn.</td>
<td width="33%" valign="top"><b>No stale files</b><br>Files are re-read live when the new session is built. Old tool output is never replayed.</td>
</tr>
<tr>
<td valign="top"><b>Dead ends stay dead</b><br>Failed approaches are recorded and shown as "don't repeat", so the assistant doesn't go round in circles.</td>
<td valign="top"><b>Your rules stay rules</b><br>Only things <i>you</i> said count as hard constraints. Guesses the assistant made on its own are kept as softer notes.</td>
<td valign="top"><b>Return to earlier work</b><br>Say "back to the auth fix from this morning" and the next session re-reads those files and brings back what was concluded, marked "verify first".</td>
</tr>
<tr>
<td valign="top"><b>Sharper shrink</b><br>In a replay of a real session, the fork went from 65.6k to 14.6k tokens (78% smaller), built in under a second.</td>
<td valign="top"><b>Better <code>/compact</code> too</b><br>When Pi compacts anyway, pi-graft writes the summary from its notes: no extra model call, and nothing lost to paraphrase.</td>
<td valign="top"><b>Nothing deleted</b><br>Sessions are append-only. If anything goes wrong, the current session is left as it was.</td>
</tr>
</table>

### Side by side

| | Normal compaction | pi-graft |
| --- | --- | --- |
| **Memory of the past** | Prose summary, rewritten each time | ✅ Structured notes, merged by code |
| **File contents** | Described in the summary | ✅ Re-read from disk |
| **First thing after** | Re-open files to check | ✅ Continue the task |
| **Failed approaches** | Often lost | ✅ Listed as "don't repeat" |
| **Extra model cost** | A full summarizer call | ✅ One cached short turn (or none) |
| **Your instructions** | Paraphrased | ✅ Kept as hard constraints |

## When it runs

Automatic, with a manual override. Note-taking starts early and switching happens later, so fresh notes are usually already there when a switch is needed.

| Context usage (defaults) | Take notes | Switch to a fresh session |
| --- | :-: | :-: |
| Assistant finished a task | from **10%** | from **20%** |
| Assistant still working | from **45%** | from **70%** |
| You quit Pi | — | from **20%**: ready for `pi --continue` |

<sub>Built-in brakes: no switch right after a switch, no switch during a tool call, and a new session is only used if it's at least 15% smaller. Otherwise it's discarded and work carries on.</sub>

## Example: one session, start to finish

| Context | Who | What happens |
| --: | --- | --- |
| 3% | You | "Refund totals drift by a cent. Fix it, and never change the DB schema." |
| 12% | *pi-graft · notes* | After the first run: goal = fix refund drift; rule (from you) = never change the DB schema; key file = `billing.ts`. |
| 50% | Assistant | A long run: tries `toFixed(2)`, which breaks other tests, backs it out, switches to integer cents. |
| 58% | *pi-graft · notes* | Dead end = "`toFixed(2)` formatting"; decision = "integer cents". |
| **71%** | ***pi-graft · switch*** | Pauses at a turn boundary and builds a fresh session: brief, live file reads, last 4 exchanges. **Size drops to ~11%.** |
| 11% | Assistant | "Continue with the task." Goes straight to editing `refund.ts`, and doesn't retry `toFixed(2)`. |
| 22% | You | "Back to the auth token fix from this morning." The next fresh session re-reads `auth.ts` and recalls what was concluded. |
| 26% | You | Quit. A fresh session is waiting for `pi --continue` next time. |

## Get started

Requires Node `>=22.19` and Pi coding agent `^1.7.0`.

```bash
npm install pi-graft
```

```json
{ "extensions": ["pi-graft"] }
```

The defaults work out of the box. Optional commands:

| Command | Effect |
| --- | --- |
| `/splice [focus]` | Switch to a fresh session now, optionally with a focus note |
| `/splice --dry` | Preview how much smaller it would be, without switching |
| `/annotate` | Take notes now |
| `/graft` | Show the current notes: goal, next step, topics |

Tune thresholds in `~/.pi/agent/pi-graft.json`. Set `"compactTakeover": "native"` to keep Pi's own summarizer.

## FAQ

<details>
<summary><b>Does it delete my history?</b></summary>
<br>
No. Every fresh session is a new file linked to its parent. The original stays where it was.
</details>

<details>
<summary><b>What if something fails?</b></summary>
<br>
It fails safely: the current session is left untouched, half-built files are removed, and Pi's normal compaction is still available.
</details>

<details>
<summary><b>Will it interrupt the assistant mid-edit?</b></summary>
<br>
No. It waits for a turn boundary and never switches while a tool call is running. Then the assistant is told to continue.
</details>

<details>
<summary><b>Which models does it work with?</b></summary>
<br>
It uses whatever model your session uses and adapts the fresh session to that provider's format, including providers with signed thinking such as Claude and Gemini.
</details>

<details>
<summary><b>Can I turn parts off?</b></summary>
<br>
Yes. Note-taking and switching can each be turned off in config, or with <code>PI_GRAFT_EXTRACT_ENABLED</code> / <code>PI_GRAFT_SPLICE_ENABLED</code>.
</details>

<details>
<summary><b>How proven is it?</b></summary>
<br>
140 automated tests cover the logic. The size numbers above come from replaying one real session on an earlier version. Live cache-hit measurements on real providers are still in progress.
</details>

---

<sub>Full config, triggers, guards, `remember` plugin, debugging and live-Pi runbook: [docs/reference.md](docs/reference.md).</sub>
