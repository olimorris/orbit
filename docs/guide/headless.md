# Headless

Run Orbit with no TUI, so a script or an agent can drive it. Start `orbit serve`, then use the other commands from the same repo. Each returns plain text. Every command but `serve` takes `--json` for JSON.

| Command | What it does |
| --- | --- |
| `orbit serve` | Run Orbit with no screen |
| `orbit say "<text>"` | Chat with the orchestrator, wait for its turn to end and print its reply |
| `orbit status` | List every task and every message waiting on you, with its choices |
| `orbit thread <task> [--since <iso>]` | Print a task's thread |
| `orbit chat [--since <iso>]` | Print the chat |
| `orbit decide <message-id> <choice>` | Answer a message, like pressing its key |
| `orbit reply <task> "<text>"` | Reply in a task's thread |
| `orbit lifecycle <task> <name>` | Give a task at spec another of the repo's lifecycles. Its spec is drafted again |
| `orbit wait [--timeout <seconds>]` | Wait until something needs you or the run settles |
| `orbit stop` | Stop `orbit serve` |
| `orbit reload` | Start `orbit serve` again on the code on disk. Agents keep working |
| `orbit restart [--cancel]` | Start Orbit again in full, supervisor included, once every running agent turn has ended. Nothing new starts meanwhile. `--cancel` ends the wait, and with none waiting says so. A second `restart` while it waits changes nothing. `serve` exits with 76, so `bin/orbit serve` starts it again |

- `serve` listens on `.orbit/state/orbit.sock` and writes `.orbit/state/serve.json`. It clears a stale socket and refuses to start while another serve in the repo is alive. It prints one line, then stays quiet: read `.orbit/state/log.jsonl`. `stop`, SIGINT or SIGTERM stop it cleanly.
- `orbit say "/setup"` works as [`/setup`](getting-started.md#plan-the-config) does in the chat. It prints the orchestrator's reply. Its questions, and each file's diff, are in `orbit chat`: answer them with `orbit say`, such as `orbit say "yes"`. The TUI's other Orbit commands don't work through `say`.
- A `decide` choice is the key's label (approve, reject, retry, drop, open PR anyway, stop, run checks again, merge, leave it, dismiss), or `a`, `r` or `e`. `approve` and `reject` stand for `a` and `r` on any message. A warning about edits left in a git stash offers only `dismiss` (or `a`). `run checks again` and `e` work only on a message that offers them.
- `reply` goes to the spec agent in the spec stage. At `autonomy: hands-on` and a build stage, it goes to the task's worker instead, unless the orchestrator has a question open on the task. The worker's answer shows in `orbit thread`. Otherwise it goes to the orchestrator, and its answer is printed. The message stays waiting, so answer it with `decide`. A question from the orchestrator is the exception: your reply answers it, and `decide` refuses it.
- `lifecycle` works only in a repo with `lifecycles:`, and only until the task's spec passes. After that, a different lifecycle means a new task.
- `wait` returns when a message needs you, or when every task is done, dropped or blocked with nothing running, helpers included, and the orchestrator idle. A message you've replied to doesn't count as needing you, but the run isn't settled until you answer it. It prints why, then the same as `status`.
- `say`, `reply` and `wait` take `--timeout <seconds>`, 600 by default.

Exit codes:

| Code | When |
| --- | --- |
| 0 | The command worked. For `wait`, something needs you or the run settled |
| 1 | The command failed |
| 2 | `say`, `reply` or `wait` timed out |

With no serve running, every command in this table but `serve` exits 1 with `No orbit serve running in this repo. Start one with: orbit serve`.
