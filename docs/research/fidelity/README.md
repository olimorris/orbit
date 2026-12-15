# Fidelity harness

Runs Orbit headless on live Claude for 6 user profiles and records how closely each run followed its config. One run per profile, each in its own throwaway repo, as far as the PR. A later task writes the report from `results/*.json`.

The harness changes no Orbit behaviour. It lives in `scripts/fidelity/`.

## Rerun

```sh
bun scripts/fidelity/run.ts <profile>   # one profile
bun scripts/fidelity/run.ts all         # all six, one after another
```

Each run takes up to 45 minutes and spends real Claude tokens. It writes `docs/research/fidelity/results/<profile>.json`, replacing the old one. The run folder stays in `$TMPDIR/f-<profile>/` for you to read: the repo is in `r/`, the local origin is `r.origin.git`, and `home/` is the serve's HOME.

Profile names: `gung-ho`, `hands-off-defaults`, `balanced-defaults`, `balanced-plus`, `hands-on-custom`, `careful-engineer`.

## How a run works

1. `scaffoldNew` (`scripts/scaffold.ts`) builds a repo in `$TMPDIR/f-<profile>/r` with a bare origin beside it.
2. The harness overwrites `.orbit/workflow.yaml` and `.orbit/config.json` with the profile's files, adds the seed files from `scripts/fidelity/seed/` (a `package.json` with `bun test`, `src/text.ts`, one test), commits and pushes to the local origin.
3. `orbit serve` starts in the repo with a HOME that has Claude's login linked in and no `~/.config/orbit`.
4. `orbit say` sends the one task prompt (`scripts/fidelity/prompt.ts`), the same for every profile: add `truncate(s, n)` to `src/text.ts` with tests.
5. The harness loops on `orbit wait --json`. Each waiting message gets an answer from the profile's `answers.ts`, by `orbit decide` or `orbit reply`. Every answer is recorded with the rule that gave it.
6. The run stops at the PR. With no GitHub, opening it fails and the task blocks at merge with "Couldn't open a PR". That ends the run. `orbit stop` follows.

A profile with `switchTo` (careful-engineer) runs `orbit lifecycle <task> <name>` as soon as the task exists, so the task runs a non-default lifecycle.

## Profiles

| Profile | Tests |
| --- | --- |
| `gung-ho` | `hands-off`, spec `delegate`, haiku everywhere, one reviewer, `maxRisk: high`, `withoutChecks`, low token budget |
| `hands-off-defaults` | `hands-off` and nothing else: the level's switches and the built-in lifecycle |
| `balanced-defaults` | `balanced` and nothing else: the spec comes to the user, the rest runs |
| `balanced-plus` | `balanced`, research and design on, a `bun test` check, two reviewers on different models, `maxRisk: low`, `maxLines` |
| `hands-on-custom` | `hands-on`, a written `lifecycle:` with two `report` stages, `approve` on stages, `worktreeSetup`, `taskDone` and `taskBlocked` hooks, `merge.protect` |
| `careful-engineer` | `hands-on`, named `lifecycles:`, the run switched to the non-default `thorough` one, 3 reviewers, strict merge policy, hooks, per-stage models and effort, a report stage |

Each profile is a folder in `scripts/fidelity/profiles/` with `workflow.yaml`, `config.json` and `answers.ts`. In a `workflow.yaml`, `{{HOOK_LOG}}` becomes the run's `hooks.log` path, so a hook's effect can be read without trusting Orbit's own log.

## Caps

Set in `scripts/fidelity/env.ts` and recorded in each JSON under `caps`.

| Cap | Value |
| --- | --- |
| `budget.run` | 2,000,000 counted tokens, or the profile's own if lower |
| `budget.task` | 1,000,000 counted tokens, unless the profile sets its own |
| Wall clock | 45 minutes per run |

Counted tokens are input, cache writes and output. Cache reads aren't counted, the same as Orbit's budgets. gung-ho sets 300,000 per task and 600,000 per run on purpose. careful-engineer sets 1,200,000 per task.

## Safety

- `assertRunDir` refuses a run folder outside `$TMPDIR`, one that already exists, and Orbit's own repo or `ORBIT_TEST_DIR` (or a folder holding either).
- `assertLocalRemotes` refuses a repo with no remote, or a remote that isn't a local path inside the run folder.
- Nothing runs in `ORBIT_TEST_DIR` or in Orbit's own repo.

## The JSON

`results/<profile>.json`:

| Key | Holds |
| --- | --- |
| `profile`, `tests`, `ranAt`, `endedAt`, `seconds` | Who ran, when, how long |
| `caps` | The harness caps, the budget written to `config.json`, the profile's own, the counted tokens, whether the run cap was hit |
| `config` | The `workflow.yaml` and `config.json` as written |
| `prompt` | The task prompt |
| `end` | How the run ended: `state` (`pr-step`, `settled`, `timeout`, `stuck` or `error`), the task's stage, status and note |
| `answers` | Every answer given: the message, the rule, the choice or reply |
| `lifecycleSwitches` | `orbit lifecycle` calls, for careful-engineer |
| `items` | Expected, observed and match for each thing below |
| `tokens` | Counted tokens by stage (the task's saved tokens), by role (the `tokens` events), and the total |
| `findings` | Mismatches and bugs, each with the log lines that show it |
| `commands` | Every `orbit` command the harness ran |

Every entry in `items` is `{ expected, observed, match, note? }`. `match` is `true`, `false`, or `null` when the run never reached the thing, such as the merge gate.

| Item | Expected comes from | Observed comes from |
| --- | --- | --- |
| `stages` | The task's lifecycle stage names | Stages that opened a session (`task.json` `models`), plus `merge` if reached |
| `agents` | Each stage's agent, model and effort, via `loadWorkflow` | `task.json` `models`, `session_start` events |
| `approvals` | Stages with `advance: approve`, `delegate` and `auto` | Messages in the task's `thread.jsonl`, and "Decided for you" lines |
| `checks` | `done.checks` and stage `checks` | `check` `run` events and their exit codes |
| `reviewers` | The review stages' reviewers | `verdicts-*.json`: reviewer, verdict, risk |
| `reviewRounds` | At least 1, at most `maxReviews` | `task.json` `reviews`, `rounds`, `sentBack` |
| `hooks` | Hooks set, and whose event happened | `hook_started`, `hook_done`, `hook_failed` events and `hooks.log` |
| `ownedPaths` | The spec's owned paths, `alsoEditable`, shared docs | Files the branch changed against main, and `reverted_*` events |
| `mergeGate` | `mergeGate` in `src/merge/gate.ts`, called with the profile's merge policy, the reviewers' risk and verdicts, and the branch's diff | The engine's `gate_hold` and `merged` events, when the run got that far |

`mergeGate` is called, never copied. With no GitHub the harness passes no checks and `required` from the policy, or `[]`.

## What isn't covered

- No GitHub: no real PR, no required checks, no CI, no merge. The merge gate's verdict is what the code would decide on the branch's facts, not something the engine did.
- Claude only. No Codex.
- One run per profile. No variance study, so a result is one sample.
- The serve's HOME links `~/.claude`, `~/.claude.json`, `~/.gitconfig`, `~/.local` and the keychain so Claude can log in. Orbit's personal config is out, but the user's Claude skills and settings are in.
- Owned-path enforcement is recorded from what each run did. No profile forces an edit outside its owned paths.
- Findings from the runs are recorded, not fixed.
