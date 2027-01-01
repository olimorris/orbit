# Keys

Press `?` for the keys on the screen you're on. This page has them all, with the action name you use to [change one](#changing-a-key).

## What each key does

The table shows the defaults. A key with `-` for its action is fixed. "Works in" names these places:

- **Chat** and **Orbit** are those tabs while you're not typing. **Chat input** and **Orbit input** are the same tabs while you are.
- **Thread** is a task's thread. **Reply** is its input.
- **Task list** is the full-width list on the Tasks tab, when the [list beside the chat](tui.md#the-task-list-beside-the-chat) is hidden.
- **Everywhere** is all seven.

| Key | Action | What it does | Works in |
| --- | --- | --- | --- |
| `tab` | `nextTab` | Next tab: Chat, Tasks, Orbit | Everywhere |
| `shift+tab` | `previousTab` | Previous tab | Everywhere |
| `?` | `showKeys` | List the keys for this screen. Any key closes it, but a list too long for the terminal scrolls with `up`/`down` or `j`/`k` | Everywhere but Reply. In an input, only while it's empty |
| `ctrl+t` | `toggleTools` | Show tool calls, or fold them to one line | Everywhere |
| `ctrl+r` | `toggleTaskList` | Show or hide the task list, from 96 columns | Chat, Chat input, Thread, Reply, Task list |
| `ctrl+g` | `toggleDone` | Show or fold done and dropped tasks, which start folded. A click on the Done heading does the same | Chat, Chat input, Thread, Reply, Task list |
| `ctrl+c` | - | Clear the input. When it's empty, press twice to quit. While the model picker, `/resume`, the code view or the key list is open, it leaves the input's text alone and still counts towards quitting | Everywhere |
| `enter` | - | Send | Chat input, Orbit input, Reply |
| `shift+enter`, `alt+enter` or `ctrl+j` | - | Start a new line | Chat input, Orbit input, Reply |
| `ctrl+v` | `pasteImage` | Paste an image from the clipboard | Chat input, Orbit input, Reply |
| `!` | - | Start a line with it to run a [shell command](chat.md#shell-commands) | Chat input, Orbit input |
| `/` | - | List [slash commands](chat.md#slash-commands) | Chat input, Orbit input |
| `/` | - | List [the task's commands](tasks-and-threads.md#task-commands) | Thread, Reply |
| `up` / `down` | - | Move through the `/` list while it shows | Chat input, Orbit input, Reply |
| `tab` / `enter` | - | Complete or run the highlighted command, while the `/` list shows | Chat input, Orbit input, Reply |
| `up` / `down` | - | Go through [past prompts](chat.md#past-prompts), from the input's first and last line | Chat input, Orbit input |
| `up` / `down`, then `enter` | - | Pick a [plan question's](chat.md#plan-questions) option, while the input is empty | Chat input |
| `ctrl+o` | `openCode` | Open the newest folded code block in full, or an open plan question's [long blocks](chat.md#long-blocks-in-a-plan-question). There, `up`/`down` or `j`/`k` scroll, `c` copies and `esc` closes | Chat, Chat input |
| `ctrl+d` | `halfPageDown` | Half a page down. In the Chat and Orbit inputs, only while they're empty | Chat, Chat input, Orbit input, Thread |
| `ctrl+u` | `halfPageUp` | Half a page up, with the same limit | Chat, Chat input, Orbit input, Thread |
| `pagedown` (`PgDn`) | `pageDown` | A page down | Chat, Chat input, Orbit input, Thread |
| `pageup` (`PgUp`) | `pageUp` | A page up | Chat, Chat input, Orbit input, Thread |
| `home` | `scrollToTop` | To the top. With text in an input, it moves the cursor instead | Chat, Chat input, Orbit input, Thread |
| `end` | `scrollToBottom` | To the bottom, where new output is followed again. With text in an input, it moves the cursor instead | Chat, Chat input, Orbit input, Thread |
| `cmd+up` / `cmd+down` | - | To the top or bottom, even with text in the input. [Not in every terminal](#cmd-and-the-arrows) | Chat, Chat input, Orbit input, Thread |
| `esc` | - | Close the `/` list, else [leave the input](chat.md#leaving-the-chat-input) | Chat input |
| `j` | `scrollDown` | Scroll down a few lines | Chat |
| `k` | `scrollUp` | Scroll up a few lines | Chat |
| `gg` | `jumpToTop` | To the top | Chat |
| `G` | `jumpToLatest` | To the latest message | Chat |
| `i` | `startTyping` | Go to the input | Chat, Orbit |
| `enter` | - | Go to the input | Chat |
| `a` | `approve` | Approve. The message says what that does, such as retry or merge | Thread |
| `r` | `reject` | Reject. The message says what that does, such as drop or leave it | Thread |
| `e` | `runChecksAgain` | Run the checks again, or [allow one more review](merging.md#when-the-reviews-run-out) of a PR held because its reviews ran out. Each works only on a message that offers it | Thread |
| `a`, `b`, `c`… | - | Answer the open question with that option | Thread |
| `i` | `reply` | Start a reply | Thread |
| `enter` | - | Start a reply, or pick the highlighted option of an open question | Thread |
| `j` | `nextTask` | Next task. While an item is marked, the next item | Thread, Task list |
| `k` | `previousTask` | Previous task. While an item is marked, the previous item | Thread, Task list |
| `down` / `up` | - | The same as `j` and `k` | Thread, Task list |
| `space` | `openMarked` | [Mark the newest long item](tasks-and-threads.md#opening-a-long-item), then open or close the marked one | Thread |
| `f` | `toggleQuiet` | Switch every thread between quiet and full. Quiet hides tool calls and the worker's progress lines | Thread |
| `x` | `expandDock` | Expand or fold a long message in the [dock](tasks-and-threads.md#waiting-messages) | Thread |
| `w` | `openWalkthrough` | Open or close a held PR's [walkthrough](tasks-and-threads.md#walkthrough-of-a-waiting-pr) | Thread |
| `n` | `commentOnLine` | [Comment on a line](tasks-and-threads.md#commenting-on-a-line) of an open spec or the walkthrough. `up`/`down` or `j`/`k` pick, `enter` writes the note and `esc` steps back | Thread |
| `E` | `openEditor` | [Open the task's changed files](tasks-and-threads.md#opening-the-files-in-your-editor) in your editor. In a walkthrough, only the file you're on, at that line | Thread |
| `c` | `openCost` | Show the task's tokens and models by stage | Thread, Orbit |
| `s` | `switchLifecycle` | Switch the task's lifecycle while it's at spec. Only in a repo with `lifecycles:` | Thread |
| `l` | `openOrbit` | Open the Orbit tab | Thread, Task list |
| `esc` | - | Close the cost view or walkthrough, else clear the mark, else go back to the Task list when it's full width, or to Chat | Thread |
| `esc` | - | Close the `/` list, else stop the reply | Reply |
| `enter` / `space` | - | Open the selected task | Task list, Orbit |
| `h` | `orbitLeft` | Task to the left | Orbit |
| `j` | `orbitDown` | Task below | Orbit |
| `k` | `orbitUp` | Task above | Orbit |
| `l` | `orbitRight` | Task to the right | Orbit |
| `up` / `down` | - | The same as `k` and `j` | Orbit |
| `o` | `openReview` | Open the selected task's newest reviews | Orbit |
| `esc` | - | Go to Chat | Task list, Orbit |
| `esc` | - | Go back to the rings | Orbit input |

The [model picker](chat.md#orchestrator-model) has keys of its own, such as `tab` and `shift+tab` to change the effort.

A few letters never answer a question in a thread. See [Answering a question](tasks-and-threads.md#answering-a-question).

### Cmd and the arrows

Some terminals keep `cmd+up` and `cmd+down` for themselves, Terminal.app among them. Orbit never sees them there, so use `home` and `end`.

## Changing a key

`tui.keys` in your personal `config.json` changes a key by its action name. Set only the ones you want to change:

```json
{ "tui": { "keys": { "openWalkthrough": "s", "switchLifecycle": "w" } } }
```

`?` and every hint on screen then show your keys, and the old key no longer does the job. A change shows after `/reload` or a restart. Try yours with `orbit --demo`. The repo's `.orbit/config.json` is never read for keys.

### Keys you can use

A key is one printable character, or `tab`, `space`, `home`, `end`, `pageup`, `pagedown` or `f1` to `f12`. Any of them may have `ctrl+`, `alt+` or `shift+` in front. A capital means shift, so `G` and `shift+g` are the same key. Some terminals can't tell `ctrl+shift+x` from `ctrl+x`, or never pass a combination on.

- An action that works in an input needs a key that types nothing, so not a bare character, a capital or `space`. `toggleDone` is the exception: give it one of those and it works only while you're not typing.
- `showKeys` may also be a symbol, but not `/` or `!`, which start a command.
- `jumpToTop` may also be one letter twice, such as `"zz"`. It's the only action that can.

### Fixed keys

You can't give these to an action: `enter`, `esc` and the arrows, with or without a modifier, `ctrl+j` and `ctrl+c`. They keep every job in the table.

Two more are fixed in some places. `space` always opens a task from the Task list and Orbit. `/` always lists a task's commands in its thread.

Some keys stay as they are, whatever you change:

- `tab` completes the highlighted command while the `/` list shows.
- A question in a thread keeps `j`, `k` and `i`, and its option letters win over any action.
- Picking a line to comment on keeps `j` and `k`. So do the key list and the code view.

### Clashes

Two actions clash when they have the same key and work in the same place. An action also clashes with a fixed key used in its place, such as `space` in the Task list. A doubled letter uses up that letter, so `zz` clashes with `z`.

Orbit checks with all your changes applied, so two actions can swap keys, as in the example above. `"openWalkthrough": "s"` on its own is a clash, as `s` is `switchLifecycle`, even in a repo with no `lifecycles:`.

Orbit skips a changed key that clashes or isn't allowed, and an action name it doesn't know. That action keeps its default, your other changes still count, and the chat and `orbit doctor` say why.
