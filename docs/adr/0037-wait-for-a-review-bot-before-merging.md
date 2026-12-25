---
date: 2026-12-23
topics: ["merging", "checks"]
paths: ["src/merge/bot.ts", "src/merge/deliver.ts", "src/merge/stage.ts", "src/merge/gate.ts"]
---
# Wait for a review bot before merging

## Context

Some repos run a review bot on every PR. It reports a check and leaves review comments. Orbit saw only a failed check it couldn't rerun, so the PR came to the user, who carried the bot's comments to the worker by hand.

`merge.reviewBot` names one bot. Orbit waits for its check, gives a failed one's comments to the worker and waits again on the new commit, up to `rounds` times. Two questions had no obvious answer: whether those rounds use up the task's reviews, and what a bot that never answers means.

## Decision

**A bot round adds a review.** Every bot fix goes through the task's review stages again. Each send-back for the bot raises each review stage's `maxReviews` by one for that task. The rounds have their own count, saved on the task for its whole life. They don't use up fix rounds, the orchestrator's send-backs or the one send-back for a failed check.

If bot rounds used up `maxReviews`, a few of them would leave the last fix unreviewed. Code Orbit's reviewers never saw would then sit in the PR.

**A silent bot holds the PR.** If the bot's check is missing or still pending when the check wait ends, the PR waits for the user, whatever `maxRisk` is. No round is used.

The user named the bot because they want its result. Merging without it would drop a check they asked for, with nobody told. A bot that skips drafts or later pushes is a likely cause, so the message says to look there.

## Consequences

- Nothing the merge gate held before now merges. The bot only adds a reason to hold.
- A task can have up to `maxReviews` plus `rounds` reviews at each stage, and each costs tokens. Lower `rounds` to spend less.
- A bot that's down holds every PR until it's back or `reviewBot` is removed.
- With no `reviewBot`, nothing changes.
- It hasn't been tested against a live bot.
