# Configuration

Look up a setting here: what it takes, its default and the page that explains it. `orbit config --verbose` shows every setting, the value in use and where it came from. To change one, edit the file, or ask the orchestrator in the chat. It shows you a diff, and nothing is written until you say yes.

## Where settings live

| File | Holds | Commit it? |
| --- | --- | --- |
| `.orbit/workflow.yaml` | How the repo's tasks run: [workflow settings](#workflow-settings) | Yes |
| `.orbit/config.json` | Your [settings](#settings) for this repo | No. Orbit keeps it out of git |
| `~/.config/orbit/config.json` | Your personal [settings](#settings), for every repo | Not in a repo |
| `.orbit/spec.md` | The template every spec follows. Optional: without it Orbit uses `~/.config/orbit/spec.md`, then its own | Yes |

[Memory](chat.md#memory) has its own files. `orbit init` copies `~/.config/orbit/workflow.yaml` into a new repo when you have one. Nothing else reads that copy.

**Which file wins.** Your personal `config.json` wins over the repo's, one setting at a time.

- `skills`, `plugins` and MCP servers merge by name, and `modelSkills` by agent and model. Your personal entry replaces the repo's.
- If your personal file changes `orchestrator.agent` or `helper.agent` and sets no model, the repo's model for it is dropped.
- `addedAgents`, `tui`, `editor`, `pruneTasksAfterDays`, `orchestrator.editableFolders`, `orchestrator.sandboxAllows`, `workers.maxAcrossRepos`, `workers.maxAcrossReposWhenQuiet`, `holdNewWorkWhenMachineBusy`, `reposWithoutSandbox`, `reposWithoutWorkerSandbox` and `allowedSitesForAllButWorkersAndReviewers` are read from your personal file only.

**Bad values.** [Some stop Orbit launching](troubleshooting.md#config-that-stops-orbit-launching), such as an agent it doesn't know, an unknown top-level key in `workflow.yaml` or text where a list of checks belongs. It [skips most others](troubleshooting.md#config-entries-orbit-skips) and uses the default. `orbit doctor` names the file and key.

**Old names.** Orbit never reads a setting by a name it used to have. It [tells you the new one](troubleshooting.md#a-setting-has-a-new-name).

## When a change takes effect

**A change you said yes to in the chat.** You type nothing. If it needs a reload, Orbit reloads by itself about 10 seconds later, once running checks have finished. The chat says so: `Orbit wrote .orbit/workflow.yaml. Orbit will reload by itself to apply it, once T3's checks finish.` See [Reload](updating.md#after-a-config-change).

**A file you edited yourself.** Orbit doesn't watch the files. Type `/reload` when the table says a change needs one.

**Your personal file.** Only the Orbit you said yes in reloads. Type `/reload` in each other open Orbit.

| Setting | A change counts |
| --- | --- |
| `budget`, `orchestrator.editableFolders` | Now |
| `editor` | The next time you press the key |
| `skills`, `modelSkills`, `plugins` | When the next stage agent session starts. An open session keeps what it has |
| `skills` entries that name `orchestrator` | After a reload or restart, in the orchestrator's next session. `/new` starts one |
| `orchestrator.sandboxAllows` | In the orchestrator's next session: after a restart, or a reload and then `/new`. Its session carries on through a reload with what it started with |
| `allowedSitesForAllButWorkersAndReviewers`, `reposWithoutSandbox` | After a reload or restart. For the orchestrator, the same as the row above |
| `autonomy` | Partly now. Who gets a stopped task and where your reply in a thread goes change at once. The [switches the level fills](autonomy.md) change after a reload or restart: `advance`, the merge limits, `foundIssues`, `reviewNits` and `owned.alsoEditable` |
| `addedAgents` | After a reload or restart. A session that's already open keeps the sites and folders it started with |
| `reposWithoutWorkerSandbox` | At once when you say yes to [Orbit's question](agents.md#turn-it-off-for-a-repo), for each new worker session and check. After a reload or restart when you edit the file |
| Everything else | After a reload or restart |

A task keeps the stages it started with, so a change to them reaches only new tasks. See [How a task moves](lifecycles.md#how-a-task-moves).

## Settings

These go in either `config.json`, unless the row says personal file only.

| Setting | Values | Default |
| --- | --- | --- |
| `autonomy` | `"hands-on"`, `"balanced"` or `"hands-off"`: [how often Orbit comes to you](autonomy.md) | `"balanced"` |
| `defaultAgent` | `"claude"` or `"codex"`: [the agent for every role that names none](agents.md#the-default-agent) | `"claude"` |
| `addedAgents` | A list of `{ name, command, allowedSites?, writableFolders?, allowLocalPorts?, allowSystemCertificateCheck? }`: [other ACP agents](agents.md#add-another-agent) that can review, inside the sandbox. Personal file only | None |
| `orchestrator.agent` | `"claude"` or `"codex"` | `defaultAgent` |
| `orchestrator.model` | A [model](chat.md#orchestrator-model) the agent offers | The agent's own |
| `orchestrator.effort` | An effort the agent offers, such as `"low"`, `"medium"` or `"high"` | The agent's own |
| `orchestrator.instructions` | [Instructions](lifecycles.md#instructions), as text or a block | None |
| `orchestrator.compactAtTokens` | Tokens, a whole number of 0 or more. Past it, Orbit compacts the orchestrator's context. `0` turns it off | `120000` |
| `orchestrator.foundIssues` | `"ask"`, `"roadmap"` or `"task"`: what happens to [issues found along the way](autonomy.md#issues-found-along-the-way) | The [autonomy](autonomy.md) level's: `"roadmap"` at `balanced` |
| `orchestrator.reviewNits` | `"ignore"`, `"roadmap"` or `"task"`: what happens to [review nits](autonomy.md#review-nits) | `"roadmap"` |
| `orchestrator.pickSkillsForTasks` | `true` or `false`: whether it [picks skills for a task](skills-and-tools.md#skills-for-one-task) itself | `false` |
| `orchestrator.mcpServers` | A list of [MCP servers for the orchestrator](skills-and-tools.md#mcp-servers-for-the-orchestrator) only | None |
| `orchestrator.useAgentsOwnMcpServers` | `true` or `false`: whether it keeps [the agent's own MCP servers](skills-and-tools.md#mcp-servers-from-the-agent-itself) | `false` |
| `orchestrator.editableFolders` | A list of folders [outside the repo](chat.md#files-outside-the-repo) where the orchestrator may propose file changes, each absolute or starting with `~/`. You always see the diff and say yes before Orbit writes. With none listed, nothing outside the repo can be written. Personal file only | None |
| `orchestrator.sandboxAllows` | `{ writableFolders?, unixSockets?, localPorts? }`: [what the orchestrator's tools can use](agents.md#open-more-for-the-orchestrators-tools) in the sandbox, besides what it can already. Personal file only | Nothing more |
| `helper.agent` | `"claude"` or `"codex"`. Runs the orchestrator's [helpers](chat.md#helpers) | `defaultAgent` |
| `helper.model` | A model the agent offers | The agent's own |
| `helper.effort` | An effort the agent offers | The agent's own |
| `mcpServers` | A list of [MCP servers](skills-and-tools.md#mcp-servers), each for every role or the `roles` it names | None |
| `skills` | A list of `{ name, roles? }`: the [skills](skills-and-tools.md#skills) each role gets | None: stage agents get no skills, the orchestrator all |
| `modelSkills` | A list of `{ agent, model, skills }`: the [skills that come with a model](skills-and-tools.md#skills-for-a-model) | None |
| `plugins` | A list of `{ name, roles? }`: the [Claude Code plugins](skills-and-tools.md#plugins) stage agents turn on | None |
| `workers.max` | How many tasks are worked on at once | `3` |
| `workers.startOverlappingTasks` | `true` or `false`: whether an idle worker takes a task that [shares paths with a running one](tasks-and-threads.md#order-notes-and-waivers) | `true` |
| `workers.maxAcrossRepos` | A whole number above 0: how many tasks are worked on at once [across every open Orbit](#one-limit-for-every-open-orbit). Personal file only | No shared limit |
| `workers.maxAcrossReposWhenQuiet` | A whole number above 0: how many tasks, across every open Orbit, Orbit may go up to [while your machine is quiet](#go-past-the-limits-while-the-machine-is-quiet). Personal file only | Off |
| `budget.tokensPerTask` | Tokens, a number of 0 or more. See [Budgets](#budgets) | No limit |
| `budget.totalTokens` | Tokens, a number of 0 or more. See [Budgets](#budgets) | No limit |
| `checks.timeoutMinutes` | A number above 0: [how long a check gets](checks-and-hooks.md#check-limits) | `15` |
| `checks.concurrency` | A whole number above 0: [how many checks run at once](checks-and-hooks.md#check-limits) | `1` |
| `keepAwake` | `true` or `false`: whether your machine stays awake while a task is working. On a Mac on battery, it stops idle sleep only. On Linux it needs `systemd-inhibit`, and it can't always stop sleep. Over SSH it stops only systemd's own idle sleep, not someone suspending the machine or your desktop's sleep timer. At the machine itself it can block other sleep too, but with older systemd, such as version 255 in Ubuntu 24.04, you or your desktop's sleep timer can still suspend it | `true` |
| `holdNewWorkWhenMachineBusy` | `true` or `false`: whether new work waits [while your machine is short of CPU or memory](#hold-new-work-while-the-machine-is-busy). Personal file only | `false` |
| `reposWithoutSandbox` | A list of repo folders, each absolute or starting with `~/`, where every agent but the workers runs [outside the sandbox](agents.md#turn-it-off-for-a-repo). Folders are matched by real path, so a link to one works. Personal file only | None |
| `reposWithoutWorkerSandbox` | The same kind of list, for repos whose workers and checks run [outside the sandbox](agents.md#turn-it-off-for-a-repo). The other agents there stay in it. Personal file only | None |
| `allowedSitesForAllButWorkersAndReviewers` | A list of host names, such as `docs.example.com` or `*.example.com`: [the only sites](agents.md#limit-the-sites-agents-can-reach) that the orchestrator and the spec, research, design and helper agents can reach in the sandbox, besides their agent's own. Personal file only | Any site |
| `roadmap` | A path from the repo root: where the orchestrator writes the [roadmap](getting-started.md#your-first-task). Orbit never commits it | `"docs/ROADMAP.md"` |
| `adr` | The folder your architecture decision records are in, from the repo root. Spec, design and review agents then check a task against them. A task that needs a new one writes it there | Unset |
| `tui.threads` | `"full"` or `"quiet"`: how [threads](tasks-and-threads.md) open. Personal file only | `"quiet"` |
| `tui.notify` | `true` or `false`: [terminal notifications](tui.md#notifications). Personal file only | `true` |
| `tui.downloadParsers` | `true` or `false`: whether Orbit downloads parsers for [more syntax colours](tui.md#more-syntax-colours). Personal file only | `false` |
| `tui.icons` | An object that swaps the TUI's [icons](tui.md#icons). Personal file only | The built-in icons |
| `tui.keys` | An object that [changes the TUI's keys](keys.md#changing-a-key). Personal file only | The built-in keys |
| `editor` | The [command that opens a task's files](tui.md#your-editor), as text or a list, such as `"nvim"`. Personal file only | `$EDITOR` |
| `pruneTasksAfterDays` | A whole number of 0 or more: how many days Orbit keeps a done or dropped task before it [removes it at start](commands.md). `0` turns it off. Personal file only | `30` |

For example:

```json
{
  "orchestrator": { "agent": "claude", "model": "opus", "effort": "medium" },
  "budget": { "tokensPerTask": 2000000, "totalTokens": 20000000 },
  "workers": { "max": 3 },
  "adr": "docs/adr/"
}
```

### One limit for every open Orbit

`workers.max` counts the tasks in one repo. If you keep several Orbits open, set `workers.maxAcrossRepos` in your personal `config.json` to limit them together:

```json
{ "workers": { "maxAcrossRepos": 4 } }
```

- No new task starts while 4 are being worked on, whichever repos they're in. Each repo's own `workers.max` still applies.
- A task over the limit stays queued, and its note says it's waiting for the shared limit. It starts by itself when a place frees up in any repo.
- The repo that has waited longest goes first.
- [Checks](checks-and-hooks.md#check-limits) take turns across every open Orbit too.

**Run `/reload` in each open Orbit after you change it.** One that hasn't reloaded isn't counted, and doesn't hold back.

### Go past the limits while the machine is quiet

Orbit can start extra tasks when your machine has room to spare. Set the most you'd want at once in your personal `config.json`:

```json
{ "workers": { "max": 3, "maxAcrossRepos": 4, "maxAcrossReposWhenQuiet": 6 } }
```

`workers.max` and `workers.maxAcrossRepos` are your normal limits. A task that fits them starts as usual. One they hold back can still start while the machine is quiet, until 6 tasks are being worked on across every open Orbit.

With the numbers above:

1. One busy repo runs 3 tasks, its `max`.
2. While the machine is quiet it goes to 4, then 5, then 6. A second repo's tasks count towards the same 6.
3. The machine gets busy. All 6 carry on.
4. The first repo starts nothing new until it's below 3 and all your repos together are below 4, or the machine is quiet again.

- **Quiet** means a full minute with CPU at 50% or less and at least 40% of memory available.
- Extra tasks start one at a time. Orbit waits 2 minutes after any task starts, so its load shows first.
- `maxAcrossReposWhenQuiet` counts every open Orbit together, even if you don't set `maxAcrossRepos`.
- It never holds a task back. At or below your normal limits, it adds nothing.
- Checks don't scale up. `checks.concurrency` still applies.

**More workers use up your model limits faster.** Orbit starts no extra task on a model that has already hit its usage limit in that repo.

**Run `/reload` in each open Orbit after you change it.**

It works on macOS and Linux. If Orbit can't read your CPU or memory, no extra task starts, and `orbit doctor` warns you.

### Hold new work while the machine is busy

Orbit can look at your machine before it starts something. Turn it on in your personal `config.json`, then run `/reload`:

```json
{ "holdNewWorkWhenMachineBusy": true }
```

| Your machine is short of | What waits |
| --- | --- |
| Memory | Queued tasks and checks |
| CPU | Checks only. Tasks still start, because a worker mostly waits on its model |

- The task's row says why, such as `waiting for memory` or `build · waiting for CPU`. It carries on by itself once there's room.
- If work is still waiting after about a minute, Orbit tells you in the chat what's waiting and what your machine is short of. It says so once, until your machine has had room again.
- A short spike holds nothing. It takes about 15 seconds of high use.
- After 5 minutes, one task or check starts anyway. So a busy machine slows Orbit down, but never stops it.
- Work that's already running isn't paused or slowed.
- `workers.max`, `workers.maxAcrossRepos` and `checks.concurrency` still apply.

It works on macOS and Linux. If Orbit can't read your CPU or memory, it carries on as if there's room, and `orbit doctor` warns you.

It doesn't hold spec agents, helpers, `orbit run` or commands an agent runs in its own shell. It doesn't see a memory limit set on a Linux container.

## Workflow settings

These go in `.orbit/workflow.yaml`. The defaults are for `balanced` [autonomy](autonomy.md).

| Key | Values | Default |
| --- | --- | --- |
| `commits` | `conventional`, `plain` or a block: the [format of commit messages and PR titles](merging.md#commit-messages) | `conventional` |
| `commits.format` | A line of text with [placeholders](merging.md#commit-messages) | `"{type}({scope}): {subject}"` |
| `commits.types` | A list of words, at least one | `[feat, fix, chore, docs, refactor, test, perf, build, ci, style]` |
| `commits.scopes` | A list of words | Any scope |
| `done.checks` | A list of commands every build must pass. See [When a check fails](checks-and-hooks.md#when-a-check-fails) | None |
| `done.checkRetries` | A whole number of 0 or more: [reruns of a failed check](checks-and-hooks.md#when-a-check-fails) | `1` |
| `done.criteria` | A list of sentences reviewers judge every task against, on top of its spec | None |
| `done.docsToKeepCurrent` | A list of docs every task keeps in step. Any worker may edit them, and reviewers check them | None |
| `sharedDocs` | A list of paths or globs, such as `docs/guide/*`, for docs any number of tasks may own at once without waiting for each other | `[GLOSSARY.md]` |
| `owned.alsoEditable` | A list of paths or globs a worker may edit outside its [owned paths](how-it-works.md#owned-paths). `[]` turns it off | The [test globs](autonomy.md) |
| `hooks.worktreeSetup` | A command or a list, run in [each new worktree](checks-and-hooks.md#hooks) | Unset |
| `hooks.postMerge` | A command or a list, run [after a task's PR merges](checks-and-hooks.md#hooks) | [Updates your local branch](merging.md#your-local-branch-after-a-merge) |
| `hooks.taskDone`, `hooks.taskBlocked` | A command or a list, run when [a task is done or blocks](checks-and-hooks.md#hooks) | Unset |
| `proof.command` | The command that runs one test file, with `{file}` in it. See [Red-green proof](checks-and-hooks.md#red-green-proof) | Unset, so the proof is off |
| `proof.testFiles` | A list of globs that match your test files. Needed with `proof.command` | Unset |
| `proof.exemptCommitTypes` | A list of commit types that skip the proof | None |
| `stages.spec` | `agent`, `model`, `effort`, `instructions` and `checks` of the [spec stage](lifecycles.md#stages) | `defaultAgent`, with no instructions or checks |
| `stages.spec.advance` | `approve`, `auto` or `delegate`: [who approves a spec](lifecycles.md#stages) | `approve` |
| `stages.spec.useBriefForSmallTasks` | `true` or `false`: whether a [small task's brief](lifecycles.md#stages) can be its spec | `true` |
| `stages.build.research`, `stages.build.design` | `agent`, `model`, `effort`, `instructions` and `checks` of a [step before the build](lifecycles.md#stages) | Unset, so skipped |
| `stages.build.implement` | `agent`, `model`, `effort` and `instructions` of the [worker](lifecycles.md#stages) | `defaultAgent`, with no instructions |
| `stages.build.implement.escalate` | `agent`, `model` and `effort` for [fix rounds](lifecycles.md#stages) | Unset, so the same worker carries on |
| `stages.review.reviewers` | A list of `agent`, `model` and `effort`, one for each [reviewer](lifecycles.md#stages) | Two on `defaultAgent` |
| `stages.review.fallback` | `agent`, `model` and `effort` of the [review fallback](agents.md#review-fallback) | Unset |
| `stages.review.maxReviews` | A whole number above 0: the [most reviews](lifecycles.md#stages) a task gets | `3` |
| `stages.merge` | A block: the [merge policy](merging.md#merge-policy). A top-level `merge` is read when this is unset | You merge every PR |
| `lifecycle` | A list of stages: [your own lifecycle](lifecycles.md#your-own-lifecycle), instead of `stages` | Unset |
| `lifecycles` | A map of names, each with `when` and `stages`: [several lifecycles](lifecycles.md#several-lifecycles), instead of `stages` or `lifecycle` | Unset |
| `defaultLifecycle` | The name of one of your [`lifecycles`](lifecycles.md#several-lifecycles). Needed with them | Unset |
| `workflows` | A map of names, each with `target`, `post` and `steps`: your [named workflows](named-workflows.md) | None |

For example:

```yaml
commits: conventional

done:
  checks:
    - bun run test
  criteria:
    - New behaviour has a test.
  docsToKeepCurrent: [README.md]

stages:
  build:
    implement:
      model: sonnet
  review:
    reviewers:
      - { agent: claude, model: opus }
      - agent: codex
  merge:
    maxRisk: low
    protect: [".github/workflows/**"]
    maxLines: 400
```

## Budgets

`budget.tokensPerTask` limits each task's tokens, and `budget.totalTokens` everything Orbit runs. Neither is set by default.

- **What counts.** Input, cache writes and output. Cache reads don't. The run's count includes the orchestrator, its helpers and every [`orbit run`](named-workflows.md).
- **When a task spends its budget,** it stops and comes to you in its thread. Raise `budget.tokensPerTask` and retry, or drop it.
- **When the run spends its budget,** no new work starts. Raise `budget.totalTokens`, or run `orbit budget reset` to count from now.
- **`0`** isn't the same in both. `budget.tokensPerTask: 0` is no limit. `budget.totalTokens: 0` starts no work.
- **An agent that reports no token usage** isn't counted, so a budget can't stop it. The chat tells you.

The line above the chat input shows the orchestrator's tokens and how full its context is. Press `c` in a thread to see a task's tokens by stage.
