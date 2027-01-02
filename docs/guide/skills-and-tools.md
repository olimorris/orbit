# Skills and tools

Give your agents skills, Claude Code plugins and MCP servers, for every task or just one. Stage agents (spec, research, design, workers and reviewers) start with none, because each one costs tokens in every session.

The lists on this page go in either `config.json`. The two files' lists merge by name, and your personal file wins. `orbit config --verbose` shows each entry and the file it came from. Orbit skips an entry it can't read, with a warning.

## Skills

`skills` turns your skills on per role:

```json
"skills": [
  { "name": "code-review", "roles": ["reviewer"] },
  { "name": "typescript-magician", "roles": ["worker"] }
]
```

- **Where they live:** `~/.claude/skills` or the repo's `.claude/skills`. If you set `CLAUDE_CONFIG_DIR`, the first is `$CLAUDE_CONFIG_DIR/skills`. A worker runs in its own worktree, so commit and push a skill that's in the repo.
- **`roles`** are `orchestrator`, `spec`, `report` (research and design), `worker` and `reviewer`. With no `roles`, every stage agent gets the skill.
- **The orchestrator** has all your skills until an entry names `orchestrator`. Then it gets only the entries that do.
- **Orbit's own design skill** is always in the orchestrator's instructions, on every agent. The `skills` setting doesn't change that.
- **[Helpers](chat.md#helpers)** get only the skills named for them in the chat.
- **One stage:** a skill in a stage's [`instructions.skills`](lifecycles.md#instructions) is on for that stage, with no entry here.
- **A skill that's in neither folder** stops the session starting, on every agent. The error names the skill. `orbit doctor` checks for this in its Skills line for each agent.

A change reaches stage agents from their next session. For the orchestrator, run `/reload` and then `/new`.

### Skills on other agents

Claude loads the skills you name itself, and its stage agents see no others. Every other agent, such as Codex, Antigravity or [one you added](agents.md#add-another-agent), gets the full text of each skill's `SKILL.md` in its prompt. The same config works for all of them.

Two limits apply on those agents:

- The agent may still see skills of its own. Orbit can't hide them.
- It may not be able to open a skill's other files, such as scripts or reference pages. A skill that's all in its `SKILL.md` works best.

## Skills for one task

Ask in the chat, such as "use the pdf skill for this". The orchestrator gives the skill to that task's worker, or to the `spec`, `report`, `worker` or `reviewer` roles you name. The task's thread says who got what, under the brief:

```
Skills: pdf (worker), code-review (reviewer)
```

These add to what `skills` gives the role. If the skill can't be found, or an agent for the role can't load it, no task is created and the orchestrator is told why.

By default the orchestrator passes on only the skills you name. Set `orchestrator.pickSkillsForTasks` to `true` and it also picks ones that clearly fit the task. The default is `false`. After a change, run `/reload` and then `/new`.

## Skills for a model

A less powerful model can use more help. `modelSkills` gives skills to every stage agent that runs on one:

```json
"modelSkills": [
  { "agent": "claude", "model": "haiku", "skills": ["typescript-magician", "worthwhile-tests"] }
]
```

The agent gets these on top of its other skills, and is told to use each one when it fits the work.

- **`model` must match exactly** what you wrote in the config or picked with `/model`. `haiku` doesn't match `claude-haiku-5-5`. A role with no `model` matches nothing, so set one.
- **The skills follow the model.** After an escalation, a fallback or a new pick, the next session gets the new model's skills. A session that switches model while it's open keeps the ones it started with.
- **Entries merge by agent and model.** To turn off a team entry, give the same agent and model `"skills": []` in your personal file.
- **Reviewers hear which of these skills the worker opened.** Skipping one is a finding only when it left a real problem in the change. If the worker got them [as text](#skills-on-other-agents), reviewers hear that they were in its prompt.

## Plugins

`plugins` turns on Claude Code plugins for your stage agents:

```json
"plugins": [
  { "name": "engineering@synced", "roles": ["worker"] }
]
```

- **`name`** is the full ID, `plugin@marketplace`. `claude plugin list` shows yours. Install the plugin in Claude Code first.
- **`roles`** are `spec`, `report`, `worker` and `reviewer`. With no `roles`, all four get it. The orchestrator and helpers can't.
- **The whole plugin loads:** its hooks, commands and skills. You don't need a `skills` entry as well.
- **Its skills are named `plugin:skill`**, such as `engineering:tdd`. Use that name in `instructions.skills`, `modelSkills` or the chat. The plugin must be on for the role.
- **Its MCP servers don't load.** Add the ones you need to [`mcpServers`](#mcp-servers).

A change applies from the next session.

**A plugin's hooks run code as you, and Orbit's guard can't stop it.** The guard still checks the agent's own tool calls, whatever a hook says. But a hook's own process can write any file and run any command. Turn on only plugins you trust.

A session doesn't start, and says why, when:

- the plugin isn't installed, or is installed only for another folder
- it needs another plugin that isn't on for the role
- it has a `PermissionRequest` hook, which could approve a call in Orbit's place, or hooks Orbit can't read
- the role's agent isn't Claude, the only one that can load plugins
- the role is given a `plugin:skill` whose plugin is off. The message shows the entry that turns it on

`orbit doctor` checks each entry for the same problems.

Two limits:

- A plugin session can't load a skill that runs a shell command as it loads (`` !`command` `` in its `SKILL.md`).
- Synced plugins, ones in a skills folder and ones built into Claude Code load in every Claude stage session, with no entry here. Their skills are hidden, but their hooks run and Orbit doesn't check them. To stop one, turn it off in Claude Code.

## MCP servers

`mcpServers` lists servers for the agents Orbit starts, over HTTP or stdio:

```json
"mcpServers": [
  { "name": "docs", "url": "https://example.com/mcp", "headers": { "Authorization": "Bearer ..." }, "roles": ["spec", "worker"] },
  { "name": "db", "command": "db-mcp", "args": ["--read-only"], "env": { "DB_URL": "..." }, "roles": ["worker"] }
]
```

- **`roles`** are `orchestrator`, `helper`, `spec`, `report`, `worker` and `reviewer`. With no `roles`, every role gets the server.
- **`headers`, `args` and `env`** are optional. They can hold secrets, so keep those entries in your personal file.
- **The name `orbit`** is taken by Orbit's own server, which every agent gets.
- **[`orbit run`](named-workflows.md)** and [Antigravity](agents.md#antigravity) can't use your servers.

After a change, run `/reload`. For the orchestrator, run `/new` as well.

**A server that an agent starts is in [the sandbox](agents.md#sandbox) with it, where that works.** That's one with a `command`, in every role but the orchestrator. The orchestrator's own [run outside it](#servers-that-run-outside-the-sandbox) when they come from your personal file. One with a `localhost` URL needs its [port opened](agents.md#open-more-for-the-orchestrators-tools).

**An MCP tool isn't held to owned paths or to read-only access.** Orbit guards the agent's built-in tools, not what a server does. A server you give a worker can write outside its owned paths. One you give a spec agent or a reviewer can write too. Give each server only to the roles that need it.

Codex is stricter in its read-only roles, which are all but the worker. When it asks permission to use one of your tools, Orbit refuses unless it's a read.

### MCP servers for the orchestrator

Type `/mcp add` in the chat, with a URL or a command:

```
/mcp add docs https://example.com/mcp
/mcp add db db-mcp --read-only
```

Quote an argument that has spaces. The orchestrator must be idle, and it starts a fresh conversation to get the server.

This saves the server to `orchestrator.mcpServers` in your personal `config.json`, replacing one of the same name there. That list has the same shape as `mcpServers` without `roles`, and only the orchestrator gets it. If one file has the same name in both lists, `mcpServers` wins.

`/mcp` shows what's in `orchestrator.mcpServers`. To change or remove a server, edit the file.

### Servers that run outside the sandbox

Say you add a server that comes inside a Mac app with a sandbox of its own. It saves to the app's own folders, and macOS won't start it inside a sandbox. So Orbit starts it itself, outside, and passes the orchestrator's calls to it. There's nothing to set up.

That goes for every server with a `command` that the orchestrator gets from your personal `config.json`: `mcpServers`, `orchestrator.mcpServers` and `/mcp add`.

- **It can do anything you can.** It can change any file of yours, and the orchestrator decides when to call it. Add only servers you trust.
- **A repo's servers stay inside.** So does one of yours whose program is in the repo. When both files have the same name, yours is used.
- **It starts in your home folder,** not the repo. If a server needs the repo, put its full path in `args`. A script you name there runs outside too, so don't point it at a repo you don't trust.
- **It gets Orbit's environment and the entry's `env`.** Anything in Orbit's that points into the repo is left out, such as a `PATH` folder.
- **It runs for as long as the orchestrator's session.** It carries on through `/reload`, and stops on `/new`, `/restart` or when you quit.
- **It can't ask the orchestrator for anything,** such as your input in the middle of a call. Orbit doesn't pass that on.

If one doesn't start, the [chat says why](troubleshooting.md#an-mcp-server-didnt-start) and the orchestrator carries on without it.

### MCP servers from the agent itself

You may already have servers set up in Claude Code: in `~/.claude.json`, the repo's `.mcp.json` or your claude.ai connectors. Orbit leaves them out, because they cost tokens in every session.

`/mcp agent on` gives the orchestrator all of them, and `/mcp agent off` takes them away. Each saves `orchestrator.useAgentsOwnMcpServers`, `true` or `false`, to your personal `config.json` and starts a fresh conversation. The default is `false`.

- The orchestrator can then call any tool on them, including ones that send or change things.
- Claude's stage agents and helpers never get them.
- Codex keeps its own servers in every role, whatever this is set to.
- The agent starts these itself, so they stay in [the sandbox](agents.md#sandbox) with it. To run one outside, add it to your personal `config.json`.
