# How it works

## Who does what

Orbit is a factory, and you're its owner. By default, each task goes through `spec -> build -> review -> merge`.

- **You** bring the vision. You plan with the orchestrator and answer what's under "Needs you".
- **The orchestrator** is your floor manager. It splits the plan into tasks, gets them going and reports back.
- **A spec agent** writes each task's spec: its acceptance criteria and the paths it owns. By default, you approve it. A small task can skip the spec agent.
- **A worker** builds it in its own git worktree. It can only edit its owned paths.
- **Reviewers** judge the change side by side. What they find goes back to a worker.
- **Code** runs your checks. A stage passes only when they do.
- **The merge gate** is code too. It merges a PR only when it meets your [merge policy](merging.md#merge-policy). Otherwise the PR waits for you. By default, you merge every PR.

## Owned paths

A worker can only edit the paths its task owns. When it needs another file, the task blocks. The orchestrator can add the path and send the task back. It can also widen the paths of a task waiting on you. Your message stays open. Reviewers are told about each added path and the reason for it. When a file is renamed on main, open tasks' owned paths follow the rename, and the task's thread says so.

## What no lifecycle can turn off

- Agents hand in through a tool. Orbit never reads a result out of what they say.
- Only Orbit's code commits, pushes and merges.
- Nothing merges by itself without a reviewer's verdict, unless a project sets [`merge.withoutReview`](merging.md#merge-policy) for a lifecycle with no review stage.

## What Orbit costs

Orbit adds little to each session. Your lifecycle sets how many sessions a task runs. These figures were measured with Claude in December 2026, on one machine:

- **Per session.** Orbit's own tools and prompts add about 1.7k to 2.3k tokens to a worker's, reviewer's or spec agent's session, and about 8k to the orchestrator's. On a small task that was 13% of the start-up tokens, about $0.06.
- **Most of the start-up isn't Orbit's.** About 27k tokens of a plain Claude Code session is its own setup: its system prompt, built-in tools and your skills. Orbit gives each Claude role a trimmed tool set (read, search, `Bash` and web, plus edit tools for workers), which cuts about 7k from each stage session's start-up. Stage agents start with none of your [skills](skills-and-tools.md#skills), which saves about 10k more.
- **Your repo's `AGENTS.md` or `CLAUDE.md`** is paid by every session too. Orbit's own cost 2.7k.
- **Each stage runs its own session.** A spec agent, a worker and each reviewer get one each, so a task's cost grows with the stages you choose. Orbit's own fixed cost is the orchestrator's session. Against a single plain Claude Code run, a small task with an orchestrator, a worker and one reviewer cost 3.2x and a medium one 2.4x. That was before Orbit trimmed the tools and skills, and it hasn't been measured again.
- **The process is what costs.** Plain Claude Code told to follow the same steps cost about the same as Orbit: $0.51 against $0.53 on a medium task. What Orbit adds is that the steps can't be skipped.

The details are in [findings](../findings.md): "Session start-up tokens by source", "Orbit against plain Claude Code, 5 runs each" and "Plain Claude Code following Orbit's process".
