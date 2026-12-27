# Configuration

| File | Holds |
| --- | --- |
| `.orbit/workflow.yaml` | The lifecycle: stages, reviewers, instructions, checks, approvals and the merge policy. And your [named workflows](named-workflows.md). `orbit init` starts it as a copy of `~/.config/orbit/workflow.yaml` when that exists, else a built-in template. Only init reads that personal file, never a run |
| `.orbit/config.json` | Your own [settings](#settings) for this repo, such as agents, budgets and the most workers. Not committed |
| `~/.config/orbit/config.json` | Your personal settings, which win over the team's |
| `.orbit/memory.md` | What you asked the orchestrator to [remember](#memory) for this project. Not committed |
| `~/.config/orbit/memory.md` | What you asked the orchestrator to remember for every repo |
| `.orbit/spec.md` | The template every spec follows. Optional. Else `~/.config/orbit/spec.md`, else a built-in one |

Commit `.orbit/workflow.yaml` (and `.orbit/spec.md` if you use it), so your team shares one setup. `.orbit/config.json` holds your own settings for this repo. Orbit keeps it out of git through `.git/info/exclude`, never your `.gitignore` (ADR 0047). Orbit reads `workflow.yaml` and `config.json` when it starts or reloads. It reads `autonomy`, budgets and `writeFolders` again as it runs.

You can ask the orchestrator to change these files in the chat, such as "remove the merge checks". It sends Orbit the text to find and the text to put there, or the whole file when it's new. Each text to find must be in the file exactly once. Orbit refuses a file that doesn't parse or that it couldn't launch with, and says why. Otherwise the chat shows a diff with yes and no. Only yes writes the file, and Orbit then says whether the change takes effect now (`autonomy`, budgets and your personal `writeFolders`) or after `/reload` or a restart (everything else). `update_config` can change only these three files: `.orbit/workflow.yaml`, `.orbit/config.json` and `~/.config/orbit/config.json`.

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

## Settings

These go in either `config.json`. Your personal file wins.

| Setting | Values | Default |
| --- | --- | --- |
| `autonomy` | `"hands-on"`, `"balanced"` or `"hands-off"`. See [Autonomy](#autonomy) | `"balanced"` |
| `defaultAgent` | `"claude"` or `"codex"` | `"claude"` |
| `orchestrator.agent` | `"claude"` or `"codex"` | `defaultAgent` |
| `orchestrator.model` | A model the agent offers | The agent's own |
| `orchestrator.effort` | An effort the agent offers, such as `"low"`, `"medium"` or `"high"` | The agent's own |
| `orchestrator.instructions` | [Instructions](#instructions) | None |
| `helper.agent` | `"claude"` or `"codex"`. Runs the orchestrator's [helpers](tui.md#helpers) | `defaultAgent` |
| `helper.model` | A model the agent offers | The agent's own |
| `helper.effort` | An effort the agent offers | The agent's own |
| `mcpServers` | A list of MCP servers for every role, or the roles each names | None |
| `orchestrator.mcpServers` | A list of MCP servers for the orchestrator only | None |
| `orchestrator.agentMcpServers` | `true` or `false` | `false` |
| `skills` | A list of `{ name, roles? }` | None: stage agents get no skills, the orchestrator all |
| `models` | A list of `{ agent, model, skills }`: the [skills that come with a model](#skills-for-a-model) | None |
| `orchestrator.useRelevantSkills` | `true` or `false` | `false` |
| `orchestrator.compactAt` | A whole number of tokens, 0 or more. `0` turns it off | `120000` |
| `orchestrator.foundIssues` | `"ask"`, `"roadmap"` or `"task"` | The [autonomy](#autonomy) level's: `"roadmap"` at `balanced` |
| `orchestrator.reviewNits` | `"ignore"`, `"roadmap"` or `"task"` | `"roadmap"` |
| `workers.max` | How many tasks are worked on at once | `3` |
| `workers.sharePaths` | `true` or `false` | `true` |
| `budget.task` | Tokens: a number of 0 or more | No limit |
| `budget.run` | Tokens: a number of 0 or more | No limit |
| `roadmap` | A path from the repo root | `"docs/ROADMAP.md"` |
| `adr` | A folder from the repo root | Unset |
| `checks.minutes` | A number above 0 | `15` |
| `checks.concurrency` | A whole number above 0 | `1` |
| `keepAwake` | `true` or `false` | `true` |
| `tui.threads` | `"full"` or `"quiet"`. Personal file only | `"quiet"` |
| `tui.notify` | `false` turns terminal notifications off. Personal file only | on |
| `tui.downloadParsers` | `true` downloads parsers for [more syntax colours](#more-syntax-colours). Personal file only | `false` |
| `tui.icons` | An object that swaps the TUI's [icons](#icons). Personal file only | see [Icons](#icons) |
| `tui.keys` | An object that changes the TUI's [keys](#keys). Personal file only | see [Keys](#keys) |
| `editor` | The command that opens a task's files, such as `"nvim"` or `"code"`. Personal file only | `$EDITOR`. See [Your editor](#your-editor) |
| `pruneAfterDays` | A whole number of 0 or more. Personal file only | `30` |
| `writeFolders` | A list of folders [outside the repo](#files-outside-the-repo) Orbit may write in after you say yes. Personal file only | None |

A `budget` that isn't an object, or a `budget.task` or `budget.run` that isn't a number of 0 or more, stops Orbit launching, and `orbit doctor` names the file and key.

For example:

```json
{
  "orchestrator": { "agent": "claude", "model": "opus", "effort": "medium", "foundIssues": "roadmap", "reviewNits": "roadmap" },
  "budget": { "task": 2000000, "run": 20000000 },
  "workers": { "max": 3, "sharePaths": true },
  "roadmap": "docs/ROADMAP.md",
  "adr": "docs/adr/",
  "checks": { "minutes": 15, "concurrency": 1 },
  "keepAwake": true
}
```

A personal file that changes `orchestrator.agent` or `helper.agent` and names no model drops the team's model.

`defaultAgent`, `"claude"` or `"codex"`, picks the agent for every role that names none, in both `workflow.yaml` and `config.json`. Your personal file wins. Unset, it's `claude`. A role with no `model` runs its agent's own default model. Two reviewers on the same agent and model are told apart by number, such as `claude` and `claude#2`.

Claude and Codex can take any role. Antigravity can only review: use `agent: antigravity` under `stages.review.reviewers` or `stages.review.fallback`, and nowhere else. It needs `agy` on your PATH, logged in. Orbit gives it file reads and Orbit's own tools, with no edits and no shell, and a hook denies everything else. That includes any MCP server you give reviewers. Orbit won't start it in another role, and `orbit doctor` says why. Before each review session it's asked to try one write, which the hook has to refuse. If Orbit can't prove that, the session doesn't start, and the review goes to the `fallback` when one is set. With none, the task blocks. Its `effort` is `low`, `medium`, `high` or `xhigh`. Like Codex, it can't be limited to a list of skills.

Gemini is known to Orbit but can run no role yet. If any role or `defaultAgent` names another, Orbit won't launch, and says which file, role and name.

`tui.threads` in your personal `config.json` sets how threads open: `"full"` shows tool calls and progress lines, anything else (the default) is quiet. `f` switches while you work. The team file is never read for it.

`tui.notify` in your personal `config.json` set to `false` stops the TUI sending a terminal notification when a task needs you. Any other value, a missing setting or a file that doesn't parse leaves it on. The team file is never read for it.

### More syntax colours

A [walkthrough's](tasks-and-threads.md#walkthrough-of-a-waiting-pr) diffs have syntax colours for TypeScript, TSX, JavaScript, Markdown and Zig. So does [fenced code in the chat](tui.md#code-in-a-message) and in a task's thread, when it names its language. `tui.downloadParsers` in your personal `config.json` adds Bash, C, CSS, Go, HTML, Java, JSON, Lua, Python, Ruby, Rust and YAML:

```json
{ "tui": { "downloadParsers": true } }
```

It's off by default, and Orbit then downloads no parsers. Any value but `true`, or a file that doesn't parse, leaves it off. The team file is never read for it. A change shows after `/reload` or a restart.

- The first diff or code block in one of these languages shows at once without syntax colours. Either can start the download. Orbit downloads that language's parser in the background, and the colours appear when it's ready.
- Parsers come from each grammar's own GitHub repo, at a version and checksum fixed in Orbit's code. A file that doesn't match its checksum is never used. You can't add a language or a URL.
- The files stay in `~/.config/orbit/_assets/`, so each version is downloaded once. If you keep `~/.config` in git, ignore `orbit/_assets/`.
- If a download fails, the diff or code block stays without syntax colours. The error is in `.orbit/state/log.jsonl`, and Orbit tries again after its next start or `/reload`.

### Files outside the repo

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

### Icons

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

### Your editor

`editor` in your personal `config.json` is the command `E` [opens a task's files](tasks-and-threads.md#opening-the-files-in-your-editor) with. The team file is never read for it. Without it, Orbit uses `$EDITOR`.

```json
{ "editor": "tmux split-window -h nvim" }
```

- **Arguments.** Text is split at its spaces, and so is `$EDITOR`. For an argument that has a space in it, write a list: `["nvim", "--cmd", "set number"]`. No shell runs it, so quotes, `~` and variables aren't expanded.
- **Who gets the screen.** The first word decides. VS Code and its forks (Cursor, Windsurf, VSCodium and others), Zed, Sublime Text, TextMate and `tmux` run beside Orbit. Anything else takes over the screen until you quit it.
- **What it's given.** The editor named anywhere in the command decides, so Neovim in a `tmux` split still opens read-only with its quickfix list. An editor Orbit doesn't know gets the file paths and no line number.

It's read each time you press the key, so a change counts at once. A value that isn't a command is skipped, and the chat and `orbit doctor` say so.

### Keys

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

**Fixed keys.** `enter`, `shift+enter`, `alt+enter`, `ctrl+j`, `esc`, the arrows (`cmd+up` and `cmd+down` too) and `ctrl+c` can't be given to an action. They keep every job they have, such as `enter` to reply beside `i`. `space` also stays a second way to open a task from the task list and on Orbit. `/` always lists [a task's commands](tui.md#a-tasks-commands) in its thread, so an action that works there can't have it.

Some keys don't move with an action:

- `tab` still completes the highlighted `/` command while that list shows, whatever `nextTab` is.
- The question picker keeps `j`, `k` and `i`.
- Picking a line to comment on keeps `j` and `k`. The key list and the code view keep their own keys too.

An open question's option letters win over any action.

**Clashes.** Two actions clash when they have the same key and work in the same place. An action also clashes with a fixed key used in its place, such as `space` in the task list or `/` in a thread. A doubled letter uses up that letter, so `zz` clashes with `z`. Orbit checks with all your changes applied, so two actions can swap keys. Each changed action that still clashes goes back to its default. `"openWalkthrough": "s"` on its own is a clash, as `s` is `switchLifecycle` in a thread, even in a repo with no `lifecycles:`.

An unknown action, a key that isn't allowed or a clash is skipped: the default is used, the other entries still count, and the chat and `orbit doctor` say why. A change shows after `/reload` or a restart. `orbit --demo` uses your keys too.

`pruneAfterDays` in your personal `config.json` sets how old a done or dropped task must be before Orbit removes it on start, with its worktree and local branch. `0` turns it off. A value that isn't a whole number of 0 or more counts as unset. `orbit prune` does the same by hand and uses this value as its default age (30 when it is 0). A task that an unfinished task lists in `after` is never pruned.

`mcpServers` in either `config.json` lists MCP servers for every agent Orbit starts: `{ "name", "url", "headers"?, "roles"? }` over HTTP, or `{ "name", "command", "args"?, "env"?, "roles"? }` over stdio. `roles` is a list of `orchestrator`, `helper`, `spec`, `report` (research and design stages), `worker` (build stages, and a worker fixing review findings) and `reviewer`. With no `roles`, every role gets the server, read-only ones too. The two files' lists merge by name, and your personal file wins. Orbit's own `orbit` server is always passed as well. `orbit run` sessions get only Orbit's own. An Antigravity reviewer can't use yours: its hook denies every server but Orbit's.

**An MCP tool isn't held to the owned paths or to read-only access.** Those guard the agent's built-in tools. A server you give a worker can write outside its owned paths, and one you give a spec agent, a report agent or a reviewer can write at all. Give a server only to the roles that need it. A Claude session with any such server also gets `ToolSearch`, which loads the server's tools.

`orchestrator.mcpServers` has the same shape and reaches the orchestrator only, as if it had `roles: ["orchestrator"]`. `/mcp add` saves to it, and `/mcp` lists it. When a name is in both lists, the later file wins, and in one file the top-level entry wins.

`orchestrator.mcpServers` in either `config.json` lists extra MCP servers for the orchestrator: `{ "name", "url", "headers"? }` over HTTP, or `{ "name", "command", "args"?, "env"? }` over stdio. The two lists merge by name, and your personal file wins. An entry with no name, with neither `url` nor `command`, or named `orbit` is skipped. URLs and args can hold secrets, so keep those in your personal file. A Codex orchestrator is read-only: when Codex asks permission for one of these tools, Orbit denies it unless it's a read.

`orchestrator.compactAt`, in either `config.json`, is the context size in tokens past which Orbit compacts the orchestrator. Unset, it's `120000`. `0` turns it off, and your personal file wins. When an orchestrator turn ends with its context above the number, Orbit sends the agent's own `compact` command as the next turn, and the chat shows one dim line, such as "Compacted the orchestrator's context (412k tokens).". The command's own output stays out of the chat. An agent that offers no `compact` command gets nothing sent: the chat says so once per session, and `orbit doctor` warns on its Compact line. A value that isn't a whole number of 0 or more is skipped with a warning, and the default applies.

`skills` in either `config.json` turns your skills on per role. Stage agents start with none, which saves about 10k tokens per Claude session (18.5k with every skill, 8.6k with none).

```json
"skills": [
  { "name": "code-review", "roles": ["reviewer"] },
  { "name": "typescript-magician", "roles": ["worker"] }
]
```

- `roles` are `orchestrator`, `spec`, `report` (research and design), `worker` (build stages and fixes after a review) and `reviewer`. No `roles` means every stage role. A [helper](tui.md#helpers) gets only the skills you or the orchestrator name for it in the chat, never one from this list.
- The two lists merge by name, and your personal file wins.
- The orchestrator keeps every skill unless an entry names `orchestrator`. Then it gets only the entries that name it.
- A skill in a stage's `instructions.skills` in `workflow.yaml` is also on for that stage, so its "Use these skills" line names skills the agent has.
- A plugin's skill, such as `engineering:tdd`, needs its plugin [turned on](#plugins) for the role. Turning the plugin on already turns on all its skills, so an entry here isn't needed. An entry for a role that has the plugin off stops its sessions starting.
- Codex can only keep all skills or none. A skills entry for a role on Codex stops that session starting. `orbit doctor` has a Skills line for each agent.
- An entry with no name, or `roles` that isn't a list, is skipped with a warning. An unknown role is ignored with one.

<a id="plugins"></a>
**Plugins.** `plugins` in either `config.json` turns on Claude Code plugins for your stage agents, so they can use the skills in them. With no entry, a stage agent starts with your plugins off.

```json
"plugins": [
  { "name": "engineering@synced", "roles": ["worker"] }
]
```

- `name` is the plugin's full ID, `plugin@marketplace`. `claude plugin list` shows yours. Install it in Claude Code first: Orbit doesn't install or update plugins.
- `roles` are `spec`, `report`, `worker` and `reviewer`. No `roles` means all four. The orchestrator and [helpers](tui.md#helpers) never get a plugin from this list, so those two roles are ignored with a warning.
- The plugin loads whole. Its hooks run, and all its skills and commands are on. Each one costs tokens in every session.
- Its skills are named `plugin:skill`, such as `engineering:tdd`. You can use that name in `skills`, `instructions.skills`, `models` and in the chat for one task.
- Its MCP servers don't load. Add the ones you need to `mcpServers`.
- The two lists merge by name, and your personal file wins. Orbit reads both files each time a session starts.

**A plugin's hooks run code that Orbit doesn't control, as your user.** Orbit's guard holds only the agent's own tool calls. With a plugin on, it still refuses an edit outside the owned paths, any edit by a read-only role, and a forbidden command such as a push, even when a hook approves the call or changes it. It can't stop what a hook's own process does: that can write any file and run any command. Turn on only plugins you trust.

A session doesn't start, and says why, when:

- the plugin isn't installed, or is installed only for another folder
- it has a `PermissionRequest` hook, which could approve a call in Orbit's place
- Orbit can't read its hooks, or it needs another plugin that isn't on for the role
- the role runs on an agent that can't load plugins. Only Claude can. Changing a task to another agent is refused for the same reason
- the role is given a `plugin:skill` whose plugin is off for it. The message shows the entry that turns it on

`orbit doctor` has a Plugins line for each agent once the list has an entry, and `orbit config --verbose` shows each entry and its file.

Two limits:

- A skill that runs a shell command as it loads (`` !`command` `` in its `SKILL.md`) fails in these sessions.
- Some plugins load in every stage session with no entry here: synced ones, ones in a skills folder and ones built into Claude Code. Their hooks run too, and Orbit doesn't check them. Only their skills are hidden. To stop one, turn it off in Claude Code.

<a id="skills-for-a-model"></a>
A less powerful model can use more help. `models` in either `config.json` bundles skills with one:

```json
"models": [
  { "agent": "claude", "model": "haiku", "skills": ["typescript-magician", "worthwhile-tests"] }
]
```

Every stage session on Claude's Haiku then gets both skills, on top of the ones it already gets. Its instructions name them, and say to use each one when it fits the work. Sessions on any other model are unchanged.

- `model` must match the session's model exactly, as you wrote it in the config or picked it in the TUI. `haiku` doesn't match `claude-haiku-5-5`. If you use both, add an entry for each.
- A role with no `model` matches no entry, because Orbit doesn't know the agent's default. Set `model` on the role.
- An entry reaches every stage role on that model. The orchestrator and helpers never get these skills.
- The skills follow the model. After a model change, an escalation or a handover to a fallback reviewer, the next session gets the new model's skills. A session that switches model while it's open keeps the skills it started with.
- Orbit reads both files each time a session starts. Entries merge by agent and model, and your personal file's entry wins. Give it `"skills": []` to turn a team entry off.
- The skills must be in `~/.claude/skills` or the repo's `.claude/skills`, as above, or come from a [plugin](#plugins) that's on. An entry reaches every stage role on the model, so turn the plugin on for each of them.
- Reviewers check for skipped skills. Each reviewer is told which of these skills Orbit saw the worker open. A skipped one is a finding only when it left a real problem in the change, and the worker fixes it like any other finding.
- Codex can't limit skills, so a session on a Codex model with an entry doesn't start. Changing a task to that model is refused, and `orbit doctor` fails its Skills line.
- An entry with no `agent` or `model`, or with `skills` that isn't a list, is skipped with a warning. `orbit config --verbose` shows each entry and the file it came from.

To use a skill for one task, you don't need the config. Tell the orchestrator, such as "use the pdf skill for this", and it gives the skill to that task. A skill you name is always passed on. The orchestrator also picks skills that clearly fit a task only when `orchestrator.useRelevantSkills` is `true`. It's off by default, because each skill costs tokens. Set it in either `config.json`, and your personal file wins. A change shows after `/reload` or a restart.

- The worker gets it, unless the orchestrator names other roles: `spec`, `report`, `worker` or `reviewer`. It adds to what `skills` gives the role.
- The skill must be in `~/.claude/skills` or the repo's `.claude/skills`. A [plugin's](#plugins) skill works too, when the plugin is on for the role. Orbit refuses any other name when Claude can run the role, and refuses a plugin's skill when any agent that can't load plugins could run it. No task is created, and the orchestrator is told why. A worker runs in its own worktree, so a skill in the repo must be committed and pushed.
- On Codex, a task's skill doesn't stop the session starting. Codex keeps all its skills, so Orbit only tells it which to use, and can't check the name.

`orchestrator.agentMcpServers`, `true` or `false`, in either `config.json` sets whether the orchestrator also keeps the agent's own MCP servers. Unset, it's `false`. Your personal file wins. `/mcp agent on|off` sets it from the chat, and `orbit config --verbose` says which it is.

`workers.sharePaths`, `true` or `false`, sets whether a worker that would sit idle takes a task that shares owned paths with a running one. It's on by default. Tasks that share no paths still start first. Each task has its own worktree, so the two don't touch each other's files. If they changed the same lines, the one that lands later is rebased and its worker resolves the conflict, which costs tokens. Set it to `false` and a task waits until no running task owns any of its paths. Your personal file wins, and a change takes effect after a restart or `/reload`.

`checks.concurrency` is how many checks run at once, across all tasks. It's a positive whole number, and the default is 1. A check with no free slot waits its turn, so several workers don't swamp your machine. Checks also run at a lower CPU priority (`nice`), so agents and the TUI stay responsive. This covers the checks Orbit runs, not commands an agent runs in its own shell. A change takes effect after a restart or `/reload`.

Workers run the checks with Orbit's `run_checks` tool, so those runs use the same slots, priority and time limit. A call answers when the checks finish. If they take over 30 minutes (50 seconds on Codex), it says they're still running, and the worker calls again and waits on the same run. Waiting like this never counts as the worker repeating itself. When the worker's last run passed and no file has changed since, Orbit doesn't run the checks in `done.checks` again at hand-in. Checks a build stage adds of its own still run.

`checks.minutes` is how long each check gets, counted from when it starts, not while it waits for a slot. The default is 15. A check still running then is stopped, with everything it started, and counts as failed: the task goes back to the worker with the check's output and "Timed out after 15 minutes". Each check runs apart from Orbit's terminal, and Orbit stops any check still running when it quits or reloads. A check a `/reload` stopped doesn't count as failed: the new Orbit runs it again, with its full time. `/restart` waits for checks to finish.

`keepAwake`, `true` or `false`, keeps your machine from sleeping while any task is working, so an overnight run isn't cut off mid-check. It's on by default. It only works on macOS, where Orbit runs `caffeinate -is` and stops it once no task is working. On battery it stops idle sleep only. Elsewhere it does nothing, and `orbit doctor` warns. `orbit config --verbose` shows whether it's on.

`roadmap` is where the orchestrator writes the roadmap, relative to the repo root. The default is `docs/ROADMAP.md`. Orbit adds each new task's line to it, under the section the orchestrator names or `## Tasks`. A recreated task takes the old task's line. Orbit moves a done or dropped task to its `## Done` section with the PR, and never commits the file.

`adr` is the folder your repo keeps its ADRs in, relative to the repo root. It's unset by default. With it set, the spec agent, the design step and the reviewers read the ADRs that bear on a task before they go against one. A task that goes against an ADR, or makes a decision that needs one, gets a new ADR in its spec and design, and the worker writes it. Reviewers ask for changes when a change goes against an ADR and adds no new one.

`orchestrator.foundIssues` sets what the orchestrator does when an agent reports an issue outside its task. Unset, the [autonomy](#autonomy) level sets it: `roadmap` at `balanced`. Any other value counts as `roadmap`.

- `ask`: it asks you in a plan question, in the chat, whether to add the issue to the roadmap or make it a task. It does neither until you answer.
- `roadmap`: it adds the issue to the roadmap with `update_roadmap` and tells you in a line. It creates no task.
- `task`: it creates a fix task with `create_task` and tells you in a line.

`orchestrator.reviewNits` sets what the orchestrator does with a reviewer's findings that don't block the merge, like nits on a passed review or leftovers on a held PR. The default is `roadmap`. Any other value counts as `roadmap`.

- `ignore`: it leaves them alone. They don't go to the roadmap, a task or a send-back.
- `roadmap`: it adds them to the roadmap with `update_roadmap` and tells you in a line. It creates no task and doesn't send the work back for them.
- `task`: it creates a follow-up task with `create_task` and tells you in a line. It doesn't add them to a send-back.

The orchestrator can recreate a task that needs a fresh start (`recreate_task`). The copy starts from main, its worker can read the old branch with git, and tasks waiting on the old task wait on the copy. The copy keeps the old title and `after` unless the orchestrator gives new ones.

## Autonomy

| Level | What it does for you |
| --- | --- |
| `hands-on` | You approve each spec, report and build. The orchestrator asks you about issues found along the way. You can message a worker while it builds |
| `balanced` (default) | You approve each spec and merge every PR. Issues found along the way go to the roadmap |
| `hands-off` | The orchestrator approves routine specs and answers routine task questions, and records what it decided. Low-risk PRs that pass the merge policy merge by themselves. Found issues become tasks |

At every level, merging stays with code. The orchestrator never merges a held PR.

At every level, Orbit also wakes the orchestrator once when the run goes idle: a task has ended or stopped, nothing is running and nothing queued can start. The orchestrator starts the work you've agreed that's left, with the level's usual approvals. If there's none, it tells you the run is finished and asks what's next. It doesn't start roadmap items you haven't agreed. While the run is halted or `budget.run` is spent, the wake-up waits until you lift the halt, or raise or reset the budget. A task that ends while others run wakes nobody.

`autonomy` says how involved you are. It fills every switch below that you left unset:

| Switch | `hands-on` | `balanced` (default) | `hands-off` |
| --- | --- | --- | --- |
| `advance` on `spec` | `approve` | `approve` | `delegate` |
| `advance` on `report` and `build` stages, research and design included | `approve` | `auto` | `auto` |
| `advance` on `review` | `auto` | `auto` | `auto` |
| `merge.maxRisk` | `none` | `none` | `low` |
| `merge.protect` | None | None | `[".github/**", ".orbit/**"]` |
| `merge.maxLines` | No limit | No limit | `400` |
| `merge.maxFiles` | No limit | No limit | `15` |
| `orchestrator.foundIssues` | `ask` | `roadmap` | `task` |
| `orchestrator.reviewNits` | `roadmap` | `roadmap` | `roadmap` |
| `owned.alsoEditable` | The test globs | The test globs | The test globs and `README.md` |

The other merge keys are the same at every level. The test globs are `test/**`, `tests/**`, `spec/**`, `specs/**`, `**/__tests__/**`, `**/*.test.*`, `**/*.spec.*`, `**/*_test.*`, `**/*_spec.*` and `**/test_*.*`.

A switch you write in `workflow.yaml` or `config.json` wins over the level, even a level set in your personal file. This holds key by key: writing `maxRisk` alone leaves the other merge keys to the level. A list you write replaces the level's list, `[]` included.

To turn off a size limit the level sets, write `maxLines: none` or `maxFiles: none`. A file whose lines can't be counted, such as an image, holds a PR only when there's a line limit. Here `none` means no limit, but `maxRisk: none` means nothing merges by itself. See [Merge policy](merging.md#merge-policy).

`delegate` lets the orchestrator approve a spec for you, or send it back to the spec agent. You can write it on `stages.spec.advance` at any level. It can't approve once you've asked to review the spec or written in the task's thread, when an owned path is protected by `merge.protect`, or when the current config no longer says `delegate`. Then the spec comes to you. If its turn ends with neither `approve_spec` nor `revise_spec`, Orbit approves the spec for you and writes `Approved for you: the orchestrator didn't decide` in the thread (a protected path or a message from you still sends it to you).

A **delegated decision** is one the orchestrator makes through a tool where Orbit would otherwise have waited for you: `approve_spec`, `revise_spec`, or a move on a stopped task. Each one shows as a `Decided for you` line with the orchestrator's reason, in the task's thread, in the chat and in `orbit summary`. Orbit writes it from the tool call, never from the orchestrator's words.

You can ask the orchestrator in the chat to review one task's spec, such as "I want to review the spec for T3". That spec waits for you as with `approve`, even when `advance` is `auto` or `delegate`. The config and every other task stay as they are.

A value that isn't one of the three, in either file, stops Orbit launching, and `orbit doctor` says which file holds it. `orbit config --verbose` shows the level you're on, and each switch it sets with where the value came from. [ADR 0024](../adr/0024-set-how-involved-you-are-with-one-autonomy-level.md) has the reasons for the levels.

### What interrupts you

When something needs you, Orbit puts it in Needs you, tells your terminal that Orbit is waiting on you and lets `orbit wait` return. The TUI also sends a [terminal notification](tui.md#notifications). At `hands-on` and `balanced`, everything that needs you does that.

At `hands-off` two things change:

- **A stopped task goes to the orchestrator first.** That's a blocked task, reviewers who still want changes or checks that still fail. The orchestrator is told it decides this one for you, if it's routine: it has a move that answers it, the answer stays inside the approved spec and brief, and you can undo it before merge. If it isn't routine, it asks you. If its turn ends and the task is still stopped where it was, the task comes to you then. While the orchestrator has the task, it's not in Needs you.
- **A held PR waits.** It's in Needs you at once, but sends no signal while other work runs. Once nothing is left running (no task being worked and the orchestrator idle), Orbit signals once for everything that waits, and `orbit wait` returns.

These come to you at once at every level:

- A block no move can clear: a spent task budget, a usage limit with no reset time Orbit can read or in a research or design stage, an outside error past its retries, a failed `worktreeSetup` or no send-backs left.
- The orchestrator's question, or a plan question.
- A stage you approve, or a spec that reaches you.
- A warning that your uncommitted edits were [left in a git stash](merging.md#your-local-branch-after-a-merge) after a merge.
- A spent run budget, a halt or a broken config.

[Hooks](#hooks) run the same at any level.

## `workflow.yaml`

The defaults below are for `balanced`. [Autonomy](#autonomy) changes some of them.

| Key | Values | Default |
| --- | --- | --- |
| `commits` | `conventional`, `plain` or a block | `conventional` |
| `done.checks` | Commands | None |
| `done.checkRetries` | A whole number, 0 or more | `1` |
| `done.criteria` | Sentences the reviewers judge | None |
| `done.docs` | Paths | None |
| `shared` | Docs any number of tasks may own at once | `[GLOSSARY.md]` |
| `owned.alsoEditable` | Paths or globs | The test globs (see [Autonomy](#autonomy)) |
| `hooks.worktreeSetup`, `hooks.postMerge`, `hooks.taskDone`, `hooks.taskBlocked` | A command or a list. See [Hooks](#hooks) | Unset. `postMerge` has a built-in default |
| `proof` | A block with `test`, `tests` and `exempt`. See [Red-green proof](#red-green-proof) | Unset, so off |
| `stages` | The default lifecycle's stages, below | |
| `lifecycle` | [Your own lifecycle](#your-own-lifecycle), instead of `stages` | Unset |
| `lifecycles`, `defaultLifecycle` | [Several lifecycles](#several-lifecycles), instead of `lifecycle` | Unset |
| `workflows` | [Named workflows](named-workflows.md) | None |

The keys under `stages`. Every `agent` defaults to `defaultAgent`, and every `model` and `effort` to the agent's own.

| Key | Values | Default |
| --- | --- | --- |
| `stages.spec.smallTasks` | `true`: a task the orchestrator marks small uses its brief as the spec, with no spec agent, when the brief passes the template and `checks`. When it doesn't, the spec agent drafts the spec from it. `false`: every spec is drafted by the spec agent | `true` |
| `stages.spec.advance` | `approve`: you approve each spec. `auto`: it goes straight on. `delegate`: the orchestrator may approve it for you. Asking in the chat to review one task's spec beats `auto` and `delegate` for that task | `approve` |
| `stages.spec` | `agent`, `model`, `effort`, `instructions`, `checks` | No instructions or checks |
| `stages.build.research`, `stages.build.design` | `agent`, `model`, `effort`, `instructions`, `checks`. Each is a read-only step before the build | Unset, so skipped |
| `stages.build.implement` | `agent`, `model`, `effort`, `instructions` | |
| `stages.build.implement.escalate` | `agent`, `model`, `effort`. Runs the fix rounds once checks or a review fail, unless you [picked the worker's model](tui.md#changing-a-tasks-model) in the task's thread | Unset, so the same worker carries on |
| `stages.review.reviewers` | A list of `agent`, `model`, `effort` | Two on the default agent |
| `stages.review.fallback` | `agent`, `model`, `effort` | Unset |
| `stages.review.maxReviews` | A whole number above 0. Each [review bot](merging.md#review-bot) round adds one for that task | `3` |
| `stages.merge` | The [merge policy](merging.md#merge-policy) | You merge every PR |
| `stages.merge.reviewBot` | `check` and `login`, both text, and `rounds`, a whole number above 0. A bad value turns merging off. See [Review bot](merging.md#review-bot) | Unset. `rounds` is `3` |

`checks` are commands that must exit 0 for the stage to pass.

A short `workflow.yaml`:

```yaml
commits: conventional   # or plain, or a block (see Commit messages)

done:
  checks:               # must pass before review
    - bun run test
  checkRetries: 1       # reruns of a failed check before Orbit tries it on the base. The default is 1
  criteria:             # reviewers judge every task against these, on top of its spec
    - New behaviour has a test.
  docs: [README.md]     # every task keeps these in step. The default is none

stages:
  spec:
    advance: approve   # you approve each spec
  build:
    implement:
      agent: claude
      model: sonnet
  review:
    reviewers:
      - agent: claude
        model: opus
      - agent: codex
    fallback:          # takes over from a reviewer that can't give a verdict. Unset by default
      agent: codex
  merge:
    maxRisk: low       # the default, none, means you merge every PR
    protect: [".github/workflows/**"]
    maxLines: 400
    checkRetries: 1    # reruns of a failed check before it goes back to the worker. The default is 1
```

`stages.review.fallback` names one agent, with an optional `model` and `effort`, the same as a reviewer. It's unset by default, and then a reviewer that fails blocks the task. With it set, the fallback takes over when a reviewer:

- hits its usage limit or quota
- fails twice: its turn ends with no verdict or in an error, it reports that it can't review, or its session can't start
- fails its guard check, which only Antigravity has

A usage limit and a failed guard check hand over at once. A network or agent error as a session starts is [tried again](tui.md#restarts-and-outside-errors) first, and the fallback takes over if it lasts.

Orbit opens a new read-only session on the fallback, sends it the full review, and counts its verdict as that reviewer's. The task's thread says so, such as `Review by claude/opus: usage limit, handed to codex` or `Review by claude/opus: failed twice, handed to codex: <reason>`.

The fallback gets two tries. If it fails too, the task blocks and says what went wrong with each agent. Only reviewers have a fallback. A worker or spec agent that hits its limit [waits for the reset](tui.md#restarts-and-outside-errors).

After two failed tries or a failed guard check, later reviews of that task stay on the fallback until Orbit restarts, you pick the reviewer a new model with `/model`, or the task blocks. A retry then starts with the reviewer again.

For a usage limit, Orbit reads the reset time in the message, such as `Resets in 1h8m14s` or `resets 11pm (Europe/London)`. It remembers it for every task, for that agent and model alone, in `.orbit/state/limits.json`. A limit a worker or spec agent hits counts for reviews too, and the other way round. For a review:

- **Until the reset**, every review by that agent and model goes straight to the fallback. After it, those reviews go back to the reviewer.
- **With no fallback, or with the fallback limited too**, the task waits, and says so: `Antigravity is out of quota until 19:54`. It holds no worker. Orbit runs the review again when the first of the two is due back. If several reviewers are held up, it waits until all of them have an agent to go to.
- **While it waits**, it's in Needs you, with no signal while other work runs. Retry to try the reviewer now, change its model with `/model`, or drop the task.
- **With no time in the message**, the task's later reviews stay on the fallback until Orbit restarts. With no fallback to go to either, the task blocks, and a retry starts with the reviewer again.

The fallback can be one of the stage's reviewers. It then judges twice, in two separate sessions, and both verdicts are saved. Both come from the same model, so you lose the second opinion.

When a `done.checks` command fails after a worker's build, Orbit first finds out whether the task broke it. It reruns the command up to `done.checkRetries` times (default 1). If it still fails, Orbit runs it on a clean checkout of the commit the task started from, set up with your `worktreeSetup` commands, and removes the checkout afterwards. There are three outcomes:

- **It passes on a rerun.** It counts as passed. There's no fix round.
- **It fails on the base commit too.** The task didn't break it. Orbit creates one fix task, first in line, or uses the one already open. The worker gets no fix round and the task goes on to review. Its PR waits for the fix task before Orbit merges it.
- **It fails only on the task's branch.** The worker gets a fix round with the output. This is also what happens when Orbit can't run it on the base, or can't create the fix task.

Each time, the orchestrator and the task's thread hear the command, its failing lines and the outcome. A fix task's own checks fail on the base to begin with, so Orbit reruns them and then gives it a fix round. `checkRetries: 0` skips the reruns and goes straight to the base commit. Checks after a review or a rebase aren't handled this way.

`done.docs` lists docs every task must keep in step. Orbit adds each to every task's owned paths, so any worker may edit it. They count as shared docs, so two tasks never wait on each other for one. The reviewers check each changes in the same PR as any change it describes. It's empty by default.

`commits` sets the format of Orbit's commit messages and PR titles. Code fills it in. No model writes it.

- `conventional`, the default and what a missing `commits` means, is the format `{type}({scope}): {subject}` with the types `feat fix chore docs refactor test perf build ci style` and any scope. The title "Lifecycles 5: turn on lifecycles" commits as `feat: turn on lifecycles`, and "Add truncate(s, n)" as `feat: add truncate(s, n)`.
- `plain` is `{title}`: the title as written.
- A block sets all three:

```yaml
commits:
  format: "{type}({scope}): {subject}"
  types: [feat, fix, docs, refactor, test, chore]
  scopes: [tui, engine, config]   # optional. Empty or missing allows any scope
```

Placeholders:

| Placeholder | Is |
|---|---|
| `{type}` | The task's type |
| `{scope}` | The task's scope, empty when it has none |
| `{subject}` | The title without a series prefix like "Lifecycles 5: ". The first letter is lowercased, unless the first word has another capital in it, like README or OpenTUI |
| `{id}` | The task ID, like `T195` |
| `{title}` | The title as written |

An empty placeholder drops with its brackets and the spacing around it: `{type}({scope}): {subject}` with no scope gives `feat: x`. A title already in conventional form, like `fix(x): ...`, is used as it is with the conventional format.

The orchestrator sets `type` and `scope` when it creates or recreates a task. Orbit refuses a type not in `types`, or a scope not in a non-empty `scopes`, and names the allowed values. Without a `type`, Orbit picks one from the title: `fix`, `refactor`, `test`, `docs`, else `feat`. If your `types` lacks that one, the first of `types` is used. Without a `scope`, the scope is empty. The spec approval shows the message the task will get as `Commit:`. To change it, reject the spec or ask the orchestrator to recreate the task with another type or scope. A commit or PR that exists isn't rewritten.

Orbit won't launch when `commits` is any other word, a `format` has a placeholder not in the table, or `types` or `scopes` isn't a list of words (`types` can't be empty). `orbit doctor` names the problem, and with a valid `commits` it prints a sample message.

`owned.alsoEditable` in `workflow.yaml` lists paths or globs. It holds the test globs at every autonomy level (`README.md` too at `hands-off`), so a worker can fix an old test its change breaks. Write your own list to replace them, or `[]` to turn this off: the edit is then denied and put back. A worker may edit a file that matches one even when it's outside the task's owned paths. Orbit lets the edit through, adds that exact file (never the glob) to the task's owned paths and says so in the task's thread. That saves a block, a widening and a new worker turn. Reviewers still check that no test was weakened. `shared` is different: it lets many tasks own a file at once.

Set up the lifecycle with `stages:`, or write [your own](#your-own-lifecycle) with `lifecycle:`. A task keeps the stages it started with, and each stage's agent, model, instructions, checks and approval, reviewers, their `fallback` and `maxReviews` included, so a change to them reaches only new tasks. Recreate a task to give it the new ones. The merge policy is read as it is now.

Orbit skips a badly shaped entry and carries on: a `postMerge`, `taskDone` or `taskBlocked` hook that isn't a command or a list of them, a `maxReviews` that isn't a whole number above 0, a `done.checkRetries` that isn't a whole number of 0 or more, a `shared`, `done.docs` or `owned.alsoEditable` that isn't a list of paths, a bad MCP server (in `mcpServers` too, where `roles` must be a list of the role names and unknown names are ignored), a bad `skills` or `models` entry, an `orchestrator.agentMcpServers` or `orchestrator.useRelevantSkills` that isn't `true` or `false` (it's off), or an `orchestrator.compactAt` that isn't a whole number of 0 or more (it's `120000`). `orbit doctor` warns about each, and the chat says so at launch. A bad `worktreeSetup` is skipped without a warning.

## Red-green proof

A worker's tests can pass without testing anything. Red-green proof makes code check that they do. It's off until you add a `proof:` block to `.orbit/workflow.yaml`, because Orbit needs your test command and which files are tests:

```yaml
proof:
  test: bun test {file}            # runs one test file; {file} is its repo-relative path
  tests: ["test/**/*.test.ts"]     # globs that say which changed files are tests
  exempt: [docs]                   # commit types that skip the proof. Default: none
```

After a build's checks pass, Orbit takes each test file the task added or changed:

1. It runs the file 3 times on a clean checkout of the task's base commit, with only those test files applied. Each run must fail for a real reason: a failed assertion, or a missing export, module or symbol.
2. It runs the file 3 times on the task's branch. Each run must pass.

These fail the proof:

- A test that passes on the base.
- A mixed result on either side, which is a flake.
- A "red" that is really a syntax error, a file that collected no test or a timeout.
- Output Orbit can't read. It counts as broken, so the proof fails closed. The defaults read `bun test` output. A command that prints something else counts as broken unless it passes.
- A task with no new or changed tests, unless its commit type is exempt.

A failed proof gets the worker a fix round with the reason, like a failed check. The proof runs again after each fix round, review fix rounds included. The task's thread gets one line with the result, which is saved in the task's folder as `proof.json`.

A task whose commit type (the `type` in its commit message) is in `exempt` skips the proof and is recorded as exempt. No type is exempt unless you list it, `docs` included.

With the proof on, the merge gate holds a PR whose latest proof isn't a pass or an exemption, or whose proved commit isn't the PR's head. So a rebase that moves the head holds the PR for you until the task is retried.

A `proof:` block that doesn't parse stops Orbit launching, and `orbit doctor` says why. `orbit config` shows the proof settings, or that it's off.

## Rules for contributors

If your repo has a `CONTRIBUTING.md`, Orbit tells the orchestrator, spec agents, workers and reviewers to read it before they start. Your rules on tests, changelogs, style and PRs then reach each of them, with nothing to set up.

- Orbit looks in `.github/`, then the repo root, then `docs/`, and uses the first one it finds. The name matches in any letter case.
- Agents get its path, not its text. Orbit doesn't check that they read it.
- Orbit's own rules win where the two clash. Workers still don't commit, push or open PRs, and they edit only their owned paths.
- Workers and reviewers read the copy in the task's worktree, so commit the file.
- Research, design and other report stages aren't told about it. Neither is `orbit run`.

## Rules for coding agents

If your repo has an `AGENTS.md` at its root, Orbit tells every reviewer to read it before they review and to check the change against it. It works the same whichever agent reviews.

- Reviewers get its path, not its text. Orbit doesn't check that they read it.
- Orbit's own rules win where the two clash.
- Reviewers read the copy in the task's worktree, so commit the file.
- Orbit doesn't mention it to the other roles, or look for one in subfolders. An agent may still load it by itself.

## Instructions

`instructions` is text, or a block:

```yaml
instructions:
  skills: [security-review]
  rules:
    always: [Follow AGENTS.md]
    never: [Weaken a test to make it pass]
  prompt: Check every new input.
```

## Hooks

Run your own commands from `workflow.yaml`:

```yaml
hooks:
  worktreeSetup: bun install && cp ../../../../.env .env
  postMerge: ./scripts/deploy.sh
  taskBlocked: notify-send "$ORBIT_TASK blocked" "$ORBIT_NOTE"
```

Each event takes one command or a list. Any other shape counts as unset.

| Event | Runs |
| --- | --- |
| `worktreeSetup` | In each new task worktree, before the first build step |
| `postMerge` | After Orbit merges a task's PR, whether the merge policy passed it or you approved it. Not when you merge it yourself |
| `taskDone` | Each time a task is done: merged, its PR left open for you, or no remote |
| `taskBlocked` | Each time Orbit announces a block. Not when it restores an unchanged one |

`worktreeSetup` gets a fresh worktree ready, since it has no `.env`, installed packages or submodules. Its commands run in the worktree, and get only `ORBIT_EVENT`, `ORBIT_TASK`, `ORBIT_TITLE` and `ORBIT_BRANCH`. If one fails, the rest don't run and the task blocks with the command, exit code and last 10 lines of output, before any agent starts. A retry runs them again. Once they've passed, a retry that reuses the worktree skips them.

What they or your checks write outside a task's owned paths stays in the worktree. Orbit never commits it, and only puts it back if a worker's turn changes it. Gitignore what you can: otherwise the finished task's worktree is kept.

On a merge, `postMerge` runs first, then `taskDone`.

By default, `postMerge` brings your local copy of the PR's base branch up to origin. It only fast-forwards, and only when that branch is checked out and it has no commits origin lacks. Changes to tracked files are stashed first and put back after, staged ones still staged. Untracked files are never stashed. If putting them back conflicts, the branch is still updated, the changes stay in the stash, and the merged task moves to Needs you with a warning. It names the files and the stash and says how to get them back, and it stays until you dismiss it. Orbit says in the chat when it updates the branch, and reloads if its own source changed. Setting `postMerge` to anything, `[]` included, replaces that. The other events have no default.

Each command runs with `sh -c` in the repo root (`worktreeSetup`: in the worktree), with no input. It gets Orbit's environment plus these, each when it applies:

| Variable | Holds |
| --- | --- |
| `ORBIT_EVENT` | The event |
| `ORBIT_TASK` | The task ID, like `T38` |
| `ORBIT_TITLE` | The task's title |
| `ORBIT_BRANCH` | The task's branch |
| `ORBIT_PR` | The PR's URL |
| `ORBIT_BASE` | The PR's base branch, on `postMerge` only |
| `ORBIT_SHA` | The merged head sha, on `postMerge` only |
| `ORBIT_NOTE` | The task's note, such as why it blocked |

Hooks run one at a time. Orbit waits for `postMerge` before it cleans up the task, and so does a reload. It doesn't wait for `taskDone` or `taskBlocked`, but a reload waits for every queued hook. Quitting doesn't wait, so queued hooks don't run. There's no timeout: a hook that hangs holds the ones behind it, and a reload. Quit to get out.

Apart from `worktreeSetup`, a hook never fails or blocks a task. When a command exits non-zero or can't start, the chat shows a red line with the event, command, exit code and last 10 lines of output, and the rest still run. `.orbit/state/log.jsonl` records `hook_started`, then `hook_done` or `hook_failed`.

## Your own lifecycle

`lifecycle:` in `workflow.yaml` is a list of stages, and the list order is the run order. Use it to add a stage, such as a threat model or a security review of its own. `orbit init --lifecycle` writes a starting one. For several, see [Several lifecycles](#several-lifecycles). Without it, you get `spec`, `research` and `design` when set, `build`, `review` and `merge`, as set up under `stages:`.

Each stage has a kind, which fixes what it may do and how its agent hands in:

| Kind | What it does | Access | Hands in with |
| --- | --- | --- | --- |
| `spec` | Writes the task's acceptance criteria and owned paths | read-only | `submit_spec` |
| `report` | Writes notes for later stages, such as research or a design | read-only | `submit_report` |
| `build` | Changes code in the task's worktree. Orbit commits | owned paths | `submit_build` |
| `review` | Reviewers judge the change side by side | read-only | `submit_verdict` |
| `merge` | Opens the PR and runs the merge gate. No agent | none | nothing |

```yaml
done:
  checks: [bun run test, bun run typecheck]

lifecycle:
  - kind: spec
    advance: approve              # you approve each spec

  - name: threat-model
    kind: report
    model: opus
    instructions:
      prompt: List what this change could expose.

  - kind: build
    model: sonnet
    escalate: { model: opus }     # runs the fix rounds once checks or a review fail
    checks: [bun run lint]        # on top of done.checks

  - name: security
    kind: review
    maxReviews: 2
    reviewers:
      - agent: codex
    instructions:
      skills: [security-review]

  - kind: review
    reviewers:
      - { agent: claude, model: opus }
    fallback: { agent: codex }

  - kind: merge
    maxRisk: low
    protect: [".github/**", ".orbit/**"]
    required: [ci]
```

The keys:

| Stage | Takes |
| --- | --- |
| Every stage | `kind`, and `name`. The name defaults to the kind. It's unique, at most 20 lowercase letters, digits and dashes, starts with a letter and isn't `plan` |
| Every stage but `merge` | `agent`, `model`, `effort`, `instructions` (`skills`, `rules`, `prompt`), `checks` and `advance` |
| `spec` | `smallTasks` (`true` or `false`, default `true`): whether a small task's brief can be its spec. `advance` can also be `delegate`. It defaults to `approve`, and to `auto` on every other kind, at `balanced` [autonomy](#autonomy) |
| `report` | Nothing more. It can't be named `brief`, `spec` or `build`, which Orbit uses for its own files |
| `build` | `escalate` |
| `review` | `reviewers`, `fallback` and `maxReviews` (3 by default). `agent`, `model` and `effort` go on each reviewer |
| `merge` | `maxRisk`, `protect`, `maxLines`, `maxFiles`, `cooldown`, `required`, `checkRetries`, `withoutChecks`, `withoutReview` and `reviewBot` (`check`, `login` and `rounds`, see [Review bot](merging.md#review-bot)) |

`checks` are commands that must exit 0 for the stage to pass. `advance` is `auto` or `approve`, or `delegate` on `spec` only, for the move out of the stage. With `approve`, the stage's result waits for you. Rejecting it drops the task. A review stage with no `reviewers` gets two on the default agent. `done`, `shared`, `owned`, `hooks`, `commits` and `workflows` stay at the top level.

The order rules:

1. Exactly one `spec` stage, first.
2. At least one `build` stage.
3. Exactly one `merge` stage, last.
4. `review` stages are optional. If there's one, no `build` stage comes after the last.
5. `report` stages go anywhere between `spec` and `merge`.
6. At most 8 stages.

A lifecycle that breaks a rule stops Orbit launching, and `orbit doctor` says which stage and rule. So does a file with `lifecycle:` and also `stages:` or a top-level `merge:`. Where these docs name a `stages:` key, such as `stages.review.fallback`, write it on the stage instead.

How it runs:

- Each report reaches the stages after it.
- Failed checks or review findings send the task back to the nearest `build` stage before them. After a review's fix, every `review` stage runs again, from the first.
- Every review stage must pass, and the task's risk is the highest any reviewer gave.
- With no `review` stage, there's no verdict, so you merge every PR.
- A task keeps the stage list it started with, so a change reaches only new tasks. The merge policy is read as it is now.

### What no lifecycle can turn off

- Agents hand in through a tool. Orbit never reads a result out of what they say.
- Only Orbit's code commits, pushes and merges.
- Nothing merges by itself without a reviewer's verdict, unless a project sets [`merge.withoutReview`](merging.md#merge-policy) for a lifecycle with no review stage.

## Several lifecycles

A bug fix and a big feature don't want the same stages. Name more than one lifecycle under `lifecycles:`, and each task runs one. `orbit init --lifecycles` writes a starting file with `feature` and `bugfix`.

```yaml
defaultLifecycle: feature

lifecycles:
  feature:
    when: New behaviour or a larger change. Gets a reviewed spec and two reviewers.
    stages:
      - { kind: spec, advance: approve }
      - kind: build
      - kind: review
        reviewers: [{ agent: claude, model: opus }, { agent: claude, model: sonnet }]
      - { kind: merge, maxRisk: none }

  bugfix:
    when: A small fix for something broken. One reviewer.
    stages:
      - kind: spec
      - kind: build
      - { kind: review, reviewers: [{ agent: claude, model: opus }] }
      - { kind: merge, maxRisk: low }
```

- **The key.** Each name is a short lowercase word: letters, digits and dashes, starting with a letter, at most 20 characters, and not `plan`. It takes `when` and `stages`. `when` says what the lifecycle is for, and the orchestrator reads it to choose. `stages` is a list like [`lifecycle:`](#your-own-lifecycle), with the same keys and order rules, checked for each lifecycle.
- **The default.** `defaultLifecycle` names the lifecycle a task gets when none is picked. It's required with `lifecycles:`, and refused without it.
- **Who picks.** The orchestrator picks when it makes the task, and you can tell it which in the chat. While the task is at its spec stage, you can switch it in the task's thread, or headless with `orbit lifecycle <task> <name>`. The spec is drafted again under the new lifecycle's spec stage. Once the spec passes, the choice is fixed. After that, a different lifecycle means a new task.
- **Where you see it.** The spec approval, the task's thread, `orbit status` and the orchestrator's `list_tasks` name the lifecycle. They show it only in a repo with `lifecycles:`.
- **The merge policy.** Each lifecycle has its own `merge` stage, and a task merges on its own lifecycle's. A rule you want everywhere, such as `protect`, goes on every one.
- **A name that's gone.** A task keeps its lifecycle's name and stages. If you rename or remove the lifecycle, the task still runs its saved stages, but its PR waits for you, and Orbit says why. It never merges on another lifecycle's policy. The same holds when a repo moves between `lifecycle:` and `lifecycles:` with tasks in flight.
- **What stops Orbit launching.** `lifecycles:` together with `lifecycle:`, `stages:` or a top-level `merge:`. A missing `defaultLifecycle`, or one that names no lifecycle. `defaultLifecycle` without `lifecycles:`. An empty `lifecycles:`, or an entry with a bad name, no `when`, no `stages` or an unknown key. And any lifecycle that breaks the rules of [`lifecycle:`](#your-own-lifecycle). `orbit doctor` says which. It also checks the agents of every lifecycle.
- **`orbit run`.** A lifecycle isn't a [workflow](named-workflows.md). `orbit run bugfix 12` with only a lifecycle of that name stops and says so, and lists the workflows there are. A name in both runs the workflow.

## Two projects, side by side

A solo library and a team service need different stages, reviewers and merge rules.

**A solo library** has no design stage and one reviewer for one round. Orbit merges its low-risk PRs itself once GitHub's required checks pass.

`.orbit/workflow.yaml`:

```yaml
lifecycle:
  - kind: spec
  - kind: build
    model: sonnet
  - kind: review
    maxReviews: 1
    reviewers:
      - { agent: claude, model: sonnet }
  - kind: merge
    maxRisk: low
```

`.orbit/config.json`:

```json
{ "autonomy": "hands-off" }
```

**A team service** adds a design stage, two reviewers and up to three rounds. It gives its spec agent a Linear server and its workers a skill. It holds every PR for you.

`.orbit/workflow.yaml`:

```yaml
lifecycle:
  - kind: spec
  - { kind: report, name: design, model: opus }
  - kind: build
    model: opus
    effort: high
  - kind: review
    maxReviews: 3
    reviewers:
      - { agent: claude, model: opus }
      - { agent: claude, model: sonnet }
  - kind: merge
    maxRisk: none
    protect: ["db/migrations/**"]
    required: [ci]
```

`.orbit/config.json`:

```json
{
  "autonomy": "hands-on",
  "mcpServers": [
    { "name": "linear", "url": "https://mcp.linear.app/mcp", "roles": ["spec"] }
  ],
  "skills": [{ "name": "security-review", "roles": ["worker"] }]
}
```

## Orbit's own setup

This is the full setup Orbit uses on its own repo. Copy both files into your project's `.orbit/`.

`.orbit/workflow.yaml`:

```yaml
# Orbit's lifecycle for Orbit's own repo.
# Stages run in order: plan -> spec -> build -> review -> merge.

# Docs any number of tasks may own at once.
shared:
  - docs/GLOSSARY.md

# Files a worker may edit outside its owned paths. The task then owns the exact files it changed.
owned:
  alsoEditable: [test/**, README.md]

done:
  # Must pass in the task's worktree before review.
  checks:
    - bun run test
    - bun run typecheck
  # Every task may edit these, and the reviewers check they stay in step.
  docs: [README.md]
  # The reviewers judge every task against these, on top of its spec.
  criteria:
    - Docs, prompts and UI text are short and plain, with a plain dash, never an em dash.
    - New behaviour has a test, and nothing is checked against a live agent without saying so.

stages:
  spec:
    # Auto approve every spec
    advance: auto
  build:
    implement:
      agent: claude
      model: sonnet
      instructions:
        rules:
          always: [Follow AGENTS.md]
          never: [Weaken or delete a test to make it pass]
  review:
    # Up to three reviews. The worker fixes what Opus asks for and Opus reviews again.
    # If the third review wants changes, the worker fixes them and the PR waits for you.
    maxReviews: 3
    # One reviewer, on Opus.
    reviewers:
      - agent: claude
        model: opus

# Orbit merges low-risk PRs itself once CI's check passes.
# Changes to how Orbit guards, merges or prompts its agents always wait for you.
merge:
  maxRisk: low
  maxLines: 400
  required: [check]
  protect:
    - ".github/**"
    - ".orbit/**"
    - "package.json"
    - "bun.lock"
    - "AGENTS.md"
    - "prompts/**"
    - "src/guard/**"
    - "src/merge/**"
    - "src/acp/**"
    - "docs/adr/**"
```

`.orbit/config.json`:

```json
{
  "orchestrator": {
    "agent": "claude",
    "model": "opus",
    "foundIssues": "task"
  },
  "budget": {
    "task": 1000000000,
    "run": 1000000000000
  },
  "workers": {
    "max": 2
  }
}
```

For another repo, change the `done.checks` commands, the `merge.protect` paths and the `merge.required` check name (`check` is this repo's CI job).

A top-level `merge:` block, as above, is also read. `stages.merge` wins when both are set.
