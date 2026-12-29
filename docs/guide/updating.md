# Updating

Type `/reload` in the chat after you change the config. Type `/restart` after you upgrade Orbit.

| | `/reload` | `/restart` |
| --- | --- | --- |
| Use it for | New config, or new Orbit code while agents are busy | An upgrade, or when Orbit asks for one |
| Running agents | Keep working | Finish their turns first |
| How long it takes | Seconds | Until the last turn ends |
| Your unsent message | Stays | Stays |

## Upgrade

```sh
bun install -g @olimorris/orbit@latest
```

Then type `/restart` if Orbit is open. `orbit --version` prints the version you're on.

If you [run Orbit from a clone](../development.md#run-from-source), run `git pull` and `bun install` there, then `/restart`. In a clone, `orbit --version` adds the commit.

## Reload

`/reload` starts Orbit again on the code and config on disk. The chat says `Reloading. Agents keep working.` and stays where it was. Any check that was running starts again from the beginning.

Some settings don't need it, such as budgets. See [When a change takes effect](configuration.md#when-a-change-takes-effect).

After a reload, the chat may ask for one more step:

- **`Reloaded. The supervisor changed too`**, in red, means part of Orbit is still on the old code. Type `/restart`.
- **`The orchestrator's prompt or tools changed`** means your conversation still has the old ones. Type `/new` when you're ready for a fresh one.

If the new code can't start, Orbit prints the error and your agents stay alive. Fix it and press `enter` to try again. `ctrl+c` quits, and stops the agents too.

## Restart

`/restart` starts all of Orbit again in the same terminal. It waits for running turns to end, and nothing new starts meanwhile. The chat says how many it's waiting for, such as `Restarting once 2 agents finish their turns. Nothing new starts.`

You can keep typing while it waits. What you send in the chat shows in grey above the input, and the orchestrator gets it once Orbit is back. It answers a reply in a task's thread then too.

Type `/restart cancel` to stop waiting and carry on. The orchestrator gets what you sent straight away.

Afterwards, tasks carry on from the stage they were at, and your conversation comes back. If the orchestrator can't pick it up again, the chat says so and it starts a fresh one.

With `orbit serve`, run `orbit reload` or `orbit restart` from the repo instead. See [Headless](headless.md).

## Behind origin

Orbit looks for new commits when it starts and every 5 minutes. It tells you once in the chat, and never pulls for you:

- **`Running Orbit is 3 commits behind origin/main. /reload to run the new code.`** This shows only when Orbit runs from a clone. [Upgrade](#upgrade) the clone first. A reload runs whatever is on disk.
- **`Local main is 2 commits behind origin/main. Pull it.`** This is the repo you're working in. New tasks start from origin, so they already have those commits.
