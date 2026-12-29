# Troubleshooting

A blocked task shows in Needs you. Open its thread to read why it stopped. Fix the cause, then press `a` to retry or `r` to drop it.

If the thread doesn't explain it, run `orbit doctor` to check your setup. `.orbit/state/log.jsonl` records every session, tool call, check and git command.

## An agent stuck in a loop

> The worker ran "bun test" 8 times with the same input, so Orbit stopped the build stage.

**Why.** The agent kept making the same call and changed no file in between. At the 4th identical call, Orbit interrupted it and told it to try something else. At the 8th, Orbit stopped the stage.

**What to do.** Run the call yourself to see what the agent saw. Fix what it was stuck on, then retry. Running tests again after an edit doesn't count, because an edit resets the count.

## An agent that hangs or stops

> The agent didn't start within 2 minutes.

**Why.** The agent took too long to get going. A problem with its login or adapter can cause this.

**What to do.** Run `orbit doctor`, fix what it reports, then retry.

> The agent sent nothing for 30 minutes, so Orbit stopped the turn.

**Why.** The agent hung, or it ran one command that printed nothing for that long.

**What to do.** Look at the last tool call in the thread, then retry.

> The agent stopped: it hit its output token limit (max_tokens).

**Why.** The agent ended its own turn. The other two reasons are `it refused the request (refusal)` and `it hit its limit on model requests in one turn (max_turn_requests)`.

