# The TUI

One screen shows the whole run, in your terminal's colours.

## The orbit

The third tab, Orbit, shows the whole run in the whole window below the header: one braille ring for each stage of the repo's lifecycle (the default one, with `lifecycles:`), from the centre out (spec first, merge last), with the stage's name at 12 o'clock in its kind's colour. A ring with no task on it is dimmer than one with tasks, so the busy rings stand out. When a waiting or running task's lifecycle has a kind of stage the default lacks, such as `review`, a ring named for that kind is added until no such task is left. There is no rail. `tab` cycles Chat, Tasks, Orbit, and `shift+tab` goes the other way. `l` jumps there from Tasks, and goes back to the tab you came from. A click on the tab opens it too.

Tasks opens on the task you were last on, so you can look at Chat or Orbit and come back. The first time, it opens on the task that has waited on you longest.

- The centre is `◉`. Queued tasks aren't drawn: the Tasks panel shows them.
- A task is its mark and ID on a ring of its stage's kind: a spinner frame (`⠋`) in the stage's colour for a running task, `◆` yellow, `■` red. Its place along the ring is how long it has been on its step, clockwise from 12 o'clock. It moves once a second and never laps.
- A working task trails a tail along its ring. A task waiting on you or blocked has none.
- A task that finishes drifts out past the outer ring for a few seconds, then disappears.
- `h`/`j`/`k`/`l` move to the nearest task on the rings in that direction. Queued tasks can't be selected here. The selected task sits on the band. A card at the bottom shows its ID and title, then its stage, step and time (`build · implement · 4m`), which start with the task's lifecycle in a repo with `lifecycles:` (`secure · build · 4m`), then, only for a `◆` or `■` task, what it needs from you in that colour. With no ask the card is two rows and the rings take the third. `enter` opens its thread in Tasks. The line under the card counts only tasks that need you and blocked tasks: `◆ 1 needs you · ■ 1 blocked`. With neither, it's empty. When it's short, the words go first, then the line is cut. In a repo with `lifecycles:`, the right end of that line names each one Orbit has loaded, the default first: `standard (default) · complex · secure`. They're cut with `…` to fit beside the counts. Add one to the config, `/reload`, and its name shows there. The header has no running or queued count.
- The input stays at the bottom, and what you send goes to the orchestrator, as in Chat. It never goes to the selected task. The reply shows in Chat. Keys start on the orbit: `i` or a click on the input types, and `esc` goes back to the orbit keys. `esc` on the orbit goes to Chat.
- `c` opens the selected task's cost view, in Tasks. `o` opens its thread at the newest round's reviews.
- When the terminal is too small for the rings, the tab says "Make the terminal larger to see the orbit". It never draws fewer rings.

