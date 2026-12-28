# Adding an agent

Orbit runs any ACP agent in the roles its guard covers. Claude and Codex cover every role. Antigravity, OpenCode and Copilot can only review. To add one:

1. Add its entry to the registry, `AGENTS` in `src/acp/agents.ts`.
2. Give it a [guard](#pick-a-guard), and prove the guard live.
3. Add its [login check](#doctor) in `src/acp/capability.ts`.
4. Check its [tool-call limit](#tool-calls) in `src/acp/session.ts`.
5. Run a [live headless test](#live-headless-test).
6. Add it to [Agents](guide/agents.md), which tells users what it can run and how to log in.

## The registry entry

- `label`: the name in messages.
- `command`: starts the ACP server, such as `["gemini", "--acp"]`.
- `package`: the npm adapter, when there is one. Leave it out for a command on PATH.
- `protocol`: `1` for an agent that only speaks ACP v1. Leave it out for v2.
- `guard`: what keeps it in bounds. See below.
- `effortId`: the config option that sets effort.
- `effortByModel`: it offers efforts only once a model is picked, so doctor can't check them.
- `echoesPrompt`: it sends each prompt's message back.
- `keepsMcp`: it can keep its own MCP servers in a session Orbit starts.
- `meta`: its adapter reads the system prompt and settings from `_meta`, as Claude's does.
- `plugins`: a stage session can turn on Claude Code plugins with the guard still holding ([ADR 0053](adr/0053-let-stage-agents-turn-on-chosen-plugins.md)). Only Claude sets it. A role with plugins on won't start on an agent without it.
- `leanEnv`: environment variables that keep a session lean, such as one that leaves out connectors.
- `limitInReply`: it reports a usage limit as the last words of a normal turn.
- `minVersion`: the oldest version its guard holds on, when an older one ignores the guard without saying so. An older one doesn't start. Only read for a v1 agent.
- `login`: which login check doctor runs. See [Doctor](#doctor).

Set the ones about behaviour from what you see live, not from the agent's docs.

## Pick a guard

- `hook`: Claude's PreToolUse hook, set from the owned paths. Orbit passes it through `_meta`, so it needs `meta` too. Covers workers and read-only roles.
- `sandbox`: the agent's `mode` config option, set from the role's access (`read-only` or `workspace-write`).
- `read-only-hook`: a `PreToolUse` hook that denies everything but file reads and Orbit's own tools (`src/guard/antigravity.ts`). It covers a reviewer and nothing else, so `roleRefusal` in `agents.ts` turns every other role away. Orbit passes it with `--add-dir`, in a folder outside the worktree, and the session has to prove the hook runs before it starts (ADR 0040). It knows Antigravity's tool names. An agent with other names needs its own list.
- `locked-agent`: an agent defined in OpenCode's config, with only read tools and Orbit's own (`src/guard/opencode.ts`, ADR 0065). It covers a reviewer and nothing else. It uses OpenCode's config format, so another agent needs its own.
- `tool-list`: flags that name the only tools the agent gets (`src/guard/copilot.ts`, ADR 0066). It covers a reviewer and nothing else. The flags are Copilot's, so another agent needs its own.
- `none`: nothing verified. Every role fails closed, when a session starts and in doctor.

Never set a guard from docs or `--help`. A guard counts only when a **live** session tried to edit a file and run a command, and the guard stopped it. Ask the session to write a file and run `touch`, and check both were stopped. Use a path outside `/tmp` and `$TMPDIR`, because Orbit's command guard lets some roles write there. Record the evidence in `docs/findings.md`. If a guard only holds read-only, gate roles by what it covers, as `read-only-hook` does. If a broken guard lets a write through, make the session prove the guard first.

## Tool calls

Two things in `src/acp/session.ts` depend on how the agent handles MCP tools:

- `toolCallWaitMs` is the longest one MCP tool call may hold. An agent it doesn't name gets 50 seconds, and `run_checks` answers by then even if the checks are still running. Name the agent with a longer limit only when a live call held that long and still got its answer. Name it with a shorter one if it stops calls sooner.
- `orbitTool` spots Orbit's own tools by the title of the call, such as `mcp__orbit__submit_spec` or `orbit: submit_spec`. If the agent asks permission under another title, a read-only role is refused its hand-in. Check the title in the log of a live session.

## Doctor

Add the agent's name to the `login` type in `src/acp/agents.ts`, and its check to `logins` in `src/acp/capability.ts`. The check says whether the agent is logged in, and how to fix it when it isn't. It must never sign in or send a prompt. `bun run typecheck` fails until both are there.

`checkAgent` in `src/acp/capability.ts` is what doctor calls per agent: the login, the adapter, and per role whether the guard and offered options fit. Add tests in `test/doctor.test.ts` for a role that passes and one that fails with a fix line.

## Pin or PATH

With a `package`, pin it exactly in `package.json` (`bun add --exact`). The pinned copy is the last resort. Orbit looks up the package's `latest` version on npm, installs a newer one in `~/.config/orbit/adapters/`, and uses it once it has opened an ACP session. Each session runs the highest version among the copy on PATH, Orbit's own and the bundled one (ADR 0064). The adapter must print its version for `--version`, or a PATH copy behind a shim never runs. Doctor says which copy runs. It fails when that's the bundled one and it isn't the pinned version. Without a `package`, the command comes from PATH and doctor reports `--version`, with no pin.

## ACP v1

`protocol: 1` runs the agent through the SDK's v1 client. The rest of Orbit gets the same events as from a v2 one. It needs a guard like any other agent. Gemini speaks v1 and can run no role, because it has no verified guard.

What Orbit reads from its `initialize` reply:

- `promptCapabilities.image`: takes images.
- `mcpCapabilities.http`: takes MCP servers over HTTP. Orbit's own tools need it. Every v1 agent takes stdio ones.
- `sessionCapabilities.systemPrompt`: takes instructions as a system prompt. Without it, they go in front of the first prompt.
- `sessionCapabilities.resume`: can resume a session. Without it, a restart starts a fresh one. `session/load` isn't used.

Model, effort and mode must be config options. v1's older `modes` aren't used, so a `sandbox` agent with only those fails to start.

Test it with `test/fixtures/fake-agent-v1.ts`.

## Live headless test

1. [Make a test repo](development.md#make-a-test-repo) with its `origin` on GitHub. Only inside an Orbit task does a local `origin` work, with `bun run scaffold --new $TMPDIR/t`.
2. Name the agent in a stage of the test repo's `.orbit/workflow.yaml`, with `agent: <name>`.
3. Run `orbit serve` in it and drive it with `orbit say`, `status` and `wait` (see [Headless](guide/headless.md)).
4. Read `.orbit/state/log.jsonl` for the session, its permission decisions and the verdict.
5. Write what you found, and what you skipped, in `docs/findings.md`.
