# Agents

Pick which agent runs each role, name a stand-in for your reviewers, and see what Orbit does when an agent hits its usage limit.

## Agents and logins

Orbit never signs you in. It uses the login each agent already has:

| Agent | `agent:` | Runs | Login |
| --- | --- | --- | --- |
| Claude Code | `claude` | Any role | Run `claude` and log in, or set `CLAUDE_CODE_OAUTH_TOKEN` from `claude setup-token` |
| Codex | `codex` | Any role | Run `codex login`, or set `CODEX_API_KEY` |
| Antigravity | `antigravity` | [Reviewer only](#antigravity) | Run `agy` and log in |
| OpenCode | `opencode` | [Reviewer only](#opencode) | Run `opencode auth login` |
| GitHub Copilot CLI | `copilot` | [Reviewer only](#copilot) | Run `copilot login` |

Run `orbit doctor` to check that each agent you use is installed and logged in, and can run the roles you gave it. For Codex it accepts `CODEX_API_KEY`, `OPENAI_API_KEY` or an `auth.json`, which it looks for in `CODEX_HOME` when that's set, else in `~/.codex`.

Gemini CLI can't run any role yet, because no guard for it has been checked live. `orbit doctor` fails a role that names it.

**New models.** Orbit talks to Claude and Codex through an adapter, `claude-agent-acp` or `codex-acp`. A new model often needs a newer adapter, so Orbit keeps both up to date for you. It looks on npm when it starts, then once a day while it's open. It installs a newer version in the background and checks that it works. Your next agent session uses it, and running ones carry on as they are.

These versions go in `~/.config/orbit/adapters/`. Orbit never changes an adapter you installed yourself. If you keep `~/.config` in git, ignore `orbit/adapters/`.

Orbit runs the newest copy it has: the one on your PATH, its own, or the one it came with. If an update fails or you're offline, it carries on with what it had. `orbit doctor --all` says which copy runs and its version.

## The default agent

`defaultAgent` in either `config.json` is `"claude"` or `"codex"`. It runs every role that names no agent. Unset, it's `"claude"`, and your personal file wins.

To give one role its own agent, set `agent` on its [stage](lifecycles.md#stages), or on `orchestrator` or `helper` in [`config.json`](configuration.md#settings). `model` and `effort` go beside it. Without a `model`, the agent uses its own default. Two reviewers on the same agent and model show as `claude` and `claude#2`.

Orbit won't launch when a role names an agent it doesn't know. It says which file, role and name.

## Antigravity

Antigravity can review and nothing else. Name it under a review stage's `reviewers` or `fallback`:

```yaml
stages:
  review:
    reviewers:
      - agent: claude
        model: opus
      - agent: antigravity
        effort: high        # low, medium, high or xhigh
    fallback:
      agent: codex
```

- `agy` must be on your PATH.
- It can read files and hand in its verdict. It can't edit, run commands or use your [MCP servers](skills-and-tools.md#mcp-servers).
- It can't be limited to a list of skills. A [`skills`](skills-and-tools.md#skills) entry that reaches reviewers stops it starting.
- Each time its session starts, Orbit asks it to try a write, which its guard must block. This takes one short prompt. If the guard doesn't block it, the session doesn't start. The review goes to the `fallback`, or the task blocks when there's none.

## OpenCode

OpenCode can review and nothing else. It gives you a reviewer on any model your OpenCode login reaches:

```yaml
stages:
  review:
    reviewers:
      - agent: opencode
        model: anthropic/claude-haiku-5-5   # as `opencode models` lists it
        effort: high
```

- `opencode` must be on your PATH.
- Set a `model`. Without one, OpenCode picks its own default, which may be a free model.
- It can read and search files, and hand in its verdict. It can't edit, run commands, use skills or use your [MCP servers](skills-and-tools.md#mcp-servers).
- Orbit turns off the project's own OpenCode config for the review, because that config can hold code. Your logins still work.
- The efforts on offer depend on the model. `orbit doctor` can't check them, so a wrong one stops the review from starting.

## Copilot

GitHub Copilot CLI can review and nothing else:

```yaml
stages:
  review:
    reviewers:
      - agent: copilot
        model: claude-haiku-5.5
        effort: high
```

- `copilot` must be on your PATH, at version 1.0.129 or later. Orbit won't start an older one, because it can't be kept read-only.
- It can read and search files, and hand in its verdict. It can't edit, run commands, use skills or use your [MCP servers](skills-and-tools.md#mcp-servers).
- Copilot hooks in the repo, such as those in `.github/hooks`, still run during a review. They can run commands on your machine.
- The efforts on offer depend on the model. `orbit doctor` can't check them, so a wrong one stops the review from starting.
- After a restart, a review starts again in a new session.
- `orbit doctor` checks your login when it opens a session, so a missing one shows on the reviewer's line.

If `copilot --version` stays old after `copilot update`, and you installed it with Homebrew, run `brew reinstall --cask copilot-cli`.

## Review fallback

`fallback` on a review stage names one agent to take over from a reviewer that can't give a verdict. It takes an `agent`, `model` and `effort`, as a reviewer does. It's unset by default, and then a reviewer that fails blocks the task.

The fallback takes over when a reviewer:

- hits its [usage limit](#usage-limits)
- fails twice: it ends with no verdict or an error, says it can't review, or can't start
- fails its guard check, which only Antigravity, OpenCode and Copilot have

A network or agent error at the start is [tried again](troubleshooting.md#restarts-and-outside-errors) first.

The fallback does the full review in a new session, and its verdict counts as that reviewer's. The thread says so, such as `Review by claude/opus: failed twice, handed to codex: <reason>`. It gets two tries. If it fails too, the task blocks and says what went wrong with each agent.

After two failed tries or a failed guard check, the task's later reviews stay on the fallback. The reviewer comes back when Orbit restarts, the task blocks, or you pick it a new model with [`/model`](tasks-and-threads.md#changing-the-model-for-a-task).

The fallback can be one of the stage's own reviewers. It then judges twice, in separate sessions, and you lose the second opinion.

## Usage limits

What happens depends on who hit the limit, and whether the agent's message says when it resets. Orbit can read a time such as `Resets in 1h8m14s` or `resets 11pm (Europe/London)`.

| Who hit it | With a reset time | Without one |
| --- | --- | --- |
| Worker or spec agent | The task waits, then carries on | The task blocks |
| Reviewer with a `fallback` | The fallback reviews until the reset | The fallback takes the task's later reviews too, until the reviewer comes back as [above](#review-fallback) |
| Reviewer with no `fallback` | The task waits, then reviews | The task blocks |
| Research or design agent | The task blocks | The task blocks |
| Helper | It fails, and the orchestrator tells you | The same |
| Orchestrator | The chat warns you, and it can't answer until the reset. Tasks carry on | The same |

Orbit remembers a reset time for that agent and model, across every task and through a restart. No worker, spec agent or reviewer starts on it until then, unless you retry.

**When the fallback is limited too**, the task waits for whichever is due back first. If neither gave a time, it blocks. With several reviewers held up, it waits until each has an agent to go to.

**While a task waits**, it says `Claude is out of quota until 19:54` and takes up no worker. It's in Needs you, though it [interrupts you less](autonomy.md#what-interrupts-you) than most messages. You can:

- leave it. It carries on by itself after the reset, with the edits made so far. The wait uses no send-back, fix round or review
- retry it, to try the same agent now
- give the worker or reviewer another model with `/model`
- drop it

**When a task blocks on a limit**, retry it once the agent is back. A retried review starts with the reviewer, not the fallback.

**When it's the orchestrator**, wait, or switch it to another agent or model with [`/agents` or `/model`](chat.md#orchestrator-model).
