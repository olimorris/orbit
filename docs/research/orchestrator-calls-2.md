# The orchestrator's judgement calls, T84-T141

This repeats [the T1-T82 study](orchestrator-calls.md) now that its 17 patterns are built. It lists the calls the orchestrator made since, and says which should become code, config or stay judgement. It changes nothing. Pick tasks from it.

## Totals

| Call | Worked | Refused by Ratchet | T1-T82 |
|---|---|---|---|
| `create_task` | 53 | 0 | 82 |
| `send_back` | 26 | 8 | 40 |
| `update_roadmap` | 26 | 0 | 29 |
| `prioritise` | 14 | 0 | 5 |
| `recreate_task` (new) | 5 | 0 | - |
| `add_owned_paths` | 4 | 3 | 16 |
| `drop_task` | 4 | 0 | 15 |
| `ask_user` | 3 | 0 | 0 |
| `overrule` | 0 | 1 | 0 |
| `waive` (new) | 0 | 0 | - |
| Chat replies that asked a question | at least 33 | - | 89 |

10 more chat replies only pointed back to a question still open.

Ratchet now makes some calls itself. It reran a failed CI check 15 times (8 then passed), sent a task back for one 6 times and widened owned paths 9 times.

Send-backs that worked, by reason:

| Reason | Count | Tasks |
|---|---|---|
| Run the checks again, no code change: slow, flaky or slept tests, or a bug on main | 8 | T103 (2), T106, T112, T135 (2), T140, T141 |
| Stale branch or conflict with main: the note asked the worker to rebase or resolve | 8 | T102 (2), T103, T106, T108, T109, T111, T112 |
| Something outside the task stopped it: Ratchet closed, agent error, GitHub error | 5 | T108, T126, T134, T138, T141 |
| Carry on after widening owned paths | 3 | T90, T93, T113 |
| Fix a flaky test that failed CI | 1 | T91 |
| Fix reviewer findings | 1 | T102 |

Drops, `drop_task` and `recreate_task` together:

| Reason | Count | Tasks |
|---|---|---|
| Conflict with a refactored main (recreated) | 3 | T102, T109, T111 |
| Spec cut off when Ratchet's own merge moved main (recreated, fixed by T134) | 2 | T127, T132 |
| Started from an old branch (fixed by T120) | 1 | T117 |
| GitHub refused its PR twice | 1 | T126 |
| Already done in another PR | 1 | T114 |
| Not a real bug: the Mac slept | 1 | T136 |

## Patterns, ranked

Most valuable first. Each rule is written so you can lift it into a task.

### 1. A task's branch is behind main

T83's pattern 6 (T97) fell short.

- **Count:** 8 send-backs asked for a rebase or conflict fix (T102 twice, T103, T106, T108, T109, T111, T112). 3 tasks were then rebuilt from main (T102, T109, T111).
- **Verdict:** code.
- **Reason:** a worker can't rebase, and a send-back at build doesn't either. T97 only rebases a held PR after Ratchet's own merge. It missed a conflict found while T102 was working at merge (10 Dec 10:14), and merges made outside Ratchet (#131-#139) that left T102, T109 and T111 conflicting.
- **Rule:** on a send-back or retry, Ratchet first rebases the task's branch onto the current base and gives the worker any conflicts. It also checks held PRs for conflicts when the base moves for any reason, not only after its own merge.

### 2. Checks fail for a reason that isn't the task's

T83's pattern 9 (T101) fell short.

- **Count:** 8 send-backs only to run the checks again (T103 twice, T106, T112, T135 twice, T140, T141). A bug on main failed the local checks of T102, T103, T106, T108 and T112. The orchestrator called it flaky, then made T113 by hand.
- **Verdict:** code and config.
- **Reason:** T95 reruns only the PR's CI checks. T101 only fires for a check that fails on the PR and on main. A failure in the task's own `done.checks` goes straight to a fix round, so the worker is told to fix code that isn't broken. Each rerun used one of two send-backs.
- **Rule:** Ratchet reruns a failed `done.checks` command before it counts a fix round. If it still fails, Ratchet runs it on a clean base. If it fails there too, that's T101's one fix task. The update to the orchestrator names the failing tests and which of these happened.
- **Setting:** `done.checkRetries`, default `1`.

### 3. "Checks still fail" offers no rerun

- **Count:** all 3 `ask_user` calls were this stop (T135, T140, T141). The user pressed `open PR anyway` 3 times (T103, T134, T140). T134 and T140 had no reviewer verdict, and T134 merged that way.
- **Verdict:** code.
- **Reason:** the stop offers only `open PR anyway` and `stop`. "Run them again" is the usual answer, and the only way to get it is a send-back, which runs out. The orchestrator offered "merge" on T135, which it couldn't do. On T140 the user asked why `a)` couldn't be pressed.
- **Rule:** the "checks still fail" stop has a third choice, `run checks again`. It reruns the checks with no worker turn and no send-back, then goes on to review. The orchestrator then has nothing to ask.

### 4. Something outside the task stops it

