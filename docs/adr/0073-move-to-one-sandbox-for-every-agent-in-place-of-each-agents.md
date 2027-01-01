---
date: 2026-12-29
topics: ["agents", "permissions"]
paths: ["src/agents/**", "src/guard/**", "src/sandbox/**", "src/acp/session.ts", "docs/adding-an-agent.md"]
amends: [67]
amended_by: [74, 75, 81]
---

# Move to one sandbox for every agent in place of each agent's own lock

## Status

Sets where Orbit is heading. It changes no code, and nothing below is true until the change that builds it lands. Until then, the earlier decisions describe what Orbit does.

Changes part of [0067](0067-describe-every-agents-guard-in-one-shape.md): in the end state no agent has a lock of its own, and one operating system sandbox holds every agent. 0067 rejected that, because of Ubuntu. [0071](0071-set-up-the-linux-sandbox-with-one-command-the-user-runs.md) has since found a way that leaves the kernel setting alone.

Changed in part by [0074](0074-run-every-agent-that-only-reads-inside-the-sandbox.md): spec, research, design and helper agents are in the sandbox on macOS, and keep web pages and GitHub issues. Where the text below says that isn't done or decided, 0074 replaces it.

Changed in part by [0075](0075-run-workers-and-orbits-checks-inside-the-sandbox.md): on macOS, Claude workers and the checks Orbit runs for a task are in the sandbox too, and a setting turns it off for them in one repo. Where the text below says that isn't built, that decision replaces it.

Changed in part by [0081](0081-run-the-orchestrator-inside-the-sandbox.md): on macOS the Claude orchestrator is in the sandbox too. Where the text below says it isn't, 0081 replaces it.

## Context

Each agent is held by a lock of its own: a hook, a sandbox mode or a proof. Each one is custom code, trusts that agent's own program and needs its own live evidence. That doesn't scale to other ACP agents.

Anthropic's sandbox runtime (`srt`) holds a whole process tree in the operating system, whatever the agent does. Reviewers run in it on macOS today ([0069](0069-run-reviewers-inside-the-sandbox-where-its-installed.md), [0070](0070-ship-the-sandbox-with-orbit-on-by-default.md)). An agent the user adds is held by nothing else ([0072](0072-let-any-acp-agent-review-inside-the-sandbox.md)).

The user decided on 29 December 2026 that Orbit goes all in on the sandbox, for writing and reviewing.

## Decision

**One sandbox, built the same way for every agent, replaces each agent's own lock.** In the end state no agent starts without it, unless the user has turned it off for that repo.

```mermaid
flowchart TB
    role["The role<br/>worker, reviewer and so on"]
    owned["The task's owned paths"]
    entry["The agent's entry<br/>(data only)"]
    shared["Orbit's shared code"]
    policy["One sandbox policy<br/>what may be written and reached"]
    subgraph box["Inside srt: the operating system holds the policy"]
        agent["The agent, and everything it starts"]
    end
    code["Orbit's code, outside the sandbox"]
    repo["Commit, push and merge"]

    role --> shared
    owned --> shared
    entry --> shared
    shared --> policy
    policy -- "srt starts the agent inside it" --> agent
    agent -- "hands in over MCP" --> code
    code -- "only Orbit's code" --> repo
```

**An agent is an entry of data:**

- its command
- the sites it reaches
- where it saves sessions
- how its own sandbox is turned off
- how to check its login

A switch that loosens the policy, such as opening local ports, is data in the entry too.

**Shared code never tests which agent it has.** Anything one agent needs beyond data has to be justified in an ADR.

**What each role may write and reach in the end state.** Every session can also reach Orbit's own port, to hand in.

| Role | May write | Sites it may reach |
| --- | --- | --- |
| Orchestrator | No file in the repo. Its temp folder and where its session is saved | Its agent's. Whether it needs more, such as to read GitHub, isn't decided |
| Spec, research, design and helper | Its temp folder and where its session is saved | Its agent's. Whether these roles keep web pages and GitHub issues isn't decided |
| Worker | The task's owned paths, `owned.alsoEditable`, files a rebase opened, what a build needs (such as `node_modules`), its temp folder and where its session is saved | Its agent's, the package registries and local ports. Not GitHub |
| Reviewer | Its temp folder and where its session is saved. An added agent also gets its `writableFolders` | Its agent's. For an added agent, its `allowedSites` |

