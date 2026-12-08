# The orchestrator's judgement calls, T1-T82

Goal: two users asking for the same thing get the same kind of result and face the same decisions. This doc lists the calls the orchestrator made, and says which should become code, config or stay judgement. It changes nothing. Pick tasks from it.

## Totals

| Call | Count |
|---|---|
| `create_task` | 82 |
| `send_back` | 40 |
| `update_roadmap` | 29 |
| `add_owned_paths` | 16 |
| `drop_task` | 15 (12 recreated) |
| `prioritise` | 5 |
| `overrule` (the tool) | 0 |
| `ask_user` (the tool) | 0 |
| Chat replies that asked the user a question | 89 |

Send-backs by reason:

| Reason | Count | Tasks |
|---|---|---|
| Conflict with main, or a lost rebase | 15 | T6, T9, T14, T26, T27, T29, T34, T76 |
| Carry on after widening Owned paths | 15 | T30, T39, T41, T43, T44, T46, T48, T63, T70, T71, T73, T75, T81 |
| Ruling on scope or an acceptance criterion | 6 | T3, T12, T18, T44, T45, T54 |
| Fix a problem the orchestrator or a reviewer found | 3 | T51, T56, T63 |
| Failed CI check | 1 | T77 |

Drops by reason:

| Reason | Count | Tasks |
|---|---|---|
| Conflict with main or stale branch | 8 | T4, T6, T9, T14, T27, T34, T42, T51 |
| Waited on a dropped task | 2 | T10, T16 |
| No longer wanted (new design) | 2 | T52, T53 |
| Started from stale local main | 1 | T15 |
| Owned paths too narrow | 1 | T3 |
| Not a real bug | 1 | T20 |

## Patterns, ranked

Most valuable to turn into code or config first. Each rule is written so you can lift it into a task.

### 1. A failed CI check on a held PR

- **Count:** 10 PRs held on a failed check (T7, T23, T26, T27, T36, T46, T61, T64, T73, T77). One was sent back (T77). For others the user was asked, or told, to rerun it (T7, T46).
- **Verdict:** code and config.
- **Reason:** the same failure got a question, a rerun request or a send-back, depending on the moment.
- **Rule:** Ratchet reruns a failed required check once. If it fails again, it sends the task back to its worker with the failing output, without using up a send-back.
- **Setting:** `merge.checkRetries`, default `1`.

### 2. What is worth asking the user

- **Count:** 89 replies carried a question, many repeating open ones (the T14 and T16 question appeared 5 times on 7 Dec). The user objected to housekeeping questions in 8 messages (7 Dec 20:17 and 20:50, 8 Dec 07:53, 08:15 twice, 08:20, 08:35 twice).
- **Verdict:** code.
- **Reason:** the fix lives only in this repo's knowledge notes, so a new user gets the same questions again.
- **Rule:** the orchestrator prompt says: ask only about what the user will see or get. Decide recovery yourself (retry, send back, drop, ordering, flaky checks) and say what you did in a line.

### 3. Questions live in the chat, not in a thread

- **Count:** `ask_user` 0. All 89 question replies were chat text (T3, T9, T46).
- **Verdict:** code.
- **Reason:** `ask_user` only works on a task waiting at review, so other questions have no record, no single open list and get re-asked.
- **Rule:** `ask_user` works on any stopped task. It takes a question and lettered options, and shows once in that task's thread until answered.

### 4. Widening Owned paths for tests and docs

- **Count:** 7 of 16 widenings were for existing tests that checked old or broken behaviour (T43, T48, T70, T73, T75 twice, T81). 1 more added README.md as the new home for a doc (T46). After the tool existed, 3 tasks were refused a path: T44 and T45 were told to skip `docs/SPEC.md` because it was being removed, and T77 was held until main was fixed. Before it existed, T3 was dropped and T18 skipped its doc line.
- **Verdict:** config.
- **Reason:** the requests for tests were granted bar one (T77, see pattern 9), and each one cost a block, two tool calls and a new worker turn.
- **Rule:** a worker asking for a path that matches the list gets it at once, noted in the thread.
- **Setting:** `owned.autoWiden`, default `[test/**, README.md]`. Leave `docs/**` out: the doc requests were about a moved or removed file (pattern 5), and some were refused. Reviewers still check that no test was weakened.

### 5. Owned paths that point at a moved file

- **Count:** 5 widenings after `SPEC.md` moved or was removed (T39, T41, T43, T46, T63). The same block hit T44 and T45, which were told to skip the edit instead.
- **Verdict:** code.
- **Reason:** there's nothing to judge.
- **Rule:** when main renames a file, Ratchet updates the Owned paths of every open task to the new name.

