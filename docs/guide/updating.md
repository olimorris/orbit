# Updating

Type `/reload` in the chat after you edit a config file yourself. Type `/restart` after you upgrade Orbit.

A config change you say yes to in the chat needs neither: Orbit [reloads by itself](#after-a-config-change).

| | `/reload` | `/restart` |
| --- | --- | --- |
| Use it for | Config you edited yourself, or new Orbit code while agents are busy | An upgrade, or when Orbit asks for one |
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

`/reload` starts Orbit again on the code and config on disk. Your agents keep working. Any check that was running starts again from the beginning.

The screen stays as it was, with `reloading` in the header, for a second or two. Then Orbit carries on in the same tab, task and scroll position. A half-typed message is still there, with its pastes and images. An open menu, such as the key list, closes. Threads stay quiet or full as you left them, unless you've changed `tui.threads`.

You can keep typing. What you type during a reload shows once Orbit is back, in order. `ctrl+c` waits too, and does then what it always does.

Some settings don't need it, such as budgets. See [When a change takes effect](configuration.md#when-a-change-takes-effect).

### After a config change

When you say yes to a config change that needs a reload, Orbit reloads by itself. The chat names the tasks whose checks it waits for.

- It comes about 10 seconds after your yes. Say yes to another change in that time, or while it still waits, and one reload applies them all.
- A task's checks that have started run to the end. No others start until the reload is done. If your open Orbits [share a limit](configuration.md#one-limit-for-every-open-orbit), those checks still take turns with the other repos' checks, so the wait can be longer.
- It waits while you have unsent text or an editor open, and for 10 seconds after. Checks start as usual meanwhile.
- `/reload` goes at once instead, and stops running checks. `/restart` applies the change too.

### After any reload

The chat may ask for one more step:

- **`Reloaded. The supervisor changed too`**, in red, means part of Orbit is still on the old code. Type `/restart`.
- **`The orchestrator's prompt or tools changed`** means your conversation still has the old ones. Type `/new` when you're ready for a fresh one.

If the new code can't start, Orbit gives you your normal terminal back, prints the error there and keeps your agents alive. What you typed during the reload is dropped. Fix the code and press `enter` to try again. `ctrl+c` quits, and stops the agents too.

The first reload after an upgrade from an older Orbit can still flash the shell. `/restart` stops that.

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
