---
date: 2026-12-10
topics: ["lifecycle", "config", "merging"]
paths: ["src/config/lifecycle.ts", "src/config/workflow.ts", "src/config/load.ts", "src/tasks/engine.ts", "src/tasks/results/stage-tools.ts", "src/tasks/results/review.ts", "src/merge/gate.ts", "src/merge/stage.ts", "src/commands/run.ts", "src/tui/stages.ts"]
supersedes: [3]
amends: [9, 13, 21]
amended_by: [24, 25, 30, 32, 34, 38, 40, 41]
---
# Let users define the lifecycle

## Status

Partly superseded by [ADR 0030](0030-let-small-tasks-skip-the-spec-agent.md): the spec agent no longer writes every spec. A small task's brief can be its spec.

## Context

0003 fixed the stages so nobody could turn review off, every run could be checked the same way and the TUI could draw one line. But teams run work differently. One wants a security review of its own, another wants a threat model before anything is built, and fitting those inside the five stages hides them. The user has decided that users define their own lifecycle.

What 0003 protected doesn't need fixed stages. It needs rules that code holds whatever the stages are.

Users also want to run work that isn't a roadmap task, such as reviewing someone else's PR with a set of skills.

## Decision

You write the lifecycle as an ordered list of stages. Each stage has a **kind**, and Orbit's code owns what each kind does. You choose which stages there are, their order and what runs in them.

### Stage kinds

| Kind | What it does | Access | Hands in with | Built-in check |
| --- | --- | --- | --- | --- |
| `spec` | Writes the task's acceptance criteria and owned paths | read-only | `submit_spec` | Every template heading and an owned path |
| `report` | Writes notes for later stages, such as research or a design | read-only | `submit_report` | The report isn't empty |
| `build` | Changes code in the task's worktree. Orbit commits | owned paths | `submit_build` | Only owned paths changed, and `done.checks` pass |
| `review` | Reviewers judge the change side by side | read-only | `submit_verdict` | Every reviewer approves |
| `merge` | Opens the PR and runs the merge gate. No agent | none | nothing | The merge policy |

The kind says how a stage hands in. You don't set the tool. `report_blocked` stays the other way out.

### What you write

`lifecycle:` in `.orbit/workflow.yaml` is a list, and the list order is the run order.

```yaml
done:
  checks: [bun run test, bun run typecheck]

lifecycle:
  - kind: spec
    advance: approve              # you approve each spec

  - name: threat-model
    kind: report
    agent: claude
    model: opus
    instructions:
      skills: [threat-modeling]
      prompt: List what this change could expose.

  - kind: build
    agent: claude
    model: sonnet
    escalate: { agent: claude, model: opus }
    instructions:
      rules:
        never: [Weaken or delete a test to make it pass]
    checks: [bun run lint]        # on top of done.checks

  - name: security
    kind: review
    maxReviews: 2
    reviewers:
      - { agent: codex }
    instructions:
      skills: [security-review]

  - kind: review
    maxReviews: 3
    reviewers:
      - { agent: claude, model: opus }
    fallback: { agent: codex }

  - kind: merge
    maxRisk: low
    protect: [".github/**", ".orbit/**"]
    required: [ci]
```

Every stage takes:

- `kind`: one of the five.
- `name`: defaults to the kind. It's unique, a short lowercase word, and not `plan`. Threads, the TUI, saved results and token counts use it.

Every stage but `merge` also takes:

- `agent`, `model`, `effort` and `instructions` (`skills`, `rules`, `prompt`), as today. A `review` stage puts the first three on each reviewer.
- `checks`: commands that must exit 0 for the stage to pass. They add to the built-in check and never replace it.
- `advance`: `auto` or `approve`, for the move out of the stage. `spec` defaults to `approve`, the rest to `auto`.

Some kinds take more: `build` takes `escalate`, `review` takes `reviewers`, `fallback` and `maxReviews`, and `merge` takes the merge policy's keys.

`done`, `shared`, `owned`, `hooks` and `commits` stay at the top level.

The order rules:

1. Exactly one `spec` stage, first.
2. At least one `build` stage.
3. Exactly one `merge` stage, last.
4. `review` stages are optional. If there's one, no `build` stage comes after the last, so no build goes unreviewed.
5. `report` stages go anywhere between `spec` and `merge`.
6. At most 8 stages, so the TUI can draw them.

A lifecycle that breaks a rule stops Orbit launching. The error names the stage and the rule, and `orbit doctor` shows it. Orbit never falls back to another lifecycle.

