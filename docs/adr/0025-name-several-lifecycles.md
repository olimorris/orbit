---
date: 2026-12-11
topics: ["lifecycle", "config"]
paths: ["src/config/lifecycle.ts", "src/config/workflow-reading.ts", "src/config/workflow.ts", "src/tasks/engine.ts", "src/tasks/store.ts", "src/mcp/server.ts", "src/merge/stage.ts", "src/commands/init.ts", "src/tui/stages.ts"]
amends: [22]
amended_by: [46]
---
# Name several lifecycles, and give each task one

## Context

0022 lets you write one lifecycle for a repo. But work differs inside one repo. A bug fix wants a quick spec, one reviewer and maybe an auto-merge. A big feature wants a design stage, more reviewers and your approval. One lifecycle makes every task pay for the heaviest one, or lets the heaviest one through on the lightest rules.

The user has decided that a repo can define several named lifecycles, and each task picks one.

## Decision

You can write several lifecycles under `lifecycles:`, each with a name. A task runs exactly one. Everything 0022 says about a lifecycle holds for each of them.

### What you write

```yaml
done:
  checks: [bun run test, bun run typecheck]

defaultLifecycle: feature

lifecycles:
  feature:
    when: New behaviour, or a change that needs a design.
    stages:
      - kind: spec
        advance: approve
      - name: design
        kind: report
        model: opus
      - kind: build
      - kind: review
        reviewers:
          - { agent: claude, model: opus }
          - { agent: codex }
      - kind: merge             # you merge every PR

  bugfix:
    when: A fix for something that's broken, with no new behaviour.
    stages:
      - kind: spec
        advance: auto
      - kind: build
        checks: [bun run test:regression]
      - kind: review
        reviewers:
          - { agent: codex }
      - kind: merge
        maxRisk: low
        protect: [".github/**", ".orbit/**"]
```

- A name is a short lowercase word, by the same rule as a stage name.
- `when` is one line saying what the lifecycle is for. The orchestrator picks by it. It's required.
- `stages` is the list `lifecycle:` takes today, with the same kinds, keys, order rules and limit of 8.
- `defaultLifecycle` names one of them. It's required, so reordering the file never changes which one tasks get.
- `done`, `shared`, `owned`, `hooks`, `commits` and `workflows` stay at the top level and apply to every lifecycle.
- Stage names are unique within one lifecycle. Two lifecycles can both have a `review`.
- There's no inheritance. To share a stage, repeat it or use a YAML anchor.

A repo with one unnamed `lifecycle:`, or with none, keeps working unchanged. It has one lifecycle with no name. Nothing asks you to pick, and no screen shows a name.

Orbit won't launch, and `orbit doctor` says why, when:

- Any lifecycle breaks a rule of 0022. The error names the lifecycle, the stage and the rule.
- `lifecycles:` sits beside `lifecycle:`, `stages:` or a top-level `merge:`.
- `defaultLifecycle` is missing, or names no lifecycle.
- `defaultLifecycle` is written without `lifecycles:`.
- `lifecycles:` is empty, or an entry has a bad name, no `when`, no `stages` or an unknown key.

Orbit never runs the lifecycles that pass while another is broken.

### Which lifecycle a task gets

A task gets the one picked for it. With none picked, it gets `defaultLifecycle`.

A picked name that doesn't exist is refused. `create_task` fails, makes no task and lists the names there are. Orbit never swaps in the default for a wrong name. Picking a name in a repo without `lifecycles:` is refused the same way.

### Who picks

Both. The orchestrator picks when it makes the task, and you have the last word.

- `create_task` takes an optional `lifecycle`. The orchestrator's prompt lists each name, its `when` and its stages, and says which is the default.
- You can tell the orchestrator which one in the chat while you plan.
- While the task is at its spec stage, you can switch it yourself in its thread. Headless, it's `orbit lifecycle T3 bugfix`.

A switch saves the new stage list and runs the new lifecycle's spec stage. The spec agent submits the spec again, from the current draft, under that stage's agent, instructions, checks and `advance`. So no spec passes on another lifecycle's checks.

The choice is fixed once the spec passes, by your approval or by `advance: auto`. After that, a different lifecycle means a new task. `recreate_task` takes an optional `lifecycle`. Without one, the copy keeps the old task's name and gets that lifecycle's stages as they are now. If the name is gone from the config, `recreate_task` is refused until the orchestrator names one.

The orchestrator can't switch a task in place, and no stage agent can pick or switch.

### Where you see it

Only in a repo with `lifecycles:`.

- The spec approval names it, with the key that switches it. This is where you check the pick.
- The task's thread shows the name by its ladder, for the task's whole life. A switch is a line in the thread.
- `orbit status` and `list_tasks` show it.

The rail's track and the thread's ladder already draw the task's own stage list, so each lifecycle looks like what it is. The roadmap line doesn't change.

### What a task keeps

A task saves its lifecycle's name and its stage list. As today, a change to the config reaches new tasks, and the merge policy and halt are read as they are now.

"As they are now" means the merge policy of the lifecycle with the task's name. If no lifecycle has that name, the merge gate holds the PR for you and says why. This covers a lifecycle you renamed or removed, and a repo that moved between `lifecycle:` and `lifecycles:` with tasks in flight. Orbit never merges on another lifecycle's policy.

`perRun` and `cooldown` are limits from the task's own policy. The merges they count are all of Orbit's merges, whatever their lifecycle. So a second lifecycle doesn't give a run a second allowance.

### Named workflows

