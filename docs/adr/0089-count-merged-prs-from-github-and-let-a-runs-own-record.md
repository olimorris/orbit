---
date: 2027-01-01
topics: ["orchestrator", "merging"]
paths: ["src/tasks/saved-prompt-merges.ts", "src/tasks/saved-prompts.ts", "src/orchestrator/saved-prompt-runs.ts", "src/merge/forge.ts"]
---

# Count merged PRs from GitHub, and let a run's own record restart the count

## Context

The user can have Orbit run a [saved prompt](0087-let-the-yes-to-a-saved-prompt-cover-the-tasks-its-runs.md) each time a number of PRs have merged. PRs also merge outside Orbit and while it's closed, so counting Orbit's own merges would miss some. A run costs tokens and can create tasks, so the same merges must never start two, whenever Orbit stops.

## Decision

**GitHub is the count.** Every minute, while a saved prompt has the trigger, Orbit asks for every PR merged into the default branch since the count began, and counts them again from the start. It reads PRs by when they were last updated, newest first, page by page. If any part can't be read, the look changes nothing.

**These don't count:**

- PRs merged before the trigger was saved.
- Release Please's PRs: a head branch starting `release-please--`, or a label starting `autorelease:`.
- PRs of tasks this saved prompt's runs created. Each one's PR is written beside the prompt when the task is saved, so it outlives the task. Another saved prompt's PRs do count.

**Starting a run restarts the count, and one file says so.** `recordRun` replaces `<name>.last-run.json` before anything is sent. The count keeps the ID of the last run it knows. Another ID on record means a run has started, so the count begins again from that run's start. `/run` and a [set time](0088-start-a-saved-prompt-at-its-set-time-from-orbits-code.md) restart it the same way.

- Orbit stops before the record: no run has started, and the next look starts it.
- Orbit stops after the record: the count is already new. A run the orchestrator hadn't been sent can be lost, but never repeated.

**PRs already counted never count again.** They're saved by number before the run starts and left out of the next count, so a clock that's behind GitHub's can't count one twice.

**A due run that has to wait isn't saved as waiting.** The count stays at or over the number, and each look tries again. So it runs once when the prompt is unpaused and its last run is over, however many more PRs have merged by then.

## Alternatives rejected

- **Add one each time Orbit merges a PR.** It misses merges outside Orbit and while it's closed.
- **Count commits on the main branch.** A PR can be one commit or many, depending on how it's merged, and direct pushes would count.
- **GitHub's search.** It stops at 1,000 results, and a new merge can take a while to show.
- **Save "due" and clear it once the run starts.** Two writes leave a gap between them where a crash runs the prompt twice.
- **Carry extra merges over.** After a long time closed, several runs would follow each other over the same code.
- **Tell a task's PR by its branch name.** Another person's Orbit uses the same task IDs.

## Consequences

- Easier: no merge has to be noticed as it happens, and a missed look costs nothing.
- Harder: each look costs a `git ls-remote` and at least one GitHub request, but only while a saved prompt has the trigger.
- The count's start uses this machine's clock. If it's ahead of GitHub's, merges in that gap after a save or a run don't count.
- Anything that starts a saved prompt must go through `recordRun`, or the count won't restart.
