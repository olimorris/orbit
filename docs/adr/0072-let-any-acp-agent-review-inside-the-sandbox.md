---
date: 2026-12-29
topics: ["agents", "permissions", "config"]
paths: ["src/config/added-agents.ts", "src/agents/**", "src/guard/**", "src/sandbox/**", "src/agents/registry.ts", "src/acp/session.ts", "src/commands/doctor.ts"]
amends: [67, 39, 69, 70]
amended_by: [95]
---

# Let any ACP agent review inside the sandbox

## Status

Changes part of three decisions, and does what a fourth asks for. The rest of each stands:

- [0067](0067-describe-every-agents-guard-in-one-shape.md): a guard can now have no lock and no proof, when the sandbox is all that holds its agent. An agent can also come from the user's config, not only the registry.
- [0069](0069-run-reviewers-inside-the-sandbox-where-its-installed.md): the sandbox isn't optional for such an agent, and the user says what it opens. For the agents Orbit knows, it stays optional.
- [0070](0070-ship-the-sandbox-with-orbit-on-by-default.md): it says an agent with no lock never starts without the sandbox, and that no such agent exists yet. These are the first.
- [0039](superseded/0039-run-sessions-on-acp-v2-or-v1.md): an agent with no `protocol` is asked for its version. The registry's agents keep theirs.

Partly changed by [0095](0095-run-every-session-on-acp-v1.md): every agent runs on ACP v1, so the part of "Orbit asks the agent for what it can" that asks for v2 no longer holds. The effort option is still found in what the session offers.

## Context

Each new agent has cost a guard, a registry entry and a live test, because Orbit had to trust that agent's own lock. OpenCode, Copilot and any other agent waited for someone to write one.

Since 0069, the operating system can hold a whole reviewer, whatever the agent does. A reviewer changes nothing, so a policy that lets nothing in the repo change is enough to hold it. A worker must write in the repo, so it isn't.

Orbit knows nothing about such an agent: not its sites, its folders, its ACP version or how it words a permission request.

## Decision

**An agent with no guard of its own can review inside the sandbox.** The user adds it to `addedAgents` in `~/.config/orbit/config.json`. It can be a reviewer or a review's `fallback`, and has no other role.

**It fails closed.** Without a working sandbox no process of it starts, for a review or a probe. The error is a `GuardError`, so the review goes to its fallback at once. No setting or environment variable skips this.

**It doesn't start in a repo in `reposWithoutSandbox`.** The user turned the sandbox off there, so nothing would hold it. Running it in the sandbox anyway would go against what they asked for.

**Only the personal file can add one.** An entry names a command to run, and what its sandbox opens. A repo that could do that would run its own code on the machine of anyone who opened it. The same key in the repo's `config.json` or `workflow.yaml` does nothing.

**The user opens sites, folders and two switches. Some paths never open.** The policy denies the repo, its git folder and worktrees, `.orbit/` and `~/.config/orbit`, each by its real path too. A denied path wins over an open folder that holds it, so `~` can't open them either.

**It has the same `Guard` shape as any agent.** `addedGuard` turns the entry into one, with `onlySandbox` set. Shared code reads that. It never asks who added the agent.

**Orbit asks the agent for what it can.** Its first `initialize` asks for v2, and the reply's version decides which client runs. The effort option is found in what the session offers. Neither is a setting.

**Orbit allows its permission requests, except a command its command guard refuses.** Its titles aren't known, so refusing the ones Orbit doesn't recognise would also refuse the hand-in. The sandbox stops the writes.

**A name Orbit already runs is refused.** An entry can't replace a known agent's lock with the sandbox alone.

**Orbit names a refused site or folder only when `srt` or macOS reports it.** With no report it says nothing about the sandbox, because a guess sends the user to open something for no reason.

## Alternatives rejected

- **Let it run with no sandbox, after a warning.** Nothing would then hold it.
- **Let a repo suggest an agent, and ask the user to approve it.** One yes would run a stranger's command. Someone who shares a `workflow.yaml` can say in the repo's docs what to add.
- **Refuse a `writableFolders` that holds the repo.** Links and new worktrees change what a folder holds. Denied paths hold whatever the entry says.
- **Settings for the ACP version and the effort option.** The user would have to find both, and the agent already says.
- **Let it build as well.** That needs rules for writing in the worktree and running its tools. T377 looked into it.

## Consequences

- Easier: a new reviewer takes a few lines of config, and no change to Orbit.
- Harder: the user finds the sites and folders. Doctor names what was refused, one run at a time.
- Harder: it's macOS only, until the sandbox is.
- It can read most of the disk and send it to a site it's allowed. A folder the user opens can hold settings or code that run later, outside the sandbox. The guide says both.
- The agent's definition travels with each session's options, because the supervisor reads no config. So a change needs only `/reload`.
- Must stay true: every start of an agent with `onlySandbox`, probes too, goes through the sandbox.
