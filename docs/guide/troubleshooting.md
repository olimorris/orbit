# Troubleshooting

## Restarts and outside errors

Quit Orbit, or lose it to a crash, and the next start carries on every task that was running, from the stage it was at. A spec is drafted again, a build or review is queued again, with a new worker in the same worktree, and a merge runs again. The task's thread says it carried on.

A network, agent or GitHub error doesn't block a task at once. Orbit runs the stage again after 30 seconds, then 60, then 120. The task's thread gets a line each time, such as `GitHub error, trying again in 30s (1 of 3): <message>`. These retries use no send-back, fix round or review. If the last one fails, the task blocks and says how often Orbit tried. A reviewer that still can't start goes to the review stage's `fallback` instead, when one is set. An error during a review turn isn't waited out: it's a failed try, and the reviewer gets one more. A halt or a drop stops the retries. A task's own failures, such as failed checks, a merge conflict or a spent budget, aren't retried.

When a frame can't be drawn, the last good one stays on screen and Orbit tries again by itself, waiting longer each time it fails. The error is in `.orbit/state/log.jsonl`, as a `tui` line with the event `error`.

## The spec agent and your checkout

The spec agent runs in your checkout. The spec step fails if files change there or HEAD moves during its turn, even when the change is yours. Orbit leaves your files as they are. Its own update of your base branch after a merge doesn't count, even if Orbit reloads during the turn.

## An agent stuck in a loop

Orbit watches each stage agent's tool calls. If an agent makes the same call (same tool, same input) a 4th time, Orbit interrupts its turn and tells it to try something else. At the 8th, Orbit stops the stage and blocks the task. The thread says which call repeated and how often, such as `The reviewer ran "bun test" 8 times with the same input, so Orbit stopped the review stage.` Retry the task once you've seen why. A file edit resets the counts, so running tests again after a change never trips it.

## An agent that hangs or stops

- A start that takes more than 2 minutes fails.
- A turn where the agent sends nothing for 30 minutes is stopped, and the task blocks with that reason.
- A turn that ends with `refusal`, `max_tokens` or `max_turn_requests` fails and names the reason.
- When an agent crashes, the error carries the end of its stderr. `.orbit/state/log.jsonl` has it too.

## Config entries Orbit skips

Orbit skips a badly shaped entry and carries on: a `postMerge`, `taskDone` or `taskBlocked` hook that isn't a command or a list of them, a `maxReviews` that isn't a whole number above 0, a `done.checkRetries` that isn't a whole number of 0 or more, a `shared`, `done.docs` or `owned.alsoEditable` that isn't a list of paths, a bad MCP server (in `mcpServers` too, where `roles` must be a list of the role names and unknown names are ignored), a bad `skills` or `models` entry, an `orchestrator.agentMcpServers` or `orchestrator.useRelevantSkills` that isn't `true` or `false` (it's off), or an `orchestrator.compactAt` that isn't a whole number of 0 or more (it's `120000`). `orbit doctor` warns about each, and the chat says so at launch. A bad `worktreeSetup` is skipped without a warning.