There are no `depends_on`, branches, conditions or loops. The only way back is the one Orbit already has: failed checks or review findings return the task to the nearest `build` stage before them. After that fix, every `review` stage runs again, from the first. Rounds stay capped for the task's life.

`plan` isn't in the list. It's your chat with the orchestrator, which makes the tasks.

### With no lifecycle written

The default lifecycle is today's: `spec`, `research`, `design`, `build`, `review`, `merge`. `research` and `design` are `report` stages, and each is there only when `stages.build` sets it. The default is built from the `stages:` block and the `merge:` policy, so existing configs keep working unchanged.

A file with `lifecycle:` and also `stages:` or a top-level `merge:` stops Orbit launching, so no setting is silently ignored.

A task keeps the stage list it started with, saved in its folder. A change to the config reaches new tasks. The merge policy and halt are always read as they are now.

### What no lifecycle can turn off

- A stage passes only on code-run checks.
- Stage agents hand in only through a tool. Orbit reads no reply as a result (0013).
- A worker edits only its owned paths. Every other stage is read-only (0005, 0014).
- Only Orbit's code commits, pushes and merges, and a merge goes through the merge gate (0011).
- ~~Orbit merges nothing by itself without a reviewer's verdict.~~ Superseded by [ADR 0032](0032-let-a-project-merge-without-review.md): a project can set `merge.withoutReview`.
- Rounds, budgets and halt stop any stage.
- Every role runs on any agent Orbit supports (0014).
- All state is in plain files (0002).

Three kinds of stage are required: `spec`, because it sets the owned paths and the criteria; `build`, because there's nothing to merge without it; and `merge`, because it's where the work leaves Orbit. `review` and `report` are optional.

### The merge gate

`merge` is always the last stage. A lifecycle without one can't exist. The merge policy is written on that stage, and the gate applies it as it does today. With the default `maxRisk: none`, you merge every PR.

With no `review` stage there's no verdict, so the gate holds every PR for you. Turning review off costs you the auto-merge, not the guarantee.

With several `review` stages, all must pass, and the task's risk is the highest any reviewer gave. A review stage past its `maxReviews` works as today: the worker fixes once, the task carries on, and the PR waits for you.

### Named workflows

A **named workflow** is a short list of steps you run on demand: `orbit run <name>`. It isn't a second lifecycle. It makes no task, has no roadmap entry or owned paths, and changes nothing. A lifecycle needs `spec`, `build` and `merge`, and a PR review needs none of them.

It's defined under `workflows:` in the same file:

```yaml
workflows:
  pr:
    on: pr                  # what it runs on
    post: comment           # optional. Unset, the result is only printed
    steps:
      - name: context
        kind: report
        instructions:
          skills: [code-map]
      - name: standards
        kind: report
        instructions:
          skills: [code-review]
      - name: security
        kind: review
        reviewers:
          - { agent: codex }
        instructions:
          skills: [security-review]
```

`orbit run pr 123` reviews PR 123. It takes a PR number or URL.

- **What it runs on.** `on: pr` is the only target to start with. Orbit's code fetches the PR's head into a throwaway worktree. Agents run in your checkout, read-only, with the diff and the worktree's path. So the PR can't change the config, settings or skills that review it.
- **Skills in order.** Steps run one at a time, in list order. Each is its own session and gets the earlier results. A step starts only when the one before has handed in and passed its checks, so code holds the order. Skills listed within one step are only asked for in that order. For a strict order, use a step per skill.
- **Step kinds.** Only `report` and `review`. A `build` or `merge` step stops Orbit launching.
- **Checks.** A step's `checks` run in the PR's worktree. They run the PR's code, so Orbit refuses to run them for a PR from a fork.
- **Result.** It's printed and saved in `.orbit/state/runs/`. With `post: comment`, Orbit's code also posts it as one PR comment. It never approves, requests changes or merges.
- **How you run it.** In the foreground, with no TUI or `orbit serve`. It exits 0 when every step passed and every reviewer approved, 3 when a reviewer wants changes, and 1 when it couldn't finish.

The guarantees that apply: code-run checks, hand-in through a tool, read-only access, only Orbit's code writing to GitHub, budgets (its tokens count against the run budget), halt, any agent and plain files. Owned paths and the merge gate have nothing to apply to, because it edits and merges nothing.

## Alternatives Considered

### Keep the stages fixed (0003)

