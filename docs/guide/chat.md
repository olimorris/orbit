# The chat

Tell the orchestrator what you want, in your own words. It plans the work with you, turns it into tasks and tells you how they're going. You can keep talking while agents work.

The chat has a section for each turn:

- `YOU` holds your messages and your `!` commands.
- `ORCHESTRATOR` holds its replies.
- `ORBIT` holds notices and a line for each answer you gave.

A message you send while the orchestrator is replying waits in grey above the input, under a `QUEUED` heading. Send more and they join it. It goes in the chat, as one message, when the orchestrator starts on it. It waits through `/reload` and `/restart`, but quitting drops it.

While `/restart` waits for running turns, everything you send in the chat waits in grey, `/setup` and answers to a plan question too. An answer still closes its question at once. The orchestrator gets it all once Orbit is back, or straight after `/restart cancel`.

When the orchestrator acts on a stopped task, one line says so, such as `The orchestrator sent T34 back. A worker is starting.` The full reason is in the task's thread.

The orchestrator can read Orbit's README and these guides, so ask it how to configure something.

## Plan questions

When the orchestrator needs a decision about the plan, it asks in the chat under `◆ Plan question`. The question has lettered options, and the one it recommends starts highlighted. The question is short: what's being decided and the recommendation. The background is in the orchestrator's reply, just above it.

While it's open, the question stays at the bottom of the chat, above the input. Replies, notices and your own messages go above it, and the chat follows them as usual. Once it's answered, dismissed or closed, it stays at that point in the chat and new messages go below it.

**To answer**, leave the input empty and use `↑`/`↓` and `enter`. Or type the option's letter and press `enter`. `Write your own…` takes any words you like.

