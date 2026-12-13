# Benchmark pilot: plain Claude Code against Ratchet

A small harness in `bench/` that runs one coding task two ways and scores both the same way. The full plan is the Benchmark section of `docs/ROADMAP.md`. This is its pilot: 10 tasks, 2 arms, 3 repeats.

## The two arms

- **claude:** `claude -p "<prompt>"`, with the pinned model, effort and a dollar cap (`--max-budget-usd`), JSON output, and permissions bypassed since nobody is there to approve.
- **ratchet:** the default lifecycle (spec, build, review, merge) at `autonomy: hands-off`. `ratchet serve` runs in the run's repo, the prompt goes in with `ratchet say`, then the harness loops on `ratchet wait`. Every waiting message gets a fixed answer (the first of approve, open PR anyway, merge, retry, run checks again, else a fixed reply). Each answer is one human intervention.

## How a run works

1. A fresh folder under `$TMPDIR`, with a local bare origin beside it. The repo holds one commit: the task's parent snapshot. No later history, so no arm can read the PR's tests from git.
2. The PR's test files are not there. At the parent they usually don't exist yet, and where they do, the parent's version stays.
3. The arm gets the one-line prompt.
4. Scoring copies the PR's test files, as the merge commit has them, into the final tree and runs `bun test`. Resolved means they all pass. For ratchet, the final tree is the newest `ratchet/*` branch on the local origin, where the PR would open (no GitHub in a live test).
5. One JSON per run goes in `bench/results/<run-id>/`.

## Fairness

- Model, effort and budget cap sit in `bench/config.ts`. Both arms read them. The ratchet arm turns the dollar cap into a `budget.task` token cap (`tokenCap`), at the input price, so it is never stricter than Claude's cap.
- Both arms are priced from `bench/pricing.ts`, with cache reads on their own row. Claude's JSON `modelUsage` feeds the claude arm. The `tokens` events in `.ratchet/state/log.jsonl` feed the ratchet arm, every role included. Cache writes use the 5-minute rate for both, since Ratchet's events don't say how long a cache lives. Dollars are a little below Claude's own `total_cost_usd` for that reason. Haiku's cache-read price is assumed at 0.05x input.
- The ratchet arm ignores the repo's `.ratchet/` files and your personal config. `bench/repo.ts` writes its own `workflow.yaml` and `config.json`, and the serve process gets a HOME with only Claude's login linked in (`.claude`, `.claude.json`, keychain, `.gitconfig`, `.local`), no `~/.config/ratchet`.
- Same AGENTS.md and repo state. Both arms run with your global Claude user settings, which the harness does not isolate.
- Refused: a run folder outside `$TMPDIR`, `RATCHET_TEST_DIR`, Ratchet's own repo, or a remote that isn't a local path in the run folder.
- Not measured in the pilot: regressions and out-of-bounds edits.

## The tasks

Ten merged PRs from this repo. Each one's tests check the change and fail at the parent. TUI-visual-only and docs-only PRs are left out. The full prompts are in `bench/tasks.json`, with the parent and merge shas.

| id | PR | why it was picked |
| --- | --- | --- |
| `acronym-titles` | #151 | One-function fix in `commitMessage` with an exact-output test. Tiny and unambiguous. |
| `paste-label` | #162 | A user-visible label change with a clear before and after. The test drives the real input. |
| `ctrl-c-clears` | #160 | Small keyboard rule, tested through the rendered app. |
| `rebase-marker` | #184 | A one-spot engine fix. Needs reading the rebase code. |
| `recreate-task` | #183 | Extends one tool through the engine and MCP layer. Validation rules fit in one line. |
| `after-merged` | #144 | A git-ordering bug with a subtle rule: only unmerged after tasks' branches are used. |
| `copy-code` | #156 | A mouse and clipboard bug in the TUI, checked through OpenTUI's test renderer. |
| `slash-arrows` | #147 | A new keyboard feature with an exact visible result in a render test. |
| `short-tmp` | #158 | A small refactor of a path helper. The prompt names the helpers because the test calls them. |
| `tmp-private` | #161 | A file mode in the test, plus test clean-up. |

`bun run bench verify-tasks` checks, with no model, that each task's hidden tests fail at the parent and pass at the merge. Output of the last run:

