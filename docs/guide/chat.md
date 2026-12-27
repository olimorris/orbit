# The chat

## In the chat

The chat is in sections by turn: `YOU`, `ORCHESTRATOR` and `ORBIT`, each with its time. Your `!` commands sit under `YOU`. Orbit's notices and the record of each answer you gave sit under `ORBIT`. When the orchestrator sends a task back, overrules a reviewer, drops or recreates a task or widens its paths, the chat says so in one short line, such as `The orchestrator sent T34 back. A worker is starting.`. The full note or reason is in the task's thread.

A new plan question scrolls into view with all its options, and stays there, even as more output arrives, until you send a message or it closes. It takes focus for its picker, even if you'd left the input. A draft you'd typed is left alone, and the picker takes `↑`/`↓` and `enter` once the input is empty. Letters type into the input, `j` and `k` included. While the question is open, the input says `plan question open`. You can chat about other things meanwhile: a message that names no option leaves the question open, and the chat follows the reply. The question may scroll away, and `↑`/`↓` and `enter` still work its picker. See [what answers it](tasks-and-threads.md#waiting-messages). Once it's answered or closed, the chat follows the latest output again.

While an open plan question is scrolled out of view, the top line of the chat shows `◆` and the question, cut to fit. Click it to go back to the question, with its options in view and the input ready for your answer. A draft stays in the input. The line goes once any of the question is in view, and when it's answered or closed.

The orchestrator can read Orbit's README and guides, so ask it how to configure something.

## Helpers

Ask for something that takes a lot of reading and changes no code: an audit, some research or the cause of a bug. For example, "review the architecture" or "audit the tests with the worthwhile-tests skill". The orchestrator starts a helper for it, and you carry on chatting.

While a helper works, the chat ends with a line for it: `⠋ Architecture review · 3m12s · Read src/runtime.ts`. The end of the line is its current step, so you can tell how it's getting on. When there's little room, the step is cut or left out first. When it's done the line goes, and the orchestrator tells you what it found. The full findings are a markdown file in `.orbit/state/helpers/`.

- A helper reads your checkout, uncommitted changes included. It can't edit files, commit or start other helpers.
- It isn't a task, so it has no thread and no place in the Tasks tab. `.orbit/state/log.jsonl` has what it did.
- Name a skill and the helper gets it. A plugin's skill can't be used.
- It carries on through a `/reload`, and `/restart` waits for it. If you quit Orbit, the helper stops. The orchestrator tells you at the next start, and you can ask for it again.
- To stop just one, ask in the chat, such as "stop the architecture review". Its line goes and the others carry on. `orbit halt` stops every helper.
- Its tokens count towards `budget.run`. Once that's spent, no helper starts.

Helpers run on your `defaultAgent`. Set [`helper`](configuration.md#settings) in `config.json` to pick another agent, model or effort.

## Code in a message

Put code between two lines of three backticks, and the chat draws it as a code block, in your messages as in the orchestrator's. The backtick lines don't show. The rest of your message stays as you typed it, and the agent gets exactly what you typed. Your messages and the agents' in a task's thread work the same way.

Name the language after the first backticks, such as ```` ```ts ````, and the block gets syntax colours once they're ready. TypeScript, TSX, JavaScript, Markdown and Zig work from the start. [More syntax colours](tui.md#more-syntax-colours) adds others. A block with no language stays dim.

A long line wraps, and copies as one line. A block of more than 8 lines shows its first 6 and counts the rest. `ctrl+o` opens the newest one in full in the chat, with long lines wrapped, and `c` copies it there.

## Long blocks in a plan question

A plan question shows each code block of 20 lines or fewer whole, with long lines wrapped. A longer block is one dim line, so the options stay close. A diff's line gives its counts, such as `118 added, 0 removed · ctrl+o open`. Any other block's gives its length, such as `40 lines · ctrl+o open`. A file's path stays above its diff.

`ctrl+o` opens all of the question's long blocks in one view, each under its file's path or the line before it. Long lines wrap there, so nothing is cut off. `↑/↓` or `j/k` scroll, `c` copies what the view shows with no line broken, and `esc` goes back to the question, with the same option highlighted. An answered question stays folded this way. Its line names `ctrl+o` while the key would open it, which is until a newer block folds.

## Slash commands

Type `/` for Orbit's commands, followed by the orchestrator's own, such as Claude Code's commands and skills:

| Command | What it does |
| --- | --- |
| `/restart` | Start Orbit again in full, once every running agent turn has ended. `/restart cancel` stops the wait. See [Reload](updating.md#reload) |
| `/reload` | Start Orbit again on the code on disk, in seconds. Agents keep working. See [Reload](updating.md#reload) |
| `/new` or `/clear` | Empty the chat, which brings back the ORBIT logo, and start a fresh orchestrator conversation. `/resume` opens the one you left. Refused while the orchestrator is busy, Orbit is reloading or in the demo |
| `/resume` | Go back to a [past conversation](#past-conversations) |
| `/model` | Pick the orchestrator's [model and effort](#orchestrator-model) |
| `/agents` | Pick the orchestrator's [agent](#orchestrator-model) |
| `/setup` | [Plan this repo's config](getting-started.md#plan-the-config) with the orchestrator, in the conversation you're in. It takes no arguments. The empty chat points to it until the repo is set up: you've run it, or a config file isn't just what `orbit init` writes. Refused in the demo |
| `/halt` | Stop the run and turn merging off. Run it again to lift the halt |
| `/summary` | Show the morning summary |
| `/mcp` | List the [MCP servers](skills-and-tools.md#mcp-servers-for-the-orchestrator) you've added to the orchestrator, and say whether the agent's own are on or off |
| `/mcp add <name> <url or command>` | Add an MCP server. The orchestrator starts a fresh conversation |
| `/mcp agent on` or `off` | Let the orchestrator use [the agent's own MCP servers](skills-and-tools.md#mcp-servers-from-the-agent-itself) too. Off by default. The orchestrator starts a fresh conversation |
| `/keys` | Show the keys for the screen you're on |
| `/quit` | Quit Orbit |

Picking one of the orchestrator's sends `/name args` to it as your message. Orbit's commands win a name clash.

The `/` list also opens on a `/word` anywhere in the line, such as `please use /wor`. Mid-line it offers only the orchestrator's own commands and skills. `tab` or `enter` completes just that word, and `enter` then sends the line as a message. Orbit's commands run only when the whole line is the command.

## Shell commands

Start a line with `!` to run it as a shell command in the repo root. The orchestrator sees the output with your next message.

## Images and pasted text

Paste an image into the chat or a thread reply and it shows as `[Image N]`. N counts every image pasted this session, so it tells you roughly how much context you're sending. It carries on after `/reload` and starts again at 1 with `/new` or `/clear`. Clipboard images need macOS. A pasted path to an image file works too. The agent you're writing to must accept images. Paste more than 10 lines of text and the input shows `[Pasted Text #N]`. The agent gets the whole text when you send. To read or edit the text first, paste it again straight after: the full text replaces the placeholder.

## Past conversations

`/new` and `/clear` keep the chat you leave. `/resume` opens a window of this repo's past orchestrator conversations, newest first, each with when it was last used and your first message. It lists only those with the agent the orchestrator runs now, and leaves out the one you're in.

`↑`/`↓` move, `enter` switches to the one you're on and `esc` closes. Its chat comes back and the orchestrator picks up its context. Tasks aren't affected. It's refused while the orchestrator is busy. A restart resumes the conversation you used last.

## Orchestrator model

`/model` and `/agents` open one picker for the orchestrator's agent, model and effort, with two views.

- **Agents** (`/agents`) has a numbered row per agent. It says `checking…` while an agent's list is read, or why the agent can't be opened, such as not being logged in.
- **Models** (`/model`) opens on the running agent's models, with the cursor on the running one and a `✓` after it. It lists the agent's first five models, and a `More models` row unfolds the rest in place.

`↑`/`↓` move and `1`-`9` jump to a row. `→` or `enter` on an agent opens its models, and `←` goes back to the agents. `tab` cycles the effort shown under the list, `enter` on a model applies it and `esc` closes the picker with no change. A long list scrolls inside the panel, and the heading, effort line and keys stay in view.

Changing only the model or effort sets it on the live session, so the chat and its context stay. Changing the agent starts a fresh conversation, like `/new`, and so does an agent that can't switch in its session.

The pick writes no config. It survives `/reload` and `/new`, and `/restart` or quitting goes back to your config. It's refused while the orchestrator is busy or Orbit is reloading. Both are Orbit's own commands, so they take the place of an agent's own `/model` in the `/` list. After an update that adds the in-session switch, `/restart` loads it. Until then `/model` starts a fresh conversation.

## Leaving the chat input

On Chat, `esc` leaves the input, so you can read back with `j` and `k`. Your draft stays as it is. While the input is left, its rule is faint, the cursor is gone and the draft is dim. Letters don't type.

- `j` scrolls down and `k` up, a few lines each. `ctrl+u`/`ctrl+d`, `PgUp`/`PgDn`, `Home`/`End` and `cmd+up`/`cmd+down` scroll too, even with a draft.
- `gg` jumps to the top of the chat and `G` to the latest message, where the chat follows new output again. Both work with a draft.
- `i`, `enter` or a click on the input goes back to typing. With `i` and `enter` the cursor is where it was. That press types and sends nothing.
- While the `/` list shows, the first `esc` only closes it. `enter` then sends the line as typed, and runs a command only when you typed its whole name. Edit the text to open the list again. The next `esc` leaves the input.
- An open plan question's picker takes no keys until you go back to the input. A new plan question puts you back in it.

## Memory

Tell the orchestrator a lasting preference about how you work, such as "always put #wk:personal at the very bottom of my Bear notes". It saves it, and the chat shows a line saying what it remembered and at which level. There's no yes/no question.

| Level | File | Who follows it |
| --- | --- | --- |
| Project | `.orbit/memory.md` | The orchestrator in this repo |
| Global | `~/.config/orbit/memory.md` | Every orchestrator in every repo |

- It saves to the project unless your words say it's for everywhere, such as "in every repo", "globally" or "always, whatever the project". A plain "always" isn't enough.
- So one repo can use one tag and another repo a different one. Where the two levels disagree, the project's wins.
- It holds after `/clear`, a compaction or a restart. An orchestrator already running picks up a change with its next turn.
- Ask "what do you remember?" to see it.
- Tell it to forget, change or move something, and the chat shows what it did. A move shows two lines: saved at the new level, then forgotten at the old one.
- You can edit either file by hand. Each preference is one `- ` bullet. You can wrap a long one: indented lines straight after it are part of it, unless they start a list item of their own. Orbit leaves your other text as it is, and keeps a symlinked file a symlink.
- `.orbit/memory.md` is yours, so Orbit keeps it out of git through `.git/info/exclude`. If someone already committed one, Orbit doesn't untrack it.

The orchestrator is told to save only what you said yourself, never something it read. Orbit's code doesn't check that, so read the chat line. Memory is how you like to work. Facts about a repo go in its knowledge notes instead. Stage agents don't get the memory.

## Files outside the repo

`writeFolders` in your personal `config.json` lists the folders where Orbit may write files outside the repo:

```json
{ "writeFolders": ["~/.dotfiles", "~/Code/demos"] }
```

Each is absolute or starts with `~/`. Any other entry is skipped, and `orbit doctor` says so. The default is none. `.orbit/workflow.yaml` and `.orbit/config.json` are never read for it, so a repo can't give itself a folder. A change counts at once.

With a folder listed, ask the orchestrator for something like "put #112 in my demos folder and load it in ai.lua". The chat shows one question with every file's full path and diff. Yes writes them all, anything else writes nothing. The question survives a `/reload` or a restart. There's no task, branch, PR or review.

- It creates and edits UTF-8 text files. It can't delete a file, run a command or commit.
- What counts is where a path really leads, after links. A link out of a listed folder is refused. Writing through a link keeps the link, and an edited script stays executable.
- These are refused even in a listed folder: anything in the current repo (that needs a task), Orbit's config and memory files, anything in a folder named `.orbit`, and `.git` with anything in it.
- One refused file refuses them all, before you're asked.
- When you say yes, Orbit checks every path and file again first. If one changed since the diff, it writes nothing and the orchestrator proposes again.
- If a write fails partway, the chat names the files that were written, the ones that weren't and the error.
