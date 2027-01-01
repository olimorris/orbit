# Merging

By default, every finished PR waits for you. Its task moves to Needs you. Open it, then press `a` to merge the PR. `r` ends the task and leaves the PR open for you to merge yourself.

To let Orbit merge some PRs by itself, raise `maxRisk` in `.orbit/workflow.yaml`:

```yaml
stages:
  merge:
    maxRisk: low
    protect: [".github/workflows/**"]
```

A PR then merges by itself only when it breaks none of the rules below.

## Merge policy

These sit under `stages.merge`, or on the `merge` stage of [your own lifecycle](lifecycles.md#your-own-lifecycle). A top-level `merge:` block works too, but `stages.merge` wins when both are set.

| Key | A PR waits for you when | Default |
| --- | --- | --- |
| `stages.merge.maxRisk` | Its risk is above this: `none`, `low`, `medium` or `high`. `none` holds every PR | `none`. `low` at `hands-off` |
| `stages.merge.protect` | It touches one of these paths or globs | None. `.github/**` and `.orbit/**` at `hands-off` |
| `stages.merge.maxLines` | It adds and removes more lines than this, or has a file whose lines can't be counted, such as an image | No limit. `400` at `hands-off` |
| `stages.merge.maxFiles` | It changes more files than this | No limit. `15` at `hands-off` |
| `stages.merge.cooldownMinutes` | Orbit last merged a PR by itself fewer than this many minutes ago | `0` |
| `stages.merge.requiredChecks` | One of these checks never ran | GitHub's required checks for the base branch. If Orbit can't read them, the PR waits |
| `stages.merge.withoutChecks` | It has no required checks. `true` lets it merge if it has no checks at all | `false` |
| `stages.merge.withoutReview` | No reviewer gave a verdict on it. `true` drops this rule for a lifecycle with no `review` stage | `false` |
| `stages.merge.checkRetries` | Not a hold: how often [a failed check](#when-a-check-fails) is rerun | `1` |
| `stages.merge.reviewBot` | Your [review bot](#review-bot) isn't satisfied, or never answered. Takes `check`, `login` and `rounds` | Unset. `rounds` is `3` |

`hands-off` is an [autonomy](autonomy.md) level. A key you write wins over it.

For `maxLines`, a moved file counts only the lines edited in it, so a move with no edits adds 0. If most of the file is rewritten, git doesn't see a move, and every line counts as deleted or added. `protect` checks both the old path and the new one, and `maxFiles` counts both.

Some things hold a PR whatever you set:

- Any check on it failed or is still pending, required or not.
- A reviewer was overruled, or you opened the PR past reviewers or checks that hadn't passed.
- It [used up its reviews](#when-the-reviews-run-out) (`stages.review.maxReviews`).
- [Red-green proof](checks-and-hooks.md#red-green-proof) is on, and its latest commit has neither passed nor been exempted.
- Orbit is halted. `a` can't merge it either until you run `orbit halt --lift`.
- Its lifecycle is no longer in `workflow.yaml`.
- The merge policy has a bad value. The held PR's message names it.

Orbit gives checks up to 15 minutes to finish before it decides.

With `maxRisk: none`, Orbit holds the PR without judging its checks. Nothing on the PR is rerun, sent back for a failed check or compared with main. It still waits for a review bot's check. Main is still checked [after a merge](#when-a-merge-breaks-main).

### Turning off a size limit

Set it to `none`. Each works without the other:

```yaml
stages:
  merge:
    maxLines: none
    maxFiles: none
```

With no line limit, a file whose lines can't be counted doesn't hold the PR. On `maxRisk`, `none` is the opposite: nothing merges by itself.

### Merging without a review

A PR with no reviewer has no risk rating, so Orbit counts it as `medium`. For `withoutReview: true` to have any effect, `maxRisk` must be `medium` or `high`. `orbit doctor` warns while it's on, and when it can't take effect.

## Why a PR is waiting

Open the task's thread. Each reason is a line under the merge stage's heading, with the evidence below. The orchestrator adds a one-line recommendation.

PRs open as drafts, where GitHub allows it. Orbit marks one ready for review when it starts waiting for you. That isn't an approval.

The message always has the same sections. The thread leaves out **Held because**, as the reasons are already above it. `orbit status` prints it all:

```
Held because
- claude overruled: tabs are not in the spec
- check ci failed

Not re-reviewed
- claude: Tabs break the layout

Messages to the worker
None.

Commits since review
- 3f9c2ab fix: wrap tabs

Checks
- ci: fail
- lint: pass

Waivers
- 2. Handle emoji
  Reason: Nobody types them

What to try
- Read the PR and anything under Not re-reviewed before you merge it.
- Rerun ci on GitHub, or reply to have the task sent back.
```

- **Not re-reviewed** has the findings of reviewers who wanted changes, when the PR got past them.
- **Messages to the worker** has what you told the worker directly, at `hands-on`.
- **Commits since review** has your PR's commits that no reviewer saw. It says `None on record.` when there was no review.
- **Checks** says `None read by the gate.` when Orbit held the PR without judging its checks, such as with `maxRisk: none`, or when the PR has no checks. With a [review bot](#review-bot) set, the PR's checks are listed even with `maxRisk: none`.
- **Review bot** comes after Checks when you've set one.

Reply in the thread to have the orchestrator send the task back. Orbit first [rebases it](tasks-and-threads.md#branches-and-rebases) onto the branch its PR targets and updates the PR, so the worker sees what has landed since. Then the worker gets the note, the work is reviewed again and Orbit updates the PR with the fix. A rebase doesn't add a review: if the task has [used up its reviews](#when-the-reviews-run-out), no reviewer runs, and the PR waits for you with that reason.

## When the reviews run out

A task gets at most [`maxReviews`](lifecycles.md#stages) reviews. Before the last one starts, a line in its thread says so. Code that changes after that review isn't reviewed, so the PR waits for you. The reason says how many reviews the task has had and what happened after the last one:

```
The task has had 3 reviews, the most it can have. The last review passed. The worker then changed the code, and nobody has reviewed those changes. You can allow one more review. To raise the limit for new tasks, change stages.review.maxReviews.
```

Press `a` to merge it, `r` to leave it open or `e` to review it again.

`e` allows one more review of that task and changes no config. With several `review` stages, each can judge the task once more, starting from the first.

- **The reviewers pass it.** The merge policy decides as usual.
- **They want changes.** The worker gets its usual fix rounds. If the reviews run out again, the PR waits for you and offers `e` again.

Only you can allow a review. The orchestrator can still send the task back, but the PR then returns to you without another review.

## When a check fails

This needs a `maxRisk` other than `none`. Each step shows in the task's thread.

1. **Orbit reruns the check** on GitHub, up to `checkRetries` times. `0` skips this step. A check that passes on a rerun counts as passed, and Orbit [records the flake](checks-and-hooks.md#checks-that-flake).
2. **If it still fails, Orbit looks at the same check on main**, or whichever branch the PR targets.
3. **It passes on main, or can't be read there.** The task is rebased, then goes back to its worker with the check's name and output. This happens once per task, and doesn't count against the orchestrator's send-backs. If a check fails after that, or Orbit can't read its output, the PR waits for you.
4. **It fails on main too.** Main is broken, not your task. Orbit creates one task to fix it, first in line.

Until that fix task ends, no other PR merges by itself. Each one that could have merged stays a draft, with a note naming the fix task, and asks nothing of you. When the fix merges, Orbit rebases them onto the new main and decides again. If you drop the fix task, Orbit decides again without a rebase. A PR you approve merges anyway.

Orbit can only rerun GitHub Actions checks. If any other check fails, the PR waits for you at once. With `checkRetries: 0`, Orbit looks at main first.

## When a merge breaks main

Two PRs can each pass their checks and still break main together. So after a task's PR merges, by Orbit or by you on GitHub, Orbit follows the required checks on main's newest commit. This happens with `maxRisk: none` too.

If they pass, you hear nothing. If one fails:

1. **Orbit reruns it** on GitHub, up to `checkRetries` times.
2. **If it still fails, Orbit creates one task to fix main**, first in line. If a task to fix main is already open, Orbit uses that one. Other PRs wait for it, as [above](#when-a-check-fails).
3. **The orchestrator is told** which checks fail, on which commit, what merged since main last passed and which task fixes it.

The merged task stays done, and nothing waits for these checks. If you drop the fix task, Orbit doesn't create another for the same commit.

- Orbit reads main's checks once a minute, and only after a merge. It pauses while Orbit is halted, and carries on after a reload or restart.
- A required check that hasn't appeared on the commit after 15 minutes is left out.
- A failed check that Orbit can't rerun, such as one that isn't a GitHub Actions check, counts as broken at once.
- Only the repo's default branch is followed. With no required checks, or none that Orbit can read, nothing is. `requiredChecks` names them yourself.
- Orbit doesn't revert anything or work out which merge broke main.

## Merging on GitHub

You can merge a waiting PR on GitHub instead. While Orbit is open, its task shows as done within about 15 seconds. Otherwise Orbit catches up when it next starts.

This works for a task waiting for you at merge, and for one blocked there with an open PR.

## Your local branch after a merge

After a task's PR merges, by Orbit or by you on GitHub, Orbit fast-forwards your local copy of the base branch, such as main, if you have it checked out. Your uncommitted changes are put back afterwards. This is the default [`postMerge` hook](checks-and-hooks.md#hooks).

Some of your changes may clash with what was merged:

- **A file that clashes** is left as main has it, and your version stays in a git stash. Your other files come back as usual.
- **The merged task moves to Needs you** with a warning, though it's still done. It names the files and the stash, gives you a command that brings your version back and says how to drop the stash.
- **The warning stays until you dismiss it**, with `a` or `orbit decide <message-id> dismiss`. A reload or restart keeps it. Dismissing doesn't touch the stash.
- **A file you edited and main deleted** stays on disk with your changes, untracked.
- **The roadmap** gets conflict markers with both versions, and the chat asks you to resolve them.

## Review bot

If a bot reviews your PRs on GitHub, name it in the merge policy. Orbit waits for its check, and the worker fixes what it finds.

This hasn't been tested against a live bot yet, so watch the first few PRs.

```yaml
stages:
  merge:
    reviewBot:
      check: "<the bot's check name>"
      login: "<the bot's GitHub login>"
      rounds: 3   # the default
```

To set it up:

1. Open a PR the bot has reviewed. Copy the check's name from the PR's list of checks into `check`, exactly as it's written.
2. Run `gh api repos/<owner>/<repo>/pulls/<number>/comments --jq '.[].user.login'` to list who commented. Copy the bot's login into `login`. It usually ends in `[bot]`.
3. In the bot's own settings, have it review draft PRs and every push.

Orbit waits for the bot's check before it merges a PR or hands it to you. The wait shares the 15 minutes the other checks get.

- **It passes.** The merge policy decides as usual, even if the bot left comments. Skipped and neutral count as a pass.
- **It fails.** The task is rebased, then the bot's unresolved review comments go to the worker, which fixes what it agrees with and gives a reason for the rest. Orbit's reviewers judge the fix, Orbit pushes it and the wait starts again.
- **It never arrives or never finishes.** The PR waits for you. No round is used.

The rebase updates the PR before the worker starts, so the PR's checks and the bot can run one extra time.

`rounds` is how many times one task can go back for the bot, over its whole life. Each round allows one more review than `maxReviews`, and doesn't count against the orchestrator's send-backs.

A failed check brings the PR to you when:

- the rounds have run out
- the bot left no unresolved comments, or Orbit couldn't read them
- the worker changed nothing, and nor did the rebase

The message says which. Its **Review bot** section has the comments left and what the worker said in each round.

Some limits:

- Orbit reads only comments in review threads. A bot that posts just a summary comment brings the PR to you.
- It never replies to the bot, resolves its comments or asks for another review.
- A result that arrives once the PR is waiting for you changes nothing.
- When you approve a waiting PR, Orbit merges it without asking the bot.
- The bot's check counts as a check, so `withoutChecks` no longer helps a repo with no other. Name the bot's check in `requiredChecks` instead.
- Each merge policy has one bot.

## Pull request description

If your repo has a pull request template, the worker fills it in. Orbit adds the review verdicts and any tasks the PR builds on. With no template, the description is the spec, then the verdicts.

- **Where the template goes.** `pull_request_template.md` in `.github/`, the repo root or `docs/`. Orbit doesn't read a `PULL_REQUEST_TEMPLATE/` folder.
- **Checkboxes.** The worker is told to tick only what's true and what it did. Orbit doesn't check the ticks, so read them before you merge.
- **If the worker drops or reorders a heading**, or sends no text, you get the description with no template. `pr_template_unused` in `.orbit/state/log.jsonl` says why.
- **If the task goes back to its worker**, Orbit updates the description when the work returns. If you've edited it on GitHub, your text stays. The PR's title never changes.

## Commit messages

`commits`, at the top level of `workflow.yaml`, sets the format of Orbit's commit messages and PR titles. Code fills it in, not a model. Orbit squash merges when GitHub allows it, so each task is one commit on main. `orbit doctor` warns when it doesn't.

- `conventional` is the default. The title "Lifecycles 5: turn on lifecycles" commits as `feat: turn on lifecycles`.
- `plain` uses the title as written.
- A block sets your own. A key you leave out keeps its `conventional` value:

```yaml
commits:
  format: "{type}({scope}): {subject}"    # the default
  types: [feat, fix, docs, refactor, test, chore]   # default: feat fix chore docs refactor test perf build ci style
  scopes: [tui, engine, config]           # default: any scope
```

| Placeholder | Is |
|---|---|
| `{type}` | The task's type |
| `{scope}` | The task's scope, empty when it has none |
| `{subject}` | The title without a series prefix like "Lifecycles 5: ". Its first letter is lowercased, unless the first word has another capital in it, like README or OpenTUI |
| `{id}` | The task ID, like `T195` |
| `{title}` | The title as written |

An empty placeholder drops with its brackets, so no scope gives `feat: x`. With the conventional format, a title already in that form, like `fix(x): ...`, is used as it is.

The orchestrator can set a task's type and scope, and Orbit refuses one your lists don't allow. With no type set, Orbit picks `fix`, `refactor`, `test`, `docs` or `feat` from the title. If your `types` lacks that one, it uses the first in your list.

The spec you approve shows the message as `Commit:`. To change it, ask the orchestrator to recreate the task with another type or scope. Existing commits and PRs aren't rewritten.

A `commits` value Orbit can't use stops it launching, and `orbit doctor` says why. `orbit config --verbose` shows a sample message.
