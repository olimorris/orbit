# Autonomy

| Level | What it does for you |
| --- | --- |
| `hands-on` | You approve each spec, report and build. The orchestrator asks you about issues found along the way. You can message a worker while it builds |
| `balanced` (default) | You approve each spec and merge every PR. Issues found along the way go to the roadmap |
| `hands-off` | The orchestrator approves routine specs and answers routine task questions, and records what it decided. Low-risk PRs that pass the merge policy merge by themselves. Found issues become tasks |

At every level, merging stays with code. The orchestrator never merges a held PR.

At every level, Orbit also wakes the orchestrator once when the run goes idle: a task has ended or stopped, nothing is running and nothing queued can start. The orchestrator starts the work you've agreed that's left, with the level's usual approvals. If there's none, it tells you the run is finished and asks what's next. It doesn't start roadmap items you haven't agreed. While the run is halted or `budget.run` is spent, the wake-up waits until you lift the halt, or raise or reset the budget. A task that ends while others run wakes nobody.

`autonomy` says how involved you are. It fills every switch below that you left unset:

| Switch | `hands-on` | `balanced` (default) | `hands-off` |
| --- | --- | --- | --- |
| `advance` on `spec` | `approve` | `approve` | `delegate` |
| `advance` on `report` and `build` stages, research and design included | `approve` | `auto` | `auto` |
| `advance` on `review` | `auto` | `auto` | `auto` |
| `merge.maxRisk` | `none` | `none` | `low` |
| `merge.protect` | None | None | `[".github/**", ".orbit/**"]` |
| `merge.maxLines` | No limit | No limit | `400` |
| `merge.maxFiles` | No limit | No limit | `15` |
| `orchestrator.foundIssues` | `ask` | `roadmap` | `task` |
| `orchestrator.reviewNits` | `roadmap` | `roadmap` | `roadmap` |
| `owned.alsoEditable` | The test globs | The test globs | The test globs and `README.md` |

The other merge keys are the same at every level. The test globs are `test/**`, `tests/**`, `spec/**`, `specs/**`, `**/__tests__/**`, `**/*.test.*`, `**/*.spec.*`, `**/*_test.*`, `**/*_spec.*` and `**/test_*.*`.

A switch you write in `workflow.yaml` or `config.json` wins over the level, even a level set in your personal file. This holds key by key: writing `maxRisk` alone leaves the other merge keys to the level. A list you write replaces the level's list, `[]` included.

To turn off a size limit the level sets, write `maxLines: none` or `maxFiles: none`. A file whose lines can't be counted, such as an image, holds a PR only when there's a line limit. Here `none` means no limit, but `maxRisk: none` means nothing merges by itself. See [Merge policy](merging.md#merge-policy).

`delegate` lets the orchestrator approve a spec for you, or send it back to the spec agent. You can write it on `stages.spec.advance` at any level. It can't approve once you've asked to review the spec or written in the task's thread, when an owned path is protected by `merge.protect`, or when the current config no longer says `delegate`. Then the spec comes to you. If its turn ends with neither `approve_spec` nor `revise_spec`, Orbit approves the spec for you and writes `Approved for you: the orchestrator didn't decide` in the thread (a protected path or a message from you still sends it to you).

A **delegated decision** is one the orchestrator makes through a tool where Orbit would otherwise have waited for you: `approve_spec`, `revise_spec`, or a move on a stopped task. Each one shows as a `Decided for you` line with the orchestrator's reason, in the task's thread, in the chat and in `orbit summary`. Orbit writes it from the tool call, never from the orchestrator's words.

You can ask the orchestrator in the chat to review one task's spec, such as "I want to review the spec for T3". That spec waits for you as with `approve`, even when `advance` is `auto` or `delegate`. The config and every other task stay as they are.

A value that isn't one of the three, in either file, stops Orbit launching, and `orbit doctor` says which file holds it. `orbit config --verbose` shows the level you're on, and each switch it sets with where the value came from. [ADR 0024](../adr/0024-set-how-involved-you-are-with-one-autonomy-level.md) has the reasons for the levels.

## What interrupts you

When something needs you, Orbit puts it in Needs you, tells your terminal that Orbit is waiting on you and lets `orbit wait` return. The TUI also sends a [terminal notification](tui.md#notifications). At `hands-on` and `balanced`, everything that needs you does that.

At `hands-off` two things change:

- **A stopped task goes to the orchestrator first.** That's a blocked task, reviewers who still want changes or checks that still fail. The orchestrator is told it decides this one for you, if it's routine: it has a move that answers it, the answer stays inside the approved spec and brief, and you can undo it before merge. If it isn't routine, it asks you. If its turn ends and the task is still stopped where it was, the task comes to you then. While the orchestrator has the task, it's not in Needs you.
- **A held PR waits.** It's in Needs you at once, but sends no signal while other work runs. Once nothing is left running (no task being worked and the orchestrator idle), Orbit signals once for everything that waits, and `orbit wait` returns.

These come to you at once at every level:

- A block no move can clear: a spent task budget, a usage limit with no reset time Orbit can read or in a research or design stage, an outside error past its retries, a failed `worktreeSetup` or no send-backs left.
- The orchestrator's question, or a plan question.
- A stage you approve, or a spec that reaches you.
- A warning that your uncommitted edits were [left in a git stash](merging.md#your-local-branch-after-a-merge) after a merge.
- A spent run budget, a halt or a broken config.

[Hooks](checks-and-hooks.md#hooks) run the same at any level.

## Reviewing one task's spec

Specs can go straight to build (`advance: auto`) or to the orchestrator first (`advance: delegate`). To review one yourself, tell the orchestrator in the chat, such as "I want to review the spec". Say it when you ask for the task, or any time before its spec moves on.

That spec then waits in the task's thread for you to approve, reject or reply. This beats `auto` and `delegate`, and a revised spec waits for you too. Other tasks carry on as your config says. Once a task is past its spec, it's too late to ask.

## Issues found along the way

`orchestrator.foundIssues` sets what the orchestrator does when an agent reports an issue outside its task. Unset, the [autonomy](autonomy.md) level sets it: `roadmap` at `balanced`. Any other value counts as `roadmap`.

- `ask`: it asks you in a plan question, in the chat, whether to add the issue to the roadmap or make it a task. It does neither until you answer.
- `roadmap`: it adds the issue to the roadmap with `update_roadmap` and tells you in a line. It creates no task.
- `task`: it creates a fix task with `create_task` and tells you in a line.

## Review nits

`orchestrator.reviewNits` sets what the orchestrator does with a reviewer's findings that don't block the merge, like nits on a passed review or leftovers on a held PR. The default is `roadmap`. Any other value counts as `roadmap`.

- `ignore`: it leaves them alone. They don't go to the roadmap, a task or a send-back.
- `roadmap`: it adds them to the roadmap with `update_roadmap` and tells you in a line. It creates no task and doesn't send the work back for them.
- `task`: it creates a follow-up task with `create_task` and tells you in a line. It doesn't add them to a send-back.