- Pros: One lifecycle to build, test and draw. Every run is comparable.
- Cons: An extra stage has to hide inside another, such as a security review as one more reviewer.
- Rejected: The user decided against it. The guarantees above keep what it protected.

### A free-form graph with `depends_on`

- Pros: Any shape, including parallel stages and branches.
- Cons: Code can't say what "done" means for an arbitrary graph, or promise that every change passes review before merge. The TUI can't draw it as one line.
- Rejected: As in 0003. An ordered list with kinds covers the cases we have.

### Stages with no kinds, each setting its own access and tool

- Pros: More freedom.
- Cons: A stage could be given write access with no commit check, or a hand-in nothing validates. Each combination needs its own code path.
- Rejected: Kinds keep the guarantees in code and out of config.

### Named workflows as more lifecycles

- Pros: One config shape and one engine path.
- Cons: A PR review would need a pretend spec, build and merge, or the required stages would have to go.
- Rejected: They share the stage shape, not the rules.

## Consequences

- Easier: a team adds a stage where it wants one, and sees it in the task's thread.
- Easier: code enforces the same guarantees on every lifecycle.
- Harder: runs from different repos, or from before and after a config change, are no longer directly comparable.
- Harder: the engine walks a list instead of naming each stage, and resume after a reload works from that list.
- 0013's fixed tool list now follows the kinds, not the stages: `submit_spec`, `submit_report`, `submit_build` and `submit_verdict`. `submit_report` replaces `submit_research` and `submit_design`. The list stays fixed however many stages you write.
- 0021's five-cell track becomes one cell per stage in the task's lifecycle, at most 8. The `plan` cell goes. The thread's ladder follows the same list, and a stage takes its kind's colour.
- Tokens and models are recorded by stage name instead of the fixed keys. A saved `implement` count is read as `build`. A review stage sums its reviewers.
- Build steps stop being a separate idea. Research and design are `report` stages.
- A `report` or `review` stage before the end costs tokens on every task. Budgets are the limit.
- A named skill is asked for in the prompt. Code can't check that the agent loaded it.
- A PR that changes `workflow.yaml` waits for you only if `merge.protect` lists it, as today.
- Until the build tasks ship, Orbit runs only the default lifecycle.

## Build tasks

1. **Load a lifecycle.** Read `lifecycle:` into a validated stage list, and build the default list from `stages:`. A written lifecycle is refused as not supported yet until task 7. Touches `src/config/workflow.ts`, `src/commands/doctor.ts`. Depends on: nothing.
2. **Track a task's stages by name.** Save the stage list with each task, and key its stage, results, tokens and models by name. Read old keys. Touches `src/tasks/store.ts`, `moves.ts`, `thread.ts`, `src/commands/summary.ts`. Depends on: 1.
3. **Hand in by kind.** Grant tools by stage kind, and replace `submit_research` and `submit_design` with `submit_report`. Touches `src/tasks/results/stage-tools.ts`, `src/mcp/`, `prompts/`. Depends on: 1.
4. **Walk the stage list.** The engine runs `spec`, `report` and `build` stages from the list, each with its checks and `advance`, and resumes there after a reload or retry. Touches `src/tasks/engine.ts`, `live.ts`, `reload.ts`, `prompts/`. Depends on: 2, 3.
5. **Several review stages, or none.** Run each in order, rerun them after a fix, and give the merge gate the highest risk. Touches `src/tasks/engine.ts`, `src/tasks/results/review.ts`, `src/merge/`. Depends on: 4.
6. **Draw any lifecycle.** Track, ladder, stage headings, cost view and colours come from the task's stage list. Touches `src/tui/`, `docs/design-system.md`. Depends on: 2.
7. **Turn on `lifecycle:`.** Accept a written lifecycle, test one end to end and document it. Touches `src/config/workflow.ts`, `src/commands/init.ts`, `README.md`, `docs/architecture.md`, `docs/GLOSSARY.md`, `AGENTS.md`. Depends on: 5, 6.
8. **Load named workflows.** Read and validate `workflows:`. Touches `src/config/workflow.ts`, `src/commands/doctor.ts`. Depends on: 1.
9. **`orbit run <name>`.** Fetch the PR, run the steps read-only, then save and print the result. Document it. Touches `src/commands/run.ts`, `src/cli.ts`, `src/merge/forge.ts`, `README.md`, `docs/architecture.md`. Depends on: 3, 8.
10. **Post the result.** `post: comment` writes one PR comment from Orbit's code. Touches `src/commands/run.ts`, `src/merge/forge.ts`, `README.md`. Depends on: 9.
