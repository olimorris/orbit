# Skills and tools

## Skills

`skills` in either `config.json` turns your skills on per role. Stage agents start with none, which saves about 10k tokens per Claude session (18.5k with every skill, 8.6k with none).

```json
"skills": [
  { "name": "code-review", "roles": ["reviewer"] },
  { "name": "typescript-magician", "roles": ["worker"] }
]
```

- `roles` are `orchestrator`, `spec`, `report` (research and design), `worker` (build stages and fixes after a review) and `reviewer`. No `roles` means every stage role. A [helper](chat.md#helpers) gets only the skills you or the orchestrator name for it in the chat, never one from this list.
- The two lists merge by name, and your personal file wins.
- The orchestrator keeps every skill unless an entry names `orchestrator`. Then it gets only the entries that name it.
- A skill in a stage's `instructions.skills` in `workflow.yaml` is also on for that stage, so its "Use these skills" line names skills the agent has.
- A plugin's skill, such as `engineering:tdd`, needs its plugin [turned on](#plugins) for the role. Turning the plugin on already turns on all its skills, so an entry here isn't needed. An entry for a role that has the plugin off stops its sessions starting.
- Codex can only keep all skills or none. A skills entry for a role on Codex stops that session starting. `orbit doctor` has a Skills line for each agent.
- An entry with no name, or `roles` that isn't a list, is skipped with a warning. An unknown role is ignored with one.

## Plugins

`plugins` in either `config.json` turns on Claude Code plugins for your stage agents, so they can use the skills in them. With no entry, a stage agent starts with your plugins off.

```json
"plugins": [
  { "name": "engineering@synced", "roles": ["worker"] }
]
```

- `name` is the plugin's full ID, `plugin@marketplace`. `claude plugin list` shows yours. Install it in Claude Code first: Orbit doesn't install or update plugins.
- `roles` are `spec`, `report`, `worker` and `reviewer`. No `roles` means all four. The orchestrator and [helpers](chat.md#helpers) never get a plugin from this list, so those two roles are ignored with a warning.
- The plugin loads whole. Its hooks run, and all its skills and commands are on. Each one costs tokens in every session.
- Its skills are named `plugin:skill`, such as `engineering:tdd`. You can use that name in `skills`, `instructions.skills`, `models` and in the chat for one task.
- Its MCP servers don't load. Add the ones you need to `mcpServers`.
- The two lists merge by name, and your personal file wins. Orbit reads both files each time a session starts.

**A plugin's hooks run code that Orbit doesn't control, as your user.** Orbit's guard holds only the agent's own tool calls. With a plugin on, it still refuses an edit outside the owned paths, any edit by a read-only role, and a forbidden command such as a push, even when a hook approves the call or changes it. It can't stop what a hook's own process does: that can write any file and run any command. Turn on only plugins you trust.

A session doesn't start, and says why, when:

- the plugin isn't installed, or is installed only for another folder
- it has a `PermissionRequest` hook, which could approve a call in Orbit's place
- Orbit can't read its hooks, or it needs another plugin that isn't on for the role
- the role runs on an agent that can't load plugins. Only Claude can. Changing a task to another agent is refused for the same reason
- the role is given a `plugin:skill` whose plugin is off for it. The message shows the entry that turns it on

`orbit doctor` has a Plugins line for each agent once the list has an entry, and `orbit config --verbose` shows each entry and its file.

Two limits:

- A skill that runs a shell command as it loads (`` !`command` `` in its `SKILL.md`) fails in these sessions.
- Some plugins load in every stage session with no entry here: synced ones, ones in a skills folder and ones built into Claude Code. Their hooks run too, and Orbit doesn't check them. Only their skills are hidden. To stop one, turn it off in Claude Code.

## Skills for a model

A less powerful model can use more help. `models` in either `config.json` bundles skills with one:

```json
"models": [
  { "agent": "claude", "model": "haiku", "skills": ["typescript-magician", "worthwhile-tests"] }
]
```

Every stage session on Claude's Haiku then gets both skills, on top of the ones it already gets. Its instructions name them, and say to use each one when it fits the work. Sessions on any other model are unchanged.

- `model` must match the session's model exactly, as you wrote it in the config or picked it in the TUI. `haiku` doesn't match `claude-haiku-5-5`. If you use both, add an entry for each.
- A role with no `model` matches no entry, because Orbit doesn't know the agent's default. Set `model` on the role.
- An entry reaches every stage role on that model. The orchestrator and helpers never get these skills.
- The skills follow the model. After a model change, an escalation or a handover to a fallback reviewer, the next session gets the new model's skills. A session that switches model while it's open keeps the skills it started with.
- Orbit reads both files each time a session starts. Entries merge by agent and model, and your personal file's entry wins. Give it `"skills": []` to turn a team entry off.
- The skills must be in `~/.claude/skills` or the repo's `.claude/skills`, as above, or come from a [plugin](#plugins) that's on. An entry reaches every stage role on the model, so turn the plugin on for each of them.
- Reviewers check for skipped skills. Each reviewer is told which of these skills Orbit saw the worker open. A skipped one is a finding only when it left a real problem in the change, and the worker fixes it like any other finding.
- Codex can't limit skills, so a session on a Codex model with an entry doesn't start. Changing a task to that model is refused, and `orbit doctor` fails its Skills line.
- An entry with no `agent` or `model`, or with `skills` that isn't a list, is skipped with a warning. `orbit config --verbose` shows each entry and the file it came from.

## Skills for one task

To use a skill for one task, you don't need the config. Tell the orchestrator, such as "use the pdf skill for this", and it gives the skill to that task. A skill you name is always passed on. The orchestrator also picks skills that clearly fit a task only when `orchestrator.useRelevantSkills` is `true`. It's off by default, because each skill costs tokens. Set it in either `config.json`, and your personal file wins. A change shows after `/reload` or a restart.

- The worker gets it, unless the orchestrator names other roles: `spec`, `report`, `worker` or `reviewer`. It adds to what `skills` gives the role.
- The skill must be in `~/.claude/skills` or the repo's `.claude/skills`. A [plugin's](#plugins) skill works too, when the plugin is on for the role. Orbit refuses any other name when Claude can run the role, and refuses a plugin's skill when any agent that can't load plugins could run it. No task is created, and the orchestrator is told why. A worker runs in its own worktree, so a skill in the repo must be committed and pushed.
- On Codex, a task's skill doesn't stop the session starting. Codex keeps all its skills, so Orbit only tells it which to use, and can't check the name.

## A task's skills

Ask for a skill in the chat, such as "use the pdf skill for this", and the orchestrator gives it to that task. With `orchestrator.useRelevantSkills` on, it can also pick one itself when it clearly fits. It's off by default. The worker gets it unless the orchestrator names other roles. The thread says who got what, under the brief:

```
Skills: pdf (worker), code-review (reviewer)
```

The line shows and hides with the brief, so press `f` if the quiet view hides it. A task with no skills of its own has no line. A recreated task keeps its skills. A plugin's skill, such as `engineering:tdd`, works when [the plugin is on](#plugins) for that role. If it's off, no task is created and the orchestrator is told which entry turns it on. [Skills for one task](#skills-for-one-task) says which skills an agent can load.

## MCP servers

`mcpServers` in either `config.json` lists MCP servers for every agent Orbit starts: `{ "name", "url", "headers"?, "roles"? }` over HTTP, or `{ "name", "command", "args"?, "env"?, "roles"? }` over stdio. `roles` is a list of `orchestrator`, `helper`, `spec`, `report` (research and design stages), `worker` (build stages, and a worker fixing review findings) and `reviewer`. With no `roles`, every role gets the server, read-only ones too. The two files' lists merge by name, and your personal file wins. Orbit's own `orbit` server is always passed as well. `orbit run` sessions get only Orbit's own. An Antigravity reviewer can't use yours: its hook denies every server but Orbit's.

**An MCP tool isn't held to the owned paths or to read-only access.** Those guard the agent's built-in tools. A server you give a worker can write outside its owned paths, and one you give a spec agent, a report agent or a reviewer can write at all. Give a server only to the roles that need it. A Claude session with any such server also gets `ToolSearch`, which loads the server's tools.

## MCP servers for the orchestrator

`orchestrator.mcpServers` has the same shape and reaches the orchestrator only, as if it had `roles: ["orchestrator"]`. `/mcp add` saves to it, and `/mcp` lists it. When a name is in both lists, the later file wins, and in one file the top-level entry wins.

`orchestrator.mcpServers` in either `config.json` lists extra MCP servers for the orchestrator: `{ "name", "url", "headers"? }` over HTTP, or `{ "name", "command", "args"?, "env"? }` over stdio. The two lists merge by name, and your personal file wins. An entry with no name, with neither `url` nor `command`, or named `orbit` is skipped. URLs and args can hold secrets, so keep those in your personal file. A Codex orchestrator is read-only: when Codex asks permission for one of these tools, Orbit denies it unless it's a read.

`/mcp add` takes an `http://` or `https://` URL, or else a stdio command with its arguments. Quotes keep an argument with spaces together. It saves the server to `orchestrator.mcpServers` in `~/.config/orbit/config.json`, replacing one of the same name. It writes nothing when the line is incomplete, the name is `orbit`, a URL has extra arguments, the command doesn't exist, a config file doesn't parse, the orchestrator is busy, Orbit is reloading or this is the demo. To remove or edit a server, edit the file.

## MCP servers from the agent itself

`orchestrator.agentMcpServers`, `true` or `false`, in either `config.json` sets whether the orchestrator also keeps the agent's own MCP servers. Unset, it's `false`. Your personal file wins. `/mcp agent on|off` sets it from the chat, and `orbit config --verbose` says which it is.

The agent's own MCP servers are the ones you set up in the agent itself: for Claude Code, those in `~/.claude.json`, the repo's `.mcp.json` and your claude.ai connectors. Orbit leaves them out by default, because they cost tokens in every session. `/mcp agent on` gives all of them to the orchestrator, never a chosen few. Workers, spec agents and reviewers never get them, and Claude's plugins stay off either way. Codex keeps its own MCP servers whatever the setting says. Orbit's read-only guard covers files and commands, not MCP tools: a Claude orchestrator can call any tool on these servers, including ones that send or change things. The command saves `orchestrator.agentMcpServers` to `~/.config/orbit/config.json`. It writes nothing when the line isn't `on` or `off`, a config file doesn't parse, the orchestrator is busy, Orbit is reloading or this is the demo. A value that's already set changes nothing.
