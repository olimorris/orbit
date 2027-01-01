---
date: 2026-12-11
topics: ["orchestrator", "config", "merging"]
paths: ["src/config/autonomy.ts", "src/config/load.ts", "src/config/workflow.ts", "src/merge/gate.ts", "src/tasks/engine.ts", "src/tasks/moves.ts", "src/runtime.ts", "src/commands/config.ts", "src/tui/thread/recipient.ts", "prompts/orchestrator.md", "src/orchestrator/**"]
amends: [10, 22]
amended_by: [29, 31, 32, 34, 40, 46, 56, 58]
---
# Set how involved you are with one autonomy level

## Status

Changes two points of [0010](0010-give-each-task-a-thread.md): you can message a worker at hands-on, and the orchestrator sees a spec before it's approved when it may approve it.

## Context

Orbit is a factory. You're the owner. The orchestrator is the floor manager who knows every task. Owners differ in how involved they want to be. One wants to see each step and talk to whoever is building. Another wants to give the order and come back to finished work.

Today that choice is spread over many switches in two files: `stages.spec.advance`, `advance` on the other stages, the merge policy, `orchestrator.foundIssues`, `orchestrator.reviewNits` and `owned.autoWiden`. You have to know all of them to turn Orbit up or down. And no switch lets the orchestrator decide for you, or lets you talk to a worker.

## Decision

One setting, `autonomy: hands-on | balanced | hands-off`, says how involved you are. Autonomy is a sliding scale, and these are its three points. The default is `balanced`.

### Where it lives

`autonomy` is a top-level setting in `.orbit/config.json`. Your personal `~/.config/orbit/config.json` overrides it, as it does every setting there.

A value that isn't one of the three stops Orbit launching, and `orbit doctor` says which file holds it. Skipping a mistyped personal `hands-on` could leave you on the team's `hands-off`.

### What each level sets

The `merge.perRun` row was removed by [ADR 0046](0046-remove-the-merge-cap-per-run.md). The `owned.alsoEditable` row (here `owned.autoWiden`) was replaced by [ADR 0031](0031-let-workers-edit-the-existing-tests-their-change-breaks.md): every level holds the test globs.

| Switch | `hands-on` | `balanced` (default) | `hands-off` |
| --- | --- | --- | --- |
| `advance` on `spec` | `approve` | `approve` | `delegate` |
| `advance` on `report` and `build` | `approve` | `auto` | `auto` |
| `advance` on `review` | `auto` | `auto` | `auto` |
| `merge.maxRisk` | `none` | `none` | `low` |
| `merge.protect` | None | None | `[".github/**", ".orbit/**"]` |
| `merge.maxLines` | No limit | No limit | `400` |
| `merge.maxFiles` | No limit | No limit | `15` |
| `merge.cooldown` | `0` | `0` | `0` |
| `merge.required` | GitHub's required checks | GitHub's required checks | GitHub's required checks |
| `merge.withoutChecks` | `false` | `false` | `false` |
| `merge.withoutReview` | `false` | `false` | `false` |
| `merge.checkRetries` | `1` | `1` | `1` |
| `orchestrator.foundIssues` | `ask` | `roadmap` | `task` |
| `orchestrator.reviewNits` | `roadmap` | `roadmap` | `roadmap` |
| `owned.autoWiden` | None | None | `["test/**", "README.md"]` |

`balanced` is today's defaults, every one. A repo with no `autonomy` behaves as it does now.

Notes on the values:

- `review` stays `auto` at hands-on. The next stop is the held PR, so a second approval there would ask the same thing twice.
- `reviewNits` stays `roadmap` at hands-off. A task made from nits gets nits of its own, so `task` could feed itself.
- `delegate` is a new value of `advance`, allowed on `spec` only. The orchestrator may approve the spec for you. You can write it yourself at any level.

### A switch you set wins

The level only fills what you left unset. A switch written in `workflow.yaml` or `config.json` wins over the level, even a level set in your personal file. This holds key by key: writing `maxRisk` alone leaves the other merge keys to the level. A list you write replaces the level's list, and `[]` counts as written. A bad merge value still turns merging off.

