# Ratchet runs every check in a fixed number of slots

## Status

Accepted, 2026-12-10.

## Context

With two workers building, the machine's load average passed 100. Each worker ran the repo's whole test suite itself, because the repo's own instructions said to before finishing. Then Ratchet ran the same suite again at hand-in. Nothing limited how many ran at once, so CPU grew with `workers.max` times the size of the suite. Ratchet itself used under 5% of a core.

Ratchet runs any repo, so it can't tune a project's test command, such as how many test workers it starts.

## Decision

- Every check command Ratchet runs goes through one set of slots in the engine: the spec's checks, a build step's, the done checks at hand-in and a worker's `run_checks`. `checks.concurrency` sets how many run at once, 1 by default. A check's minutes start when it gets a slot.
- Checks run under `nice -n 10`, so the agents and the TUI stay quick while a suite runs.
- A worker gets a `run_checks` tool. It runs the done checks in the task's worktree, through the same slots. The worker prompt says to use it instead of running the checks or the whole suite itself, even when the repo's instructions say to.
- A `run_checks` call answers within 45 seconds. A run that takes longer is still running, and the next call waits on it. No agent's tool call has to last as long as a test suite.
- When a worker's `run_checks` passed and the worktree holds the same files at hand-in, Ratchet doesn't run the commands again. The files are compared as a git tree built in an index of its own, so untracked files count and ignored ones don't.

## Consequences

- Easier: CPU no longer grows with the number of workers. Two workers wait for each other's suites instead of running them side by side.
- Easier: a worker sees the real checks' output before it hands in, and a passing run isn't repeated.
- Harder: a worker can sit idle while it waits for a slot, so tasks can take longer. Raise `checks.concurrency` on a machine with room.
- Harder: an agent can still run the suite through its own shell. The prompt asks it not to, but nothing stops it.
- Harder: a check that writes files into the worktree that aren't ignored changes the tree, so its passing run isn't reused.
