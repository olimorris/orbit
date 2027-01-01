# Checks and hooks

Run your own commands as tasks move along. Checks are commands a task must pass before it moves on. Red-green proof makes sure its tests really test the change. Hooks run your commands when a worktree is made, a PR merges, or a task finishes or blocks.

All of them go in `.orbit/workflow.yaml`, except the [check limits](#check-limits).

## Checks

List the commands every build must pass:

```yaml
done:
  checks:
    - bun run typecheck
    - bun test
  checkRetries: 1       # the default
```

Orbit runs each one in the task's worktree. A command passes when it exits 0. When a stage needs more, give it [its own `checks`](lifecycles.md#your-own-lifecycle).

Workers run `done.checks` too, before they hand in. If the last run passed and no file has changed since, Orbit doesn't run them again.

## When a check fails

When one of `done.checks` fails after a build, Orbit first finds out whether the task broke it:

1. It reruns the command, up to `done.checkRetries` times. A pass counts, and Orbit [records the flake](#checks-that-flake).
2. If it still fails, Orbit runs it on a clean checkout of the commit the task started from.
   - **It fails there too.** The task didn't break it. Orbit creates one fix task, first in line, or uses the one already open. Your task goes on to review, but its PR doesn't merge before the fix, unless you approve it.
   - **It passes there.** The worker gets a fix round with the output. It gets one too if Orbit can't run the command there.

The task's thread shows the command, its failing lines and the outcome. `checkRetries: 0` skips the reruns.

Two cases are simpler:

- A stage's own `checks` go straight to a fix round.
- A check that fails after a review fix brings the task to you.

### Checks that flake

A check that fails and then passes on a rerun of the same code is a flake. It counts as passed, and Orbit records it in `.orbit/state/flakes.json`. PR checks that Orbit [reruns on GitHub](merging.md#when-a-check-fails) go in the same file.

Orbit counts each failing test the output names, so a test that flakes in `bun run test` and again in your CI is one thing that flaked twice. If the output names no test, Orbit counts the command or the PR check.

The second time the same thing flakes, Orbit tells the orchestrator, with the failing lines from both runs. It suggests a task to find the cause, because a flaky test can hide a real fault in your app. What happens next follows [`orchestrator.foundIssues`](autonomy.md#issues-found-along-the-way). Later flakes of the same thing are recorded, but Orbit doesn't suggest it again.

The file keeps the last 100 things that flaked, each with its count and its latest 3 flakes. Each flake has the task, the check, the time and the end of the failed output.

## Check limits

These go in either `config.json`, and your personal file wins. A change you say yes to in the chat takes effect [by itself](updating.md#after-a-config-change). After you edit the file, type `/reload`.

| Setting | What it does | Default |
| --- | --- | --- |
| `checks.timeoutMinutes` | How long each check gets, from when it starts. Any number above 0 | `15` |
| `checks.concurrency` | How many checks run at once, across all tasks. A whole number above 0 | `1` |

A check that runs out of time is stopped, with everything it started, and fails. Its output ends with `Timed out after 15 minutes, so Orbit stopped it.`

With no free slot, a check waits its turn. Checks also run at a lower CPU priority, so your machine stays usable. Neither covers commands an agent runs in its own shell.

Each open Orbit has its own slots. With [`workers.maxAcrossRepos`](configuration.md#one-limit-for-every-open-orbit) set, they share them: a check starts only while fewer than `checks.concurrency` are running across every open Orbit. At the default of `1`, two repos' checks never run at the same time. If your repos set different numbers, each goes by its own.

With [`holdNewWorkWhenMachineBusy`](configuration.md#hold-new-work-while-the-machine-is-busy) on, a check whose turn has come also waits while your machine is short of CPU or memory, for 5 minutes at most. That wait doesn't count towards `checks.timeoutMinutes`.

A `/reload` you type stops running checks, and the new Orbit runs them again from the start. The reload after a [config change you said yes to](updating.md#after-a-config-change) lets a task's running checks finish first, and holds the ones that haven't started. `/restart` waits for checks to finish.

## Red-green proof

A worker's tests can pass without testing anything. With a `proof:` block, Orbit checks that they fail without the change and pass with it. It's off until you add one:

```yaml
proof:
  command: bun test {file}             # runs one test file. {file} is its path from the repo root
  testFiles: ["test/**/*.test.ts"]     # which changed files are tests
  exemptCommitTypes: [docs]            # commit types that skip the proof. The default is none
```

**It only understands `bun test` output.** A failing test in another runner usually counts as broken, and that fails the proof.

Once a build's checks pass, Orbit takes each test file the task added or changed:

1. It runs the file 3 times on the commit the task started from, with only the task's test files added. Every run must fail for a real reason: a failed test, or an import of a module or export that isn't there yet.
2. It runs the file 3 times on the task's branch. Every run must pass.

The proof fails when:

- a test passes without the change
- the 3 runs disagree on either side
- the file has a syntax error, runs no tests or hits the `checks.timeoutMinutes` limit
- the task adds or changes no tests, unless its commit type is in `exemptCommitTypes`

A failed proof gets the worker a fix round with the reason. After a review fix, it brings the task to you instead. The result is a line in the task's thread.

Orbit holds a PR for you when its latest commit has no passing or exempt proof. A rebase makes a new commit, so it holds the PR too. Retry the task to prove it again.

A mistake in the `proof:` block stops Orbit launching, and `orbit doctor` says what it is.

## Hooks

Each event takes one command or a list:

```yaml
hooks:
  worktreeSetup: bun install && cp ../../../../.env .env
  postMerge: ./scripts/deploy.sh
  taskBlocked: notify-send "$ORBIT_TASK blocked" "$ORBIT_NOTE"
```

| Event | Runs |
| --- | --- |
| `worktreeSetup` | In each new task worktree, before the first build step. Also in the clean checkouts that checks and proofs use |
| `postMerge` | After a task's PR merges, by Orbit or by you on GitHub while the task waits. Not for a PR you chose to leave open |
| `taskDone` | Each time a task is done: merged, its PR left open for you, or no remote. After `postMerge` on a merge |
| `taskBlocked` | Each time a task blocks. Not again when Orbit restarts with it still blocked |

Commands run with `sh -c` in the repo root, or in the worktree for `worktreeSetup`. They get no input. They have Orbit's environment, plus these when they apply:

| Variable | Holds | Events |
| --- | --- | --- |
| `ORBIT_EVENT` | The event's name | All |
| `ORBIT_TASK` | The task's ID, like `T38` | All |
| `ORBIT_TITLE` | The task's title | All |
| `ORBIT_BRANCH` | The task's branch | All, but not in a clean checkout |
| `ORBIT_PR` | The PR's URL | All but `worktreeSetup` |
| `ORBIT_NOTE` | The task's note, such as why it blocked | All but `worktreeSetup` |
| `ORBIT_BASE` | The PR's base branch | `postMerge` |
| `ORBIT_SHA` | The commit at the head of the merged PR | `postMerge` |

### Setting up a worktree

A new worktree has no `.env`, installed packages or submodules. Use `worktreeSetup` to add them.

If a command fails, the rest don't run. The task blocks before any agent starts, and shows the command, exit code and last 10 lines of output. A retry runs them all again. Once they've passed, they don't run again in that worktree.

Gitignore what your setup and checks write. Orbit never commits files outside the task's owned paths, but it keeps a finished task's worktree if they're left there.

### After a merge

With `postMerge` unset, Orbit brings your local copy of the PR's base branch up to date. It does this only when that branch is checked out and has no commits that origin lacks. When it can't update the branch, the chat says why. [Your local branch after a merge](merging.md#your-local-branch-after-a-merge) says what happens to your uncommitted changes. Setting `postMerge` to anything replaces this, and `[]` turns it off. The other events have no default.

### When a hook fails or hangs

`postMerge`, `taskDone` and `taskBlocked` never fail or block a task. If a command fails, the chat shows a red line with the exit code and last 10 lines of output, and the rest still run. `.orbit/state/log.jsonl` records every hook.

These three share one queue and run one at a time, with no time limit. One that hangs holds up the rest:

- **`/reload`** waits for every queued hook, however long it takes.
- **`/restart`** waits at most 10 seconds for hooks once running turns have finished, then restarts. It has no limit for `worktreeSetup` or `postMerge`, which are part of a build and a merge.
- **Quitting** doesn't wait, and queued hooks never run. Quit to get out of a hang.