### 6. Conflicts with main

- **Count:** 15 send-backs and 8 drops. T9 alone was sent back 6 times and then dropped.
- **Verdict:** code.
- **Reason:** T13, T17, T50, T59 and T62 fixed most of this, but T76 still needed a manual send-back after all of them.
- **Rule:** when a merge to main makes an open PR conflict, Ratchet rebases it and gives the worker the conflicts straight away, without a send-back or an approval first.

### 7. Waiving or changing an acceptance criterion

- **Count:** 6 (T3, T12, T18, T44, T45, T54).
- **Verdict:** code for the record, judgement for the choice.
- **Reason:** the waiver lived in a send-back note, so reviewers still asked for the skipped work (T45).
- **Rule:** a `waive` tool records the criterion and reason on the spec. Reviewers read it, and the held PR lists it.

### 8. What to do with an issue an agent found

- **Count:** about 20 fix tasks came from issues agents found (T13, T17, T18, T19, T21, T28, T32, T50, T59, T79, T80, T81).
- **Verdict:** config.
- **Reason:** "ask", "note it" and "build it" are all reasonable, and users differ. This user chose to build them.
- **Rule:** the orchestrator follows the setting for any issue outside the current task.
- **Setting:** `orchestrator.foundIssues: ask | roadmap | task`, default `roadmap`.

### 9. Main itself is broken

- **Count:** 2 episodes: a flaky worktree race (T79) and a test broken by #82 (T70, T75, T77 all blocked on it). The orchestrator first had two tasks fix the same test, then held the third.
- **Verdict:** code.
- **Reason:** every open task fails the same way, and who fixes it was improvised.
- **Rule:** when a check also fails on a clean main, Ratchet creates one fix task, puts it first in line and holds the others until it merges.

### 10. Advice on a held PR

- **Count:** 21 replies said "ready", "fine to merge" or "recommend approving"; 4 said "don't merge" (T12, T23, T51).
- **Verdict:** code for the facts, judgement for the recommendation.
- **Reason:** what the user reads before pressing `a` varied, and Ratchet's own reason was sometimes wrong (T4, T78).
- **Rule:** the held-PR message always lists the hold reasons, findings not yet re-reviewed, check state, waivers and what to try.

### 11. Drop and recreate

- **Count:** 12 recreations (T3 to T12; T4 to T14 to T29; T6 to T15 to T25; T9 to T46). 9 briefs pointed the new worker at the old branch (T12, T29, T48). T10 was blocked because it was dropped in parallel with the task it waited on.
- **Verdict:** code.
- **Reason:** copying the brief, paths, `after` and branch by hand is mechanical.
- **Rule:** a `recreate_task` tool drops a task and starts a copy from main that can read the old branch. Tasks waiting on the old one wait on the copy.

### 12. Merged work that never got a real check

- **Count:** found by reading logs: T78 merged with no review, its hold reason was false, and T51's and T56's send-backs never reached a worker. T81 and T59 fixed these. T84 covers the wording.
- **Verdict:** code.
- **Reason:** it was caught only because the orchestrator chose to read the log.
- **Rule:** the merge gate holds any PR with no reviewer verdict, and says so.

### 13. Running code that is behind main

