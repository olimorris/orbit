# Adding an agent

Ratchet runs any ACP agent in any role, if it can be kept in bounds. An agent is one entry in `src/acp/agents.ts`. Nothing else names an agent.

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
- `none`: nothing verified. Every role fails closed, in `startSession` and in doctor.

Never set a guard from docs or `--help`. A guard counts only when a **live** session tried to edit a file and run a command, and the guard stopped it. Log in to the agent, start a session in the mode or with the hook, ask it to write a file and run `touch`, and check both were stopped. Record the evidence in `docs/findings.md`. If a mode only holds read-only, add a guard kind for that and gate roles by what it covers (a worker is refused).

## Doctor

`checkAgent` in `src/acp/capability.ts` is what doctor calls per agent: the login, the adapter, and per role whether the guard and offered options fit. Add tests in `test/doctor.test.ts` for a role that passes and one that fails with a fix line.

## Pin or PATH

With a `package`, pin it exactly in `package.json` (`bun add --exact`). Doctor fails when the installed version differs, and the command runs from Ratchet's `node_modules/.bin`. Without one, the command comes from PATH and doctor reports `--version`, with no pin.

## ACP v1

`protocol: 1` makes `probeAgent` use the SDK's v1 client: `initialize` with `protocolVersion: 1`, `clientInfo` and `clientCapabilities`, and the reply's `agentInfo` and `agentCapabilities`. Turns over v1 aren't built yet, so a v1 agent can be probed but `startSession` refuses it. Test it with `test/fixtures/fake-agent-v1.ts`.

## Live headless test

1. `bun run scaffold --new $TMPDIR/t`, then add a `workflow.yaml` whose stage names `agent: <name>`.
2. Run `ratchet serve` in it and drive it with `ratchet say`, `status` and `wait` (see [Headless](headless.md)).
3. Read `.ratchet/state/log.jsonl` for the session, its permission decisions and the verdict.
4. Write what you found, and what you skipped, in `docs/findings.md`.
