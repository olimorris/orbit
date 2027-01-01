---
date: 2026-12-30
topics: ["agents", "permissions", "config"]
paths: ["src/agents/**", "src/guard/**", "src/sandbox/**", "src/acp/session.ts", "src/acp/capability.ts", "src/config/sandbox-settings.ts", "src/config/settings.ts", "src/config/change.ts", "src/orchestrator/conversation.ts", "src/runtime.ts"]
amends: [70, 73, 74, 76]
amended_by: [82]
---

# Run the orchestrator inside the sandbox

## Status

Changes part of four decisions. The rest of each stands.

- [0070](0070-ship-the-sandbox-with-orbit-on-by-default.md): `reposWithoutSandbox`, the check, doctor's line and the chat's warning cover the orchestrator too.
- [0073](0073-move-to-one-sandbox-for-every-agent-in-place-of-each-agents.md): it left the orchestrator outside. On macOS every Claude role is now in the sandbox.
- [0074](0074-run-every-agent-that-only-reads-inside-the-sandbox.md): the orchestrator is no longer the exception. Its setting `allowedSitesForSpecReportAndHelperAgents` is now `allowedSitesForAllButWorkersAndReviewers`, and covers the orchestrator.
- [0076](0076-let-sandboxed-agents-read-github-but-not-change-it.md): its GitHub rules and the shut `~/.ssh` cover the orchestrator too.

## Context

The orchestrator was the last Claude role with only its hook. The hook reads a command, not the script it runs. In [a live run](../findings.md#the-sandbox-runtime-around-the-orchestrator-t390-30-dec-2026), a script it was told to run could write anywhere, the repo and its git hooks included.

That run also showed what the policy of the other roles breaks for it. It couldn't read `.orbit/`, which its own prompt sends it to. It lost results too big for its context. The user's own tools and MCP servers couldn't save a file or talk to a running app. No other role is given those by default.

## Decision

**On macOS a Claude orchestrator starts inside `srt`, new or resumed.** Its hook stays on, unchanged. With no working sandbox, or in a repo in `reposWithoutSandbox`, it starts with the hook alone, and doctor and the chat's warning name it.

**It reads all of the repo's `.orbit/`, and writes nothing there or in the repo.** Orbit's own code still writes its config, memory, roadmap and files for it, outside the sandbox.

**It writes its own session's transcript and all of its own folder beside that.** The transcripts and folders of chats that were there before are held, new or resumed.

**A resume that fails starts the agent again.** The sandbox of a resumed session opens that session's files alone, so a fresh session inside it would never be saved.

**It reaches the sites a spec or helper agent does.** That's any site, or the user's list. A list set before this change has to be renamed: the old name isn't read.

**The user opens more for its tools with `orchestrator.sandboxAllows`:** folders to write, unix sockets and local ports. Its rules:

- It counts from the personal config only. A repo can't open anything.
- Nothing is open unless it's listed, and only the orchestrator and what it starts get it.
- No entry opens the repo, `.orbit/` or `~/.config/orbit`, whether it names one, holds one or links to one.
- No entry opens Orbit's own socket. Whoever can write to it can answer as the user. `srt` opens every socket under a path and can shut none again, so an entry that is a folder, or that leads to Orbit's socket, is dropped. `allowAllUnixSockets` is never set.
- A change counts from the orchestrator's next session, because its session outlives `/reload`.

**When the sandbox refuses a tool, the chat says so once.** It names what was refused and the setting that opens it, or says that no setting does. What Claude Code, git, npm, Go and Python try by themselves and work without is left out. What an agent works without is data in its guard.

## Alternatives rejected

- **Leave the orchestrator outside.** Its scripts could change anything the user can.
- **Open only some files in `.orbit/`.** Each new kind of file would need adding, and it reads all of it today.
- **Open the folders of known tools by default.** Orbit can't know which tools a user trusts, and a hostile script gets whatever is open.
- **Run the user's MCP servers outside.** The agent starts them, so they're in its process tree. A script could also use one to get out.
- **A folder of sockets.** It could come to hold Orbit's own.
- **A setting that turns the sandbox off for the orchestrator alone.** `reposWithoutSandbox` is enough until someone needs it.
- **Tell the orchestrator, not the user, what was refused.** Only the user can open it.

## Consequences

- Easier: nothing the orchestrator sets off can change the repo, its git hooks or the user's files, apart from what the user opened.
- Harder: a tool or MCP server that saves files, or talks to an app, stops working until the user lists what it needs.
- **A script can use whatever is opened, too.** A folder that holds config or code can be made to run something later, outside the sandbox.
- **Still open:** a script can send what it reads to any site, `.orbit/` and the user's tokens included. The list of sites closes most of it.
- macOS doesn't say which machine a direct connection was for. So the chat names a port, and says the setting helps if it's on this Mac.
- Must stay true: the policies of the other roles never read `orchestrator.sandboxAllows`.
- A session open for days, with a login renewal in it, is untested. So are Codex as the orchestrator, and Linux.
