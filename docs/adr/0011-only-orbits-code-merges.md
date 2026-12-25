---
date: 2026-12-05
topics: ["merging", "permissions"]
paths: ["src/guard/commands.ts", "src/merge/**", "src/tasks/git.ts", "src/acp/session.ts"]
amended_by: [14]
---
# Only Orbit's code merges, and no agent session pushes, pulls or commits

## Context

In a live test the user said "1" in the chat, and the orchestrator ran `gh pr merge` and `git pull` in the user's own checkout. Nothing stopped it: the orchestrator ran with the user's permissions and the whole repo open to it. A merge the merge gate never saw skips the risk limit, the protected paths, the line and file limits, the pace and `orbit halt`. A pull in the user's checkout changes files they are working in.

The owned-paths guard (0005) already blocks a worker's edits outside its paths, but it only watched file edits, never Bash.

## Decision

Orbit's own code is the only thing that merges, pushes, pulls, commits and approves PRs. Every agent session is denied them, the way edits outside owned paths are:

- Claude Code sessions get a PreToolUse hook (`guardSettings`) that also covers Bash. It reads the command line with its quotes understood, so a commit message that only mentions `git push` still runs. It denies `git push`, `pull`, `commit`, `merge`, `rebase`, `cherry-pick`, `revert` and `am`, `gh pr merge`, `review`, `ready`, `create`, `close` and the other PR writes, and `gh api` calls that write or hit a merge or review endpoint. It sees through `sudo`, `env`, `xargs`, `bash -c` and command substitution.
- A worker keeps its worktree and no commits: it can't run git or write files outside its worktree (`git -C`, `rm ../x`, `> /repo/file`). Orbit commits for it.
- The orchestrator gets read-only use of the repo. Git and gh are limited to reading, it can't write through the shell, and its edit tools reach only `ROADMAP.md`.
- Codex sessions have no hooks, so their permission requests are denied (read-only sessions deny everything that isn't a read). The same command check also runs on any permission request that carries a command.
- Task PRs open as drafts. Orbit's code merges one only when the merge gate passes, or when the user approves it in the task's thread.

## Alternatives Considered

### Tell the orchestrator in its prompt not to merge

- Pros: No code.
- Cons: The live test happened with a prompt that said nothing about it, but a prompt is a request. The orchestrator also decides under pressure from a user who just said "1".
- Rejected: Code decides, models advise. The prompt now says merging is Orbit's job too, as a second layer.

### Deny only the exact commands

- Pros: Simple.
- Cons: `sudo git push`, `bash -c 'gh pr merge 3'` and `cd x && git push` get through.
- Rejected: The scan splits on separators and unwraps runners and shells.

## Consequences

- Easier: a merge always passes the gate, is logged (`gate_hold`, `gate_allow`, `merged`) and is recorded in `.orbit/state/merges.jsonl`.
- Easier: `orbit halt` really stops merging, because nothing else can merge.
- Harder: the scan is best effort. A script file or an alias that pushes isn't seen, and neither is a write through a program the command runs.
- Harder: a worker that legitimately needs another directory's git state can't have it. It asks the orchestrator.
- Open: Codex and OpenCode as workers need their own routing for Bash. Today only Claude workers exist.
