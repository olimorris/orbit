# Troubleshooting

A blocked task shows in Needs you. Open its thread to read why it stopped. Fix the cause, then press `a` to retry or `r` to drop it.

If the thread doesn't explain it, run `orbit doctor` to check your setup. `.orbit/state/log.jsonl` records every session, tool call, check and git command.

## An agent stuck in a loop

> The worker ran "bun test" 8 times with the same input, so Orbit stopped the build stage.

**Why.** The agent kept making the same call and changed no file in between. At the 4th identical call, Orbit interrupted it and told it to try something else. At the 8th, Orbit stopped the stage.

**What to do.** Run the call yourself to see what the agent saw. Fix what it was stuck on, then retry. Running tests again after an edit doesn't count, because an edit resets the count. Nor does a worker rerunning Orbit's checks after files changed, whether by an edit, a script or anything else. Calls to run Orbit's checks made while Orbit reloads don't count either.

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

## An added agent and the sandbox

These are about [an agent you added](agents.md#add-another-agent) to `addedAgents`.

> opencode can't start, because only the sandbox holds it and Node.js isn't on PATH, and srt runs on it. Install the latest Node.js from https://nodejs.org, and check that `node --version` prints it.

**Why.** The agent never runs without a working sandbox. It can't run in a repo you listed in [`reposWithoutSandbox`](agents.md#turn-it-off-for-a-repo), or when [the sandbox is off](#the-sandbox-is-off) for another reason. The review goes to its `fallback`, or the task blocks when there's none.

**What to do.** Do what the message says, run `orbit doctor --all`, then retry. In a listed repo, use another reviewer.

> The sandbox refused api.example.com (`allowedSites`), and a write to ~/.local/share/my-agent (`writableFolders`). If my-agent needs that, set the key in brackets in its `addedAgents` entry in ~/.config/orbit/config.json, then /reload.

**Why.** The agent failed, and the sandbox had stopped it doing something. That may not be the cause: an agent can try a site it doesn't need.

**What to do.** Add the site or folder if the agent needs it, run `/reload`, then retry. See [Find its sites and folders](agents.md#find-its-sites-and-folders).

## Restarts and outside errors

### An error Orbit tries again

> GitHub error, trying again in 30s (1 of 3): ...

**Why.** The problem came from outside the task. The line starts with `Network error`, `Agent error` or `GitHub error`. Orbit runs the stage again after 30 seconds, then 60, then 120. These tries don't use up the task's fix rounds, reviews or send-backs.

**What to do.** Wait. If the last try fails too, the task blocks and its message includes `Orbit tried again 3 times before blocking.`, then says what to do. Check your connection, `gh auth status` and the agent's service, then retry.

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

## The sandbox is off

> Sandbox off · srt's files are missing. Claude's orchestrator, spec, helper and reviewer sessions, Claude workers and checks still run, the agents held only by their own locks, so the system isn't stopping their writes. Reinstall Orbit: `bun install -g --force @olimorris/orbit`. Run `orbit sandbox setup` to check again.

**Why.** The [sandbox](agents.md#sandbox) can't run on this machine. `srt` is the program that makes it. Claude and Antigravity carry on with their own guard, checks run as they would in your terminal, and [an agent you added](#an-added-agent-and-the-sandbox) doesn't start. So a script in the repo that an agent or a check sets off could change your files. The chat says this once each time Orbit starts, and `orbit doctor` says it too.

**What to do.** It depends on what the message names:

| Message | Fix |
| --- | --- |
| `srt's files are missing` | Reinstall Orbit: `bun install -g --force @olimorris/orbit`. In a clone, run `bun install` in Orbit's folder |
| `srt ... is installed, and this Orbit runs only ...` | The same |
| `Node.js isn't on PATH` | Install [Node.js](https://nodejs.org) 22.12 or newer |
| `Node.js ... is too old` | Update Node.js to 22.12 or newer |
| `the Node.js on PATH (...) doesn't run` | Run `node --version` in your home folder and fix what it says. With a version manager, set a default version |
| `srt didn't run a write it should allow` | If Orbit is itself inside a sandbox, start it outside: one can't run inside another. Otherwise reinstall Orbit |
| `srt let through a write it should refuse`, or `srt couldn't be checked` | Reinstall Orbit. If it comes back, [open an issue](https://github.com/olimorris/orbit/issues/new) |

On Linux, the message says to run `orbit sandbox setup`, which installs what's missing. If the sandbox still doesn't work, see [when setup fails](#orbit-sandbox-setup-fails).

Run `orbit sandbox setup` to check again. On a Mac it changes nothing. `orbit doctor --all` also says `on` once it's fixed. The next agent or check is then in the sandbox, with no restart, unless the fix changed your PATH. The orchestrator is already running, so it needs a `/restart`.

### On, but GitHub is shut

> Sandbox on · Claude's orchestrator, spec and helper sessions run inside it, but none can open other sites or GitHub: srt didn't refuse a write to GitHub. Reinstall Orbit: `bun install -g --force @olimorris/orbit`. Run `orbit doctor --all` to check again.

**Why.** Before a session that can reach GitHub starts, Orbit checks that the sandbox refuses a write there. This time it didn't, or the part that opens the web is broken. So Orbit shut GitHub, instead of letting a script use your login. The sandbox still stops every write to your files. With no [list of sites](agents.md#limit-the-sites-agents-can-reach), the agent reaches only its own sites. With one, it reaches the rest of the list, and the message says `none can open GitHub`.

An added agent whose `allowedSites` names GitHub gets the same. The reason in the task's thread starts with `The sandbox can't stop writes to GitHub here`.

**What to do.** Reinstall Orbit, then run `orbit doctor --all`. The next session can open GitHub again. If it comes back, [open an issue](https://github.com/olimorris/orbit/issues/new) with the message.

To run without it in one repo, and lose the warning there, [turn it off](agents.md#turn-it-off-for-a-repo). That takes both settings.

## The sandbox refused the orchestrator

> The sandbox refused the orchestrator a write to `~/Notes` (`orchestrator.sandboxAllows.writableFolders`). If it needs that, add it to the setting in brackets in ~/.config/orbit/config.json, then /restart.

**Why.** The orchestrator runs in the [sandbox](agents.md#sandbox), and so do the command-line tools it runs. So do a few MCP servers, such as the repo's own. [Yours run outside](skills-and-tools.md#servers-that-run-outside-the-sandbox). Something inside tried something that isn't open. The chat says each one once. Writes inside a repo's `.git/objects` count as one, however many files they were for.

**What to do.** If the tool worked anyway, nothing. A program can try something it doesn't need. Git often tries to write to `.git/objects`, and the chat leaves out the tries known to be harmless. `.orbit/state/log.jsonl` has every path.

If you need the tool, the orchestrator can offer the change. It says what was blocked and shows you the diff, and Orbit writes it only if you pick yes. Then run `/restart`. If it hasn't offered, ask it to.

You can still make the change by hand. If you trust the tool, add what the message names to the setting in brackets, then run `/restart`. [The guide has an example](agents.md#open-more-for-the-orchestrators-tools), and says what a script could then do.

- **A port, "if it's on this computer":** macOS doesn't say which machine the connection was for. The setting opens ports on your own machine only.
- **"No setting opens that":** the sandbox never opens it to the orchestrator, such as a file in the repo or Orbit's own config. For a change to the repo, ask for a task.
- **You already listed it:** check for a warning about the entry, and run `/restart`. `/reload` alone doesn't reach the orchestrator. A socket entry that is a folder, or Orbit's own socket, is dropped with no warning.
- **On Linux, a tool says `Read-only file system` or `Operation not permitted` and the chat says nothing:** Linux reports no refused write. If the tool needs a folder, add it to `writableFolders`, unless the tool is `gh`: [renew its login](#a-gh-login-that-has-run-out) instead. A Unix socket [can't be opened there](agents.md#what-doesnt-work-on-linux).
- **On a Mac, a tool says `Operation not permitted` and the chat says nothing:** macOS doesn't report everything, such as a tool that opens an app. No setting allows that. The same goes for a tool that ends at once with exit code 134, which is what one from a Mac app with its own sandbox does. If it has an MCP server, [add that](skills-and-tools.md#servers-that-run-outside-the-sandbox) to your personal config. Otherwise you can [turn the sandbox off](agents.md#turn-it-off-for-a-repo) for the repo.

### A `gh` login that has run out

> Orbit couldn't renew gh's login. If gh's login has run out, run `gh auth status` in a terminal outside Orbit to renew it. If that doesn't work, run `gh auth login` there.

**Why.** Some `gh` logins expire after about 8 hours. While Orbit is open, it has `gh` renew yours outside the sandbox just before it runs out, and says nothing when that works. You see this message when three tries in a row fail, such as when you're offline, or at once when GitHub rejects the renewal. Orbit keeps trying every 5 minutes, and doesn't repeat the message until a renewal has worked.

If the login runs out before Orbit can renew it, a `gh` call in the sandbox says this:

> Skipped refreshing the token of account you on github.com because gh's state directory (/home/you/.local/state/gh) is not writable. The token has expired or is about to expire. To fix this, grant gh write access to that directory. If gh is running in a sandbox, you may need to run `gh auth status` outside of it.

Newer versions of `gh` can also say `because gh could not store credentials`. Each call then fails with `HTTP 401`. On a Mac, the chat may say this too:

> The sandbox refused the orchestrator a write to `~/.local/state/gh`. If gh's login has run out, run `gh auth status` in a terminal outside Orbit to renew it. If that doesn't work, run `gh auth login` there.

To renew a login, `gh` writes to its own folders, which the sandbox keeps shut. `gh` can write there for other reasons, so if it still works, do nothing.

**What to do.**

1. Run `gh auth status` in a terminal outside Orbit. That renews the login.
2. If it doesn't, run `gh auth login`.

Don't add `~/.local/state/gh` or `~/.config/gh` to `writableFolders`, even though `gh` says to grant it access. With only the first open, an older `gh` can use up the old login, fail to save the new one and log you out. With `~/.config/gh` open, any script the orchestrator runs could change your `gh` login and settings.

## An MCP server didn't start

> The MCP server "notes" didn't start: it ended with exit code 1. It said: Error: NOTES_KEY isn't set

**Why.** Orbit started one of [your own servers](skills-and-tools.md#servers-that-run-outside-the-sandbox) for the orchestrator, and it failed. The orchestrator and its other servers carry on. The values in the entry's `env` are shown as `…`.

**What to do.** Fix what the message says, then run `/new`. If you changed `config.json`, run `/reload` first.

| Message | Fix |
| --- | --- |
| `there's no command "..."` | Install it, or put its full path in `command` |
| `it ended with ...` | Run the command in your home folder, which is where Orbit starts it. If it needs the repo, put the repo's full path in `args` |
| `hasn't answered in 30 seconds` | A first run can be slow, such as `npx` downloading a package. Run `/new` to try again |
| `stopped: ...` | It started, then ended. Its tools fail until you run `/new` |

## The sandbox may be why this failed

> `bun run build` failed. The sandbox may be why this failed: it refused a write to dist/index.js. If this repo can't be built inside the sandbox, add it to `reposWithoutWorkerSandbox` in ~/.config/orbit/config.json, then /reload.

**Why.** A check or a worker failed, and the [sandbox](agents.md#sandbox) had stopped it doing something. That may not be the cause: a program can try a write it doesn't need. The message names the site or file when macOS says which. For some, such as Docker or a program with its own sandbox, it can only say that something was refused. On Linux it never names a file, because nothing there reports a refused write.

**What to do.** It depends on what was refused:

- **A file the task should own:** reply in the task's thread and ask for the path to be added.
- **A folder that a check always writes, such as `dist/`:** add it to [`owned.alsoEditable`](configuration.md#settings), or have the check write to `$TMPDIR`.
- **A new file on Linux that only a pattern covers:** have the task own its folder. [The guide has the rest](agents.md#what-doesnt-work-on-linux) of what's different there.
- **A site, a browser, Docker or another sandbox:** no setting opens these. [Turn the sandbox off](agents.md#turn-it-off-for-a-repo) for the repo's workers and checks, then retry.

If the sandbox stops the task, Orbit [asks whether to turn it off](agents.md#turn-it-off-for-a-repo), once for each repo. A yes needs no edit, reload or retry.

When such a check fails on the base commit too, Orbit doesn't create a task to fix the base, because its code may be fine.

> The sandbox never opens .vscode, so the worker can't write there, though the task owns it.

**Why.** Files like this set up programs that run later, outside the sandbox. [The guide lists them](agents.md#what-may-not-work-inside-it).

**What to do.** Make that edit yourself, or turn the sandbox off for the repo's workers and checks.

## The task's owned paths need a change

> The worker can't go on: the task's owned paths need a change.
>
> - `docs/api`: Orbit made an empty file at `docs/api`, because the task owns it by its bare name. If it's meant to be a folder, own `docs/api/**`.
>
> The worker's reason: I can't make the folder docs/api.

**Why.** The worker named a path it couldn't make, write or replace, and the task's owned paths are the reason. The sandbox can stay on.

| What's wrong with the path | Where |
| --- | --- |
| The task doesn't own it | Any system |
| Orbit made an empty file there. It can't tell a new folder from a file by its bare name | Linux |
| The task owns the file and not its folder, so it can't be deleted, renamed or replaced | Linux |
| It's a new file that only a pattern such as `src/*.ts` covers | Linux |

**What to do.** The orchestrator can add the path the message names and send the task back. To ask for it yourself, reply in the task's thread.

## `orbit sandbox setup` fails

> The sandbox doesn't work on this machine: srt didn't run a write it should allow: the system refused it a user namespace.

**Why.** Something on this Linux machine still stops the sandbox. Your tasks still run, outside the sandbox. An agent you added doesn't start. Setup has run on a real Ubuntu 24.04.5 machine, and the sandbox check passed. Other machines may have causes that aren't listed here.

**What to do.** It depends on what setup says:

| Message | What it means |
| --- | --- |
| `... already has an AppArmor profile for /usr/bin/bwrap` | Ubuntu, another program or you added a profile. Orbit never changes it, and the sandbox may not work with it. Ubuntu's own `bwrap-userns-restrict` probably stops it. Find out what needs that profile before you change it |
| `Orbit can't read ..., so it can't tell whether bwrap already has an AppArmor profile` | A file in `/etc/apparmor.d` is closed to you. Look in it with `sudo`. If it has nothing for `bwrap`, make it readable and run setup again |
| `The bwrap on your PATH is ...` | Orbit only adds a profile for `/usr/bin/bwrap`. Put `/usr/bin` first on your PATH, or remove the other one |
| `apt can't install ...` | Its package lists may be out of date. Run `sudo apt-get update`, then setup again |
| `apt would remove ...` | The packages clash with something you have. Sort that out with `apt` first |
| `This step failed:` | `sudo` or the command itself failed, and its own message is above. Setup lists what it completed and what it didn't run. Fix the cause and run it again |
| `... still not on your PATH` | `apt` put it in `/usr/bin`. Add that to your PATH |
| `Orbit can only set up a Linux machine that has apt` | Install what it names in your system's own way, then run setup again to check |
| `the system refused it a user namespace` | If setup named no other profile, reinstall Orbit's: run `orbit sandbox undo`, then `orbit sandbox setup` |
| A message about `srt's files` or Node.js | The same fix as on a [Mac](#the-sandbox-is-off) |

**To go back,** run `orbit sandbox undo`. It removes the profile and the packages that setup added, after you type `yes`. If you've edited the profile, it stays. Unload it with `sudo apparmor_parser -R /etc/apparmor.d/orbit-bwrap`, then delete the file.

## Config that stops Orbit launching

> .orbit/config.json: budget.totalTokens is "20m". It must be a number of 0 or more.

**Why.** Orbit won't guess at a setting that decides who runs, what merges or what you spend. It prints every problem of this kind and exits. These stop it:

- an agent name Orbit doesn't know, in any role. That includes [one you added](agents.md#add-another-agent) whose entry was [skipped](#config-entries-orbit-skips)
- a `lifecycle:`, `lifecycles:` or `workflows:` block that breaks a rule, or `lifecycle:` or `lifecycles:` next to `stages:` or `merge:`
- an `advance` under `stages.spec` that isn't `auto`, `approve` or `delegate`
- a `useBriefForSmallTasks` under `stages.spec` that isn't `true` or `false`
- a top-level key in `workflow.yaml` that Orbit doesn't know, such as `stagess`. A key used only to hold a YAML anchor counts too
- a value in `workflow.yaml` that must be a list and isn't: `checks`, `reviewers`, `instructions.skills`, `instructions.rules.always` or `instructions.rules.never`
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
| An entry in `addedAgents` | The rest of the list. If a role names the skipped agent, Orbit won't launch |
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
| `instructions.rules` in `workflow.yaml` that isn't a map | No rules. The rest of the instructions still apply |
| `tui.icons`, `tui.keys` | The default for that icon or key |
| `editor` | `$EDITOR` |
| `orchestrator.editableFolders` | The folders that are written in full |
| `orchestrator.sandboxAllows` | The entries that are right. A wrong one opens nothing |
| [An old name](#a-setting-has-a-new-name) | The default, unless the new name is set too |
| `workers.max` | The default. A bad value in the repo's file doesn't count when your personal one sets a valid value |
| `workers.maxAcrossRepos` | No shared limit |
| `workers.maxAcrossReposWhenQuiet` | No extra tasks |
| `holdNewWorkWhenMachineBusy` | Off |
| `reposWithoutSandbox`, `reposWithoutWorkerSandbox` | The folders that are written in full. The sandbox stays on everywhere else |
| `allowedSitesForAllButWorkersAndReviewers` | The entries that are host names. With none, those agents reach only their own sites |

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
