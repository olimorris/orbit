# Headless

Run Ratchet with no TUI, so a script or an agent can drive it. Start `ratchet serve`, then use the other commands from the same repo. Each returns plain text. Every command but `serve` takes `--json` for JSON.

| Command | What it does |
| --- | --- |
| `ratchet serve` | Run Ratchet with no screen |
| `ratchet say "<text>"` | Chat with the orchestrator, wait for its turn to end and print its reply |
| `ratchet status` | List every task and every message waiting on you, with its choices |
| `ratchet thread <task> [--since <iso>]` | Print a task's thread |
| `ratchet chat [--since <iso>]` | Print the chat |
| `ratchet decide <message-id> <choice>` | Answer a message, like pressing its key |
| `ratchet reply <task> "<text>"` | Reply in a task's thread |
| `ratchet lifecycle <task> <name>` | Give a task at spec another of the repo's lifecycles. Its spec is drafted again |
| `ratchet wait [--timeout <seconds>]` | Wait until something needs you or the run settles |
| `ratchet stop` | Stop `ratchet serve` |
| `ratchet reload` | Start `ratchet serve` again on the code on disk. Agents keep working |
| `ratchet restart [--cancel]` | Start Ratchet again in full, supervisor included, once every running agent turn has ended. Nothing new starts meanwhile. `--cancel` ends the wait, and with none waiting says so. A second `restart` while it waits changes nothing. `serve` exits with 76, so `bin/ratchet serve` starts it again |

- `serve` listens on `.ratchet/state/ratchet.sock` and writes `.ratchet/state/serve.json`. It clears a stale socket and refuses to start while another serve in the repo is alive. It prints one line, then stays quiet: read `.ratchet/state/log.jsonl`. `stop`, SIGINT or SIGTERM stop it cleanly.
- A `decide` choice is the key's label (approve, reject, retry, drop, open PR anyway, stop, run checks again, merge, leave it), or `a`, `r` or `e`. `approve` and `reject` stand for `a` and `r` on any message. `run checks again` and `e` work only on a message that offers them.
- `reply` goes to the spec agent in the spec stage. At `autonomy: hands-on` and a build stage, it goes to the task's worker instead, unless the orchestrator has a question open on the task. The worker's answer shows in `ratchet thread`. Otherwise it goes to the orchestrator, and its answer is printed. The message stays waiting, so answer it with `decide`. A question from the orchestrator is the exception: your reply answers it, and `decide` refuses it.
- `lifecycle` works only in a repo with `lifecycles:`, and only until the task's spec passes. After that, a different lifecycle means a new task.
- `wait` returns when a message needs you, or when every task is done, dropped or blocked with nothing running and the orchestrator idle. A message you've replied to doesn't count as needing you, but the run isn't settled until you answer it. It prints why, then the same as `status`.
- `say`, `reply` and `wait` take `--timeout <seconds>`, 600 by default.

Exit codes:

| Code | When |
| --- | --- |
| 0 | The command worked. For `wait`, something needs you or the run settled |
| 1 | The command failed |
| 2 | `say`, `reply` or `wait` timed out |

With no serve running, every command in this table but `serve` exits 1 with `No ratchet serve running in this repo. Start one with: ratchet serve`.
