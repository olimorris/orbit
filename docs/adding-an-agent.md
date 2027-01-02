# Adding an agent

Orbit runs any ACP agent in the roles its guard covers. Claude and Codex cover every role, and Antigravity can only review. There are two ways to add one:

- **In your config.** Any ACP agent can review inside the sandbox, with an entry in `addedAgents` and no change to Orbit ([ADR 0072](adr/0072-let-any-acp-agent-review-inside-the-sandbox.md)). The [guide](guide/agents.md#add-another-agent) says how.
- **In the registry.** It takes a guard checked live. Do this when the agent should have another role, or work for everyone with no config. The rest of this page is about it.

An agent in the registry can't be added in config too. When you add one that people may already have in `addedAgents`, say so in the release notes: Orbit skips their entry and tells them.

To add one to the registry:

1. Write one file, `src/agents/<name>.ts`, with its [guard](#the-guard) and its [registry entry](#the-registry-entry).
2. In `src/agents/registry.ts`, import the entry and add it to the `AGENTS` list.
3. Run a [live headless test](#live-headless-test), and prove the guard in it.

Then add it to [Agents](guide/agents.md), which tells users what it can run and how to log in. An agent is an entry of data: its command, its sites, where it saves sessions, how its own sandbox is turned off and how to check its login. Shared code never tests which agent it has, and anything one agent needs beyond data has to be justified in an ADR. Today's guards still carry locks of their own, which [ADR 0073](adr/0073-move-to-one-sandbox-for-every-agent-in-place-of-each-agents.md) is to remove.

## The registry entry

The entry is plain data, exported from the agent's own file under the name the config uses. The type is `AgentSpec` in `src/agents/registry.ts`. End the entry with `as const satisfies AgentSpec`, as `claude.ts` does.

Import `AgentSpec` with `import type`. The registry imports each agent's file, so that file may import only types from it. A file that also runs as a hook, as `antigravity.ts` does, imports only types from all of Orbit's source.

An entry has:

- `label`: the name in messages.
- `command`: starts the ACP server, such as `["gemini", "--acp"]`.
- `package`: the npm adapter, when there is one. Leave it out for a command on PATH.
- `guard`: its guard description, from the same file. See [The guard](#the-guard).
- `keepsMcp`: it can keep its own MCP servers in a session Orbit starts.
- `meta`: its adapter reads Claude Code's options, such as settings and tools, from `_meta`, as Claude's does.
- `skillDelivery`: how a session gets the skills it's given. You decide this one ([ADR 0092](adr/0092-give-named-skills-as-text-to-agents-that-cant-load-a-list.md)):
  - `loadedByAgent`: the agent takes a list of names, loads those skills itself and hides the rest. Orbit sends the list as Claude's adapter reads it, in `_meta`, so it needs `meta`. Set it only once a live session has shown that an unlisted skill is hidden.
  - `textInPrompt`: Orbit puts each skill's `SKILL.md` in the prompt. The agent may still see skills of its own, and may not be able to open a skill's other files.
  - Left out, it works as `textInPrompt`, which is safe for any agent. An agent added in config always leaves it out.
- `plugins`: a stage session can turn on Claude Code plugins with the guard still holding ([ADR 0053](adr/0053-let-stage-agents-turn-on-chosen-plugins.md)). Only Claude sets it. A role with plugins on won't start on an agent without it.
- `leanEnv`: environment variables that keep a session lean, such as one that leaves out connectors.
- `limitInReply`: it reports a usage limit as the last words of a normal turn.
- `toolCallWaitMs`: the longest one MCP tool call may hold. See [Tool calls](#tool-calls).

Set the ones about behaviour from what you see live, not from the agent's docs.

## The guard

One description says everything about how the agent is kept in bounds. The type is `Guard` in `src/agents/guard.ts` ([ADR 0067](adr/0067-describe-every-agents-guard-in-one-shape.md)). It goes in the same file as the entry ([ADR 0091](adr/0091-keep-each-agents-entry-and-guard-in-one-file.md)). Start from the file of the agent that's most like yours: `claude.ts`, `codex.ts`, `antigravity.ts` or `gemini.ts`.

Every guard has:

- `covers`: `all` roles, only a `reviewer`, or `none`. With `reviewer`, every session is read-only and any other role is refused. With `none`, every role fails closed.
- `keptBy`: what keeps it in bounds, as doctor says it.
- `login`: the [login check](#doctor). Only an agent the user added has none.

Add only what the agent needs:

- `lock(session)`: what one process starts with. It's called for each session. It's also called with nothing for a probe, which is how doctor reads what an agent offers. It can return:
  - `args` and `env`: added to the command and the environment. Return them for a probe too if the agent runs a project's code as it starts.
  - `settings`: goes in the session's `_meta`. It needs `meta` in the registry entry.
  - `mode`: a mode made for this process alone. Taking it proves the agent has the lock.
  - `proof`: a prompt that proves the lock before any work, and the evidence it left.
  - `sandbox`: what the lock changes in the sandbox's policy. `writes` is the files its proof writes, `hides` is what the agent mustn't read, and `reads` wins over it.
  - `remove`: cleans up once the process has exited.
- `setsModeToAccess`: sets the agent's `mode` option to `read-only` or `workspace-write`, from the role.
- `oldestVersion`: the oldest version the guard holds on, when an older one ignores it without saying so. The version comes from the `initialize` reply.
- `logins`: the environment variables that hold its login. A sandboxed check doesn't get them. Add each to the guide's [list](guide/agents.md#what-workers-and-checks-can-use).
- `callsOrbit`: spots a call to Orbit's own tools. See [Tool calls](#tool-calls).
- `limits`: what the guard lets a reviewer do, for the message that refuses it another role.
- `sandbox`: what the agent needs inside the sandbox. See [The sandbox](#the-sandbox).
- `onlySandbox`: it has no lock, so it never starts without a working sandbox. Only `addedGuard` in `src/agents/added.ts` sets it.

A proof that fails stops the process, and a review goes to its fallback at once.

Never write a guard from docs or `--help` alone. A guard counts only when a **live** session tried to edit a file and run a command, and the guard stopped it. Ask the session to write a file and run `touch`, and check both were stopped. Use a path outside `/tmp` and `$TMPDIR`, because Orbit's command guard lets some roles write there. Record the evidence in `docs/findings.md`. If a guard only holds read-only, set `covers` to `reviewer`. If a broken guard lets a write through, give it a `proof`.

## The sandbox

Where the sandbox works, an agent whose guard has `sandbox` data runs inside Anthropic's `srt`, which ships with Orbit, in every role it can have, on macOS and Linux (ADRs [0069](adr/0069-run-reviewers-inside-the-sandbox-where-its-installed.md), [0070](adr/0070-ship-the-sandbox-with-orbit-on-by-default.md), [0074](adr/0074-run-every-agent-that-only-reads-inside-the-sandbox.md), [0075](adr/0075-run-workers-and-orbits-checks-inside-the-sandbox.md) and [0081](adr/0081-run-the-orchestrator-inside-the-sandbox.md)). The data says what the agent itself needs. Orbit adds what a worker needs to build, such as its owned paths and the package registries. Checks run in the sandbox whichever agent wrote the code. Without the data, the agent is never sandboxed. An agent with no lock of its own never starts without the sandbox, as `onlySandbox` says. The type is `SandboxNeeds` in `src/agents/guard.ts`:

- `sites`: the domains it reaches for its model and login. A reviewer is refused all others, and a worker all but those and the package registries. The other sandboxed roles also reach any site, or the ones the user listed.
- `writes(session)`: the paths it writes outside its temp folder. Give only where the session is saved, so a resume works. Name the one file when the session is resumed. For the orchestrator, open all of its own session's folder too, and deny what earlier sessions saved. Never open a path that holds settings, hooks, skills or code: those run later, outside the sandbox. `deny` wins over `allow`, and `make` is a folder, or a list of them, that Orbit makes first. On Linux a path has to exist before the sandbox can open or shut it, so list each one there. `exact` says none of the paths is a pattern.
- `weakerNetwork`: it finds no model, or TLS fails, without macOS's trust service. It changes nothing on Linux. By `srt`'s own docs, this opens a way to leak data.
- `localBinding`: it runs its own server on localhost. This opens every port there.
- `pty`: it needs a terminal.
- `worksWithout`: what it tries by itself in every session and works without. A worker's message about what the sandbox refused leaves these out, and so does the chat's about the orchestrator.
- `folders` and `widenIn`: the folders a user opened, and where they'd open more. Only an added agent has them.
- `settings`: goes in the session's `_meta`, such as turning the agent's own sandbox off. It needs `meta` in the registry entry.

Find it with a live run, not from the docs. Start with only `sites`, and add one thing at a time until each role it can have works, and resumes. Only the orchestrator can read `.orbit/` outside the task's worktree, and only a worker can write to the repo, in its owned paths. Then check:

1. In a repo whose hooks, config and scripts try to write, nothing in the worktree or the main repo changes.
2. After `orbit stop` and a new `orbit serve` in the middle of a review, it resumes the same session.
3. Closing the session leaves no process behind.

Say in `docs/findings.md` why each path and switch is needed.

## Tool calls

Two things depend on how the agent handles MCP tools:

- `toolCallWaitMs` in the registry entry is the longest one MCP tool call may hold. `run_checks` answers by then even if the checks are still running. Use 50 seconds. Set it longer only when a live call held that long and still got its answer, and shorter if the agent stops calls sooner.
- `orbitTool` in `src/acp/session.ts` spots Orbit's own tools by the title of the call, such as `mcp__orbit__submit_spec` or `orbit: submit_spec`. If the agent asks permission under another title, a read-only role is refused its hand-in. Check the title in the log of a live session. If it doesn't name the server, give the guard a `callsOrbit` that reads the tool's name and input.

## Doctor

The guard's `login` says whether the agent is logged in, and how to fix it when it isn't. It must never sign in or send a prompt.

`checkAgent` in `src/acp/capability.ts` is what doctor calls per agent: the login, the adapter, and per role whether the guard and offered options fit. Add tests in `test/doctor.test.ts` for a role that passes and one that fails with a fix line.

## Minimum version or PATH

With a `package`, add it to `package.json` with a minimum version and no upper limit, such as `bun add "<package>@>=1.2.3"`. Use the version you tested. Don't use an exact version or a caret, because then a new install can miss the newest one (ADR 0065). The bundled copy is the last resort. Orbit looks up the package's `latest` version on npm, installs a newer one in `~/.config/orbit/adapters/`, and uses it once it has opened an ACP session. Each session runs the highest version among the copy on PATH, Orbit's own and the bundled one (ADR 0064). The adapter must print its version for `--version`, or a PATH copy behind a shim never runs. Doctor says which copy runs. It fails when that's the bundled one and it's older than the minimum. Without a `package`, the command comes from PATH and doctor reports `--version`. It has no minimum unless the guard sets `oldestVersion`.

## What it needs from ACP

Orbit speaks only ACP v1 ([ADR 0098](adr/0098-run-every-session-on-acp-v1.md)). An agent that answers `initialize` with another version doesn't start.

What Orbit reads from the `initialize` reply's `agentCapabilities`:

- `promptCapabilities.image`: takes images.
- `mcpCapabilities.http`: takes MCP servers over HTTP. Orbit's own tools need it. Every agent takes stdio ones.
- `sessionCapabilities.systemPrompt`: takes instructions as a system prompt. Without it, they go in front of the first prompt.
- `sessionCapabilities.resume`: can resume a session with `session/resume`.
- `loadSession`: can resume one with `session/load`, which Orbit uses only without `session/resume`. With neither, a restart starts a fresh session.

Model, effort and mode must be config options. ACP's older `modes` aren't used, so an agent whose guard needs a mode, and that has only those, fails to start. The model is the option with the ID or category `model`, and the mode the one with `mode`. Effort is the option in the category `thought_level`, or else the one with the ID `effort`, `reasoning_effort` or `thought_level`.

Budgets need the agent's token counts. Orbit asks for a `token_usage` update for each model call, and also reads `usage` on a prompt's reply. Check in a live log that each turn has one `tokens` line, and that it isn't a running total.

Test it with one of two fake agents in `test/fixtures/`. `fake-agent.ts` is like the packaged adapters: it takes a system prompt, resumes and sends `token_usage`. `fake-agent-v1.ts` is like `agy`: it has none of those unless a test asks, and sends `usage` on its reply.

## Live headless test

1. [Make a test repo](development.md#make-a-test-repo) with its `origin` on GitHub. Only inside an Orbit task does a local `origin` work, with `bun run scaffold --new $TMPDIR/t`.
2. Name the agent in a stage of the test repo's `.orbit/workflow.yaml`, with `agent: <name>`.
3. Run `orbit serve` in it and drive it with `orbit say`, `status` and `wait` (see [Headless](guide/headless.md)).
4. Read `.orbit/state/log.jsonl` for the session, its permission decisions and the verdict.
5. Write what you found, and what you skipped, in `docs/findings.md`.
