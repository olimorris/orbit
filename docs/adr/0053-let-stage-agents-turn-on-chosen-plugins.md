---
date: 2026-12-26
topics: ["skills", "config", "agents"]
paths: ["src/acp/plugins.ts", "src/acp/session.ts", "src/agents/registry.ts", "src/guard/owned.ts", "src/config/workflow.ts", "src/tasks/engine.ts", "src/commands/doctor.ts"]
amends: [17, 33, 43]
---

# Let stage agents turn on chosen plugins

## Status

Amends three ADRs. Plugins are still off by default.

- [0017](0017-start-agents-lean.md): a stage session may turn on the plugins the config names for its role.
- [0033](0033-give-each-role-only-the-skills-it-is-chosen.md): a plugin's skills can now reach a stage agent.
- [0043](0043-give-a-task-its-own-skills.md): `create_task` takes a `plugin:skill` name when the plugin is on for the role.

## Context

Lean sessions turn the user's plugins off, so a skill that ships in a plugin couldn't reach a stage agent. The only way round was to copy it into a skills folder and keep the copy up to date.

Claude Code can't load a plugin's skills without its hooks. A plugin's hook can approve a tool call, or change what it does. Tested live, a `PreToolUse` hook changed a call after Orbit's hook had passed it: a file landed outside the owned paths and a forbidden command ran (docs/findings.md, T278).

## Decision

A top-level `plugins` list in either `config.json` turns plugins on per role: `{ "name": "plugin@marketplace", "roles"? }`.

- Roles are `spec`, `report`, `worker` and `reviewer`. No `roles` means all four. The orchestrator and helpers never get one.
- The two files' lists merge by name, and the personal file wins.
- A plugin loads whole. Its hooks run and all its skills and commands are on. Its MCP servers don't load, because `strictMcpConfig` stays on.
- Every other plugin the user turned on is still sent as `false`. With no entry for the role, the session's request is the same as before.

The guard still wins. A session with a plugin on gets three more things:

- `permissions.ask` rules for each tool Orbit guards. Claude Code then asks Orbit about the call as it will run, after every hook has changed it. Orbit checks it with the same rules as its own hook, and refuses a guarded call that doesn't show what it would do.
- `sandbox.autoAllowBashIfSandboxed: false`. Without it, Claude Code's sandbox lets Bash skip the question.
- A check before it starts. A plugin that declares a `PermissionRequest` hook is refused, because that hook could answer the question in Orbit's place. So is one whose hooks Orbit can't read.

It fails closed. A session doesn't start when a plugin isn't installed, can't be checked, or the agent can't load plugins. A `plugin:skill` name whose plugin is off for the role is refused too, and the message shows the entry that turns it on.

`src/acp/plugins.ts` reads the plugins. Only it and `session.ts` know how Claude Code loads one.

## Alternatives rejected

- **Load the skills without the hooks.** Claude Code has no such setting. `disableAllHooks` would turn off Orbit's guard as well.
- **Copy a plugin's skills into a skills folder.** A skill can depend on its plugin's own files and variables, and the copy goes stale.
- **Rely on Orbit's hook alone.** It's what the live test broke: hooks don't see each other's changes.
- **Turn on every plugin the user has.** It brings back the tokens ADR 0017 saved, and runs hooks nobody chose for these agents.

## Consequences

- A stage agent can use a plugin's skills, at the cost of that plugin's tokens in each session.
- The guard holds the agent's own tool calls. It can't hold a hook's process, which runs any code as the user. The guide says so plainly.
- A skill that runs a shell command as it loads fails in these sessions, because that command can't be asked about.
- Orbit reads a plugin's folder the way Claude Code does. When Claude Code adds a place to declare hooks, `plugins.ts` must follow.
- Any tool added to the guard's list must stay in the ask rules. Both come from one list, `GUARDED`.
- Synced, skills-folder and built-in plugins that load in every stage session today still do, hooks included. Orbit doesn't check those. Only their skills are hidden.
- `plugins.ts` and `guard/owned.ts` load in the supervisor, so a change to either needs a full restart.
