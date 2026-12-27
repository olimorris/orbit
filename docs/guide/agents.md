# Agents

## Agents and logins

Orbit never signs you in. It uses the login each agent already has:

| Agent | Runs | Login |
| --- | --- | --- |
| Claude Code | Any role | Run `claude` and log in, or set `CLAUDE_CODE_OAUTH_TOKEN` from `claude setup-token` |
| Codex | Any role | Run `codex login`, or set `CODEX_API_KEY` |
| Antigravity (`agy`) | Reviewer only | Run `agy` and log in |

`orbit doctor` says whether each agent you use is logged in. For Antigravity it also says whether `agy` is on your PATH, and its version.

**Adapters.** Orbit runs the Claude and Codex adapters from your PATH when they're there, so a global upgrade (a new model, say) needs no new Orbit. Otherwise it runs the copy it bundles. `orbit doctor` says which copy each agent runs and its version. A PATH copy that isn't the version Orbit pins gets a warning that it's untested, never a failure. With no PATH copy, doctor fails when the bundled one isn't the pinned version.

**Antigravity** can read files and hand in its verdict, with no edits and no shell. Before each review Orbit makes it prove that its guard blocks a write, which takes one short prompt. Without that proof its session doesn't start, and the review goes to the review stage's `fallback` when one is set. With none, the task blocks. Name it in any other role and `orbit doctor` fails the role and Orbit won't start it.

**Gemini CLI** is known to Orbit but can run no role yet. No guard for it has been checked live, so `orbit doctor` fails any role that names it. [Findings](../findings.md) has the details, and [Adding an agent](../adding-an-agent.md) says what a guard needs.

## The default agent

`defaultAgent`, `"claude"` or `"codex"`, picks the agent for every role that names none, in both `workflow.yaml` and `config.json`. Your personal file wins. Unset, it's `claude`. A role with no `model` runs its agent's own default model. Two reviewers on the same agent and model are told apart by number, such as `claude` and `claude#2`.

## Roles an agent can take

Claude and Codex can take any role. Antigravity can only review: use `agent: antigravity` under `stages.review.reviewers` or `stages.review.fallback`, and nowhere else. It needs `agy` on your PATH, logged in. Orbit gives it file reads and Orbit's own tools, with no edits and no shell, and a hook denies everything else. That includes any MCP server you give reviewers. Orbit won't start it in another role, and `orbit doctor` says why. Before each review session it's asked to try one write, which the hook has to refuse. If Orbit can't prove that, the session doesn't start, and the review goes to the `fallback` when one is set. With none, the task blocks. Its `effort` is `low`, `medium`, `high` or `xhigh`. Like Codex, it can't be limited to a list of skills.

Gemini is known to Orbit but can run no role yet. If any role or `defaultAgent` names another, Orbit won't launch, and says which file, role and name.

## Review fallback

`stages.review.fallback` names one agent, with an optional `model` and `effort`, the same as a reviewer. It's unset by default, and then a reviewer that fails blocks the task. With it set, the fallback takes over when a reviewer:

- hits its usage limit or quota
- fails twice: its turn ends with no verdict or in an error, it reports that it can't review, or its session can't start
- fails its guard check, which only Antigravity has

A usage limit and a failed guard check hand over at once. A network or agent error as a session starts is [tried again](troubleshooting.md#restarts-and-outside-errors) first, and the fallback takes over if it lasts.

Orbit opens a new read-only session on the fallback, sends it the full review, and counts its verdict as that reviewer's. The task's thread says so, such as `Review by claude/opus: usage limit, handed to codex` or `Review by claude/opus: failed twice, handed to codex: <reason>`.

The fallback gets two tries. If it fails too, the task blocks and says what went wrong with each agent. Only reviewers have a fallback. A worker or spec agent that hits its limit [waits for the reset](#usage-limits).

After two failed tries or a failed guard check, later reviews of that task stay on the fallback until Orbit restarts, you pick the reviewer a new model with `/model`, or the task blocks. A retry then starts with the reviewer again.

For a usage limit, Orbit reads the reset time in the message, such as `Resets in 1h8m14s` or `resets 11pm (Europe/London)`. It remembers it for every task, for that agent and model alone, in `.orbit/state/limits.json`. A limit a worker or spec agent hits counts for reviews too, and the other way round. For a review:

- **Until the reset**, every review by that agent and model goes straight to the fallback. After it, those reviews go back to the reviewer.
- **With no fallback, or with the fallback limited too**, the task waits, and says so: `Antigravity is out of quota until 19:54`. It holds no worker. Orbit runs the review again when the first of the two is due back. If several reviewers are held up, it waits until all of them have an agent to go to.
- **While it waits**, it's in Needs you, with no signal while other work runs. Retry to try the reviewer now, change its model with `/model`, or drop the task.
- **With no time in the message**, the task's later reviews stay on the fallback until Orbit restarts. With no fallback to go to either, the task blocks, and a retry starts with the reviewer again.

The fallback can be one of the stage's reviewers. It then judges twice, in two separate sessions, and both verdicts are saved. Both come from the same model, so you lose the second opinion.

## Usage limits

When a worker, a spec agent or a reviewer hits its usage limit, the task waits for the reset, if the message gives a time. It's queued and says `Claude is out of quota until 19:54`. A reviewer goes to its [fallback](#review-fallback) first, when that's free.

- **After the reset** it carries on by itself from the same place, with the edits made so far. A worker gets the same findings or note again, and a spec agent gets your reply again. The wait uses no send-back, fix round or review.
- **To go sooner**, retry it in Needs you, or give the worker or reviewer another model with `/model`. You can also drop it there.
- **A reload or a restart** keeps the wait.

A usage limit with no time blocks the task, and so does one a research or design agent hits.