`orbit init` writes `advance: approve` on the spec today. It will stop, so a new repo follows its level. A repo that already has the line keeps it until you delete it. `orbit doctor` prints each switch, its value and where it came from.

A change of level is read like the rest of the config, at start and reload. As 0022 says, a task keeps the `advance` it started with, and the merge policy is read as it is now. One rule is stricter: the orchestrator decides for you only while the current config also allows it. So turning the level down stops that for running tasks too.

### Hands-off: the orchestrator decides for you

A **delegated decision** is one the orchestrator makes where Orbit would otherwise have waited for you. It makes each one by calling a tool. Orbit never reads its words as a decision.

| Decision | Tool |
| --- | --- |
| Approve a spec | `approve_spec(id, reason)`, new |
| Send a draft back to the spec agent, such as to answer its question | `revise_spec(id, note, reason)`, new |
| Answer a stopped task | The moves it has now: `send_back`, `add_owned_paths`, `waive`, `overrule`, `drop_task` |

It gets no tool to merge, to open a PR you didn't get, to retry a task, to raise a budget, to approve a stage, to lift a halt or to change the config. It never merges a held PR.

#### A routine spec

When a delegated spec passes its checks, Orbit wakes the orchestrator with the draft. The spec is routine only when all of this holds.

Code checks these, and `approve_spec` is refused otherwise:

- The spec stage's `advance` is `delegate`, for the task and in the current config.
- You haven't written in the task's thread. Once you have, the spec is yours.
- No owned path overlaps `merge.protect`.

The orchestrator judges these:

- The spec does what the brief asks, and nothing more.
- It makes no new choice about what you'll see or get.
- It drops nothing you asked for.
- It does nothing hard to undo, such as deleting data, a migration, a new dependency, a breaking change to something others use, or anything about secrets, security or money.

~~A spec that isn't routine goes to you with `ask_user` or as the usual approval. When the orchestrator's turn ends and it has called neither spec tool, Orbit puts the spec in Needs you. A draft is never left with nobody.~~ Superseded by [0029](0029-approve-a-delegated-spec-the-orchestrator-leaves.md): a spec that isn't routine goes back with `revise_spec`, and a silent turn is approved by Orbit, unless an owned path is protected or you've written.

#### A routine task question

A **task question** is anything that stops a task past its spec: a block, reviewers who still want changes, checks that still fail, or a point a worker raises with `report_blocked`. It's routine when all of this holds:

- A move the orchestrator already has answers it.
- The answer stays inside the approved spec and the brief.
- It can be undone before the work merges.

Code keeps the limits it has now, such as two send-backs and the review cap. Anything else goes to you. When the orchestrator's turn ends and it has made no move, the message is yours.

Questions about the plan are never routine. What to build stays with you.

#### What always reaches you

At every level:

- A held PR, whatever held it. An overruled reviewer holds the PR, so every overrule ends with you.
- A plan question.
- A spec or stage whose `advance` is `approve`.
- A spec or task question that isn't routine.
- A block no move can clear: a spent budget, a usage limit, an outside error past its retries, a failed `worktreeSetup`, or no send-backs left. [ADR 0056](0056-wait-out-a-reviewers-usage-limit.md) changes this for a reviewer's usage limit: when its reset time is known, the task waits and retries by itself. [ADR 0058](0058-wait-out-a-workers-or-spec-agents-usage-limit.md) does the same for a worker's and a spec agent's.
- What stops the whole run: the run budget, a halt, a config that won't load.

#### How you see what was decided

Orbit's code writes a record for each delegated decision from the tool call:

- A line in the task's thread, starting `Decided for you`, with the decision and the orchestrator's reason. A send-back's reason is its note, so it's there once. For a spec, the approved draft is already in the thread above it.
- One short line in the chat, under `ORBIT`, with the task and what was done: `The orchestrator sent T96 back. A worker is starting.` It has no note, reason, criterion or paths, as a send-back's note can be dozens of lines.
- A `Decided for you` list in `orbit summary`.

You can still act on a delegated spec before the orchestrator does: `a` or `r` in its thread wins. After it, a reply in the thread or a drop changes course.

### Hands-on: you can talk to a worker