- **Count:** 14 blocks: Ratchet closed (T102, T103, T108, T130, T133, T134), the API was unreachable (T130, T131, T133, T134), the agent failed with "Internal error" (T141), GitHub refused the PR or push (T126 twice, T138). They took 5 send-backs (T108, T126, T134, T138, T141) and 8 retries by the user. T126 was then rebuilt.
- **Verdict:** code.
- **Reason:** there's nothing to judge. The answer was always "try again".
- **Rule:** after a restart, Ratchet carries on the tasks it was running. A network, agent or GitHub error is retried a few times, with a wait between, before the task blocks. Neither uses a send-back.

### 5. Moves Ratchet refuses

- **Count:** 12 refused calls (T87, T88 twice, T102, T104, T108, T113, T127, T130, T133, T140 twice). 2 were at the send-back cap (T102, T108). 3 were `add_owned_paths` on a task that wasn't blocked (T88, T104, T140), and T104 and T140 each led to a new one-line task (T112, T146).
- **Verdict:** code.
- **Reason:** the orchestrator guesses which moves a task allows and how many send-backs are left. Ratchet knows both.
- **Rule:** every "[Ratchet updates]" line and `list_tasks` row says which moves the task allows now and how many send-backs are left. `add_owned_paths` also works on a task waiting on the user.

### 6. A roadmap line for every new task

- **Count:** 20 of the 21 `update_roadmap` calls after T99 came right after a task was created or recreated (T112 to T141).
- **Verdict:** code.
- **Reason:** T99 moved status into Ratchet. Adding the line is still a whole-file rewrite by the orchestrator.
- **Rule:** `create_task` and `recreate_task` add or update the task's line in the roadmap, from its title and a one-line summary. The orchestrator calls `update_roadmap` only to change the plan.

### 7. Questions that aren't about a task get repeated

T83's pattern 3 (T102, rebuilt as T116) fell short.

- **Count:** 10 replies only pointed back to open questions (in updates about T102, T109-T112, T115, T137, T140 and T141). The T124 review question was asked 3 times in 11 minutes. The questions behind T143 and T144 were still being repeated 10 hours after the first was asked.
- **Verdict:** code.
- **Reason:** `ask_user` needs a task. Plan questions live only in the chat, so the orchestrator repeats them to keep them alive.
- **Rule:** `ask_user` works with no task. The question shows once in Needs you until answered, with letters you can press (this is already in the backlog).

### 8. Nits from a passing or held review

- **Count:** about 10, handled three ways. New tasks (T92, T93, T115, T138), a note in the backlog (T90, T91, T120, T121) and extra items in a send-back (T91, T93).
- **Verdict:** config.
- **Reason:** `orchestrator.foundIssues` covers issues outside a task. It says nothing about a reviewer's leftovers inside one, and users differ.
- **Rule:** the orchestrator follows the setting for findings that don't block the merge.
- **Setting:** `orchestrator.reviewNits: ignore | roadmap | task`, default `roadmap`.

### 9. Reviewers don't know about widened paths

- **Count:** 1 (T113). Opus asked for changes because two test files were outside the spec. The orchestrator had added them. Its `overrule` was then refused.
- **Verdict:** code.
- **Reason:** `add_owned_paths` changes the task, not the spec the reviewers read. Waivers already reach them (T105).
- **Rule:** the review prompt lists paths added after the spec, with the reason for each.

### 10. Advice on a held PR

T83's pattern 10 (T111, rebuilt as T119) fell short in a small way.

- **Count:** in sessions started after T119 merged, the orchestrator still restated why T124 and T137 were held. Earlier, T103 had a commit no reviewer saw, and the orchestrator made T114 for fixes already in it.
- **Verdict:** code.
- **Reason:** "don't restate" is only a prompt rule. The held message lists findings not re-reviewed, but not commits made after the last review.
- **Rule:** the held message lists commits made after the last review. The update to the orchestrator says only that the PR is held and asks for a one-line recommendation.

### 11. Prompt and tool changes wait for a new session

- **Count:** T96 merged at 9 Dec 15:52, during a session started at 15:50. It then asked "should I queue a task to fix this flaky test?" in 5 replies (about T97-T101). After T98 merged, it said it didn't have `recreate_task` yet.
- **Verdict:** code.
- **Reason:** a reload keeps the old session and its old prompt. A fix can be merged and not working, with nothing to say so.
- **Rule:** when a reload changes the orchestrator's prompt or tools, Ratchet says the session is out of date and offers a fresh one.

### 12. A fresh copy that needs one change

T83's pattern 11 (T98) fell short for 2 tasks.

- **Count:** 2 drop-and-create by hand (T117, T126), because `recreate_task` copies `after` and the title. 5 other rebuilds used it.
- **Verdict:** code.
- **Reason:** the copy is mechanical even when one field changes. T117's cause is fixed (T120), T126's isn't.
- **Rule:** `recreate_task` takes an optional new title and `after`.

## Calls that should stay judgement

