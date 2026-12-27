# Keys

## What each key does

These are the default keys. You can [change most of them](#changing-a-key) with `tui.keys`, and `?` then shows yours.

| Key | What it does |
| --- | --- |
| `tab` | Go round the tabs: Chat, Tasks, Orbit |
| `shift+tab` | Go round the tabs the other way: Chat, Orbit, Tasks. In the model picker it changes effort |
| `?` | Show the keys for the screen you're on, when the input is empty or keys don't type. In Tasks they're grouped by what you're doing. Any key closes the list |
| `a` | Approve, in Tasks. The message says what it approves, such as retry or merge |
| `r` | Reject, in Tasks, such as drop or leave it |
| `e` | Run checks again, in Tasks, on a message that offers it |
| `a`, `b`, `c`… | Answer the orchestrator's question with that option, in Tasks |
| `s` | Switch a task's lifecycle, in Tasks, while it's at spec. Only in a repo with `lifecycles:` |
| `i` / `enter` | Start a reply in Tasks. On Chat, [go back to typing](chat.md#leaving-the-chat-input) once you've left the input |
| `esc` | Close the `/` list, stop a reply, close the cost view or walkthrough, clear the mark on an item, go back to the chat from Tasks or Orbit, back to the orbit keys from its input, or on Chat [leave the input](chat.md#leaving-the-chat-input) |
| `j/k` or `up` / `down` | Move between tasks, in Tasks. While an item of the thread is marked, move between those |
| `j/k` | Scroll the chat a few lines, once you've [left its input](chat.md#leaving-the-chat-input) |
| `gg` / `G` | Jump to the top of the chat or to its latest message, once you've [left its input](chat.md#leaving-the-chat-input). New messages follow again at the bottom |
| `space` | In a task's thread, [mark the newest long item](tasks-and-threads.md#opening-a-long-item): a brief, spec, build summary or review. Press it again to open or close the marked one |
| `enter` / `space` | Open a task from the Tasks list |
| `d` | Show or fold done and dropped tasks, which start folded |
| `ctrl+d` / `ctrl+u` | Scroll the chat or the thread half a page. While you type in the chat's input, only when it's empty |
| `PgDn` / `PgUp` | Scroll the chat or the thread a full page, less one line in the chat while a plan question is open. In the chat, even with text in the input |
| `cmd+up` / `cmd+down` | Jump to the top or the bottom of the thread, or to the top or the latest message in the chat, even with text in the input. Only in a terminal that passes cmd through (see below) |
| `Home` / `End` | The same, for terminals that keep cmd+arrows. While you type in the chat's input, only when it's empty, otherwise they move the cursor. New messages follow again at the bottom |
| `f` | Switch threads between quiet and full. Quiet hides tool calls and the worker's progress lines |
| `c` | Show the open task's cost by stage |
| `l` | Open the Orbit tab: the whole run as rings around the orchestrator. In Tasks. On Orbit it goes back to the tab you came from |
| `x` | Expand or fold a long message in the dock, in Tasks |
| `w` | Open a held PR's walkthrough, in Tasks. `w` or `esc` goes back |
| `n` | [Comment on a line](tasks-and-threads.md#commenting-on-a-line), with a spec open in the thread, or in the walkthrough. `↑`/`↓` or `j`/`k` pick, `enter` writes the note, `esc` steps back |
| `E` | [Open a task's changed files](tasks-and-threads.md#opening-the-files-in-your-editor) in your editor. In a walkthrough, only the file you're on, at that line |
| `ctrl+r` | Show or hide the [task list beside the Chat or a thread](tui.md#the-task-list-beside-the-chat), from 96 columns. In Chat and Tasks, the input too |
| `ctrl+t` | Show or hide tool calls, which fold to one line. Works anywhere, the input too |
| `ctrl+o` | On the Chat tab, open the newest folded code block in full, in your message or the orchestrator's. While a [plan question](chat.md#long-blocks-in-a-plan-question) with long blocks is open, open those instead. Works with the input focused or not. Does nothing when no block is folded. In the view, `c` copies what it shows and `esc` closes it. A tall view scrolls with `↑/↓` or `j/k` |
| `ctrl+c` | Clear the input, pasted images and text too. When it's empty, press twice to quit |
| `ctrl+v` | Paste an image from the clipboard into the input |
| `enter` | Send, in an input |
| `shift+enter`, `alt+enter` or `ctrl+j` | Start a new line in an input |
| `!` | Run a shell command from the chat |
| `/` | List slash commands in the chat, or [the task's own](tasks-and-threads.md#task-commands) in its thread |
| `up` / `down` | Move through the `/` list |
| `tab` / `enter` | Complete or run the highlighted command, while the `/` list shows |
| `up` / `down` | Go through past prompts in the chat, from the input's first and last line |

**cmd+arrows.** Orbit turns on the kitty keyboard protocol, and a terminal that supports it and doesn't keep cmd+up and cmd+down for itself sends them as `super`. Terminals that keep them (Terminal.app, and others by default or by your own key bindings) never pass them on, so use `Home` and `End` there. See [findings](../findings.md) for what was checked.

## Changing a key

`tui.keys` in your personal `config.json` changes the TUI's keys by action name. The team file is never read for it. Set only the ones you want to change:

```json
{ "tui": { "keys": { "openWalkthrough": "s", "switchLifecycle": "w" } } }
```

`?` and every hint on screen then show your keys. The old key no longer does the job.

| Action | Default | Does | Works in |
| --- | --- | --- | --- |
| `nextTab` | `tab` | Next tab | Everywhere |
| `previousTab` | `shift+tab` | Previous tab | Everywhere |
| `toggleTools` | `ctrl+t` | Fold or show tool calls | Everywhere |
| `showKeys` | `?` | The key list | Everywhere but the reply input. In the Chat's or Orbit's input, only while it's empty |
| `pasteImage` | `ctrl+v` | Paste an image | Any input |
| `toggleTaskList` | `ctrl+r` | Show or hide the task list | Chat and Tasks, inputs too |
| `openCode` | `ctrl+o` | Open folded code | Chat, input too |
| `halfPageDown` | `ctrl+d` | Half a page down | Chat and its input, Orbit's input, a thread |
| `halfPageUp` | `ctrl+u` | Half a page up | The same |
| `pageDown` | `pagedown` | A page down | The same |
| `pageUp` | `pageup` | A page up | The same |
| `scrollToTop` | `home` | To the top | The same |
| `scrollToBottom` | `end` | To the bottom | The same |
| `scrollDown` | `j` | Scroll down a few lines | Chat, input left |
| `scrollUp` | `k` | Scroll up a few lines | Chat, input left |
| `jumpToTop` | `gg` | To the top | Chat, input left |
| `jumpToLatest` | `G` | To the latest message | Chat, input left |
| `startTyping` | `i` | Go to the input | Chat with its input left, Orbit |
| `nextTask` | `j` | Next task, or the next item while one is marked | A thread, the narrow task list |
| `previousTask` | `k` | Previous task, or the previous item while one is marked | A thread, the narrow task list |
| `openMarked` | `space` | Mark a long item, then open or close it | A thread |
| `toggleDone` | `d` | Show or fold done tasks | A thread, the task list |
| `openOrbit` | `l` | Open the Orbit tab | A thread, the task list |
| `toggleQuiet` | `f` | Quiet or full thread | A thread |
| `openWalkthrough` | `w` | Open the walkthrough | A thread |
| `openReview` | `o` | Go to the newest reviews of the selected task | Orbit |
| `openCost` | `c` | Tokens and models by stage | A thread, Orbit |
| `commentOnLine` | `n` | Comment on a line | A thread |
| `expandDock` | `x` | Expand the dock's text | A thread |
| `approve` | `a` | Approve | A thread |
| `reject` | `r` | Reject | A thread |
| `runChecksAgain` | `e` | Run checks again | A thread |
| `switchLifecycle` | `s` | Switch lifecycle | A thread |
| `openEditor` | `E` | [Open the task's changed files](tasks-and-threads.md#opening-the-files-in-your-editor) in your editor. In a walkthrough, only the file you're on | A thread |
| `reply` | `i` | Reply | A thread |
| `orbitLeft` | `h` | Task to the left | Orbit |
| `orbitDown` | `j` | Task below | Orbit |
| `orbitUp` | `k` | Task above | Orbit |
| `orbitRight` | `l` | Task to the right | Orbit |

A key is one printable character, or `tab`, `space`, `home`, `end`, `pageup`, `pagedown` or `f1` to `f12`. Any of them may have `ctrl+`, `alt+` or `shift+` in front. A capital means shift, so `G` and `shift+g` are the same key. What reaches Orbit is up to your terminal: some can't tell `ctrl+shift+x` from `ctrl+x`, or never pass a combination on at all.

Two limits:

- An action that works while you type in an input needs a key that types nothing, so not a bare character, a capital or `space`.
- `showKeys` is the exception. It may also be a symbol, but not a letter, a digit, `space`, `/` or `!`, because those start a message.

`jumpToTop` takes one key, or the same letter twice, such as `"zz"`. It's the only action that does.

**Fixed keys.** `enter`, `shift+enter`, `alt+enter`, `ctrl+j`, `esc`, the arrows (`cmd+up` and `cmd+down` too) and `ctrl+c` can't be given to an action. They keep every job they have, such as `enter` to reply beside `i`. `space` also stays a second way to open a task from the task list and on Orbit. `/` always lists [a task's commands](tasks-and-threads.md#task-commands) in its thread, so an action that works there can't have it.

Some keys don't move with an action:

- `tab` still completes the highlighted `/` command while that list shows, whatever `nextTab` is.
- The question picker keeps `j`, `k` and `i`.
- Picking a line to comment on keeps `j` and `k`. The key list and the code view keep their own keys too.

An open question's option letters win over any action.

**Clashes.** Two actions clash when they have the same key and work in the same place. An action also clashes with a fixed key used in its place, such as `space` in the task list or `/` in a thread. A doubled letter uses up that letter, so `zz` clashes with `z`. Orbit checks with all your changes applied, so two actions can swap keys. Each changed action that still clashes goes back to its default. `"openWalkthrough": "s"` on its own is a clash, as `s` is `switchLifecycle` in a thread, even in a repo with no `lifecycles:`.

An unknown action, a key that isn't allowed or a clash is skipped: the default is used, the other entries still count, and the chat and `orbit doctor` say why. A change shows after `/reload` or a restart. `orbit --demo` uses your keys too.
