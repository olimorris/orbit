# Merging

Every PR opens as a draft, unless GitHub doesn't allow drafts on the repo. The merge policy, `stages.merge` in `workflow.yaml`, decides which ones Orbit merges by itself. See [Merge policy](#merge-policy) below. A PR waits for you when it breaks a rule, such as:

- its risk is above `maxRisk`
- it touches a protected path
- it's too big
- a required check doesn't pass
- a reviewer was overruled
- no reviewer gave a verdict on it
- it used up its reviews (`stages.review.maxReviews`)
- your [review bot](#review-bot) isn't satisfied, or never answered

When a PR waits for you, Orbit marks it ready for review on GitHub. That isn't an approval: you still decide whether it merges. If GitHub refuses, the PR stays a draft and still waits for you. A PR that waits for a fix to main stays a draft.

Why it's held shows in the task's thread, under the merge stage's heading, one reason a line. The dock below keeps to the evidence.

The message Orbit saves for it always has the same sections, plus **Review bot** when you've set one. Orbit's code writes them from its own records, and an empty one says so. The thread's copy leaves out **Held because**, as those reasons are already above it. Press `a` to merge it, or `r` to leave it open.

```
Held because
- claude overruled: tabs are not in the spec
- check ci failed

Not re-reviewed
- claude: Tabs break the layout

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

**Not re-reviewed** lists the findings of reviewers who wanted changes, when the PR got past them: an overrule, the review cap or you opening it. **Commits since review** lists each commit on the PR that no reviewer saw. It leaves out the base branch's commits, and rebased copies that didn't change. With no review on record, it says `None on record.` The orchestrator is told only that the PR is held, and gives a one-line recommendation.

When a required check fails, Orbit reruns it on GitHub, up to `stages.merge.checkRetries` times (default 1), and runs the gate again. If it still fails, Orbit sends the task back to its worker with the failing check's name and output. It doesn't count against the orchestrator's send-back limit, and happens once per task: a check that fails after that holds the PR for you. A check that isn't a GitHub Actions run can't be rerun, so it holds the PR at once. Each rerun and send-back shows in the task's thread. `checkRetries: 0` skips the rerun and sends the task back straight away.

If the check still fails, Orbit looks at the same check on the latest commit of the PR's base branch on GitHub. If it failed there too, main is broken, not your task. Orbit creates one fix task, first in line, and doesn't send the task back. Until the fix task merges, Orbit merges no other PR. Each waits on its own, with a note naming the fix task and no question for you. Once the fix task merges (or is dropped), each waiting PR is rebased onto the new main and goes through the gate again. If the check passes on main, or can't be read there, the task is sent back as above.

The orchestrator can also send a task back at merge. The worker gets its note, and the task goes through review again, unless it has used up its reviews. Then Orbit updates the open PR.

## Merging on GitHub

You can merge a waiting PR on GitHub instead. While Orbit is open, its task shows as done within about 15 seconds. Orbit also checks as soon as it starts, and after a `/reload`. This covers a task waiting on you at merge, and one blocked at merge with an open PR. A blocked task whose PR is still open stays as it is.

## Your local branch after a merge

After Orbit merges a PR it fast-forwards your local copy of the base branch, such as main, and puts your uncommitted changes back. This is the default [`postMerge` hook](checks-and-hooks.md#hooks). When some of your changes clash with what was merged:

- **A file that clashes** is left as main has it, and your version stays in a stash. The other files come back as usual.
- **The merged task moves to Needs you** with a warning from Orbit, though it stays done. The warning names the files and the stash, gives one `git diff ... | git apply --3way` command that brings them back and says how to drop the stash.
- **The warning stays until you dismiss it**, with `a` or `orbit decide <message-id> dismiss`, through a `/reload` or a restart. Dismissing doesn't touch the stash.
- **A file you edited and main deleted** stays on disk with your changes, untracked.
- **The roadmap** keeps conflict markers with both versions, and the chat asks you to resolve them.

## Review bot

If a bot reviews your PRs on GitHub, name it in the merge policy. Orbit then waits for its check, and the worker fixes what it finds.

```yaml
stages:
  merge:
    reviewBot:
      check: "<the bot's check name>"
      login: "<the bot's GitHub login>"
      rounds: 3   # the default
```

To set it up:

1. Open a real PR the bot has reviewed. Copy the check's name from the PR's list of checks into `check`, exactly as it's written.
2. Copy the bot's login into `login`, as GitHub's REST API shows it. A bot's usually ends in `[bot]`. `gh api repos/<owner>/<repo>/pulls/<number>/comments --jq '.[].user.login'` lists who commented.
3. In the bot's own settings, have it review draft PRs and every push. Orbit opens PRs as drafts and pushes each fix as a new commit.

What happens on each PR:

- Orbit waits for the bot's check before it merges the PR or hands it to you, also with `maxRisk: none`. It waits up to 15 minutes.
- **It passes.** The merge policy decides as usual, even if the bot has comments left. A check GitHub marks as skipped or neutral counts as a pass, as it does for any check.
- **It fails.** The bot's unresolved review comments go to the worker, with each file and line. Other people's comments don't. The worker fixes what it agrees with and gives a reason for the rest. Orbit's reviewers judge the fix, Orbit pushes it, and the wait starts again on the new commit.
- **It never arrives or never finishes.** The PR waits for you, whatever `maxRisk` is. No round is used.

`rounds` is how many times one task goes back for the bot, over its whole life. Each round also allows one more review than `maxReviews`, so the fix is always reviewed. Rounds don't count against the orchestrator's send-backs.

The PR waits for you when the check still fails and the rounds have run out, the bot left no unresolved comments, Orbit couldn't read them, or the worker changed nothing. The message says which. Its **Review bot** section has the comments left and what the worker said in each round.

Some limits:

- Orbit reads only comments in review threads. A bot that posts just a summary comment brings the PR to you.
- It never replies to the bot, resolves its comments or asks it to review again.
- A result that arrives after the PR is waiting for you changes nothing.
- When you approve a PR that's waiting, Orbit merges it without asking the bot.
- The bot's check is still a check, so `withoutChecks` no longer covers a repo whose only check is the bot's. Name that check in `required`.
- There's one bot per merge policy.

This hasn't been tested against a live bot yet, so watch the first few PRs.

## Pull request description

If your repo has a pull request template, the PR opens with it, filled in by the worker. Orbit adds the tasks it builds on and the review verdicts at the end of its Summary section, under a `### Review` heading for a `## Summary`. With no Summary section, they go at the end of the first section. With no headings, they go at the end. Screenshots go in the template's own `## Screenshots` section, or last when it has none. The spec is left out.

Only a task that owns a path under `src/tui` hands in screenshots, so this is for work on Orbit itself. The thread lists them under the build summary (`thread folded · 130x36`), and a click opens the PNG. The PR shows them as images.

If the template has an `AI usage` section and the worker's text there mentions Orbit, Orbit links the first mention to [its repo](https://github.com/olimorris/orbit).

Orbit looks for `pull_request_template.md` or `.txt`, in any letter case, in `.github/`, then the root, then `docs/`. It uses the first it finds in the task's worktree. A repo with only a `PULL_REQUEST_TEMPLATE/` folder counts as having no template.

The worker is told to tick a checkbox only when it's true and it did that thing. Anything only a person can confirm stays unticked. Orbit doesn't check the ticks, so read them before you merge.

With no template, the description is the spec, then the verdicts and screenshots. You get the same when the worker's text is missing or empty, or lacks or reorders the template's headings. `.orbit/state/log.jsonl` says why, as `pr_template_unused`.

When a task with an open PR comes back to merge, such as after a send-back, Orbit rewrites the description. It uses the worker's latest filled template and the latest verdicts, and the screenshots. The worker is asked for an updated text each time it's sent back. If it sends none, the last one is kept. With no template, the rewrite uses the spec and the latest verdicts.

Orbit rewrites only the description it last wrote. If anyone edited it, their text stays and only the Screenshots section changes. Line endings and trailing space don't count as edits. A PR opened before Orbit kept this record counts as edited. A merged PR's description never changes, and neither does a PR's title.

## Commit messages

`commits` sets the format of Orbit's commit messages and PR titles. Code fills it in. No model writes it.

- `conventional`, the default and what a missing `commits` means, is the format `{type}({scope}): {subject}` with the types `feat fix chore docs refactor test perf build ci style` and any scope. The title "Lifecycles 5: turn on lifecycles" commits as `feat: turn on lifecycles`, and "Add truncate(s, n)" as `feat: add truncate(s, n)`.
- `plain` is `{title}`: the title as written.
- A block sets all three:

```yaml
commits:
  format: "{type}({scope}): {subject}"
  types: [feat, fix, docs, refactor, test, chore]
  scopes: [tui, engine, config]   # optional. Empty or missing allows any scope
```

Placeholders:

| Placeholder | Is |
|---|---|
| `{type}` | The task's type |
| `{scope}` | The task's scope, empty when it has none |
| `{subject}` | The title without a series prefix like "Lifecycles 5: ". The first letter is lowercased, unless the first word has another capital in it, like README or OpenTUI |
| `{id}` | The task ID, like `T195` |
| `{title}` | The title as written |

An empty placeholder drops with its brackets and the spacing around it: `{type}({scope}): {subject}` with no scope gives `feat: x`. A title already in conventional form, like `fix(x): ...`, is used as it is with the conventional format.

The orchestrator sets `type` and `scope` when it creates or recreates a task. Orbit refuses a type not in `types`, or a scope not in a non-empty `scopes`, and names the allowed values. Without a `type`, Orbit picks one from the title: `fix`, `refactor`, `test`, `docs`, else `feat`. If your `types` lacks that one, the first of `types` is used. Without a `scope`, the scope is empty. The spec approval shows the message the task will get as `Commit:`. To change it, reject the spec or ask the orchestrator to recreate the task with another type or scope. A commit or PR that exists isn't rewritten.

Orbit won't launch when `commits` is any other word, a `format` has a placeholder not in the table, or `types` or `scopes` isn't a list of words (`types` can't be empty). `orbit doctor` names the problem, and with a valid `commits` it prints a sample message.

## Merge policy

These sit under `stages.merge`. A top-level `merge:` block is also read. `stages.merge` wins when both are set.

| Key | A PR waits for you when | Default |
| --- | --- | --- |
| `stages.merge.maxRisk` | Its risk is above this: `none`, `low`, `medium` or `high`. `none` holds every PR | `none` |
| `stages.merge.protect` | It touches one of these paths or globs | None |
| `stages.merge.maxLines` | It changes more lines than this, or has a file whose lines can't be counted, such as an image. `none` means no limit | No limit |
| `stages.merge.maxFiles` | It changes more files than this. `none` means no limit | No limit |
| `stages.merge.cooldown` | Orbit's last merge was fewer than this many minutes ago | `0` |
| `stages.merge.required` | One of these checks hasn't passed | GitHub's required checks for the base branch |
| `stages.merge.withoutChecks` | `true` or `false`. `true` lets a repo with no required checks and no CI merge | `false` |
| `stages.merge.withoutReview` | `true` or `false`. `true` lets a PR from a lifecycle with no `review` stage merge by itself. A lifecycle with a review stage ignores it | `false` |
| `stages.merge.checkRetries` | Not a hold: how often a failed required check is rerun | `1` |
| `stages.merge.reviewBot` | Its check fails and can't go back to the worker, or never arrives. Takes `check`, `login` and `rounds`. See [Review bot](#review-bot) | Unset. `rounds` is `3` |

At `hands-off`, `maxLines` is `400` and `maxFiles` is `15` unless you set them. To turn a limit off, set it to `none`:

```yaml
stages:
  merge:
    maxLines: none
    maxFiles: none
```

Each works without the other. With no line limit, a file whose lines can't be counted doesn't hold the PR.

`none` means something else on `maxRisk`. `maxLines: none` and `maxFiles: none` mean no limit. `maxRisk: none` means nothing merges by itself.

With `withoutReview` on, a PR with no reviewer has no risk, so the gate counts it as `medium`. It merges by itself only when `maxRisk` is `medium` or `high`. At `low` or `none` it waits for you. Every other rule still applies. `orbit doctor` warns while it's on. It also warns when it can't take effect: the lifecycle has a review stage, or `maxRisk` is `none`. This setting is the only way a PR merges by itself without a reviewer's verdict.

A bad value turns merging off until you fix it, and the held PR's message says why.
