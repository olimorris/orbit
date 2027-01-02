---
date: 2026-12-08
topics: ["supervisor"]
paths: ["src/supervisor/**", "src/reload.ts", "src/cli.ts", "src/acp/session.ts", "src/tasks/live.ts", "src/tasks/reload.ts", "src/runtime.ts", "src/orchestrator/**"]
amends: [2, 12, 13, 15, 18]
amended_by: [36, 66, 78]
---
# Keep agents in a supervisor across a reload

## Status

Reconnecting mid-turn is checked live with Claude, in a throwaway spike that's now only in git history. The Codex mid-turn kill wasn't checked, because the API key was out of quota. The build tasks must check it before relying on it.

## Context

A reload restarts the whole Orbit process (`src/reload.ts`, exit 75). Every ACP agent is a child on stdio pipes (`src/acp/session.ts`), so it dies too. So a reload first waits for every running turn to end, which can take many minutes, and nothing new starts meanwhile. A message you send while it waits is refused.

A pipe can't be handed to a new process through Bun. So the process that holds the pipes has to be one that doesn't reload.

## Decision

Orbit splits into a small **supervisor** and a **reloadable part**. You start the supervisor. It runs the reloadable part as its child, with your terminal, and starts a new one on exit code 75. The two talk over a local socket. A reload no longer waits for agent turns.

### Where the line falls

The supervisor holds what must not die, and decides nothing about tasks.

| Side | Modules |
| --- | --- |
| Supervisor | a new `src/supervisor/` (process loop, socket, buffer, MCP HTTP listener), `src/acp/session.ts`, `src/guard/commands.ts` (permission answers use it), the relaunch loop now in `src/reload.ts` |
| Reloadable | `src/runtime.ts`, `src/tasks/`, `src/tui/`, `src/merge/`, `src/mcp/server.ts` (tools and JSON-RPC, without `Bun.serve`), `src/config/`, `src/knowledge.ts`, `src/hooks.ts`, `src/commands/`, `src/acp/limits.ts`, `src/guard/owned.ts`, the reload note in `src/reload.ts` |
| Both | `src/log.ts` (both append to `log.jsonl`), `src/halt/state.ts`, the wire types |

The reloadable part imports only types from `src/acp/session.ts`. It gets an `AgentSession` that forwards over the socket, so the engine's `StartAgent` seam stays as it is.

The supervisor also takes over `orbit.pid`, so `orbit reset` still refuses during a reload. `orbit serve`'s own socket stays in the reloadable part: its commands fail for the seconds a reload takes, as today.

The supervisor watches the halt flag only while no client is connected, and stops every session if it appears.

### The wire protocol

**Transport.** A unix socket in a new `0700` folder under `/tmp`, made at each start. The child gets its path in `ORBIT_SUPERVISOR`. A short path avoids macOS's limit of about 104 characters, and a fresh one can't be stale.

**Framing.** One JSON object per line, in UTF-8. Both ends must queue what `write` doesn't take and send it on `drain`.

**Client to supervisor.** A request carries `req`, and its answer repeats it.

| Kind | What it does |
| --- | --- |
| `hello` | first message, with the protocol number |
| `ready` | state is restored, so held MCP calls can be delivered |
| `ack` | every message up to `seq` is applied and saved |
| `session.start` | `SessionOptions` without `onEvent`, plus `meta`: task, role, label and the stage grant |
| `session.meta` | replaces a session's `meta` |
| `session.prompt` | text, images, command flag and a turn ID |
| `session.cancel`, `session.close` | as on `AgentSession` |
| `mcp.open`, `mcp.close` | opens or revokes an MCP path |
| `mcp.reply` | the answer to an `mcp.call` |
| `reloading` | deliver no more MCP calls to me |
| `stop` | close every session and exit |

**Supervisor to client.**

| Kind | What it says |
| --- | --- |
| `welcome` | the protocol number, MCP base URL, changed supervisor files, and every session with its `meta`, running turn and facts such as `images` and `commands` |
| `refused` | why this client can't connect |
| `ok`, `failed` | the answer to a request |
| `event` | `seq`, session, turn and one `AgentEvent` |
| `turn.end` | `seq`, session, turn and its error, if any |
| `mcp.call` | an ID, the path and the JSON-RPC message |