**Where you type.** In the task's thread, in the input you use now. While the task is at a `build` stage, your reply goes to that stage's worker, and the input says so. This covers a task being built and one stopped at build. In the spec stage your reply goes to the spec agent, and at other stages to the orchestrator, as now. An open question from the orchestrator is still answered to the orchestrator. The chat always reaches the orchestrator.

**How it reaches the worker.** Orbit's code sends your words as a prompt in the worker's session. No agent passes them on. Orbit saves the message first, so it survives a reload.

- A worker mid-turn gets it when the turn ends. Orbit sends one turn at a time (0012). If the worker had already handed in, that hand-in is set aside, and the worker hands in again after your message.
- A stopped task starts a worker turn. If the worker only answers you and changes nothing, no hand-in is owed and the message waiting on you stays open. If files changed, the worker hands in as usual.
- With no worker session left, such as after a restart, Orbit starts one with the task's usual prompt and your messages.

Your message uses none of the orchestrator's send-backs. It resets no round count. The checks after it, and their fix rounds, are the usual ones.

**What the others see.** The orchestrator gets your message word for word in its next "[Orbit updates]". It doesn't wake for it. Reviewers, later workers and the held PR's message get your messages too, so nobody judges the work without knowing what you asked. The thread holds your message and the worker's reply. That reply is only shown, never read as a result.

A message to a worker changes no acceptance criterion and no owned path. To change those, tell the orchestrator.

0006 banned this for two reasons: work would change behind the orchestrator's back, and the record would split. Here the orchestrator and reviewers get every message, and the thread records it.

### The guarantees hold

Every item in 0022's "What no lifecycle can turn off" holds at every level:

| Guarantee | Why it still holds |
| --- | --- |
| A stage passes only on code-run checks | A delegated approval comes after the checks pass. A message to a worker passes nothing |
| Stage agents hand in only through a tool | The worker still ends with `submit_build` or `report_blocked`. Its replies to you are never a result. The orchestrator decides through tools too |
| A worker edits only its owned paths. Every other stage is read-only | Your message widens nothing. The guard checks the worker's turn as always. Auto-widen is the switch it is today |
| Only Orbit's code commits, pushes and merges, through the merge gate | No new tool does any of them. A level only fills the merge policy's keys |
| ~~Nothing merges by itself without a reviewer's verdict~~ Superseded by [ADR 0032](0032-let-a-project-merge-without-review.md) | The gate's rules don't change. With no `review` stage, every PR is held, unless the project sets `merge.withoutReview` |
| Rounds, budgets and halt stop any stage | They apply to turns your message starts and to tasks the orchestrator approved |
| Every role runs on any supported agent | A message is a plain prompt, and the new tools are MCP tools |
| All state is in plain files | The level, your messages and each delegated decision are files |

### What interrupts you

**Now** means Orbit puts it in front of you: it joins Needs you, your terminal is told Orbit is waiting on you, and `orbit wait` returns. **Waits** means it's recorded where you'll find it when you look, with no signal.

| Event | `hands-on` | `balanced` | `hands-off` |
| --- | --- | --- | --- |
| A spec to approve | Now | Now | The orchestrator. Now if it isn't routine |
| A stage to approve | Now | Now | Now |
| A blocked task, reviewers who still want changes, or checks that still fail | Now | Now | The orchestrator. Now if it isn't routine |
| A block no move can clear | Now | Now | Now |
| The orchestrator's question about a task | Now | Now | Now |
| A plan question | Now | Now | Now |
| A held PR | Now | Now | Waits in Needs you |
| The run budget spent, a halt or a broken config | Now | Now | Now |
| A task done or merged | Waits | Waits | Waits |
| A delegated decision | - | Waits | Waits |

At hands-off, a held PR joins Needs you at once but raises no signal while other work runs. When nothing is left running, Orbit signals once for everything that waits, so `orbit wait` returns too. A delegated item isn't in Needs you while the orchestrator has it. A spec written `advance: delegate` at another level works as in the hands-off column.

Hooks run as they do now, whatever the level.

### Later: your own scale

Later, you may define your own scale in `workflow.yaml`. This ADR doesn't design it.

## Alternatives Considered

### Keep only the switches

