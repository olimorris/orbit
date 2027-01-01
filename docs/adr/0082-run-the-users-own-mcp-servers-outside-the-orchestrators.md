---
date: 2026-12-30
topics: ["agents", "permissions", "config", "supervisor"]
paths: ["src/mcp/user-servers.ts", "src/acp/session.ts", "src/config/load.ts", "src/sandbox/sandbox.ts", "src/supervisor/main.ts"]
amends: [81]
---

# Run the user's own MCP servers outside the orchestrator's sandbox

## Status

Changes one part of [0081](0081-run-the-orchestrator-inside-the-sandbox.md): it rejected running the user's MCP servers outside. The rest of it stands.

## Context

The agent started every MCP server with a `command`, so on macOS each one was in the orchestrator's sandbox. A server that saves files needed its folders listed. A server that comes inside a Mac app with a sandbox of its own couldn't start at all. macOS won't start a program that has the App Sandbox entitlement inside another sandbox, even one that allows everything, so no entry in `orchestrator.sandboxAllows` helps ([findings](../findings.md#a-mac-apps-own-mcp-server-in-the-sandbox-t408-30-dec-2026)).

0081 gave two reasons against running them outside. The agent starts them, so they're in its process tree. And a script could use one to get out.

**Both have changed.** Orbit can start them itself. And a script can't call one: the server's input and output are with Orbit, and its link is a random token that only the agent is given.

## Decision

**Orbit starts the orchestrator's MCP servers that are the user's own, outside the sandbox.** Those are the ones with a `command` in the personal config: `mcpServers`, `orchestrator.mcpServers` and what `/mcp add` saves. The agent reaches each over HTTP on a link of its own.

- **Where an entry came from decides, not what it says.** Only the config's loader marks an entry, and it drops the mark from what a file holds. When both files have a name, the personal entry counts if it's valid.
- **A repo can't choose what runs.** A program that is in the repo, or that a link leads to through it, stays inside. A server starts in the home folder, and gets nothing in its environment from Orbit that points into the repo.
- **The agent sends messages, and nothing else.** The program, arguments and environment are fixed as the session starts.
- **A link is like the orchestrator's own** ([0066](0066-give-the-orchestrators-tools-a-link-only-its-session-has.md)): 24 random bytes, shut with the session, and never in a log, a file or an argument.
- **They live as long as the session.** The supervisor holds them, so they carry on through a reload. When the session ends, so do they and all they started.
- **One that can't start is said in the chat.** The orchestrator and the rest start.
- **It's the same everywhere,** also where there's no sandbox.

## Alternatives rejected

- **A setting that lists which servers run outside.** The user already chose each one by adding it, and an app's own server would still fail until they found the setting.
- **Run the repo's servers outside too.** A repo could then run any program with none of the sandbox's limits.
- **Open more in the sandbox for them.** Nothing opens it for an app's own server.
- **Pass on a server's requests to the agent,** such as asking the user for input. It needs a second channel with its own failures, and few servers ask. The server is told the agent can't be asked.

## Consequences

- Easier: a server works as it does in any other MCP client, with nothing to list.
- **What risk is left: a server outside can do anything the user can.** A page or a file that misleads the orchestrator can get it to call one, and the sandbox no longer limits what that call does. Orbit's hook and permission rules judge the call as before, and don't judge what the server then does.
- **An entry's `args` are the user's word.** One that names a script in the repo runs that script outside.
- Harder: a server that relied on starting in the repo needs the path in its `args`.
- A process that a server put in a group of its own is missed if that server dies before it's stopped.
- `orchestrator.sandboxAllows` is now for command-line tools, and for the servers that stay inside.
- What must stay true: no other role's servers run outside, and no file can set the mark.