| Call | Count | Reason |
|---|---|---|
| Overruling reviewers | 0 (1 refused, T113) | Rare, and it needs reading the code. |
| Fixing named review findings | 1 send-back (T102), plus the follow-up T93 | Picking which finding matters is the orchestrator's job. |
| Widening for a missed code or doc file | T93, T102, T140 | Scope can grow, so someone should look. Test files stopped needing this once T103 merged. |
| `prioritise` | 14: 6 to order a wave (T95-T100), 5 fixes holding up others (T93, T113, T120, T134, T135), 3 others (T111, T117, T119) | A call on cost. |
| `after` | 11 tasks (T86-T91, T101, T111, T112, T114, T130) | Needs knowing which task uses which code. |
| Splitting a plan and pushing back | The TUI redesign (T85-T91), the MCP switch (T121) | This is planning. |
| What goes in a brief | 53 briefs | Same. |
| Finding a root cause | Supervisor PID (T113), long temp path (T135), the Mac sleeping (T136, T140, T141) | Open-ended. Patterns 2 and 4 take the repeats. |
| When to wait | T106, T108 and T112 held back until T113 merged. T90 left a test for T91 to fix. | Depends on what else is running. |
| Recommending merge or not | Holds where reviewers still wanted changes (T86, T102, T113, T124) or nobody reviewed (T134) | The hold is code. The advice is a reading of the diff. |

## Calls that relied on this user's setup

| What | Evidence | Another user would see |
|---|---|---|
| Reply shape: verdict first, "Questions" with Q1 and lettered options | Chat throughout (T85, T121, T141) | Whatever their agent's own instructions produce. |
| Issues become tasks | `foundIssues: task` (T113, T115, T120, T134, T135) | A roadmap line, the default. |
| Tests and README widen by themselves | `owned.autoWiden` (T120-T123) | A block and two calls each time, as the default is empty. |
| Specs advance on their own | `stages.spec.advance: auto` | Every task waits for them to approve its spec. |
| Most holds | `merge.protect` was a hold reason on 23 of 36 held tasks (T93, T137) | Far fewer held PRs, or different ones. |
| One Opus reviewer, up to three reviews | The user's change on 10 Dec (T124) | Their own review set-up. |
| Ratchet bugs fixed as tasks | T113, T120, T134, T135, possible because this repo is Ratchet | The same bug with only workarounds. |
| A Mac that sleeps overnight | T136, T140, T141. T143 is queued to keep it awake. | No sleep failures, or the same ones on laptops. |
| A to-do list in another app, read over MCP | T139-T141 came from the user's Bear notes | They'd paste the list into the chat. |
| The agent's own permission checks | It refused to kill stuck test runs (T130, T134), so the user did it | Refusals at other points, or none. |

## T83 patterns left out

| T83 pattern | Covered by |
|---|---|
| 1. A failed CI check on a held PR | T95 |
| 2. What is worth asking the user | T96 (see pattern 11) |
| 4. Widening owned paths for tests and docs | T103 |
| 5. Owned paths that point at a moved file | T104, T112 |
| 7. Waiving an acceptance criterion | T105 |
| 8. What to do with an issue an agent found | T106 |
| 12. Merged work that never got a real check | T107 |
| 13. Running code that is behind main | T108 |
| 14. Keeping the roadmap's status | T99 (new lines are pattern 6) |
| 15. README.md in user-facing tasks | T109, rebuilt as T118 |
| 16. A reviewer's agent runs out of quota | T110, T115 |
| 17. A worker leaves scratch folders | T100, T135, T138 |

Patterns 3, 6, 9, 10 and 11 recur above, as 7, 1, 2, 10 and 12. Also built since, and left out: starting from main once `after` tasks merge (T120), and not blocking a spec when Ratchet's own merge moves main (T134).

## Method

- **Read:** `.ratchet/state/log.jsonl` (tool calls, their results, engine events, chat, key presses), each task's `task.json`, the briefs of the determinism and fix tasks, the T97 spec, the knowledge decision notes and a few findings, `prompts/orchestrator.md`, `.ratchet/workflow.yaml`, `.ratchet/config.json` and the main checkout's `docs/ROADMAP.md`. Where a rule depends on how Ratchet works now, the code in `src/` was checked.
- **Counted:** tool calls are `tool_call` lines from the MCP listener, from T84's creation (8 Dec 15:02) to T142's (11 Dec 08:56). A call followed by an error line counts as refused. T83's counts didn't separate these. Reasons were sorted by hand from each note. 58 task IDs in the range are the 53 created plus 5 recreated.
- **Approximate:** question counts are text matches over replies. The log cuts long replies short, so some questions are missed. The list of nits (pattern 8) is hand picked. "8 then passed" means no send-back followed a rerun.
- **Ranked by:** how often it recurs times how much it changes what the user sees or decides. The order is a judgement, not a formula.
- **Gaps:** `thread.jsonl`, `events.jsonl` and `review.json` weren't read task by task. Most specs, GitHub PRs and CI logs weren't read. The roadmap's history wasn't compared. The user's private instructions weren't used as a source. No fix here was tried or tested. T140 and T141 were still open when the window closed.
