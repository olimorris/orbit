# The TUI

Orbit is one screen with three tabs, in your terminal's colours. `tab` goes round them, or click one.

| Tab | What you see |
| --- | --- |
| Chat | Your conversation with the [orchestrator](chat.md) |
| Tasks | One [task's thread](tasks-and-threads.md): its spec, stages, reviews and what it needs from you |
| Orbit | The whole run at a glance, as [rings](#the-orbit) |

The same marks mean the same thing everywhere: `◆` needs you, `■` is blocked, a spinner is running, `◌` is queued, `✓` is done and `✗` is dropped or failed.

`?` lists the keys for the screen you're on. [Keys](keys.md) has them all.

In the chat and in threads:

- Drag over text to select it. It's copied when you let go.
- Click a PR's number, such as `#441`, to open it in your browser.
- Scroll up in the chat or a thread and it stays put. Scroll back to the bottom and it follows new output again.

## Starting Orbit

Your chat, tasks and threads are on screen first. Orbit restores your tasks and starts the orchestrator behind them, and says so only when that's slow:

- `⠋ starting claude`, on the line above the input: the orchestrator isn't ready yet. You can send a message now. It goes by itself once the orchestrator is ready.
- `⠋ restoring tasks`, in the header: Orbit is picking up where your tasks were. A task's question or approval can take a moment to appear. What you do to a task meanwhile, such as an approval, takes effect once they're back. So do `/reload` and `/restart`.

You can quit at any point.

## Header and narrow terminals

The header shows how many tasks need you (`Tasks ◆ 2`) and the run's tokens against `budget.totalTokens` (`1.2M / 5M tokens`). A state that stops work shows beside the tokens:

| Header | What to do |
| --- | --- |
| `■ halted` | `/halt` again lifts it |
| `■ budget spent` | Raise `budget.totalTokens`, or run `orbit budget reset` |
| `⠋ reloading` | Wait. It takes seconds |
| `⠋ restoring tasks` | Wait. See [Starting Orbit](#starting-orbit) |
| `◆ supervisor out of date` | `/restart`. See [Reload](updating.md#reload) |

In a narrow terminal the tokens go first, then these shorten to `■ spent` and `◆ restart`.

Orbit needs at least 60 columns and 16 rows. In a smaller terminal it keeps running and says to make it larger.

## The task list beside the chat

The list groups every task under Needs you, Running, Queued and Done. While a [helper](chat.md#helpers) is running, it's under Helpers, below Needs you. Click a task to open its thread. `ctrl+g` or a click on the Done heading shows the done ones.

`ctrl+r` shows or hides the list, and so does a click on `◧` in the header.

| Terminal width | The list |
| --- | --- |
| 126 columns and up | Shown until you hide it |
| 96 to 125 | Hidden until you show it. `◧` is in the header |
| Under 96 | Never beside the chat |

Orbit remembers your choice for each repo, one for wide terminals and one for small.

With the list hidden, the Tasks tab opens on it at full width. `enter` opens a thread, and `esc` goes back to the list.

At merge, a task's last line shows how its PR's GitHub checks are going:

| Line | Meaning |
| --- | --- |
| `merge · ✓` | They all passed |
| `merge · ✗` | At least one failed. Others may still be running |
| `merge · 3/5` | None has failed, and 3 of the 5 have passed so far |
| `merge` | GitHub lists no checks for the newest commit, or Orbit couldn't read them |

## The orbit

The Orbit tab draws a ring for each stage of the repo's lifecycle, from the first in the centre to merge on the outside. With `lifecycles:` it's the default one, plus a ring for any other kind of stage a live task has.

Each waiting or running task sits on its stage's ring, with its mark and ID. The further it is clockwise from the top, the longer it has been on its step. A task that finishes drifts off the outside. Queued tasks aren't drawn.

- `h`/`j`/`k`/`l`, or `up`/`down`, move between tasks. A card at the bottom shows the selected one's stage, step, time and what it needs from you.
- `enter` opens its thread, `o` its newest reviews and `c` its cost.
- `i` types to the orchestrator, never to the selected task. The reply shows in Chat. `esc` goes back to the rings, and again to Chat.

`l` opens this tab from Tasks. In a repo with `lifecycles:`, the bottom line names the ones Orbit has loaded, the default first. In a small terminal the tab asks you to make it larger.

## Notifications

Each time something new starts waiting on you, Orbit sends one terminal notification, such as `T3 needs you: approve the spec`. That covers:

- a spec or stage to approve
- a blocked task
- reviewers who still want changes, or checks that still fail
- a held PR
- a question in a thread, or a plan question in the chat
- a task waiting for a [usage limit](agents.md#usage-limits)
- edits of yours [left in a git stash](merging.md#your-local-branch-after-a-merge)

A message that stays open sends nothing more. Neither does what was already waiting when Orbit starts or reloads, or a task that finishes or merges. `orbit serve` never notifies.

iTerm2, Ghostty, kitty and WezTerm show them (OSC 9 and OSC 777). Orbit rings the terminal bell too, for terminals that show neither. To turn them off, set `tui.notify` in your personal `config.json`, then `/reload`:

```json
{ "tui": { "notify": false } }
```

Orbit also tells your terminal whether it's working, idle or waiting on you (OSC 7501). A terminal that shows a program's status, such as Rex, puts it in the tab. `tui.notify` doesn't change this.

## Icons

`tui.icons` in your personal `config.json` swaps the TUI's icons. Set only the ones you want to change:

```json
{ "tui": { "icons": { "link": "→", "needsYou": "🔔" } } }
```

| Name | Default | Shows |
| --- | --- | --- |
| `link` | `↗` | A link a click opens |
| `needsYou` | `◆` | Needs you |
| `blocked` | `■` | Blocked |
| `working` | `▸` | Working, still |
| `queued` | `◌` | Queued |
| `done` | `✓` | Merged, done, passed |
| `dropped` | `✗` | Dropped, failed |

Each is text one or two cells wide, such as an emoji. A Nerd Font icon counts as one cell, even in a font that draws it wider.

An unknown name or a value that doesn't fit is skipped, and the chat and `orbit doctor` say why. A change shows after `/reload` or a restart. The repo's `.orbit/config.json` is never read for it. Try yours with `orbit --demo`.

## Your editor

`E` in a thread [opens the task's files](tasks-and-threads.md#opening-the-files-in-your-editor) in your editor. `editor` in your personal `config.json` says which. Without it, Orbit uses `$EDITOR`.

```json
{ "editor": "tmux split-window -h nvim" }
```

- **Arguments.** Text is split at its spaces. For an argument with a space in it, write a list: `["nvim", "--cmd", "set number"]`. No shell runs it, so quotes, `~` and variables aren't expanded.
- **Who gets the screen.** The first word decides. VS Code and its forks (Cursor, Windsurf, VSCodium and others), Zed, Sublime Text, TextMate and `tmux` run beside Orbit. Anything else takes over the screen until you quit it.
- **What it's given.** The editor named anywhere in the command decides, so Neovim in a `tmux` split still opens read-only with its quickfix list. An editor Orbit doesn't know gets the file paths and no line number.

A change counts at once. A value that isn't a command is skipped, and the chat and `orbit doctor` say so. The repo's `.orbit/config.json` is never read for it.

## More syntax colours

Diffs in a [walkthrough](tasks-and-threads.md#walkthrough-of-a-waiting-pr) and [code in a message](chat.md#code-in-a-message) have syntax colours for TypeScript, TSX, JavaScript, Markdown and Zig. `tui.downloadParsers` in your personal `config.json` adds Bash, C, CSS, Go, HTML, Java, JSON, Lua, Python, Ruby, Rust and YAML:

```json
{ "tui": { "downloadParsers": true } }
```

It's off by default, and only `true` turns it on. A change shows after `/reload` or a restart. The repo's `.orbit/config.json` is never read for it.

- Orbit downloads a language's parser the first time you see code in it. The code shows at once, and its colours appear when the parser is ready.
- Parsers come from each grammar's own GitHub repo, at a version and checksum fixed in Orbit's code. A file that doesn't match is never used. You can't add a language or a URL.
- They stay in `~/.config/orbit/_assets/`. If you keep `~/.config` in git, ignore `orbit/_assets/`.
- If a download fails, the code stays without colours. The error is in `.orbit/state/log.jsonl`, and Orbit tries again after its next start or `/reload`.
