# The TUI

One screen shows the whole run, in your terminal's colours.

## Keys

These are the default keys. You can [change most of them](configuration.md#keys) with `tui.keys`, and `?` then shows yours.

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
| `i` / `enter` | Start a reply in Tasks. On Chat, [go back to typing](#leaving-the-chats-input) once you've left the input |
| `esc` | Close the `/` list, stop a reply, close the cost view or walkthrough, clear the mark on an item, go back to the chat from Tasks or Orbit, back to the orbit keys from its input, or on Chat [leave the input](#leaving-the-chats-input) |
| `j/k` or `up` / `down` | Move between tasks, in Tasks. While an item of the thread is marked, move between those |
| `j/k` | Scroll the chat a few lines, once you've [left its input](#leaving-the-chats-input) |
| `gg` / `G` | Jump to the top of the chat or to its latest message, once you've [left its input](#leaving-the-chats-input). New messages follow again at the bottom |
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
| `ctrl+r` | Show or hide the [task list beside the Chat or a thread](#header-and-narrow-terminals), from 96 columns. In Chat and Tasks, the input too |
| `ctrl+t` | Show or hide tool calls, which fold to one line. Works anywhere, the input too |
| `ctrl+o` | On the Chat tab, open the newest folded code block in full, in your message or the orchestrator's. While a [plan question](#long-blocks-in-a-plan-question) with long blocks is open, open those instead. Works with the input focused or not. Does nothing when no block is folded. In the view, `c` copies what it shows and `esc` closes it. A tall view scrolls with `↑/↓` or `j/k` |
| `ctrl+c` | Clear the input, pasted images and text too. When it's empty, press twice to quit |
| `ctrl+v` | Paste an image from the clipboard into the input |
| `enter` | Send, in an input |
| `shift+enter`, `alt+enter` or `ctrl+j` | Start a new line in an input |
| `!` | Run a shell command from the chat |
| `/` | List slash commands in the chat, or [the task's own](#a-tasks-commands) in its thread |
| `up` / `down` | Move through the `/` list |
| `tab` / `enter` | Complete or run the highlighted command, while the `/` list shows |
| `up` / `down` | Go through past prompts in the chat, from the input's first and last line |

**cmd+arrows.** Orbit turns on the kitty keyboard protocol, and a terminal that supports it and doesn't keep cmd+up and cmd+down for itself sends them as `super`. Terminals that keep them (Terminal.app, and others by default or by your own key bindings) never pass them on, so use `Home` and `End` there. See [findings](../findings.md) for what was checked.

<a id="a-tasks-commands"></a>

## A task's commands

In a task's thread, press `/`. The reply input opens with a list of what you can do to that task. Typing `/` at the start of an empty reply shows it too.

| Command | What it does | Key | Listed when |
| --- | --- | --- | --- |
| `/model` | [Change the model](#changing-a-tasks-model) of a worker or reviewer | | The task isn't done, dropped or at merge |
| `/spec` | Go to the latest spec in the thread, open | | The task has a spec |
| `/walkthrough` | Open the PR's walkthrough | `w` | The PR is held for you and has one |
| `/review` | Go to the newest round's reviews in the thread, open | | The thread has a review |
| `/cost` | Show tokens and models by stage | `c` | Always |
| `/lifecycle` | Switch the task's lifecycle | `s` | The task is at spec, in a repo with another lifecycle |
| `/checks` | Run the checks again | `e` | The open message offers it |

The list works like the chat's: type to filter, `↑`/`↓` to move, `tab` to complete and `enter` to run. The first `esc` closes the list and the next leaves the reply.

- A command is never sent as a reply. Type one that can't run now and the line above the input says so.
- Commands take no arguments, so `/model is too slow` is a reply. So is `/src/app.ts is wrong`.
- `/` in a line comment or in a question's `Write your own…` row is plain text.
- Approve and reject are keys only, so a slip in the list can't decide anything.
- A reply you haven't sent stays in the input when you press `/`. Clear it with `ctrl+c` to see the list.

<a id="changing-a-tasks-model"></a>

## Changing a task's model

Say a worker is stuck on a model that's too small for the job. Open its task, type `/model` and press `enter`.

1. Pick the worker or a reviewer. Only those that still have work are listed, each with what it runs now.
2. Pick a model. `tab` changes the effort, and `←` goes back to the other agents.
3. `enter` applies it. `esc` closes the picker and changes nothing.

It works while the orchestrator is busy, and while the worker is mid-turn.

- If the session can switch, it does so at once and carries on.
- If it can't, or you picked another agent, the turn in hand finishes on the old model. The next turn starts a new session on your pick. A new worker gets the spec, and a new reviewer gets the full review prompt.

One line in the thread says which happened. The thread's header shows the model that's really running, so it stays on the old one while a pick waits.

The pick is for this task only and no config file changes. It survives a reload and a restart. A stage that hasn't started runs your pick from its first session. Switching the task's lifecycle clears its picks.

The branch, worktree, spec and verdicts stay, and so do the other reviewers. A reviewer keeps the name it started with. A worker is listed until the task reaches a later build stage or merge, and a reviewer until the task moves past its stage.

A worker you picked isn't replaced by `escalate` in its stage. A reviewer you picked still goes to the review stage's `fallback` when it [can't give a verdict](configuration.md#workflowyaml). If its task waits for the limit to reset, picking a model with no known limit starts the review at once. The same goes for a worker.

An agent that can't take the role shows why and can't be opened. Antigravity can review but never build, for example. When nothing on the task has work left, `/model` says so on the line above the input.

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

On Chat, the cursor starts in the input, and is back there each time you come to the tab. A click on the rail, the history or a link never takes it away: only `esc` [leaves the input](#leaving-the-chats-input). Clicking a task in the rail opens its thread. Drag over text to select it, and it's copied when you let go. Once a task has a PR, its number follows the task's ID in the rail, in its thread's header and in Orbit's chat lines about it: `T259 (#441)`. Click `#441` to open the PR in your browser. A chat line about several tasks shows only their IDs. Any other GitHub PR link in those lines shows as `↗ #113`, and a click on the number opens it.

At merge, the task's last line in the rail ends in how the PR's GitHub checks are going. It updates by itself, whether Orbit is merging the PR or it waits for you:

- `merge · ✓`: they all passed.
- `merge · ✗`: at least one failed. Others may still be running.
- `merge · 3/5`: none has failed, and 3 of the 5 have passed so far.
- `merge` alone: GitHub lists no checks, or Orbit couldn't read them. They also go when Orbit pushes a new commit, until GitHub has checks for it.

`up` on the input's first line brings back the prompt you sent before, and again goes further back. `down` on its last line comes forward, and past the newest it puts back what you were typing. A recalled `/` command doesn't open the list until you edit it. Every line you send from the chat is kept as typed in `.orbit/state/prompts.jsonl`, `!` and `/` commands too, with `/mcp`'s arguments. A pasted image or long text is kept only as its placeholder. `orbit reset` leaves the file alone.

<a id="leaving-the-chats-input"></a>

## Leaving the chat's input

On Chat, `esc` leaves the input, so you can read back with `j` and `k`. Your draft stays as it is. While the input is left, its rule is faint, the cursor is gone and the draft is dim. Letters don't type.

- `j` scrolls down and `k` up, a few lines each. `ctrl+u`/`ctrl+d`, `PgUp`/`PgDn`, `Home`/`End` and `cmd+up`/`cmd+down` scroll too, even with a draft.
- `gg` jumps to the top of the chat and `G` to the latest message, where the chat follows new output again. Both work with a draft.
- `i`, `enter` or a click on the input goes back to typing. With `i` and `enter` the cursor is where it was. That press types and sends nothing.
- While the `/` list shows, the first `esc` only closes it. `enter` then sends the line as typed, and runs a command only when you typed its whole name. Edit the text to open the list again. The next `esc` leaves the input.
- An open plan question's picker takes no keys until you go back to the input. A new plan question puts you back in it.

## Header and narrow terminals

On Chat and Tasks, from 96 to 125 columns, the header's right end starts with `◧`: click it to show or hide the task list. The header's right end shows the run's tokens against the run budget (`1.2M / 5M tokens`, or the tokens alone with no budget) and `? keys`. The header has no running or queued count, and neither has the input's rule: the rail's and the Tasks list's rows say what's running. A state that stops work sits before the tokens: `■ halted`, `■ budget spent`, `⠋ reloading` or `◆ supervisor out of date`, as in `◆ supervisor out of date · 1.2M tokens`. When the line is short, it drops the tokens first, then the stopping state goes short (`■ spent`, `◆ restart`), then it shows nothing. The tabs (Chat, Tasks, Orbit), with the count of tasks that need you (`Tasks ◆ 2`), `◧` where it applies and `? keys` always show. The Orbit tab has no `◧`, and neither does any tab at other widths.

Orbit also tells your terminal whether it's working, idle or waiting on you, for terminals that show a program's status (OSC 7501). Rex shows it in its tab, for example.

### Notifications

Each time something new starts waiting on you, the TUI sends one terminal notification, such as `T3 needs you: approve the spec`. That covers a spec or stage to approve, a blocked task, a held PR, a reviewer finding you must decide, a question in a thread and a plan question (`Orbit needs you: a plan question`). A card that stays open sends nothing more. A new card after a task is sent back sends another. What is already waiting when Orbit starts or reloads sends nothing, and a task that finishes or merges sends nothing. Headless `orbit serve` never notifies.

It uses OSC 9 and OSC 777, which iTerm2, Ghostty, kitty and WezTerm show, plus a bell for terminals that support neither. Turn it off with `tui.notify` (see the configuration guide).

The task list beside the Chat and a thread is the rail. It's 36 columns wide. Until you choose, it shows from 126 columns, where the chat keeps at least 90 columns beside it, and is hidden below.

`ctrl+r` shows or hides it. From 96 to 125 columns, so does a click on `◧` in the header. It works from 96 columns, where the chat or thread keeps 60. On a phone in landscape you can see tasks beside the chat. Under 96 columns the input's rule says the terminal needs 96 columns to show tasks.

Orbit remembers your choice for each repo, across restarts and reloads. It keeps one choice for small screens (under 126 columns) and another for wide ones (126 and up), so changing one never changes the other. It's saved in `.orbit/state/rail.json`. The demo saves nothing.

With the rail hidden, the Tasks tab opens the task list at full width: `j`/`k` move, `enter` opens the task's thread full width, and `esc` goes back to the list. `esc` on the list goes back to the chat.

Under 60 columns or 16 rows the screen only says "Make the terminal at least 60 × 16". Orbit keeps running, and the view comes back as it was when the terminal grows.

Scroll up in the chat or a thread and it stays put. Scroll back to the bottom and it follows new output again.

## In the chat

The chat is in sections by turn: `YOU`, `ORCHESTRATOR` and `ORBIT`, each with its time. Your `!` commands sit under `YOU`. Orbit's notices and the record of each answer you gave sit under `ORBIT`. When the orchestrator sends a task back, overrules a reviewer, drops or recreates a task or widens its paths, the chat says so in one short line, such as `The orchestrator sent T34 back. A worker is starting.`. The full note or reason is in the task's thread.

A new plan question scrolls into view with all its options, and stays there, even as more output arrives, until you send a message or it closes. It takes focus for its picker, even if you'd left the input. A draft you'd typed is left alone, and the picker takes `↑`/`↓` and `enter` once the input is empty. Letters type into the input, `j` and `k` included. While the question is open, the input says `plan question open`. You can chat about other things meanwhile: a message that names no option leaves the question open, and the chat follows the reply. The question may scroll away, and `↑`/`↓` and `enter` still work its picker. See [what answers it](tasks-and-threads.md). Once it's answered or closed, the chat follows the latest output again.

While an open plan question is scrolled out of view, the top line of the chat shows `◆` and the question, cut to fit. Click it to go back to the question, with its options in view and the input ready for your answer. A draft stays in the input. The line goes once any of the question is in view, and when it's answered or closed.

The orchestrator can read Orbit's README and guides, so ask it how to configure something.

### Helpers

Ask for something that takes a lot of reading and changes no code: an audit, some research or the cause of a bug. For example, "review the architecture" or "audit the tests with the worthwhile-tests skill". The orchestrator starts a helper for it, and you carry on chatting.

While a helper works, the chat ends with a line for it: `⠋ Architecture review · 3m12s · Read src/runtime.ts`. The end of the line is its current step, so you can tell how it's getting on. When there's little room, the step is cut or left out first. When it's done the line goes, and the orchestrator tells you what it found. The full findings are a markdown file in `.orbit/state/helpers/`.

- A helper reads your checkout, uncommitted changes included. It can't edit files, commit or start other helpers.
- It isn't a task, so it has no thread and no place in the Tasks tab. `.orbit/state/log.jsonl` has what it did.
- Name a skill and the helper gets it. A plugin's skill can't be used.
- It carries on through a `/reload`, and `/restart` waits for it. If you quit Orbit, the helper stops. The orchestrator tells you at the next start, and you can ask for it again.
- To stop just one, ask in the chat, such as "stop the architecture review". Its line goes and the others carry on. `orbit halt` stops every helper.
- Its tokens count towards `budget.run`. Once that's spent, no helper starts.

Helpers run on your `defaultAgent`. Set [`helper`](configuration.md#settings) in `config.json` to pick another agent, model or effort.

### Code in a message

Put code between two lines of three backticks, and the chat draws it as a code block, in your messages as in the orchestrator's. The backtick lines don't show. The rest of your message stays as you typed it, and the agent gets exactly what you typed. Your messages and the agents' in a task's thread work the same way.

Name the language after the first backticks, such as ```` ```ts ````, and the block gets syntax colours once they're ready. TypeScript, TSX, JavaScript, Markdown and Zig work from the start. [More syntax colours](configuration.md#more-syntax-colours) adds others. A block with no language stays dim.

A long line wraps, and copies as one line. A block of more than 8 lines shows its first 6 and counts the rest. `ctrl+o` opens the newest one in full in the chat, with long lines wrapped, and `c` copies it there.

### Long blocks in a plan question

A plan question shows each code block of 20 lines or fewer whole, with long lines wrapped. A longer block is one dim line, so the options stay close. A diff's line gives its counts, such as `118 added, 0 removed · ctrl+o open`. Any other block's gives its length, such as `40 lines · ctrl+o open`. A file's path stays above its diff.

`ctrl+o` opens all of the question's long blocks in one view, each under its file's path or the line before it. Long lines wrap there, so nothing is cut off. `↑/↓` or `j/k` scroll, `c` copies what the view shows with no line broken, and `esc` goes back to the question, with the same option highlighted. An answered question stays folded this way. Its line names `ctrl+o` while the key would open it, which is until a newer block folds.

Type `/` for Orbit's commands, followed by the orchestrator's own, such as Claude Code's commands and skills:

| Command | What it does |
| --- | --- |
| `/restart` | Start Orbit again in full, once every running agent turn has ended. `/restart cancel` stops the wait. See [Reload](#reload) |
| `/reload` | Start Orbit again on the code on disk, in seconds. Agents keep working. See [Reload](#reload) |
| `/new` or `/clear` | Empty the chat, which brings back the ORBIT logo, and start a fresh orchestrator conversation. `/resume` opens the one you left. Refused while the orchestrator is busy, Orbit is reloading or in the demo |
| `/resume` | Go back to a [past conversation](#past-conversations) |
| `/model` | Pick the orchestrator's [model and effort](#orchestrator-model) |
| `/agents` | Pick the orchestrator's [agent](#orchestrator-model) |
| `/setup` | [Plan this repo's config](getting-started.md#plan-the-config) with the orchestrator, in the conversation you're in. It takes no arguments. The empty chat points to it until the repo is set up: you've run it, or a config file isn't just what `orbit init` writes. Refused in the demo |
| `/halt` | Stop the run and turn merging off. Run it again to lift the halt |
| `/summary` | Show the morning summary |
| `/mcp` | List the MCP servers you've added to the orchestrator, and say whether the agent's own are on or off |
| `/mcp add <name> <url or command>` | Add an MCP server. The orchestrator starts a fresh conversation |
| `/mcp agent on` or `off` | Let the orchestrator use the agent's own MCP servers too. Off by default. The orchestrator starts a fresh conversation |
| `/keys` | Show the keys for the screen you're on |
| `/quit` | Quit Orbit |

`/mcp add` takes an `http://` or `https://` URL, or else a stdio command with its arguments. Quotes keep an argument with spaces together. It saves the server to `orchestrator.mcpServers` in `~/.config/orbit/config.json`, replacing one of the same name. It writes nothing when the line is incomplete, the name is `orbit`, a URL has extra arguments, the command doesn't exist, a config file doesn't parse, the orchestrator is busy, Orbit is reloading or this is the demo. To remove or edit a server, edit the file.

The agent's own MCP servers are the ones you set up in the agent itself: for Claude Code, those in `~/.claude.json`, the repo's `.mcp.json` and your claude.ai connectors. Orbit leaves them out by default, because they cost tokens in every session. `/mcp agent on` gives all of them to the orchestrator, never a chosen few. Workers, spec agents and reviewers never get them, and Claude's plugins stay off either way. Codex keeps its own MCP servers whatever the setting says. Orbit's read-only guard covers files and commands, not MCP tools: a Claude orchestrator can call any tool on these servers, including ones that send or change things. The command saves `orchestrator.agentMcpServers` to `~/.config/orbit/config.json`. It writes nothing when the line isn't `on` or `off`, a config file doesn't parse, the orchestrator is busy, Orbit is reloading or this is the demo. A value that's already set changes nothing.

Picking one of the orchestrator's sends `/name args` to it as your message. Orbit's commands win a name clash.

The `/` list also opens on a `/word` anywhere in the line, such as `please use /wor`. Mid-line it offers only the orchestrator's own commands and skills. `tab` or `enter` completes just that word, and `enter` then sends the line as a message. Orbit's commands run only when the whole line is the command.

Start a line with `!` to run it as a shell command in the repo root. The orchestrator sees the output with your next message.

Paste an image into the chat or a thread reply and it shows as `[Image N]`. N counts every image pasted this session, so it tells you roughly how much context you're sending. It carries on after `/reload` and starts again at 1 with `/new` or `/clear`. Clipboard images need macOS. A pasted path to an image file works too. The agent you're writing to must accept images. Paste more than 10 lines of text and the input shows `[Pasted Text #N]`. The agent gets the whole text when you send. To read or edit the text first, paste it again straight after: the full text replaces the placeholder.

### Past conversations

`/new` and `/clear` keep the chat you leave. `/resume` opens a window of this repo's past orchestrator conversations, newest first, each with when it was last used and your first message. It lists only those with the agent the orchestrator runs now, and leaves out the one you're in.

`↑`/`↓` move, `enter` switches to the one you're on and `esc` closes. Its chat comes back and the orchestrator picks up its context. Tasks aren't affected. It's refused while the orchestrator is busy. A restart resumes the conversation you used last.

### Orchestrator model

`/model` and `/agents` open one picker for the orchestrator's agent, model and effort, with two views.

- **Agents** (`/agents`) has a numbered row per agent. It says `checking…` while an agent's list is read, or why the agent can't be opened, such as not being logged in.
- **Models** (`/model`) opens on the running agent's models, with the cursor on the running one and a `✓` after it. It lists the agent's first five models, and a `More models` row unfolds the rest in place.

`↑`/`↓` move and `1`-`9` jump to a row. `→` or `enter` on an agent opens its models, and `←` goes back to the agents. `tab` cycles the effort shown under the list, `enter` on a model applies it and `esc` closes the picker with no change. A long list scrolls inside the panel, and the heading, effort line and keys stay in view.

Changing only the model or effort sets it on the live session, so the chat and its context stay. Changing the agent starts a fresh conversation, like `/new`, and so does an agent that can't switch in its session.

The pick writes no config. It survives `/reload` and `/new`, and `/restart` or quitting goes back to your config. It's refused while the orchestrator is busy or Orbit is reloading. Both are Orbit's own commands, so they take the place of an agent's own `/model` in the `/` list. After an update that adds the in-session switch, `/restart` loads it. Until then `/model` starts a fresh conversation.

## Reload

`orbit` and `orbit serve` start a small supervisor. It holds the agents, and runs the rest of Orbit as its child.

`/reload` and `orbit reload` replace only that child, so a reload takes seconds. It doesn't wait for agent turns. Agents keep running with their context, and the new Orbit picks up their turns. It doesn't wait for checks either. Orbit stops any check that's running or in line, and the new Orbit runs it again from the start. A worker keeps its session and its hand-in, so it isn't asked to build again. A reload does wait for the rest of Orbit's work in hand: git commands, opening or merging a PR, and hooks. `orbit serve`'s commands fail for the moment it's down.

When a merge changes Orbit's own code, it reloads by itself, but only once the input is empty and you've left it alone for about 10 seconds. Any edit, send or clear starts the 10 seconds again. The chat says `Orbit will reload on new code once you've left the input empty for 10 seconds.` once while it waits. `/reload` always goes at once. Any reload keeps your unsent message: the new Orbit puts it back in the input with the cursor where it was, and its `[Image N]` and `[Pasted Text #N]` placeholders still send their images and text. The draft is kept in `.orbit/state/draft.json` only across the reload and removed once read, so a full restart starts with an empty input.

The chat stays across a reload. A full restart, such as quitting and starting Orbit again, starts with an empty chat.

The orchestrator's session keeps the prompt and Orbit tools it started with. When a reload changes either, the chat says so and points to `/new`, which starts a fresh conversation. Orbit never starts one for this by itself.

If the new code fails to start, say on a syntax error, your agents stay alive and the error is printed. Press Enter to try again, or Ctrl+C to quit, which stops the agents too. `orbit serve` with no terminal tries again every 5 seconds. `orbit halt` stops the agents even then.

A change to the supervisor's own code takes effect only after a full restart: run `/restart`. After a reload, the chat says in red which supervisor files changed, and `orbit status` names them too. When the new code can't talk to the old supervisor at all, Orbit says why and starts again in full. Run as `bun src/cli.ts`, it asks you to start it yourself.

`/restart` and `orbit restart` start Orbit again in full, the supervisor included, in the same terminal. From then on nothing new starts: no task, no stage session, no prompt to any agent, the orchestrator included. Turns already running finish, and a turn that ends still hands in. The chat says one line, such as `Restarting once 2 agents finish their turns.`, then `Restarting.` once every turn has ended. With no turn running it restarts at once. Asking again while it waits changes nothing and adds no line. `/restart cancel` ends the wait: the chat says so, and work carries on as before, including a task that stopped at its next prompt. While it waits, a message to the orchestrator is refused with a notice, and `/reload` is refused. Your unsent input comes back after the restart, as after a reload, and working tasks carry on from their step. The chat starts empty, because the orchestrator gets a new session. Through `bin/orbit` Orbit starts again by itself. Run as `bun src/cli.ts`, it asks you to start it yourself.

## Restarts and outside errors

Quit Orbit, or lose it to a crash, and the next start carries on every task that was running, from the stage it was at. A spec is drafted again, a build or review is queued again, with a new worker in the same worktree, and a merge runs again. The task's thread says it carried on.

A network, agent or GitHub error doesn't block a task at once. Orbit runs the stage again after 30 seconds, then 60, then 120. The task's thread gets a line each time, such as `GitHub error, trying again in 30s (1 of 3): <message>`. These retries use no send-back, fix round or review. If the last one fails, the task blocks and says how often Orbit tried. A reviewer that still can't start goes to the review stage's `fallback` instead, when one is set. An error during a review turn isn't waited out: it's a failed try, and the reviewer gets one more. A halt or a drop stops the retries. A task's own failures, such as failed checks, a merge conflict or a spent budget, aren't retried.

When a worker, a spec agent or a reviewer hits its usage limit, the task waits for the reset, if the message gives a time. It's queued and says `Claude is out of quota until 19:54`. A reviewer goes to its [fallback](configuration.md) first, when that's free.

- **After the reset** it carries on by itself from the same place, with the edits made so far. A worker gets the same findings or note again, and a spec agent gets your reply again. The wait uses no send-back, fix round or review.
- **To go sooner**, retry it in Needs you, or give the worker or reviewer another model with `/model`. You can also drop it there.
- **A reload or a restart** keeps the wait.

A usage limit with no time blocks the task, and so does one a research or design agent hits.

When a frame can't be drawn, the last good one stays on screen and Orbit tries again by itself, waiting longer each time it fails. The error is in `.orbit/state/log.jsonl`, as a `tui` line with the event `error`.

## Behind origin

Old running code can look like a new bug, so Orbit checks at start and every 5 minutes, in the background, against origin's default branch. When the running Orbit is behind, it says so with the commit count: `Running Orbit is 3 commits behind origin/main. /reload to run the new code.` When your local default branch is behind `origin/<default>`, it says `Local main is 2 commits behind origin/main. Pull it.` The chat gets a notice when a check first finds it behind, not on every check. `orbit status` always shows the latest result, and `orbit status --json` has `orbitBehind` and `mainBehind` with `count` and `branch`. When both are up to date, or a check can't run (no origin, can't be reached, Orbit not a git checkout), nothing is shown. Orbit only reports: it never pulls or reloads for you.

## Tokens

The line above the input shows the orchestrator's tokens and how full its context is. A new conversation starts the count above the input again: after `/new`, `/clear` or `/resume`, and when `/model`, `/agents` or `/mcp` start one. Each of its replies shows what that reply cost in its heading. A thread's header shows the task's tokens. Press `c` to see the cost by stage.

Set `budget.task` and `budget.run` in `config.json`. There's no limit by default. Input, cache writes and output count. Cache reads don't. A task that hits its budget stops and comes to you in its thread. When the run hits its budget, no new work starts. The run budget includes the orchestrator's tokens, its helpers' and every [`orbit run`](named-workflows.md)'s. When a budget is set and an agent reports no token usage, its tokens aren't counted, so budgets can't stop it. Orbit says so once per agent per run.

The run budget counts from the last `orbit budget reset`. The baseline is kept in `.orbit/state/budget.json`. Token history and task budgets stay as they were.

### What Orbit costs

Orbit adds little to each session. Your lifecycle sets how many sessions a task runs. These figures were measured with Claude in December 2026, on one machine:

- **Per session.** Orbit's own tools and prompts add about 1.7k to 2.3k tokens to a worker's, reviewer's or spec agent's session, and about 8k to the orchestrator's. On a small task that was 13% of the start-up tokens, about $0.06.
- **Most of the start-up isn't Orbit's.** About 27k tokens of a plain Claude Code session is its own setup: its system prompt, built-in tools and your skills. Orbit gives each Claude role a trimmed tool set (read, search, `Bash` and web, plus edit tools for workers), which cuts about 7k from each stage session's start-up. Stage agents start with none of your [skills](configuration.md#settings), which saves about 10k more.
- **Your repo's `AGENTS.md` or `CLAUDE.md`** is paid by every session too. Orbit's own cost 2.7k.
- **Each stage runs its own session.** A spec agent, a worker and each reviewer get one each, so a task's cost grows with the stages you choose. Orbit's own fixed cost is the orchestrator's session. Against a single plain Claude Code run, a small task with an orchestrator, a worker and one reviewer cost 3.2x and a medium one 2.4x. That was before Orbit trimmed the tools and skills, and it hasn't been measured again.
- **The process is what costs.** Plain Claude Code told to follow the same steps cost about the same as Orbit: $0.51 against $0.53 on a medium task. What Orbit adds is that the steps can't be skipped.

The details are in [findings](../findings.md): "Session start-up tokens by source", "Orbit against plain Claude Code, 5 runs each" and "Plain Claude Code following Orbit's process".
