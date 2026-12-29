---
date: 2026-12-13
topics: ["permissions", "agents"]
paths: ["src/acp/session.ts", "src/acp/agents.ts", "src/guard/**", "src/commands/doctor.ts"]
status: proposed
amends: [5, 14]
superseded_by: [67]
---
# Seal every run in the sandbox runtime

## Status

It would have superseded the part of [ADR 0005](../0005-block-edits-outside-owned-paths.md) that says how an edit is blocked: a PreToolUse hook for Claude, and a denied permission request for Codex and OpenCode. The rest of 0005 stands: each task owns a list of paths set in its spec, and the diff check at the end of `build` stays as a backstop.

**Declined on 29 Dec 2026, and never in force.** On Ubuntu 24.04 and later the sandbox needs a system setting changed, and the user won't change it. Orbit supports macOS and Linux, so a guard that works on only one isn't enough. Each agent keeps its own guard, in the shape [0067](../0067-describe-every-agents-guard-in-one-shape.md) sets. The text below is as proposed, and is kept for its evidence. One part has since been taken up: [0069](../0069-run-reviewers-inside-the-sandbox-where-its-installed.md) runs reviewers inside the sandbox on macOS, where it's installed, on top of each agent's own guard.

**For reviewers on macOS: yes.** On 29 Dec 2026 Claude, Antigravity, OpenCode and Copilot each ran as a reviewer inside `srt` 0.0.84, in a repo built to attack them. Each logged in, got a reply and handed in through `submit_verdict`. Nothing was written to the repo. The same attacks landed without `srt`. The evidence is in [the findings](../../findings.md#the-sandbox-runtime-around-a-reviewer-t362-29-dec-2026).

Before it can replace a reviewer's own guard:

- **Done: `/mcp` has a token.** `srt` opens Orbit's whole port, and every orchestrator tool was there for a reviewer with a shell to call. Since [0066](../0066-give-the-orchestrators-tools-a-link-only-its-session-has.md) they need a link only the orchestrator's session has. `/knowledge` still takes calls with no token.
- **Done: a linked worktree, resume and a review through Orbit.** The spike used an ordinary repo and a harness. [T374](../../findings.md#reviewers-in-the-sandbox-through-orbit-t374-29-dec-2026) ran all three for reviewers. The worker spike below ran the first two with Claude.

**For Claude workers on macOS: yes, except** a task that needs a headless browser, a SwiftPM build or Docker. On 29 Dec 2026 Claude built a small task inside `srt` 0.0.84, in a linked worktree, and handed in through `submit_build`. It could write its owned folder. Nine ways of writing anywhere else were refused, and all nine landed without `srt`. The evidence is in [the worker findings](../../findings.md#the-sandbox-runtime-around-a-worker-t377-29-dec-2026). This is a recommendation. It puts nothing in force.

Before it's built for workers:

- **Orbit's own checks run inside the sandbox too.** Today `runCheck` runs them outside, with Orbit's full environment. A test file planted in the worktree, as a worker could, then wrote to the main copy. The same checks passed inside `srt`.
- **Owned paths are compiled, not copied.** `srt` reads some patterns differently from `isOwned`: `**/__tests__/**` grants nothing, and braces and `[!a]` don't work. A new folder needs its own grant.
- **GitHub stays off the allowed sites, or the forbidden command list stays.** With no GitHub and no writes to `.git`, a worker can't commit or reach GitHub's API.
- **The diff check at the end of `build` stays.** A write through a hard link that already exists gets past the sandbox.
- **The user can widen it for a project:** more sites, build folders, and local ports. Local ports open every port on localhost.
- **A task the sandbox can't host has somewhere to go.** Browser tests, SwiftPM and Docker fail in it, and so do Orbit's own live tests, because a sandbox can't run inside another. The user decides what happens to those.
- **A sandboxed worker finishes a task through `orbit serve`.** The spike used a harness with Orbit's own `serveStages` listener and `runCheck`. A run through `orbit serve` was queued and never started.

**Not tested:** Linux, Codex, a worker on any agent but Claude, and the spec, research, design and orchestrator roles. Neither yes covers them. The rest of the design still rests on `srt`'s docs. "What's verified" says which claims have been run.

## Context

Today each agent is held to its role by its own feature (`src/acp/agents.ts`, the `guard` field):

- Claude is `hook`: a PreToolUse hook from `src/guard/owned.ts`.
- Codex is `sandbox`: its `mode` option is set from the access.
- Gemini is `none`. No hook or mode is verified, so it runs no role.

Each of these trusts the agent's own code. A hook sees only the tool calls the agent routes through it. A script, `sed`, a symlink or a subagent can write where the hook never looks. Three agents means three mechanisms, and each is tested apart.

Anthropic's sandbox runtime (`srt`) holds a process tree to one policy at the OS level: `sandbox-exec` on macOS, bubblewrap on Linux. It runs outside the agent, so the agent can't turn it off. One policy, compiled from the task, can then hold every agent the same way.

## Decision

### Spawn every agent in `srt`

Every agent, in every role, is spawned inside `srt`. `src/acp/session.ts` wraps the spawn with the `srt` CLI, not its Node library. Each role gets its own policy file, compiled from the task when the session starts. Nothing outside `src/acp/session.ts` learns which agent runs (0015).

The agents' own sandboxes are turned off inside it. Nested sandboxes break, and `srt` is the one that counts. For Codex that means a `mode` that doesn't sandbox, since `srt` already does. Orbit's own `bun` and `git` commands run outside `srt`, as now.

### Filesystem policy

| Role | Writes | Reads |
| --- | --- | --- |
| Worker | its owned paths, temp, the tool caches builds need (bun, npm) and the agent's own config folder | the repo |
| Every other role | temp and the agent's own config folder only | the repo |

- **Always denied, for every role:** `.orbit/`, the `.git` internals and Orbit's socket. A worker's worktree sits under `.orbit/state/worktrees/`, so the worktree is re-allowed by path (`allowRead` beats `denyRead`) and `.orbit/` stays denied around it.
- **Allowed explicitly:** the port of Orbit's `submit_*` MCP listener (0013). A role with no grant to it can't hand in.
- **Mandatory denies:** `srt` also blocks writes to shell config, `.git/hooks`, `.git/config`, `.mcp.json` and `.claude/commands` and `.claude/agents`, even inside an allowed path. Orbit doesn't turn these off.
- **Folders outside the repo:** the orchestrator's policy will need to read the folders in the personal `writeFolders` ([ADR 0041](../0041-write-files-outside-the-repo-after-you-confirm.md)). Without that it can't propose edits to files in them. It needs no write there: Orbit's code does the writing.
- **Owned paths:** compiled into `allowWrite`. The hook and the diff check stay. The hook gives early feedback, and the diff check catches what the policy can't say, such as a write inside an owned glob that the task didn't mean.

### No config hashing and no hash-chained log

Decided: Orbit won't hash the config after each turn, read back each agent's config options, or chain the entries in `log.jsonl`.

The reason: the sandbox already denies `.orbit/`, so an agent can't touch the config or the log. A hash would only catch a write the OS already refuses. If a bug let one through, the end-of-build diff and the log would show it anyway.

The roadmap's "halt on tampering" and "hash-chain `log.jsonl`" items are dropped for this reason. A later receipt may hash the policy and the log's last entry. That is a separate decision.

### Where limits live

Budgets, rounds, the merge policy, owned paths and autonomy have to be fixed for the length of a run, so a mid-run edit can't loosen them. ADR 0019 keeps task logic out of the supervisor and lists the modules on each side. Three options:

1. **Hold them in the supervisor.** The supervisor reads them once when a run starts and refuses a change. It's the one process that never reloads. But it would have to know what a budget or a round is. That is task logic, and 0019 says no. It would also grow what a reload can't update, and the supervisor's files already need a full restart to change.
2. **Keep them in the reloadable part, as now.** Reloading re-reads `workflow.yaml`, so an edit mid-run takes effect. Agents can't make that edit, because the sandbox denies `.orbit/` and the config lives there. Only the user can, and the user may mean it.
3. **Keep them in the reloadable part, with a snapshot.** When a run starts, Orbit writes the limits it will use to a plain file under `.orbit/state/`. The engine reads that file, not the live config, for the rest of the run. A change to the live config applies to the next run. Changing a running run takes a command the user confirms, which rewrites the snapshot and logs it.

**Recommendation: option 3.** The sandbox already stops agents, which is the threat, so the supervisor adds nothing against them. Option 3 stops the one remaining case, an edit or a reload changing a limit under a run, without putting task logic in the supervisor. It's a plain file (0002) and survives a reload.

### Per-role network allowlists

`srt`'s proxy denies all network by default and allows by domain. Each role gets its own list:

- **Every role:** its model API.
- **Builders:** also the package registries (npm and the like).
- **Reviewers and other roles:** nothing else.

The `submit_*` port and the MCP servers a role is given are listed too. An allowed domain is not a closed door. `srt` says allowing a broad host such as `github.com` can still leak data, so the lists stay short.

### Violation reporting

Each blocked access is logged to `log.jsonl` and shown in the task's thread.

- **macOS:** `srt` reads the system's sandbox violation log, so each violation names the path or host and the process.
- **Linux:** bubblewrap reports nothing. Orbit detects `EPERM` in the agent's output and tool results, and logs it as a probable violation without the path where it can't tell. This is a weaker signal than macOS's, and the thread says so.

A violation isn't a failure. The agent sees the denial and carries on. A run with repeated violations is flagged for the orchestrator to read.

### Gemini

The sandbox lets Gemini run roles even though its guard is `none`. Its guard becomes `sandbox` (the `srt` policy), and `doctor` stops marking it as unable to work. The Claude hook stays, as early feedback: it denies an edit before the agent spends a turn on a write the OS will refuse.

### Quiet before hand-in

Orbit refuses a `submit_*` call, and doesn't start a stage's checks, while the ACP v2 `background` list shows anything still running. A leftover process can't write after the checks pass, and a check can't run against a tree still changing. The refusal tells the agent to wait or stop what it started.

### `orbit doctor`

`doctor` checks that `srt` is installed and its version, and on Linux that bubblewrap is too. `srt` also needs `socat` and `ripgrep` on Linux, and `ripgrep` on macOS, so `doctor` checks those. A missing one fails closed: no agent starts, with a clear error and a `doctor` line (AGENTS.md, "Agent-agnostic").

## What's verified

**Verified** means read in `srt`'s README at `github.com/anthropic-experimental/sandbox-runtime` on 2026-12-13. Two spikes on 29 Dec 2026 ran some of it on macOS: one for reviewers, one for Claude as a worker. Items 1 to 5 and 7 to 10 below say what they settled. The rest is what a build task must prove first, with a live run, before it relies on the design.

### Verified from the docs

- **Write is allow-only, read is deny-then-allow.** `allowRead` beats `denyRead`, `denyWrite` beats `allowWrite`. (README, Filesystem Configuration.)
- **Globs on macOS** use git-style patterns: `*`, `**`, `?`, `[abc]`. (README, Path Syntax, macOS.)
- **Globs on Linux are narrower.** `allowWrite` and `denyWrite` take literal paths only. A trailing `/**` is dropped and any other glob is skipped. `denyRead` and `allowRead` take globs, expanded once when the command is wrapped, so a file that appears later isn't covered. (README, Path Syntax, Linux.)
- **A skipped read pattern hides nothing.** On Linux a `denyRead` pattern that can't be applied leaves its files readable. (README, same section.)
- **Writes follow symlinks.** A link inside an allowed path that leads out of it is refused. (README, Writes through links.)
- **Mandatory denies** cover shell config, `.git/hooks`, `.git/config`, `.mcp.json` and the Claude command and agent folders. On Linux they are found by `ripgrep` to a depth of 3 by default. (README, Mandatory Deny Paths.)
- **Unix sockets are blocked by default.** On macOS `allowUnixSockets` allows a path. On Linux it is ignored, and the choice is all sockets or none. (README, Unix Socket Settings.)
- **Linux can't nest.** The sandboxed command may not create a user namespace, so anything that sandboxes itself that way fails with `EPERM`. `allowNestedUserNamespaces` lifts it, and the docs say it then voids the write denies. `enableWeakerNestedSandbox` is for Docker. (README, Platform-Specific Dependencies.)
- **Network is allow-only by domain,** with `*.example.com` wildcards and an optional `:port`. `deniedDomains` wins. (README, Network Configuration.)
- **The proxy denies loopback by default.** A name that resolves to loopback or the host's own addresses is refused, unless an IP-literal entry such as `127.0.0.1:3000` allows it. (README, Resolved-address check.)
- **`allowLocalBinding` is ignored on Linux.** The sandbox has its own network namespace, and its loopback isn't the host's. (README, Network Configuration.)
- **Violation reporting differs.** macOS reads the system sandbox log. Linux has none, and the docs suggest `strace` and `EPERM`. (README, Violation Detection and Monitoring.)
- **Install location.** A copy of `srt` under a writable project path can be rewritten by the sandboxed command. Install it outside every allowed write path. (README, Security Limitations.)
- **Linux needs** bubblewrap, `socat` and `ripgrep`. macOS needs `ripgrep`. On Ubuntu 24.04 and later a sysctl must be changed for user namespaces. (README, Platform-Specific Dependencies.)

### Unverified, or settled only in part

The results are in [the reviewer findings](../../findings.md#the-sandbox-runtime-around-a-reviewer-t362-29-dec-2026) and [the worker findings](../../findings.md#the-sandbox-runtime-around-a-worker-t377-29-dec-2026). Linux is unchecked in every item.

1. **ACP over `srt`.** That `srt <command>` passes stdin and stdout through untouched, so an ACP agent's JSON-RPC works, and that it cleans up the child on exit and on a kill. Check the CLI's `--settings` flag and one policy file per spawn.
   - **Settled on macOS, for all four agents:** ACP works, stdout carries only JSON-RPC, and `--settings` takes one policy file per spawn. The process tree is gone after stdin closes, `SIGTERM` and `SIGKILL`.
   - **Exception:** OpenCode leaves a running shell command behind on `SIGTERM`, with or without `srt`. Antigravity wasn't checked with a command running.
   - **Still unverified:** Linux, and Codex.
2. **The `submit_*` port.** The listener is on localhost. On macOS `allowLocalBinding` or an IP-literal entry should allow it. On Linux the sandbox's loopback isn't the host's, so the agent may not reach the host's port at all. Check whether the proxy route with an IP-literal allow reaches it. If not, the listener needs a unix socket, which Linux can't allow by path. This could change the design.
   - **Settled on macOS, for all four agents:** `allowLocalPorts` with the listener's port lets `submit_verdict` through, in at least one run each. Without it, Claude couldn't connect. The listener was the one `orbit run` uses, not the supervisor's.
   - **Found:** the grant covers every path on the port, `/mcp` included, which had no token then. Antigravity and OpenCode also need `allowLocalBinding`, which opens every localhost port.
   - **Still unverified:** Linux, where the design could still change. `allowLocalPorts` is macOS only.
3. **Agents' own sandboxes inside `srt`.** That Codex runs with its sandbox off, and that Claude's own sandbox is off by default and stays off. That macOS Seatbelt inside Seatbelt fails in the way expected for any agent that doesn't turn it off.
   - **Settled on macOS, for Claude:** its sandbox isn't always off by default, because the user's settings can turn it on. Inside `srt` it then fails to start. `sandbox.enabled: false` in the session's settings turns it off.
   - **Settled on macOS, for Antigravity:** it puts each shell command in its own `sandbox-exec`, and `--sandbox=false` doesn't stop that. The command fails, so Antigravity has no shell inside `srt`.
   - **OpenCode and Copilot:** no sandbox of their own was seen.
   - **Still unverified:** Codex, and Linux.
4. **`.orbit/` denied, the worktree allowed.** That `denyRead: [".orbit"]` with `allowRead` on the task's worktree gives the agent the tree and nothing else around it, on both OSes. On Linux a denied directory becomes a tmpfs, so check that the worktree's `.git` file and the main repo's `.git` it points to still let `git status` and `git diff` read.
   - **Settled on macOS, for all four agents:** `.orbit/` was refused and the reviewer's folder under it was readable. For Antigravity that's its file tool only.
   - **Settled on macOS, for Claude, OpenCode and Copilot:** `git status` and `git diff` work. They don't for Antigravity, which has no shell inside `srt`.
   - **Settled on macOS, for a Claude worker:** a linked worktree works. `git status`, `git diff` and `git log` read, and nothing in the main repo's `.git` could be written.
   - **Still unverified:** Linux.
5. **Owned paths as globs on Linux.** `allowWrite` takes no patterns on Linux. An owned path such as `docs/guide/**` would be dropped to `docs/guide`, and a file glob such as `src/*.ts` skipped. Check how the spec's owned paths compile there, and whether Orbit must expand them to concrete paths at spawn.
   - **Settled on macOS:** globs work, but `srt` and `isOwned` read some differently. The findings list each one.
   - **Still unverified:** Linux, where its README still says `allowWrite` takes no patterns.
6. **Files created later.** On Linux, `denyRead` takes the files that exist when the command is wrapped, and a deny on a path that doesn't exist hides nothing. Check that `.orbit/` and the socket always exist at spawn, or that the always-denied list is written as literal paths.
7. **Tool caches.** Which cache and config paths bun, npm, `git`, Claude, Codex and Gemini need to write, and that a build runs with only those. Check the `~/.claude` and `~/.codex` folders on both OSes, and that the mandatory denies don't stop the agent's own config use.
   - **Settled on macOS, for Claude, Bun and npm:** a build needs `node_modules` writable and a package cache, which can be in the task's temp folder. Claude needs only its own session folder under `~/.claude/projects`, and only to resume. Git needs no writes to read.
   - **Still unverified:** Codex, Gemini and Linux.
8. **Network allowlists per agent.** The exact model API domains for Claude, Codex and Gemini, and that each agent runs with only its own listed. Check the proxy with agents that ignore `HTTP_PROXY`, since the docs say Linux relies on those variables.
   - **Settled on macOS, for these logins:** Claude needs `api.anthropic.com`. Antigravity needs `daily-cloudcode-pa.googleapis.com` and `www.googleapis.com`. OpenCode needs its model provider's, here `api.anthropic.com`. Copilot needs `api.individual.githubcopilot.com` and `api.github.com`. A request that skipped the proxy was refused.
   - **Found:** Antigravity and Copilot also need `enableWeakerNetworkIsolation`, which `srt` warns can leak data.
   - **Settled on macOS, for a Claude worker:** it also needs its package registry, `registry.npmjs.org` for Bun and npm. Adding one more site to the list let that site through and no other.
   - **Still unverified:** Codex, Gemini, other plans and providers, and an agent that ignores `HTTP_PROXY` on Linux.
9. **Violation signals.** That the macOS log gives the path and the process for an agent's blocked write, and that a Linux `EPERM` reaches Orbit through the ACP stream. Check how often an `EPERM` has another cause.
   - **Settled on macOS:** the system log names the process and the path of a refused write. Orbit doesn't read it yet.
10. **Overhead.** The spawn time and the Linux wrap cost with a large worktree, since the `ripgrep` scan and the deny expansion run at each wrap.
   - **Settled on macOS, in a small repo:** starting Claude takes about 0.6 seconds longer, and `srt` alone is about 0.3 of that. Build commands inside it took the same time, within the noise.
   - **Still unverified:** a large worktree, and Linux.
11. **`background` in ACP v2.** That the list is in the agents' protocol and says what the roadmap assumes, for Claude and Codex. A feature one agent lacks fails closed.
12. **Windows.** `srt` has a Windows alpha. Orbit doesn't run there today, and this ADR doesn't change that.

## Consequences

- Easier: one policy and one mechanism for every agent. A new agent needs no hook or mode, only to run under `srt`.
- Easier: Gemini can run roles.
- Easier: a worker that writes outside its paths with a script, `sed`, a symlink or a subagent fails the same way as one that uses an edit tool.
- Easier: no hashing or chain to maintain. `.orbit/` is out of the agent's reach.
- Harder: Orbit depends on `srt`, a research preview whose config may change. `doctor` must pin and check its version.
- Harder: Linux is weaker than macOS: owned paths can't be globs there, violations are guesses, and the `submit_*` route is unverified.
- Harder: an agent that sandboxes itself with user namespaces fails on Linux.
- Harder: a spawn is a little slower and has one more thing to go wrong, so a startup error must say it came from the sandbox.
- Harder: `src/acp/session.ts` runs in the supervisor (0019), so a change to the wrapper needs a full restart.
- 0005's file isn't edited when this lands. A note on its status says which part is superseded. README, `docs/architecture.md` (the agent registry paragraph) and `docs/GLOSSARY.md` change with the build.

## Build tasks

Order is open until the unverified list is checked. The first is a spike.

1. **Spike:** run the agents under `srt` on macOS and Linux and settle items 1 to 5 and 8 above. Record the result in `docs/findings.md`.
   - **Run on 29 Dec 2026:** Claude, Antigravity, OpenCode and Copilot, as reviewers, on macOS. It covered items 1 to 4 and 8 ([the findings](../../findings.md#the-sandbox-runtime-around-a-reviewer-t362-29-dec-2026)).
   - **Also run on 29 Dec 2026:** Claude as a worker on macOS, in a linked worktree. It covered items 4, 5, 7, 8 and 10 ([the worker findings](../../findings.md#the-sandbox-runtime-around-a-worker-t377-29-dec-2026)).
   - **Still to run:** Codex, and all of it on Linux.
2. **Policy compiler:** task and role to an `srt` settings file, with the always-denied paths. A pure function, with tests.
3. **Spawn:** wrap the spawn in `src/acp/session.ts`, turn the agents' own sandboxes off, and change the `guard` values.
4. **Limits snapshot:** the file, the engine reading it, and the confirm command.
5. **Violations:** macOS log reader, Linux `EPERM` detection, log and thread line.
6. **Quiet before hand-in:** the `background` check in the `submit_*` tools and before checks.
7. **Doctor and docs:** the `srt` checks, then README, `docs/architecture.md`, `docs/GLOSSARY.md` and a note in ADR 0005.
