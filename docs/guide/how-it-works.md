# How it works

You ask for work in the chat. Orbit turns it into tasks, and each task goes through `spec -> build -> review -> merge` by default. You approve each spec, merge each PR and answer anything else that needs you.

## Who does what

- **You** say what to build, and answer what's under **Needs you**.
- **The orchestrator** is the agent you chat with. It splits the plan into tasks, starts them and reports back.
- **A spec agent** writes each task's acceptance criteria and the paths it owns. A small task can skip it.
- **A worker** builds the task in its own git worktree.
- **Reviewers** judge the change side by side. What they find goes back to a worker.
- **Orbit's code** runs your checks and moves the task on. It also commits, pushes and opens the PR.
- **The merge gate** is code too. It merges a PR only when your [merge policy](merging.md#merge-policy) allows it. Otherwise the PR waits for you.

You can add stages, such as research and design, and choose who runs each one. See [Lifecycles](lifecycles.md).

## Owned paths

Each spec lists the files and folders its task owns. They keep tasks out of each other's way, and show you where a task means to work before you approve it.

- A worker that needs another file stops, and the task blocks. The orchestrator can add the path and send the task back.
- By default, a worker may also change test files. Each one it changes is added to the task's owned paths. [Autonomy](autonomy.md#what-each-level-sets) lists which.
- Reviewers are told about each path the orchestrator adds, and why.
- When a file is renamed on main, open tasks that own it follow the rename. The task's thread says so.

Orbit checks a worker against its owned paths, but some edits get past it. The next section says which.

## What agents can do on your machine

**Orbit's guard isn't a sandbox.** Most agents have [one](#the-sandbox) as well, where it works. The rest run on your machine as you, with the guard alone. The guard catches mistakes and the obvious ways round the rules. It can't stop everything an agent might run, so use Orbit only on a repo where you'd run the agent by itself.

What holds an agent depends on which one it is:

| Agent | What holds it | What gets past |
| --- | --- | --- |
| Claude | A hook refuses an edit outside the owned paths when Claude uses its edit tools. In a read-only role it refuses every edit. Shell commands are checked against a forbidden list | A script can write elsewhere on your machine, or push, without Orbit seeing it |
| Codex | Codex's own sandbox mode, set by Orbit: `workspace-write` for a worker, `read-only` for any other role. There's no hook | Nothing holds a worker to its owned paths while it works. Parts of this [haven't been checked live](../findings.md#codex-acp) |
| Antigravity | It can only review. A hook allows it to read files and use Orbit's own tools, with no edits and no shell | The hook doesn't limit which files it reads |
| [One you added](agents.md#add-another-agent) | It can only review. The sandbox holds it and nothing else does, so it never starts without one. Commands it asks to run are checked against the forbidden list | Everything the sandbox [doesn't stop](#the-sandbox) |

Claude and Antigravity have [a sandbox](#the-sandbox) as well, in every role, where it works. It stops what a script writes too.

**The forbidden list** blocks git and GitHub commands that commit, push or merge. It also blocks obvious writes outside the worktree, such as an `rm` or a redirect. It's a best effort: Orbit reads the command line, not the scripts it runs.

**After a worker's turn,** Orbit puts back files that changed outside the owned paths, and tells the worker. If it happens again on the next try, the task blocks. This covers files git can see in the task's worktree. It doesn't cover ignored files or the rest of your disk.

**Orbit's own tools** are on a local port. The orchestrator's are behind a random link that only its session is given, so another program can't call them by finding the port. That doesn't stop an agent that sets out to get round it. A worker runs as you, so with no [sandbox](#the-sandbox) its scripts can:

- read and change the files in `.orbit/`, where Orbit keeps your tasks and settings
- run `orbit decide` or `orbit say` while `orbit serve` is running in the repo, and so answer for you. In an agent's own commands, the guard refuses `orbit say`, and `orbit decide` on [the question about the sandbox](agents.md#turn-it-off-for-a-repo). It can't see either inside a script
- read and add to the repo's knowledge notes, which have no link of their own and which other agents read later
- try to get the link itself, from the memory of a program that has it

Inside the sandbox, a worker can still use the knowledge notes. It can't open the files in `.orbit/`.

**MCP servers you add** aren't held to owned paths or to read-only access. Read [MCP servers](skills-and-tools.md#mcp-servers) before you add one.

## The sandbox

On a Mac, and on Linux once it's set up, most agents and the checks Orbit runs for a task are inside a [sandbox that comes with Orbit](agents.md#sandbox). For an agent, it's on top of the guard. It covers everything the agent or check starts, such as a hook, a test or a script in the repo.

| Role | In the sandbox |
| --- | --- |
| The orchestrator | Claude |
| Spec, research and design agents, and helpers | Claude |
| Reviewers | Claude, Antigravity and any agent you added |
| Workers | Claude |
| The checks Orbit runs for a task | All of them, whichever agent wrote the code |

Codex has its own sandbox mode instead, in every role.

On Linux, run [`orbit sandbox setup`](commands.md#sandbox) once. It installs what the sandbox needs and adds an AppArmor profile, so that Ubuntu lets it run. The guide lists [what doesn't work on Linux](agents.md#what-doesnt-work-on-linux).

If it can't run, or you've [turned it off for the repo](agents.md#turn-it-off-for-a-repo), Claude and Antigravity have their guard alone and checks run as you. An agent you added doesn't start. With no sandbox, nothing below applies, and a script can change things on GitHub with your login.

**It stops a worker or a check:**

- writing anywhere but the [few places a build needs](agents.md#what-workers-and-checks-can-use). The rest of the worktree, your own copy of the repo, its `.git`, other tasks' worktrees and your home folder are shut
- reading or writing `.orbit/`, apart from the task's worktree
- reaching any site but the package registries and a worker's model
- using the GitHub logins in your environment, or your SSH agent

**It stops any other agent in it:**

- changing anything in the repo or its worktree
- writing anywhere else, except a temp folder of its own and where its session is saved. The orchestrator can also write in [folders you opened for its tools](agents.md#open-more-for-the-orchestrators-tools), and an agent you added in its `writableFolders`. Neither ever writes in the repo, `.orbit/` or `~/.config/orbit`
- in Claude's case, changing a chat that was already saved when it started
- reading `.orbit/`, apart from its task's worktree. A reviewer can also read its task's screenshots, and the orchestrator can read all of it
- connecting to a server on your own machine other than Orbit's, apart from the cases below
- changing anything on GitHub. It can read issues, pull requests and code, but a comment, a push, a merge or any other write is refused, even from a script that has your login. ssh is refused too
- as the orchestrator, a spec, research or design agent or a helper, reading your ssh keys in `~/.ssh`
- as a reviewer, reaching any site but its model's and its login's, or an added agent's `allowedSites`

**It doesn't stop any of them:**

- reading the rest of your disk, keys included, and sending what it finds to a site it's allowed. A package registry takes uploads
- reading and adding to the repo's knowledge notes, through Orbit's port

**It doesn't stop a worker or a check:**

- on a Mac, reaching every port on your machine, such as a local database or a dev server. On Linux it reaches only Orbit's
- writing through a hard link that was already in an owned folder or `node_modules`. The file it shares can be anywhere. pnpm links packages this way to a store that all your projects share
- changing `node_modules`. A hook of yours that uses it then runs that code outside the sandbox

**It doesn't stop any other agent in it:**

- as the orchestrator, a spec, research or design agent or a helper, reaching any other site, and sending what it can read there. That includes your GitHub token: a hostile script can read it from the macOS keychain, or from `gh`'s file on Linux, and send it to another site, where it can be used as you. The same is true without the sandbox. [Limit the sites](agents.md#limit-the-sites-agents-can-reach) to close most of this
- in those same roles, reaching other machines on your network
- in the orchestrator's case, using what you opened for its tools. A script it runs can use that too
- in Antigravity's case, changing its other saved conversations and, on a Mac, reaching every port on your machine, such as a local database
- in an added agent's case, reaching those ports with `allowLocalPorts` on a Mac, and changing settings or code in a folder you opened, which can run later with no sandbox

**Your hooks and Orbit's own git commands run outside it.** So a `worktreeSetup` that runs a script from the repo runs it as you.

## What no lifecycle can turn off

- A stage passes only when its checks do, and code runs them.
- Agents hand in through a tool. Orbit never reads a result out of what they say.
- Committing, pushing and merging are jobs for Orbit's code. No agent is given them.
- Nothing merges by itself without a reviewer's verdict, unless you set [`merge.withoutReview`](merging.md#merge-policy) for a lifecycle with no review stage.
- Round limits, token budgets and `orbit halt` can stop any stage.

## What Orbit costs

Each stage runs its own agent session, so a task costs more than one plain session. A small task cost 3.2x a single Claude Code run, and a medium one 2.4x. Claude Code told to follow the same steps on the medium task cost about the same as Orbit: $0.51 against $0.53.

These were measured with Claude in December 2026, on one machine, before Orbit trimmed its sessions. They haven't been measured again. [Findings](../findings.md#orbit-against-plain-claude-code-5-runs-each) has the details.

## The files Orbit keeps

Orbit keeps everything in plain files you can open.

| File | What it's for |
| --- | --- |
| `.orbit/workflow.yaml` | Your stages, checks, reviewers and merge policy. **Commit this one** |
| `.orbit/spec.md` | Your own template for specs. Optional. Commit it if you write one |
| `.orbit/config.json` | Your settings for this repo, such as budgets and workers |
| `~/.config/orbit/config.json` | Your settings for every repo. They win over the repo's |
| `.orbit/memory.md` | What you asked the orchestrator to [remember](chat.md#memory) for this repo |
| `~/.config/orbit/memory.md` | What you asked it to remember for every repo |
| `.orbit/state/` | Orbit's own record of the work |
| `~/.config/orbit/places/` | Which tasks and checks your open Orbits are running. Only there if you set [`workers.maxAcrossRepos`](configuration.md#one-limit-for-every-open-orbit) or [`workers.maxAcrossReposWhenQuiet`](configuration.md#go-past-the-limits-while-the-machine-is-quiet) |
| `~/.config/orbit/adapters/` | The newer versions of the Claude and Codex [adapters](agents.md#agents-and-logins) that Orbit installs to keep them up to date |

Orbit keeps `.orbit/config.json`, `.orbit/memory.md` and `.orbit/state/` out of git. These are the parts of `.orbit/state/` you might open:

| Path | What's in it |
| --- | --- |
| `tasks/` | A folder for each task, with its spec, thread and reviews |
| `worktrees/` | The git worktree each task is built in |
| `knowledge/` | Notes about the repo that agents leave for each other |
| `flakes.json` | The tests and checks that [failed, then passed on a rerun](checks-and-hooks.md#checks-that-flake) |
| `helpers/` | What each [helper](chat.md#helpers) found |
| `log.jsonl` | Every session, tool call, check and git command. Look here when something goes wrong |
