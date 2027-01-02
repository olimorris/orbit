# Design system

How the TUI looks and behaves. Every change to what the TUI shows follows it. Change this file in the same piece of work as the UI.

Some parts are **planned**: designed but not built yet. Build them as described here. Until then, the current part beside them stays, and its rules still hold.

## Principles

- **Least space by default.** Show the smallest form that tells the user what they need. The rest is one key away. A paste is one placeholder, a turn's tool calls are one line, a finished task is one count.
- **What needs the user is loudest.** A task waiting on the user is always on screen, with what it wants. Everything else steps back.
- **The chrome stays put.** Content changes size. The header, rail, dock, key row and input never move or resize because of content.
- **Prose wraps, everything else is one line.** Prose is what a person or agent wrote to be read. Every other element is a **one-line element** with a **width budget** and a set way to shrink.
- **Every state has a glyph and a colour.** Never colour alone. The same state looks the same everywhere: rail, header, thread, dock, keys.
- **The terminal's own colours.** Draw on the terminal's background and foreground, with the 16 ANSI colours (ADR 0009).
- **Every window fits the screen, from 80x24 up.** A long list scrolls inside the window. Its heading and footer never move. See [Overflow](#overflow).
- **A reference the user gives is the spec.** A screenshot or another app sets the layout, columns and keys. Any change from it is named in the hand-in.
- **Curate, don't dump.** A list from an agent or other outside source shows the few that matter. The rest fold under "More" or "+N".
- **Show a fact once, and ask first.** Before handing in a UI change, cut it until everything left tells the user something they can't already see on screen. Mark state in place before adding a new element, and prefer removing to adding:
  - **Icon over words.** Passed checks are `#433 ✓`, not `#433 5/5 checks passed`.
  - **Shortest name.** A PR is a clickable `#433`, not its URL.
  - **Say it once.** One heading covers a run of items. Don't repeat a stage or speaker on each.
  - **Give the space back.** Pin only what needs the user now, and shrink it once they've replied.
  - **Keymaps live under `?`.** The header carries none of them.
- **A window clears and owns its area.** Nothing behind it shows through.
- **Marks sit in a fixed place in their column.** The selection band spans the full row.

## Colour and emphasis

- **Foreground, bold** is for what the user must read: IDs, titles, the ask, your messages, keys that act now.
- **Foreground** is for prose: the orchestrator's words, message bodies, spec criteria.
- **Dim (8)** is for what supports it: times, labels, tool calls, stage headings, counts, hints.
- **The band** (a background, `colour.band`) marks the selection. Inverse text vanishes on some themes.
- **A section heading** opens each part of the chat: its name bold in its colour, the time, what's worth saying. What's under it is indented 2. Blank lines go between sections, not inside them.
- **A thread** tells stages from people. A stage is a thin **divider** across the width. A speaker is a plain name. What's under a divider is indented 2, with a blank line above and below it.

| Meaning | ANSI | Used for |
| --- | --- | --- |
| plan | 5 | The chat, the spinner, spec headings and the header. Not a stage |
| spec | 4 | Stage name and mark |
| report | 12 | Stage name and mark |
| build | 6 | Stage name and mark |
| review | 13 | Stage name and mark |
| merge, done, pass | 2 | ✓, additions, passing checks |
| needs you | 3 | ◆, the ask, its keys |
| blocked, failed, dropped | 1 | ■, ✗, removals, failing checks |
| dim | 8 | Everything that supports |

A stage's colour is its **kind**'s, whatever it's named: a `threat-model` stage of kind `report` is the `report` colour. That holds everywhere a stage is coloured: the rail row and its second line, the ladder, stage dividers, the cost view and the Needs you card. Built in, `report` is `#6366f1`.

Under `NO_COLOR` every glyph still says its state.

## Glyphs

| Glyph | State |
| --- | --- |
| `◆` | Needs you |
| `■` | Blocked |
| `▸` | Working, still, in the stage's colour |
| `⠋⠙⠹⠸⠼⠴⠦⠧⠇⠏` | Something is running: a running task's leading mark on the rail, the header's `reloading` and `restoring tasks`, the orchestrator starting or thinking, and a running tool call, on its row or the fold line. One shared timer. The track cell keeps `▸` |
| `─●──` | A running helper's track: a dot moves along four dim `─`, right in the plan colour, then back dim, as if behind. 8 steps, about 180ms each, on a timer that runs only while a helper does. Each helper's dot is at a different step |
| `◌` | Queued |
| `✓` | Merged, done, passed |
| `✗` | Dropped, failed |
| `━` `○` | A track's passed and future stages |
| `──` | The ladder's joiner between stages, dim |
| `…` | Cut. A cut with no `…` is a bug |
| `+N` | N more that don't fit |
| `↑` `↓` | More above or below |
| `⏎ +N lines` | A multi-line command or paste, folded |
| `↗` | A link a click opens |
| `◧` | The header's tap target for the rail |

Every default glyph is one cell wide, and none is an emoji. The link icon sits before a link a click opens, with one space after it. Only the link text after it is underlined, not the icon or its space.

**A task's name** is its ID, then its PR's number once it has one: `T259 (#441)`. The rail, the thread header and Orbit's chat lines (notices, records and warnings) all use it. There's no `↗`. Only `#441` is underlined, and a left click on it opens the PR and does nothing else. The name is never cut. Draw it from `src/tasks/name.ts`. A chat line has the number at the ID's first mention, and drops that PR's own URL from its end: `T259 merged: <url>` is drawn `T259 (#441) merged`. A line that names several tasks keeps bare IDs (`T98 T95 T109 +8`), and so does an ID in a branch name or path. Where a list needs only IDs (`waits on T3`, `+ 3 more T8 T9 T10`), they stay bare.

Any other GitHub PR URL in those chat lines is drawn as `↗ #113`. A click on `#113` opens the PR. The space after the icon is a no-break one, so the two wrap together. Only the drawing changes: the saved text, the log and what the orchestrator gets keep the URL. A wrapped notice or record lines up under its text, not under its mark.

The user can change `↗`, `◆`, `■`, `▸`, `◌`, `✓` and `✗` with `tui.icons` in their personal config. One of theirs may be one or two cells wide, so measure it in every width budget and clip, and never assume one cell. Take it from `src/tui/icons.ts`, never write the character. A rail row's mark takes the width of the widest state icon, so IDs line up. Where this file shows one of these glyphs, it means the user's icon for that state.

## Layout

```
 header                                                      ◧   run state   ? keys
                                                          │ rail
 main pane: the chat, or the open task's thread           │   ◆ Needs you
                                                          │   Helpers
                                                          │   Running
                                                          │   Queued
 dock: the open ask, pinned                               │   Done
 key row                                                  │
 ─ input rule ─────────────────────────────────────────── │
 › input                                                  │
```

| Width | Rail |
| --- | --- |
| 126 columns and up (wide) | Shown until you hide it: 36 columns, up to three lines for each task. The chat keeps at least 90 columns beside it |
| 96 to 125 (small) | Hidden until you show it. Shown, it is the same 36 columns, and the chat or thread takes the rest, down to 60 |
| Under 96 | Never shown. `ctrl+r` says on the input's rule `the terminal needs 96 columns to show tasks`, or `tasks need 96 columns` where the reply label leaves less room. The saved choice stays |
| Under 60 × 16 | "Make the terminal at least 60 × 16", centred. Orbit keeps running, and the view comes back as it was when the terminal grows |

`ctrl+r` shows or hides the rail on Chat and Tasks. On small screens, so does a left click on `◧` in the header. The choice is kept in `.orbit/state/rail.json`, one for small screens and one for wide. The demo saves nothing. With the rail hidden, at any width, the Tasks tab opens on a full-width list. `enter` opens a thread full width, `esc` goes back to the list, `esc` on the list goes back to the chat. The thread header shows the position.

## Parts

### Header

One line. Left: the tabs, Chat, Tasks and Orbit, with the count of tasks that need you (`Tasks ◆ 2`). Orbit has no count. Right: `◧` on small screens, the run state, the run's tokens against its budget, `? keys`.

- `◧` is the rail's tap target, on Chat and Tasks from 96 to 125 columns. It's one cell, dim, with no key name: `?` is where keys are listed. A left click on it, or on the space either side, does what `ctrl+r` does and takes no focus. Orbit has no rail, so it isn't shown there.

- Run state: no running or queued count. The rail shows what's running and queued. A stopping state sits before the tokens when both fit: `◆ supervisor out of date · 1.2M tokens`. Tokens: `1.2M / 5M tokens`, or `1.2M tokens` with no run budget.
- A state that stops work sits before the tokens, with its glyph and colour: `■ halted` (red), `■ budget spent` (red, tokens at or over `budget.totalTokens`), `⠋ reloading` and `⠋ restoring tasks` (plan colour), `◆ supervisor out of date` (yellow). Tokens stay beside it. If more than one is true, the order is reloading, restoring tasks, halted, budget spent, out of date.
- `⠋ restoring tasks` shows on a slow start only (see Starting).
- It never wraps. When room runs out it drops the tokens first, then the stopping state goes short (`■ spent`, `◆ restart`), then it shows nothing. The tabs, `Tasks ◆ N` among them, `◧` where it applies and `? keys` always show.

### Starting

The screen draws before Orbit is ready, so it says what it's still waiting for. There are two labels, and no other start-up words.

- `⠋ starting claude` is at the right end of the input's rule until the orchestrator is ready, in place of the agent, model and tokens. In a short rule the agent goes first, then the word. Once you've sent a message, the rule goes back to its usual text and the chat's spinner reads `starting` in place of `thinking`.
- `⠋ restoring tasks` is the header's run state until tasks are restored.
- **The 500ms rule.** A label shows only if its step is still running 500ms after the first draw, and then stays for at least 500ms. So a quick start says nothing, and no label flickers. `starting` moving from the rule to the chat is one showing.
- After a reload, the 500ms count from when the old picture is lifted, so neither label shows over it.
- `starting` is for start-up only. `/new`, `/model` and `/resume` don't show it.

### Rail

Every task, in one place, the same in the chat and in Tasks. One list replaced the old two views (ADR 0021). Beside the chat or a thread it is 36 columns, shown or hidden as [Layout](#layout) says. There is no narrower rail. Groups: Needs you, Helpers, Running, Queued, Done. Helpers is there only while one is running. Needs you holds every task with an open message or a needs-you or blocked status.

- A row is up to three lines. **Line 1:** mark, name (`T259`, or `T259 (#441)` once it has a PR), the title's series prefix (the title up to its first `: `, without the colon) and the **track** at the right edge. **Line 2:** the rest of the title, first letter capitalised, under the ID (`Lifecycles 5` then `Turn on lifecycles`), in italic. A title with no `: ` has just the mark, name and track on line 1 and the whole title on line 2. **Line 3:** the status line below. The name column is as wide as the longest name shown, so titles line up, and the title gives up the room. A title that's too wide is cut with `…` and never wraps. The mark, name and track never are. A click on `#441` opens the PR in the browser, and doesn't open or select the task. A click anywhere else on the row opens the task. The selected row's band covers every line.
- The track is one cell for each stage in the task's own list, up to 8, with no `plan` cell. Passed stages are `━`, the current one is the task's mark, later ones are `○`. `━━◆○` reads "in review, needs you" on `spec · build · review · merge`. Tracks line up at the right edge, so a longer one leaves its title less room.
- At 36 columns a task that needs you gets a third dim line saying what it wants (`review ready · merge held`). A running task gets one with its stage and step in the stage's colour (`build · implement`). While a worker fixes review findings, the task is in `build` with the review stage's name as its step, and the line reads `build · review fixes` in build's colour (any stage of kind `review` counts, whatever it's named). Queued tasks get one saying which tasks they wait for (`waits on T3`). With `holdNewWorkWhenMachineBusy` on, a queued task that low memory holds says `waiting for memory`, and a running one whose check waits says its stage and why, in the stage's colour (`build · waiting for CPU`). No other note shows here. At merge, the line ends in the PR's GitHub checks: a green `✓` when all passed, a red `✗` as soon as one fails, or a dim count of passed out of total while they run (`merge · 3/5`). With no checks, it's just `merge`. A halted, done or dropped task shows none. A long line is cut before the `· 3/5`, which always shows whole.
- A running task's leading mark is the spinner in its stage's colour, on the shared timer, so several spin together. Its track cell keeps `▸`.
- A running helper is two lines. **Line 1:** its title, starting under the task IDs and cut with `…`, and its track at the right edge, where task tracks end. **Line 2:** its time, dim, in whole minutes: `<1m`, then `11m`, then `1h05m`. It has no mark, ID or tool call, and the `Helpers` heading has no count, since every helper shows. It isn't a task, so `j`/`k` pass it and a click on it opens nothing. When it ends its row goes, and the group goes with the last one.
- Needs you and Helpers always show in full. Running and Queued fill the rest of the rail's height, row by row (2 lines, 3 with a second line): Running first, then Queued. What doesn't fit folds into `+ N more` and the IDs that fit, Queued before Running. Headers, rows, `+ N more` lines and the Done header all fit inside the panel. Done is one line, folded, `ctrl+g` or a click on it shows it, and its rows come after the budget and scroll. Done is ordered by when each task finished, latest first, dropped ones included. Tasks with no finish time, or the same one, go by ID, highest first. The open thread's row, or the one selected on the chat, always has a row: it takes the last place if it falls past the fold.
- The Tasks tab opens on the task you were last on: the open thread, or the list's selected row in a narrow terminal. The first time, or if that task is gone, it opens on the task waiting longest.
- On the Tasks tab the open thread's row sits on the band. On Chat, the cursor starts in the input, and only `esc` takes it out: the input's rule turns faint, the cursor goes and the draft turns dim, with no key hint. `?` lists `j/k` and `i/enter`. A click on a task in the rail opens its thread on the Tasks tab, and the rail takes no focus and no keys.
- The track's passed cells are in their stage's colour, the current cell in the task's mark colour, later cells faint.

### Orbit

ADRs 0026, 0027 and 0054. The whole run as rings around the orchestrator, as the third tab.

- Tabs: Chat, Tasks, Orbit. `tab` cycles them, `shift+tab` cycles them the other way, `l` jumps to Orbit and a click opens it. The tab takes the whole window below the header. No rail. The input stays at the bottom and talks to the orchestrator, as on Chat.
- Keys start on the orbit. `i`, or a click on the input, types. `esc` goes back to the orbit keys from the input, and to Chat from the orbit. `tab` and `shift+tab` leave Orbit too. `l` does not: on Orbit it moves right.
- One ring for each stage of the repo's lifecycle (the default one, with `lifecycles:`), from the centre out, first stage to merge, whether or not a task is on it. Two stages of one kind (research and design) get two rings. A ring is drawn in braille, in its kind's colour, dim. Its stage's name sits at 12 o'clock in that colour. A ring with no waiting or running task is dimmer still, for both dots and name. A task goes on the ring with its stage's name and kind, else the first ring of its kind, by its saved stages.
- A stage kind the default lacks gets one added ring while a waiting or running task's saved stages have it. It's named for the kind, sits before the first ring of a later kind and is drawn like any other.
- The centre is `◉` alone. The ring area holds only `◉`, the rings, the ring tasks and the done tasks drifting out. Queued tasks aren't drawn: the rail already shows them.
- A task is its mark and ID on a ring of its stage's kind: a spinner frame (`⠋ T4`, the shared braille frames) in the stage's colour for a running task, `◆ T3` yellow, `■ T6` red. The spinner turns at its own rate while positions move once a second. The ID is bold. On a task that needs you or is blocked, the ID takes the mark's colour, as in the rail.
- Its angle is its time on the step, clockwise from 12 o'clock. It runs from 30° towards 330° and never laps. A working task trails a short tail along its ring. A task that's waiting has none.
- Done tasks leave past the outer ring on a short spiral for about 5 seconds, then disappear.
- `h`/`j`/`k`/`l` move to the nearest task left, down, up and right, by where the orbit draws it (a label on its ring), from the orbit's own layout. Queued tasks can't be selected here, and opening Orbit with one selected picks the first task on the rings. `↑`/`↓` work like `k`/`j`. With none that way, the selection stays. The selected one sits on the band. Under the rings is a card for it, taking only the rows it uses: its ID (bold) and title, then `stage · step · time` (`build · implement · 4m`) dim, led by the task's lifecycle in a repo with `lifecycles:` (`secure · build · 4m`), then, only for a `◆` or `■` task, what it needs from you in the ask's colour, with the ask's mark, as the rail's ask line. With no ask there is no third row: the rings take it. `enter` opens its thread in Tasks.
- One line under the card counts what's there with its glyphs: `◆ 1 needs you · ■ 1 blocked`. Running and queued counts aren't here. With none of these there are no counts. Words go first, then the counts are cut.
- In a repo with `lifecycles:`, the right end of that line names every loaded lifecycle, dim: `standard (default) · complex · secure`. The default is first, then the config's order. The counts take their room first. The names are cut with `…` to fit what's left, at least two columns away.
- The rings are ovals stretched sideways to use the width. `CELL_ASPECT` (cell height over width) is 2.2 and gives the round shape. One horizontal stretch, the same for every ring, widens them until a right reserve is left. The reserve is the widest label's clearance alone, plus six columns while a done task drifts out. Nothing else is reserved, queued tasks included. The centre and vertical radius don't change, and no ring is narrower than the round one. Checked by screenshot at 130x36 and 170x45.
- Below the size its rings need, it shows "Make the terminal larger to see the orbit", centred.

### Thread header

Up to three lines, each the main pane's width. With an ask open there are two, title and ladder: the dock says the rest, so the needed line goes. A working task has two as well: the ladder names its stage, so there's no stage word row (`▸ Building`) and no blank row in its place.

- Line 1: name (`T259 (#441)` once it has a PR) and title, both bold in the foreground, with no band: the active tab sits on the band right above it. Then the position and tokens at the right end, at least two spaces from the title. No stage and no agent: the ladder shows the stage, and the agent is on line 2 or the live line. It cuts the title with `…` first, then drops the position, then the tokens.
- Line 2, the **ladder**: the task's stages by name, in order (up to 8, no `plan`), each with its glyph, joined by a dim ` ── `: `✓ spec ── ✓ build ── ◆ review ── ○ merge`. Stages passed are `✓` and the name. The task's stage is its status mark in the status colour, and the name in the stage colour. Later stages are `○` and the name, dim. A done task is all `✓`.
- Line 3 says where a task that isn't working stands, with its outcome when there is one: `✓ Done · merged`, `■ Blocked: tests fail`, or the halt line. A working or queued task has no line 3: its step is the live line's. The history is the thread's sections, so there's no status line.
- In a repo with `lifecycles:`, the task's **lifecycle name** is at the right end of line 2, dim, at least two spaces from the ladder: `✓ spec ── ▸ build ── ○ merge      bugfix`. It stays for the task's whole life. A repo without `lifecycles:` shows none.
- While the thread has no live line, the task's agent is right-aligned on line 2, dim, at least two spaces from the ladder. After a lifecycle name it reads `bugfix · claude (opus-5.6)`. While it has one, scrolled off the screen or not, it names the agent and line 2 doesn't. The model is the one the stage's session really runs once it has started, like `claude (sonnet-5.5)`, read from the agent when the session opens, and the config's label before that or when the agent gives no usable name. Each reviewer's part follows its own session. None when the task is done or dropped.
- Line 2 never wraps. The agent or name is dropped once fewer than 3 columns are left for it. A dropped one stays dropped as the ladder shrinks. Shrink order: cut the agent with `…`, drop the agent, cut the lifecycle name with `…`, drop it, drop the names of the other stages, drop the spaces around the `──` joiners (`✓─✓─▸ review─○`), cut the current stage's name with `…`. Every glyph stays until the line is too narrow to hold them.

### Thread history

- Each stage move opens a **stage section** under a **stage divider**: one line of `─` in the faint colour across the thread's width, `── build · round 2 ───── 22:09 ──`. The stage's name is bold, lower case and in its kind's colour. `round N` follows it once the stage has been entered before. Then what else is worth saying, left out when empty: the build step (`implement`), the reviewer count (`2 reviewers`). At the right is the time. It never wraps: the details after the round are cut with `…` first. What happened in that stage sits under it.
- A **reply** sits with the question it answers. When a stage starts between your message and the reply, the whole reply shows above that stage's divider, even while it streams. The reply is the first orchestrator or worker words after your message, and that speaker's later ones until you write again, or a stage result, a message to you, or Done or Dropped lands. Anything else stays where it was written. The `The orchestrator sent back: …` line, or `The orchestrator sent it back to its worker` for a send-back decided for you, is left out when the reply has words after the send-back.
- **Long items fold.** The brief, each spec version, a build summary, a research or design report and each review show the first 3 drawn lines of their body, then a dim `▸ 12 more lines` (`▸ 1 more line`). The count is the lines hidden at this width. `space` or a click opens one in place, and it then ends `▾ less`. An item of 3 lines or fewer has neither line. Quiet and full fold the same. A label, a verdict line and the skills line are outside the fold. What you open stays open until you close it or restart, whatever task or tab you look at in between.
- The **brief** is the first thing under the `spec` divider, labelled `Brief`. A thread with no saved move to spec gets the divider anyway. The task's skills line sits under the brief.
- A lone review's stage divider carries the reviewer, `✓` or `✗`, the verdict, and the risk when it's medium or high: `── review · claude/opus ✓ approve · medium risk ───── 17:09 ──`. The verdict isn't said again under it.
- With several reviewers the divider keeps the count (`2 reviewers`). Under it each reviewer has a verdict line, `✓ claude/opus · approve · medium risk`, and folds on their own under it. Low risk isn't shown.
- An open review is the whole summary, a blank line, then the notes. A note's `file:line` sits in its own left column, as wide as the widest entry and cut with `…` past a third of the width, and the note text beside it wraps. A note with no `file:line` has an empty column. The `file:line` is the first `path:N` or `path:N-M` in the finding.
- A lifecycle switch is a line, `· Switched to bugfix  15:02`, after the line saying the old spec card was withdrawn. It shows in quiet too, even with an ask open.
- A task's end is one **outcome line** in its last section: `✓ Done`, `✓ Merged by hand`, `✗ Dropped`. A message Orbit closed with the same words shows no line of its own. An engine note (a push warning) is its own `› ` line and never starts a round.
- Under a done or dropped task's outcome line is its **path**, one dim line: `spec → build → review ✗ → build → review ✓ → merge`. It has a step for each visit to a stage. A review has `icons.done` when every reviewer passed, `icons.dropped` when any didn't, and nothing when no verdict was saved. The icons keep their pass and fail colours. A review a retry cut short, and the empty build after it, aren't steps.
- Under the path is a **reason line** for each return to build, in path order: the first line of what sent it back, or else the failing review's first finding, led by its `file:line`. A return with no saved reason has no line. One that came from a failing review is a link in the review colour, `↗ src/merge/forge.ts:186: stateChecks ignores …`. A click lands on that round in the thread (see Marking and opening an item). The others are dim.
- The path and its reasons show in quiet and full. Each is a one-line element, cut at its end with `…`.
- Your answers show once each, in plain words: `✓ You approved the merge  15:02`.
- Lines new since you last read the thread carry a yellow `│` bar in the margin. The thread opens on the first of them. A new reply that moved up has the bar, and what you've read below it doesn't.
- **Nothing an agent wrote is drawn under a person's name.** A hand-in usually relies on its stage divider. When it follows a message from you, the orchestrator or the worker, it gets a blank line above it and says what it is. A build summary gets a `Worker` heading with its time, unless the message above is already the worker's. A lone review shows its verdict line, even though the divider says it too. A research or design report keeps its label. Progress lines, answers, outcome lines and the unread marker in between don't change this.
- **Conversation** is under plain names. A run of one speaker's `you`, orchestrator or worker items sits under one `You`, `Orchestrator` or `Worker` heading, bold in the spec, review and build colours, with the first message's time dim after it: your text plain and unbanded, theirs as Markdown, a blank line between items.
- A notice from Orbit is a sentence, so it wraps. The same notice for task after task, in the chat or a thread, is one line: the IDs that fit in a third of the width, `+N`, then the notice with "its" for the task (`· T98 T95 T109 +8 · The spec agent drafted its spec. It's queued: …`). A different notice starts a new line.
- Each spec draft that passed its checks is a spec block (see Spec), in the thread whether specs advance on their own or wait for approval. A spec message's card leaves out its body once the thread holds a spec version, and keeps its title and labels.
- When the thread is taller than the view, the **row above** it is dim and right-aligned, with the lines shown: `lines 31–52 of 118`. When a long item is at the top, its name leads: `Spec v1 · lines 1–26 of 52`. The names are `Brief`, `Spec vN`, `Build`, `Review` and a report's own label. It shows at the bottom too.
- `↓ N more lines` is one dim line under the body, right-aligned, above the dock. It counts the lines below the view, the live line among them.
- At the bottom `↓ N more lines` is left out. The row above is always there, blank when the whole thread fits, so the body never moves when it fills. Both are one-line elements.

### Chat

The chat is in sections by turn. `YOU` (spec colour) holds your messages and the `!` commands you ran, each command's output dim under it. A message shows as you typed it, with no Markdown, but for its fenced code: that's a code block, as in a reply (see Overflow), with one blank row between it and the text around it. A task's thread draws your messages the same. `ORCHESTRATOR` (review colour) holds its words and its folded tool calls, and its heading carries that reply's tokens (`· 2k tokens`) once the turn counts them. `ORBIT` (dim) holds Orbit's notices, warnings and the records of your answers (`✓ You approved T96's merge`), one line each. When the orchestrator settles a waiting message, the chat says so once, in one short line (`The orchestrator sent T34 back. A worker is starting.`). The full note or reason is in the task's thread, under the message it settled. While the orchestrator thinks, the last section is its own, with the spinner under it.

- An empty chat shows the ORBIT logo, as at the first start and after `/new` or `/clear`.
- Lists are tight: no blank line between items, even when the agent wrote one.
- A running helper is in the rail. Only where the rail is hidden or can't fit, each one is a dim line at the very end of the chat, in the sections' margin with a blank row above the first: its track, its title and its time, like `─●── Architecture review · 3m`. It never wraps. A long title is cut with `…`, and the track and the time stay whole. The line goes when the helper ends and nothing takes its place, since the orchestrator's answer says the rest.
- The input rule keeps the session's total. A heading shows only its own turn's.

**The worker's reply** in a thread (hands-on, after your message to it) is its own item under a `Worker` heading in the build colour, its words drawn as the orchestrator's are. Your message to it is under `You`. Quiet keeps it, as it keeps `you` and orchestrator items, with an ask open too.

**Queued messages** are yours, sent while the orchestrator is busy or a restart waits. They wait between the chat and the input's rule, in `dim`, indented as the chat's text is, with no key. Above them is a blank row, then one heading, however many wait: `QUEUED` as the `YOU` heading is drawn (bold, its colour and column), then ` · sends when the orchestrator is free` in `dim`. Where the whole heading doesn't fit, only `QUEUED` shows. It never wraps. The area takes at most 6 rows: the blank row, the heading and the last 3 drawn lines, under one `↑ N more lines` when lines are hidden. N counts wrapped lines at the current width. A blank line sits between messages. The rows come from the chat, and the `/` list gives up as many of its own. An open plan question that was in view stays in view. The area shows on the Chat tab only. When a turn starts, its message leaves the area and is an ordinary `YOU` message at the end of the chat.

```
   I'm reading how list builds its rows now

 QUEUED · sends when the orchestrator is free
   ↑ 2 more lines
   And use a semicolon as the separator

   Keep the header row in the same order
 ─────────────────────────────────── claude (opus) · 48k tokens ──
```

**The plan question** is the orchestrator's question about the plan, with no task. It's in the chat, in the `ORCHESTRATOR` section, on a left rail: a `Plan question` heading, then the question and its recommendation line, then the options as the question picker's rows. While it waits on you the rail and heading are the Needs you colour, the heading starts with `◆`, and the input rule's left end says `plan question open`. With the input empty the picker takes `↑`/`↓` and `enter` (see the question picker, under the dock). Letters, `j` and `k` included, type into the input. While it's open it's the last thing in the chat, under the spinner and the running helpers, and all that comes in goes above it. A new question takes you to the bottom of the chat, which follows output as usual, so the options stay in view. One taller than the chat shows its end. Scroll up and no line you're reading moves, those of a question taller than the chat included. Your answer shows under it as your message, and the question draws whole, with no picker. It then stays at that point in the chat, and later items go below. The rail turns faint and the `◆` goes. A question the orchestrator closes draws the same way, with one notice line giving its reason. So does one you dismiss, with the notice `You dismissed the plan question.` The Tasks tab and `Tasks ◆ N` leave it out. A code block of more than 20 lines in it, open or answered, is one dim line behind the gutter: `│ 118 added, 0 removed · ctrl+o open` for a diff, `│ 40 lines · ctrl+o open` for any other. Its path stays above it. See Code blocks in prose.

**Its pin.** While no row of the open question is on screen, the chat's top row is one line: `◆` in the Needs you colour, then the question in the foreground, cut with `…`. It leaves out the options, code blocks and Markdown's marks. Any row of the question in view, the options included, and there's no pin. It's drawn over the chat's top row on the terminal's background, so no chat line moves when it comes and goes. `PgUp` and `PgDn` move one row less than the chat's height while a question is open, so the pin never hides a line you haven't seen. A left click goes to the bottom of the chat, where the question's options are, and the chat follows output again. It also focuses the input and keeps a draft. The pin has no key, and it's never on the Tasks or Orbit tab.

```
 Chat  Tasks ◆ 3  Orbit                                480k tokens  ? keys
 ◆ Should export ship as one feature, or should CSV go out first with JSON…
   And does anything else use it?
```

### Spec

Each version of a task's spec is a block in its thread, so the spec shows even with `stages.spec.advance: auto`. Every version folds to 3 lines (see Thread history), the latest too. The one waiting for your approval is open when it's shown. You can close it, and it folds once you've answered. Section headings are bold in the plan colour, with their text right under them.

```
Spec v2 · 2 added, 1 removed
## What to build
...prose...
## Acceptance criteria
  1. The first criterion, which wraps
     under its own number.
+ 2. A reworded criterion.
- 2. The criterion as it was before.
## Owned paths
  src/engine/queue.ts
+ src/engine/priority.ts
- src/engine/old.ts
## Checks
  bun run typecheck
  bun test
```

- The **label line** is dim and one line: `Spec v2 · 2 added, 1 removed`, cut with `…`. Version 1 has no count. An older version's ends `· replaced`. A version that changes nothing says `no changes`.
- The prose is Md. Numbered criteria keep a hanging indent. Order: prose and criteria, then owned paths, then checks.
- **Owned paths**: one per line, each a one-line element cut with `…`.
- **Checks**: the commands the build must pass, one per line, dim, each a one-line element cut with `…`. With none, the block says `Checks: none`.
- **What changed** is compared with the version before. Criteria compare by their text, with the number and spacing ignored, so a renumbered criterion is the same one. Paths compare exactly. An added or reworded criterion and an added path get a `+` gutter mark in the pass colour (2). A removed criterion or path is listed after its section with a `-` in the failed colour (1). A reworded criterion is one added and one removed. The glyph is always there, never colour alone.
- The block reads only what Orbit saved: the spec markdown, its parsed owned paths and the build checks. A draft that fails the spec checks is retried and never shown.

### Dock

The open ask, pinned above the key row, with a bar in its colour (`┃` yellow for needs you, red for blocked). History scrolls above it; the dock itself never scrolls. A new ask shows in full. Once you've written in the thread it isn't pinned any more, and it scrolls with the thread (see In the thread after you reply). It reads only what Orbit saved on the task record (`gate`, `failure`, `stepAt`, `rounds`, `owned`) and the thread's events, never an agent's words. Until you write, it's the only place the ask shows in quiet. In full, a failed check's message folds to one line in the history (`Needs you · From Orbit · 12:02 · see below · build`).

Under the ask line comes the **lead**: why it waits on you, in sentences that wrap. A held PR has no lead: its reasons are in the thread (see Held PR's reasons). A block with no failed check is its note. A question from the orchestrator is its whole message, so every option shows. Any other ask with no evidence of its own is its message. Any lead but a question's shows at most 3 lines, wrapped to the dock's width and cut at a word, then one dim line, `+ N more lines · x expand`, with N the lines hidden. `x` shows the whole lead with a dim `x fold` line under it, and `x` again folds it. A lead of 3 lines or fewer has no hint, and `x` does nothing. Another task or a new open message starts folded. Then only the evidence that helps decide: a failed check's command, errors, rounds and owned paths, a PR's size, checks, reviews, risk and link.

**Held PR's reasons.** While a PR is held, each of the merge gate's reasons is a sentence on its own line under the thread's latest merge heading, after one blank row, indented as the section's lines are. Long ones wrap. They scroll with the thread, and they show once: the full view's "Needs you" card and the details of an ask that's moved into the thread leave out the message's `Held because` section and have no lead. Quiet keeps that heading, even with an ask open. The reasons are read from `gate` on the task record, so they go once the PR is no longer held.

```
── merge ──────────────────────────────────────────── 21:54 ──

  merge.maxRisk is "none", so you merge every PR.
  The task has had 3 reviews, the most it can have. The last review passed. The worker then changed the code, and nobody
  has reviewed those changes. You can allow one more review. To raise the limit for new tasks, change
  stages.review.maxReviews.
```

**The third answer, `e`.** Two asks have one. A checks stop has `e run checks again`, and a PR held because its reviews ran out has `e review again` (`a merge   r leave it   e review again`). When the key row shortens they read `recheck` and `re-review`, and a held PR's `a` still reads `merge`. The key list has one row for both, `check or review again`. `/checks` is listed only for a checks stop. The chat and thread record the second as `You allowed one more review`.

**Last review.** Before a task's last review starts, its thread gets one line, `· This is the task's last review. Changes after it won't be reviewed unless you allow another.` With several review stages it names the stage. It shows in quiet too, until an ask opens.

A question from the orchestrator is a waiting message with lettered options and no approve or reject. Its options are the **question picker**, drawn in the dock under the question's text, and in the chat for the plan question: one row each, `a) text` (long text wraps under itself), then a row with the next letter, `d) Write your own…` after a) to c). A plan question has one more, `e) Dismiss question`, which a thread's question never has. The letter stays while you type on the row, and what you send doesn't include it. The highlighted row starts with `› `, in the Needs you colour and bold. It starts on the recommended option, which ends with a dim `  (recommended)`, unless its own text already ends with that. The recommendation is the first line of the question that says "recommend", and the first option letter in it. With none, the first option starts highlighted. `↑`/`↓` move, and stop at the ends. `enter` answers with the highlighted letter. In a thread, `j`/`k` move too and an option's letter answers at once. In the chat those letters type into the input, and with the input left the picker takes no keys. In a thread those keys come before their usual jobs in Tasks, so `j`/`k` don't move between tasks. `i`, `j`, `k`, `q` and `x` never answer by themselves, but their rows can be picked with `enter`. `enter` on `Dismiss question` closes the plan question with no answer. Its letter only types into the input. On `Write your own…` every key types into the row, with a `▏` cursor at the end: `backspace` deletes, `enter` sends the trimmed words (nothing when empty), `↑`/`↓` move off it and `esc` leaves it without sending. In a thread, `i` or the row's own letter moves to it and sends nothing. The key row shows `↑/↓ move   enter pick   a/b/c answer   i write your own`. When that doesn't fit it shortens to `i write`, then drops `↑/↓ move`. On the row it shows `enter send   esc back   ↑/↓ move`.

A halt is your own call, so it never asks you anything: a task it stops waits under Queued (`◌`, dim, "stopped by the halt") and carries on when the halt is lifted.

```
┃ PR held for you · from Orbit
┃ size      148 files · 12k lines
┃ checks    2 passed · 2 failed (ci, e2e) · 1 pending
┃ reviews   ✗ codex    changes · medium risk
┃           ✓ claude   pass · low risk
┃           before the latest changes
┃ PR        ↗ #12
```

- Line 1 is the ask, without the `ID title -` the header shows, and who sent it. It is never cut.
- Then the evidence, one row per line, label column first (10 columns). Each row is a one-line element cut with `…`. A label shows on a list's first row only. A row with no data is left out, so a review ask before any PR exists shows only the reviewers and risk.
- Review (reviewers want changes, or the merge gate held the PR): PR size, checks, then one row per reviewer: `✓` or `✗`, the model in a column, its verdict and its own risk rating. There's no overall risk row: the reviewers' rows say it, and the thread says when it holds the PR. A task with a risk and no reviews yet shows it as a `risk` row. When the PR has commits no reviewer saw (`gate.commits`), the rows say `before the latest changes`: after the one reviewer's row (`✓ claude/opus  approve · low risk · before the latest changes`), or on a row of its own when there are several or it doesn't fit. A GitHub PR's row is the link icon and `#N`, with only `#N` underlined, and a click on it opens the PR.
- Block (blocked, or checks still fail after N rounds): the failing command, its first 3 errors, rounds used as `N/MAX`, owned paths, a cause when code can tell (files outside the owned paths). "Checks still fail" is a needs-you, so it keeps the yellow bar.
- Spec: in a repo with `lifecycles:`, first a `lifecycle` row with the task's lifecycle name and the switch key (`bugfix · s to switch`, the name alone when there's no other). Then its size, then the changes since the last version (`+N −M lines` and the first changed lines), or `first version`. The spec itself stays in the thread.
- Lists stop at 3, then `+ N more · l for the full log`. The `l` key isn't built yet, so the hint stands for a log viewer to come.
- The dock is hidden while the cost breakdown shows.
- **Folded while you reply.** While the reply input is open, every dock shows one line in place of its full form, with the same `┃` bar in the ask's colour: the mark (`◆` needs you, `■` blocked) in that colour, the ask, `· #N` when the task has a PR, then the ask's keys without `i` (`◆ PR held for you · #222 · a merge   r leave it`). The keys shorten as the key row's do. The line is cut with `…` and never wraps. It's display only: on `esc` the dock goes back to its full form, and on send it goes.
- **In the thread after you reply.** Once you've sent a message in the thread while the ask is open, there's no dock, for a needs you or a blocked ask, and opening the reply input again doesn't bring it back. The key row and its keys stay. The ask is then in the thread at the point the ask was asked, above your message, once, in quiet and in full: a bar in the ask's colour, the ask and who sent it, the whole lead and every evidence row (a held PR's reasons stay under the merge heading). In full they also keep the "Needs you" card's label line and text. They scroll with the thread, and `x` does nothing. A new ask is pinned in full, even one of the same kind. An ask posted again (after `/reload`, a restart or a closed question) stays as it was: it counts as asked where the first one was. A question stays pinned in full until it's answered, as any message answers it. Once answered, the ask is one line, as ever.

### Lifecycle switch

In a repo with `lifecycles:`, `s` switches a task's lifecycle while it's at its spec stage: drafting, waiting on you or blocked. Past spec, and in a repo without `lifecycles:`, the key does nothing and shows nowhere. The key list names it only in a repo with `lifecycles:`.

`s` opens the **picker** in the dock's place, with a yellow `┃` bar:

```
┃ switch lifecycle · now feature · the spec is drafted again
┃ 1  bugfix   A fix for something that's broken, with no new behaviour.
┃ 2  chore    Upkeep with no change in behaviour.
1-2 pick   esc cancel
```

- One line for each other lifecycle: its number, its name, then its `when`. Names line up. Each line is cut with `…`.
- A number picks and closes it. `esc` closes it and changes nothing. Leaving the thread closes it. While it's open the key row is its own, and `a` and `r` don't act.
- It offers 9, then a line saying how many more and naming `orbit lifecycle`.

### Cost view

`c` shows the open task's tokens and models in place of its thread: a row for each stage that used tokens, in the task's order, named by stage and coloured by kind, then the total. Tokens under an old key (`research`, `design`, `implement`) still get a row. The name column is as wide as the longest name. The models are cut with `…` first.

### Marking and opening an item

`space` in a thread puts `› ` (Needs you colour, bold) on the newest item that folds and scrolls it into view. It goes on the item's first line: a label, a verdict line, or the first line of a build summary or a lone review. It sits in the margin, so the line doesn't move.

- The stops are the brief, each spec version, build summary and report, and each review. Several reviewers are a stop each. Only what the current view shows is a stop. If the view stops showing the marked one, the mark goes to the newest shown.
- `↑`/`↓` and `j`/`k` move between stops, stop at the ends and keep the mark on screen. With no mark they move between tasks.
- `space` opens or closes the marked one. A left click on an item marks it and does the same. A click while you're replying or picking a lifecycle closes that first, and keeps the reply's draft. Dragging to select text does neither, and copies only the lines that show. An item with nothing folded can be marked, and `space` does nothing.
- Opening keeps the item's first line on screen, from the thread's end too. Closing leaves it in view.
- `esc` clears the mark, and open items stay open. Leaving the thread, starting or sending a reply, and the lifecycle picker clear it too.
- The key row is `↑/↓ move   space open or close   esc back` while the thread shows a mark.
- With a question open, `space` on `Write your own…` types a space. On any other row it starts the mark, and the picker takes no keys until `esc` clears it. Option letters still answer, and the letter of `Write your own…` clears the mark and moves to that row.

**Ways in.** Each one opens what it's for, marks it (the first review of a round) and scrolls its first line to the top, or as near as the thread allows. One already open stays open. If quiet hides it, the thread switches to full first, as `f` does.

| Way in | Lands on |
| --- | --- |
| `/spec` | The latest spec version |
| `/review` | Every review of the newest round |
| `o` on the Orbit tab | The selected task's thread, then as `/review` |
| A `↗` line in a finished task's path | Every review of that round |

### Walkthrough view

`w` shows a held PR's walkthrough in place of the thread, with the thread's scroll keys and no dock. Scrolled up, the row above it reads `lines 1–19 of 85`, right-aligned, with `↓ N more lines` under it. `w` or `esc` goes back. It's one scrolling page with every step, so it isn't an overlay.

Each step is its number and title in bold, then why, both wrapped. Then each block: the file's path, and its diff lines. A block shows every line, with no fold past 8, because the fold would hide the lines the step is about. Long lines and paths are still cut with `…`.

**A diff line** (`src/tui/diff.tsx`) is one row: the `│` gutter, its number, its `+` or `-` sign, then the code. Orbit draws it itself.

- **One number column**, right-aligned to the block's widest: the old file's number for a removed line, the new file's for the others. A walkthrough saved without numbers has no column.
- **Added and removed lines** have a green (2) or red (1) tint across the diff's width: `mix(background, colour, 0.18)`. The gutter, number and sign are that colour. Unchanged lines have no background, and a dim gutter.
- **Changed words.** Where an added line replaces a removed one, the words that differ have a stronger tint (`0.45`) and the foreground in place of syntax colours, which can be close to the tint (a green string on green). `readable` moves the foreground toward white or black until its contrast there is at least 4.5. Two lines that share less than 40% aren't a replacement, so neither is marked.
- **Syntax colours** for TypeScript, TSX, JavaScript, Markdown and Zig: keywords 5, strings 2, numbers and constants 3, functions and methods 4, types 6, comments 8. Other code is the foreground. With `tui.downloadParsers` on, Bash, C, CSS, Go, HTML, Java, JSON, Lua, Python, Ruby, Rust and YAML have them too. Such a diff is drawn at once, all foreground, and takes its colours when the parser is ready. Nothing says a download is running or failed. Other file types are all foreground. Code blocks in the chat and in threads take the same colours (see Overflow).
- **No background reported** by the terminal, and no light or dark mode: there's nothing to tint from, so the gutter and sign alone are coloured, and changed words are underlined.

The key row has `w walkthrough` only while there's one to open: the PR is held for you, and its change is still the one the walkthrough was made from. Nothing else in the thread says it exists. The view closes if the PR stops being held.

### Commenting on a line

`n` picks a line of an open spec, in the thread, or of the walkthrough. It needs no mark. With several specs open it takes the marked one when that's in view, else the topmost in view. With none in view it does nothing. The first line in view sits on the selection band. `↑`/`↓` and `j`/`k` move it, and the thread scrolls to keep it on screen. `enter` opens the input for the note with the line still on its band. `enter` sends, closing the walkthrough, and the thread shows the comment at its end. A comment on an older spec starts `On Spec v1 (replaced), …`. `esc` steps back one level: typing, picking, then the thread or the walkthrough. A half-written reply in the input waits while you write the note.

`E` opens the task's files in the user's editor. Its results are one line on the input's rule for 5 seconds, like `/model`'s. After a terminal editor, the line shows once Orbit has the screen back. The key is under `?` and never in the header or the thread's key row.

- **One pick is one line as written:** a heading, a line of prose, a criterion with the lines under it, an owned path, a step's title, a file's path or a diff line. A line that wraps is one pick and its band covers all its rows. A picked diff line has the band alone, with no diff tint, and keeps its sign and syntax colours, so it can't pass for an added, removed or unchanged line. Nothing else changes while picking. The label line, removed (`-`) lines and checks can't be picked.
- While picking, the spec or walkthrough draws every line on its own row and folds nothing, so a long code block in a spec shows whole. The rest of the thread looks as it did, and the line at the top of the view stays there.
- The key row has only `↑/↓ move   enter comment   esc back` while picking and `enter send   esc back` while typing. The other keys do nothing while picking.
- While typing, the input rule reads ` comment on T3 `.
- The comment is sent as plain reply text: `On <where>:`, the line quoted with `> `, a blank line, then the note. A diff line's `<where>` ends in `file:line`, or the file alone when the line can't be placed.

### Live line

A working task with no open message has no dock. Its thread's last line is the live line, under the current stage's section and in its margin: a mark, then `agent · round N · time on the step`, like `▸ claude (opus-5.6) · round 1 · 22s`. The agent is the label line 2 of the header shows otherwise (see Thread header), so several reviewers are each named. When the step's name differs from the stage's, the step comes after the agent: `▸ claude (opus-5.6) · research · round 2 · 3m12s`. It doesn't name the stage, which the stage track does. The time ticks each second. It isn't pinned: it scrolls with the thread, and nothing takes the dock's place. It names no file. It never wraps. A short line cuts the agent with `…`, then drops it, so the round and time stay readable.

### Key list

The user can change keys with `tui.keys`, and this file names the defaults. A hint that names a changeable key takes it from `src/tui/keys.ts` when it's drawn, never writes the letter. Code that tells hints apart goes by the action's name, as a user's letters can be anything.

`cmd+up` and `cmd+down` arrive as `super`, through the kitty keyboard protocol, and only from a terminal that doesn't keep them for itself. So `Home` and `End` always do the same job. `docs/findings.md` has what was checked.

`?` or `/keys` opens a box over the screen with only the keys for where you are. Labels are short.

**Chat and Orbit** show the screen's own group, then Anywhere. Built by `keyList` from the keymap's `desc` and `group`, so labels live on the bindings. A key and label shows once per box. Rows that only act on one screen sit in that screen's group. The groups flow into two columns and a group may run over into the second.

**Tasks** groups its keys by what you're doing, with a bold heading on each group and a blank line between groups. The rows and their order are `TASK_KEYS` in `src/tui/app.tsx`, which names actions, so the user's own keys show.

| Column | Groups |
| --- | --- |
| Left, what you do to a task | **Answer**, **Open**, **Change** |
| Right, getting around | **Move**, **Show or hide**, **Anywhere** |

A Tasks group is never split between columns. `s` shows only in a repo with `lifecycles:`. A new thread key needs a row here, and a test fails without one.

The box always fits 24 rows, `any key closes this` included, at 80 and at 130 columns. On Tasks each column is 18 lines with every row in, which fills the 24: three rows above the box, two borders, 18 lines and the footer. So its footer has no blank line above it in two columns. There's no row to spare, so a new Tasks key needs a merged row, not a taller box. With the user's keys longer than the defaults, a list that would wrap in two columns is one column instead, left groups first, and scrolls when it's too tall. Check it with the `testRender` tests at 24 rows and a `bun run shot --keys "type:?"` at `--size 80x24`.

### Window

Every popup and picker has the same anatomy, top to bottom:

- **Heading.** Says what the window is.
- **Subtitle.** One line.
- **Rows.** Numbered. They scroll inside the window when there are too many. The selection band spans the full row. Marks (the current choice) sit in their own fixed column.
- **Footer.** Fixed. Names the keys. `esc` closes. Names `←`/`→` when there's another page to move to.
- **Pages.** A window with more than one page uses `←`/`→` to move between pages. `↑`/`↓` move within a page. The `/agents` and `/model` picker is the example: agents ← → models. In the picker, `tab` and `shift+tab` change effort.

The window fits 80x24 and clears the area it covers. The fit test and the overflow rule are in [Overflow](#overflow).

Example, the `/model` and `/agents` picker:

- **Models view.** The heading names the current agent. Rows are numbered models. The rest fold under `More models (N)`. An effort line sits below them: `tab` cycles low, medium, high, and `shift+tab` goes back. The footer reads `↑/↓ move · ← agents · enter use · esc cancel`.
- **Agents view.** Lists each agent with its model count.
- Picking an agent opens its models. The switch happens only when a model is picked there.
- **Workers and reviewers view.** Only when opened with `/model` in a task's thread, and first there. The heading is `Select worker or reviewer`. Each row names one and says what it runs, then a pick that waits: `Worker  claude/opus at high effort, then codex/gpt-5`. `→` or `enter` opens the models of its agent. The pages are workers ← agents ← models. The subtitles of the other two views name the worker or reviewer and the task: `Pick a Claude model for the worker, on T4 only.`
- With no worker or reviewer to change, no window opens. The reason shows on the input's rule for 5 seconds.
- The thread's line about the change wraps, where other one-line records are cut. Its end says whether it's now or from the next session.

### Key row

One line above the input. Only the keys that work right now. In a repo with `lifecycles:`, a task at spec has `s switch lifecycle` before `i`, shortened to `s lifecycle` with the others. Keys that answer the ask take its colour. Drops dim keys first.

`i` names who a reply goes to: `i reply to the spec agent` at spec, `i reply to the orchestrator` otherwise, and `i reply to the worker` at `autonomy: hands-on` while the task is at a build stage with no open orchestrator question. An open question's key row has its picker keys instead, and `i` there moves to `Write your own…`, as the row's own letter does. The reply still goes to the orchestrator. Other rows shorten to `i reply` as before. One helper (`recipientOf`, `src/tui/thread/recipient.ts`) decides the recipient for this row and the input rule. Picking a line and typing its note have their own rows (see Commenting on a line).

### Input

- The rule above it says who you're writing to and their context use. Its status gets the chat column less 4 columns, and less the reply label. It never shows a running count. It drops the adapter and model first, then the context part. Tokens stay. While the orchestrator starts, its status is `⠋ starting claude` (see Starting). The reply label is never cut. It reads `reply to T3`, or `reply to T3's worker` where the key row says the worker, and `comment on T3` while you type a note about a line.
- While the input starts with `!`, the rule and all its labels are the Needs you colour.
- What you type grows to 6 lines, then scrolls inside itself.
- `↑` on the first line and `↓` on the last go through past prompts. A recalled `/` command doesn't open the `/` list until it's edited, so the arrows carry on through the prompts. A recalled `[Pasted Text #N]` stands for its full text. A recalled `[Image N]` is only text, and so is the placeholder in an old prompt whose paste wasn't saved.
- A pasted image is `[Image N]`. N counts every image pasted in the conversation, so it carries on after a reload. Pasted text over 10 lines is `[Pasted Text #N]`. The agent gets the whole text when you send. The same text pasted again, with the cursor right after its placeholder, replaces the placeholder with the full text. Ten lines or fewer go in as typed.

## Overflow

| Content | Rule |
| --- | --- |
| Prose | Wraps. Bullets and numbered criteria keep a hanging indent |
| Code blocks in prose | A plan question's blocks, open or answered, show every line and wrap up to 20 lines, since you approve what they show. Past 20 lines the block is one dim line with its counts (`118 added, 0 removed`, or `40 lines`), and `openCode` opens all of that question's long blocks in the `code` overlay: a bold `N blocks · N lines` heading, then each block under its path or the line before it, in bold, with long lines wrapped. `c` copies it with no line broken. The line names the key only while it would open that question: the open one always, an answered one until a newer block folds. A `command` block, one you have to run, shows every line, wrapped at words, dim behind a `│` gutter, with no fold and no syntax colours, and copies with no line broken. A plan question still makes one longer than 20 lines one dim line. In all others long lines wrap too, at the last column, with the gutter down every row, and copy with no line broken. The fold counts the block's lines, not the rows they wrap to. Past 8 lines: the first 6, then `… N more lines`, except in the walkthrough view, which shows them all. In the Chat, the newest folded block's line adds ` · ctrl+o open` (cut like the line). `ctrl+o` opens that block in full in the `code` overlay (heading, lines, footer `c copy · esc close`). Long lines wrap there, so none is cut. A tall block scrolls with dim `↑/↓ N more lines`, counting rows as drawn. `c` copies it with no line broken. Dim, behind a `│` gutter. A block fenced ```` ```diff ```` colours its lines: `+` (not `+++`) in the pass colour (2), `-` (not `---`) in the failed colour (1), `@@`, `---`, `+++`, `diff ` and `index ` lines dim, context in the code colour. In your messages and agents' replies, a block fenced with a language that has syntax colours (see Walkthrough view) takes them, with other code in the foreground. It's drawn dim at once and only its colours change when they're ready. While a reply streams, a block waits for its fence to close. The gutter and the `… N more lines` row stay dim. The overlay shows the same colours, and `c` copies the plain lines. Any other block stays dim: one with no language or an unknown one, one whose parser is missing, and all in specs, reviews, walkthrough prose and plan questions |
| A tool call | One line: time (`HH:MM`, when the TUI first saw it), a status, then the tool: `15:42 ✓ Read src/tui/tools.ts`. The status is a green `✓`, a red `✗`, or a one-column spinner while it runs. No column is right-aligned. The tool is the title's verb and target, and a shell (`Run`) call is only its command. Only the tool is cut: its paths first, longest first, in the middle, then the middle of the text. The end of a command is never cut |
| A shell command | Newlines and runs of spaces become one space. A leading `cd <dir> &&` or `cd <dir>;` goes, with or without `Run` in the title, so only the command after it shows. A heredoc shows its first line and `⏎ +N lines`. Cut in the middle, never at the end |
| A path | In a task's thread, a path inside its worktree (`<repo>/.orbit/state/worktrees/<id>`) shows relative to it (`src/x.ts`), and the worktree itself shows as `.`. Any other absolute path under `$HOME` starts with `~`. A path too long for its row is cut in the middle, keeping the first folder and the file, and as many more leading folders as fit: `src/tui/…/render.tsx`. The chat has no worktree, so it only gets `~` |
| Reads in a row | Planned: one line, `read 14 files`, the names that fit, `+N`. Until then each read has its own row |
| A turn's tool calls | Folded: one line in one of three forms, each ending ` · ctrl+t`. While a call runs, a dim spinner and the latest running call: `⠋ bun run typecheck · ctrl+t`. Then a green `✓` and how many calls the turn made: `✓ 6 tool calls · ctrl+t`, `✓ 1 tool call · ctrl+t`. When the latest call failed, a red `✗` and that call: `✗ bun run typecheck · ctrl+t`. Only the mark is coloured, the rest is dim. A call is cut as a row's is, the hint never, and the line never wraps. `ctrl+t` lists the last 12, older ones behind a dim `↑ N earlier`. A thread folds and lists its own calls the same way |
| Numbers | `950`, `45k`, `1.2M`, `1.2B`, `1T` |

Set `wrapMode="none"` on every one-line element.

### Windows

No window runs past the bottom of the terminal, from 80x24 up. A window that can't fit scrolls inside itself, with the cursor (the highlighted row) in view. Its footer always shows. A window with no cursor, like the `?` key list, scrolls with ↑/↓ (and j/k) and shows dim `↑ N more lines` and `↓ N more lines` lines for what's above and below. Its heading and footer stay put.

Every new overlay goes in the registry, `src/tui/windows/overlays.ts`, and gets an opener in `test/overlays.test.tsx`. That test opens each one at 80x24 and 130x50 with enough content to overflow. It fails when a window ends past the last row, when its footer is missing, or when a registry entry has no opener. Give the window's outer box the id `overlay-<id>`.

## Quiet view

A thread shows **quiet** or **full**. Quiet is the default for everyone. `f` switches. To open threads full, set `"tui": { "threads": "full" }` in `~/.config/orbit/config.json`. It changes what a thread shows, never what keys do, so it isn't a mode (ADR 0008).

Quiet keeps the header, ladder, brief, one line per stage, results, messages to the user, their answers, the dock and the live line. It hides tool calls, the fold line and the worker's own progress lines. **With an ask open**, quiet shows only the last round's work (its results, or the spec you're asked to approve) and what was said since. The ask is in the dock, once: no card in the thread, nothing in the header. A held PR's merge heading and reasons stay too. Once you've written in the thread there's no dock: the ask's details are in the thread where it was asked, and quiet keeps them and what followed. Full shows everything, with tool calls folded (`ctrl+t` lists them). `f` flips one switch for every thread, for the session. An unrecognised `tui.threads` value means quiet. Only the personal file is read for it.

## Verifying a UI change

1. Test the TUI with OpenTUI's `testRender`, as the `test/tui-*.test.tsx` files do with `test/fixtures/tui.tsx`.
2. Add every new view or one-line element to `views` in `test/fixtures/layout.tsx`. The `test/layout*.test.tsx` files render a heavy run at 80, 100, 130 and 170 columns and fail when a one-line element wraps or is cut with no `…`.
3. Give the demos in `src/tui/demo.ts` the state your change draws. The sample demo (`orbit --demo`) shows the usual case. The heavy demo (`orbit --demo heavy`) is the worst case, and the layout test renders it, so add long and crowded states there. `orbit --demo halted`, `spent`, `reloading` and `outdated` open the header in each state that stops work: screenshot them with `bun run shot -- bin/orbit --demo halted`. `orbit --demo lifecycles` has three lifecycles, and an added review ring on Orbit.
4. Screenshot both demos with `bun run shot` and `bun run shot --heavy`, at `--size 80x24` and `--size 130x36`, and once with `--light`. Use `--keys` to reach the view.
5. Take each screenshot with `--name "<what it shows>"` and `--out` in `$TMPDIR`, such as `bun run shot --name "thread folded" --size 130x36 --out $TMPDIR/thread-130.png`. Hand them in through `submit_build`'s `screenshots`, as absolute paths. The thread and the PR show them. A TUI task that hands in none says so in its build summary.
6. Compare the 80x24 and 130x36 screenshots against the user's reference, when there is one, before hand-in. The reviewer looks at the screenshots too.
7. Look at every screenshot. Done when nothing wraps, every cut has its `…`, and what needs the user is the first thing you see. End your reply with what the user should try in the real app and what to look for.

**The `/` list** opens on a `/word` under or just before the input's cursor, so it can sit mid-line. Mid-line it lists only the agent's commands. It's the same overlay, so the same rules apply: it stays inside the terminal and scrolls to the highlighted row.

In a thread the same list sits over the reply input (`slash-task` in the registry). It holds only the task's own commands, each only while it can run, and opens only on a reply's first word. A command typed in full that can't run shows a hint on the input's rule: `/spec can't run on T3 now`. Approving and rejecting are never commands.