A lifecycle and a named workflow are different things, as in 0022. A task runs a lifecycle. `orbit run <name> <PR>` runs a named workflow.

Their names are separate, so they may clash. `create_task` reads only `lifecycles:`, and `orbit run` reads only `workflows:`. A `bugfix` in each is allowed. `orbit run` never runs a lifecycle: given a name that's only a lifecycle, it says so.

### Where it meets autonomy (ADR 0024)

ADR 0024 designs the autonomy setting. This ADR doesn't. They meet here, and 0024 or the later build settles each:

- Stage `advance`, `spec` included, is written per stage in each lifecycle. Autonomy sets the same switch.
- The merge policy is written on each lifecycle's `merge` stage. Autonomy sets that too.
- Whether a written key wins over autonomy, and what an unwritten one gets, must be the same rule in every lifecycle.
- One autonomy level for the repo, or one per lifecycle, is open. This ADR adds no `autonomy` key to a lifecycle.
- Whether picking or switching a lifecycle is something a level lets the orchestrator or the user do is open.
- A user-defined scale with criteria along the lifecycle would need to say which lifecycles its criteria fit.

## Alternatives Considered

### Make `lifecycle:` either a list or a map of names

- Pros: No new top-level key.
- Cons: One key with two shapes. The name `default` or the first entry would have to mean something. A mistake in the shape reads as the other shape, so errors get vague.
- Rejected: `lifecycles:` keeps today's `lifecycle:` exactly as it is.

### The first lifecycle listed is the default

- Pros: No `defaultLifecycle` key.
- Cons: Reordering or inserting an entry silently changes the rules new tasks run on.
- Rejected: The default can decide whether a PR merges by itself. It should be written down.

### Pick by rules in code, such as owned paths or the title

- Pros: No model chooses how strict a task is.
- Cons: Paths don't say whether work is a bug fix. It needs a rule language, which 0022 left out.
- Rejected: The orchestrator advises, and you check the pick at the spec approval.

### Only you pick

- Pros: The strictness of a task is always your call.
- Cons: Every task waits on a question, including ones whose spec advances by itself. You'd be doing the orchestrator's job.
- Rejected: You set the lifecycles. The chief of staff routes the work, and you can overrule it.

### One lifecycle, with stages skipped per task

- Pros: One list to write and read.
- Cons: Needs conditions on stages, and rules for which skips are safe. A model could skip review.
- Rejected: Each named lifecycle is a whole list that code validates at launch.

### Switch the lifecycle at any stage

- Pros: A bug fix that grows can move to `feature` without starting again.
- Cons: Code would have to map finished stages, saved results and verdicts from one list to another. A review passed under lighter rules could count under stricter ones.
- Rejected: `recreate_task` already starts again, and its worker can read the old branch.

## Consequences

- Easier: light work runs light, and heavy work gets its stages and approvals.
- Easier: a repo with one lifecycle or none changes nothing.
- Harder: the orchestrator's pick decides how strict a task is. If a lifecycle has `advance: auto` on its spec, you may only see the pick after the build starts. Every lifecycle you write is one you allow it to use.
- Harder: a rule you want everywhere, such as `protect`, has to be on every lifecycle's `merge` stage.
- Harder: renaming a lifecycle holds the PRs of the tasks that started under the old name.
- Code that reads one set of roles or one merge policy from the config has to read them from the task's lifecycle. `orbit doctor` checks the agents of every lifecycle.
- This extends 0022. Its stage kinds, order rules, limit of 8 and guarantees are unchanged and apply to each lifecycle. Its "the merge policy is always read as it is now" now means the policy of the task's own lifecycle. No part of 0022 is superseded.
- 0010's thread shows one more fact about a task. 0006 still holds: you switch a lifecycle in the thread, where you already decide.
- `lifecycles:` is read and launches. The build tasks have shipped.

## Build tasks

1. **Load named lifecycles.** Read and validate `lifecycles:` and `defaultLifecycle`, check every lifecycle's agents, and keep `lifecycle:` and the default as they are. Touches `src/config/workflow.ts`, `src/config/lifecycle.ts`, `src/commands/doctor.ts`. Depends on: nothing.
2. **Give a task its lifecycle.** Add `lifecycle` to `create_task` and `recreate_task`, refuse unknown names, save the name with the task, list the choices in the orchestrator's prompt, and show the name in `list_tasks` and `orbit status`. Touches `src/tasks/engine.ts`, `store.ts`, `src/mcp/server.ts`, `src/commands/summary.ts`, `prompts/orchestrator.md`. Depends on: 1.
3. **Merge on the task's policy.** The merge gate and the per-task views read the roles and policy of the task's lifecycle, and hold the PR when its name is gone. `perRun` and `cooldown` count every merge. Touches `src/merge/`, `src/runtime.ts`, `src/config/workflow.ts`. Depends on: 2.
4. **Show it and switch it.** Name the lifecycle in the spec approval and the thread, switch it at the spec stage with a new spec draft, and add `orbit lifecycle <task> <name>`. Touches `src/tui/`, `src/tasks/engine.ts`, `moves.ts`, `src/cli.ts`, `src/commands/`, `docs/design-system.md`. Depends on: 2.
5. **Turn on `lifecycles:`.** Accept it, test two lifecycles end to end and document it. Have `orbit run` say when a name is only a lifecycle. Touches `src/config/workflow.ts`, `src/commands/init.ts`, `run.ts`, `README.md`, `docs/architecture.md`, `docs/GLOSSARY.md`, `AGENTS.md`. Depends on: 3, 4.
