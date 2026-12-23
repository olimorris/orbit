# Merging

Every PR opens as a draft, unless GitHub doesn't allow drafts on the repo. The merge policy, `stages.merge` in `workflow.yaml`, decides which ones Orbit merges by itself. See [Merge policy](#merge-policy) below. A PR waits for you when it breaks a rule, such as:

- its risk is above `maxRisk`
- it touches a protected path
- it's too big
- a required check doesn't pass
- a reviewer was overruled
- no reviewer gave a verdict on it
- it used up its reviews (`stages.review.maxReviews`)

When a PR waits for you, Orbit marks it ready for review on GitHub. That isn't an approval: you still decide whether it merges. If GitHub refuses, the PR stays a draft and still waits for you. A PR that waits for a fix to main stays a draft.

The message in the task's thread always has the same six sections. Orbit's code writes them from its own records, and an empty one says so. Press `a` to merge it, or `r` to leave it open.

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

You can merge a waiting PR on GitHub instead. While Orbit is open, its task shows as done within about a minute. Orbit also checks as soon as it starts, and after a `/reload`. This covers a task waiting on you at merge, and one blocked at merge with an open PR. A blocked task whose PR is still open stays as it is.

## Pull request description

If your repo has a pull request template, the PR opens with it, filled in by the worker. Under it, Orbit adds the tasks it builds on, the review verdicts and any screenshots. When the template has its own `## Screenshots` section, the screenshots go there. The spec is left out.

Orbit looks for `pull_request_template.md` or `.txt`, in any letter case, in `.github/`, then the root, then `docs/`. It uses the first it finds in the task's worktree. A repo with only a `PULL_REQUEST_TEMPLATE/` folder counts as having no template.

The worker is told to tick a checkbox only when it's true and it did that thing. Anything only a person can confirm stays unticked. Orbit doesn't check the ticks, so read them before you merge.

With no template, the description is the spec, then the verdicts and screenshots. You get the same when the worker's text is missing or empty, or lacks or reorders the template's headings. `.orbit/state/log.jsonl` says why, as `pr_template_unused`.

Once the PR is open, Orbit updates only its Screenshots section.

## Merge policy

These sit under `stages.merge`.

| Key | A PR waits for you when | Default |
| --- | --- | --- |
| `stages.merge.maxRisk` | Its risk is above this: `none`, `low`, `medium` or `high`. `none` holds every PR | `none` |
| `stages.merge.protect` | It touches one of these paths or globs | None |
| `stages.merge.maxLines` | It changes more lines than this | No limit |
| `stages.merge.maxFiles` | It changes more files than this | No limit |
| `stages.merge.cooldown` | Orbit's last merge was fewer than this many minutes ago | `0` |
| `stages.merge.required` | One of these checks hasn't passed | GitHub's required checks for the base branch |
| `stages.merge.withoutChecks` | `true` or `false`. `true` lets a repo with no required checks and no CI merge | `false` |
| `stages.merge.withoutReview` | `true` or `false`. `true` lets a PR from a lifecycle with no `review` stage merge by itself. A lifecycle with a review stage ignores it | `false` |
| `stages.merge.checkRetries` | Not a hold: how often a failed required check is rerun | `1` |

With `withoutReview` on, a PR with no reviewer has no risk, so the gate counts it as `medium`. It merges by itself only when `maxRisk` is `medium` or `high`. At `low` or `none` it waits for you. Every other rule still applies. `orbit doctor` warns while it's on.

A bad value turns merging off until you fix it, and the held PR's message says why.
