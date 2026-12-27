# Configuration

| File | Holds |
| --- | --- |
| `.orbit/workflow.yaml` | The lifecycle: stages, reviewers, instructions, checks, approvals and the merge policy. And your [named workflows](named-workflows.md). `orbit init` starts it as a copy of `~/.config/orbit/workflow.yaml` when that exists, else a built-in template. Only init reads that personal file, never a run |
| `.orbit/config.json` | Your own [settings](#settings) for this repo, such as agents, budgets and the most workers. Not committed |
| `~/.config/orbit/config.json` | Your personal settings, which win over the team's |
| `.orbit/memory.md` | What you asked the orchestrator to [remember](chat.md#memory) for this project. Not committed |
| `~/.config/orbit/memory.md` | What you asked the orchestrator to remember for every repo |
| `.orbit/spec.md` | The template every spec follows. Optional. Else `~/.config/orbit/spec.md`, else a built-in one |

Commit `.orbit/workflow.yaml` (and `.orbit/spec.md` if you use it), so your team shares one setup. `.orbit/config.json` holds your own settings for this repo. Orbit keeps it out of git through `.git/info/exclude`, never your `.gitignore` (ADR 0047). Orbit reads `workflow.yaml` and `config.json` when it starts or reloads. It reads `autonomy`, budgets and `writeFolders` again as it runs.

You can ask the orchestrator to change these files in the chat, such as "remove the merge checks". It sends Orbit the text to find and the text to put there, or the whole file when it's new. Each text to find must be in the file exactly once. Orbit refuses a file that doesn't parse or that it couldn't launch with, and says why. Otherwise the chat shows a diff with yes and no. Only yes writes the file, and Orbit then says whether the change takes effect now (`autonomy`, budgets and your personal `writeFolders`) or after `/reload` or a restart (everything else). `update_config` can change only these three files: `.orbit/workflow.yaml`, `.orbit/config.json` and `~/.config/orbit/config.json`.

## Settings

These go in either `config.json`. Your personal file wins.

| Setting | Values | Default |
| --- | --- | --- |
| `autonomy` | `"hands-on"`, `"balanced"` or `"hands-off"`. See [Autonomy](autonomy.md) | `"balanced"` |
| `defaultAgent` | `"claude"` or `"codex"` | `"claude"` |
| `orchestrator.agent` | `"claude"` or `"codex"` | `defaultAgent` |
| `orchestrator.model` | A model the agent offers | The agent's own |
| `orchestrator.effort` | An effort the agent offers, such as `"low"`, `"medium"` or `"high"` | The agent's own |
| `orchestrator.instructions` | [Instructions](lifecycles.md#instructions) | None |
| `helper.agent` | `"claude"` or `"codex"`. Runs the orchestrator's [helpers](chat.md#helpers) | `defaultAgent` |
| `helper.model` | A model the agent offers | The agent's own |
| `helper.effort` | An effort the agent offers | The agent's own |
| `mcpServers` | A list of MCP servers for every role, or the roles each names | None |
| `orchestrator.mcpServers` | A list of MCP servers for the orchestrator only | None |
| `orchestrator.agentMcpServers` | `true` or `false` | `false` |
| `skills` | A list of `{ name, roles? }` | None: stage agents get no skills, the orchestrator all |
| `models` | A list of `{ agent, model, skills }`: the [skills that come with a model](skills-and-tools.md#skills-for-a-model) | None |
| `orchestrator.useRelevantSkills` | `true` or `false` | `false` |
| `orchestrator.compactAt` | A whole number of tokens, 0 or more. `0` turns it off | `120000` |
| `orchestrator.foundIssues` | `"ask"`, `"roadmap"` or `"task"` | The [autonomy](autonomy.md) level's: `"roadmap"` at `balanced` |
| `orchestrator.reviewNits` | `"ignore"`, `"roadmap"` or `"task"` | `"roadmap"` |
| `workers.max` | How many tasks are worked on at once | `3` |
| `workers.sharePaths` | `true` or `false` | `true` |
| `budget.task` | Tokens: a number of 0 or more | No limit |
| `budget.run` | Tokens: a number of 0 or more | No limit |
| `roadmap` | A path from the repo root | `"docs/ROADMAP.md"` |
| `adr` | A folder from the repo root | Unset |
| `checks.minutes` | A number above 0 | `15` |
| `checks.concurrency` | A whole number above 0 | `1` |
| `keepAwake` | `true` or `false` | `true` |
| `tui.threads` | `"full"` or `"quiet"`. Personal file only | `"quiet"` |
| `tui.notify` | `false` turns terminal notifications off. Personal file only | on |
| `tui.downloadParsers` | `true` downloads parsers for [more syntax colours](tui.md#more-syntax-colours). Personal file only | `false` |
| `tui.icons` | An object that swaps the TUI's [icons](tui.md#icons). Personal file only | see [Icons](tui.md#icons) |
| `tui.keys` | An object that changes the TUI's [keys](keys.md#changing-a-key). Personal file only | see [Keys](keys.md#changing-a-key) |
| `editor` | The command that opens a task's files, such as `"nvim"` or `"code"`. Personal file only | `$EDITOR`. See [Your editor](tui.md#your-editor) |
| `pruneAfterDays` | A whole number of 0 or more. Personal file only | `30` |
| `writeFolders` | A list of folders [outside the repo](chat.md#files-outside-the-repo) Orbit may write in after you say yes. Personal file only | None |

A `budget` that isn't an object, or a `budget.task` or `budget.run` that isn't a number of 0 or more, stops Orbit launching, and `orbit doctor` names the file and key.

For example:

```json
{
  "orchestrator": { "agent": "claude", "model": "opus", "effort": "medium", "foundIssues": "roadmap", "reviewNits": "roadmap" },
  "budget": { "task": 2000000, "run": 20000000 },
  "workers": { "max": 3, "sharePaths": true },
  "roadmap": "docs/ROADMAP.md",
  "adr": "docs/adr/",
  "checks": { "minutes": 15, "concurrency": 1 },
  "keepAwake": true
}
```

A personal file that changes `orchestrator.agent` or `helper.agent` and names no model drops the team's model.

`tui.threads` in your personal `config.json` sets how threads open: `"full"` shows tool calls and progress lines, anything else (the default) is quiet. `f` switches while you work. The team file is never read for it.

`tui.notify` in your personal `config.json` set to `false` stops the TUI sending a terminal notification when a task needs you. Any other value, a missing setting or a file that doesn't parse leaves it on. The team file is never read for it.

`pruneAfterDays` in your personal `config.json` sets how old a done or dropped task must be before Orbit removes it on start, with its worktree and local branch. `0` turns it off. A value that isn't a whole number of 0 or more counts as unset. `orbit prune` does the same by hand and uses this value as its default age (30 when it is 0). A task that an unfinished task lists in `after` is never pruned.

`orchestrator.compactAt`, in either `config.json`, is the context size in tokens past which Orbit compacts the orchestrator. Unset, it's `120000`. `0` turns it off, and your personal file wins. When an orchestrator turn ends with its context above the number, Orbit sends the agent's own `compact` command as the next turn, and the chat shows one dim line, such as "Compacted the orchestrator's context (412k tokens).". The command's own output stays out of the chat. An agent that offers no `compact` command gets nothing sent: the chat says so once per session, and `orbit doctor` warns on its Compact line. A value that isn't a whole number of 0 or more is skipped with a warning, and the default applies.

`workers.sharePaths`, `true` or `false`, sets whether a worker that would sit idle takes a task that shares owned paths with a running one. It's on by default. Tasks that share no paths still start first. Each task has its own worktree, so the two don't touch each other's files. If they changed the same lines, the one that lands later is rebased and its worker resolves the conflict, which costs tokens. Set it to `false` and a task waits until no running task owns any of its paths. Your personal file wins, and a change takes effect after a restart or `/reload`.

`keepAwake`, `true` or `false`, keeps your machine from sleeping while any task is working, so an overnight run isn't cut off mid-check. It's on by default. It only works on macOS, where Orbit runs `caffeinate -is` and stops it once no task is working. On battery it stops idle sleep only. Elsewhere it does nothing, and `orbit doctor` warns. `orbit config --verbose` shows whether it's on.

`roadmap` is where the orchestrator writes the roadmap, relative to the repo root. The default is `docs/ROADMAP.md`. Orbit adds each new task's line to it, under the section the orchestrator names or `## Tasks`. A recreated task takes the old task's line. Orbit moves a done or dropped task to its `## Done` section with the PR, and never commits the file.

`adr` is the folder your repo keeps its ADRs in, relative to the repo root. It's unset by default. With it set, the spec agent, the design step and the reviewers read the ADRs that bear on a task before they go against one. A task that goes against an ADR, or makes a decision that needs one, gets a new ADR in its spec and design, and the worker writes it. Reviewers ask for changes when a change goes against an ADR and adds no new one.

The orchestrator can recreate a task that needs a fresh start (`recreate_task`). The copy starts from main, its worker can read the old branch with git, and tasks waiting on the old task wait on the copy. The copy keeps the old title and `after` unless the orchestrator gives new ones.

## Workflow settings

The defaults below are for `balanced`. [Autonomy](autonomy.md) changes some of them.

| Key | Values | Default |
| --- | --- | --- |
| `commits` | `conventional`, `plain` or a block | `conventional` |
| `done.checks` | Commands | None |
| `done.checkRetries` | A whole number, 0 or more | `1` |
| `done.criteria` | Sentences the reviewers judge | None |
| `done.docs` | Paths | None |
| `shared` | Docs any number of tasks may own at once | `[GLOSSARY.md]` |
| `owned.alsoEditable` | Paths or globs | The test globs (see [Autonomy](autonomy.md)) |
| `hooks.worktreeSetup`, `hooks.postMerge`, `hooks.taskDone`, `hooks.taskBlocked` | A command or a list. See [Hooks](checks-and-hooks.md#hooks) | Unset. `postMerge` has a built-in default |
| `proof` | A block with `test`, `tests` and `exempt`. See [Red-green proof](checks-and-hooks.md#red-green-proof) | Unset, so off |
| `stages` | The default lifecycle's [stages](lifecycles.md#stages) | |
| `lifecycle` | [Your own lifecycle](lifecycles.md#your-own-lifecycle), instead of `stages` | Unset |
| `lifecycles`, `defaultLifecycle` | [Several lifecycles](lifecycles.md#several-lifecycles), instead of `lifecycle` | Unset |
| `workflows` | [Named workflows](named-workflows.md) | None |

A short `workflow.yaml`:

```yaml
commits: conventional   # or plain, or a block (see Commit messages in merging.md)

done:
  checks:               # must pass before review
    - bun run test
  checkRetries: 1       # reruns of a failed check before Orbit tries it on the base. The default is 1
  criteria:             # reviewers judge every task against these, on top of its spec
    - New behaviour has a test.
  docs: [README.md]     # every task keeps these in step. The default is none

stages:
  spec:
    advance: approve   # you approve each spec
  build:
    implement:
      agent: claude
      model: sonnet
  review:
    reviewers:
      - agent: claude
        model: opus
      - agent: codex
    fallback:          # takes over from a reviewer that can't give a verdict. Unset by default
      agent: codex
  merge:
    maxRisk: low       # the default, none, means you merge every PR
    protect: [".github/workflows/**"]
    maxLines: 400
    checkRetries: 1    # reruns of a failed check before it goes back to the worker. The default is 1
```

`done.docs` lists docs every task must keep in step. Orbit adds each to every task's owned paths, so any worker may edit it. They count as shared docs, so two tasks never wait on each other for one. The reviewers check each changes in the same PR as any change it describes. It's empty by default.

`owned.alsoEditable` in `workflow.yaml` lists paths or globs. It holds the test globs at every autonomy level (`README.md` too at `hands-off`), so a worker can fix an old test its change breaks. Write your own list to replace them, or `[]` to turn this off: the edit is then denied and put back. A worker may edit a file that matches one even when it's outside the task's owned paths. Orbit lets the edit through, adds that exact file (never the glob) to the task's owned paths and says so in the task's thread. That saves a block, a widening and a new worker turn. Reviewers still check that no test was weakened. `shared` is different: it lets many tasks own a file at once.

## Tokens

The line above the input shows the orchestrator's tokens and how full its context is. A new conversation starts the count above the input again: after `/new`, `/clear` or `/resume`, and when `/model`, `/agents` or `/mcp` start one. Each of its replies shows what that reply cost in its heading. A thread's header shows the task's tokens. Press `c` to see the cost by stage.

Set `budget.task` and `budget.run` in `config.json`. There's no limit by default. Input, cache writes and output count. Cache reads don't. A task that hits its budget stops and comes to you in its thread. When the run hits its budget, no new work starts. The run budget includes the orchestrator's tokens, its helpers' and every [`orbit run`](named-workflows.md)'s. When a budget is set and an agent reports no token usage, its tokens aren't counted, so budgets can't stop it. Orbit says so once per agent per run.

The run budget counts from the last `orbit budget reset`. The baseline is kept in `.orbit/state/budget.json`. Token history and task budgets stay as they were.
