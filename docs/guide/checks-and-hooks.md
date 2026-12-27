# Checks and hooks

## When a check fails

When a `done.checks` command fails after a worker's build, Orbit first finds out whether the task broke it. It reruns the command up to `done.checkRetries` times (default 1). If it still fails, Orbit runs it on a clean checkout of the commit the task started from, set up with your `worktreeSetup` commands, and removes the checkout afterwards. There are three outcomes:

- **It passes on a rerun.** It counts as passed. There's no fix round.
- **It fails on the base commit too.** The task didn't break it. Orbit creates one fix task, first in line, or uses the one already open. The worker gets no fix round and the task goes on to review. Its PR waits for the fix task before Orbit merges it.
- **It fails only on the task's branch.** The worker gets a fix round with the output. This is also what happens when Orbit can't run it on the base, or can't create the fix task.

Each time, the orchestrator and the task's thread hear the command, its failing lines and the outcome. A fix task's own checks fail on the base to begin with, so Orbit reruns them and then gives it a fix round. `checkRetries: 0` skips the reruns and goes straight to the base commit. Checks after a review or a rebase aren't handled this way.

## Check limits

`checks.concurrency` is how many checks run at once, across all tasks. It's a positive whole number, and the default is 1. A check with no free slot waits its turn, so several workers don't swamp your machine. Checks also run at a lower CPU priority (`nice`), so agents and the TUI stay responsive. This covers the checks Orbit runs, not commands an agent runs in its own shell. A change takes effect after a restart or `/reload`.

Workers run the checks with Orbit's `run_checks` tool, so those runs use the same slots, priority and time limit. A call answers when the checks finish. If they take over 30 minutes (50 seconds on Codex), it says they're still running, and the worker calls again and waits on the same run. Waiting like this never counts as the worker repeating itself. When the worker's last run passed and no file has changed since, Orbit doesn't run the checks in `done.checks` again at hand-in. Checks a build stage adds of its own still run.

`checks.minutes` is how long each check gets, counted from when it starts, not while it waits for a slot. The default is 15. A check still running then is stopped, with everything it started, and counts as failed: the task goes back to the worker with the check's output and "Timed out after 15 minutes". Each check runs apart from Orbit's terminal, and Orbit stops any check still running when it quits or reloads. A check a `/reload` stopped doesn't count as failed: the new Orbit runs it again, with its full time. `/restart` waits for checks to finish.

## Red-green proof

A worker's tests can pass without testing anything. Red-green proof makes code check that they do. It's off until you add a `proof:` block to `.orbit/workflow.yaml`, because Orbit needs your test command and which files are tests:

```yaml
proof:
  test: bun test {file}            # runs one test file; {file} is its repo-relative path
  tests: ["test/**/*.test.ts"]     # globs that say which changed files are tests
  exempt: [docs]                   # commit types that skip the proof. Default: none
```

After a build's checks pass, Orbit takes each test file the task added or changed:

1. It runs the file 3 times on a clean checkout of the task's base commit, with only those test files applied. Each run must fail for a real reason: a failed assertion, or a missing export, module or symbol.
2. It runs the file 3 times on the task's branch. Each run must pass.

These fail the proof:

- A test that passes on the base.
- A mixed result on either side, which is a flake.
- A "red" that is really a syntax error, a file that collected no test or a timeout.
- Output Orbit can't read. It counts as broken, so the proof fails closed. The defaults read `bun test` output. A command that prints something else counts as broken unless it passes.
- A task with no new or changed tests, unless its commit type is exempt.

A failed proof gets the worker a fix round with the reason, like a failed check. The proof runs again after each fix round, review fix rounds included. The task's thread gets one line with the result, which is saved in the task's folder as `proof.json`.

A task whose commit type (the `type` in its commit message) is in `exempt` skips the proof and is recorded as exempt. No type is exempt unless you list it, `docs` included.

With the proof on, the merge gate holds a PR whose latest proof isn't a pass or an exemption, or whose proved commit isn't the PR's head. So a rebase that moves the head holds the PR for you until the task is retried.

A `proof:` block that doesn't parse stops Orbit launching, and `orbit doctor` says why. `orbit config` shows the proof settings, or that it's off.

## Hooks

Run your own commands from `workflow.yaml`:

```yaml
hooks:
  worktreeSetup: bun install && cp ../../../../.env .env
  postMerge: ./scripts/deploy.sh
  taskBlocked: notify-send "$ORBIT_TASK blocked" "$ORBIT_NOTE"
```

Each event takes one command or a list. Any other shape counts as unset.

| Event | Runs |
| --- | --- |
| `worktreeSetup` | In each new task worktree, before the first build step |
| `postMerge` | After Orbit merges a task's PR, whether the merge policy passed it or you approved it. Not when you merge it yourself |
| `taskDone` | Each time a task is done: merged, its PR left open for you, or no remote |
| `taskBlocked` | Each time Orbit announces a block. Not when it restores an unchanged one |

`worktreeSetup` gets a fresh worktree ready, since it has no `.env`, installed packages or submodules. Its commands run in the worktree, and get only `ORBIT_EVENT`, `ORBIT_TASK`, `ORBIT_TITLE` and `ORBIT_BRANCH`. If one fails, the rest don't run and the task blocks with the command, exit code and last 10 lines of output, before any agent starts. A retry runs them again. Once they've passed, a retry that reuses the worktree skips them.

What they or your checks write outside a task's owned paths stays in the worktree. Orbit never commits it, and only puts it back if a worker's turn changes it. Gitignore what you can: otherwise the finished task's worktree is kept.

On a merge, `postMerge` runs first, then `taskDone`.

By default, `postMerge` brings your local copy of the PR's base branch up to origin. It only fast-forwards, and only when that branch is checked out and it has no commits origin lacks. Changes to tracked files are stashed first and put back after, staged ones still staged. Untracked files are never stashed. If putting them back conflicts, the branch is still updated, the changes stay in the stash, and the merged task moves to Needs you with a warning. It names the files and the stash and says how to get them back, and it stays until you dismiss it. Orbit says in the chat when it updates the branch, and reloads if its own source changed. Setting `postMerge` to anything, `[]` included, replaces that. The other events have no default.

Each command runs with `sh -c` in the repo root (`worktreeSetup`: in the worktree), with no input. It gets Orbit's environment plus these, each when it applies:

| Variable | Holds |
| --- | --- |
| `ORBIT_EVENT` | The event |
| `ORBIT_TASK` | The task ID, like `T38` |
| `ORBIT_TITLE` | The task's title |
| `ORBIT_BRANCH` | The task's branch |
| `ORBIT_PR` | The PR's URL |
| `ORBIT_BASE` | The PR's base branch, on `postMerge` only |
| `ORBIT_SHA` | The merged head sha, on `postMerge` only |
| `ORBIT_NOTE` | The task's note, such as why it blocked |

Hooks run one at a time. Orbit waits for `postMerge` before it cleans up the task, and so does a reload. It doesn't wait for `taskDone` or `taskBlocked`, but a reload waits for every queued hook. Quitting doesn't wait, so queued hooks don't run. There's no timeout: a hook that hangs holds the ones behind it, and a reload. Quit to get out.

Apart from `worktreeSetup`, a hook never fails or blocks a task. When a command exits non-zero or can't start, the chat shows a red line with the event, command, exit code and last 10 lines of output, and the rest still run. `.orbit/state/log.jsonl` records `hook_started`, then `hook_done` or `hook_failed`.