On Chat, the cursor starts in the input, and is back there each time you come to the tab. A click on the rail, the history or a link never takes it away: only `esc` [leaves the input](chat.md#leaving-the-chat-input). Clicking a task in the rail opens its thread. Drag over text to select it, and it's copied when you let go. Once a task has a PR, its number follows the task's ID in the rail, in its thread's header and in Orbit's chat lines about it: `T259 (#441)`. Click `#441` to open the PR in your browser. A chat line about several tasks shows only their IDs. Any other GitHub PR link in those lines shows as `↗ #113`, and a click on the number opens it.

At merge, the task's last line in the rail ends in how the PR's GitHub checks are going. It updates by itself, whether Orbit is merging the PR or it waits for you:

- `merge · ✓`: they all passed.
- `merge · ✗`: at least one failed. Others may still be running.
- `merge · 3/5`: none has failed, and 3 of the 5 have passed so far.
- `merge` alone: GitHub lists no checks, or Orbit couldn't read them. They also go when Orbit pushes a new commit, until GitHub has checks for it.

`up` on the input's first line brings back the prompt you sent before, and again goes further back. `down` on its last line comes forward, and past the newest it puts back what you were typing. A recalled `/` command doesn't open the list until you edit it. Every line you send from the chat is kept as typed in `.orbit/state/prompts.jsonl`, `!` and `/` commands too, with `/mcp`'s arguments. A pasted image or long text is kept only as its placeholder. `orbit reset` leaves the file alone.

## Header and narrow terminals

On Chat and Tasks, from 96 to 125 columns, the header's right end starts with `◧`: click it to show or hide the task list. The header's right end shows the run's tokens against the run budget (`1.2M / 5M tokens`, or the tokens alone with no budget) and `? keys`. The header has no running or queued count, and neither has the input's rule: the rail's and the Tasks list's rows say what's running. A state that stops work sits before the tokens: `■ halted`, `■ budget spent`, `⠋ reloading` or `◆ supervisor out of date`, as in `◆ supervisor out of date · 1.2M tokens`. When the line is short, it drops the tokens first, then the stopping state goes short (`■ spent`, `◆ restart`), then it shows nothing. The tabs (Chat, Tasks, Orbit), with the count of tasks that need you (`Tasks ◆ 2`), `◧` where it applies and `? keys` always show. The Orbit tab has no `◧`, and neither does any tab at other widths.

Orbit also tells your terminal whether it's working, idle or waiting on you, for terminals that show a program's status (OSC 7501). Rex shows it in its tab, for example.

## Notifications

Each time something new starts waiting on you, the TUI sends one terminal notification, such as `T3 needs you: approve the spec`. That covers a spec or stage to approve, a blocked task, a held PR, a reviewer finding you must decide, a question in a thread and a plan question (`Orbit needs you: a plan question`). A card that stays open sends nothing more. A new card after a task is sent back sends another. What is already waiting when Orbit starts or reloads sends nothing, and a task that finishes or merges sends nothing. Headless `orbit serve` never notifies.

It uses OSC 9 and OSC 777, which iTerm2, Ghostty, kitty and WezTerm show, plus a bell for terminals that support neither. Turn it off with `tui.notify` (see the configuration guide).

## The task list beside the chat

The task list beside the Chat and a thread is the rail. It's 36 columns wide. Until you choose, it shows from 126 columns, where the chat keeps at least 90 columns beside it, and is hidden below.

`ctrl+r` shows or hides it. From 96 to 125 columns, so does a click on `◧` in the header. It works from 96 columns, where the chat or thread keeps 60. On a phone in landscape you can see tasks beside the chat. Under 96 columns the input's rule says the terminal needs 96 columns to show tasks.

Orbit remembers your choice for each repo, across restarts and reloads. It keeps one choice for small screens (under 126 columns) and another for wide ones (126 and up), so changing one never changes the other. It's saved in `.orbit/state/rail.json`. The demo saves nothing.

With the rail hidden, the Tasks tab opens the task list at full width: `j`/`k` move, `enter` opens the task's thread full width, and `esc` goes back to the list. `esc` on the list goes back to the chat.

Under 60 columns or 16 rows the screen only says "Make the terminal at least 60 × 16". Orbit keeps running, and the view comes back as it was when the terminal grows.

Scroll up in the chat or a thread and it stays put. Scroll back to the bottom and it follows new output again.

## Icons

`tui.icons` in your personal `config.json` swaps the TUI's icons for ones that suit your taste and font. The team file is never read for it. Set only the ones you want to change:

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

Each is text one or two cells wide, such as an emoji. A Nerd Font icon counts as one cell, even in a font that draws it wider. An unknown name or a value that doesn't fit is skipped: the default is used, and the chat and `orbit doctor` say why. A change shows after `/reload` or a restart. `orbit --demo` uses your icons too.

## Your editor

`editor` in your personal `config.json` is the command `E` [opens a task's files](tasks-and-threads.md#opening-the-files-in-your-editor) with. The team file is never read for it. Without it, Orbit uses `$EDITOR`.

```json
{ "editor": "tmux split-window -h nvim" }
```

- **Arguments.** Text is split at its spaces, and so is `$EDITOR`. For an argument that has a space in it, write a list: `["nvim", "--cmd", "set number"]`. No shell runs it, so quotes, `~` and variables aren't expanded.
- **Who gets the screen.** The first word decides. VS Code and its forks (Cursor, Windsurf, VSCodium and others), Zed, Sublime Text, TextMate and `tmux` run beside Orbit. Anything else takes over the screen until you quit it.
- **What it's given.** The editor named anywhere in the command decides, so Neovim in a `tmux` split still opens read-only with its quickfix list. An editor Orbit doesn't know gets the file paths and no line number.

It's read each time you press the key, so a change counts at once. A value that isn't a command is skipped, and the chat and `orbit doctor` say so.

## More syntax colours

A [walkthrough's](tasks-and-threads.md#walkthrough-of-a-waiting-pr) diffs have syntax colours for TypeScript, TSX, JavaScript, Markdown and Zig. So does [fenced code in the chat](chat.md#code-in-a-message) and in a task's thread, when it names its language. `tui.downloadParsers` in your personal `config.json` adds Bash, C, CSS, Go, HTML, Java, JSON, Lua, Python, Ruby, Rust and YAML:

```json
{ "tui": { "downloadParsers": true } }
```

It's off by default, and Orbit then downloads no parsers. Any value but `true`, or a file that doesn't parse, leaves it off. The team file is never read for it. A change shows after `/reload` or a restart.

- The first diff or code block in one of these languages shows at once without syntax colours. Either can start the download. Orbit downloads that language's parser in the background, and the colours appear when it's ready.
- Parsers come from each grammar's own GitHub repo, at a version and checksum fixed in Orbit's code. A file that doesn't match its checksum is never used. You can't add a language or a URL.
- The files stay in `~/.config/orbit/_assets/`, so each version is downloaded once. If you keep `~/.config` in git, ignore `orbit/_assets/`.
- If a download fails, the diff or code block stays without syntax colours. The error is in `.orbit/state/log.jsonl`, and Orbit tries again after its next start or `/reload`.