The checks Orbit runs on a task's code are sandboxed too, because a check runs what the worker wrote. They get the worker's writes and sites, without the agent's sites or saved sessions.

**Orbit's own file writes and its commits, pushes and merges stay outside the sandbox.** They're Orbit's code, not an agent.

**What goes, once every role is in the sandbox:**

| What goes | What it does today | What has to cover it first |
| --- | --- | --- |
| Claude's hook (`src/guard/owned.ts`) | Refuses an edit outside the owned paths, and every edit in a read-only role | The policy's write rules |
| The command reader (`src/guard/commands.ts`) | Refuses commands that commit, push, merge or write elsewhere, and `orbit sandbox setup` and `undo` | The policy, for writes. For GitHub and the rest, see below |
| Antigravity's hook and its proof | Gives a reviewer only file reads and Orbit's tools, and proves the hook runs | The policy, and Orbit's check that `srt` holds a command |
| Codex's mode as a lock | Holds Codex to `read-only` or `workspace-write` | The policy. How Codex's own sandbox is turned off isn't known |

**What stays:**

- The diff check at the end of build. After each of a worker's turns, Orbit puts back files that changed outside the owned paths. It's Orbit's code, and depends on no agent.
- The merge gate. Only Orbit's code merges, and only when the merge policy allows it.

**No lock is removed until the sandbox is shown to cover what it stops.** That takes workers and the other roles in the sandbox, and a live run on Linux. Until then, a role with a lock starts with it alone when the sandbox can't run. That fallback is only for the changeover.

**Orbit never turns off `kernel.apparmor_restrict_unprivileged_userns`, or tells anyone to.** [0071](0071-set-up-the-linux-sandbox-with-one-command-the-user-runs.md) stands.

## Not built or not decided yet

As of this ADR, none of this is done:

- **Workers and the orchestrator in the sandbox.** Neither is. Orbit's checks aren't either. The orchestrator has since been [tested there](../findings.md#the-sandbox-runtime-around-the-orchestrator-t390-30-dec-2026).
- **Spec, research, design and helper agents.** They're outside it until T380 merges.
- **Linux.** Nothing is sandboxed there. `orbit sandbox setup` hasn't run on a real Linux machine.
- **Codex in the sandbox.** It's untested, and its own sandbox may fail inside it.
- **A script using the user's GitHub login.** How it's stopped isn't decided. Keeping GitHub off an agent's allowed sites is the likely way. It has to hold before the command reader goes.
- **A worker whose sandbox the user has turned off.** Some projects can't run inside `srt`, such as ones with browser tests, Docker or Swift builds. The user has decided they can turn it off for their workers, and that setting isn't built yet. What holds such a worker once the locks are gone isn't decided. It's to be settled with the user first.

## Alternatives rejected

- **Keep a lock for each agent, with the sandbox around it.** Every new agent would still need custom code and its own evidence.
- **Remove the locks now.** Workers, the orchestrator and every role on Linux would have nothing holding them.

## Consequences

- Easier: adding an agent is writing its entry and running a live test.
- Easier: one policy says what a role may do, for every agent.
- Harder: an agent is no longer told at once, in words, why a write was refused. It sees an error from the operating system.
- Harder: `srt` is a research preview, and every role will depend on it.
- Harder: the policy doesn't stop everything. Code inside can read most of the disk and send it to a site it's allowed. A worker's local ports reach every service on the machine, and a hard link that already exists gets past the write rules ([findings](../findings.md#the-sandbox-runtime-around-a-worker-t377-29-dec-2026)).
- Harder: a project the sandbox can't host gets less protection than it does today, unless the last point above is settled.
- Must stay true: the guarantees of [0022](0022-let-users-define-the-lifecycle.md). Removing a lock mustn't remove one of them.