**Catching up.** Every `event` and `turn.end` has a rising `seq`. The supervisor keeps each one until it's acked. It also keeps the whole of each running turn, and each finished turn until its end is acked. After `welcome` it sends these in order, then goes live. A message the old client had acked is marked `seen`: the new client uses it to rebuild the turn's text and tool feed, and doesn't count its tokens or save it again. Delivery is at least once.

While no client is connected, text chunks are joined. If a session's buffer passes 10 MB, its oldest text and tool updates are dropped and replaced by one `gap` marker. `turn.end` and `tokens` are never dropped.

**Two clients.** One at a time. A second `hello` gets `refused` and is closed. The first keeps working. The supervisor starts a new child only after the old one has exited, so a reload never overlaps.

### MCP calls while the reloadable part is down

The supervisor owns the HTTP listener and forwards each request as `mcp.call`. It never reads a tool's arguments.

- **A call that arrives while it's down is held.** It's delivered after `ready`.
- **A held call times out after 45 seconds.** The agent gets a tool result with `isError`: "Orbit is reloading. Nothing happened. Call this again." This is meant to land before an agent's own tool timeout (Codex documents 60 seconds). Neither agent's timeout is checked live.
- **A call already delivered is finished first.** On a planned reload the client sends `reloading`, answers what it has, then exits. Orbit's tools answer at once (0012), so this is quick.
- **A delivered call the client never answered fails at once.** The agent gets `isError`: "Orbit restarted during this call. It may or may not have happened. Check before you call it again." It's never delivered twice, since `create_task` twice makes two tasks.

`initialize` and `tools/list` are held the same way, and time out as a JSON-RPC error.

### Permission requests while the reloadable part is down

**Answered at once, by the supervisor.** `decidePermission` needs only the session's options and the request. No person and no engine state is involved. So no permission request is ever left open across a reload, and none has a timeout. A refusal is buffered as the `denied` event, like any other.

This is a step short of "the supervisor buffers permission requests": it buffers what was decided. If a person ever has to answer one, that needs a new decision.

### MCP URLs

