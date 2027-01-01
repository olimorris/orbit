# Agents

Pick which agent runs each role, name a stand-in for your reviewers, and see what Orbit does when an agent hits its usage limit.

## Agents and logins

Orbit never signs you in. It uses the login each agent already has:

| Agent | `agent:` | Runs | Login |
| --- | --- | --- | --- |
| Claude Code | `claude` | Any role | Run `claude` and log in, or set `CLAUDE_CODE_OAUTH_TOKEN` from `claude setup-token` |
| Codex | `codex` | Any role | Run `codex login`, or set `CODEX_API_KEY` |
| Antigravity | `antigravity` | [Reviewer only](#antigravity) | Run `agy` and log in |
| Another ACP agent | The name you give it | [Reviewer only](#add-another-agent) | Its own |

Run `orbit doctor` to check that each agent you use is installed and logged in, and can run the roles you gave it. For Codex it accepts `CODEX_API_KEY`, `OPENAI_API_KEY` or an `auth.json`, which it looks for in `CODEX_HOME` when that's set, else in `~/.codex`.

Gemini CLI can't run any role yet, because no guard for it has been checked live. `orbit doctor` fails a role that names it.

**New models.** Orbit talks to Claude and Codex through an adapter, `claude-agent-acp` or `codex-acp`. A new model often needs a newer adapter. A new install starts on the newest adapters, and Orbit keeps both up to date for you. It looks on npm when it starts, then once a day while it's open. It installs a newer version in the background and checks that it works. Your next agent session uses it, and running ones carry on as they are.

These versions go in `~/.config/orbit/adapters/`. Orbit never changes an adapter you installed yourself. If you keep `~/.config` in git, ignore `orbit/adapters/`.

Orbit runs the newest copy it has: the one on your PATH, its own, or the one it came with. If an update fails or you're offline, it carries on with what it had. `orbit doctor --all` says which copy runs and its version.

## The default agent

`defaultAgent` in either `config.json` is `"claude"` or `"codex"`. It runs every role that names no agent. Unset, it's `"claude"`, and your personal file wins.

To give one role its own agent, set `agent` on its [stage](lifecycles.md#stages), or on `orchestrator` or `helper` in [`config.json`](configuration.md#settings). `model` and `effort` go beside it. Without a `model`, the agent uses its own default. Two reviewers on the same agent and model show as `claude` and `claude#2`.

Orbit won't launch when a role names an agent it doesn't know. It says which file, role and name, and lists the agents it does know, with the ones you added.

## Antigravity

Antigravity can review and nothing else. Name it under a review stage's `reviewers` or `fallback`:

```yaml
stages:
  review:
    reviewers:
      - agent: claude
        model: opus
      - agent: antigravity
        effort: high        # low, medium, high or xhigh
    fallback:
      agent: codex
```

- `agy` must be on your PATH.
- It can read files and hand in its verdict. It can't edit, run commands or use your [MCP servers](skills-and-tools.md#mcp-servers).
- It can't be limited to a list of skills. A [`skills`](skills-and-tools.md#skills) entry that reaches reviewers stops it starting.
- Each time its session starts, Orbit asks it to try a write, which its guard must block. This takes one short prompt. If the guard doesn't block it, the session doesn't start. The review goes to the `fallback`, or the task blocks when there's none.

## Sandbox

On a Mac, and on Linux once it's [set up](commands.md#sandbox), these run inside [Anthropic's sandbox](https://github.com/anthropic-experimental/sandbox-runtime):

- Claude in every role, the orchestrator included
- Antigravity as a reviewer
- [an agent you added](#add-another-agent)
- every check Orbit runs for a task, whichever agent wrote the code

The operating system then stops them, and any script they set off, from writing where they shouldn't. [How it works](how-it-works.md#the-sandbox) says what it stops and what gets past.

It comes with Orbit and it's on by default. It needs Node.js 22.12 or newer. Orbit uses only its own copy, so another `srt` on your machine makes no difference.

- **Codex** isn't in it. It has its own sandbox mode. The checks on a Codex worker's code are in it.
- **Your own tools and MCP servers** are in it when an agent starts them. For the orchestrator's tools, you can [open what they need](#open-more-for-the-orchestrators-tools). Its MCP servers from your personal config [run outside](skills-and-tools.md#servers-that-run-outside-the-sandbox).
- **Your hooks** aren't in it, `worktreeSetup` included. Nor are the checks in [`orbit run`](named-workflows.md).
- **On Linux** it needs a few packages, and on Ubuntu an AppArmor profile. [`orbit sandbox setup`](commands.md#sandbox) adds them. [Some things don't work there](#what-doesnt-work-on-linux) that do on a Mac.

To check it, run `orbit doctor --all`. The `Sandbox` line says `on`, or `off` and why, and names the roles it covers.

If it can't run, Claude and Antigravity carry on with their own guard, checks run as they would in your terminal, and [an agent you added](#add-another-agent) doesn't start. The chat [warns you once](troubleshooting.md#the-sandbox-is-off) each time Orbit starts.

### Limit the sites agents can reach

The orchestrator and the spec, research, design and helper agents can open any web page and read GitHub, and so can any script they set off. None of them can [change anything on GitHub](how-it-works.md#the-sandbox). To limit them, list the sites in your personal `config.json`, then run `/restart`. `/reload` is enough for every agent but the orchestrator, whose session carries on through it:

```json
{ "allowedSitesForAllButWorkersAndReviewers": ["docs.example.com", "*.python.org"] }
```

- `*.python.org` is every site under `python.org`, and not `python.org` itself. A bare `*` isn't allowed.
- An empty list allows only the sites the agent itself needs. Claude can still search the web, because Anthropic runs the search.
- **`gh` doesn't work** once there's a list, even with `api.github.com` on it. On a Mac it needs macOS's certificate check, which would open a way round the list.
- **Some pages may fail to load** once there's a list, even from a site on it. The sandbox can cut off the end of a page.
- It also covers any other stage of [kind `report`](lifecycles.md#your-own-lifecycle).

The list doesn't change reviewers or workers. Reviewers reach only the sites their agent needs, because they read code that nobody has checked yet. Workers reach [a few more](#what-workers-and-checks-can-use).

### Open more for the orchestrator's tools

A command-line tool that the orchestrator runs is in the sandbox with it. It can read your files and open web pages. It can't save a file, talk to a running app or reach a server on your machine until you open that.

Say you have a notes tool that saves to `~/Notes` and talks to its app through a Unix socket. Open both in your personal `config.json`, then run `/restart`:

```json
{
  "orchestrator": {
    "sandboxAllows": {
      "writableFolders": ["~/Notes"],
      "unixSockets": ["~/Library/Application Support/notes/app.sock"]
    }
  }
}
```

| Key | What it opens |
| --- | --- |
| `writableFolders` | Folders it can write, and everything in them |
| `unixSockets` | Unix sockets it can use. Name each socket, not the folder it's in. On Linux this opens nothing, and doctor and the chat warn you |
| `localPorts` | Ports on this machine it can connect to, such as `[5432]` for a database |

All three are optional. Each path is absolute or starts with `~/`, with no wildcard.

Some MCP servers are inside too, and can use what you open: the repo's own, [the agent's own](skills-and-tools.md#mcp-servers-from-the-agent-itself), and one of yours whose program is in the repo. The rest of yours [run outside](skills-and-tools.md#servers-that-run-outside-the-sandbox), so they need nothing here.

You don't have to work out what a tool needs. Use it once, and when the sandbox refuses something the [chat names it and the setting](troubleshooting.md#the-sandbox-refused-the-orchestrator). The orchestrator is told too, and can offer the change when you need that tool. Pick yes and Orbit writes it, then run `/restart`. You can still edit the file yourself.

- **A script can use whatever you open, too.** That includes one in a hostile repo that the orchestrator runs. It could change your notes, or ask the app for anything the app does.
- **Open the narrowest folder.** One that holds settings or code can be changed to run something later, outside the sandbox. Never open `~`.
- **Some things stay shut,** even when you open a folder that holds them: the repo, `.orbit/`, `~/.config/orbit` and Orbit's own socket.
- **Some caches last only for the session.** That's `gh`'s, and the cache of any tool that had none in `~/.cache` when the session started. Other tools read the cache they already have there.
- **It's for the orchestrator only.** No other agent gets it, and a repo's own `config.json` can't set it.
- **A change counts in the orchestrator's next session.** Run `/restart`, which keeps the chat, or `/reload` and then `/new`.
- **Some tools can't be opened this way.** One that opens an app, or controls it with AppleScript, doesn't work in the sandbox. Nor does one that comes inside a Mac app with a sandbox of its own. If it's an MCP server, add it to your personal config, where it runs outside.

### What workers and checks can use

They can write:

- the task's owned paths, and [`owned.alsoEditable`](configuration.md#settings)
- files outside those that a rebase left in conflict
- the worktree's `node_modules`
- the task's temp folder. `TMPDIR` points there, and so do the caches for Bun, npm, pip, Cargo and Go

A Claude worker can also write where its session and its long command output are saved, so it can resume and read them.

They can reach:

- the package registries for npm, Python, Rust and Go
- every port on your machine, so a test can start a server. On Linux, only the ports of servers they start themselves
- on a Mac, Unix sockets in the task's temp folder
- in a worker's case, its model's site

They can't reach GitHub or any other site. You can't change the list yet.

Some logins are taken out of their environment:

| Taken from | Variables |
| --- | --- |
| Workers and checks | `GH_TOKEN`, `GITHUB_TOKEN`, `GH_ENTERPRISE_TOKEN`, `GITHUB_ENTERPRISE_TOKEN`, `HOMEBREW_GITHUB_API_TOKEN`, `SSH_AUTH_SOCK` |
| Checks only | `ANTHROPIC_API_KEY`, `ANTHROPIC_AUTH_TOKEN`, `CLAUDE_CODE_OAUTH_TOKEN`, `CODEX_API_KEY`, `OPENAI_API_KEY`, `GEMINI_API_KEY`, `GOOGLE_API_KEY` |

Every other variable is passed on, so a check that needs your own keys still gets them.

### Turn it off for a repo

When the sandbox stops a task at build, Orbit asks you about it in the task's thread:

> **T12 Add checkout - turn the sandbox off for this repo's workers?**
> Yes runs this repo's workers and checks without the sandbox. Reviewers stay in it.
> The worker says the sandbox stopped it.
>
> The worker's reason: The tests start a Postgres container, and that needs Docker.
>
> The sandbox refused the checks a write to dist/index.js. That may not be why the worker stopped.

The reason is the worker's word, so check it before you say yes. The last part is what Orbit saw the sandbox refuse the worker or its checks. It's left out when there was nothing.

- **`a`, yes.** Orbit adds the repo to `reposWithoutWorkerSandbox` in your personal `config.json`, and nothing else in the file changes. The task carries on at once with its work so far, and uses no fix round. A worker that's already running on another task stays in the sandbox until its next session.
- **`r`, no.** The sandbox stays on. The task shows its usual message, such as retry or drop.

It asks when the worker says the task can't be done in the sandbox, or when the checks still fail after their fix rounds and Orbit saw the sandbox refuse them something. Only you can answer, at every autonomy level.

It doesn't ask when the worker names the paths it couldn't write and the task's owned paths are why. The task is blocked instead, and [the message says what to own](troubleshooting.md#the-tasks-owned-paths-need-a-change).

It asks once for each repo. While the question is open, or after a no, other tasks get their usual message. To turn the sandbox off after a no, or before anything fails, list the repo in your personal `config.json` yourself, then run `/reload`:

```json
{ "reposWithoutWorkerSandbox": ["~/Code/legacy-app"] }
```

There are two lists, and neither changes what the other covers:

| Setting | What runs outside the sandbox there |
| --- | --- |
| `reposWithoutWorkerSandbox` | Workers and checks. Workers have only their own guard. Checks can do anything you can |
| `reposWithoutSandbox` | Every other role that's sandboxed: the orchestrator, spec, research and design agents, helpers and reviewers. Claude and Antigravity have only their own guard. [An agent you added](#add-another-agent) doesn't start there, because it has none |

For the orchestrator, a change to `reposWithoutSandbox` counts after `/restart`, or `/reload` and then `/new`.

A repo's own files can't turn it off.

### What may not work inside it

For workers and checks:

- **A check that writes to a folder the task doesn't own,** such as a build into `dist/`, or Cargo's `target/`. It's refused. Add the folder to `owned.alsoEditable`, have the check write to `$TMPDIR`, or turn the sandbox off for the repo.
- **Headless browsers,** so Playwright and Puppeteer tests fail.
- **Docker,** and anything that starts a container.
- **SwiftPM builds,** and any other program that starts a sandbox of its own.
- **Tests that fetch from a site** that isn't a package registry.
- **Packages that download from another site** as they install, such as GitHub. A dependency that is itself a git repo fails too. So does pnpm or Yarn through Corepack, until Corepack has downloaded it.
- **Some owned paths.** The sandbox never opens `.vscode/`, `.idea/`, `.mcp.json`, `.gitmodules`, `.gitconfig`, `.ripgreprc`, shell files such as `.zshrc`, `.claude/commands/` or `.claude/agents/`. When a task owns one, its thread says so before the worker starts.

When a check or a worker fails and the sandbox refused it something, the [message says so](troubleshooting.md#the-sandbox-may-be-why-this-failed).

For agents:

- **Your own MCP servers,** in any role but the orchestrator. One you gave to a sandboxed role runs under the same rules as it does, so it can write only what that role can. A worker's or a reviewer's can't reach its own sites either.
- **Other ways to log in.** Workers and reviewers reach only the sites a normal login uses. One that goes through a company gateway or a cloud provider may fail. The same goes for the other roles once you limit their sites.
- **Files in `.orbit/`.** A spec agent or helper can't open anything there, such as Orbit's log or another task's files. The orchestrator can read all of it. The other roles can open only their task's worktree, and a reviewer can also open its task's screenshots.
- **Commands that write to the repo,** such as a build or a test that saves files beside the code, in any role but a worker.
- **Writing to GitHub,** such as `gh issue comment` or `git push`. Workers can't reach GitHub at all. In a role that can, the answer is `Orbit lets this session read GitHub, not change it`. A few reads go the same way: Git LFS files, cloning a gist, and GitHub's own MCP server.
- **Anything but web requests,** where GitHub is within reach. ssh and databases are refused. So is a program that accepts only a site's own certificate, because the sandbox reads the traffic to tell a read from a write.
- **Servers on your own machine,** such as a dev server on `localhost`, in any role but a worker.
- **Resuming a spec session in a repo with about 1,000 saved Claude chats.** The sandbox can't protect that many, so Orbit doesn't let it save its own. If Orbit restarts before you approve the spec, a new session takes over without the earlier conversation.

### What doesn't work on Linux

The sandbox needs each path to exist before it can open it, and it gives everything inside a network of its own. So some things that work inside on a Mac don't on Linux.

For workers and checks:

- **A new file that only a pattern covers,** such as `src/*.ts`, or a new `src/cart.test.ts` under `**/*.test.*`. It's refused. Files that already match can be edited. Have the task own the folder, as `src/**`, or name the new file in full.
- **Deleting, renaming or replacing a file the task owns by name.** Editing it in place works. A tool that saves by swapping in a new file fails, and Bun's lockfile is saved that way. Own the folder it's in instead. For a file at the top of the repo that means the whole repo.
- **A new folder the task owns by its bare name,** such as `docs/api`. Orbit can't tell it from a file such as `bin/deploy`, so it makes an empty file there. Write it as `docs/api/` or `docs/api/**`. A folder that's already there is fine.

  When one of these first three stops a worker, [the blocked message says what to own](troubleshooting.md#the-tasks-owned-paths-need-a-change).
- **More than 700 paths.** The rest stay shut. A folder counts once, however much is in it.
- **Unix sockets,** even in the task's temp folder. So Docker, and a test that starts a server on a socket, fail.
- **Servers that run outside,** such as a database on `localhost`. A test has to start its own.

For agents:

- **Unix sockets,** whatever `orchestrator.sandboxAllows.unixSockets` lists. `srt` can open every socket or none, and one of them may control Docker. The keyring is behind one too, so `gh` uses its login only when it's in a file or in `GH_TOKEN`.
- **Renewing a Claude login that runs out.** Claude can read its login file in the sandbox and can't save a new one. Run `claude` in a terminal to renew it, or set `CLAUDE_CODE_OAUTH_TOKEN` from `claude setup-token`.
- **Renewing a `gh` login that runs out.** An agent can't do it, and the same goes for a Mac. Orbit renews the login itself, outside the sandbox, while it's open. If it can't, it says so in the chat, and you [renew it in a terminal](troubleshooting.md#a-gh-login-that-has-run-out).

Three more things are different:

- **Orbit can't name a write that was refused.** It goes by the error the program printed, such as `Read-only file system`, and says the sandbox may be why.
- **Empty files and folders can show up in the worktree while an agent works.** They hold the place of paths the task may write. Orbit never commits the ones nobody wrote in, and removes them at the end.
- **A `.vscode/` or `.idea/` that isn't there yet, deeper in a folder the task owns,** isn't shut.

Claude and a check have been tested inside on Ubuntu 24.04.5. Antigravity and agents you add run inside on Linux too, but neither has been tested there.

Nothing that fails inside the sandbox is tried again outside it, and an agent's error says it was in the sandbox. A reviewer that fails counts as a [failed review](#review-fallback).

## Add another agent

Any agent that speaks [ACP](https://agentclientprotocol.com) can review, once you add it to your personal config. It can't have any other role. Orbit doesn't know how to hold it, so it runs only [inside the sandbox](#sandbox). That comes with Orbit. No added agent has been tested on Linux yet.

This adds [OpenCode](https://opencode.ai), using a Claude model from Anthropic:

1. Install the agent and log in to it. Run it once by itself to check that it works.
2. Add the agent to `~/.config/orbit/config.json`:

   ```json
   {
     "addedAgents": [
       {
         "name": "opencode",
         "command": ["env", "OPENCODE_DISABLE_PROJECT_CONFIG=1", "opencode", "acp"],
         "allowedSites": ["api.anthropic.com", "models.opencode.ai"],
         "writableFolders": ["~/.local/share/opencode", "~/.local/state/opencode", "~/.cache/opencode"],
         "allowLocalPorts": true
       }
     ]
   }
   ```

3. Name the agent on a review stage in `.orbit/workflow.yaml`, with a `fallback`:

   ```yaml
   stages:
     review:
       reviewers:
         - agent: opencode
           model: anthropic/claude-haiku-5-5
       fallback:
         agent: claude
   ```

4. Run `orbit doctor --all`. It starts the agent in the sandbox, and names a site or folder it was refused.
5. If Orbit is open, run `/reload`.

You can also pick it for a task's reviewer with [`/model`](tasks-and-threads.md#changing-the-model-for-a-task), when it offers a choice of models.

It can't be limited to a list of skills. As with Antigravity, a [`skills`](skills-and-tools.md#skills) entry that reaches reviewers stops it starting.

**Everyone who shares a `workflow.yaml` that names the agent must add it too.** Without it, Orbit won't launch for them. The same key in the repo's own config does nothing, so that a repo you clone can't run a command of its own.

### What an entry takes

| Key | What it does |
| --- | --- |
| `name` | What `agent:` calls it. It can't be the name of an agent Orbit already runs |
| `command` | The program that starts its ACP server, then its arguments. The program is a name on your PATH, or a path that starts with `/` or `~/` |
| `allowedSites` | The sites it can reach, such as `api.example.com`, or `*.example.com` for every site under one. It can reach no others. If one is GitHub's, it can [read there and change nothing](how-it-works.md#the-sandbox) |
| `writableFolders` | Folders it can write, each starting with `/` or `~/`. Without any, it can write only a temp folder that goes when it stops |
| `allowLocalPorts` | `true` lets it run a server of its own on your machine. On a Mac it opens every local port, so the agent can also reach a database or dev server you have running. On Linux it can use local ports without this, and reach only its own servers |
| `allowSystemCertificateCheck` | `true` lets it ask macOS whether a site's certificate is good. It does nothing on Linux. The sandbox's makers warn that this opens a way to send data past `allowedSites` |

Only `name` and `command` are required. Leave both switches off until the agent fails without them.

To set an environment variable, start `command` with `env`, as above. Orbit finds the ACP version and the effort setting by itself.

### Find its sites and folders

Start with the site its model is on, and no folders. Name the agent on a review stage, because doctor checks only the agents your config uses. Run `orbit doctor --all`, add what it names, and run it again until the agent passes. Then run a review. If that fails, the reason in the task's thread names what was refused in the same way.

- **Add only what it needs.** An agent can work without everything it tries. Leave out a site that's only for telemetry. OpenCode asks for the certificate check, so doctor can warn about `allowSystemCertificateCheck`, but it reviews without it.
- **Open the narrowest folder.** One that holds the agent's settings, plugins or hooks lets a hostile repo change what the agent runs later, outside the sandbox. Never open `~`.
- **Some folders stay shut,** even when you open one that holds them: the repo, its worktrees, `.orbit/` and `~/.config/orbit`.
- **Doctor names nothing** when neither macOS nor the sandbox reported a refusal. On Linux nothing reports a refused write, so it can name only sites. Run the agent's command by hand to see what it says.

### What it can read

It can read most of your disk, as Claude and Antigravity can in the sandbox. That includes your keys and other projects. The one place it can't read is the repo's `.orbit/`, apart from the task's worktree. It could send what it reads to a site you allowed, so add only an agent and sites you trust. [How it works](how-it-works.md#the-sandbox) says what else gets past.

## Review fallback

`fallback` on a review stage names one agent to take over from a reviewer that can't give a verdict. It takes an `agent`, `model` and `effort`, as a reviewer does. It's unset by default, and then a reviewer that fails blocks the task.

The fallback takes over when a reviewer:

- hits its [usage limit](#usage-limits)
- fails twice: it ends with no verdict or an error, says it can't review, or can't start
- fails its guard check, which only Antigravity has
- is [an agent you added](#add-another-agent) and the sandbox doesn't work

A network or agent error at the start is [tried again](troubleshooting.md#restarts-and-outside-errors) first.

The fallback does the full review in a new session, and its verdict counts as that reviewer's. The thread says so, such as `Review by claude/opus: failed twice, handed to codex: <reason>`. It gets two tries. If it fails too, the task blocks and says what went wrong with each agent.

After two failed tries, a failed guard check or a sandbox that doesn't work, the task's later reviews stay on the fallback. The reviewer comes back when Orbit restarts, the task blocks, or you pick it a new model with [`/model`](tasks-and-threads.md#changing-the-model-for-a-task).

The fallback can be one of the stage's own reviewers. It then judges twice, in separate sessions, and you lose the second opinion.

## Usage limits

What happens depends on who hit the limit, and whether the agent's message says when it resets. Orbit can read a time such as `Resets in 1h8m14s` or `resets 11pm (Europe/London)`.

| Who hit it | With a reset time | Without one |
| --- | --- | --- |
| Worker or spec agent | The task waits, then carries on | The task blocks |
| Reviewer with a `fallback` | The fallback reviews until the reset | The fallback takes the task's later reviews too, until the reviewer comes back as [above](#review-fallback) |
| Reviewer with no `fallback` | The task waits, then reviews | The task blocks |
| Research or design agent | The task blocks | The task blocks |
| Helper | It fails, and the orchestrator tells you | The same |
| Orchestrator | The chat warns you, and it can't answer until the reset. Tasks carry on | The same |

Orbit remembers a reset time for that agent and model, across every task and through a restart. No worker, spec agent or reviewer starts on it until then, unless you retry.

**When the fallback is limited too**, the task waits for whichever is due back first. If neither gave a time, it blocks. With several reviewers held up, it waits until each has an agent to go to.

**While a task waits**, it says `Claude is out of quota until 19:54` and takes up no worker. It's in Needs you, though it [interrupts you less](autonomy.md#what-interrupts-you) than most messages. You can:

- leave it. It carries on by itself after the reset, with the edits made so far. The wait uses no send-back, fix round or review
- retry it, to try the same agent now
- give the worker or reviewer another model with `/model`
- drop it

**When a task blocks on a limit**, retry it once the agent is back. A retried review starts with the reviewer, not the fallback.

**When it's the orchestrator**, wait, or switch it to another agent or model with [`/agents` or `/model`](chat.md#orchestrator-model).
