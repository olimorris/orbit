# Headless

Run Orbit with no TUI, so a script or an agent can drive it. Start `orbit serve` and leave it running. Then use the other commands from the same repo:

```sh
orbit say "Add a --json flag to the list command"
orbit wait --timeout 3600            # returns when something needs you
orbit status                         # what's waiting, with its ID and choices
orbit decide <message-id> approve
```

Each prints plain text. Every command but `serve` takes `--json` for JSON.

| Command | What it does |
| --- | --- |
| `orbit serve` | Run Orbit with no screen |
| `orbit say "<text>"` | Chat with the orchestrator, wait for its turn to end and print its reply |
| `orbit status` | List every task and every message waiting on you, with its choices |
| `orbit thread <task> [--since <iso>]` | Print a task's thread. `--since` takes a time like `2026-01-31T09:00:00Z` |
| `orbit chat [--since <iso>]` | Print the chat |
| `orbit decide <message-id> <choice>` | Answer a message, like pressing its key |
| `orbit reply <task> "<text>"` | Reply in a task's thread |
| `orbit lifecycle <task> <name>` | Give a task another of the repo's `lifecycles:`, until its spec passes. Its spec is drafted again |
| `orbit wait [--timeout <seconds>]` | Wait until something needs you or the run settles, then print why and the status |
| `orbit stop` | Stop `orbit serve` |
| `orbit reload` | Start `orbit serve` again on the code on disk. Agents keep working |
| `orbit restart [--cancel]` | Start `orbit serve` again in full, once every running agent turn has ended. Nothing new starts meanwhile. `--cancel` ends the wait |

`say`, `reply` and `wait` take `--timeout <seconds>`, 600 by default.

| Exit code | When |
| --- | --- |
| 0 | The command worked. For `wait`, something needs you or the run settled. For `say` and `reply`, also when a [restart](#during-a-restart) holds the message |
| 1 | The command failed, or no `orbit serve` is running in the repo |
| 2 | `say`, `reply` or `wait` timed out. The work carries on |

## Serve

`serve` prints one line, then stays quiet. Read `.orbit/state/log.jsonl` to see what it's doing. Only one runs per repo. `orbit stop`, SIGINT (Ctrl-C) or SIGTERM stops it cleanly.

## Say

`orbit say "/setup"` works as [`/setup`](getting-started.md#plan-the-config) does in the chat. `orbit chat` has its questions and each file's diff. Answer with `orbit say`, such as `orbit say "yes"`. That goes for any plan question, such as one about [a task's model](tasks-and-threads.md#ask-in-the-chat).

`orbit say "/run weak-tests"` runs a [saved prompt](chat.md#saved-prompts), as `/run` does in the chat. It prints the orchestrator's first reply, usually that a helper has started. Then `orbit wait` returns when something needs you or the run settles. If the saved prompt can't be run, `orbit chat` says why.

A saved prompt with a [set time](chat.md#run-one-at-a-set-time) starts by itself while `orbit serve` is running. Set the time with `orbit say`, such as `orbit say "run weak-tests every Monday at 9am"`, then `orbit say "yes"`. `orbit chat` shows each start and what came of it.

A saved prompt can also [run after a number of merged PRs](chat.md#run-one-after-merged-prs) while `orbit serve` is running. Ask for it with `orbit say`, as you would in the chat, then answer its question. `orbit chat` shows when a run starts.

`orbit say` is for you. An agent that Orbit runs is refused it, whatever it says, except in a test repo inside its own temp folder.

The TUI's other Orbit commands don't work here.

## Decide

A choice is the label `orbit status` shows: `approve`, `reject`, `retry`, `drop`, `open PR anyway`, `stop`, `run checks again`, `merge`, `leave it`, `review again`, `dismiss`, `yes` or `no`.

The keys work too. On any message, `a` or `approve` picks the first choice and `r` or `reject` the second. `e` picks the third where there is one: `run checks again`, or `review again` on a PR held because its reviews ran out. A warning about edits left in a git stash has only `dismiss`.

`yes` and `no` answer Orbit's question about [turning the sandbox off](agents.md#turn-it-off-for-a-repo). Only you can: an agent's `orbit decide` on it is refused.

A question from the orchestrator has no choices, so `decide` refuses it. Use `reply`.

## Reply

Your reply goes to the same agent [as in the TUI](tasks-and-threads.md#replying-in-words). What you get back depends on which:

- **The spec agent** revises the spec and posts a new message.
- **A worker's** answer shows in `orbit thread`.
- **The orchestrator's** answer is printed.

A reply answers a question. Any other message stays waiting until you `decide` it.

## During a restart

While `orbit restart` waits for running turns, the orchestrator starts on nothing new. `say`, and a `reply` that goes to the orchestrator, return at once and say so. The orchestrator gets the message once Orbit is back, or straight after `orbit restart --cancel`. Read its answer then with `orbit chat`, or `orbit thread <task>` for a reply.

A command that was already waiting for its answer returns the same way, unless the orchestrator has started on it. Then it prints the answer as usual.

With `--json`, a held message has `"reply": null, "held": true`.

## Wait

The run has settled when every task is done, dropped or blocked, nothing is waiting for you, no helper is running and the orchestrator is idle.

A message you've replied to doesn't make `wait` return, but the run isn't settled until you answer it. Some messages [don't interrupt you](autonomy.md#what-interrupts-you) while other work runs, so `wait` doesn't return for them yet.