**What to do.** Retry. If it stops the same way, give the task another model with [`/model`](tasks-and-threads.md#changing-the-model-for-a-task), or ask the orchestrator to split it into smaller tasks.

> The agent's connection closed.

**Why.** The agent crashed. Anything it printed as it went down follows, under `The agent's stderr:`.

**What to do.** Nothing at first: Orbit [tries again](#restarts-and-outside-errors) by itself. If the task then blocks, the printed error is the place to start.

## Restarts and outside errors

### An error Orbit tries again

> GitHub error, trying again in 30s (1 of 3): ...

**Why.** The problem came from outside the task. The line starts with `Network error`, `Agent error` or `GitHub error`. Orbit runs the stage again after 30 seconds, then 60, then 120. These tries don't use up the task's fix rounds, reviews or send-backs.

**What to do.** Wait. If the last try fails too, the task blocks and its message ends with `Orbit tried again 3 times before blocking.` Check your connection, `gh auth status` and the agent's service, then retry.

Orbit doesn't do this for the task's own failures, such as failed checks, a merge conflict or a spent budget. An error in the middle of a review isn't waited out either: the reviewer gets one more try straight away.

### After Orbit quits or crashes

> Orbit closed while this was at build. It carried on from there.

**Why.** Quitting or a crash stops the agents, but each task is saved. When you start Orbit again, every task that was working starts its stage again:

- A spec is drafted again.
- A build or review joins the queue again, in the same worktree with the edits made so far.
- A merge runs again.

**What to do.** Start Orbit again in the same repo. Blocked tasks and questions still wait for you. If you'd run `orbit halt`, nothing carries on until `orbit halt --lift`.

## The spec agent and your checkout

> The spec agent is read-only, but src/app.ts changed in your checkout during its turn. Orbit left your files as they are. Check them, then retry.

> The spec agent is read-only, but HEAD in your checkout moved from 1a2b3c4 to 5d6e7f8 during its turn. This may be your own commit or pull, or a hook. Check it, then retry.

**Why.** The spec agent reads your checkout, and it isn't allowed to change it. Orbit can't tell your edit, commit or pull from the agent's, so any of them fails the step.

**What to do.** Check that the change is yours, then retry. To keep working while specs are drafted, use a second clone or worktree. Orbit's own update of your base branch after a merge doesn't count.

## A usage limit

> Claude is out of quota until 19:54

**Why.** The agent's account has hit its usage limit. When the agent gives no time, the task blocks with a message that starts `Claude usage limit:`.

**What to do.** See [Usage limits](agents.md#usage-limits).

## Config that stops Orbit launching

> .orbit/config.json: budget.totalTokens is "20m". It must be a number of 0 or more.

**Why.** Orbit won't guess at a setting that decides who runs, what merges or what you spend. It prints every problem of this kind and exits. These stop it:

- an agent name Orbit doesn't know, in any role
- a `lifecycle:`, `lifecycles:` or `workflows:` block that breaks a rule, or `lifecycle:` or `lifecycles:` next to `stages:` or `merge:`
- a `useBriefForSmallTasks` under `stages.spec` that isn't `true` or `false`
- a bad `commits`, `proof`, `autonomy` or `budget`
- some [old names](#a-setting-has-a-new-name)

**What to do.** Fix the file and key it names, then start Orbit again. `orbit doctor` lists the same problems.

> Orbit didn't start (exit 1). The error is above. Your agents are still running.

**Why.** A config file that isn't valid YAML or JSON causes this. The error above the message says where it breaks.

**What to do.** Fix the file, then press Enter to try again.

## Config entries Orbit skips

> .orbit/workflow.yaml: done.checkRetries isn't a whole number, 0 or above, so it's 1.

**Why.** The entry has the wrong shape or an old name, but Orbit can run without it. The chat says so in red at launch, and `orbit doctor` warns about it.

**What to do.** Fix the entry, then `/reload`. Until then, Orbit uses this instead:

| Bad entry | What Orbit uses |
| --- | --- |
| `hooks.taskDone`, `hooks.taskBlocked`, `hooks.worktreeSetup` | No hook |
| `hooks.postMerge` | The built-in one |
| `maxReviews` on a review stage, `done.checkRetries` | The default |
| `orchestrator.compactAtTokens`, `checks.timeoutMinutes`, `checks.concurrency`, `keepAwake`, `workers.startOverlappingTasks`, `roadmap`, `adr` | The value in your other `config.json`, else the default |
| `orchestrator.foundIssues`, `orchestrator.reviewNits` | `"roadmap"`, at every autonomy level. A bad value in the repo's file doesn't count when your personal one sets it |
| `pruneTasksAfterDays`, `tui.threads`, `tui.notify`, `tui.downloadParsers` | The default |
| `done.criteria` | No criteria for something that isn't a list. In a list, only the bad entries are skipped |
| `sharedDocs`, `done.docsToKeepCurrent` | The default for something that isn't a list. In a list, only the bad entries are skipped |
| `owned.alsoEditable` | An empty list. In a list, only the bad entries are skipped |
| An entry in `mcpServers`, `orchestrator.mcpServers`, `skills`, `plugins` or `modelSkills` | The rest of the list. An unknown role is ignored, and the entry stays |
| `orchestrator.useAgentsOwnMcpServers`, `orchestrator.pickSkillsForTasks` | Off |
| An unknown key under `instructions.rules`, such as `nevr` | Nothing for that key. The `always` and `never` rules still apply |
| `tui.icons`, `tui.keys` | The default for that icon or key |
| `editor` | `$EDITOR` |
| `orchestrator.editableFolders` | The folders that are written in full |
| [An old name](#a-setting-has-a-new-name) | The default, unless the new name is set too |
| `workers.max` | The default |
| `workers.maxAcrossRepos` | No shared limit |
| `workers.maxAcrossReposWhenQuiet` | No extra tasks |
| `holdNewWorkWhenMachineBusy` | Off |

## A setting has a new name

> .orbit/config.json: budget.task is now budget.tokensPerTask.

**Why.** Orbit never reads a setting's old name, even when the new one is missing. It stops at launch where ignoring your value would loosen a limit, or where any key it doesn't know already stops it. The rest only warn, and Orbit runs as if you hadn't set them.

**What to do.** Change the key in the file the message names. The values are the same as before. If Orbit is running, `/reload`.

These stop Orbit launching:

| File | Old name | New name |
| --- | --- | --- |
| Either `config.json` | `budget.task` | `budget.tokensPerTask` |
| Either `config.json` | `budget.run` | `budget.totalTokens` |
| `.orbit/workflow.yaml` | `on` in a named workflow | `target` |
| `.orbit/workflow.yaml` | `proof.test` | `proof.command` |
| `.orbit/workflow.yaml` | `proof.tests` | `proof.testFiles` |
| `.orbit/workflow.yaml` | `proof.exempt` | `proof.exemptCommitTypes` |
| `.orbit/workflow.yaml` | `required` in a merge policy | `requiredChecks` |
| `.orbit/workflow.yaml` | `cooldown` in a merge policy | `cooldownMinutes` |
| `.orbit/workflow.yaml` | `smallTasks` on a `spec` stage in `lifecycle:` or `lifecycles:` | `useBriefForSmallTasks` |

These only warn:

| File | Old name | New name |
| --- | --- | --- |
| Either `config.json` | `checks.minutes` | `checks.timeoutMinutes` |
| Either `config.json` | `models` | `modelSkills` |
| Either `config.json` | `orchestrator.useRelevantSkills` | `orchestrator.pickSkillsForTasks` |
| Either `config.json` | `orchestrator.agentMcpServers` | `orchestrator.useAgentsOwnMcpServers` |
| Either `config.json` | `orchestrator.compactAt` | `orchestrator.compactAtTokens` |
| Either `config.json` | `workers.sharePaths` | `workers.startOverlappingTasks` |
| Your personal `config.json` | `workers.maxWhenQuiet` | `workers.maxAcrossReposWhenQuiet` |
| Your personal `config.json` | `holdWhenBusy` | `holdNewWorkWhenMachineBusy` |
| Your personal `config.json` | `pruneAfterDays` | `pruneTasksAfterDays` |
| Your personal `config.json` | `writeFolders` | `orchestrator.editableFolders` |
| `.orbit/workflow.yaml` | `shared` | `sharedDocs` |
| `.orbit/workflow.yaml` | `done.docs` | `done.docsToKeepCurrent` |
| `.orbit/workflow.yaml` | `stages.spec.smallTasks` | `stages.spec.useBriefForSmallTasks` |

**Check `pruneAfterDays` before you start Orbit.** With only the old name set, Orbit removes done and dropped tasks after 30 days, the default, each time it starts.

## The screen stops updating

**Why.** Orbit couldn't draw a frame, so the last good one stays up. It keeps trying by itself.

**What to do.** Give it a few seconds. If it stays stuck, look in `.orbit/state/log.jsonl` for a `tui` line with the event `error`, then quit and start Orbit again. Your tasks carry on.