The listener lives as long as the supervisor, so its port never changes. `/mcp`, `/knowledge` and every `/stage/<token>` an agent was given stay good. (Since [0066](0066-give-the-orchestrators-tools-a-link-only-its-session-has.md), `/mcp` is `/mcp/<token>`. It stays good for as long as the orchestrator's session does.)

The reloadable part still mints each token and holds its grant (task, role, context, whether it's waiting for a hand-in). It saves the grant in the session's `meta` and opens the path with `mcp.open`. After a reload it rebuilds `Stages` from `welcome`, then sends `ready`. So a held `submit_*` meets its grant. A path that was never opened, or was revoked, gets 404 as now.

### Rejoining a turn

The new engine must not start a step again while its agent is still on it. For each session in `welcome`, it matches `meta` to the task, takes over the session and its grant, and waits for the running turn instead of sending a prompt. A turn that ended while it was down is handled from the buffered `turn.end`. A session that matches no task is closed.

Anything the engine or runtime holds only in memory and needs to carry a step on is saved in files first (0002). That includes the worker's pending feedback, the fix-round and escalation state, and the orchestrator's queued messages and news.

The old part still finishes work of its own before it exits: git commands, checks, opening or merging a PR, hooks. (Since [0036](0036-stop-checks-on-a-reload.md), a reload stops checks instead of waiting for them.) Waiting on CI isn't waited for, as now. It prompts nothing new.

If the new part exits before `ready`, such as on a syntax error, the supervisor keeps the agents, prints the error and waits: Enter tries again, Ctrl+C quits. Any other exit that isn't 75 or 76 stops everything, as a quit does now.

### The earlier decisions

- **0015:** everything agent-specific is still in `src/acp/session.ts`, which now runs in the supervisor. The socket carries only `AgentSession` calls and `AgentEvent`s.
- **0014:** unchanged. Mode, model, effort and hooks are set when `session.ts` starts a session.
- **0013:** stage agents still hand in only through `submit_*`. The supervisor passes calls on and reads no result.
- **0012:** the reloadable part still wakes the orchestrator with a prompt. The supervisor never sends one of its own.

### Telling you to restart in full

At start, the supervisor hashes the files it runs: everything it imports from `src/`, plus `package.json` and `bun.lock`, which pin the adapters. On each `hello` it hashes them again and puts what changed in `welcome`.

- **Something changed:** the reload still happens, and the old supervisor carries on. The chat says in red: "Reloaded. The supervisor changed too (src/acp/session.ts). Quit and start Orbit again to use it." `orbit status` says the same, and the notice comes back on every reload until you do.
- **The protocol number differs:** the two can't talk. Orbit says why and exits with 76, and `bin/orbit` starts it again in full. Agents stop, and working tasks carry on from their step, as a reload does today.

## ADRs this changes

None is superseded.

- [0002](0002-keep-all-state-in-plain-files.md): the buffer and session list live in the supervisor's memory. They're only worth anything while its agents are alive, so they aren't state a restart needs.
- [0012](0012-wake-the-orchestrator-from-orbit.md): queued wake-ups are now saved, so a reload doesn't lose them.
- [0013](0013-stage-agents-submit-through-tools.md): a hand-in can be held or time out, and open tokens are known on both sides.
- [0015](superseded/0015-run-every-session-on-acp-v2.md): `src/acp/session.ts` runs in a different process from the engine.
- [0018](0018-run-your-commands-on-orbits-events.md): the reload it triggers no longer waits for agent turns. It still waits for hooks.

## Consequences

- Easier: a reload takes seconds, whatever the agents are doing. Sessions keep their context, so no step is paid for twice.
- Harder: a change to `src/acp/session.ts`, the command guard, an adapter or the supervisor needs a full restart. Those aren't rare.
- Harder: the engine must be able to join a step part way through, not only start one. This is most of the work.
- Harder: there's a second process and a protocol to keep compatible.
- If the supervisor dies, so do its agents: both adapters exit when their stdin closes.
- Ctrl+C while the reloadable part is down quits Orbit, agents included.

## Build tasks

In order. Tasks 1 to 6 add code that nothing uses yet, or keep today's behaviour. Task 7 switches over.

The mid-turn kill was checked with a throwaway spike, now only in git history. For Codex it's still unchecked. Check it with a key that has quota before relying on the design for Codex.

1. **Wire protocol:** message types, framing with `drain`, and the protocol number. `src/supervisor/wire.ts`, `test/wire.test.ts`
2. **Supervisor sessions:** hold sessions, answer permissions, buffer, replay, refuse a second client, with fake agents. `src/supervisor/sessions.ts`, `test/supervisor.test.ts`
3. **Supervisor MCP:** the HTTP listener, open paths, holding and failing calls, with `server.ts` handling a message by path. `src/supervisor/mcp.ts`, `src/mcp/server.ts`, `test/mcp.test.ts`, `test/supervisor-mcp.test.ts`
4. **Client:** `StartAgent` over the socket, and grants that save to and restore from `meta`. `src/supervisor/client.ts`, `src/tasks/results/stage-tools.ts`, `test/supervisor-client.test.ts`
5. **Engine rejoins:** save in-memory step state, take over live sessions, join a running turn. `src/tasks/`, `test/engine-*.test.ts`, `test/queue-*.test.ts`
6. **Runtime rejoins:** take over the orchestrator, save its queued messages and news, restore the running turn in the chat. `src/runtime.ts`, `src/tui/model.ts`, `test/runtime.test.ts`
7. **Switch over:** the supervisor loop, reload without draining turns, failed-start retry, exit 76, SPEC and glossary. `src/supervisor/main.ts`, `src/cli.ts`, `src/reload.ts`, `src/tui/run.tsx`, `src/commands/`, `bin/orbit`, `docs/SPEC.md`, `docs/GLOSSARY.md`, `test/serve.test.ts`
8. **Restart notice and live check:** hash the supervisor's files, show the notice, then a headless run with Claude and Codex in different roles, reloading mid-turn. `src/supervisor/`, `src/runtime.ts`, `docs/findings.md`