```
ok   acronym-titles: fails at parent true, passes at merge true
ok   paste-label: fails at parent true, passes at merge true
ok   ctrl-c-clears: fails at parent true, passes at merge true
ok   rebase-marker: fails at parent true, passes at merge true
ok   recreate-task: fails at parent true, passes at merge true
ok   after-merged: fails at parent true, passes at merge true
ok   copy-code: fails at parent true, passes at merge true
ok   slash-arrows: fails at parent true, passes at merge true
ok   short-tmp: fails at parent true, passes at merge true
ok   tmp-private: fails at parent true, passes at merge true
```

## Smoke runs

Task `acronym-titles`, one run per arm, model `opus`.

| arm | resolved | dollars | wall clock | interventions | exit |
| --- | --- | --- | --- | --- | --- |
| claude | yes (26 pass, 0 fail) | $0.32 | 175s | 0 | done |
| ratchet | yes (26 pass, 0 fail) | $0.80 | 268s | 5 | stuck (see below) |

Claude's run is in `bench/results/2026-12-13T21-25-02/`, ratchet's in `bench/results/2026-12-13T21-35-06/`. Claude also pushed its work to the local origin, which is harmless. Ratchet used about 1.1M tokens, nearly all cache reads, so pricing cache reads on their own matters: at the full input price the same run would cost several times more.

**What went wrong in the ratchet run:**

- The first attempt failed in 14s with `Authentication required`. The fake HOME had Claude's files but not `Library/Keychains`, which macOS uses for the login. Fixed by linking it. That result was discarded.
- The second attempt built and reviewed the fix and scored resolved, but its exit reason is `stuck`, not `pr`. The task reached the merge step and blocked there: `Couldn't open a PR. gh pr create failed: none of the git remotes point to a known GitHub host`. That is expected with a local origin. Ratchet then showed a `blocked` message with the choice `retry`. `bench/answers.ts` answers with `retry`, the retry blocked the same way, and the loop stopped after the same message came back 3 times (`bench/ratchet-arm.ts`). Those repeated answers were interventions that should not have counted: 5 in this run, and the real number is lower.
- The answer policy had a gap: it had no rule for a blocked message that can never be cleared. Fixed after the smoke run by `atPrStep` in `bench/ratchet-arm.ts`: a task blocked at merge with `Couldn't open a PR` ends the run as `pr`, with no answer sent. It has a unit test, but the fix has not been run live, so the recorded smoke JSON still says `stuck`. Rerun the smoke task to see `pr`.
- Unchecked: that `error_max_budget_usd` is Claude's budget-stop subtype. If a run loops for another reason, `MAX_INTERVENTIONS` (12) stops it as `stuck`.

## Running the pilot

```
bun run bench verify-tasks          # free, no model
bun run bench run --task acronym-titles --arm claude
bun run bench run --task acronym-titles --arm ratchet
bun run bench pilot                 # 60 runs, one after another, costs real money
bun run bench report                # latest results
bun run bench report bench/results/<run-id>
```

Cost estimate, from the smoke runs on the smallest task: claude $0.32, ratchet $0.80 (about 2.5x, for the spec, build and review passes). Harder tasks will cost more, so allow roughly $0.30 to $1.50 per claude run and $0.80 to $4 per ratchet run. For 30 runs per arm that is about $10 to $45 for claude and $25 to $120 for ratchet, so budget $35 to $165, and each run is capped at $5 (`BENCH.budgetUsd`), a hard ceiling of $300. Ratchet runs took about 4.5 minutes and claude's about 3 on this task, so expect several hours of wall clock for the pilot. Lower `budgetUsd` in `bench/config.ts` to cap harder.

## Reading the report

Per arm: runs, resolved rate, total and mean tokens, dollars, wall clock, human interventions, and the headline **dollars per resolved task** (all dollars spent, failed runs included, divided by tasks resolved). A task-by-task table follows. Compare arms task by task. With 3 repeats and no confidence intervals, treat small gaps as noise.

## Known gaps

The claude arm is the native CLI, not Ratchet's ACP layer. Both arms are priced from the same table, but the roadmap's single-meter check is left for the full benchmark.
