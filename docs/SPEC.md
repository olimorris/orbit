# Ratchet spec

The package and the command are both `ratchet`. It isn't published to npm.

Ratchet runs coding agents through a development lifecycle that you define. You plan a roadmap with an orchestrator agent. Ratchet then builds, reviews and delivers each feature while you're away. Agents do the work inside each stage. Code decides whether a task moves on.

Ratchet drives any agent that speaks the [Agent Client Protocol](https://agentclientprotocol.com) (ACP), so you can review with Codex and build with Claude in the same run. You watch it all in one TUI.

## Vision

You're the CEO. You set the vision and say what the output should look like.

The orchestrator is your chief of staff. It turns your vision into a plan and a definition of done, starts workers and gets the work delivered. It comes to you only for a major decision that needs your approval, or to show you the output. How much reaches you scales with the work: a small fix just merges, and a redesign comes to you.

You never talk to a worker. You can walk the floor and watch what a worker is doing, but you don't stop to talk to it.

Every leader runs things differently. That's why the lifecycle, its gates and how work gets approved are yours to set.

Every feature and fix is checked against this vision.

## Principles

- **Code decides, models advise.** An agent can recommend a move. A stage passes only when its checks, run by code, pass.
- **Every stage is configurable, none is optional.** The stages are fixed. What runs inside them is yours to set.
- **Any agent, one view.** Every agent is driven over ACP and shown in the same TUI.
- **Ratchet never runs a model loop itself.** All model work goes through an existing agent: Claude Code, Codex, OpenCode.
- **Plain files.** All state lives in files you can read and diff. There's no database.

## What the user does

1. Runs `ratchet` in any terminal. The TUI opens on the orchestrator chat, with the run beside it.
2. Plans with the orchestrator: a roadmap of features, written to `ROADMAP.md` in their repo. Each feature is split into tasks with dependencies.
3. Reviews each task's spec: its acceptance criteria and the paths it owns. Approves it.
4. Walks away. The orchestrator drives each approved task through build, review and merge, and reports back in the chat.
5. Answers anything waiting in Tasks: a spec to approve, a worker asking for a file it doesn't own, reviewers who disagree.
6. Reads the morning summary: PRs in review order, what's blocked and the tokens spent.

### The TUI

- The orchestrator chat is the centre of the TUI and never moves.
- Every task has its own **thread**: a small chat about that task alone. It holds the spec, every message that needs you, your answers, the replies they get and each stage move, so it's the task's record.
- `tab` switches between the chat and the **Tasks** tab. Tasks has the chat's layout: the open task's thread on the left, the list of tasks on the right where the task panel sits, and the input at the bottom. The list groups tasks as Needs you, Running (working), Queued, then Done (done and dropped). Each task shows once, however often it's retried. Done starts folded to its header, like `Done  28 · d to show`. `d` shows its tasks (`· d to hide`) and folds them again. It isn't saved, so every launch starts folded.
- A thread passes from agent to agent as its task moves: the spec agent, each build step's agent, then the reviewers. The thread's header is two lines. Line 1 sits on a band: the task's ID in its status colour, the title in bold, the stage in its colour, then the agent and model on it now. The position (like `2/12`, when the list is hidden) and the task's counted tokens over every stage (once it has any) sit at the right end, like `T2 Add login  build · claude (opus)          2/12 · 120k tokens`. A short line cuts the title, then drops the position, then the agent, then the tokens, before it cuts the stage. Line 2 says what's needed. With a message waiting on you it reads `◆ Needs you - <what>`, the message's title without its leading ID and task title, like `◆ Needs you - pr held for you`. Otherwise it shows the status mark and the state: `● Planning`, `● Writing the spec`, `● Building`, `● Reviewing`, `● Merging`, `◌ Queued`, `■ Blocked`, `✓ Done` or `✗ Dropped`. It's cut with `…`.
- A dim status line sits under the thread's header and stays there as the thread scrolls, in the cost view (`c`) too. It reads like `build → review, 2 fix rounds, 1 review, sent back 1× · waiting on you`. The first part is the stages from the thread's moves (a stage repeated in a row shows once), then any fix rounds, reviews and send-backs. The second is where the task stands: `queued after T2, T3`, `working in build (implement)`, `waiting on you`, `blocked: <note>`, `done PR <url>` or `dropped: <note>`. A task with no moves shows only where it stands. It comes from Ratchet's own state (the task record and its moves), never from anything an agent says in the thread. It never wraps. A long one cuts the history with `…` before where the task stands, and if that alone is too wide, it's clipped.
- In the spec stage you talk to the spec agent in the thread. It drafts the spec, revises it with you, and you approve it with `a`. The orchestrator only sees the approved spec. If you approve or reject a draft while the spec agent is revising it, the revision stands down: no new message, and the task and its approved spec stay as you decided.
- Anything else that needs you, such as a review or a request for a file, arrives in the task's thread as a message. Workers, reviewers and Ratchet send them. You answer with `a` or `r`. You can also write a reply, which leaves the message's choices open until you press one or a newer message replaces it. A reply goes to the orchestrator with the thread attached, and its answer lands in the same thread. The attached history leaves out progress lines, and gives each result its label, cut to 1500 characters.
- A thread reads in stage rounds. A stage move is a dim divider with the stage in its colour and the time (`── build · 15:42 ──`). The round's replies sit under it, in time order. So does what each stage agent handed in: a dim label (`Research notes`, `Design`, `Build summary` or `Review from codex · changes · medium risk`) with the markdown under it, and a review's findings as bullets. Spec drafts arrive as messages instead. A progress line a stage agent posted is one dim line, cut with `…` and ending with its time (`› Running the tests · 15:42`). `ratchet thread` prints both. Neither changes the task's status line. The current agent's tool calls fold into one dim line (`· 14 tool calls · t to show`). `t` lists the last 8, one line each, and `t` again folds them. It applies to the chat and every thread until you quit. A tool call is always one line: newlines and runs of whitespace become one space, and a long one is cut with `…`, in the chat too. An answered message collapses to one dim line with the answer and time (`✓ You approved the spec · 15:41`). The message waiting on you is always last, on a needs-you rail labelled "Needs you" with its time. A `── new ──` marker sits above the first event added since you last had the thread open. Ratchet saves that time per task (`seen` in the task's folder), so it survives a restart. A thread opens with the marker on the top line of its view, or at the bottom when there's nothing new. The keys sit on their own dim row, under a blank one, never touching the thread.
- Each answer leaves a one-line record in the chat. The thread holds the detail.
- Colours follow the terminal live: when it switches between light and dark, Ratchet reads the palette again and every band, dim colour and stage colour repaints.
- A task panel beside the chat has two views:
  - **Factory**, the default: your lifecycle drawn as a line of stations, with each task sitting at its current station.
  - **Dashboard**: a table of tasks.
- Each stage has its own colour, used on the stations, task markers, chat cards and the input's rule. Planning uses the same layout, tinted in the plan stage's colour.
- "Needs you" has its own colour, which no stage uses.
- Clicking a task in the task panel opens its thread in the Tasks tab, where you can watch its agent work.
- Factory shows each task as a compact chip, its status mark and ID. A task waiting on you has its ID in the needs-you colour, and a blocked one in red. The selected chip sits on a band. `j/k` follow the chips in the order you see them. Tasks waiting on you sort first. A stage shows at most two rows, then "+N". An empty stage collapses to one line.
- There are no modes. On the chat, keys always type into the input. The task panel takes them only once you click into it.
- You get into the task panel with a click, since you won't go there often. Clicking a task opens it. In the panel, the arrows (or `hjkl`) move between tasks: left and right along the rows, up and down between stations. `enter` opens a task, `v` switches Factory and Dashboard, and `esc` closes an open task, then goes back to typing.
- With a thread open and not replying, `c` shows what the task cost in place of the thread, and `c` or `esc` brings the thread back. There's one row for each stage or build step that used tokens, in order: spec, research, design, implement, review. A row has the step in its stage's colour, its counted tokens, its cache reads and the agents and models that ran it, like `claude/opus` (`-` for a task saved before models were recorded). A total row comes last. A task with no tokens yet shows one dim line saying so. Rows never wrap: the models are cut first. Moving to another task or starting a reply closes it.
- Tasks opens reading: `j/k` move between tasks, and `a` and `r` answer at once. `d` shows or folds the done and dropped tasks, and `j/k` skip them while folded. A done task's open thread stays open when folded, with no position in its header: from it, `k` goes to the last task in view and `j` to the first. `ctrl+d` and `ctrl+u` scroll the thread half a page. A done task's mark in the list is dim, like its "Done" group. `i` or `enter` starts a reply, and `esc` stops it. Decisions you can't undo never share keys with typing.
- A message that arrives while you type never takes focus. The Tasks count in the header updates. Nothing else interrupts you.
- Colours come from a theme file you can override. Ratchet draws on your terminal's own background and text colour, and maps stages to its 16 ANSI colours: plan 5, spec 4, build 6, review 13, merge 2, needs you 3, blocked 1, dim 8. The theme file isn't built yet.
- The header holds the `Chat` and `Tasks (N)` tabs on the left, and `halted` while Ratchet is halted. The tab you're on sits on a band, and a click on a tab switches to it. N counts the tasks waiting on you, in red, since each needs a decision from you. On the right, only the `? keys` hint. The task panel's `Factory` and `Dashboard` are tabs the same way.
- There's no status bar at the bottom. The input is the last thing on screen. Its top rule takes the stage tint while you type there and goes dim when keys act elsewhere. The rule's right end holds tasks working, the orchestrator's adapter and model, the tokens in its context window now, and how full that window is, like `⠋ 3 working · claude (opus) · 45k tokens · 5% context`. Tasks working show only when the Factory panel is hidden, since the Factory already shows them. A short rule drops tasks working first, then the adapter and model, then the context part. The tokens stay, shortened like `45k` and `1.2M`. The tokens are the latest `used` from the agent's `usage_update`, and `0 tokens` until it sends one. The context part is `used / size` from the same update, as a whole percent. Neither is saved. If an orchestrator turn ends and its session has never reported a size, the rule has no context part, and the chat says once: `codex doesn't report its context size, so Ratchet can't show how full it is.` (with the orchestrator's agent). A notice about what you just did (`copied`, `ctrl+c again to quit`) takes their place for a moment. On the Tasks tab with a thread open, the rule's left end names where a reply goes, like `reply to T2`. It's in the needs-you colour while you reply and dim while you read. The status gives up room to it first. The chat's rule has no label.
- Keys aren't customisable yet. Once the defaults settle, you'll set them in your personal `~/.config/ratchet/config.json`, never the team's config.
- `?` shows every key in a two-column box over the screen. It works when the input is empty, or anywhere keys don't type. Any key closes it.
- In the chat, background steps (tool calls, Ratchet's notices, records of your answers) share one dimmed block on a left rail with no gaps. Each orchestrator turn's tool calls fold into one dim line where the first one was (`· 14 tool calls · t to show`), counting up as they come in. Notices, records and `!` output still show. While the task panel has focus, `t` lists every call, one line each, and `t` again folds them. In the input, `t` types. The chat and threads share the toggle. Only the orchestrator's words are full brightness, and yours sit on a darker band.
- The empty chat shows a RATCHET logo in rainbow colours, a diagonal gradient like `lolcat` drawn from the terminal's red, yellow, green, cyan, blue and magenta. It goes once the conversation starts.
- There are no scrollbars.
- The chat and the thread stay put while you're scrolled up, and follow new output again at the bottom.
- Ratchet shows as `ratchet`, not `bun`, in the terminal, and reports what it is doing through the Program Status Protocol (OSC 7501) so a terminal like Rex can show it on the tab: `working` ("3 tasks working", or "thinking" while only the orchestrator is busy), `blocked` as a question ("2 tasks need you", which wins over working), or `idle`. It sends only when the report changes, and `clear` on quit.
- In the Factory, a task a worker is on spins, so you see what's moving at a glance. A queued task shows a dim `◌`. Done and dropped tasks leave the line for a footer.
- Bands (your messages, the selected chip or row, the key list's background) are drawn from the terminal's own background and text colour, nudged toward the text, so they work on light and dark themes. If the terminal won't report its colours, Ratchet assumes by its light or dark mode.
- The reply box has no placeholder. Answered shows each task once, by its latest message, so a task retried many times doesn't grow the list. A revised spec's card can be approved the same as the first.
- `!` at the start of the chat's input runs the rest as a shell command in the repo root. The chat shows the command and the last 20 lines of its output in the dimmed block, and the input's rule takes the needs-you colour while the line starts with `!`. The orchestrator gets the command and its output with your next message. `!` is in the `?` key list.
- `/` at the start of the chat's input lists Ratchet's commands above it, then the orchestrator agent's own (ACP's available commands, such as Claude Code's commands and skills), narrowing as you type. Ratchet's win a name clash. The highlighted row is the name typed in full, or else the first match. Enter runs it, and tab completes it, ahead of tab's switch between the chat and the Tasks tab. A long list is capped to what fits. Picking one of the agent's commands sends `/name args` to the orchestrator as your message, with nothing in front of it, so Ratchet's updates and shell output wait for the next turn. Any other line that is more than one word, or matches no command, goes to the orchestrator as a message. `/mcp` is the exception: it takes arguments, its line is never a message, and an agent command of the same name is hidden. Ratchet's own commands:
  - `/reload`: start again on the code on disk, after a `git pull` or an update. Nothing new starts: no task, no agent and no orchestrator turn. Running agent turns finish, the chat says what it waits for, and a task waiting on CI at merge isn't waited for. Every task still working is marked `parked` in `task.json`. Then Ratchet stops and starts again. The new Ratchet notes the reload in the log, and each parked task carries on from where it was: a spec is drafted again, build and review are queued again at their step, and a merge picks up its PR. A task blocked at merge stays blocked across a restart until a retry or `send_back`. A rebase that conflicts while Ratchet is stopping blocks the task. After its own merges Ratchet updates the base branch itself (see Merging), and reloads this way when that changed its source. For any other change, you update the code. `bin/ratchet` runs Ratchet in a loop that starts it again on exit code 75. Run any other way, Ratchet runs the new copy itself and waits for it.
  - `/halt`: the same as `ratchet halt`, or `ratchet halt --lift` while halted.
  - `/summary`: the same as `ratchet summary`, shown in the chat.
  - `/mcp`: list the MCP servers you've added to the orchestrator, by name and target.
  - `/mcp add <name> <url>` or `/mcp add <name> <command> [args...]`: give the orchestrator another MCP server. A target starting `http://` or `https://` is an HTTP server, anything else a stdio command. Quotes keep an argument with spaces together. Ratchet saves it to `orchestrator.mcpServers` in `~/.config/ratchet/config.json`, replacing one of the same name. ACP takes servers only when a session starts, so Ratchet then closes the orchestrator's session and starts a new one, and the chat says the conversation starts fresh. It's refused, and nothing is written, when the line is incomplete, the name is `ratchet`, a URL has extra arguments, the command doesn't exist, a config file doesn't parse, the orchestrator is busy, Ratchet is reloading or this is the demo. To remove or edit a server, edit the file.
  - `/keys`: the key list, the same as `?`.
  - `/quit`: quit Ratchet.
- Pasting an image into the chat's input or a thread reply inserts `[Image N]` at the cursor, with N counting from 1 in that message. Terminals send no image bytes in a paste, so on a paste with no text, or on `ctrl+v`, Ratchet reads the system clipboard (macOS, through `osascript`) for a PNG. A pasted path to an existing `.png`, `.jpg`, `.jpeg`, `.gif` or `.webp` file, as Finder gives a dragged file, counts as an image too. Any other pasted text goes in as text. On send, the text goes to the agent as before and each image whose `[Image N]` is still in the text goes with it as an ACP `image` block in the same `session/prompt` (the placeholders are numbered again from 1 in the order they stand). Delete a placeholder and its image isn't sent. The agent is the orchestrator, or the spec agent for a reply in the spec stage. The debug log's `prompt` and `send` entries record how many images went, never their data. The chat and thread show the sent text with its placeholders, not the images. Headless `say` and `reply` take no images.
  - It fails closed. An agent whose `initialize` reply lacks `capabilities.session.prompt.image` is sent nothing, and a notice names the agent and says it can't take images, so the message wasn't sent. The orchestrator's turn or the spec agent's doesn't start. A refused thread reply isn't recorded in the thread, and a waiting message stays waiting. A clipboard read that finishes after you've sent, emptied or left the draft is dropped. The check is made when you send, in the session (`AgentSession.images`).
- Decisions are made only in a task's thread.

Designs: [TUI canvas](https://claude.ai/artifact/GqyzgP99UxEaS6kKxcmcsN). The v3 page is the current design.

### Layout rules

- A line that isn't prose never wraps. Every one-line element (header, the input's rule, chips, list rows, footers) has a width budget and a set way to shrink: truncate with `…`, show `+N`, then drop the least important part.
- Prose (orchestrator replies, message bodies) wraps.
- Things stay where they are as content changes size. Keys you act on sit just above the input, not under the content.
- Every view is checked at 80, 100, 130 and 170 columns with a heavy run: 26 tasks, long titles, full threads, a token count in the millions.
- These rules are in the style guide, `docs/style.md`, and `test/layout.test.tsx` checks them.

## Stages

```text
plan -> spec -> build (research -> design -> implement) -> review -> merge
```

| Stage | Runs | Produces |
| --- | --- | --- |
| `plan` | In the TUI, with you and the orchestrator | `ROADMAP.md`: features, tasks and their dependencies |
| `spec` | In the task's thread, with you and the spec agent | One spec per task: acceptance criteria and owned paths |
| `build` | Unattended, three steps | `research`: notes with file paths and line ranges. `design`: how the task will be built. `implement`: commits on the task's branch |
| `review` | Unattended, reviewers side by side | Each reviewer's verdict, findings and risk rating |
| `merge` | Unattended | A PR, merged when the merge policy allows it |

Every stage and build step has:

- `agent` and `model`: who does the work. `model` is optional: unset, the agent's own default runs and Ratchet passes none
- `instructions`: prompt lines, skills and rules. These shape what the agent does
- `checks`: commands that must exit 0, and Ratchet's built-in rules. Only checks can pass or fail a stage
- `advance`: `auto` or `approve`. `approve` holds the task, with a message in its thread, until you approve the move

The spec stage also takes a **spec template**, the shape every spec follows. A project's `.ratchet/spec.md` wins over your personal `~/.config/ratchet/spec.md`, and Ratchet's built-in template is the fallback. The spec stage's skills tell the spec agent how to fill it in.

Workers never commit. The user's own Claude Code rules load into every session and can deny `git commit`, so Ratchet's code commits: when `implement` finishes and its checks pass, it stages the worktree's changes within the task's owned paths and commits them with a conventional message from the task title, like `feat: add truncate(s, n)`. The same goes for send-back rounds. Changes outside owned paths fail the step, as before.

Each step hands the next a written result, stored in the task's folder. When review sends work back, Ratchet resumes the `implement` session instead of starting a new one.

A task can escalate its `implement` worker. With `stages.build.implement.escalate` set (an `agent`, `model` and `effort`, like any role), the first round after failed checks or a failed review closes the worker and starts a new `implement` session on that agent, with the same instructions, access and owned-path guard. It gets the task's title, spec and owned paths along with the failure. Every later round for the task reuses it, and the task's thread says `Escalated to claude/opus`. Unset, the same worker carries on. This is not the top-level `escalate: releases` setting below, which is about approvals. A round started by the orchestrator's note doesn't escalate. After a restart, the next failure escalates again.

### How a stage agent hands off

A stage agent hands in its work by calling a tool on Ratchet's MCP server, never by what it says. Ratchet reads no reply as a result ([0013](docs/adr/0013-stage-agents-submit-through-tools.md)).

| Agent | Finishes with | Schema |
| --- | --- | --- |
| Spec agent | `submit_spec` | `markdown`: the whole spec. It must have every heading in the spec template, and an "Owned paths" bullet with a backticked path. A revision after your reply is another `submit_spec` |
| Research | `submit_research` | `notes` |
| Design | `submit_design` | `design` |
| Worker (`implement`) | `submit_build` | `summary`: what it changed. Ratchet still runs the checks and commits |
| Reviewer | `submit_verdict` | `verdict` (`approve` or `changes`), `risk` (`low`, `medium`, `high`), `summary`, `findings` (strings, at least one for `changes`) |
| Any of them | `report_blocked` | `reason`: it can't go on. The task blocks with that reason in its thread |
| Any of them | `report_progress` | `text`: one line for the task's thread while it works. It isn't a hand-in and doesn't end the turn. Newlines and runs of whitespace become one space, and empty text is refused |

- A call that fails its schema comes back to the agent as a tool error saying what to fix, so it can call again in the same turn. The last good call in a turn counts.
- An agent that ends its turn without calling its tool gets one reminder in the same session: "You ended without calling <tool>. Call it now." If it still hasn't, the task blocks with a note naming the tool and quoting what the agent said. A reviewer in that state has failed its review (see Reviewers).
- Each session has its own MCP URL, `/stage/<token>`, with an unguessable token that maps to its task and role. The session sees only its own tool, `report_blocked`, `report_progress` and the knowledge tools. A wrong or closed token gets a 404, and another stage's tool is refused with the one that's the session's own. The token stops working when the session closes. The orchestrator keeps its own tools at its own URL.
- Ratchet saves each result as before: `spec.md`, `research.md`, `design.md`, `build.md`, `review.json`. The debug log has each submission (`stage_submit`, with the size of each argument), each refusal (`stage_rejected`), `stage_blocked`, `stage_denied`, and the engine's `stage_reminder` and `stage_missing`.

### Defaults

| Move | Default |
| --- | --- |
| spec -> build | `approve` |
| every other move | `auto` |
| review -> merge | `auto`, then the merge policy decides |

A "fully autonomous" preset sets every move to `auto`.

## The orchestrator

The orchestrator is a long-running agent session, driven over ACP, with skills and MCP servers like any other session. You choose its agent (Claude or Codex), model and effort in `config.json`.

- It conducts, and never plays. Each stage's own agent does that stage's work. The orchestrator writes each task a short brief, hands it on, and gets the best out of each agent. It never writes a spec, builds or reviews.
- It talks to you in the chat: planning, reports and questions.
- It decides each next move through Ratchet's MCP tools: `create_task`, `send_back`, `add_owned_paths`, `overrule`, `ask_user`, `prioritise`, `drop_task`, `update_roadmap` and `list_tasks`. Every tool answers at once. `create_task` returns the task's ID. `prioritise` puts a queued task first in line (see Running tasks in parallel). `update_roadmap` takes the whole roadmap as markdown and writes `ROADMAP.md`.
- It is read-only on every agent, and edits no file itself. `update_roadmap` is the one way `ROADMAP.md` changes. Claude's hook allows no edit and only reading commands. Codex runs in its `read-only` mode.
- Ratchet wakes it, whichever agent it is. When a task stops (done, dropped, blocked or waiting on you), Ratchet starts a turn on the orchestrator with the news, as a "[Ratchet updates]" prompt. Every stop wakes it once, and a block that hasn't changed isn't announced again. News that doesn't need an answer, like a task picked up from the last run, waits for the orchestrator's next turn.
- Every orchestrator turn is one Ratchet starts, and they run one at a time: your messages and wake-ups queue behind each other. Wake-ups and your chat messages are answered in the chat. Only a reply you write in a task's thread is answered in that thread ([0016](docs/adr/0016-answer-wake-ups-in-the-chat.md)).
- Your replies in a thread, outside the spec stage, reach it with the thread attached. It acts on them with `send_back` or `drop_task`, and answers in the thread. It can't approve a spec.
- It runs headless, like workers and reviewers: your hooks load, but without the terminal's identity, so none can act on Ratchet's tab.
- Code refuses a move whose checks failed and tells the orchestrator why. It holds an `approve` move for you.
- It owns the definition of done. It can't mark a task done until the `done` checks pass and the reviewers pass the written criteria.
- When its context grows large, Ratchet restarts it from the run's state files and a summary.

## What comes to you

Your config sets the minimum that must come to you, such as an `approve` move, a risk level, a protected path or a release request. The orchestrator can bring you more than that, but never less. Code holds anything the config says is yours, whatever the orchestrator decides.

## Reviewers

`review` takes a list of reviewers that run side by side, each with its own agent and model. A task passes review when every reviewer approves. Its risk is the highest risk any reviewer gave.

A reviewer that errors, ends without calling `submit_verdict` (after its reminder), or calls `report_blocked`, has failed. That is not a request for changes. Ratchet retries it once in a fresh session, then blocks the task with a message naming the reviewer and what it said or reported. Work is never sent back on a failed review.

A reviewer can't run commands or tests: Ratchet ran the done checks before review. A reminder after a turn where Ratchet refused something names what it refused.

Each reviewer's session stays open while its task can come back to review. A re-review carries on in that session, and gets only the worker's summary and the diff since the commit its last verdict judged, not the spec and the whole diff again. A reviewer whose session is gone (after a restart, or a failed review) starts a fresh one with the full prompt. ACP v2 has `session/resume`, but the SDK's client has no helper for it yet, so a restart doesn't resume.

When reviewers disagree, the orchestrator picks one of four moves:

- send it back to the worker, with the findings it keeps
- overrule a reviewer, with a written reason. This holds the PR for you
- ask you
- drop the task

Code enforces the round limit and records the choice.

### Rounds

A task's rounds are capped for its whole life, so it can't loop:

- The reviewers judge a task at most `review.maxReviews` times (3 by default, `reviews` in `task.json`). When the last review still wants changes, the worker gets one fix round, the checks run, and the PR opens without another review. It waits for you, with the reviewers' findings on it. Its hold note says what the worker did in that fix round: it made changes without another review, or it kept the code. The note quotes the worker's `submit_build` summary from that round, trimmed to 500 characters. A reload or restart can cut the round off. Then Ratchet has no record of it, and the note says so. A send-back after the last review gets a worker turn and no review.
- The worker gets at most 2 fix rounds, after failed checks or review findings, counted together (`rounds` in `task.json`). An orchestrator send-back doesn't reset them: a task sent back gets one worker turn and one review, and if the reviewers still want changes it comes straight back.
- The orchestrator can send a task back at most 2 times (`sentBack`), from review or from a block. A send-back that only retries a PR isn't counted, and its note reaches the worker if the rebase needs it. Conflict and check turns during a rebase count as neither send-backs nor rounds.
- Past a cap, the task comes to you. Your retry starts every count again, since spending more is your call.

## Running tasks in parallel

- Up to `workers.max` tasks build at once (3 by default). A task holds its slot and its paths only while it builds or is in review. Once it passes review it gives them back, so the next task starts while its PR waits on CI. A blocked task, or one waiting on you, holds nothing.
- A new task starts from the repo's base branch, fetched from origin, so you don't need to pull. With no remote, or when the fetch fails, it starts from local HEAD and the log says why (`base_fallback`). Your local branch and checkout never move.
- A task can name the tasks it builds on (`after`), only when it needs their code. It waits until they're done, then starts from their branch: the first one's, with the others merged in. When its PR opens, it stacks on the parent's branch only while the parent's PR is still open. If the parent's PR merged, or its branch is gone, the PR targets the repo's base branch.
- Two tasks whose owned paths overlap never run at once. Shared docs never count as an overlap: `shared` in `workflow.yaml`, `SPEC.md` and `GLOSSARY.md` by default. Any number of tasks can own them at once.
- A task that can't start yet is `queued`, with a note saying why.
- Ready tasks start in ID order, except that the orchestrator's `prioritise` puts one first, the latest call first. A prioritised task still waits for the tasks it builds on, a free worker and its paths, and a task behind it doesn't take the paths it's waiting for. It's saved in `task.json` (`priority`), so it survives a restart.
- If a task it builds on is dropped, it comes to you to drop or replan.
- When Ratchet opens, a task that was running when it closed comes to you to retry, and every message waiting on you comes back.
- A task's worktree is removed once it's done or dropped. Its branch stays.
- Before a task's PR opens, Ratchet commits anything the worker left within its owned paths, however the task got there: review passed, an overrule, or you opening it past failed checks or reviewers. Then it rebases the task's own commits onto origin's base branch (`git rebase --onto origin/<base> <task base>`), so a parent's squash merge doesn't come back as a conflict. A conflict in any file goes to the worker, in its own session, or a new one after a restart. A conflicted file outside its owned paths starts a new session that may edit it. The worker only edits files, and must not run `git rebase`, `git merge`, `git reset` or `git checkout`: Ratchet runs git and carries the rebase on. If the worker ended the rebase, the task blocks, saying so. Leftover conflict markers, or more than 10 conflict rounds, abort the rebase and block the task with the branch as it was. After a rebase the worker resolved, Ratchet runs `done.checks`. Failures go back to the worker, at most 2 times, then the task blocks at merge, naming the failing checks. A retry runs them again. A rebase with no conflicts runs no checks. A branch rebased after an earlier push is pushed with `--force-with-lease`. An open PR is rebased the same way, but only when Ratchet's merge of it fails because it conflicts with its base (see Merging).

## Owned paths

Each task owns a list of paths, set in its spec. A worker can only edit those. Ratchet blocks an edit outside them before it happens where the agent allows it, and puts it back after the turn where it doesn't. A worker that needs another file asks for it, and the orchestrator or you releases it. The orchestrator decides by default. It asks you only when your config says a release needs your approval, and then the TUI offers: allow once, release until merge or deny.

Today a release works like this. A worker that needs another file blocks. The orchestrator calls `add_owned_paths` with the task, the paths and a reason, which works only on a blocked task. The paths are added to the task's own, and the reason goes in its thread and events. Any open worker session closes, since its edit guard holds the old paths. The orchestrator then calls `send_back`, and a new worker session starts with the wider paths. Approval by you isn't built yet.

### Every stage runs on any agent

Every role names its own agent, Claude or Codex: the spec agent, `research`, `design`, `implement`, each reviewer, and the orchestrator. `agent`, `model` and `effort` are set per role in `workflow.yaml` and, for the orchestrator, `config.json`. Unset, the role is Claude with the agent's own model and effort. Ratchet starts every session through the same code, with the role's agent.

`effort` is `low`, `medium`, `high` or any other value the agent offers. Ratchet sets it through the agent's own config option: `effort` for Claude, `reasoning_effort` for Codex. A value the agent doesn't offer fails the session start with an error that lists the ones it does, the same as a model.

### How each role is kept in bounds

Each role has an access: `read-only` (the orchestrator, the spec agent, `research`, `design` and reviewers) or `workspace-write` (`implement`, in its worktree). Neither adapter asked permission to run a plain command in its default mode, so denying permission requests alone can't hold a Codex session. Ratchet uses what each agent can enforce, then checks afterwards.

| | Claude Code | Codex |
| --- | --- | --- |
| Enforced before | Ratchet's PreToolUse hook, passed to the adapter in `_meta`: denies an edit outside the owned paths (none for a read-only role) and any merge, push, pull or commit | The sandbox, through the `mode` config option: `read-only` or `workspace-write`. Codex's sandbox keeps writes inside the workspace. A worktree's git directory is in the main repo's `.git`, outside it, so a commit, push or merge fails. It normally has no network |
| A session with no way to enforce | Claude has the hook, so there is none | If the adapter has no `mode` option, or not the one Ratchet asks for, the session never starts and the error says why |
| Checked after every turn | Edits outside the owned paths are put back (below) | The same, plus: the branch head is where Ratchet left it, and the remote branch is unchanged. If not, the task blocks naming what moved |

The checks after a turn run for every agent, as a second line behind the hook or sandbox:

- A worker's turn: Ratchet reads the worktree's uncommitted changes, untracked files included. Anything outside the owned paths is put back (tracked files restored, new files deleted, nothing else touched). The worker gets one prompt naming those files and its owned paths. If it happens again, the task blocks, naming the files.
- A read-only step in the worktree (`research`, `design`, a reviewer): anything the turn changed is put back and the step fails. A reviewer gets its one retry, then the task blocks.
- The spec agent and the orchestrator work in your own checkout, where your own uncommitted changes are, so Ratchet doesn't revert there. Only the hook or sandbox holds them.
- A Codex worker's branch: Ratchet makes every commit and push. After each of its turns, the branch head must be the commit Ratchet left, and the branch on `origin` must be unchanged.

At the end of `build`, the diff check against owned paths stays as a last backstop. `ratchet doctor` lists each role's agent, model and effort, starts each agent to read its config options, and says whether it offers what Ratchet needs: the `mode` for Codex, the model and the effort.

## Definition of done

Done is set in two places:

- `done` in `.ratchet/workflow.yaml`: commands that must pass, such as tests and lint, and written criteria for every task
- each task's spec: its own acceptance criteria

Code runs the commands. Reviewers judge the written criteria.

## Merging

Ratchet's merge gate applies the merge policy. A task PR opens as a draft, titled with the task's conventional commit message (`feat: add truncate(s, n)`), so the squash-merge commit on the base branch is conventional too. It merges only when:

- its required checks pass
- its risk is at or below `merge.maxRisk`
- it touches no protected path
- no reviewer was overruled
- it stays within `maxLines`, `maxFiles`, `perRun` and the cooldown

`maxRisk: none` means you merge every PR. `ratchet halt` stops the run and turns merging off until you lift it.

When the merge fails because the PR conflicts with its base, Ratchet fixes that itself:

1. It rebases the task's branch onto origin's copy of the PR's base, as before a PR opens: conflicts go to the worker, then `done.checks` run. These turns count as neither rounds nor send-backs.
2. It pushes the branch with `--force-with-lease`, which updates the PR.
3. It tries the merge once more, in the same way. If you approved it, it doesn't ask again, and waits for the required checks on the new commit. Otherwise the gate judges the new commit.

This covers your approval of a held PR, and a send-back or retry at merge, which now rebases when the PR conflicts. A held PR isn't rebased until a merge is tried. The task blocks at merge, saying why, when the rebase fails, the checks still fail after the fix rounds, or the second merge fails. Any other merge error blocks it with no rebase. So does a conflict on a task with an unmerged parent, unless its PR targets that one parent's branch, since a rebase would drop the parent's commits.

After Ratchet merges a PR, it runs the `postMerge` hook (see [Hooks](#hooks)). By default, when `hooks.postMerge` is unset, it brings your local copy of the PR's base branch up to origin and says so in the chat ([0018](docs/adr/0018-run-your-commands-on-ratchets-events.md)). It only fast-forwards, and only when:

- that branch is the one checked out
- no tracked file has staged or unstaged changes (untracked files are fine)
- it has no commits origin lacks

Otherwise it leaves the repo as it was and logs `base_sync_skipped` with the reason. It never resets, stashes, forces or makes a merge commit. The task is merged either way. When the update changed files under the running Ratchet's own `src/`, as when Ratchet works on its own repo, it reloads as `/reload` does.

## Budgets

Budgets are in tokens, per task and per run. Every agent reports tokens, so the same budget works whatever agent a stage uses.

- A token counts as input, cache write or output. Thought tokens are part of output and count once: both adapters already include them in `outputTokens` and report them again as `thoughtTokens`, so Ratchet adds `thoughtTokens` only when `totalTokens` shows they're apart. Claude reports most of its input as cache writes, so they count. Cache reads are recorded separately and don't count, since they're cheap and can be huge.
- The token count on the input's rule is what's in the orchestrator's context now, not a running total. The tasks' tokens are in `ratchet summary` and each task's record, and each task's total is in its thread's header.
- The orchestrator's tokens are saved in `.ratchet/state/orchestrator.json` (a plain `input`, `output`, `cacheRead`, `cacheWrite` object). Each orchestrator `tokens` event adds to it, so the total keeps growing across restarts. A missing or unreadable file counts as zero. The demo neither reads nor writes it.
- The run budget (`budget.run`) counts the orchestrator's counted tokens along with the tasks'. Over it, no new work starts. `ratchet summary` shows the orchestrator as its own row.
- The run budget counts from the last budget reset. `ratchet budget reset` saves the lifetime counted total as a baseline in `.ratchet/state/budget.json` (`{ "baseline": 1234567 }`), and only tokens above it count. A missing or unreadable file is a baseline of 0. Task records, `orchestrator.json` and `ratchet summary`'s totals keep the whole history. Task budgets aren't affected.
- Ratchet records tokens for every stage and step, so you can see where they go and whether splitting `build` pays off. Beside them in `task.json`, `models` records what ran each one: `agent/model` labels (just `agent` with no model set), added when a session starts, in the order first used and with no repeats. An escalated worker and each reviewer add their own.
- A task that hits its budget stops and comes to you in its thread.

## Shared context

Ratchet cuts tokens by giving each agent less to read:

1. Each stage and step hands the next a written result, which the agent submits through its tool.
2. Each session starts with lean context. Review sends work back into the existing `implement` session.
3. Ratchet's MCP server gives every agent what's known about the repo: research notes, findings, decisions and flaky tests. These are files under `.ratchet/state/knowledge/`, and agents add to them. Ratchet saves each research step's notes there itself.

Later: a setting per stage that sends large reads to a cheap model, like Spotify's [shunt](https://engineering.atspotify.com/2026/9/portal-by-spotify-cut-my-claude-code-token-usage-by-90). It waits until Ratchet's token records show reading is where the tokens go.

## Config

Two committed files in `.ratchet/`, so a team shares one setup:

- `.ratchet/workflow.yaml`: the lifecycle. Stages, build steps, reviewers, instructions, checks, `advance`, `done`, the merge policy and what must come to you. YAML, because it's read and edited like a document.
- `.ratchet/config.json`: Ratchet's own settings, such as the orchestrator's agent, model and effort, budgets and the most workers. JSON.

Personal overrides go in `~/.config/ratchet/config.json`. The stage keys in `workflow.yaml` are fixed and run in order, so there's no `depends_on`.

```yaml
# .ratchet/workflow.yaml
done:
  checks:
    - bun run test
    - bun run typecheck
  criteria:
    - Docs change with any change to a command or setting

stages:
  spec:
    advance: approve
  build:
    research:
      agent: claude
      model: haiku
    design:
      agent: codex
      effort: high
    implement:
      agent: claude
      model: sonnet
      escalate:             # optional: the agent for fix rounds after failed checks or a failed review
        agent: claude
        model: opus
        effort: high
      instructions:
        skills: [pull-request]
        rules:
          never: [Weaken a test to make it pass]
  review:
    maxReviews: 3   # the most times the reviewers judge a task (the default)
    reviewers:
      - agent: claude
        model: opus
      - agent: codex
        model: gpt-6.2
  merge:
    maxRisk: low
    protect: [".github/workflows/**"]

shared: [SPEC.md, GLOSSARY.md]   # docs any number of tasks may own at once (the default)

escalate:
  releases: approve

hooks:                       # your own commands (see Hooks)
  postMerge: ./scripts/deploy.sh                 # one command
  taskDone:                                      # or a list, run in order
    - osascript -e "display notification \"$RATCHET_TASK done\""
  taskBlocked: notify-send "$RATCHET_TASK blocked" "$RATCHET_NOTE"
```

```json
// .ratchet/config.json
{
  "orchestrator": { "agent": "claude", "model": "opus", "effort": "medium" },
  "budget": { "task": 2000000, "run": 20000000 },
  "workers": { "max": 3 }
}
```

`ratchet init` writes both, with comments in the YAML.

How specs come out is yours to set. By default every task gets a spec sized to the ask: a small change gets a few lines and a short definition of done.

- `.ratchet/spec.md` is the spec template: its headings are the ones every spec must have. `~/.config/ratchet/spec.md` is your own, used when the repo has none.
- `stages.spec.instructions` adds rules for the spec agent, such as "Every spec lists the tests it needs".
- `stages.spec.advance: auto` skips your approval.
- `orchestrator.instructions` in `config.json` adds rules for the orchestrator, such as how much to put in a brief. It takes the same `skills`, `rules` and `prompt` as a stage's `instructions`.
- `orchestrator.mcpServers` in either `config.json` lists extra MCP servers for the orchestrator: `{ "name", "url", "headers"? }` over HTTP, or `{ "name", "command", "args"?, "env"? }` over stdio. The two files' lists merge by name, and your own file wins. An entry with no name, with neither `url` nor `command`, or named `ratchet`, is skipped. `/mcp add` writes only your own file, because URLs and args can hold secrets. A Codex orchestrator is read-only, so Ratchet denies a call to these tools when Codex asks permission for it, unless it's a read.

### Hooks

`hooks:` in `workflow.yaml` runs your own shell commands. Each event takes one command or a list. Any other shape counts as unset.

| Event | Runs |
| --- | --- |
| `postMerge` | After Ratchet merges a task's PR, whether the gate passed it or you approved it. Not when you merge it yourself |
| `taskDone` | Each time a task becomes `done`: merged, its PR left open for you, or no remote |
| `taskBlocked` | Each time Ratchet announces a block. Not when it restores an unchanged one |

On a merge, `postMerge` runs first, then `taskDone`.

`postMerge` has a default, the local base branch update and reload (see Merging). Setting `postMerge` to anything, `[]` included, replaces it. The other events have none.

Each command runs with `sh -c` in the repo root, your own checkout, with no input. It gets Ratchet's environment plus these, each when it applies:

- `RATCHET_EVENT`: the event
- `RATCHET_TASK`: the task ID, like `T38`
- `RATCHET_TITLE`: the task's title
- `RATCHET_BRANCH`: its branch
- `RATCHET_PR`: the PR's URL
- `RATCHET_BASE`: the PR's base branch (`postMerge`)
- `RATCHET_SHA`: the merged head sha (`postMerge`)
- `RATCHET_NOTE`: the task's note, such as why it blocked

Hooks run one at a time. Ratchet waits for `postMerge` before it cleans up the task, and so does a reload. It doesn't wait for `taskDone` or `taskBlocked`, except that a reload gives queued hooks up to 10 seconds. Quitting doesn't wait, so hooks still queued don't run. There's no timeout: a hook that hangs holds the ones behind it.

A hook never fails or blocks a task. When a command exits non-zero or can't start, the chat shows a red line with the event, command, exit code and last 10 lines of output, and the rest still run. `log.jsonl` records `hook_started`, then `hook_done` or `hook_failed` with the exit code and output.

## Commands

- `ratchet`: open the TUI
- `ratchet init`: write a starting `.ratchet/workflow.yaml` and `.ratchet/config.json`
- `ratchet doctor`: check agents, adapter versions, logins, `gh` and the config. Says which agents can be workers, and per agent in use whether it takes pasted images (`Images (claude)`: a warning when it doesn't, since text messages still work)
- `ratchet halt`: stop the run and turn merging off
- `ratchet reset`: a clean start for the repo. It lists what it removes, then asks you to type `yes` (`--yes` skips the question, for an agent; with no terminal and no `--yes` it removes nothing). It force-removes every task worktree under `.ratchet/state/worktrees/`, prunes git's worktree list, and deletes the local `ratchet/t*` branches, `.ratchet/state/tasks/`, `orchestrator.json`, `log.jsonl`, `merges.jsonl` and `budget.json`. It keeps the knowledge notes, `ROADMAP.md`, the config and everything on the remote. It refuses while Ratchet runs in the repo: the TUI and `ratchet serve` write their pid to `.ratchet/state/ratchet.pid`
- `ratchet budget reset`: count the run budget from now. It asks nothing, prints the counted total before and after, and works while Ratchet runs. A running Ratchet sees the new baseline within 2 seconds and starts the tasks that were waiting on the budget
- `ratchet summary`: print the morning summary
- `ratchet serve`, `say`, `status`, `thread`, `chat`, `decide`, `reply`, `wait`, `stop`: a headless run, below

## Headless

A headless run is Ratchet with no TUI, so an agent can test it end to end: read what needs the user, answer it, and wait for the next thing. Scaffold the test repo first (`bun run scaffold`). Every command returns promptly with plain text, or JSON with `--json`.

- `ratchet serve`: runs the same engine, orchestrator and MCP server as the TUI, with no screen. It serves HTTP on a unix socket at `.ratchet/state/ratchet.sock` and writes `.ratchet/state/serve.json` (`{pid, socket}`). It clears a stale socket, refuses to start while another serve in the repo is alive, prints one line and stays quiet (read `.ratchet/state/log.jsonl`). SIGINT, SIGTERM or `ratchet stop` stop it cleanly
- `ratchet say "<text>"`: chat with the orchestrator, wait for its turn to end and print what it said
- `ratchet status`: every task (ID, title, stage, status, step, note, PR) and every message waiting on the user, with its ID, task, kind, title, full body and the choices it offers
- `ratchet thread <task> [--since <iso>]` and `ratchet chat [--since <iso>]`: a task's thread, and the chat, as text
- `ratchet decide <message-id> <choice>`: the same as pressing the key in the TUI. The choice is the key's label (approve, reject, retry, drop, open PR anyway, stop, merge, leave it), `approve` or `reject`, or `a` or `r`
- `ratchet reply <task> "<text>"`: the same as replying in the thread. In the spec stage it goes to the spec agent, otherwise to the orchestrator, whose answer is printed. A waiting message stays waiting, so answer it with `decide`
- `ratchet wait [--timeout <seconds>]` (default 600): returns when something needs the user (a waiting message with no reply from the user after it in its task's thread), or every task is done, dropped or blocked with nothing running and the orchestrator idle, or on the timeout. A replied-to message is still waiting, so the run isn't settled, and `wait` straight after `reply` returns on the next new message or times out. Prints why, then the same as `status`. Exit 0 for the first two, 2 on timeout
- `ratchet stop`: stops the serve
- `ratchet reload`: the same as `/reload` in the TUI. Ratchet serve stops once running steps finish, then starts again on the code on disk
- With no serve running, every client command exits 1 with "No ratchet serve running in this repo. Start one with: ratchet serve". `say` and `reply` also take `--timeout` (default 600, exit 2 when the orchestrator is still answering)

## Agents and logins

- Ratchet speaks ACP v2 (Preview) through the official TypeScript library, `@agentclientprotocol/sdk/experimental/v2/unstable`. It needs the unstable entry point because a turn's token usage is an unstable field. It pins the adapter versions it supports, and `ratchet doctor` checks them.
- A prompt returns at once with a message ID. The turn's progress arrives as `state_update`: running, then idle with a stop reason and its token usage. A prompt in Ratchet ends at the first idle that follows it, and an idle that only repeats the last one is ignored. Ratchet sends one prompt at a time per session, since agents differ in what they do with a prompt sent mid-turn (Claude answers both, Codex steers and answers only the newer).
- Every agent gets its model the same way: Ratchet sets the session's `model` config option. A model the agent doesn't offer fails the session start with an error that lists the models it does offer.
- Every role can run on Claude or Codex ([0014](docs/adr/0014-run-every-stage-on-any-agent.md)). Besides `model`, Ratchet sets the session's `mode` (Codex only: its sandbox), and `effort` (`effort` for Claude, `reasoning_effort` for Codex), through config options. See "How each role is kept in bounds".
- Instructions reach every agent as a system prompt. Claude gets them appended through its adapter's own `_meta`, so Claude Code's system prompt stays. Other agents get ACP's `systemPrompt` in append mode. An agent that doesn't advertise it, or refuses it, gets the instructions in front of the first prompt instead.
- Claude Code and Codex need adapters: `@agentclientprotocol/claude-agent-acp` and `@agentclientprotocol/codex-acp`. OpenCode and Gemini CLI speak ACP natively.
- Ratchet never signs anyone in. It uses the login each agent already has, such as `CLAUDE_CODE_OAUTH_TOKEN` from `claude setup-token`, an API key or Codex's own login. The docs tell users how to set these up.
- Every session, orchestrator, worker or reviewer, starts lean ([0017](docs/adr/0017-start-agents-lean.md)). It loads your rules, skills, permissions and hooks as well as the repo's. A Claude session leaves out your plugins, your MCP servers and claude.ai connectors, so Ratchet's MCP server is its only one. Ratchet adds its own hooks, such as the owned-paths block, on top.

## Files

```text
ROADMAP.md                 committed, owned by you
.ratchet/
  workflow.yaml            committed: the lifecycle and its gates
  config.json              committed: Ratchet's settings
  state/                   ignored by git
    run.json               the run's state
    tasks/<id>/
      thread.jsonl
      spec.md
      research.md
      design.md
      review/<reviewer>.md
      events.jsonl
    log.jsonl              debug log of the whole run
    knowledge/             shared notes, read through MCP
    merges.jsonl
    halt.json
```

## Not in v1

- terminal integrations: Rex, Orca, Ghostty and Herdr
- Telegram
- screenshots
- testing open PRs together
- ADR writing
- the interview
- waiting out usage limits

## Milestones

1. **One task end to end.** Plan with a Claude orchestrator in the TUI. A Claude worker builds with only `implement`, with edits blocked outside its owned paths. Two Claude reviewers on different models run side by side. Ratchet opens a PR. No merging, budgets, Codex or `research` and `design` steps. Everything is Claude, so this milestone proves ACP and the TUI, not mixing agents.
2. **A whole roadmap.** Several tasks in parallel, with dependencies, all three build steps, the Inbox, token budgets and a Codex reviewer.
3. **Unattended runs.** The merge gate and policy, `halt`, the morning summary and the shared knowledge folder.
4. **Ratchet builds Ratchet.**
5. **Later:** a Claude Code plugin where your own `claude` session is the orchestrator, and the read-shunt setting.

## Progress

### Milestone 1: done

One task end to end, `ratchet init`, `ratchet doctor`, usage-limit detection (a worker or reviewer that hits it blocks its task, and the orchestrator shows a warning) and worktree cleanup.

### Milestone 2: done

- Tasks in parallel, with dependencies and queueing
- The Inbox, with replies to the orchestrator
- The orchestrator tracked work as MCP tasks. Replaced by Ratchet's own wake-ups (see Milestone 3)
- The orchestrator's adapter and model on the input's rule
- The `research` and `design` build steps: each runs read-only in its own session with its own model, instructions and checks, and writes `research.md` or `design.md` in the task's folder for the next step. Steps not in `workflow.yaml` are skipped. Review sends work back to the `implement` session
- The header's key hint, the input's rule with tokens, tab between the chat and the Inbox with no modes, the `?` key list and the background-activity block
- The wraps the 80-170 column audit found, fixed: the Factory's done and dropped footer, the Dashboard's status column, the drawer's title and the Inbox's message title
- Token budgets: `budget: { task, run }` in `.ratchet/config.json`. Ratchet records input, output, cache-write and cache-read tokens per stage and build step in the task's `task.json`. A task that hits its budget is blocked with a message in the Inbox, and a run that hits its budget starts no new work. The TUI doesn't show them yet
- `docs/style.md`, and a test that renders every view at the four widths and fails on a wrapped one-line element
- A Codex reviewer: `agent: codex` in `workflow.yaml` runs through `@agentclientprotocol/codex-acp`, side by side with Claude reviewers. It can't edit: Ratchet denies every permission request that isn't a read. It gets no Claude-only settings. `ratchet doctor` checks the adapter and Codex's login, and says Codex can review but isn't a worker yet. Tested with fakes only, not a live Codex session

- The spec agent: the spec stage has its own `agent`, `model`, `instructions` and `checks` in `workflow.yaml` (claude/opus by default) and the spec template (`.ratchet/spec.md`, then `~/.config/ratchet/spec.md`, then a built-in one). `create_task` takes a brief and rough owned paths. A read-only spec agent session drafts the spec, which is stored as `spec.md` and arrives in the Inbox as a message. Your written reply about a spec goes to that session, and its revised draft is a new message. `revise_spec` is gone. Every message has its own ID. Drafts arrive in the task's thread
- The rainbow logo: a diagonal gradient through the terminal's red, yellow, green, cyan, blue and magenta
- Owned paths from the spec: when you approve a spec, Ratchet reads its "Owned paths" section (one backticked path or glob per bullet) and sets the task's owned paths from it. The message shows them. A missing or empty section keeps the brief's paths and warns in the chat. Globs work in the edit guard
- Live-test fixes: bands that respect light themes, no Inbox reply placeholder, approving a revised spec, one answered row per task, and `!` shell commands in the chat

### Live testing: done

Fixes and features from the manual test runs in `~/Code/Try/ratchet-test`:

- Debug log: Ratchet appends one JSON line per event to `.ratchet/state/log.jsonl`: `{ts, src, task?, event, ...}`, where src is engine, acp, mcp, tui, git or check. A `launch` line with version, cwd, config and workflow comes first. It covers ACP session start and stop, prompts, session updates, permission decisions, token use, MCP tool calls, state changes, checks, git and gh commands, TUI actions and caught errors. Long text is cut to about 2000 characters. Writing is buffered and never throws. The demo writes no log
- `bun run scaffold [fixture]` resets the manual-test repo (`RATCHET_TEST_DIR`, default `/Users/Oli/Code/Try/ratchet-test`): removes Ratchet's worktrees, `.ratchet/state` and `ratchet/*` branches, checks out main, pulls fast-forward only, and writes the fixture's `workflow.yaml` and `config.json` from `scripts/fixtures/<fixture>/`. It never touches the remote. Default fixture `full`
- The process shows as `ratchet`, not `bun`: `bin/ratchet` runs Ratchet under a hard link to bun named `ratchet`. OSC 7501 status reports (idle, working, blocked) go out through OpenTUI's `renderer.setProgramStatus`. Not checked in a live Rex tab
- The Tasks tab with a thread per task, replacing the Inbox and the task drawer. The header reads `Chat  Tasks (N)`. Tasks has the open task's thread on the left and the task list on the right (waiting first, then running, then finished). A thread shows the brief, each spec draft, every message, each answer and reply, each stage move and the current agent's tool calls, under a header with the ID, title, stage, agent and model. Outside the spec stage, a reply goes to the orchestrator with the thread's recent history, and its answer lands in the thread, with one dim line in the chat. Clicking a chip or Dashboard row opens that task's thread. Every thread event is saved to `.ratchet/state/tasks/<id>/thread.jsonl` and read back on launch. The live tool feed isn't saved (`events.jsonl` has it). The orchestrator's tool calls in a thread turn show in that thread's feed. Routing is in the debug log as `thread_route` and `thread_answer`. Not checked against a live orchestrator
- Thread layout, from the second live test: stage dividers with times, answered messages as one line, the waiting message last on a "Needs you" rail, a `── new ──` marker saved per task, the key row set apart and dim, and the task list's Queued group. Rendered at all four widths in `test/layout.test.tsx`. Not checked in a live session
- A prompt that ends in an error (such as "ACP connection closed" when you quit) or ends while Ratchet is closing is never a result: no spec draft, no research, design, build or review step. The task stays as it was (spec, working) and comes back for retry on the next launch. An error with Ratchet still running blocks the task as before
- Debug log event names are short snake_case identifiers with details as fields, such as `spec_owned_paths_missing`
- A failed review (reviewer errors, or never calls `submit_verdict`) is retried once, then blocks the task with the reviewer's name and its quoted reply. It no longer counts as "changes" and never sends the worker back
- `model` is optional for every agent role. Unset, Ratchet passes none and the agent's own default runs. The full fixture's Codex reviewer sets none
- Ratchet commits the worker's changes within owned paths after `implement` and after each send-back round, with a message from the task title. Workers are told to leave committing to Ratchet
- The orchestrator's wake-up when a task passes review, or stops for you, includes each reviewer's verdict, risk, summary and findings (trimmed)
- Not done: `ratchet doctor` doesn't warn about a rejected model. Checking one needs a live session per model, so it isn't cheap
- After you answer a waiting message in the Tasks tab (`a` or `r`), the selection moves to the next task that still needs you (the next in the Needs you group, wrapping to the first) and opens its thread. If none need you, it stays on the answered task. A reply answers nothing, so the selection stays put. Not checked in a live session
- Switching the terminal between light and dark (the `theme_mode` event) re-reads the palette and repaints every colour, and rebuilds the Markdown style. Logged as `theme` in the debug log. Not checked in a live terminal
- Budgets count input, cache writes and output (thought tokens as output), read from the prompt reply's `usage`. Cache reads are recorded apart. The rule's token count is the orchestrator's alone. ADR 0007 clarified
- A task's note clears whenever its stage or status moves, unless the move sets a new one, so a note only describes the current state
- A retry resumes where the task was blocked: a task blocked in review goes back to review, keeping the build and its commits. The task's `step` (research, design, implement, review) is saved in `task.json`. A retry that finds reviewers wanting changes starts a fresh worker with the spec
- A block that hasn't changed (same note) isn't announced twice: no second message, no second wake-up for the orchestrator. It counts as changed once the task does real work again
- A `.ratchet/config.json` (or the user-level one) that fails to parse no longer breaks the engine: it keeps the last good budgets, posts one notice naming the file and the error, and reads the file again on the next check
- The full fixture's `budget.task` is 500000, since a tiny task used about 270k counted tokens across its steps and two reviewers
- Not checked against a live Claude run

### Milestone 3: in progress

Done:

- Headless run: `ratchet serve` and the client commands above. Ratchet's non-drawing half is `src/runtime.ts`, which the TUI and the serve both start. Tested against fake agents (`test/serve.test.ts`). Not checked with a live orchestrator or live agents
- `ratchet summary`: plain text, no colour unless a TTY. PRs in review order (lowest risk, then fewest changed lines, first; a stacked PR right after the one it builds on), what's blocked and why, what waits on you, what's still going, and counted tokens per task and step and for the run, with cache reads shown apart. The orchestrator is its own row, counted in the run total, and its cache reads in the run's
- The knowledge folder, `.ratchet/state/knowledge/`: plain markdown notes of kind research, finding, decision or flaky-test. Ratchet's MCP server has `knowledge_search`, `knowledge_read` and `knowledge_add`. Every stage session gets them on its own link (`/stage/<token>`), and `/knowledge` has them alone; only the orchestrator gets the task tools. Ratchet saves each research step's notes there itself, and logs every write as `knowledge_add`. The prompts in `prompts/` tell agents about it. Not checked in a live session: whether Claude Code allows these MCP tools in read-only sessions without a prompt, and whether Codex reviewers can call them
- Test coverage: `src/acp/session.ts` (21% to 100% of lines) is tested against a fake ACP agent (`test/fixtures/fake-agent.ts`, run through `SessionOptions.command`): prompt success and error, usage with cache and thought tokens, permission decisions for Claude and read-only Codex, tool updates, cancel and close mid-prompt. The MCP server and `git.ts` are at 100% of lines (`test/git.test.ts`). `src/tui/panel.tsx` is still at 87%. Tests no longer print git output
- The merge gate and policy. `merge:` in `.ratchet/workflow.yaml` takes `maxRisk` (none, low, medium, high; default none, so you merge every PR), `protect`, `maxLines`, `maxFiles`, `perRun` (default 3), `cooldown` (minutes) and `required` (check names; unset, Ratchet reads GitHub's required checks for the base branch). `withoutChecks: true` lets a repo with no CI merge on the reviewers' word. A `merge:` block that doesn't read turns merging off. A task PR opens as a draft, titled with the task's conventional commit message, so the squash-merge commit is conventional too. The task's risk is the highest reviewer risk. Ratchet waits up to 15 minutes for pending checks, then its code merges the PR only when every rule holds, with the head commit it checked. Otherwise the PR waits on you: a message in the task's thread names each rule that held it, and `a` merges it (`r` leaves it open). A PR you opened past failing reviewers is always held. `perRun` counts the gate's merges since Ratchet opened, never ones you approved. Every merge goes in `.ratchet/state/merges.jsonl`, and holds and merges are in the debug log (`gate_hold`, `merged`). A repo with no remote still ends with the work on its branch. Tested with a fake forge only, not against GitHub
- `ratchet halt` writes `.ratchet/state/halt.json`; `ratchet halt --lift` removes it. A running Ratchet sees the file within 2 seconds, stops every agent, blocks their tasks with a note, starts nothing and merges nothing (not even a PR you approve). The header shows `halted`. After a lift, retry the stopped tasks in their threads. Not checked in a live session
- The guard (ADR 0011): no agent session merges, pushes, pulls, commits or approves PRs. The PreToolUse hook now covers Bash for every Claude session, and Codex permission requests with a command get the same check. A worker can't write outside its worktree. The orchestrator is read-only (git and gh reads only; it writes `ROADMAP.md` through `update_roadmap`), and its prompt says merging is Ratchet's job. Not checked against a live orchestrator
- The orchestrator's four moves when reviewers disagree, on a task waiting at review: `send_back`, `overrule` (task, reviewer, reason), `ask_user` (puts the question in the task's thread) and `drop_task`. Code records each in the task's `events.jsonl` (`type: choice`) and as an answer in its thread. An overrule sets the task's `overruled` (and `overruledReviewers`), so the gate holds the PR for you; if another reviewer still wants changes, the task keeps waiting. Code enforces the round limit: after two orchestrator send-backs from review, `send_back` is refused. `prompts/orchestrator.md` lists the four. Tested with fakes only, not with a live orchestrator
- `ratchet doctor` warns ("Required checks") when merging is on (`maxRisk` above none), `merge.required` and `withoutChecks` are unset, and GitHub's required checks for the current branch can't be read or are empty. It says the gate holds every PR for you until `merge.required` is set, `withoutChecks: true` is set or gh access is fixed
- Live headless run (5 Dec 2026): the guard blocked the orchestrator's `git commit`, halt stopped both agents and retry resumed them, and the gate merged two low-risk PRs by itself. It found and fixed four bugs: `stages.merge` was ignored, an old run's branch name blocked the push, git errors hid their reason, and the summary listed merged PRs as ones to review
- ACP v2 and Ratchet's own wake-ups ([0012](docs/adr/0012-wake-the-orchestrator-from-ratchet.md)): every session runs on ACP v2, with a turn ending at the idle state update after its prompt. The model is set through the `model` config option for every agent, and instructions go in the system prompt (Claude through `_meta`, other agents through ACP's `systemPrompt`, with a fallback to the first prompt). The orchestrator no longer depends on Claude Code's MCP-task support: `follow_task` and `CLAUDE_AUTO_BACKGROUND_TASKS` are gone, every Ratchet tool answers at once, and Ratchet wakes the orchestrator when a task stops. Wake-ups are answered in the chat (0016). The TUI's `a`, `r` and reply keys and `ratchet decide` and `ratchet reply` record an answer through one function (`recordDecision`, `recordReply`). Run live against both adapters (Claude 0.114.0, Codex 2.13.0): a session with a tool call, token usage, instructions and a second turn. Not checked live: a full run with the orchestrator being woken, the permission request shape (both adapters ran the command without asking), and instructions in a session that refuses `systemPrompt`
- Stage agents hand in through tools ([0013](docs/adr/0013-stage-agents-submit-through-tools.md)): `submit_spec`, `submit_research`, `submit_design`, `submit_build`, `submit_verdict` and `report_blocked`, each validated against a schema (zod) with the reason sent back to the agent. Each session has its own `/stage/<token>` link tied to its task and role, and one reminder in the same session when it ends without calling its tool. Replies are no longer read as results: the verdict JSON block, the "bare markdown" spec and the research and design replies are gone, and a spec with no owned paths is refused instead of keeping the brief's. Read-only sessions are allowed Ratchet's own tools in the permission check. Tested with fake agents that call the tools over HTTP, and through the fake ACP agent (`test/stages.test.ts`, `test/session.test.ts`). Not checked against a live Claude or Codex: that they call the tool without a prompt in a read-only session, and what the agent does after a refused call
- Stage rounds say what happened: each research, design, build and review hand-in shows in the task's thread under its round's divider, and every stage session can post one-line updates with `report_progress`. Ratchet reads both only from tool calls. Tested with fake agents (`test/stages.test.ts`, `test/tui.test.tsx`). Not checked against a live Claude or Codex: that they call `report_progress` unprompted, and the title each puts on its permission request for it in a read-only session
- Live headless runs on ACP v2 (6 Dec 2026), each merged by the gate: stage hand-ins on Claude and Codex (#12), Codex on design and review (#13), and a Codex orchestrator plus Codex worker (#14). The orchestrator was woken once per stop and answered in the task's thread. Found and fixed: Codex's MCP permission request names only the tool call's ID, and an orchestrator switched to Codex kept Claude's default model. Still not seen live: Codex's sandbox stopping a commit or push, and the overrule move
- Every stage on any agent ([0014](docs/adr/0014-run-every-stage-on-any-agent.md)): the spec agent, `research`, `design`, `implement`, reviewers and the orchestrator all honour their `agent` (claude or codex), with optional `effort`. Every session starts through `startAgent`. Read-only roles on Codex run in its `read-only` mode and `implement` in `workspace-write`, set through the `mode` config option. An adapter with no such option never starts the session. The orchestrator is read-only on every agent, and writes `ROADMAP.md` through a new `update_roadmap` tool. After every worker turn Ratchet puts back changes outside the owned paths and gives the worker one prompt, then blocks the task. A read-only step that edits the worktree is put back and fails. After a Codex worker's turn the branch head and the remote branch must be unchanged. `ratchet doctor` starts each agent, and reports each role's agent, model and effort and whether the agent offers the mode, model and effort. `scripts/fixtures/full/workflow.yaml` puts Codex on `design`. Tested with fakes (`test/agents.test.ts`, `test/session.test.ts`). Not checked against a live agent: that Codex's `read-only` and `workspace-write` modes stop writes, commits and pushes as described, that `reasoning_effort` and `effort` accept the values, that the effort options still list the right values after the model is set, and a Codex orchestrator calling Ratchet's tools without a permission prompt in read-only mode
- Live headless run (6 Dec 2026, padLeft, PR #17): Codex's reviewer wanted changes, and the orchestrator overruled it, citing the user's reply in the task's thread. The gate held the PR for the overrule and the medium risk. The orchestrator also sent a blocked design back on its own. Every Claude session ran lean, and each stage handed in through its tool, so `strictMcpConfig` keeps Ratchet's MCP server
- Chat marks: Ratchet's own lines show `✓` for a good outcome (passed review, merged, done), a red `✗` for a bad one (blocked, a failed start, a spent budget), and `·` for the rest. A task that blocks now gets a line in the chat too
- Lean sessions ([0017](docs/adr/0017-start-agents-lean.md)): every session keeps your rules and skills, but a Claude session leaves out your plugins, MCP servers and claude.ai connectors. Measured: 23.8k to 17.3k tokens at the start of a Claude session
- Next: saving the orchestrator's tokens moves to Milestone 4, as Ratchet's first task on itself

### Milestone 4: in progress

- Set up (6 Dec 2026): Ratchet's own `.ratchet/` runs `bun run test` and `bun run typecheck` as done-checks. Two reviewers on different agents (Claude Opus and Codex). The gate merges low-risk PRs once CI's `check` passes, and holds any PR that touches `.github/`, `.ratchet/`, the prompts, the guard, the merge code, the ADRs, `AGENTS.md` or the dependencies
- `bun run shot` screenshots the TUI through a hidden Rex session and headless Chrome, so an agent can see a TUI change
- `stages.build.implement.escalate`: a stronger agent for fix rounds. The first round after failed checks or a failed review starts a new `implement` session on it, later rounds reuse it, and the thread says `Escalated to <agent>/<model>`. Tested with fakes (`test/escalate.test.ts`). Not checked against a live agent. Not turned on in this repo's `workflow.yaml`
- Saved the orchestrator's tokens (`.ratchet/state/orchestrator.json`), so the summary, the run budget and the rule's count include them
- Review cap and reload (7 Dec 2026). `review.maxReviews` caps the reviews per task (this repo: 1, with Claude Sonnet and Codex reviewing). `/` in the chat lists commands. `/reload` and `ratchet reload` start Ratchet again on the code on disk, and working tasks carry on. The rule's token count is the orchestrator's alone. Tested with fakes (`test/queue.test.ts`, `test/serve.test.ts`, `test/tui.test.tsx`). Not checked against a live agent
- Parallel tasks without deadlocks (7 Dec 2026), after Ratchet's first run on itself queued, stalled and burned a task's 1M-token budget in review. A task passing review gives its slot and paths back while its PR waits on CI, and a stopped task can't hold the queue. `SPEC.md` and `GLOSSARY.md` are shared docs that never make tasks wait, and a rebase onto the base branch before each PR sends a conflict in them to the worker. A task built on a merged parent opens against the base branch. Opening a PR always commits the worker's changes first. The orchestrator's `prioritise` puts a task first in line. The round caps hold for a task's life. Re-reviews resume each reviewer's session with only what changed. Codex reviewers no longer have their first turn cancelled, and thought tokens are no longer counted twice. Tested with fakes (`test/queue.test.ts`)
- Cost by stage (7 Dec 2026). `c` in a thread shows the task's tokens, cache reads and models by stage. Tested with fakes. Not checked against a live agent
- Context fill and task totals (7 Dec 2026). The input's rule shows how full the orchestrator's context is, and each thread's header shows the task's counted tokens. Tested with fakes. Not checked against a live agent
- Task status line (7 Dec 2026). A dim line under each thread's header says what has happened to the task and where it stands, from the task record and its moves only. Tested with fakes: the wording and cutting in `test/thread.test.ts`, the line staying put in `test/tui.test.tsx`, and its width at 80, 100, 130 and 170 columns in `test/layout.test.tsx`. Not checked against a live agent
- A merge conflict goes to the worker (7 Dec 2026). A conflict in any file at the pre-PR rebase is resolved by the task's worker, then the checks run, and failures get up to 2 fix turns. Before, a code conflict blocked the task and retrying only failed again. Tested with fakes (`test/queue.test.ts`). Not checked against a live agent
- A held PR that conflicts is rebased (8 Dec 2026). A merge refused for a conflict rebases the branch, updates the PR and merges once more. Tested with fake agents, a fake forge and temp repos with an origin (`test/held-rebase.test.ts`). Not checked live against GitHub, including the wording of its conflict error, or with a live agent
- A live test before an `src/acp/` merge (7 Dec 2026). The gate holds any PR that changes a file under `src/acp/`, and any PR whose changes it can't list. You run the live test and merge it with `a`. Tested in `test/gate.test.ts`. Since replaced: the gate has no hardcoded hold, and this repo lists `src/acp/**` in its `merge.protect`
- Local base branch after a merge (7 Dec 2026). Ratchet fast-forwards your checked-out base branch after its own merges, and reloads when its own source changed. Tested with fakes and temp repos (`test/merge.test.ts`, `test/queue.test.ts`), not live against GitHub
- Hooks (8 Dec 2026). `postMerge`, `taskDone` and `taskBlocked` in `workflow.yaml` run your commands, and the base branch update became `postMerge`'s default. Tested with fake agents, a fake forge and temp repos running real `sh` commands (`test/queue.test.ts`). Not checked live: a real GitHub merge, a live agent, a real deploy or notification command, or a hook running across a reload
- The orchestrator's slash commands under `/` (8 Dec 2026). Tested with fakes (`test/session.test.ts`, `test/serve.test.ts`, `test/tui.test.tsx`). Checked live headless: as orchestrator, Claude sent 134 commands and Codex 49, and `ratchet say` ran `/context` on Claude and `/status` on Codex. Not checked live: the list and highlight in the real TUI, a command with arguments, and a Codex `$skill` command
- `/mcp` in the chat (8 Dec 2026): add MCP servers to the orchestrator, saved to your personal config. Tested with fakes (`test/mcp-add.test.ts`, `test/session.test.ts`, `test/tui.test.tsx`). Checked live with a Claude orchestrator: it starts and answers with no server (`ratchet serve`), and, driving the runtime from a script with a temp home, calls a stdio server's tool from the personal config and one added by `/mcp add` after the restart. Codex was out of quota: its orchestrator session started, with and without servers, but never answered, and Codex ran in no other role. Not checked live: an HTTP server, or `/mcp` typed in the TUI

### Open questions

- Global permission rules that every agent honours (user wishlist, not now). Today Claude is held by Ratchet's hook and Codex by its sandbox mode, so the rules differ. One set of rules, written once and applied the same way to every agent, would remove that gap.

- Should one agent be able to do every stage, so a task never leaves the chat? You're mulling this over.

- Should a written reply that clearly says yes to a spec, like "This is fine", count as approval? Today only `a` approves, and the orchestrator reminds you.

## Prior art

- [Archon](https://github.com/coleam00/archon) is the closest. It runs YAML workflows of agent and shell steps across Claude Code and Codex, with a gated merge queue. Ratchet differs by being a local TUI, having fixed stages, running reviewers side by side and keeping no database.
- [acpx](https://github.com/openclaw/acpx) is a headless ACP CLI. Its per-run permission rules are the model for Ratchet's.
- [VisionForge Foreman](https://github.com/VisionForge-OU/foreman) is a Claude-only TUI with code-run gates.

