<h1 align="center">
  <picture>
    <source media="(prefers-color-scheme: dark)" srcset="docs/logo/orbit-logo.svg">
    <img src="docs/logo/orbit-logo-light.svg" alt="Orbit" width="560">
  </picture>
</h1>

<p align="center">Your software factory: each project shapes its own harness, agents build and review, code decides what merges.</p>

- :robot: Mix agents across roles - build with Claude, design with Codex, review with Antigravity
- :factory: Drives every task from spec to merge
- :vertical_traffic_light: Moves a task on only when checks run by code pass
- :lock: Keeps each worker to the paths it owns
- :mag: Reviews each task with agents side by side
- :raising_hand: Brings you the decisions that need you
- :jigsaw: Shapes the harness to each project: lifecycle, reviewers, agents, MCP servers, skills, merge rules
- :page_facing_up: Keeps all state in plain files you can read

## Your project shapes the harness

Every project works its own way. A solo library and a team service need different stages, reviewers and merge rules. Orbit lets each repo set its own, in files you commit:

- **Lifecycle and stages:** which stages a task runs, in what order. See [your own lifecycle](docs/guide/configuration.md#your-own-lifecycle) and [several lifecycles](docs/guide/configuration.md#several-lifecycles).
- **Reviewers and review rounds:** who reviews, and how many rounds.
- **Agent and model per role:** the agent, model and effort of each stage and reviewer.
- **MCP servers per role:** which servers each role gets. See [settings](docs/guide/configuration.md#settings).
- **Skills per role:** which skills each role starts with.
- **Merge policy:** when a PR merges by itself. See [merging](docs/guide/merging.md).
- **Autonomy:** how often the orchestrator comes to you. See [autonomy](docs/guide/configuration.md#autonomy).

Two projects, side by side:

<table>
<tr>
<th>A solo library</th>
<th>A team service</th>
</tr>
<tr>
<td>

`.orbit/workflow.yaml`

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

`.orbit/config.json`

```json
{ "autonomy": "hands-off" }
```

</td>
<td>

`.orbit/workflow.yaml`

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

`.orbit/config.json`

```json
{
  "autonomy": "hands-on",
  "mcpServers": [
    { "name": "linear", "url": "https://mcp.linear.app/mcp", "roles": ["spec"] }
  ],
  "skills": [{ "name": "security-review", "roles": ["worker"] }]
}
```

</td>
</tr>
</table>

The library has no design stage and one reviewer for one round. It merges low-risk PRs itself. The service adds a design stage, two reviewers and up to three rounds. It gives its spec agent a Linear server and its workers a skill. It holds every PR for you. The [configuration guide](docs/guide/configuration.md) has every key.

## Why

Hand a coding agent a long job and it decides for itself when it's done. You find out how it went when you read the diff.

Orbit lets you build software fast by recruiting agents over the [Agent Client Protocol](https://agentclientprotocol.com). One agent writes the code. Another reviews it. Code decides whether it merges.

That's a factory, and you're its owner. The orchestrator is your floor manager. It knows every task, reports back and brings you only what needs you. Owners differ, so autonomy is a sliding scale. Every factory also shapes its lifecycle to its own way of working.

## How it works

- **You** set the vision. You plan with the orchestrator and answer what's under "Needs you".
- **The orchestrator** splits the plan into tasks, gets them going and reports back.
- **A spec agent** writes each task's spec: its acceptance criteria and the paths it owns. By default, you approve it. For a small task the orchestrator writes its brief in the spec template's shape, and Orbit uses it as the spec with no spec agent, if it passes the same checks. If it fails them, the spec agent drafts the spec from it. `stages.spec.smallTasks: false` turns this off.
- **A worker** builds it in its own git worktree. It can only edit its owned paths.
- **Helpers** do longer reading that changes no code, such as an audit, while you keep chatting.
- **Reviewers** judge the change side by side. What they find goes back to a worker.
- **Code** runs your checks. A stage passes only when they do.
- **The merge gate** is code too. It merges a PR only when your merge policy allows it. Otherwise the PR waits for you. A PR opens as a draft, and Orbit marks it ready for review on GitHub when it waits for you. Once it's open, Orbit shows its number after the task's ID, `T259 (#441)`, and a click on `#441` opens it. The task list shows how its GitHub checks are going: `merge · ✓`, `merge · ✗` or `merge · 3/5`. If you merge it on GitHub, its task shows as done within about 15 seconds while Orbit is open. By default, you merge every PR. Name your GitHub [review bot](docs/guide/merging.md#review-bot) in the policy and Orbit waits for its check too: if it fails, the worker gets the bot's comments and fixes them before the PR reaches you. That part hasn't been tested against a live bot yet.

Each task runs through a lifecycle, `spec -> build -> review -> merge` by default. Add research, design or stages of your own in [`workflow.yaml`](docs/guide/configuration.md#your-own-lifecycle). Name [several lifecycles](docs/guide/configuration.md#several-lifecycles) in one repo, such as `bugfix` and `feature`. Each task runs one.

On the `spec` stage, `advance` is `approve`, `auto` or `delegate`. With `delegate`, the orchestrator reads each draft first and may approve a routine spec itself (`approve_spec`) or send it back to the spec agent (`revise_spec`). If its turn ends with neither call, Orbit approves the spec for you, so it sends a spec that isn't routine back. With `approve`, or once you write in the task's thread, the spec comes to you to approve.

To review one task's spec, ask the orchestrator in the chat, such as "I want to review the spec". That spec waits for you to approve it, even with `auto` or `delegate`. Every other task keeps the configured `advance`. Ask before the task leaves spec.

Ask the orchestrator in the chat to change your config, such as "remove the merge checks" or "add another reviewer". It proposes the change with `update_config`, sending only the text to replace or, for a new file, the whole of it, and the chat shows a diff with yes and no. A diff of 20 lines or fewer shows whole, with long lines wrapped. A longer one shows as one line, which `ctrl+o` opens in full. Orbit's code writes the file only when you pick yes, or send `a`, `a)`, `yes` or the option's text. The question waits through other messages. Orbit says whether it takes effect now or after `/reload` or a restart. It refuses a file that doesn't parse or that Orbit couldn't launch with. It can change only `.orbit/workflow.yaml`, `.orbit/config.json` and `~/.config/orbit/config.json` (ADR 0034).

Ask it for files outside the repo too, such as "put #112 in my demos folder and load it in ai.lua". List the folders it may write in first, as [`writeFolders`](docs/guide/configuration.md#files-outside-the-repo) in `~/.config/orbit/config.json`. The default is none. It proposes the files with `write_files`, and the chat shows one question with every file's full path and diff. A diff of more than 20 lines shows as one line, such as `118 added, 0 removed · ctrl+o open`. `ctrl+o` opens the question's long diffs in full, wrapped, and `esc` goes back to the question. Read them before you answer. Pick yes and Orbit's code writes them all, then says which. There's no task, branch, PR or review, so the diff is your check. It can't delete files, run commands or commit in the other folder. It refuses anything in this repo, in a `.git` folder or in Orbit's own config and memory. If a file changes before you answer, Orbit writes nothing and the orchestrator proposes again (ADR 0041).

Ask for work that isn't a code change too, such as "review the architecture" or "find out why this test is slow". The orchestrator hands longer reading to a [helper](docs/guide/tui.md#helpers), a read-only agent that works in the background. You keep chatting. When it finishes, the orchestrator brings you what it found, and the full findings are in `.orbit/state/helpers/`. To stop one early, ask in the chat.

Tell the orchestrator a lasting preference once, such as "always put #wk:personal at the very bottom of my Bear notes". It saves it for this project, and the chat shows a line saying what it remembered and at which level. It asks no question. Say it's for everywhere, such as "in every repo" or "globally", and every orchestrator in every repo follows it. Either way it holds after `/clear`, a compaction or a restart, and one already running picks up a change with its next turn. Where the two disagree, the project's wins. Ask "what do you remember?", or tell it to forget, change or move something. This project's preferences are in `.orbit/memory.md`, which Orbit keeps out of git, and the ones for every repo are in `~/.config/orbit/memory.md`. Each is one `- ` bullet, which you can edit by hand. Memory is how you like to work: facts about a repo go in its knowledge notes. Stage agents don't get the memory (ADR 0038, ADR 0048).

No lifecycle can turn off the guarantees. Agents hand in through a tool. Only Orbit's code commits, pushes and merges. Nothing merges by itself without a reviewer's verdict, unless a project sets `merge.withoutReview` for a lifecycle with no review stage. `orbit doctor` warns when it can't take effect: the lifecycle has a review stage, or `maxRisk` is `none`.

After Orbit merges a PR it fast-forwards your local main and puts your uncommitted changes back. A file that clashes is left as main has it and stays in a stash, and the other files come back as usual. The merged task then moves to Needs you, though it stays done, with a warning from Orbit. It names the files and the stash, gives one `git diff ... | git apply --3way` command that brings them back and says how to drop the stash. The warning stays until you dismiss it, with `a` or `orbit decide <id> dismiss`, through a `/reload` or a restart. Dismissing doesn't touch the stash. A file you edited and main deleted stays on disk with your changes, untracked. If the roadmap clashes, it keeps conflict markers with both versions and the chat asks you to resolve them.

## Your CONTRIBUTING.md

If your repo has a `CONTRIBUTING.md`, Orbit tells the orchestrator, spec agents, workers and reviewers to read it before they start. Your rules on tests, changelogs, style and PRs then reach each of them, with nothing to set up.

- Orbit looks in `.github/`, then the repo root, then `docs/`, and uses the first one it finds. The name matches in any letter case.
- Agents get its path, not its text. Orbit doesn't check that they read it.
- Orbit's own rules win where the two clash. Workers still don't commit, push or open PRs, and they edit only their owned paths.
- Workers and reviewers read the copy in the task's worktree, so commit the file.
- Research, design and other report stages aren't told about it. Neither is `orbit run`.

## Your AGENTS.md

If your repo has an `AGENTS.md` at its root, Orbit tells every reviewer to read it before they review and to check the change against it. It works the same whichever agent reviews.

- Reviewers get its path, not its text. Orbit doesn't check that they read it.
- Orbit's own rules win where the two clash.
- Reviewers read the copy in the task's worktree, so commit the file.
- Orbit doesn't mention it to the other roles, or look for one in subfolders. An agent may still load it by itself.

## Skills per role

Stage agents (spec, research and design, workers, reviewers) start with none of your skills. The orchestrator keeps all of them. To turn some on, add a top-level `skills` list to `.orbit/config.json` or `~/.config/orbit/config.json`:

```json
"skills": [
  { "name": "code-review", "roles": ["reviewer"] },
  { "name": "typescript-magician", "roles": ["worker"] }
]
```

Roles are `orchestrator`, `spec`, `report` (research and design), `worker` and `reviewer`. An entry with no `roles` reaches every stage role. A skill a stage's `instructions.skills` names is on for that stage too. Codex can't limit skills: a skills entry for a Codex role stops it starting, and `orbit doctor` says so. See docs/guide/configuration.md.

To give a less powerful model more help, bundle skills with it in a top-level `models` list. Every stage agent on that model gets them, and is told to use each one when it fits:

```json
"models": [
  { "agent": "claude", "model": "haiku", "skills": ["typescript-magician", "worthwhile-tests"] }
]
```

The model must match exactly: `haiku` doesn't match `claude-haiku-5-5`. A Codex model with an entry won't start.

For one task, just ask in the chat: "use the pdf skill for this". The orchestrator gives the skill to that task's worker, or to the roles it names, on top of the list above. To let it also pick skills that clearly fit a task, set `orchestrator.useRelevantSkills` to `true`. It's off by default, because each skill costs tokens. The task's thread shows who got it. This works on Codex too: Orbit tells it which skills to use. A plugin's skill can't be used, and for a Claude role the skill must be in `~/.claude/skills` or the repo's `.claude/skills`.

## What it costs

Orbit adds little to each session. Your lifecycle sets how many sessions a task runs.

- **Per session:** Orbit's own tools and prompts add about 1.5-2k tokens to a worker's, reviewer's or spec agent's session, and about 8k to the orchestrator's. On a small task that's 13% of the start-up tokens, about $0.06.
- **Most of the start-up isn't Orbit's.** About 27k tokens of a plain Claude Code session is its own setup: its system prompt, built-in tools and your skills. Orbit gives each Claude role a trimmed tool set (read, search, `Bash` and web, plus edit tools for workers), which cuts about 7k from each stage session's start-up. Stage agents start with none of your skills, which saves about 10k tokens per Claude session (18.5k with every skill, 8.6k with none, measured by T137). You can give a role some with `skills` in `config.json`. The orchestrator keeps all of them. Your repo's `AGENTS.md` or `CLAUDE.md` is paid by every session too. This repo's costs 2.7k.
- **Each stage runs its own session.** A spec agent, a worker and each reviewer get one each, so a task's cost grows with the stages you choose. Orbit's own fixed cost is the orchestrator's session. With the default small-task lifecycle (orchestrator, worker, one reviewer), a small task costs about 2-3x a single plain Claude Code run.
- **The process is what costs.** Plain Claude Code told to follow the same steps cost about the same as Orbit: $0.51 against $0.53 on a medium task. What Orbit adds is that the steps can't be skipped.

The details are in [docs/findings.md](docs/findings.md): "Session start-up tokens by source", "Orbit against plain Claude Code, 5 runs each" and "Plain Claude Code following Orbit's process".

## Red-green proof

A worker's tests can pass without testing anything. Red-green proof makes code check that they do. After a build's checks pass, Orbit takes each test file the task added or changed and runs it 3 times on a clean checkout of the task's base commit, with only those test files applied. Each run must fail for a real reason: a failed assertion, or a missing export, module or symbol. It then runs the file 3 times on the task's branch, and each run must pass. A test that passes on the base, a mixed result on either side (a flake), or a "red" that is really a syntax error, a file that collected no test or a timeout fails the proof. Output Orbit can't read counts as broken, so it fails closed. A failed proof gets the worker a fix round with the reason, like a failed check, and the proof runs again after each fix round, review fix rounds included. The task's thread gets one line with the result, and the result is saved in the task's folder as `proof.json`.

It's off until you add a `proof:` block to `.orbit/workflow.yaml`, because Orbit needs your test command and which files are tests:

```yaml
proof:
  test: bun test {file}            # runs one test file; {file} is its repo-relative path
  tests: ["test/**/*.test.ts"]     # globs that say which changed files are tests
  exempt: [docs]                   # commit types that skip the proof. Default: none
```

The defaults read `bun test` output. A command that prints something else counts as broken unless it passes. A task whose commit type (the `type` in its commit message) is in `exempt` skips the proof and is recorded as exempt. No type is exempt unless you list it, `docs` included. A task with no new or changed tests, and a type that isn't exempt, fails the proof. With the proof on, the merge gate holds a PR whose latest proof isn't a pass or an exemption, or whose proved commit isn't the PR's head, so a rebase that moves the head holds the PR for you until the task is retried. A `proof:` block that doesn't parse stops Orbit launching, and `orbit doctor` says why. `orbit config` shows the proof settings, or that it's off.

## Choose your autonomy

One setting, `autonomy`, says how involved you are. It goes in `.orbit/config.json`, and your personal `~/.config/orbit/config.json` overrides it. Unset, it's `balanced`. A value that isn't one of the three stops Orbit launching, and `orbit doctor` says which file holds it. The level only fills the switches you left unset: a switch you write in `workflow.yaml` or `config.json` wins, key by key. A list you write replaces the level's list. `orbit config --verbose` shows the level and each switch it sets, with where each value came from. A worker may edit an existing test outside its owned paths at every level, so a change that breaks an old test fixes it instead of blocking. Orbit adds that exact file to the task's owned paths and says so in the thread. Set `owned.alsoEditable: []` to turn it off. The full table of switches is in [Autonomy](docs/guide/configuration.md#autonomy). [ADR 0024](docs/adr/0024-set-how-involved-you-are-with-one-autonomy-level.md) has the reasons.

| Level | What it does for you |
| --- | --- |
| `hands-on` | You approve each spec, report and build. The orchestrator asks you about issues found along the way. You can message a worker while it builds |
| `balanced` (default) | You approve each spec and merge every PR. Issues found along the way go to the roadmap. This is how Orbit behaves today |
| `hands-off` | The orchestrator approves routine specs and answers routine task questions, and records what it decided. Low-risk PRs that pass the merge policy merge by themselves. Found issues become tasks |

At every level, merging stays with code. The orchestrator never merges a held PR.

**Delegated decisions.** At `hands-off`, `advance` on the spec is `delegate`. You can write `advance: delegate` at any level. A **delegated decision** is one the orchestrator makes through a tool where Orbit would otherwise have waited for you: `approve_spec`, `revise_spec`, or a move on a stopped task. Each one shows as a `Decided for you` line with the orchestrator's reason, in the task's thread, in the chat and in `orbit summary`. Orbit writes it from the tool call, never from the orchestrator's words. The orchestrator can't approve a spec you asked to review, one whose thread you've written in, or one with an owned path the merge policy protects. If its turn ends without a call, Orbit approves the spec and writes `Approved for you: the orchestrator didn't decide` in the thread. The spec still comes to you when an owned path is protected or you've written in the thread.

**The agent in a task's thread.** A task's thread names the agent and model on the task's current stage, like `claude (sonnet-5.5)`. While the task is being worked, it's on the live line that ends the thread: `▸ claude (sonnet-5.5) · round 1 · 22s`. Otherwise it's in the header. Once the stage's session has started it shows the model that session really runs, and the config's label before that or when the agent gives no usable name. Each reviewer's part follows its own session.

**Where a thread reply goes.** In a task's thread, your reply goes to the spec agent while the task is at spec, and to the orchestrator otherwise, as `orbit reply` does. At `hands-on` there's one more route: a reply while the task is at a build stage goes to its worker, unless the orchestrator has a question open on the task. Orbit's code sends it, so the orchestrator isn't woken. It reads your words in its next updates. A worker mid-turn gets the message when its turn ends, and has to hand in again. A task stopped at build gets a turn for it: if the worker changes no files, the task stays as it was, and if it does, the checks run as usual. The worker's answer appears in the thread. Reviewers and the held-PR message include what you told the worker. A message changes no owned path or criterion.

**Opening a spec or review.** In a task's thread, press `space`. A `›` marks the newest spec or review. `↑`/`↓` or `j`/`k` move it over the specs and reviews only, and `space` opens the marked one, so a double tap opens the newest. An older spec version opens in full with what changed since the one before, and says it was replaced. An earlier review round opens with that round's reviewers. `esc` steps back: the view, then the mark. While a question is open, `space` on `Write your own…` types a space.

**How a finished task got there.** A done or dropped task's thread ends with the path it took, like `spec → build → review ✗ → build → review ✓ → merge`. Under it is a line for each time it went back to build, saying why. Click one that starts with `↗` to open the review that sent it back, and press `esc` to return.

**Commenting on a line.** To point at one part of a spec or a PR's walkthrough, open it (`v` or `w`) and press `n`. Move to the line with `↑`/`↓` or `j`/`k`, press `enter`, type your note and press `enter` again. It's sent as a reply that quotes the line and says where it's from, so you don't have to describe it. It goes where any reply goes at that point. `esc` steps back one level.

**Reading the real files.** Press `E` in a task's thread to open every file it changed in your own editor, from its worktree. In a walkthrough, `E` opens only the file you're on, at that line. A terminal editor such as Neovim takes over the screen, and quitting it brings you back to the same place while agents keep working. An editor with its own window, such as VS Code, opens beside Orbit. It's for reading: Orbit doesn't pick up edits made there. Set `editor` in your personal config, or Orbit uses `$EDITOR` ([Your editor](docs/guide/configuration.md#your-editor)).

### What interrupts you

When something needs you, Orbit puts it in Needs you, tells your terminal that Orbit is waiting on you (OSC 7501, so a terminal like Rex shows it in its tab), and lets `orbit wait` return. The TUI also sends your terminal a notification each time something new needs you (turn it off with `tui.notify`). At `hands-on` and `balanced` every card does that.

At `hands-off` two things change:

- **A stopped task goes to the orchestrator first.** A blocked task, reviewers who still want changes and checks that still fail don't become a card at once. The orchestrator is told it decides this one for you, if it's routine: it has a move that answers it, the answer stays inside the approved spec and brief, and you can undo it before merge. If it isn't routine, it asks you. If its turn ends and the task is still stopped where it was, the card comes to you then. While the orchestrator has the task, it's not in Needs you.
- **A held PR waits.** It's in Needs you at once, but sends no signal while other work runs. Once nothing is left running (no task being worked and the orchestrator idle), Orbit signals once for everything that waits, and `orbit wait` returns.

These come to you at once at every level: a block no move can clear (a spent task budget, a usage limit, an outside error past its retries, a failed `worktreeSetup`, no send-backs left), the orchestrator's question, a plan question, a stage you approve, a spec that reaches you, a warning that your uncommitted edits were left in a git stash after a merge, and a spent run budget, a halt or a broken config. Hooks run as they do at any level.

Today you can get part of the way with these switches:

- **Fewer stops.** [`advance: auto`](docs/guide/configuration.md#workflowyaml) on the spec sends it straight on, with nobody approving it, unless you ask in the chat to review that task's spec. A [merge policy](docs/guide/merging.md#merge-policy), such as `maxRisk: low`, lets some PRs merge by themselves.
- **Orchestrator reads the spec first.** `stages.spec.advance: delegate` has the orchestrator approve a routine spec for you, or send it back to the spec agent. A turn that ends with neither call approves the spec. A spec on a protected path, one you asked to review or one you've written about still waits for you.
- **More stops.** [`advance: approve`](docs/guide/configuration.md#your-own-lifecycle) on a report or build stage makes its result wait for you.
- **Found issues.** [`orchestrator.foundIssues`](docs/guide/configuration.md#settings) takes `ask`, `roadmap` or `task`.

## Install

Orbit isn't on npm yet. You need [Bun](https://bun.sh), git and the GitHub CLI (`gh`).

```sh
git clone https://github.com/olimorris/orbit.git
cd orbit
bun install
ln -s "$PWD/bin/orbit" ~/.local/bin/orbit
```

Each repo needs a remote named `origin` that's on GitHub. Without it, Orbit refuses to start tasks. Check your setup from inside a repo:

```sh
orbit doctor
```

`orbit --version` prints Orbit's version and the short commit it runs from, such as `orbit 0.0.0 (225955c)`.

Doctor also warns when the repo's GitHub settings turn squash merging off (`main` then gets no conventional commit per task) and when the repo's path is too long for `orbit serve`'s socket. Doctor prints one line when all is well, such as `✓ 14 checks passed`. Otherwise it prints only the warnings and failures, each with its fix. `orbit doctor --all` lists every check.

MCP servers for your agents are set in `config.json`: `mcpServers` for any role (see [configuration](docs/guide/configuration.md)), `orchestrator.mcpServers` for the orchestrator only. Under Agents, doctor says whether each agent takes MCP servers over http and stdio. Without http it fails: Orbit's own tools reach an agent over http. Without stdio it warns: only your own stdio MCP servers need it. When an agent can't start, doctor shows the end of its stderr.

A start that takes more than 2 minutes fails. A turn where the agent sends nothing for 30 minutes is stopped, and the task blocks with that reason. An agent that makes the same tool call (same tool, same input) a 4th time is interrupted and told to try something else. At the 8th, the stage stops and the task blocks, naming the call. Retry it once you've seen why. A file edit resets the counts. A turn that ends with `refusal`, `max_tokens` or `max_turn_requests` fails and names the reason. When an agent crashes, the error carries the end of its stderr, and `log.jsonl` has it too.

To see the settings Orbit will use, run `orbit config`. It draws the lifecycle as boxes joined by arrows, one diagram per named lifecycle with the default marked. Each box says who runs the stage, what passes it and who moves it on (`auto`, `you approve` or `orchestrator decides`), and an arrow runs from each review back to the build it sends the task to. A few plain lines say what that means: who approves specs, how many checks (a build stage counts the `done.checks` too), reviewers and review rounds, and when a PR merges by itself or waits for you. Code writes them from the resolved config, with no model call. `orbit config --verbose` adds each role's agent, model and effort, your autonomy level and the switches it sets, the lifecycles, the merge policy and more, each value with where it came from: the default, the autonomy level, the repo's file or your personal `config.json`.

Orbit never signs you in. It uses the login each agent already has: `claude setup-token` or an API key for Claude Code, and Codex's own login. Orbit runs Claude Code and Codex in any role, and Antigravity (`agy`) as a reviewer only. Antigravity can read files and hand in its verdict, with no edits and no shell. Before each review Orbit makes it prove that its guard blocks a write, which takes one short prompt, and the review doesn't start without that proof. A usage limit during the proof sends the review to the review stage's `fallback`, when one is set. Name it in any other role and `orbit doctor` fails the role and Orbit won't start it. Doctor also says whether `agy` is on your PATH, its version and whether it's logged in. Orbit can run an agent over ACP v2 or v1. Gemini CLI is in the registry and speaks v1, but no guard for it has been verified live (it needs a login to check), so it can run no role yet: `orbit doctor` fails any role that names it and Orbit won't start it (docs/findings.md). Orbit runs the Claude and Codex adapters from your PATH when they're there, so a global upgrade (a new model, say) needs no new Orbit, and falls back to the copy it bundles. `orbit doctor` says which copy each agent runs and its version. A PATH copy that isn't the version Orbit pins gets a warning that it's untested, never a failure. With no PATH copy, doctor fails when the bundled one isn't the pinned version.

## Quick start

In the repo you want to work on:

```sh
orbit init      # write .orbit/workflow.yaml (a copy of ~/.config/orbit/workflow.yaml when it exists, else a built-in one; only init reads that file, never a run) and .orbit/config.json. Commit only workflow.yaml: init adds config.json and `.orbit/memory.md` to `.git/info/exclude`, so they stay your own. It sets no advance, so your autonomy level decides
orbit           # open the TUI
```

1. Plan with the orchestrator.
2. Press `tab` for the Tasks tab (`shift+tab` goes round the tabs the other way). It opens on the task that has waited on you longest, and after that on the task you were last on. Approve each spec with `a`, or reply to change it. In a thread, `cmd+up` and `cmd+down` jump to the top and bottom (`Home` and `End` where your terminal keeps cmd), and `PgUp` and `PgDn` scroll a page. The chat has the same keys. To change keys, set `tui.keys` in your personal config ([Keys](docs/guide/configuration.md#keys)).
3. Walk away. Orbit builds and reviews each approved task, then opens a PR. A task that changes the TUI hands in screenshots: the thread lists them under the build summary (`thread folded · 130x36`), and a click opens the PNG. The PR shows them as images in a `## Screenshots` section. If your repo has a [pull request template](docs/guide/merging.md#pull-request-description), the worker fills it in and the PR opens with it. After a send-back, Orbit rewrites the description to match, unless someone edited it. When a PR waits for you, press `w` in its thread to walk through the change in a few steps, each with its key diff lines, without opening GitHub. In the chat, Orbit's own lines about one task put its PR's number after the ID, `T259 (#441)`. They show any other GitHub PR link as `↗ #113`. A click on the number opens the PR.
4. Answer what's under "Needs you". A question from the orchestrator, in a thread or in the chat, shows its options as rows under it, with its recommendation highlighted. `↑`/`↓` move, `enter` sends the highlighted option's letter and text, and the last row, `Write your own…`, takes your own words. In a thread, `j`/`k` move too, an option's letter answers at once, and the last row's letter moves to it so you can type. In the chat, letters type into the input. On Chat, `esc` leaves the input and keeps your draft, `j`/`k` scroll the chat, `gg`/`G` jump to its top or latest message, and `i`, `enter` or a click on the input goes back to typing. A chat question stays open until you really answer it: pick an option, write your own, or send a message that names one, like `b`, `b, but keep the old flag` or `yes`. Any other message is a normal one, so you can chat about other things meanwhile, and the orchestrator closes the question if your words settle it. A new chat question scrolls into view and takes focus, and the chat follows output again once you send a message or it closes. Press `tab` twice, or `l`, for the Orbit tab: the whole run as rings, one per stage of the lifecycle, with each task on its ring and empty rings dimmer. Queued tasks aren't drawn there: the Tasks tab shows them. Running tasks wear a spinner. It fills the window, and what you type there goes to the orchestrator. `h`, `j`, `k` and `l` move to the nearest task left, down, up and right on screen. `tab` and `esc` leave it.
5. Run `orbit summary` in the morning. It also lists the decisions the orchestrator made for you, with its reasons.

Paste an image into the chat or a thread's input and it shows as `[Image N]`. N counts every image pasted this session, so it tells you roughly how much context you're sending. It carries on after `/reload` and starts again at 1 with `/new` or `/clear`.

`/new` empties the chat, which shows the ORBIT logo again, and starts a fresh orchestrator conversation. `/clear` does the same. The chat you leave is kept. `/resume` opens a window of this repo's past orchestrator conversations, newest first, each with when it was last used and your first message. ↑/↓ move, enter switches to the one you're on (its chat comes back and the orchestrator picks up its context), and esc closes. The conversation you're in isn't listed. `/new`, `/clear` and `/resume` are refused while the orchestrator is busy. Tasks aren't affected. A restart resumes the conversation you used last.

The orchestrator's context is compacted for you. When a turn ends with more than `orchestrator.compactAt` tokens of context (default `120000`, `0` turns it off), Orbit sends the agent's own `compact` command as the next turn and the chat shows one dim line: "Compacted the orchestrator's context (412k tokens).". An agent with no `compact` command gets one notice per session, and `orbit doctor` warns. See [configuration](docs/guide/configuration.md).

`/model` and `/agents` open one picker for the orchestrator's agent, model and effort, with two views. The agents view (`/agents`) has a numbered row per agent, each with a short description: "checking…" while its list is read, or the reason (not logged in, can't run) when it can't be opened. The models view (`/model`) opens on the running agent's models, with the cursor on the running one: numbered rows of name and description, a ✓ after the one that runs now, the agent's first five models, and a "More models" row that unfolds the rest in place. `↑`/`↓` move and `1`-`9` jump to a row. `→` or `enter` on an agent opens its models and `←` goes back to the agents. `tab` cycles the effort shown under the list, `enter` on a model applies it and `esc` closes the picker with no change. The panel never runs off the screen: its list scrolls inside it, and the heading, effort line and keys stay in view. Changing only the model or effort on the running agent sets it on the live session, so the chat and its context stay. Changing the agent, or an agent that can't switch in its session, starts a fresh conversation, like `/new`. The pick lasts for this run of Orbit: it survives `/reload` and `/new`, writes no config, and `/restart` or quitting goes back to your config. Like `/new`, it's refused while the orchestrator is busy or Orbit is reloading. Both are Orbit's own commands, so they take the place of an agent's own `/model` in the `/` menu. After an update that adds the in-session switch, `/restart` loads it; until then `/model` starts a fresh conversation.

In a task's thread, `/` lists commands for that task: `/model`, `/spec`, `/walkthrough`, `/review`, `/cost`, `/lifecycle` and `/checks`. It shows only the ones that can run now, and never sends one as a reply. [A task's commands](docs/guide/tui.md#a-tasks-commands) says what each does.

`/model` in a task's thread opens the same picker for that task's workers and reviewers. The first view lists each one that still has work, with what it runs now. Pick one, then a model and effort, or `←` for the other agents. An agent that can't take the role shows why and can't be opened.

- **When it changes.** The session switches in place if it can, even mid-turn. If it can't, or you picked another agent, the turn in hand finishes on the old model. The next turn starts a new session on your pick, with the full spec or review prompt. The thread gets one line saying which happened, such as "Model changed: the worker runs Claude opus at high effort now."
- **What it keeps.** The branch, worktree, spec and verdicts stay. So do the other reviewers. A reviewer keeps the name it started with.
- **What's listed.** A worker, until the task reaches a later build stage or merge. A reviewer, until the task moves past its stage. With none left, `/model` says so and opens nothing.
- **How long it lasts.** The pick is for that task only and writes no config. It survives `/reload` and a restart. Switching the task's lifecycle clears it.

A worker you picked isn't replaced by `escalate` in its stage. A reviewer that hits its usage limit still goes to the review stage's `fallback`.

In the chat, the `/` list also opens on a `/word` anywhere in the line, such as `please use /wor`. Mid-line it offers only the orchestrator's own commands and skills, `tab` or `enter` completes just that word and `enter` sends the line as a message. Orbit's commands run only when the whole line is the command.

`orbit prune` removes done and dropped tasks older than `--days N` (default `pruneAfterDays`, else 30), with the worktree and local task branch (`orbit/t<n>-...`) each recorded. A merged task's local branch is already gone, since Orbit deletes it when the PR merges. Its `origin/` entry goes too, once the branch is gone from the remote. So prune removes the branches left, such as a dropped task's. It lists them and asks you to confirm; `--yes` skips the prompt, and with no terminal and no `--yes` it removes nothing and exits 1. It refuses while Orbit runs in the repo. A done task that an unfinished task lists in `after` stays, and so does one with a warning you haven't dismissed. It never touches PRs, the remote, `ROADMAP.md`, knowledge notes or the log. On start, `orbit` and `orbit serve` do the same with no prompt, for tasks older than `pruneAfterDays` in your personal `~/.config/orbit/config.json` (default 30, `0` turns it off). A task's age is the time since its `task.json` last changed. Task IDs are never reused: Orbit keeps the last one in `.orbit/state/next-task-id`, and `orbit reset` clears it.

To look around first, with sample tasks and nothing running, use `orbit --demo`. [First run](docs/guide/getting-started.md) says more.

## Docs

- [First run](docs/guide/getting-started.md)
- [Tasks and threads](docs/guide/tasks-and-threads.md)
- [Merging](docs/guide/merging.md) and the merge policy
- [The TUI](docs/guide/tui.md): keys, chat, reload and tokens
- [Configuration](docs/guide/configuration.md): settings, `workflow.yaml`, hooks and your own lifecycle
- [Named workflows](docs/guide/named-workflows.md) and `orbit run`
- [Headless](docs/guide/headless.md) and `orbit serve`
- [Commands](docs/guide/commands.md)
- [Adding an agent](docs/guide/adding-an-agent.md)

The orchestrator can read these docs itself, so ask it how to configure Orbit.

The guides are also a site. `bun run docs:dev` runs it locally and `bun run docs:build` builds it to `docs/.vitepress/dist`.
