# Tasks and threads

The Tasks tab lists your tasks: Needs you, Running, Queued and Done. Each task has a thread. It shows each version of the spec with what changed since the one before, even when specs advance on their own, and holds every message that needs you, your answers and each stage move. Each stage is a section under its own thin divider, such as `── build · round 2 ───── 22:09 ──`, and each review leads with its verdict. Your messages and the replies sit under plain names, `You`, `Orchestrator` and `Worker`, with the time. A reply shows with your question, above the divider, even when a stage started before it arrived. Lines that are new since you last looked carry a yellow bar in the margin.

A thread's header is the task's ID and title, then its ladder of stages. Once the task has a PR, its number follows the ID, `T259 (#441)`, and a click on `#441` opens the PR. A task that isn't working adds a line saying where it stands (`✓ Done · merged`, `◌ Queued after T3`). A working task has none: the ladder shows its stage.

Threads show **quiet** by default: one line per stage and no tool calls. `f` switches to full. Either way a long brief, spec, build summary or review shows its first three lines, then `▸ 12 more lines`. [Press `space` or click to open one](#opening-a-long-item). When the thread is taller than the screen, a row above it says where you are, such as `Spec v1 · lines 1–26 of 52`. Scroll with `ctrl+d`, `ctrl+u`, page up and down, `home` and `end`.

Press `/` in a thread to pick a command for its task from a list, such as `/model`, `/spec` or `/cost`. See [a task's commands](tui.md#a-tasks-commands).

## How a finished task got there

A done or dropped task's thread ends with its outcome, then the path it took:

```
✓ Merged by Orbit: the merge gate passed.  12:40
spec → build → review ✗ → build → review ✓ → merge
↗ src/merge/forge.ts:186: stateChecks ignores the failed flag whenever …
```

A review has `✓` when every reviewer passed it, and `✗` when any didn't. Under the path is a line for each time the task went back to build, saying why: the failed check, the orchestrator's note or the review's first finding. A return with no saved reason has no line.

Click a line that starts with `↗` to go to the review that sent the task back, open in the thread. Tasks that finished before Orbit had this show it too.

## A task's skills

Ask for a skill in the chat, such as "use the pdf skill for this", and the orchestrator gives it to that task. With `orchestrator.useRelevantSkills` on, it can also pick one itself when it clearly fits. It's off by default. The worker gets it unless the orchestrator names other roles. The thread says who got what, under the brief:

```
Skills: pdf (worker), code-review (reviewer)
```

The line shows and hides with the brief, so press `f` if the quiet view hides it. A task with no skills of its own has no line. A recreated task keeps its skills. A plugin's skill, such as `engineering:tdd`, works when [the plugin is on](configuration.md#plugins) for that role. If it's off, no task is created and the orchestrator is told which entry turns it on. [Configuration](configuration.md) says which skills an agent can load.

## Opening a long item

Briefs, specs, build summaries and reviews can run to pages, so each shows its first three lines and folds the rest. Click one to open it where it is, and click again to close it.

From the keyboard, press `space` in a thread. A `›` marks the newest:

```
── spec ─────────────────────────────── 16:40 ──

  Spec v1 · replaced
  What to build
  One class that owns an agent process and its session.
  Acceptance criteria
  ▸ 14 more lines

› Spec v2 · 2 added, 1 removed
  What to build
  One class that owns an agent process and its session.
  Acceptance criteria
  ▸ 16 more lines
```

`↑`/`↓` or `j`/`k` now move between these items, not between tasks. `space` opens the marked one, so a double tap opens the newest. An open one ends `▾ less`, and `space` closes it. `esc` clears the mark and leaves what you opened open. So does replying or leaving the thread.

- **A spec** opens with its criteria, owned paths and checks, and what changed since the version before. An older one says it was replaced.
- **A review** opens with its whole summary, then its notes, each beside the file and line it's about. With several reviewers, each opens on its own.
- **A spec waiting for your approval** is already open. It folds once you've answered.

To go straight to one, type `/spec` for the latest spec or `/review` for the newest round's reviews. On the Orbit tab, `o` does the same as `/review` for the selected task. If the quiet view hides what you asked for, the thread switches to full.

Items stay open until you close them or restart Orbit. The mark only goes to what the thread shows, so press `f` to reach rounds the quiet view hides.

With a question open, `space` on `Write your own…` types a space. On any other row it starts the mark, and the question's options get `↑`/`↓` and `enter` back after `esc`. The letter of `Write your own…` clears the mark and moves to that row.

## Walkthrough of a waiting PR

When a PR waits for your approval, the key row in its thread shows `w walkthrough`. Press `w` to read the change as about 3 to 5 numbered steps. Each has a title, a plain explanation of what changed and why, and its key lines as diffs, under their file's path. It scrolls like a thread. `w` or `esc` goes back.

Each diff line has its line number and its `+` or `-`. A removed line shows the old file's number, and the others the new file's. Added lines are on green and removed lines on red. Where one line replaces another, the words that differ are brighter. TypeScript, TSX, JavaScript, Markdown and Zig are syntax coloured. With [`tui.downloadParsers`](configuration.md#more-syntax-colours) on, so are Bash, C, CSS, Go, HTML, Java, JSON, Lua, Python, Ruby, Rust and YAML. All the colours come from your terminal's palette. A walkthrough made before line numbers were added shows none.

The worker writes the steps when it hands in. The lines come from git. If a later commit changes the PR and brings no new walkthrough, `w` disappears. A clean rebase keeps it. A commit pushed to GitHub while the PR already waits is noticed only when Orbit next runs it through the merge gate.

## Commenting on a line

With a spec [open in the thread](#opening-a-long-item), or in the walkthrough (`w`), press `n`. The first line in view is highlighted. With two specs open, it's the marked one's, or else the top one's. `↑`/`↓` or `j`/`k` move it over every heading, line of text, criterion, owned path and diff line. A spec's checks and removed lines can't be picked.

Press `enter`, type your note and press `enter` again. Your comment is at the end of the thread:

```
On Spec v2, Acceptance criteria:
> 2. The picked line, in full.

Your note.
```

A walkthrough comment names the step, such as `On the walkthrough, step 2, src/tui/app.tsx:120:` for a diff line. The line number is left out when Orbit can't tell which line of the file it is.

It's an ordinary reply, so it goes where a reply goes: to the spec agent while the task is at spec, and otherwise as [Waiting messages](#waiting-messages) says. A comment on a spec made after that doesn't reopen the spec. `esc` steps back one level: from typing to picking, from picking to the thread or the walkthrough.

## Opening the files in your editor

Press `E` in a task's thread to open every file it changed in your own editor, with your language server and search. The files come from the task's worktree, committed or not. Files the task deleted are left out. In an open [walkthrough](#walkthrough-of-a-waiting-pr), `E` opens only the file of the first diff line in view, at that line. While you pick a line with `n`, it's the picked line.

- **A terminal editor**, such as Neovim or Vim, takes over the screen. Quit it and you're back in the same place. Agents keep working meanwhile. Orbit sends no notifications until you're back, and a reload or restart that comes due waits.
- **An editor with its own window**, such as VS Code or Zed, opens the task's folder and the files beside Orbit.
- **Neovim** opens read-only. From a thread, its quickfix list has an entry for each change, so `:cnext` steps through them. A walkthrough opens the one file with no list.

It's for reading: Orbit doesn't pick up edits made there, and a line on the input's rule says so. The files are the ones the task's agents work on, so an edit you save can still end up in their way.

With no worktree, or no changed file to open, one line says why and no editor starts. [Your editor](configuration.md#your-editor) says how to pick the editor.

## Waiting messages

- The message waiting on you is pinned above the keys, in a **dock** with its evidence: a held PR's size, checks, reviewers, risk and link, a block's failing command, first errors, rounds and owned paths, or a spec's size and what changed since the last version. Why a PR is held isn't in the dock: each reason is a line in the thread, under the merge stage's heading. When the PR has commits no reviewer saw, the reviews say `before the latest changes`. Click the PR's `#N` to open it. The thread scrolls above the dock. Once you send a message in the thread, the dock goes, and the ask and its details are in the thread where it was asked, above your message. The answer keys work as before. A new ask is pinned in full. A question stays pinned until it's answered. A task being worked has no dock. Its thread ends with a **live line**: the agent and model working on it, the round and time on the step, like `▸ claude (opus-5.6) · round 1 · 2m51s`. In review with several reviewers it names each one. When the step's name differs from the stage's, it comes after the agent: `▸ claude (opus-5.6) · research · round 2 · 3m12s`. The live line scrolls with the thread, so it leaves the screen when you scroll up. When the thread has no live line, its header names the agent instead, at the right of the stages. Both show the model the session really runs once it has started. Before that, or when the agent gives no usable name, they show the config's label. Each reviewer's part follows its own session.
- Answer a message by pressing its key. The keys it offers show under it, each with what it does.
- A task whose checks still fail, after its fix rounds or after review fixes, also offers `e`, run checks again. Use it when the failure wasn't the work's fault, such as a flaky test. Orbit runs the checks in the task's worktree with no worker turn and no round counted. If they pass, it commits and the task goes to review. If they fail, the message comes back with the new output.
- Or write a reply. The message stays open until you answer it or a newer one replaces it.
- In the spec stage, your reply goes to the spec agent. After that, it goes to the orchestrator. At `hands-on`, a reply on a build stage goes to the worker, unless the orchestrator's question is open. The input says who it goes to, and the worker's answer shows in the thread. See [Messaging a worker](#messaging-a-worker).
- The orchestrator can ask you a question in a stopped task's thread, with lettered options. They show in the dock as rows, `a) text`, `b) text`, then a last row with the next letter, like `c) Write your own…`. The highlighted row has a `› ` marker. The option the orchestrator recommends starts highlighted and ends with `(recommended)`. `↑`/`↓` or `j`/`k` move the highlight, and `enter` sends the highlighted option's letter and text, like `a) Yes`. Or press an option's letter to answer at once. The last row's letter sends nothing: it moves to that row, so you can type. While the question is open, those keys don't do their usual jobs, such as moving between tasks, or `c` or `d`. It has no approve or reject. To answer in words, like `b, but keep the old flag`, press `i` or the letter of `Write your own…`, or move down to it, and type on the row: every key types there, `j`, `k`, `q` and space too. `enter` sends the words, and does nothing on an empty row. `↑`/`↓` move off the row, and `esc` leaves it without sending. The letters `i`, `j`, `k` and `q` never answer by themselves, even when the question has options up to them. Pick those rows with the arrows and `enter`. The chat shows only a one-line pointer to the thread, like "T3 needs an answer in its thread". A task holds one open question at a time. When you answer, the message it replaced shows again.
- The orchestrator can also ask about the plan, with no task. This plan question shows in the chat under `◆ Plan question`, with its lettered options and the orchestrator's recommendation. It isn't in the Tasks tab. While it's open, the input says `plan question open` and the options show as the same picker rows as in a thread. With the input empty, `↑`/`↓` move and `enter` sends the highlighted option's letter and text, like `a) Yes`. Letters type into the input, `j` and `k` included, so type `b` and press `enter` to answer b. On `Write your own…`, type your words and press `enter`. Typing `/` or `!` on an option row goes to the input.
- A plan question stays open until you really answer it, through `/reload` and restarts. Picking an option answers it, and so do words from `Write your own…`, whatever they say. A message from the input, or `orbit say`, answers it only when it names an option. Ignoring case and outer spaces, that's an option's letter, alone or followed by `)` or `,` (`b`, `b)`, `b, but keep the old flag`), an option's whole text, or `yes` or `no` alone when exactly one option starts with that word. Any other message is a normal chat message: the question stays, along with any config change waiting on it, and the chat follows the reply. The orchestrator can close the question when your words settle it or make it out of date. The chat then says why in a line, and nothing is written. Slash commands and `!` lines run as usual and don't answer it. One is open at a time. Headless, `orbit chat` prints it and `orbit say` sends your message.

| Waiting message | `a` | `r` | `e` |
| --- | --- | --- | --- |
| A spec to approve | approve | reject, which drops the task | |
| A stage with `advance: approve` | approve | reject, which drops the task | |
| A blocked task | retry | drop | |
| Reviewers still want changes | open PR anyway | stop | |
| Checks still fail | open PR anyway | stop | run checks again |
| A held PR | merge | leave it | |

A retry starts the task's rounds, reviews and send-backs again. A stage gets 2 fix rounds to pass. The orchestrator can send a task back twice.

## Messaging a worker

At `hands-on` [autonomy](configuration.md#autonomy), your reply on a build stage goes straight to the task's worker, unless the orchestrator has a question open on the task. Orbit's code sends it, so the orchestrator isn't woken. It reads your words in its next updates.

- A worker mid-turn gets the message when its turn ends, and has to hand in again.
- A task stopped at build gets a turn for it. If the worker changes no files, the task stays as it was. If it does, the checks run as usual.
- Reviewers and the held-PR message include what you told the worker.
- A message changes no owned path or acceptance criterion.

## Branches and rebases

A task starts from the default branch on `origin`, so you don't need to pull. A task that builds on another starts from that task's branch, until that work is merged. Then it starts from the default branch too. If a merge conflicts, the task's worker resolves it. When a merge makes another task's held PR conflict, Orbit rebases that PR at once, its worker resolves the conflicts, and the PR goes through the merge gate again. If you approve the PR just as that rebase starts, the chat says the merge waits, and your approval counts once the rebase ends. If the rebase fails, nothing merges and the task asks you again. The same happens when the base moves some other way, such as a PR you merge on GitHub: Orbit checks every 5 minutes. A waiting task whose own PR you merge on GitHub shows as done within about 15 seconds ([Merging on GitHub](merging.md#merging-on-github)). A PR whose branch on origin has commits the task lacks is left as it is, and so is one GitHub hasn't yet said conflicts.

When a task stopped at build is sent back or you retry it, Orbit first rebases its branch onto the base on origin, so the worker sees what has landed since. The worker resolves any conflicts, then carries on. If the rebase fails, the task blocks and says why. A task built on one unmerged task's branch isn't rebased.

## Owned paths

A worker can only edit the paths its task owns. When it needs another file, the task blocks. The orchestrator can add the path and send the task back. It can also widen the paths of a task waiting on you. Your message stays open. Reviewers are told about each added path and the reason for it. When a file is renamed on main, open tasks' owned paths follow the rename, and the task's thread says so.

## Order, notes and waivers

Queued tasks start in ID order, as workers come free. A task that shares owned paths with a running one lets the tasks that share none go first. It then starts if a worker would otherwise sit idle. With [`workers.sharePaths`](configuration.md#settings) off, it waits for its paths instead.

Ask the orchestrator to run a queued task first, and it goes ahead of the others. It still waits for the tasks it builds on and a free worker. If it shares paths with a running task, tasks that share none still start before it. It then gets the next free worker ahead of any other task that shares paths, or waits for its paths with `workers.sharePaths` off.

Agents share notes about the repo, such as findings and decisions, in `.orbit/state/knowledge/`. Orbit ships a skill that tells them what belongs there, what goes in the orchestrator's [memory](configuration.md#memory) and what not to save. There's nothing to install. A `research` stage's report is saved there too.

The orchestrator can also waive one of a spec's acceptance criteria, with a reason. It's recorded in the task's spec and thread. Reviewers then don't ask for that work, and if the PR is held for you, the message lists it under **Waivers**.

## Reviewing one task's spec

Specs can go straight to build (`advance: auto`) or to the orchestrator first (`advance: delegate`). To review one yourself, tell the orchestrator in the chat, such as "I want to review the spec". Say it when you ask for the task, or any time before its spec moves on.

That spec then waits in the task's thread for you to approve, reject or reply. This beats `auto` and `delegate`, and a revised spec waits for you too. Other tasks carry on as your config says. Once a task is past its spec, it's too late to ask.

## The spec agent and your checkout

The spec agent runs in your checkout. The spec step fails if files change there or HEAD moves during its turn, even when the change is yours. Orbit leaves your files as they are. Its own update of your base branch after a merge doesn't count, even if Orbit reloads during the turn.

## An agent stuck in a loop

Orbit watches each stage agent's tool calls. If an agent makes the same call (same tool, same input) a 4th time, Orbit interrupts its turn and tells it to try something else. At the 8th, Orbit stops the stage and blocks the task. The thread says which call repeated and how often, such as `The reviewer ran "bun test" 8 times with the same input, so Orbit stopped the review stage.` Retry the task once you've seen why. A file edit resets the counts, so running tests again after a change never trips it.

## An agent that hangs or stops

- A start that takes more than 2 minutes fails.
- A turn where the agent sends nothing for 30 minutes is stopped, and the task blocks with that reason.
- A turn that ends with `refusal`, `max_tokens` or `max_turn_requests` fails and names the reason.
- When an agent crashes, the error carries the end of its stderr. `.orbit/state/log.jsonl` has it too.
