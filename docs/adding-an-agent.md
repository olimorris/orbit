# Adding an agent

Orbit runs any ACP agent in the roles its guard covers. Claude and Codex cover every role, and Antigravity can only review. An agent is one entry in `src/acp/agents.ts`. Nothing else names an agent.

## The registry entry

- `label`: the name in messages.
- `command`: starts the ACP server, such as `["gemini", "--acp"]`.
- `package`: the npm adapter, when there is one. Leave it out for a command on PATH.
- `protocol`: `1` for an agent that only speaks ACP v1. Leave it out for v2.
- `guard`: what keeps it in bounds. See below.
- `effortId`: the config option that sets effort.
- `echoesPrompt`, `keepsMcp`, `meta`, `leanEnv`, `limitInReply`: how its turns and MCP behave. Set them from what you see live.
- `login`: how doctor finds the login. Add a case in `src/acp/capability.ts`.

## Pick a guard

- `hook`: Claude's PreToolUse hook, set from the owned paths. Covers workers and read-only roles.
- `sandbox`: the agent's `mode` config option, set from the role's access (`read-only` or `workspace-write`).
- `read-only-hook`: a `PreToolUse` hook that denies everything but file reads and Orbit's own tools (`src/guard/antigravity.ts`). It covers a reviewer and nothing else, so `roleRefusal` in `agents.ts` turns every other role away. Orbit passes it with `--add-dir`, in a folder outside the worktree, and the session has to prove the hook runs before it starts (ADR 0040). It knows Antigravity's tool names. An agent with other names needs its own list.
- `none`: nothing verified. Every role fails closed, in `startSession` and in doctor.

Never set a guard from docs or `--help`. A guard counts only when a **live** session tried to edit a file and run a command, and the guard stopped it. Log in to the agent, start a session in the mode or with the hook, ask it to write a file and run `touch`, and check both were stopped. Record the evidence in `docs/findings.md`. If a guard only holds read-only, gate roles by what it covers, as `read-only-hook` does. If a broken guard lets a write through, make the session prove the guard first.

## Doctor

`checkAgent` in `src/acp/capability.ts` is what doctor calls per agent: the login, the adapter, and per role whether the guard and offered options fit. Add tests in `test/doctor.test.ts` for a role that passes and one that fails with a fix line.

## Pin or PATH

With a `package`, pin it exactly in `package.json` (`bun add --exact`). Orbit runs the adapter on PATH when there is one, and the bundled copy in its own `node_modules/.bin` otherwise. Doctor warns when the PATH copy isn't the pinned version, and fails when the bundled one isn't. Without a `package`, the command comes from PATH and doctor reports `--version`, with no pin.

## ACP v1

`protocol: 1` runs the agent through the SDK's v1 client. Its sessions give the rest of Orbit the same events as v2 ones, so there's nothing else to set. It needs a guard like any other agent. Gemini speaks v1 and can run no role, because it has no verified guard.

What Orbit reads from its `initialize` reply:

- `promptCapabilities.image`: takes images.
- `mcpCapabilities.http`: takes MCP servers over HTTP. Orbit's own tools need it. Every v1 agent takes stdio ones.
- `sessionCapabilities.systemPrompt`: takes instructions as a system prompt. Without it, they go in front of the first prompt.
- `sessionCapabilities.resume`: can resume a session. Without it, a restart starts a fresh one. `session/load` isn't used.

Model, effort and mode must be config options. v1's older `modes` aren't used, so a `sandbox` agent with only those fails to start.

Test it with `test/fixtures/fake-agent-v1.ts`.

## Live headless test

1. `bun run scaffold --new $TMPDIR/t`, then add a `workflow.yaml` whose stage names `agent: <name>`.
2. Run `orbit serve` in it and drive it with `orbit say`, `status` and `wait` (see [Headless](guide/headless.md)).
3. Read `.orbit/state/log.jsonl` for the session, its permission decisions and the verdict.
4. Write what you found, and what you skipped, in `docs/findings.md`.
