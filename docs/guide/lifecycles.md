# Lifecycles

## Stages

The defaults below are for `balanced`. [Autonomy](autonomy.md) changes some of them.

The keys under `stages`. Every `agent` defaults to `defaultAgent`, and every `model` and `effort` to the agent's own.

| Key | Values | Default |
| --- | --- | --- |
| `stages.spec.smallTasks` | `true`: a task the orchestrator marks small uses its brief as the spec, with no spec agent, when the brief passes the template and `checks`. When it doesn't, the spec agent drafts the spec from it. `false`: every spec is drafted by the spec agent | `true` |
| `stages.spec.advance` | `approve`: you approve each spec. `auto`: it goes straight on. `delegate`: the orchestrator may approve it for you. Asking in the chat to review one task's spec beats `auto` and `delegate` for that task | `approve` |
| `stages.spec` | `agent`, `model`, `effort`, `instructions`, `checks` | No instructions or checks |
| `stages.build.research`, `stages.build.design` | `agent`, `model`, `effort`, `instructions`, `checks`. Each is a read-only step before the build | Unset, so skipped |
| `stages.build.implement` | `agent`, `model`, `effort`, `instructions` | |
| `stages.build.implement.escalate` | `agent`, `model`, `effort`. Runs the fix rounds once checks or a review fail, unless you [picked the worker's model](tasks-and-threads.md#changing-the-model-for-a-task) in the task's thread | Unset, so the same worker carries on |
| `stages.review.reviewers` | A list of `agent`, `model`, `effort` | Two on the default agent |
| `stages.review.fallback` | `agent`, `model`, `effort` | Unset |
| `stages.review.maxReviews` | A whole number above 0. Each [review bot](merging.md#review-bot) round adds one for that task | `3` |
| `stages.merge` | The [merge policy](merging.md#merge-policy) | You merge every PR |
| `stages.merge.reviewBot` | `check` and `login`, both text, and `rounds`, a whole number above 0. A bad value turns merging off. See [Review bot](merging.md#review-bot) | Unset. `rounds` is `3` |

`checks` are commands that must exit 0 for the stage to pass.

Set up the lifecycle with `stages:`, or write [your own](#your-own-lifecycle) with `lifecycle:`. A task keeps the stages it started with, and each stage's agent, model, instructions, checks and approval, reviewers, their `fallback` and `maxReviews` included, so a change to them reaches only new tasks. Recreate a task to give it the new ones. The merge policy is read as it is now.

## Your own lifecycle

`lifecycle:` in `workflow.yaml` is a list of stages, and the list order is the run order. Use it to add a stage, such as a threat model or a security review of its own. `orbit init --lifecycle` writes a starting one. For several, see [Several lifecycles](#several-lifecycles). Without it, you get `spec`, `research` and `design` when set, `build`, `review` and `merge`, as set up under `stages:`.

Each stage has a kind, which fixes what it may do and how its agent hands in:

| Kind | What it does | Access | Hands in with |
| --- | --- | --- | --- |
| `spec` | Writes the task's acceptance criteria and owned paths | read-only | `submit_spec` |
| `report` | Writes notes for later stages, such as research or a design | read-only | `submit_report` |
| `build` | Changes code in the task's worktree. Orbit commits | owned paths | `submit_build` |
| `review` | Reviewers judge the change side by side | read-only | `submit_verdict` |
| `merge` | Opens the PR and runs the merge gate. No agent | none | nothing |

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
      - agent: codex
    instructions:
      skills: [security-review]

  - kind: review
    reviewers:
      - { agent: claude, model: opus }
    fallback: { agent: codex }

  - kind: merge
    maxRisk: low
    protect: [".github/**", ".orbit/**"]
    required: [ci]
```

The keys:

| Stage | Takes |
| --- | --- |
| Every stage | `kind`, and `name`. The name defaults to the kind. It's unique, at most 20 lowercase letters, digits and dashes, starts with a letter and isn't `plan` |
| Every stage but `merge` | `agent`, `model`, `effort`, `instructions` (`skills`, `rules`, `prompt`), `checks` and `advance` |
| `spec` | `smallTasks` (`true` or `false`, default `true`): whether a small task's brief can be its spec. `advance` can also be `delegate`. It defaults to `approve`, and to `auto` on every other kind, at `balanced` [autonomy](autonomy.md) |
| `report` | Nothing more. It can't be named `brief`, `spec` or `build`, which Orbit uses for its own files |
| `build` | `escalate` |
| `review` | `reviewers`, `fallback` and `maxReviews` (3 by default). `agent`, `model` and `effort` go on each reviewer |
| `merge` | `maxRisk`, `protect`, `maxLines`, `maxFiles`, `cooldown`, `required`, `checkRetries`, `withoutChecks`, `withoutReview` and `reviewBot` (`check`, `login` and `rounds`, see [Review bot](merging.md#review-bot)) |

`checks` are commands that must exit 0 for the stage to pass. `advance` is `auto` or `approve`, or `delegate` on `spec` only, for the move out of the stage. With `approve`, the stage's result waits for you. Rejecting it drops the task. A review stage with no `reviewers` gets two on the default agent. `done`, `shared`, `owned`, `hooks`, `commits` and `workflows` stay at the top level.

The order rules:

1. Exactly one `spec` stage, first.
2. At least one `build` stage.
3. Exactly one `merge` stage, last.
4. `review` stages are optional. If there's one, no `build` stage comes after the last.
5. `report` stages go anywhere between `spec` and `merge`.
6. At most 8 stages.

A lifecycle that breaks a rule stops Orbit launching, and `orbit doctor` says which stage and rule. So does a file with `lifecycle:` and also `stages:` or a top-level `merge:`. Where these docs name a `stages:` key, such as `stages.review.fallback`, write it on the stage instead.

How it runs:

- Each report reaches the stages after it.
- Failed checks or review findings send the task back to the nearest `build` stage before them. After a review's fix, every `review` stage runs again, from the first.
- Every review stage must pass, and the task's risk is the highest any reviewer gave.
- With no `review` stage, there's no verdict, so you merge every PR.
- A task keeps the stage list it started with, so a change reaches only new tasks. The merge policy is read as it is now.

## Several lifecycles

A bug fix and a big feature don't want the same stages. Name more than one lifecycle under `lifecycles:`, and each task runs one. `orbit init --lifecycles` writes a starting file with `feature` and `bugfix`.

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

- **The key.** Each name is a short lowercase word: letters, digits and dashes, starting with a letter, at most 20 characters, and not `plan`. It takes `when` and `stages`. `when` says what the lifecycle is for, and the orchestrator reads it to choose. `stages` is a list like [`lifecycle:`](#your-own-lifecycle), with the same keys and order rules, checked for each lifecycle.
- **The default.** `defaultLifecycle` names the lifecycle a task gets when none is picked. It's required with `lifecycles:`, and refused without it.
- **Who picks.** The orchestrator picks when it makes the task, and you can tell it which in the chat. While the task is at its spec stage, you can switch it in the task's thread, or headless with `orbit lifecycle <task> <name>`. The spec is drafted again under the new lifecycle's spec stage. Once the spec passes, the choice is fixed. After that, a different lifecycle means a new task.
- **Where you see it.** The spec approval, the task's thread, `orbit status` and the orchestrator's `list_tasks` name the lifecycle. They show it only in a repo with `lifecycles:`.
- **The merge policy.** Each lifecycle has its own `merge` stage, and a task merges on its own lifecycle's. A rule you want everywhere, such as `protect`, goes on every one.
- **A name that's gone.** A task keeps its lifecycle's name and stages. If you rename or remove the lifecycle, the task still runs its saved stages, but its PR waits for you, and Orbit says why. It never merges on another lifecycle's policy. The same holds when a repo moves between `lifecycle:` and `lifecycles:` with tasks in flight.
- **What stops Orbit launching.** `lifecycles:` together with `lifecycle:`, `stages:` or a top-level `merge:`. A missing `defaultLifecycle`, or one that names no lifecycle. `defaultLifecycle` without `lifecycles:`. An empty `lifecycles:`, or an entry with a bad name, no `when`, no `stages` or an unknown key. And any lifecycle that breaks the rules of [`lifecycle:`](#your-own-lifecycle). `orbit doctor` says which. It also checks the agents of every lifecycle.
- **`orbit run`.** A lifecycle isn't a [workflow](named-workflows.md). `orbit run bugfix 12` with only a lifecycle of that name stops and says so, and lists the workflows there are. A name in both runs the workflow.

## Two projects, side by side

A solo library and a team service need different stages, reviewers and merge rules.

**A solo library** has no design stage and one reviewer for one round. Orbit merges its low-risk PRs itself once GitHub's required checks pass.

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

**A team service** adds a design stage, two reviewers and up to three rounds. It gives its spec agent a Linear server and its workers a skill. It holds every PR for you.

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
    required: [ci]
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

## Instructions

`instructions` is text, or a block:

```yaml
instructions:
  skills: [security-review]
  rules:
    always: [Follow AGENTS.md]
    never: [Weaken a test to make it pass]
  prompt: Check every new input.
```

## Rules for contributors

If your repo has a `CONTRIBUTING.md`, Orbit tells the orchestrator, spec agents, workers and reviewers to read it before they start. Your rules on tests, changelogs, style and PRs then reach each of them, with nothing to set up.

- Orbit looks in `.github/`, then the repo root, then `docs/`, and uses the first one it finds. The name matches in any letter case.
- Agents get its path, not its text. Orbit doesn't check that they read it.
- Orbit's own rules win where the two clash. Workers still don't commit, push or open PRs, and they edit only their owned paths.
- Workers and reviewers read the copy in the task's worktree, so commit the file.
- Research, design and other report stages aren't told about it. Neither is `orbit run`.

## Rules for coding agents

If your repo has an `AGENTS.md` at its root, Orbit tells every reviewer to read it before they review and to check the change against it. It works the same whichever agent reviews.

- Reviewers get its path, not its text. Orbit doesn't check that they read it.
- Orbit's own rules win where the two clash.
- Reviewers read the copy in the task's worktree, so commit the file.
- Orbit doesn't mention it to the other roles, or look for one in subfolders. An agent may still load it by itself.