- **Count:** at least 5 times the orchestrator worked out, from errors or logs, that old code was running (T9 and T14 on 7 Dec; T63 and PR #74 on 8 Dec).
- **Verdict:** code.
- **Reason:** it explains failures that otherwise look like new bugs. It matters most when Ratchet builds itself.
- **Rule:** `ratchet status` and the chat say when the running Ratchet or local main is behind, and by how many commits.

### 14. Keeping the roadmap

- **Count:** 29 whole-file updates, mostly moving tasks to Done or noting replacements (T14 to T29).
- **Verdict:** code for status, judgement for the plan.
- **Reason:** Ratchet already knows each task's status and PR.
- **Rule:** Ratchet marks tasks done, dropped or replaced in the roadmap. The orchestrator writes only the plan.

### 15. README.md in user-facing tasks

- **Count:** 21 of 82 tasks owned `README.md`; the habit started after the user's ruling on 8 Dec (T38, T55, T80). Before that, `SPEC.md` played the same role.
- **Verdict:** config.
- **Reason:** it's a house rule that today depends on the orchestrator remembering it.
- **Rule:** the listed docs are added to every task's Owned paths as Shared docs, and reviewers check them.
- **Setting:** `done.docs`, default `[README.md]`.

### 16. A reviewer's agent runs out of quota

- **Count:** 4 tasks stopped or lost proof (T31, T36, T46, T54).
- **Verdict:** config.
- **Reason:** the user had to edit `workflow.yaml` by hand and reload.
- **Rule:** on a usage limit, the reviewer's turn goes to the fallback, and the thread says so.
- **Setting:** `stages.review.fallback`, default none (block, as now).

### 17. A worker leaves scratch folders

- **Count:** 2 (T46, T76). Both asked the user to delete them by hand.
- **Verdict:** code.
- **Reason:** it's a chore with one answer.
- **Rule:** each worker gets a temp folder outside its worktree, and Ratchet deletes it after the task.

## Calls that should stay judgement

| Call | Count | Reason |
|---|---|---|
| Overruling reviewers | `overrule` 0. In chat the orchestrator disagreed with a reviewer on T4, and planned to on T12, then reversed. | Rare, and it needs reading the code. Code wrote "a reviewer was overruled" on 29 held tasks: 26 at the review cap, 2 after a send-back that followed a passed review (T75, T76) and 1 where the PR was opened despite reviewers or checks (T59). None used `overrule`. |
| Widening for a missed code file | 3 (T30, T44, T71), plus the engine file on T75 | Scope can grow, so someone should look. |
| Send-back notes that name a fix | 3 (T51, T56, T63) | Picking which finding matters is the orchestrator's job. |
| `prioritise` | 5 (T13, T17, T32, T79, T81), each a fix that was holding up other tasks | Pattern 9 takes the broken-main case. The rest is a call on cost. |
| `after` | 17 tasks (T10, T11, T65-T71, T80) | Needs knowing which task uses which code. |
| What goes in a brief | 82 briefs: paths, decisions already made, what to leave alone, old branch | This is planning. Paths and docs are covered by patterns 4, 11 and 15. |
| Digging into logs to diagnose | Stale main (T15), tests aborting a rebase (T32), T78 | Open-ended. Patterns 12 and 13 turn the repeat finds into checks. |

## Calls that relied on this user's setup

| What | Evidence | Another user would see |
|---|---|---|
| Reply shape: verdict first, "Questions" with Q1 and lettered options | Chat from 7 Dec 19:46. The prompt only asks for the answer first, then bullets. The orchestrator said on 8 Dec 14:46 that the user's private global instructions shape how it talks. | Whatever their agent's own instructions produce. Questions may be free text. |
| Not asking about housekeeping or implementation | Knowledge notes in `.ratchet/state/knowledge/`, made after complaints (T7, T27, T34) | Questions such as "Who re-runs the failed CI job?" (T7). |
| Fixing found issues without asking | The user's message on 7 Dec 20:50 | The orchestrator waits for agreement, as the prompt says. |
| Specs advancing on their own | `stages.spec.advance: auto`, set by the user after T29 and T32 stalled | Every task waits for them to approve its spec. |
| README.md kept in step | `AGENTS.md`, `done.criteria` and a knowledge note | No docs update unless their own rules ask for one. |
| Merge holds and review count | `maxReviews: 2`, `perRun: 3`, a long `protect` list. `perRun` was a hold reason on 20 tasks, and the only one on 4 (T34, T40, T66, T79). | Different PRs held, for different reasons. |
| Ratchet bugs fixed as tasks | T13, T50, T59, T81 were possible because this repo is Ratchet | The same bug with no way to fix it, only workarounds. |
| Accepting Claude-only proof | The user said they no longer use Codex (T46, T54) | Tasks stay blocked or held. |
| The agent's own permission checks | A permission check refused the orchestrator's drop (T14, 7 Dec 21:18) and a task plus roadmap update (8 Dec 08:43) | Refusals at other points, or none, depending on their agent and its mode. |

## Method

- **Read:** `.ratchet/state/log.jsonl` (tool calls, engine events, chat), each task's `task.json` and `brief.md`, the knowledge decision notes, `prompts/orchestrator.md`, `AGENTS.md`, `.ratchet/workflow.yaml`, `.ratchet/config.json` and `docs/ROADMAP.md`.
- **Counted:** tool calls are `tool_call` lines from the MCP listener before T83 was created (8 Dec 15:00). Each call also logs a result line, so a plain text search counts about double. Reasons were sorted by hand from each note.
- **Approximate:** the chat counts (questions, advice) are text matches over replies. "About 20" fix tasks and "at least 5" stale-code cases are hand estimates.
- **Ranked by:** how often the call recurs times how much it changes what the user sees or decides. The order is a judgement, not a formula.
- **Gaps:** all of T1-T82 have a task folder. `thread.jsonl`, `events.jsonl` and `review.json` weren't read task by task, as the log holds the same events. The history of `docs/ROADMAP.md` wasn't compared line by line. The untracked root `ROADMAP.md` was ignored. The user's private instructions weren't read, so their effect is inferred.