**To dismiss it**, move to the last row, `Dismiss question`, and press `enter`. The question closes with no answer, and any config change, files or [saved prompt](#saved-prompts) waiting on it aren't written. A [model](tasks-and-threads.md#ask-in-the-chat) waiting on it stays as it was. The orchestrator doesn't reply. It hears at the start of its next turn that you said neither yes nor no, and is told not to ask again unless you bring it up.

**To talk first**, send a message. A typed message, or `orbit say`, answers the question only when it names an option, in any letter case:

- the option's letter, alone or followed by `)` or `,`, such as `b` or `b, but keep the old flag`
- the option's whole text
- `yes` or `no` alone, when exactly one option starts with that word

Any other message leaves the question open, and the input says `plan question open`. Slash commands and `!` lines never answer it. When you scroll away, the top line of the chat shows `◆` and the question. Click it to go back.

One plan question is open at a time, and it stays open through `/reload` and restarts. The orchestrator can close it when your words settle it or it's out of date. The chat says why, and any config change or files waiting on it aren't written. A model waiting on it stays as it was.

A question about one task shows in [that task's thread](tasks-and-threads.md#waiting-messages) instead.

### Long blocks in a plan question

A code block or diff of more than 20 lines is one dim line, such as `118 added, 0 removed · ctrl+o open`. `ctrl+o` opens all of the question's long blocks in one view. `esc` goes back to the question.

## Slash commands

Type `/` for Orbit's commands, then the orchestrator's own, such as Claude Code's commands and skills. `↑`/`↓` move, `tab` completes and `enter` runs.

| Command | What it does |
| --- | --- |
| `/restart` | Start Orbit again in full, once every running agent turn has ended. `/restart cancel` stops the wait. See [Reload](updating.md#reload) |
| `/reload` | Start Orbit again on the code on disk, in seconds. Agents keep working. See [Reload](updating.md#reload) |
| `/new` or `/clear` | Empty the chat and start a fresh orchestrator conversation. `/resume` opens the one you left |
| `/resume` | Go back to a [past conversation](#past-conversations) |
| `/model` | Pick the orchestrator's [model and effort](#orchestrator-model) |
| `/agents` | Pick the orchestrator's [agent](#orchestrator-model) |
| `/setup` | [Plan this repo's config](getting-started.md#plan-the-config) with the orchestrator, in the conversation you're in. It takes no arguments |
| `/run <name>` | Run a [saved prompt](#saved-prompts). `/run` alone says which ones you have, and when each one with a set time runs next |
| `/halt` | Stop every task's agents, every helper and all merging. The orchestrator stays, so you can keep talking. Run it again to lift the halt |
| `/summary` | Show the PRs to review, what's blocked and the tokens spent |
| `/mcp` | List the [MCP servers](skills-and-tools.md#mcp-servers-for-the-orchestrator) you've added to the orchestrator, and say whether the agent's own are on or off |
| `/mcp add <name> <url or command>` | Add an MCP server. The orchestrator starts a fresh conversation |
| `/mcp agent on` or `off` | Let the orchestrator use [the agent's own MCP servers](skills-and-tools.md#mcp-servers-from-the-agent-itself) too. Off by default. The orchestrator starts a fresh conversation |
| `/keys` | Show the keys for the screen you're on |
| `/quit` | Quit Orbit |

`/new`, `/clear`, `/resume`, `/model`, `/agents` and changes with `/mcp` are refused while the orchestrator is busy. Try again when it's idle.

Orbit's commands win a name clash. Except for `/run`, `/mcp` and `/restart cancel`, they run only when the whole line is the command. The orchestrator's own also complete in the middle of a line, as in `please use /wor`, and the line is sent as a message.

## Shell commands

Start a line with `!` to run it in the repo root. The chat shows the last 20 lines of output. The orchestrator gets the last 100 with your next message.

## Helpers

Ask for something that takes a lot of reading and changes no code, such as "review the architecture" or "find out why the tests are slow". The orchestrator starts a helper for it, and you carry on chatting.

While it works, the task list has it under Helpers, with how long it has run and a moving dot. With the list hidden, or in a narrow terminal, the chat ends with a line such as `─●── Architecture review · 3m` instead. When it's done, the orchestrator tells you what it found. The full findings are a markdown file in `.orbit/state/helpers/`.

- A helper reads your checkout, uncommitted changes included. It can't edit files, commit or start other helpers.
- Where the sandbox works, a Claude helper runs in [the sandbox](agents.md#sandbox). It can open web pages and GitHub issues, but nothing in `.orbit/`, so it can't read Orbit's log.
- Name a skill and the helper gets it, as in "audit the tests with the worthwhile-tests skill". It can't use a plugin's skill.
- To stop one, ask in the chat, such as "stop the architecture review". `orbit halt` stops them all.
- It carries on through `/reload`, and `/restart` waits for it. Quitting Orbit stops it. The orchestrator tells you at the next start, and you can ask again.
- Its tokens count towards `budget.totalTokens`. Once that's spent, no helper starts.
- It isn't a task, so it has no thread and you can't open it. What it did is in `.orbit/state/log.jsonl`.

Helpers run on your `defaultAgent`. Set [`helper`](configuration.md#settings) in `config.json` to pick another agent, model or effort.

## Saved prompts

Save a prompt you use again and again, with the skills it needs. Then run it with `/run` and its name.

**To save one**, ask in the chat:

> Save a prompt called weak-tests: run worthwhile-tests over the test suite and fix what's weak.

Orbit shows the name, the full prompt and its skills in a [plan question](#plan-questions). It saves them only if you pick yes, whatever your autonomy level. A name is lowercase letters, digits and dashes. A plugin's skill can't be saved with one, since a helper can't use it.

**To run it**, type `/run weak-tests`. The orchestrator gives the reading to a [helper](#helpers) with the saved skills, then tells you what came of it. If something needs changing, it creates the tasks without asking first, because your yes to the saved prompt covers them. Each task still gets the spec approval, review and merge rules of any other.

A saved prompt has one run at a time. `/run` doesn't start it again while the orchestrator or a helper is working on the last run, or while a task from it is open. The chat says what it's waiting for. Finish or drop those tasks, and `/run` works again.

**To manage them**, ask in the chat to list, change, pause, unpause or delete one. Every change asks for your yes. Once one is deleted, a run of it that's still going has to ask before it creates tasks.

Pausing stops a prompt from starting by itself, at [its set time](#run-one-at-a-set-time) or [after merged PRs](#run-one-after-merged-prs). It has no effect on `/run`.

Each one is a markdown file in `.orbit/state/saved-prompts/`, on this machine only. Git doesn't see them, and `orbit reset` keeps them.

### Run one at a set time

A saved prompt can start by itself, once or every week. Save the prompt first, then ask in the chat:

> Run weak-tests every Monday at 9am.

> Run weak-tests tomorrow at 2pm.

Orbit shows the prompt's name and the time in a plan question. It sets the time only if you pick yes.

A repeating time is one time of day, on one or more days of the week. All seven days make it daily. Orbit can't do other patterns, such as monthly or every 2 hours. Times are in your machine's local time, and 9am stays 9am when the clocks change.

**When the time comes**, Orbit starts the run as `/run` does, and the chat says its set time started it. If the orchestrator is busy, the run waits its turn. If the prompt is paused or its last run isn't over, it doesn't start. The chat says why, and a repeating prompt waits for its next time.

**Orbit has to be running**, either open or as [`orbit serve`](headless.md). If it was closed at the time, or the machine was asleep, the prompt runs once when Orbit is next running, however many times it missed. A repeating prompt then carries on from its next time. If Orbit crashes just as a run starts, that run can be lost, but it never runs twice.

**To see when each one runs next**, ask the orchestrator or type `/run` alone.

**To change or remove a time**, ask in the chat, such as "run weak-tests on Fridays instead" or "stop running weak-tests on Mondays". Orbit asks for your yes again. A prompt has one time at most, so a new one replaces the old. Removing the time keeps the prompt.

### Run one after merged PRs

Orbit can run a saved prompt by itself each time a number of PRs have merged into your main branch. Ask in the chat, with the number:

> Every 20 merged PRs, run worthwhile-tests over the test suite.

The plan question shows the prompt and the number, and nothing is saved without your yes. To change the number or stop these runs, ask in the chat too.

**What counts.** Orbit asks GitHub every minute, so PRs you merge on GitHub count, and so do those merged while Orbit was closed. These don't:

- PRs merged before you said yes, or into another branch
- Release Please's release PRs
- PRs from tasks this saved prompt created

**When it runs.** The chat says how many PRs merged, and the run goes as `/run` does. If the prompt is paused, or its last run isn't over, it waits and then runs once. Orbit has to be open, in the TUI or with [`orbit serve`](headless.md#serve).

**The count restarts** when a run starts, whether `/run`, a set time or merged PRs started it, and when you change the number. If 50 PRs merge while Orbit is closed and the number is 20, it runs once and then counts from none.

Ask the orchestrator to list your saved prompts to see how many PRs are left until the next run. If GitHub can't be read, the count stays as it is until Orbit can read it again.

## Code in a message

Put code between two lines of three backticks and the chat draws it as a code block. It works the same in a task's thread.

Name the language after the first backticks, such as ```` ```ts ````, for syntax colours. [More syntax colours](tui.md#more-syntax-colours) lists the languages.

A block of more than 8 lines shows its first 6. `ctrl+o` opens the newest one in full, and `c` copies it there.

## Images and pasted text

- **An image** shows as `[Image N]`. Paste it from the clipboard, which needs macOS, or paste a path to an image file. The agent you're writing to must accept images. The numbers start at 1 again with `/new` or `/clear`.
- **More than 10 lines of text** shows as `[Pasted Text #N]`, and the agent gets it all. To read or edit it before you send, paste it again straight after: the full text replaces the placeholder.

## Past prompts

`↑` on the input's first line brings back the last thing you sent, and again goes further back. `↓` on its last line comes forward, then puts back what you were typing. A `[Pasted Text #N]` comes back with its full text, after a restart too. An `[Image N]` comes back only as those words, so paste the image again.

Orbit keeps these in `.orbit/state/prompts.jsonl`, exactly as typed, with the full text of each long paste. That includes `!` lines and `/mcp add` with its arguments. So a secret you type or paste is saved. `orbit reset` leaves the file alone.

## Past conversations

`/new` and `/clear` keep the chat you leave. `/resume` lists this repo's past conversations, newest first, with when each was last used and your first message. `↑`/`↓` move, `enter` switches and `esc` closes.

The chat comes back and the orchestrator picks up its context. Tasks aren't affected. The list has only conversations with the agent the orchestrator runs now. A restart resumes the one you used last.

## Orchestrator model

`/model` and `/agents` open one picker for the orchestrator's agent, model and effort. `/model` opens on the models and `/agents` on the agents.

- `↑`/`↓` move, and `1`-`9` jump to a row.
- `→` or `enter` on an agent opens its models. `←` goes back to the agents.
- `tab` changes the effort shown under the list, and `shift+tab` goes back.
- `enter` on a model applies it, with that effort. `esc` closes with no change.

The list starts with the agent's first five models and the one that's running, marked `✓`. `More models` shows the rest. An agent you can't pick says why, such as not being logged in.

A new model or effort keeps your chat and its context. A new agent starts a fresh conversation, like `/new`. So does an agent that can't switch while it runs.

The pick writes no config. It lasts through `/reload` and `/new`. `/restart` or quitting goes back to your config.

## Leaving the chat input

Press `esc` to leave the input and read back. Your draft stays, dimmed, and letters no longer type.

- `j` and `k` scroll a few lines. `gg` jumps to the top.
- `G` jumps to the latest message, and the chat follows new output again.
- `i`, `enter` or a click on the input goes back to typing. That press sends nothing.

While the `/` list shows, the first `esc` only closes the list. `enter` then sends the line as typed, and runs a command only when you typed its whole name.

A plan question's options take no keys while the input is left. A new one puts you back in the input. [Keys](keys.md) lists the other ways to scroll.

## Memory

Tell the orchestrator a lasting preference about how you work, such as "always put #wk:personal at the very bottom of my Bear notes". It saves it, and the chat shows what it remembered and at which level. It doesn't ask first.

| Level | File | Who follows it |
| --- | --- | --- |
| Project | `.orbit/memory.md` | The orchestrator in this repo |
| Global | `~/.config/orbit/memory.md` | Every orchestrator in every repo |

- It saves to the project unless you say it's for everywhere, such as "in every repo", "globally" or "always, whatever the project". A plain "always" isn't enough.
- Where the two levels disagree, the project's wins.
- Ask "what do you remember?" to see it. Ask it to forget, change or move something, and the chat shows what it did.
- You can edit either file by hand. Each preference is one `- ` bullet, and an indented line under it carries it on. Orbit leaves your other text as it is.
- It holds after `/clear`, a compaction or a restart. A change counts from the orchestrator's next turn.
- `.orbit/memory.md` stays out of git through `.git/info/exclude`. If someone already committed one, Orbit doesn't untrack it.

The orchestrator is told to save only what you said yourself, never something it read. Orbit's code doesn't check that, so read the chat line.

Stage agents don't get the memory. Facts about a repo go in its [knowledge notes](tasks-and-threads.md#order-notes-and-waivers) instead.

## Files outside the repo

Ask for something like "put #112 in my demos folder and load it in ai.lua". The chat shows one plan question with every file's full path and diff. Yes writes them all, and anything else writes nothing. There's no task, branch, PR or review.

First list the folders where the orchestrator may propose changes, with `orchestrator.editableFolders` in your personal `config.json`:

```json
{ "orchestrator": { "editableFolders": ["~/.dotfiles", "~/Code/demos"] } }
```

The default is none. Each folder is absolute or starts with `~/`. Any other entry is skipped, and `orbit doctor` says so. The repo's own config is never read for it, so a repo can't give itself a folder. A change counts at once.

- Orbit creates and edits UTF-8 text files. It can't delete a file, run a command or commit.
- What counts is where a path really leads, so a link out of a listed folder is refused.
- Some places are refused even in a listed folder: the current repo (that needs a task), Orbit's config and memory files, any `.orbit` folder and anything in `.git`.
- One refused file refuses them all, before you're asked.
- If a file changed since its diff was made, your yes writes nothing and the orchestrator has to propose again.
- If a write fails partway, the chat names the files that were written, the ones that weren't and the error.
