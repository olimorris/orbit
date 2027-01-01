# Lifecycles

A lifecycle is the list of stages a task goes through. With no config, every task runs `spec -> build -> review -> merge`.

There are three ways to set it up in `.orbit/workflow.yaml`. Pick one:

- [`stages:`](#stages) changes the default stages.
- [`lifecycle:`](#your-own-lifecycle) is your own list, for a stage the default doesn't have.
- [`lifecycles:`](#several-lifecycles) names several lists, and each task runs one.

`orbit config` draws the lifecycle you end up with.

## Stages

The keys under `stages`, with their defaults at `balanced` [autonomy](autonomy.md):

| Key | Values | Default |
| --- | --- | --- |
| `stages.spec` | `agent`, `model`, `effort`, `instructions`, `checks` | No instructions or checks |
| `stages.spec.advance` | `approve`: you approve each spec. `auto`: it goes straight on. `delegate`: the orchestrator may approve it for you | `approve` |
| `stages.spec.useBriefForSmallTasks` | `true`: a task the orchestrator marks small can use its brief as the spec. `false`: the spec agent writes every spec | `true` |
| `stages.build.research`, `stages.build.design` | `agent`, `model`, `effort`, `instructions`, `checks`. Each is a read-only step before the build | Unset, so skipped |
| `stages.build.implement` | `agent`, `model`, `effort`, `instructions` | No instructions |
| `stages.build.implement.escalate` | `agent`, `model`, `effort`. Runs the fix rounds once checks or a review fail, unless you [picked the worker's model](tasks-and-threads.md#changing-the-model-for-a-task) | Unset, so the same worker carries on |
| `stages.review.reviewers` | A list of `agent`, `model`, `effort` | Two on the default agent |
| `stages.review.fallback` | `agent`, `model`, `effort`. [Takes over](agents.md#review-fallback) from a reviewer that can't give a verdict | Unset |
| `stages.review.maxReviews` | A whole number above 0: the most times a task is reviewed. Each [review bot](merging.md#review-bot) round adds one, and so does each review you [allow on a held PR](merging.md#when-the-reviews-run-out) | `3` |
| `stages.merge` | The [merge policy](merging.md#merge-policy) | You merge every PR |

- An unset `agent` is your [`defaultAgent`](agents.md#the-default-agent). An unset `model` or `effort` is the agent's own.
- `checks` are commands that must exit 0 for the stage to pass. Your build's checks go in [`done.checks`](configuration.md#workflow-settings).
- A small task's brief must fit the spec template and pass the stage's `checks`. If it doesn't, the spec agent writes the spec from it.
- You can ask to [review one task's spec](autonomy.md), whatever `advance` says.

This adds a design step, one reviewer and a stronger model for fix rounds:

```yaml
stages:
  build:
    design:
      model: opus
    implement:
      model: sonnet
      escalate: { model: opus }
  review:
    reviewers:
      - { agent: claude, model: opus }
```

## Your own lifecycle

Write `lifecycle:` when you want a stage the default doesn't have, such as a threat model or a separate security review. The list order is the run order. `orbit init --lifecycle` writes a starting one.

Each stage has a kind, which fixes what it may do:

| Kind | What it does | May edit |
| --- | --- | --- |
| `spec` | Writes the task's acceptance criteria and owned paths | Nothing |
| `report` | Writes notes for later stages, such as research or a design | Nothing |
| `build` | Changes the code. Orbit commits it | The task's owned paths |
| `review` | Reviewers judge the change side by side | Nothing |
| `merge` | Opens the PR and runs the merge policy. It has no agent | Nothing |

```yaml
done:
  checks: [bun run test, bun run typecheck]

lifecycle:
  - kind: spec
    advance: approve              # you approve each spec

  - name: threat-model
    kind: report
    model: opus
    instructions:
      prompt: List what this change could expose.

  - kind: build
    model: sonnet
    escalate: { model: opus }     # runs the fix rounds once checks or a review fail
    checks: [bun run lint]        # on top of done.checks

  - name: security
    kind: review
    maxReviews: 2
    reviewers:
      - { agent: claude, model: opus }
    instructions:
      skills: [security-review]   # a skill you have installed

  - kind: review
    reviewers:
      - agent: codex
    fallback: { agent: claude, model: sonnet }

  - kind: merge
    maxRisk: low
    protect: [".github/**", ".orbit/**"]
    requiredChecks: [ci]
```

### Keys for each stage

| Stage | Takes |
| --- | --- |
| Every stage | `kind`, and `name`, which defaults to the kind |
| `spec`, `report`, `build` | `agent`, `model` and `effort` |
| Every stage but `merge` | [`instructions`](#instructions), `checks` and `advance` |
| `spec` | `useBriefForSmallTasks`, `true` or `false`. `true` by default |
| `build` | `escalate` |
| `review` | `reviewers`, `fallback` and `maxReviews`. The defaults are the same as under [`stages`](#stages) |
| `merge` | The [merge policy's](merging.md#merge-policy) keys: `maxRisk`, `protect`, `maxLines`, `maxFiles`, `cooldownMinutes`, `requiredChecks`, `checkRetries`, `withoutChecks`, `withoutReview` and `reviewBot` |

- **`name`** is unique and at most 20 characters: lowercase letters, digits and dashes, starting with a letter. It can't be `plan`. A `report` stage can't be named `brief`, `spec` or `build` either.
- **`advance`** is what happens when the stage passes. `auto` moves on. `approve` waits for you, and rejecting drops the task. `spec` can also be `delegate`. At `balanced`, `spec` defaults to `approve` and the rest to `auto`.
- **`agent`, `model` and `effort`** go on each reviewer, not on the `review` stage. Orbit ignores them there.

`commits`, `done`, `hooks`, `owned`, `proof`, `sharedDocs` and `workflows` stay at the top level. Where another guide names a `stages:` key, such as `stages.review.fallback`, write it on the stage instead.

### Order rules

1. Exactly one `spec` stage, first.
2. At least one `build` stage.
3. Exactly one `merge` stage, last.
4. `review` stages are optional. No `build` stage comes after the last one.
5. `report` stages go anywhere between `spec` and `merge`.
6. At most 8 stages.

### How a task moves

- Each report reaches the stages after it.
- When a build's checks fail, its worker fixes them. When a review asks for changes, the nearest `build` stage before it gets the findings.
- A report whose checks fail goes to the nearest `build` stage before it too. With none, its own agent tries again.
- After a review's fix, every `review` stage runs again, from the first. All of them must pass.
- When a stage's last review still asks for changes, the worker gets one more fix. Then the PR opens and waits for you, and you can [allow one more review](merging.md#when-the-reviews-run-out).
- The task's risk is the highest any reviewer gave.
- With no `review` stage there's no verdict, so you merge every PR, unless you set [`withoutReview`](merging.md#merge-policy).

A task keeps the stages it started with: their agents, models, instructions, checks, approvals and reviewers. A change to them reaches only new tasks. To move an unfinished task onto the new stages, ask the orchestrator to recreate it. The copy starts again from your default branch. The merge policy isn't kept: every task merges on the one Orbit last [loaded](configuration.md#when-a-change-takes-effect).

### What stops Orbit launching

- A stage with an unknown kind, a bad name or a key its kind doesn't take.
- `skills`, `rules` or `prompt` directly on a stage. They go under `instructions`.
- A lifecycle that breaks an order rule.
- An `advance` or `useBriefForSmallTasks` with a value it doesn't take.
- An agent Orbit doesn't know.
- `lifecycle:` in the same file as `stages:` or a top-level `merge:`.

`orbit doctor` names the stage and the rule. Two bad values don't stop it: a bad `maxReviews` counts as `3`, and a bad merge policy value turns merging off.

## Several lifecycles

A bug fix and a big feature don't need the same stages. Name each lifecycle under `lifecycles:`. `orbit init --lifecycles` writes a starting file with `feature` and `bugfix`.

```yaml
defaultLifecycle: feature

lifecycles:
  feature:
    when: New behaviour or a larger change. Gets a reviewed spec and two reviewers.
    stages:
      - { kind: spec, advance: approve }
      - kind: build
      - kind: review
        reviewers: [{ agent: claude, model: opus }, { agent: claude, model: sonnet }]
      - { kind: merge, maxRisk: none }

  bugfix:
    when: A small fix for something broken. One reviewer.
    stages:
      - kind: spec
      - kind: build
      - { kind: review, reviewers: [{ agent: claude, model: opus }] }
      - { kind: merge, maxRisk: low }
```

- **`when`** says what the lifecycle is for. The orchestrator reads it to choose one for each task.
- **`stages`** is a list like [`lifecycle:`](#your-own-lifecycle), with the same keys and rules. A lifecycle's name follows the same rules as a stage's.
- **`defaultLifecycle`** is the one a task gets when none is picked. It's required.

**Choosing.** Tell the orchestrator in the chat which one to use. While a task is at its spec stage, you can switch it in the task's thread or with `orbit lifecycle <task> <name>`. The spec is then written again. Once the spec passes, the choice is fixed.

**Merging.** Each lifecycle has its own merge policy. A rule you want everywhere, such as `protect`, goes in every one.

**Renaming or removing one.** Its unfinished tasks still run the stages they started with, but their PRs wait for you. The same happens when you move between `lifecycle:` and `lifecycles:`.

These also stop Orbit launching:

- `lifecycles:` in the same file as `lifecycle:`, `stages:` or a top-level `merge:`.
- A `defaultLifecycle` that's missing or names no lifecycle, or one with no `lifecycles:`.
- An empty `lifecycles:`, or an entry with a bad name, no `when`, no `stages` or any other key.

A lifecycle isn't a [named workflow](named-workflows.md). `orbit run` can't run one.

## Two projects, side by side

**A solo library** has one reviewer for one round. Orbit merges its low-risk PRs itself once GitHub's required checks pass.

`.orbit/workflow.yaml`:

```yaml
lifecycle:
  - kind: spec
  - kind: build
    model: sonnet
  - kind: review
    maxReviews: 1
    reviewers:
      - { agent: claude, model: sonnet }
  - kind: merge
    maxRisk: low
```

`.orbit/config.json`:

```json
{ "autonomy": "hands-off" }
```

**A team service** adds a design stage, two reviewers and up to three rounds. Its spec agent can read Linear and its workers get a skill. Every PR waits for you.

`.orbit/workflow.yaml`:

```yaml
lifecycle:
  - kind: spec
  - { kind: report, name: design, model: opus }
  - kind: build
    model: opus
    effort: high
  - kind: review
    maxReviews: 3
    reviewers:
      - { agent: claude, model: opus }
      - { agent: claude, model: sonnet }
  - kind: merge
    maxRisk: none
    protect: ["db/migrations/**"]
    requiredChecks: [ci]
```

`.orbit/config.json`:

```json
{
  "autonomy": "hands-on",
  "mcpServers": [
    { "name": "linear", "url": "https://mcp.linear.app/mcp", "roles": ["spec"] }
  ],
  "skills": [{ "name": "security-review", "roles": ["worker"] }]
}
```

`config.json` isn't committed, so each person on the team sets their own.

## Instructions

`instructions` adds your own rules to a stage's prompt. It's text, or a block:

```yaml
instructions:
  skills: [security-review]
  rules:
    always: [Follow AGENTS.md]
    never: [Weaken a test to make it pass]
  prompt: Check every new input.
```

`skills` turns each skill on for that stage and tells the agent to use it. The stage must run on Claude, because [Codex can't limit its skills](skills-and-tools.md#skills).

`orchestrator.instructions` in [`config.json`](configuration.md#settings) takes the same shape.

## Rules for contributors

If your repo has a `CONTRIBUTING.md`, Orbit tells the orchestrator, spec agents, workers and reviewers to read it before they start. There's nothing to set up.

- Orbit looks in `.github/`, then the repo root, then `docs/`, and uses the first it finds.
- Commit the file. Workers and reviewers read the copy in the task's worktree.
- Orbit's own rules win where the two clash. Workers still don't commit, push or open PRs.
- Orbit doesn't check that an agent read it.
- `report` stages and `orbit run` aren't told about it.

## Rules for coding agents

If your repo has an `AGENTS.md` at its root, Orbit tells every reviewer to read it and to check the change against it.

- Commit the file. Reviewers read the copy in the task's worktree.
- Orbit's own rules win where the two clash.
- Orbit doesn't check that a reviewer read it.
- Orbit doesn't mention it to the other roles, or look for one in subfolders. An agent may still load it by itself.
