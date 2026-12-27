# Updating

## Upgrade

In your clone of Orbit:

```sh
git pull
bun install
```

The `orbit` command runs the code in the clone, so there's nothing to link again. If Orbit is open, type `/restart` in the chat to run the new version. It waits for running agent turns to end first. `orbit --version` prints the commit you're on.

Orbit tells you when it's [behind origin](#behind-origin). It never pulls for you.

## Reload

`orbit` and `orbit serve` start a small supervisor. It holds the agents, and runs the rest of Orbit as its child.

`/reload` and `orbit reload` replace only that child, so a reload takes seconds. It doesn't wait for agent turns. Agents keep running with their context, and the new Orbit picks up their turns. It doesn't wait for checks either. Orbit stops any check that's running or in line, and the new Orbit runs it again from the start. A worker keeps its session and its hand-in, so it isn't asked to build again. A reload does wait for the rest of Orbit's work in hand: git commands, opening or merging a PR, and hooks. `orbit serve`'s commands fail for the moment it's down.

When a merge changes Orbit's own code, it reloads by itself, but only once the input is empty and you've left it alone for about 10 seconds. Any edit, send or clear starts the 10 seconds again. The chat says `Orbit will reload on new code once you've left the input empty for 10 seconds.` once while it waits. `/reload` always goes at once. Any reload keeps your unsent message: the new Orbit puts it back in the input with the cursor where it was, and its `[Image N]` and `[Pasted Text #N]` placeholders still send their images and text. The draft is kept in `.orbit/state/draft.json` only across the reload and removed once read, so a full restart starts with an empty input.

The chat stays across a reload. A full restart, such as quitting and starting Orbit again, starts with an empty chat.

The orchestrator's session keeps the prompt and Orbit tools it started with. When a reload changes either, the chat says so and points to `/new`, which starts a fresh conversation. Orbit never starts one for this by itself.

If the new code fails to start, say on a syntax error, your agents stay alive and the error is printed. Press Enter to try again, or Ctrl+C to quit, which stops the agents too. `orbit serve` with no terminal tries again every 5 seconds. `orbit halt` stops the agents even then.

A change to the supervisor's own code takes effect only after a full restart: run `/restart`. After a reload, the chat says in red which supervisor files changed, and `orbit status` names them too. When the new code can't talk to the old supervisor at all, Orbit says why and starts again in full. Run as `bun src/cli.ts`, it asks you to start it yourself.

`/restart` and `orbit restart` start Orbit again in full, the supervisor included, in the same terminal. From then on nothing new starts: no task, no stage session, no prompt to any agent, the orchestrator included. Turns already running finish, and a turn that ends still hands in. The chat says one line, such as `Restarting once 2 agents finish their turns.`, then `Restarting.` once every turn has ended. With no turn running it restarts at once. Asking again while it waits changes nothing and adds no line. `/restart cancel` ends the wait: the chat says so, and work carries on as before, including a task that stopped at its next prompt. While it waits, a message to the orchestrator is refused with a notice, and `/reload` is refused. Your unsent input comes back after the restart, as after a reload, and working tasks carry on from their step. The chat starts empty, because the orchestrator gets a new session. Through `bin/orbit` Orbit starts again by itself. Run as `bun src/cli.ts`, it asks you to start it yourself.

## Behind origin

Old running code can look like a new bug, so Orbit checks at start and every 5 minutes, in the background, against origin's default branch. When the running Orbit is behind, it says so with the commit count: `Running Orbit is 3 commits behind origin/main. /reload to run the new code.` When your local default branch is behind `origin/<default>`, it says `Local main is 2 commits behind origin/main. Pull it.` The chat gets a notice when a check first finds it behind, not on every check. `orbit status` always shows the latest result, and `orbit status --json` has `orbitBehind` and `mainBehind` with `count` and `branch`. When both are up to date, or a check can't run (no origin, can't be reached, Orbit not a git checkout), nothing is shown. Orbit only reports: it never pulls or reloads for you.
