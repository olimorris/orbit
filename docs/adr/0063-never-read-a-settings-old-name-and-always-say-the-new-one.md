---
date: 2026-12-28
topics: ["config"]
paths: ["src/config/**"]
amended_by: [85]
---

# Never read a setting's old name, and always say the new one

## Context

Many settings had names that didn't say what they do. `budget.run` doesn't say it counts tokens, and `shared` doesn't say what's shared. 20 of them get new names.

Files out there still hold the old names. Dropped without a word, a user's token budget would go with nothing to show for it. Read as an alias, the old name would stay in the code and in people's files for good, and the two could disagree.

## Decision

Orbit never reads an old name, even when the new one is missing. It always says the new one: `budget.task is now budget.tokensPerTask`.

By default that's a warning, in the chat and in `orbit doctor`, and Orbit runs as if the setting weren't there. It stops launch instead in two cases:

- **Ignoring the value would loosen a limit.** That's the token budgets, and the merge policy's checks and wait.
- **An unknown key in that place already stops launch.** That's `proof:`, `workflows:` and the stages of a written `lifecycle:` or `lifecycles:`. So `smallTasks` warns under `stages.spec` and stops launch in a written lifecycle. The top of `workflow.yaml` is the exception: an unknown key there stops launch, and `shared` still warns ([0085](0085-stop-launch-on-an-unknown-top-level-key-in-workflow-yaml.md)).

`update_config` follows the same split: it lists a warning in its question, and refuses a change that would stop launch.

`src/config/renamed.ts` holds every old name in one table, with its file and new name. The checks read it, so a later rename is one more row. A name read only from the personal `config.json` is reported only there.

| File | Old | New | With the old name |
| --- | --- | --- | --- |
| `config.json` | `budget.task` | `budget.tokensPerTask` | Stops launch |
| `config.json` | `budget.run` | `budget.totalTokens` | Stops launch |
| `config.json` | `checks.minutes` | `checks.timeoutMinutes` | Warns |
| `config.json`, personal | `workers.maxWhenQuiet` | `workers.maxAcrossReposWhenQuiet` | Warns |
| `config.json`, personal | `holdWhenBusy` | `holdNewWorkWhenMachineBusy` | Warns |
| `config.json` | `models` | `modelSkills` | Warns |
| `config.json` | `orchestrator.useRelevantSkills` | `orchestrator.pickSkillsForTasks` | Warns |
| `config.json` | `orchestrator.agentMcpServers` | `orchestrator.useAgentsOwnMcpServers` | Warns |
| `config.json` | `orchestrator.compactAt` | `orchestrator.compactAtTokens` | Warns |
| `config.json` | `workers.sharePaths` | `workers.startOverlappingTasks` | Warns |
| `config.json`, personal | `pruneAfterDays` | `pruneTasksAfterDays` | Warns |
| `workflow.yaml` | `workflows.<name>.on` | `workflows.<name>.target` | Stops launch |
| `workflow.yaml` | `proof.test` | `proof.command` | Stops launch |
| `workflow.yaml` | `proof.tests` | `proof.testFiles` | Stops launch |
| `workflow.yaml` | `proof.exempt` | `proof.exemptCommitTypes` | Stops launch |
| `workflow.yaml` | `shared` | `sharedDocs` | Warns |
| `workflow.yaml` | `done.docs` | `done.docsToKeepCurrent` | Warns |
| `workflow.yaml` | `smallTasks` on a spec stage | `useBriefForSmallTasks` | Warns under `stages.spec`. Stops launch in `lifecycle:` and `lifecycles:` |
| `workflow.yaml` | `required` on a merge policy | `requiredChecks` | Stops launch |
| `workflow.yaml` | `cooldown` on a merge policy | `cooldownMinutes` | Stops launch |

The table in the code also holds `writeFolders`, which became `orchestrator.editableFolders` before this.

`task.json` keeps its field names: `smallTasks`, and the merge policy's `required` and `cooldown`. Users don't write that file, and a task saved before the renames has to carry on.

The rules for naming a new setting are in `AGENTS.md`. ADRs before this one use the old names, and the table above maps them.

## Alternatives rejected

- **Read both names for a while.** Someone has to remember to take the old one out, and until then two keys can set one thing.
- **Rewrite the user's files.** Orbit writes config only after the user says yes to a diff ([0034](0034-let-the-orchestrator-change-config-after-you-confirm.md)).
- **Stop launch for all of them.** A renamed tidy-up setting isn't worth keeping someone out of Orbit.

## Consequences

- Easier: a config file reads on its own, and nobody loses a setting in silence.
- Harder: an update can stop Orbit starting until the user edits a file. Every `config.json` that `orbit init` wrote before this has both old budget names, so it does.
- A setting that warns goes back to its default until it's renamed. For `pruneAfterDays`, that's 30 days.
