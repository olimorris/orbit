# Autonomy

`autonomy` sets how often Orbit comes to you. Pick one of three levels:

| Level | What you do |
| --- | --- |
| `hands-on` | Approve every spec, report and build, and merge every PR. You can also [message a worker](tasks-and-threads.md#messaging-a-worker) while it builds |
| `balanced` (default) | Approve every spec and merge every PR |
| `hands-off` | Answer what isn't routine, and merge the PRs that Orbit won't. The orchestrator approves routine specs and deals with routine stops. Low-risk PRs that pass the [merge policy](merging.md#merge-policy) merge by themselves |

```json
{ "autonomy": "hands-off" }
```

It goes in either [`config.json`](configuration.md#settings), and your personal file wins. Any other value stops Orbit launching, and `orbit doctor` says which file holds it.

At every level, only Orbit's code merges. The orchestrator can't merge a PR that's held for you.

## What each level sets

A level fills in every switch below that you left unset:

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

The test globs are `test/**`, `tests/**`, `spec/**`, `specs/**`, `**/__tests__/**`, `**/*.test.*`, `**/*.spec.*`, `**/*_test.*`, `**/*_spec.*` and `**/test_*.*`.

A switch you write in `workflow.yaml` or `config.json` wins over the level, one key at a time. Writing `maxRisk` alone leaves the other merge keys to the level. A list you write replaces the level's list, and `[]` empties it. [Merge policy](merging.md#merge-policy) says how to turn a size limit off.

`orbit config --verbose` shows your level, each switch and where its value came from. [ADR 0024](../adr/0024-set-how-involved-you-are-with-one-autonomy-level.md) has the reasons for the levels.

## When the orchestrator decides for you

With `advance: delegate`, the orchestrator reads each spec first. It approves the spec or sends it back to the spec agent. If it does neither, Orbit approves the spec for you. You can set `delegate` on `stages.spec.advance` at any level.

The spec is in Needs you while the orchestrator reads it, so you can answer first. It's yours alone to approve when:

- you asked to review it, or wrote in the task's thread
- the task owns a path in `merge.protect`
- the orchestrator's turn failed
- the config no longer says `delegate`

At `hands-off`, a stopped task goes to the orchestrator first too. That's a blocked task, reviewers who still want changes or checks that still fail. It deals with a routine one and asks you about the rest. If it does neither, the task comes to you. Until then it isn't in Needs you.

Each decision is one short line in the chat, such as `The orchestrator sent T96 back. A worker is starting.` The task's thread and `orbit summary` have it in full under `Decided for you`, with the reason. A [quiet thread](tasks-and-threads.md) hides that line, so it doesn't show why a task went back. Press `f` to see it.

## What interrupts you

When something needs you, it joins Needs you and the TUI sends a [terminal notification](tui.md#notifications). Orbit also sets your terminal's status to waiting on you, and `orbit wait` returns.

For these two, the notification still goes at once. The terminal's waiting status and `orbit wait` hold back until no task is being worked and the orchestrator is idle:

- a held PR at `hands-off`
- a task waiting for a [usage limit](agents.md) to reset, at any level

These come straight to you, even at `hands-off`:

- a stage you approve
- a question from the orchestrator
- a task blocked at spec
- whether to [turn the sandbox off](agents.md#turn-it-off-for-a-repo) for this repo's workers
- a block the orchestrator can't clear: a spent task budget, a usage limit Orbit can't wait out, a network, agent or GitHub error that outlasts its retries, a failed `worktreeSetup` or no send-backs left
- edits of yours [left in a git stash](merging.md#your-local-branch-after-a-merge) after a merge

A halt or a spent run budget shows in the header, not in Needs you.

When everything has ended or stopped, Orbit wakes the orchestrator once, at every level. It starts any work you've already agreed, or tells you the run is finished and asks what's next. While the run is halted or its budget is spent, that waits.

## Reviewing one task's spec

To see one spec before it's built, tell the orchestrator, such as "I want to review the spec for T3". Say it when you ask for the task, or any time before its spec moves on.

That spec, and any revision of it, waits for you whatever `advance` says. Other tasks carry on as your config says.

## Issues found along the way

A worker can come across a real problem outside its task, in a file it doesn't own. It lists the file and what goes wrong when it hands in its build, and doesn't fix it. You see the list under the build summary [in the task's thread](tasks-and-threads.md#reading-a-thread).

The orchestrator hears of each issue once, with the task's next news: when it stops, its PR is held, or it merges, finishes or is dropped. An issue never wakes it by itself.

`orchestrator.foundIssues` sets what the orchestrator does with it:

- `ask`: asks you in the chat whether to put it on the roadmap or make it a task
- `roadmap`: adds it to the roadmap and tells you
- `task`: creates a task to fix it and tells you

It covers a [check that flakes twice](checks-and-hooks.md#checks-that-flake) too.

Any other value counts as `roadmap`.

## Review nits

`orchestrator.reviewNits` does the same for review findings that don't block the merge, such as nits on a passed review:

- `ignore`: leaves them alone
- `roadmap`: adds them to the roadmap and tells you
- `task`: creates a follow-up task and tells you

Any other value counts as `roadmap`. None of the three sends the work back.