- Pros: Nothing new to learn or build.
- Cons: Turning Orbit up or down means knowing every switch. No switch gives delegated decisions or a line to the worker.
- Rejected: How involved you are is one choice.

### The level overrides the switches

- Pros: The level always says what happens.
- Cons: It would silently ignore a team's merge policy.
- Rejected: What you wrote wins.

### Hands-off as `advance: auto` everywhere

- Pros: No new tools.
- Cons: Specs would go through with nobody reading them.
- Rejected: Hands-off means someone decides for you, not that nobody does.

### Let the orchestrator merge held PRs at hands-off

- Pros: Fewer waits.
- Cons: An agent would decide what the merge policy held back.
- Rejected: Merging stays with code (0011).

### Reach the worker through the orchestrator

- Pros: One route for everything you say.
- Cons: It costs a turn and rewords you. A hands-on owner wants to speak to whoever is building.
- Rejected: Orbit's code carries your words as they are.

### The team's file alone sets the level

- Pros: Nobody's personal choice changes what merges into a shared repo.
- Cons: How involved you are is personal, and every other setting there can be overridden.
- Rejected: A team that wants every PR held writes `maxRisk: none`, which wins.

## Consequences

- Easier: one line turns Orbit up or down.
- Easier: at hands-off, a run no longer stops on a spec nobody needed to read.
- Easier: at hands-on, a small nudge goes straight to the worker.
- Harder: what Orbit does now depends on the level and the switches together. `orbit doctor` is how you tell.
- Harder: at hands-off, one person's personal file can turn auto-merge on for a repo whose team wrote no merge policy.
- Harder: at hands-off, the orchestrator may approve a spec built from its own brief. Reviewers, checks and the merge policy are what's left between that and `main`.
- Harder: at hands-off, found issues become tasks. Budgets are the limit.
- Harder: at hands-on, a worker can be asked for something its spec doesn't say. Reviewers see the message, but the spec isn't the whole story.
- The guarantees in 0022 don't change. "You never talk to a worker" holds except at hands-on. "Only the user approves a spec" holds except where `advance` is `delegate`.
- Until the build tasks ship, `autonomy` does nothing and Orbit behaves as at `balanced`.

## Build tasks

1. **Resolve the level.** Read `autonomy` from both `config.json` files, refuse a bad value, and fill every unset switch from the level. Accept `advance: delegate` on `spec`. Touches `src/config/`, `src/merge/gate.ts`. Depends on: nothing.
2. **Show where each switch came from.** `orbit doctor` prints the level and each switch's value and source, and `orbit init` stops writing `advance: approve`. Touches `src/commands/doctor.ts`, `init.ts`. Depends on: 1.
3. **Delegate specs.** Add `approve_spec` and `revise_spec` with their code checks, and hand a spec to you when the orchestrator makes no call. Touches `src/mcp/`, `src/tasks/engine.ts`, `moves.ts`, `src/runtime.ts`, `prompts/orchestrator.md`. Depends on: 1.
4. **Record delegated decisions.** Write `Decided for you` to the thread and summary, and a short line to the chat, for spec tools and for moves on a task question. Touches `src/tasks/engine.ts`, `thread.ts`, `src/commands/summary.ts`. Depends on: 3.
5. **Interrupt or wait.** Signal by the table above, and give the orchestrator a stopped task first at hands-off. Touches `src/tasks/moves.ts`, `src/runtime.ts`, `src/tui/`, `src/commands/`. Depends on: 3.
6. **Route replies to the worker.** At hands-on, save and send your reply in the worker's session, and give it to the orchestrator, reviewers and the held PR. Touches `src/tasks/engine.ts`, `live.ts`, `store.ts`, `src/runtime.ts`, `prompts/`. Depends on: 1.
7. **Show who a reply goes to.** The thread's input names the worker, and the thread shows its answers. Touches `src/tui/`, `docs/design-system.md`. Depends on: 6.
8. **Test and document it.** Run each level end to end with a live agent, and describe `autonomy` where users read about it. Touches `README.md`, `docs/architecture.md`, `docs/GLOSSARY.md`, `AGENTS.md`. Depends on: 2, 4, 5, 7.
