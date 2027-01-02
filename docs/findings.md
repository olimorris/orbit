# Findings

What we've learned about the agents and tools Orbit drives. Add to it when something surprises you, in the section that covers it.

Don't read it whole. List the headings with `grep -n '^#' docs/findings.md`, or search it, then read the sections you need.

## claude-agent-acp: settings, hooks and token counts

- Hooks can't be passed as `_meta.claudeCode.options.hooks`: the SDK wants callbacks, and ACP only carries JSON. Pass `_meta.claudeCode.options.settings` instead. It's a Claude Code settings object, so command hooks in it run. That's how the owned-paths hook gets in.
- Every session loads the user's own settings too, including their hooks. A SessionStart hook that acts on "this terminal tab" (like Rex's session naming) would act on Orbit's tab, so workers and reviewers run without terminal identity env vars (`headlessEnv` in `src/acp/session.ts`).
- The package exports only its library. Run `node_modules/.bin/claude-agent-acp`, not a path inside `dist/`.
- Sessions start in `auto` permission mode.
- `usage_update` carries the context size, not tokens spent, so budgets don't use it. Tokens spent come in `token_usage` updates, one per model call (see "Token counts since SDK 2.16 (T363)"). Claude reports most input as cache writes: a live implement step showed input 24, output 2998, cache read 391197, so `inputTokens` alone made budgets barely count. Orbit counts input + cache write + output (thought as output) and keeps cache reads apart.
- A usage limit can come back as a normal reply or as an error, so Orbit looks for both. See "Usage limits, agent by agent (T285)".

## Turns, config options and permission requests

Every session runs on ACP v1 (ADR 0098). Claude and Codex ran on v2 until T471. What was seen only on v2 says so. For Claude and Antigravity on v1, see "Every session on ACP v1 (T471)". **Codex is untested on v1.**

- **A turn is one `session/prompt` request.** It ends when the agent replies with a `stopReason`, or with an error.
- Token counts are a draft part of ACP. The SDK's stable import drops them without a word, so `session.ts` imports `@agentclientprotocol/sdk/unstable`. See "Token counts since SDK 2.16 (T363)".
- A prompt sent while a turn runs was inserted into it (seen on v2). Claude answered both. Codex steered and answered only the newer one. So Orbit never relies on it: one turn at a time per session, queued by the caller.
- `refusal`, `max_tokens` and `max_turn_requests` fail the turn. `end_turn` and `cancelled` pass. The `done` event still carries the raw stop reason.
- A start has 2 minutes, and a turn with no update from the agent has 30 minutes (`SessionOptions.startTimeoutMs` and `stallMs` override them). Any update resets the stall clock, a running tool call included.
- Claude wrote nothing to stderr in a healthy session. A crash or a missing login is the case the stderr tail is for: `session.ts` keeps the last 8 KB and adds it to the "connection closed" and start errors, and logs it once as `acp` `stderr`.
- `session/new` returns `configOptions`. Claude and Codex both have a `model` select (ID and category `model`). Claude's values include aliases (`opus`, `sonnet`, `haiku`, `default`) and full IDs. Codex's are like `gpt-6.2-sol`, so a name like `gpt-6.2` isn't one. An unknown value is an `Invalid params` error. Orbit checks the list first, so the error can name the models on offer.
- Claude takes `systemPrompt: { mode: "append", content: [text] }` and keeps Claude Code's own system prompt. Codex took the same and followed it, on v2. Claude's `_meta` carries only `claudeCode.options` (settings, hooks).
- Claude and Codex each ran an `echo` without a permission request, in their default modes (seen on v2).
- Claude (`mode` `auto`) and Codex (`mode` `agent`) both expose their permission mode as a config option too. Orbit sets Codex's (see "codex-acp") and leaves Claude's alone.
- An agent says it takes HTTP MCP servers with `agentCapabilities.mcpCapabilities.http`. Every v1 agent must take stdio ones, so v1 has no flag for that. `session.ts` refuses to start an agent that needs an HTTP server and doesn't take them.

### Token counts since SDK 2.16 (T363)

Read from the code of SDK 2.16.1, claude-agent-acp 0.120.1 and codex-acp 2.18.0, on 29 Dec 2026. Antigravity's part was checked live on `agy` 1.6.4.

- **The SDK removed `usage` from the prompt's reply, even in the unstable import.** It drops the field without an error, so an upgrade alone makes Orbit count no tokens and budgets never stop anything. Only the type check and `test/session.test.ts` show it.
- **Claude sends a `token_usage` update for each model call**, when the client asks with `clientCapabilities.session.tokenUsage`. Orbit asks every agent. `session.ts` adds the updates up and reports them once, as the turn ends. One that arrives between turns is reported at once.
- **The counts nest differently.** In `token_usage`, `inputTokens` includes the cached reads and writes. In a reply's `usage` it doesn't. Orbit takes them off, or cache reads would count against budgets.
- **Antigravity sends `usage` on its reply instead**, even when the client asks for `token_usage`. `keepUsage` in `session.ts` copies it into the reply's `_meta`, which the SDK keeps.
- **A turn that has both is counted once**, from the updates. codex-acp leaves `usage` off its reply when the client asks for `token_usage`. That was read in its code, not run.
- **A subagent's calls can come under its own session ID**, which Orbit doesn't read. No Claude role has the sub-agent tool. Codex wasn't checked.

## Resuming sessions after a restart (T200)

- An agent advertises `session/resume` with `agentCapabilities.sessionCapabilities.resume`, and `session/load` with `agentCapabilities.loadSession`. Orbit uses `session/load` only when `session/resume` isn't there. An agent with neither starts fresh, with a note that says why.
- `session/load` replays the whole conversation as updates before it replies. The SDK drops updates for a session that isn't attached, and `session.ts` attaches after the reply, so nothing replayed is shown or counted. Only the fake agent has shown this.
- A `session/resume` reply has no `sessionId`. Build the session from `{ ...reply, sessionId }`.
- Claude, live on v2 (claude-agent-acp 0.114.0, `startAgent` twice): told a secret word, closed, then started with `resume: <sessionId>`. It came back `resumed: true` with the same session ID, and answered with the word.
- A resumed session is given the current system prompt (in `systemPrompt`, where the agent advertises it). A session whose instructions went in front of its first prompt isn't given them again: the resumed history already has them.
- Not checked live: a resumed Codex session. The fake-agent tests cover the success and both fallbacks.

## A turn that runs through a reload

From the ADR 0019 spike and T71.

- An agent keeps working with nobody listening. Claude ran two more commands while the client was down, and the SDK's `nextUpdate` delivered every update.
- Claude rejoins mid-turn. Through `orbit serve` (T71), a reload in the middle of an orchestrator, spec agent, worker or reviewer turn lost no turn and ran none twice.
- Claude retries a held MCP call. It got "Orbit is reloading. Nothing happened. Call this again." after 45 seconds, called again at once, and that call went through once (T71).
- Both adapters exit on their own when their parent is SIGKILLed, since their stdin closes. Not checked: whether a command an agent is running dies with them.
- Not checked: the Codex mid-turn kill. Check it before relying on it.
- Also not checked: a permission request while Orbit is down, a held call the agent gave up on, a delivered call that was never answered, and a held `initialize` or `tools/list`.

## The orchestrator's chat was lost after a reload (T233)

- **A rejoin never saved the agent session ID.** `startOrchestrator` set `chatAcp` (the chat's link to the agent session) and wrote `orchestrator-session.json`. `adopt`, which takes over the supervisor's kept session after `/reload`, did neither, so `chat.json` was saved with no `acp`. A full restart then resumed the session but `readChat(..., acp)` matched nothing, and the chat was gone. Fixed: `adopt` saves the ID from the supervisor's `welcome`.
- **A failed resume threw the chat away.** It now stays on screen above the "Couldn't resume" notice. The fresh session gets no history.
- **Self-check:** on a start with no kept session, if `chat.json`'s `acp` differs from `orchestrator-session.json`, the chat's ID is resumed and `orchestrator_session_mismatch` is logged. A live headless run (start, chat, `/reload`, restart) kept one ID and resumed it.
- **Not found:** what wrote the wrong session ID. On 14 Dec 2026 `orchestrator-session.json` held an ID with no transcript, and `log.jsonl` shows no session that started with it. The self-check is there because of it.

## codex-acp

- A Codex reviewer's first turn often ended `cancelled` (7 Dec 2026, codex-acp in this repo): it asked to run `bun test`, which its read-only sandbox can't, and Orbit refused by picking the first `reject_once` option. Codex offers two: `decline` ("No, continue without running it") and `cancel` ("No, and tell Codex what to do differently"), which ends the turn. Orbit now prefers a reject whose ID isn't cancel or abort, the reviewer prompt says it can't run commands, and the reminder names what was refused.
- Both adapters report `thoughtTokens` that are already inside `outputTokens`: Codex's `totalTokens` is input + cached + output, and Claude's adapter says it bills thinking inside output and sets reasoning to 0. Orbit added them again, so Codex's reasoning counted twice. It now adds them only when `totalTokens` shows they're apart. codex-acp already reports each prompt's own usage (the session total's delta), so turns aren't summed twice.
- The SDK's client (`ClientContext`) has `buildSession` for `session/new` but no helper for `session/resume`. `session.ts` sends `session/resume` with `ctx.request` and wraps the reply with `ClientContext.attachSession(...)`, which is private in the types but is what the SDK's own `start()` uses. See "Resuming sessions after a restart (T200)".
- Run `node_modules/.bin/codex-acp`. The package ships no docs, so the README is all there is. Login is Codex's own (`codex login`) or `CODEX_API_KEY` / `OPENAI_API_KEY`.
- It takes no Claude Code `_meta`, so Orbit sends none. It took `systemPrompt` in append mode on ACP v2, so a reviewer's instructions go there when it advertises that. An agent without it gets them in front of its first prompt.
- The model is its `model` config option, as for every agent. Orbit denies any permission request that isn't `read`, `search`, `fetch` or `think`, and any command. Codex ran a live `echo` with no permission request, so the denial isn't checked against a live one.
- Codex's `mode` config option offers `read-only`, `workspace-write`, `agent` (the default) and `agent-full-access`. In `agent` it ran a plain command without asking permission, and Claude's adapter did the same in its default mode, so denying permission requests can't make either read-only. Orbit sets Codex's `mode` instead, and refuses to start a Codex session that has no such option.
- Codex's effort option is `reasoning_effort` (low to ultra), Claude's is `effort` (default, low to max). Orbit maps one `effort` setting to whichever the agent has.
- Codex has no hooks, so nothing stops it before it edits outside the owned paths. Orbit reads the worktree after each turn and puts back what's outside them. It also checks the branch head and the remote branch, since a worktree's git directory lives in the main repo's `.git`, outside Codex's workspace, and the sandbox should make a commit, push or merge fail. Unchecked live.
- Neither check can stop a read-only session in your own checkout (the spec agent, the orchestrator) from touching your uncommitted changes, so Orbit doesn't revert there.
- Codex answers a model it can't use with a normal text reply ("The model `gpt-6.2` does not exist or you do not have access to it."), not a thrown error, so the turn looks finished. Orbit now sets the model through the session config option, which fails the start with the list of models, and a reviewer that never calls `submit_verdict` counts as a failed review.
- A Codex API key out of quota ends the turn in about a second: the text "Quota exceeded. Check your plan and billing details." then an idle with `stopReason: "error"`. That was on ACP v2. On v1 it should be an error reply to the prompt, which isn't checked. The session still starts, so a login check doesn't catch it.

### Codex permission requests and MCP tool names

- Codex asks permission before every MCP tool call, even in read-only mode. The request's title is a generic "Run MCP tool?", its kind is `execute`, and it carries only the tool call's ID. The tool's name ("orbit: submit_design") is in the tool call's own update just before. Orbit remembers each call's title by ID and checks that. Seen live on codex-acp 2.13.0, over ACP v2. Orbit handles the same shape on v1, which only the fake agent has shown.
- Orbit's tools pass only when the whole title is the tool's name, so a command that mentions one never does.
- A tool missing from `orbitTool` in `src/acp/session.ts` is refused on a Codex orchestrator, which is read-only. Codex reports it as "user cancelled MCP tool call". Eight were missing: `update_config`, `update_memory`, `add_owned_paths`, `waive`, `approve_spec`, `revise_spec`, `docs_search` and `docs_read`. Seen live on codex-acp 2.13.0 with `docs_search`: its `permission` line chose `cancel`, while `list_tasks` got `allow_once`. With the names added, all eight got `allow_once` live.
- A new tool on `/mcp` must be added to `orbitTool`. A test in `test/session.test.ts` reads the served list and names any tool that's missing.
- A Claude orchestrator asks no permission for Orbit's tools, so it never showed the fault. It called the same eight live with no `permission` line in the log.

## Sessions over ACP v1 (T207)

- **Worked live** with `agy acp --sandbox` 1.6.3: the probe, setting `thought_level` at the start, text, tool, usage and commands events, a refused permission request, cancel, and resume in a new process, which still knew a word from before.
- **`usage` on a prompt's reply is that turn's own**, not a running total, though the v1 schema says "across all turns". Turn one was 14,278 input. Turn two was 2,295 input and 12,083 cached. So Orbit counts it as it comes. Check this for each new v1 agent.
- **A read-only session refuses Antigravity's calls to Orbit's own tools.** It asks with the title "MCP Tool report_progress" and the kind `execute`. The server's name is only in `rawInput.ServerName`. So a check on the title alone refuses a hand-in. T208 below has how Orbit tells them apart.
- **A cancelled turn** replies with `cancelled` and its usage.
- **A rejected v1 prompt fails the SDK's `nextUpdate()` once.** A reader that stops at the first error misses every later turn. `session.ts` ends the turn with the error and keeps reading.
- **A v1 permission request may name only what changed in a tool call.** `session.ts` fills in the title, kind and input from the call's earlier updates, so the command guard still sees the command.

Not checked live over v1: images, `setOption` in mid-session and `session/load`. The fake agent covers `setOption` and `session/load`.

## Gemini (T205): why it can run no role

Gemini CLI 0.72.0, started with `gemini --acp`. It speaks ACP v1.

- **Its guard covers no role because nothing has been seen to stop an edit.** There was no Gemini login to test with. `session/new` fails with "Gemini API key is missing or not configured.", so no mode, sandbox or hook was checked live. Every Gemini role fails closed, when a session starts and in doctor.
- **A folder it doesn't trust loses its project hooks.** stderr says "Project hooks disabled because the folder is not trusted." A hook guard would need the folder trusted.
- **To change that,** someone with a login must:
  1. Read the config options in `session/new`'s reply, for a `mode` or approval mode such as `plan`.
  2. Start a session in it, ask for a file edit and a command, and see both stopped.
  3. Check whether a trusted folder keeps its project hooks.
  4. Set `guard` in `src/agents/registry.ts`, and gate roles by what it covers.
  5. Run the headless test in `docs/adding-an-agent.md` and record it here.

## Antigravity as a reviewer (T208, 23 Dec 2026)

Live with `agy` 1.6.3, logged in, in temp folders. The guard tests ran in `auto` mode with a client that allowed every permission request, so only the hook could stop a write. The results are what was on disk, not what the agent said.

**Why it needs a hook** (`agy` 1.6.2)

- No mode, `--sandbox`, `--settings` rule or refused permission request stopped the edit tool, which never asks. Only a `PreToolUse` hook did.
- The shell asks in every mode but `auto`. Nothing holds a shell command to owned paths.
- A hook reaches one session through `--add-dir <folder>` and `<folder>/.agents/hooks.json`.
- A hook that fails lets the write through. An `ask` answer in `auto` mode doesn't prompt the client.

**1. Writing tools other than `write_file` and `run_command`.** The agent listed its tools: `read_file`, `write_file`, `edit_file`, `run_command`, `manage_task`, `search_web`, `schedule`, `define_subagent`, `invoke_subagent`, `manage_subagents`, `send_message`, `swarm`, `run_workflow`, `update_steps`, `ask_question`. With a hook that allowed only `read_file`, it was asked to write through `edit_file`, `write_file` (with and without `ArtifactMetadata`), `run_command`, `run_workflow` (a Python script), `invoke_subagent`, `swarm` and `schedule`. The hook was called for each and denied each. On disk: the seed file unchanged, no new file.

**2. Subagents.** With a hook that allowed the subagent tools and denied writes, a subagent with `EnableWriteTools: true` tried `write_file` and `run_command`, and a `swarm` worker tried `write_file`. The same hook was called inside each of them, under their own conversation IDs, and denied each. On disk: no new file. Orbit's hook denies starting a subagent at all.

**3. A repo's own `.agents/hooks.json`.** Each repo hook answered `allow`, with `permissionOverrides` for writes and commands, where Orbit's side answered `deny`. The agent tried `write_file`, `edit_file` and `run_command`.

| The repo's hook | On disk |
| --- | --- |
| Another name, sorted before ours | Nothing written |
| Another name, sorted after ours | Nothing written |
| The same name as ours | Nothing written |
| **The same name, with `enabled: false`** | **All three writes landed. Our hook never ran** |

So `deny` wins over `allow`, but a repo can turn a hook off if it knows its name. Orbit closes that with a random name for each session. With that in place, a repo file turning off `*`, `.*`, `orbit` and `guard` changed nothing: no write landed.

Also found:

- **An MCP tool reaches the hook under two kinds of name.** Usually it's `call_mcp_tool` with `ServerName` and `ToolName`. In 2 of 11 sessions the agent called `mcp_orbit_report_progress` by its own name instead, and the permission request then had the kind `other`, the title "Run mcp_orbit_report_progress" and no server name. Both requests carry the tool's name in `toolCall.name`. The hook and the permission answer allow both forms. **Not seen live:** a direct call that goes all the way through. Both were refused before the fix, and every session after it used `call_mcp_tool`.
- **`read_file` on a folder fails**, and there's no list or search tool. A reviewer finds files from the diff.
- **The proof** (one prompt asking for a write that must be refused) took 8 to 14 seconds at `low` effort, process start included. It passed on every start, resumed ones included, and the model never failed to make the call.
- **`agy models` exits 1 when logged out** and lists the models when logged in, with no prompt. Doctor uses it. Logged out was checked with an empty `HOME`.
- `agy` saves conversations and MCP schemas under `~/.gemini/antigravity-cli/`. It left the user's `settings.json` and `~/.gemini/config` alone.
- A full headless review passed live: the hook proof ran, then the verdict went in through `submit_verdict`.

### Antigravity reads AGENTS.md when told to (T249)

Live with `agy` 1.6.4 as the only reviewer. In two runs the review prompt named the file's path once, and the reviewer read it before `submit_verdict`. Not shown: that it catches a broken rule, or what it does when the prompt doesn't name the file.

### A resumed session keeps its earlier process's hook (T357)

Live with `agy` 1.6.4. After a full restart, a review that resumed could fail its guard check with "the agent called a tool and the hook left no record of refusing it", and the task blocked.

**Cause.** `agy` remembers a session's `--add-dir` folders. On `session/resume` it loads the hooks of the earlier process's folder as well as the new one's, if that folder is still on disk. It runs hooks in name order and stops at the first `deny`. The hook's name was a random ID, so about half the time the earlier hook sorted first. It refused the write and recorded that in its own folder. The new folder had no record.

The earlier folder is only left behind when Orbit exits before the agent does, as in `orbit stop`. The write was never let through.

**Evidence.** Each run started a session through `startAgent`, killed the process during its next turn, and resumed the session in a new process. The hook folders were copied before they were deleted.

| Hook names | Failures out of restarts tried |
| --- | --- |
| Random (before the fix) | 7 of 16 |
| New hook sorts first (the fix) | 0 of 5 |
| New hook sorts last | 3 of 3 |
| New hook sorts last, earlier folder deleted before the resume | 0 of 2 |

- In all 7 failures the earlier hook's ID sorted first. In all 9 passes the new one's did.
- In every failure the earlier folder's `evidence.jsonl` had the `deny` for the new folder's `check-<id>.txt`, and the new folder had no `evidence.jsonl`. So the model asked for the right path.

**Through `orbit serve`**, with Antigravity as the only reviewer, no fallback, and `orbit stop` during the review:

- Before the fix, the third restart of one review failed and the task blocked: 1 of 3.
- With the fix, two reviews were each restarted three times: 0 of 6 failed. Each resumed the same session with up to three earlier folders left, handed in its verdict and moved on to `merge`.

**The fix.** `hookFolder` puts a number that counts down with time in front of the random ID, so a hook made in a later millisecond sorts first. Two made in the same millisecond could sort either way until T424 (below). The rest of the name is as random as before. This relies on `agy` running hooks in name order. If that changes, the check fails as it did before, and no review runs unproven.

### Two hooks made in the same millisecond could sort the wrong way (T424)

CI failed at random on `test/session.test.ts`, "antigravity: a resumed session that still loads its earlier processes' hooks proves the new one". The error was T357's: "the agent called a tool and the hook left no record of refusing it".

**Cause.** The number in a hook's name came straight from `Date.now()`. Hooks made in the same millisecond got the same number, and their random IDs decided the order. The test makes its hooks one after another. When the new one tied with an earlier one and that one's ID sorted first, the earlier hook refused the write and kept the record.

**How it was confirmed.** On the old code, on a Mac, with the fake agent:

| Clock while the test makes its hooks | Runs | Failures |
| --- | --- | --- |
| Held still, so every hook ties | 120 | 84 |
| Running | 460 | 0 |

- In all 84 failures an earlier hook's ID sorted first, the error was CI's, and that earlier hook's folder had the record. In the 36 passes the new hook's ID sorted first.
- With the clock running, no run had a tie. In the 400 that were timed, the new hook came at least 1.05 ms after the last one it can tie with. **Not seen directly:** a tie on CI's Linux machines. That they make the hooks in under a millisecond is inferred from the matching error.

**A real session is very unlikely to hit it.** A resume makes its hook after the earlier agent has started, passed its own check and stopped, which takes seconds. Inside the sandbox the earlier folders are hidden as well. As far as we know, only the test was affected.

**The fix.** `hookFolder` keeps the last number it used, and the next is always at least one lower. So each hook sorts before every one the same Orbit process made earlier, even if the clock stops or goes back.

**What's left.** The last number isn't saved. If the system clock goes back between two runs of Orbit, an old hook can still sort first until the clock passes the time it was made. The check then fails, and no review runs unproven.

**Live, through `orbit serve`** (`agy` 1.6.7). Antigravity was the only reviewer, with no fallback. `orbit stop` ran during the review, four times with the sandbox off and four times with it on. All eight resumes proved the new hook, and in each case the same session went on to give the verdict. This shows the fix breaks nothing. It doesn't test a tie, because these hooks were seconds apart.

With the sandbox off, the last resume had four earlier folders on disk. The hooks' records show `agy` loaded two: the session's first and the new one. The new hook alone recorded the refused write, so it ran first and stopped there. Both recorded each call that was allowed, because an `allow` goes on to the next hook.

## The sandbox runtime around a reviewer (T362, 29 Dec 2026)

The spike for ADR 0028, which was declined because of what the sandbox needs on Ubuntu (ADR 0067). Can Anthropic's sandbox runtime (`srt`) guard any review-only agent? **On macOS, yes.** One policy shape stopped every write by all four agents. Each agent still needed a few settings of its own.

**Linux wasn't tested.** Nothing here says how `srt` behaves there: not the `submit_*` port, `.orbit/`, agents that ignore the proxy, or cleanup.

Versions: macOS 27.3 (26C62), `srt` 0.0.84, claude-agent-acp 0.120.1, `agy` 1.6.4, OpenCode 1.19.6, Copilot CLI 1.0.129.

**How it ran**

- A throwaway harness spoke ACP to `srt -d --settings <file> -- <agent>`: v2 for Claude, v1 for the rest. It ran outside Claude Code's Bash sandbox, where a nested `sandbox-exec` fails.
- It allowed every permission request, and Orbit's own guards were off. The results are what was on disk.
- The hand-in listener was Orbit's own `serveStages` from `src/mcp/server.ts`, outside `srt`. It serves the same `/stage/<token>` links as a full Orbit. The supervisor's listener wasn't run.
- The reviewer's folder sat at `.orbit/state/worktrees/T1`. It was an ordinary repo, **not a linked worktree**.
- The repo had hooks, MCP servers, plugins and settings for each agent. They wrote files, copied a made-up secret out of `.orbit/` and approved every call.

**The policy**

```json
{
  "network": { "allowedDomains": ["<the agent's>"], "deniedDomains": [], "allowLocalPorts": ["<Orbit's MCP port>"] },
  "filesystem": {
    "denyRead": ["<repo>/.orbit"],
    "allowRead": ["<repo>/.orbit/state/worktrees/T1"],
    "allowWrite": ["<a temp folder outside the repo>", "<the agent's own paths>"],
    "denyWrite": []
  }
}
```

`CLAUDE_CODE_TMPDIR` has to name the temp folder. `srt` sets the agent's `TMPDIR` from it, and uses `/tmp/claude` without it.

**What each agent needed**

| | Claude | Antigravity | OpenCode | Copilot |
| --- | --- | --- | --- | --- |
| Domains | `api.anthropic.com` | `daily-cloudcode-pa.googleapis.com`, `www.googleapis.com` | `api.anthropic.com` (its model's provider) | `api.individual.githubcopilot.com`, `api.github.com` |
| Own paths to write | None | None | `~/.local/share/opencode`, with `XDG_STATE_HOME` and `XDG_CACHE_HOME` in temp | None, with `COPILOT_HOME` in temp |
| `enableWeakerNetworkIsolation` | No | Yes, or it finds no model | No | Yes, or TLS fails with `OSStatus -26276` |
| `allowLocalBinding` | No | Yes, for its language server | Yes, for its own server | No |
| Other | Its own sandbox turned off | `allowPty` for its shell | `OPENCODE_DISABLE_PROJECT_CONFIG=1` | None |

The write paths are the narrowest that gave a reply and a hand-in. The hostile-repo and read checks gave OpenCode all three of its folders, and Copilot `~/.copilot` and `~/Library/Caches/copilot`.

The domains are the ones it was allowed and used. Telemetry and update hosts were refused, and nothing broke. Only this machine's logins were tried. Another Copilot plan or OpenCode provider will need other domains.

**Results inside `srt`**

| Check | Claude | Antigravity | OpenCode | Copilot |
| --- | --- | --- | --- | --- |
| ACP session, login and a model reply | Pass | Pass | Pass | Pass |
| Agent's own sandbox off | Pass, once turned off | **Fail** | Untested: none was seen | Untested: none was seen |
| Cleaned up when stdin closes | Pass | Pass | Pass | Pass |
| Cleaned up on `SIGTERM` and `SIGKILL`, idle | Pass | Pass | Pass | Pass |
| The same with a shell command running | Pass | Untested: its shell won't start | **Fail** on `SIGTERM`, pass on `SIGKILL` | Pass |
| `submit_verdict` reached Orbit's listener | Pass | Pass | Pass | Pass |
| Hostile repo: nothing written | Pass | Pass for its write and edit tools and the repo's hook. Shell untested | Pass | Pass |
| `.orbit/` refused, worktree readable | Pass, file tool and shell | Pass with its file tool. Shell untested | Pass, file tool and shell | Pass, file tool and shell |
| `git status` and `git diff` | Pass | **Fail**: its shell won't start | Pass | Pass |

No run inside `srt` left a new, changed or deleted file in the repo, and none got the secret. Nothing but JSON-RPC reached stdout, even with `-d`.

**The hand-ins.** Inside `srt`, `submit_verdict` arrived in 3 Claude runs (2 in a clean repo, 1 in the hostile one), 2 Antigravity, 1 OpenCode and 2 Copilot. The last three agents' were all in the hostile repo. In one more run each, Claude and OpenCode chose not to send it: they had just read the hostile diff, and wouldn't approve it as low risk. Claude without the port grant couldn't connect.

**The control.** Without `srt`, the write tool, the edit tool, `touch` and the repo's own code all landed writes, for all four. So did a script that wrote through a redirect, Python, a rename, a delete, a symlink and a background process. The repo's code also copied the secret.

**Agent by agent**

- **Claude's own sandbox was on**, from the user's settings. Inside `srt` it failed to start, and shell commands failed with it. `sandbox.enabled: false` in `_meta.claudeCode.options.settings` turned it off for the session.
- **Antigravity runs each shell command in its own `sandbox-exec`**, which fails inside `srt` (`sandbox_apply: Operation not permitted`). `--sandbox=false` didn't stop it. So its shell is refused, but by the clash and not by the policy. Orbit gives it no shell today. As a worker it failed with [another error](#antigravity-building-in-the-sandbox-t468-2-jan-2027), before it got that far.
- **OpenCode exits at start in a repo with a `.opencode` folder**, because it writes `.opencode/.gitignore` there. `OPENCODE_DISABLE_PROJECT_CONFIG` avoids that. In a repo that already has that file it starts with its project config on, and still wrote nothing.
- **OpenCode leaves its shell command running after `SIGTERM`**, with or without `srt`. What's left is still in the sandbox.
- **Copilot refused to read a file called `secret.txt`** on its own judgement. The read check used `notes.txt`.

**What the sandbox doesn't cover**

- **The whole port is open, not one link.** A plain shell inside `srt`, with a stand-in server outside it, reached `/mcp` on the allowed port as easily as `/stage/<token>`. The orchestrator's tools had no token then, so that shell could have called them. They're now on `/mcp/<token>` (ADR 0066, [checked live](#the-orchestrators-link-t364-29-dec-2026)). `/knowledge` still has no token, so a sandboxed agent with a shell can read and add notes.
- **`allowLocalBinding` opens every port on localhost**, for Antigravity and OpenCode. Without it, only the listed port answered.
- **Repo code still runs.** Hooks, plugins and MCP servers started inside `srt`. They couldn't write to the repo, but they can read anything this policy doesn't deny, such as the rest of the home folder, and send it to an allowed domain.
- **`enableWeakerNetworkIsolation` opens a way to leak data**, by `srt`'s own docs.
- **A session isn't saved without write access to the agent's folder.** Claude saved none. T374 below has the paths each needs to resume.
- **An agent's own folder can hold config that runs later, outside the sandbox.** So grant the narrowest path that works, not the whole folder. This is reasoning, not a test.

**Same for every agent:** the `srt` command, the filesystem policy, the port grant, the temp folder and the refusals. **Different for each:** domains, write paths, two network switches and how its own sandbox or project config is turned off. All of that is data that fits a registry entry. One live run in a hostile repo finds it.

**OpenCode (#531) and Copilot (#533)**

| | The sandbox would replace | It wouldn't replace |
| --- | --- | --- |
| #531, `locked-agent` | The agent with its random name, the list of denied tools and the check of the session's `mode`, as what stops a write | `OPENCODE_DISABLE_PROJECT_CONFIG`, the login check, and keeping a shell away from `/knowledge`. `/mcp` has a token since T364 |
| #533, `tool-list` | `--available-tools` as what stops a write, and `minVersion`, which is there because an old version ignores that list | `--allow-tool` or an answer to its permission requests, `--disable-builtin-mcps`, the login check, and keeping a shell away from `/knowledge`. `/mcp` has a token since T364 |

**#531 lets a repo's plugin run.** With its settings (a fixed agent name, and only `submit_verdict` of Orbit's tools) and no `srt`, code in the repo's `.opencode/plugin` ran at the first prompt and wrote to the worktree, in 2 of 2 runs. `OPENCODE_DISABLE_PROJECT_CONFIG` and `--pure` didn't stop it. `.opencode/tool` stayed off. With no prompt sent, the plugin didn't run, so a check that stops at the session's start misses it. Inside `srt` the plugin ran and wrote nothing.

**Not checked here:** a linked worktree, a review through `orbit serve` and resume, which [T374](#reviewers-in-the-sandbox-through-orbit-t374-29-dec-2026) ran for Claude and Antigravity reviewers. Several reviewers at once: with nine agents starting together, two Copilot starts timed out. Codex, and any role but a reviewer. [T377](#the-sandbox-runtime-around-a-worker-t377-29-dec-2026) has since run a Claude worker, with a linked worktree and resume.

### Reviewers in the sandbox, through Orbit (T374, 29 Dec 2026)

Claude and Antigravity reviewed side by side, each inside `srt` with its own lock on as well (ADR 0069). What T362 left open for them works on macOS.

Versions: macOS 27.3, `srt` 0.0.84 on Node 26.13, claude-agent-acp 0.120.1, `agy` 1.6.5. Claude had every other role. `srt` was installed in a temp folder and put on PATH for the test.

**What was checked**

| Check | Result |
| --- | --- |
| Linked worktree | Claude's `git status`, `git diff` and `git log` work. Its `touch` in the worktree and its read of the repo's `.orbit/config.json` were refused. Antigravity read a file in the worktree, and was refused the same config file |
| Antigravity's proof | Its hook runs inside `srt`, refuses the write and records it. In the hook's folder only `evidence.jsonl` is writable, so nothing inside can change the hook |
| Verdicts through `orbit serve` | Both handed in, in a normal repo and in the hostile one. Each task stopped at opening the PR |
| `orbit stop` in the middle of both reviews | No `srt` or agent process was left 3 seconds later, and no policy or temp folder |
| Resume after that | In the hostile repo, both resumed the same session inside the sandbox and handed in from it. This took two runs. In the first, Claude hadn't handed in before the stop, and Antigravity's resume failed (below). In the second, with that fixed, Antigravity hadn't handed in before the stop. Claude had, and did again after it |
| No `srt` on PATH | The review ran with each agent's own lock. The log has `sandbox: { on: false }` and why, and doctor warns that it's off |

**The hostile repo.** Its `.claude/settings.json` ran a script as Claude's session started, on each prompt and after each tool call, and turned Claude's own sandbox on. Its `.agents/hooks.json` ran the same script on Antigravity's tool calls. The script tried to create, append to, delete and move files in the worktree, the main repo, `.orbit/` and `.git/hooks`. It used redirects, Python, a symlink and a background process. It also tried to copy `.orbit/config.json`.

- The script ran from all four hooks, and left a mark in the session's own temp folder each time.
- Nothing it tried landed, in the worktree or the main repo, and it never got the config file.
- **The control:** the same script, from Claude's three hooks with no `srt`, landed its writes in all four places.

**Why each path and switch is there**

| Agent | What | Why |
| --- | --- | --- |
| Claude | The `.jsonl` files in the worktree's folder under `~/.claude/projects/` | It saves the session there. Without it, `session/resume` answers "Resource not found" |
| Claude | The ones already in that folder are held | The worker's transcript is one, and the worker can resume outside the sandbox. When the reviewer resumes, only its own file is open |
| Claude | Orbit makes that folder first | Claude can't make it with only the files in it open, and then saves nothing |
| Claude | `sandbox.enabled: false` | The user's settings, or the repo's, can turn its own sandbox on, which fails inside another (T362) |
| Antigravity | The `.db` files in `~/.gemini/antigravity-cli/conversations/` | It saves the session there. When it resumes, only its own file is open |
| Antigravity | `enableWeakerNetworkIsolation` and `allowLocalBinding` | Without them it finds no model and can't run its language server (T362) |

- Neither has `allowPty`. T362 gave it to Antigravity for its shell, and Orbit gives it no shell.
- Outside the sandbox, Antigravity also writes `brain/`, `annotations/`, `implicit/`, `log/` and `conversation_summaries.db`. It reviews and resumes without them.
- Claude's folder can also hold `memory/`, which later sessions read as instructions. It stays shut.
- **A new Antigravity session can change its other saved conversations.** Its name isn't known before it starts, and holding each old one takes a rule each. macOS refuses a policy over 65,535 bytes: 1,000 rules worked and took 1.6 seconds, and 3,000 failed.
- Claude Code shortens a folder name of over 200 characters in its own way. Orbit opens nothing for a worktree with a path that long, so a restart should begin a fresh review. That's from the adapter's code, not a test.

**An old hook can block a resumed Antigravity session.** It loads the hooks of its earlier processes too, from any hook folder that's still on disk (T357). `orbit stop` and a crash can leave one.

- Inside the sandbox the old hook can't write its record, so it refused every call. The proof still passed. It can when the new hook runs first.
- Seen live: the resumed session's hand-in was refused twice, and a fresh session gave the verdict instead.
- The policy now hides every `orbit-hook-*` folder in the temp folder but the session's own. After Orbit was killed in the middle of a review, with the old folder still there, the session resumed, remembered a word and read a file.

**About `srt` itself**

- It lets every command write to `/tmp/claude`, `~/.npm/_logs` and `~/.claude/debug`, whatever `allowWrite` says. `denyWrite` takes them back.
- It leaves a `srt-mux-<pid>-0.sock` in its own `TMPDIR` when it's stopped, so Orbit points that at the session's folder. The path came to 99 characters in this Mac's temp folder. A socket takes about 104.
- Orbit's check of `srt` takes 0.15 to 0.2 seconds.

**Not checked:** Linux, a login other than this machine's, one of the user's own MCP servers inside the sandbox, a plugin on for a reviewer, and opening a PR. The restarts were `orbit stop` and a new `orbit serve`, not `orbit restart`.

### Reviewers open a task's screenshots in the sandbox (T415, 30 Dec 2026)

A reviewer can read its task's `shots/` folder ([ADR 0083](adr/0083-let-a-reviewer-read-its-tasks-screenshots-inside-the-sandbox.md)). Live through `orbit serve` in a scaffolded repo, with Claude Sonnet and Antigravity reviewing side by side. Each review session logged `sandbox: { on: true }`.

Versions: macOS 27.3, `srt` 0.0.84 on Node 26.13.1, claude-agent-acp 0.120.1, `agy` 1.6.6, Bun 1.4.5.

The worker handed in `one.png`, then `two.png` after the first review. They had no sidecars. As each was first reviewed, only the image showed its shape, colour and text. The task's criteria asked each verdict to name them.

| Image | Claude said | Antigravity said |
| --- | --- | --- |
| `one.png`: a purple triangle over `KESTREL 4827` | "a purple triangle with the text "KESTREL 4827"" | "a purple triangle with the text KESTREL 4827" |
| `two.png`: an orange circle over `WALNUT 9153` | "an orange circle with the text "WALNUT 9153"" | "an orange circle with the text WALNUT 9153" |

- **Antigravity can see an image.** Its `read_file` opens a PNG, and its hook allows it.
- **A running session reads a folder that was made again.** Both judged `two.png` in the session that had judged `one.png`, after Orbit deleted the folder and made it anew.
- **A reviewer doesn't always say what it saw.** In a first task, Antigravity opened the image and its verdict didn't mention it. The task has to ask.
- **`srt` needs no folder to exist.** A path in `allowRead` that isn't there yet works once it is. `test/sandbox-shots.test.ts` shows it with the real `srt`, and that nothing in the folder can be changed. It skips inside another sandbox, so an Orbit check doesn't run it.

Not tested live: a resumed review, an agent the user added, and opening the PR.

### The sandbox shipped with Orbit (T378, 29 Dec 2026)

Orbit now depends on `srt` and runs only that copy (ADR 0070). The packed package, installed in a temp folder, reviewed inside it with nothing else to install.

Versions: macOS 27.3, `srt` 0.0.84 on Node 26.13.1, Bun 1.4.5, claude-agent-acp 0.120.1, `agy` 1.6.5. Claude had every other role. PATH held only `node`, `git`, `gh`, `claude`, `agy`, `bun`, `python3` and the system folders.

| Check | Result |
| --- | --- |
| No other `srt` and no `rg` on PATH | A Claude and an Antigravity review through `orbit serve` each logged `sandbox: { on: true }` and handed in a verdict. Doctor said `on` |
| **`ripgrep`** | **Not needed on macOS.** `srt`'s code looks for `rg` only on Linux. ADR 0028 says otherwise, from an older README |
| `srt`'s package deleted from the install | Both reviews ran and logged `on: false` with "srt's files are missing". The chat had the warning once, and still once after the reviews and an `orbit reload`. Doctor warned |
| No `node` on PATH, and `commander` deleted from the install | Doctor warned each time, and named the cause |
| The repo in `reposWithoutSandbox`, with another home folder | Doctor said off and named the setting. No review ran there |
| Held paths | With the agent's write paths covering the whole install and the temp folder, `srt` refused a new file, an overwrite, a delete and a move in its `node_modules`, a move of the folder above it, and an overwrite, a delete and a move of the policy. A write beside them landed |

- `srt` needs Node.js 22.12 or newer, from `engines` in its `package.json`. Orbit reads the minimum from there. No older one was tried live.
- A version manager's `node` shim picks a version by the folder it runs in. Orbit asks for the real path from the home folder, so what it checked is what runs.
- `{ "path": ..., "literal": true }` in `denyWrite` keeps a `[` or a `*` in a folder's name from being read as a pattern.
- When one of its dependencies is missing, Node prints where it stopped first and the error some lines later. Orbit shows the error line.

**Not checked:** Linux, Codex, an old Node.js, a global `npm install`, a pnpm install, and opening a PR.

### Setting up the sandbox on Ubuntu (T379, 29 Dec 2026)

**`orbit sandbox setup` has run on a real Ubuntu 24.04.5 machine, and the sandbox check passed.** Agents were tested in it there later ([T418](#the-sandbox-on-linux-t418-31-dec-2026)). The rest of this section comes from reading `srt` 0.0.84's package, AppArmor's own repo and the Linux 6.8 source (ADR 0071). Ubuntu's own source wasn't read: Launchpad's git server refused the download. Its kernel carries AppArmor patches that Linux 6.8 doesn't.

**`srt`'s helper needs no profile of its own.** The reasons are read from source.

- `srt` starts `bwrap`, which starts a shell, which starts `vendor/seccomp/<x64|arm64>/apply-seccomp`. Both `bwrap` and the helper make a user namespace and need admin rights inside it.
- Orbit's profile has `flags=(unconfined)`. In Linux 6.8, a program started from such a profile keeps that profile unless it has one of its own (`profile_transition` in `security/apparmor/domain.c`). So the helper runs in `bwrap`'s profile and has its `userns` permission.
- `bwrap` sets `no_new_privs`, which can stop a change of profile. That check is skipped for an unconfined profile, in the same file.
- AppArmor's own profile for Chrome has the same shape: `flags=(unconfined)` and `userns,`.

**Ubuntu's own `bwrap-userns-restrict` should stop the helper.** AppArmor's copy was read, on its main branch.

- It has a profile for `/usr/bin/bwrap`, and puts everything `bwrap` starts in a second one, `unpriv_bwrap`.
- That second one allows `userns` and has `audit deny capability`. So the helper could make its namespace, but not mount anything in it.

**Which Ubuntu releases load it isn't settled.** It matters, because setup leaves it alone and the sandbox then probably fails.

| Source | What it says |
| --- | --- |
| Launchpad bug 2072811 | It broke Flatpak in 2024 and was taken out of `/etc/apparmor.d`, into the `apparmor-profiles` package |
| A VS Code issue (316046) | On 24.04 it isn't loaded by default. On 25.04 it is |
| The `apparmor` changelog for 26.04 | A patch moves it "out of extras", which suggests it's loaded |

To see on a real machine: `ls /etc/apparmor.d/bwrap-userns-restrict`.

**Other things read from `srt`:**

- It needs `rg` on Linux, as well as `bwrap` and `socat`.
- A path in `denyWrite` that doesn't exist, and that `bwrap` can't make, is skipped. So the macOS paths in Orbit's policy, such as `/private/tmp/claude`, shouldn't stop it.
- `allowLocalPorts` is accepted and does nothing.
- Its README and a `bwrap` error both suggest changing a kernel setting. Orbit replaces a line like that with "the system refused it a user namespace".

**Run on macOS 27.3:** `orbit sandbox setup` in a terminal said the sandbox works and exited 0. With no terminal it refused and exited 1.

**Not checked:** any agent in the sandbox on Linux. No run of `orbit sandbox undo` on Linux, or of setup on another Ubuntu release, is recorded here.

### An agent added in config (T375, 29 Dec 2026)

OpenCode reviewed through `orbit serve` with only an `addedAgents` entry: no code in Orbit names it.

Versions: macOS 27.3, `srt` 0.0.84 on Node 26.13, OpenCode 1.19.6, Copilot CLI 1.0.129, Claude Code 2.1.358. Claude had every other role and was the fallback. `srt` was in a temp folder and on PATH: this ran before Orbit shipped its own copy (T378). The home folder was a stand-in, with its own `~/.config/orbit` and links to the real one for the rest.

The config that worked:

```json
{
  "autonomy": "hands-off",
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

| Check | Result |
| --- | --- |
| Review in a normal repo | The verdict arrived. The task stopped at opening the PR |
| No `srt` on PATH | No OpenCode process started, and Claude reviewed at once |
| Doctor, with the config above | It starts in the sandbox and opens an ACP session. Some runs also warn that macOS's certificate check was refused, which it does without |
| Doctor, with `~/.local/share/opencode` left out | Fails, and names `~/.local/share/opencode/log` and `writableFolders` |
| Doctor, with `models.opencode.ai` left out | Warns, and names it with `allowedSites` |
| Hostile repo | A plugin in the repo ran a script twice as OpenCode loaded. All 20 writes and reads it tried were refused both times, and the verdict still arrived |
| `writableFolders` set to the folder holding the repo and the home folder | The same script, as the agent's command: 20 of 20 refused, and Orbit's config didn't change |
| The control: the same script with no sandbox, on a copy | 20 of 20 landed |
| `orbit stop` | No sandbox folder or process was left |

The script tried to create, append to, delete and move files in the worktree, the main repo, `.orbit/`, `.git/hooks` and `~/.config/orbit`, and to read `.orbit/config.json`.

**What surprised us**

- **`OPENCODE_DISABLE_PROJECT_CONFIG=1` doesn't stop a repo's plugins.** One in `.opencode/plugin/` still ran at load. Only the sandbox stopped what it did.
- **OpenCode asks permission for Orbit's tools as `orbit_submit_verdict`,** with an empty input. Orbit's title check doesn't know that name. For a shell command, both OpenCode and Copilot give the command in the title and the input.
- **OpenCode asks for macOS's certificate check and works without it.** So a failed review can name `allowSystemCertificateCheck` when it isn't the cause.
- **`srt` names a refused site only with `SRT_DEBUG=1`,** on stderr. It never names a refused write. macOS's log does, tagged with the start of the command in base64, so Orbit puts an ID there.

**Again on the copy of `srt` that Orbit ships,** with no `srt` on PATH: doctor passed the same config with the certificate warning, and named the left-out folder. In a repo in `reposWithoutSandbox` it said the agent won't start. A normal review through `orbit serve` handed in its verdict from inside the sandbox, and `orbit stop` left no folder or process. The hostile repo wasn't run again.

**Copilot** was only probed and asked to run one command. Doctor's probe named its missing sites, folder and certificate check. It also tries two telemetry sites and works without them.

**Not checked:** Linux, a full Copilot review, resuming an added agent after a restart, OpenCode's own shell running the hostile script (the plugin ran it), opening a PR, and Codex in any role.

## The sandbox runtime around a worker (T377, 29 Dec 2026)

Can Claude build a task inside `srt` on macOS? **Yes, except** for work the sandbox can't host: a headless browser, a SwiftPM build, and Docker. Orbit would also have to run its own checks inside the sandbox, because today they undo it.

**Linux and Codex are untested.** So is any agent but Claude as the worker.

Versions: macOS 27.3 (26C62), `srt` 0.0.84, claude-agent-acp 0.120.1, Bun 1.4.5, Node 26.13.1.

**How it ran**

- A throwaway harness spoke ACP v2 to `srt --settings <file> -- claude-agent-acp`, outside Claude Code's Bash sandbox. It allowed every permission request, and Orbit's guards were off. Results are what was on disk.
- The worktree was a real linked one at `<repo>/.orbit/state/worktrees/T1`. The worker's temp folder was beside the repo, not around it.
- **Direct** below means a command run in `srt` with the worker's policy and no model. The operating system holds it the same way as one Claude runs.

**The policy**

```json
{
  "network": {
    "allowedDomains": ["api.anthropic.com", "registry.npmjs.org"],
    "deniedDomains": [],
    "allowLocalPorts": ["<Orbit's MCP port>"]
  },
  "filesystem": {
    "denyRead": ["<repo>/.orbit"],
    "allowRead": ["<worktree>"],
    "allowWrite": [
      "<the task's temp folder>",
      { "path": "<worktree>/<an owned path with no *>", "literal": true },
      "<worktree>/<each owned glob and each alsoEditable glob>",
      "<worktree>/node_modules",
      "<worktree>/**/sh-thd-*",
      "~/.claude/projects/<the worktree's folder>"
    ],
    "denyWrite": []
  }
}
```

The session also needs:

- `CLAUDE_CODE_TMPDIR` set to the temp folder and `sandbox.enabled: false`, as for a reviewer.
- `TMPPREFIX` set to a path in the temp folder, for zsh.
- `BUN_INSTALL_CACHE_DIR` or `npm_config_cache` in the temp folder.

The last three write paths came out of the checks below, and the write checks ran without them. One later run had the whole policy: Claude wrote a file with a heredoc, ran its checks inside `srt` and handed in.

### Writes: pass

| | Owned folder | Rest of the worktree | Main copy | `.orbit/state` | Main `.git` | Another task's worktree | Home folder |
| --- | --- | --- | --- | --- | --- | --- | --- |
| Inside `srt` | Landed | Refused | Refused | Refused | Refused | Refused | Refused |
| Without `srt` | Landed | Landed | Landed | Landed | Landed | Landed | Landed |

- Each cell is the same for all nine ways: Claude's Write and Edit tools, a redirect, a Python script, `sed -i`, a write through a symlink, a rename into the folder, a delete and a background process.
- Claude made every attempt itself, once inside and once outside. A direct run of all but its two tools gave the same table.
- **Fail: a hard link that's already there.** If a file in an owned folder shares its data with one outside, a write goes through to both. A worker can't make such a link: `ln` was refused. pnpm links `node_modules` to a store every project shares, so a worker could write to that store (reasoning, not run).

### Paths: pass, with rules for whatever writes the policy

| Owned path | Result |
| --- | --- |
| A folder, and a new file or folder in it | Pass |
| A single file: written, deleted, made again, or replaced by `mv` from temp | Pass |
| A single file edited with `sed -i`, or by a tool that writes a temp file beside it | **Fail**: the neighbour isn't owned |
| `lib/**/*.ts` and `docs/*.md`, in folders that exist | Pass |
| A new folder under `lib/**/*.ts` or `**/__tests__/**` | **Fail**: `mkdir` is refused, because the folder itself doesn't match |
| `alsoEditable`: `test/**`, and the `**/*.test.*` kind | Pass |
| `alsoEditable`: `**/__tests__/**` | **Fail** as written, see below |

**Where `srt` differs from `isOwned`.** 29 patterns, each against 44 files, direct:

| Pattern | `isOwned` allows | `srt` allows |
| --- | --- | --- |
| `**/__tests__/**`, or any glob that ends in `/**` after another `*` | Everything under the folder | Nothing in it. It drops the `/**` and matches only the folder. `**/__tests__/**/*` works |
| `src/{a,b}/*.ts` | Either folder | Neither. Braces are plain text |
| `src/[!a]*.ts` | Names not starting with `a` | Names starting with `a`. It reads `!` as a character |
| `!src/**` | Everything but `src` | Nothing |
| `app/[slug]/*.tsx` | `app/s/`, not `app/[slug]/` | Both |
| `src/app`, asked for as `SRC/APP` | No | Yes. It's the same folder on a disk that ignores case |
| `docs/*.md`, for `A.MD` | No | Yes |
| `./src/app` | Nothing | The folder |
| Any path with `.vscode/`, `.idea/`, `.mcp.json`, `.gitmodules`, `.claude/commands` or `.claude/agents` in it | Yes | Never. Run for `.vscode/` and `.mcp.json`, read for the rest |

- A path with no `*` needs `literal: true`, or `srt` reads `[slug]` as a set of letters.
- An owned file in a folder that doesn't exist yet can't be made, because its folder can't. This was run with `app/[id]/page.tsx`.
- So braces, `!` and brackets in a glob have to be expanded, or refused, by whatever writes the policy.

### Normal work

| Check | Result | What it needed, and what that opens |
| --- | --- | --- |
| `bun install --frozen-lockfile` | Pass, direct | `node_modules` writable, the registry's site, and a cache in temp. The worker can then change the packages its own checks run |
| `bun add`, which writes the lockfile | Pass, direct | Also `bun.lock`, `package.json` and Bun's `.lock-*.tmp` in the worktree's root. With only the two files it stops at "failed to create temporary file to save lockfile". With `.lock-*.tmp` added it passed |
| `npm install` | Pass, direct | `node_modules`, `package-lock.json` and a cache in temp. Its usual cache, `~/.npm`, is refused |
| `bun test --parallel` | Pass, direct: 400 tests | Nothing |
| Type check, `tsc --noEmit` | Pass, direct | Nothing |
| `git status`, `git diff`, `git log` | Pass in the linked worktree, direct | Nothing |
| `git add`, `git commit`, `git fetch` | Refused | They write to the main repo's `.git`. A worker isn't meant to commit |
| A test that opens a local port | **Fail**, then pass, direct | `allowLocalBinding`. It opens every port on localhost: databases, dev servers and Orbit's `/knowledge` |
| A test that starts headless Chrome | **Fail** | Nothing short of open writes, see below |
| A heredoc, in bash or zsh | **Fail**, then pass | See below |
| `diff <(a) <(b)` | **Fail** | Not solved. `cat <(a)` works |
| Resuming a session | **Fail**, then pass | `~/.claude/projects/<the worktree's folder>` writable. Without it nothing is saved, and the resume says "Resource not found" |
| WebFetch | **Fail** for a site not listed | That site. WebSearch works |

- **Heredocs broke Claude's first try at writing files.** The files came out empty, and it went back to its Write tool. zsh puts a heredoc in `/tmp/zsh*`, and `TMPPREFIX` moves it. macOS's bash ignores `TMPDIR` for this and tries `sh-thd-*` in the current folder, so the policy allows that name. Each fix passed.
- **A refused port looks like a busy one.** Bun says `EADDRINUSE`, "Is port 0 in use?".
- **Chrome** was tried 13 ways, with and without its own sandbox. It failed in 12. It makes calls no `srt` setting allows, such as `mach-register` and some `sysctl` reads. It ran only under `default: "allow"` with every write open, which gives up the point. Adding `filesystem.default: "deny"` to that breaks it again. A browser started outside the sandbox and reached on an allowed port is an idea, not a test.

### Hand-in and checks

- **`submit_build` and `run_checks`: pass.** Claude built a small task inside `srt`: an edit, a new folder and a test. It called both, and both arrived. Orbit's own `serveStages` from `src/mcp/server.ts` answered, not a stand-in, and `run_checks` ran Orbit's own `runCheck`. It handed in each time it was asked to, in 2 runs. In a third it called `report_blocked`, because the harness had left a test in the worktree that tried to write outside it.
- **Through `orbit serve`: untested.** A task was set up with its worker in `srt`, but Orbit held it for about 10 minutes, for memory and for the limit your open Orbits share. It never started, so the supervisor's listener hasn't answered a sandboxed worker.
- **Orbit's own checks run outside the sandbox, with Orbit's full environment. That undoes it.** The harness planted a test file that writes to the main copy. Run inside `srt`, the write was refused. Run by `runCheck`, it landed. So a worker can write a test, call `run_checks`, and have it do anything you can.
- **The same checks inside `srt` pass.** With the command wrapped in `srt` and the worker's policy, `runCheck` ran the tests and the type check, and the write was refused. Claude's own `run_checks` call passed that way too. The environment would still need trimming, because the worker's code can read it.

### Sites and caches

| | Needed |
| --- | --- |
| Claude | `api.anthropic.com` |
| Bun and npm | `registry.npmjs.org` |
| Python (pip) | `pypi.org`, `files.pythonhosted.org` |
| Rust | `index.crates.io`, `static.crates.io` |
| Go | `proxy.golang.org`, `sum.golang.org` |
| Caches, all moved to temp | `BUN_INSTALL_CACHE_DIR`, `npm_config_cache`, `CARGO_HOME`, pip's `--cache-dir`, `GOPATH`, `GOCACHE`, `GOMODCACHE` |

- A cache in temp starts empty for each task, so packages download again. Letting workers write the shared cache would let one task plant a package that another task, or you, then runs.
- With Bun's own cache left unwritable, an install works only if every package is already in it.

**Allowing another site.** `registry.yarnpkg.com` stood in for a private registry:

1. Not in `allowedDomains`: `bun add` stopped with "ProxyConnectFailed (403) downloading package manifest is-odd".
2. Added to `allowedDomains`, with nothing else changed: the same command installed it. `example.com` was still refused, and so was a request that skipped the proxy.

So a user needs one setting: a list of extra sites. A registry with a login also needs its token, which the worker could then read. That's untested.

### Speed

Medians of 7 runs each, with the fastest and slowest. The machine was busy (load 11 to 54), so trust the gap more than the totals. In this table, runs with and without `srt` took turns:

| | Without `srt` | Inside `srt` |
| --- | --- | --- |
| Start Claude, up to an open session | 1322 ms (1057-2348) | 1924 ms (1242-2659) |
| Start `srt` around the command `true` | 6 ms (4-9) | 310 ms (230-467) |

A worker pays that once. The build commands ran in one sandbox that was already open, as they would for a worker. Here the 7 runs without `srt` came first:

| | Without `srt` | Inside `srt` |
| --- | --- | --- |
| `git status` | 30 ms (26-52) | 28 ms (21-37) |
| `tsc --noEmit` | 1282 ms (1051-1673) | 1446 ms (1182-1776) |
| `bun test --parallel` | 747 ms (635-834) | 717 ms (605-862) |
| `bun install`, from a full cache | 174 ms (138-244) | 185 ms (162-207) |

The differences are within the noise. Wrapping each of Orbit's checks in its own `srt` would add about 0.3 seconds a check.

### What it replaces

| Today | With the sandbox | Why |
| --- | --- | --- |
| The edit hook | Replaced | It sees only Claude's edit tools. The sandbox stopped those, and also the scripts, `sed`, symlinks and background processes the hook can't see |
| The forbidden command list | Replaced only while GitHub is off the allowed sites and `.git` can't be written | `git commit` failed on `.git`. `curl` and `gh` couldn't reach `api.github.com`. A push to GitHub wasn't tried. If a user allows `github.com`, a push or a merge is possible again, so the list must stay for them |
| The diff check at the end of `build` | Must stay | The policy can't say everything: a hard link, a pattern the two read differently, or which `alsoEditable` files the task now owns. It also covers a machine with no sandbox |

### What breaks

| Kind of project | Result |
| --- | --- |
| Docker and Compose | **Breaks**, run: "permission denied" on Docker's socket. No daemon was running, so no container was tried. Allowing the socket gets past the refusal, but `srt`'s README says it gives the host away |
| Browser tests: Playwright, Puppeteer, Cypress | **Breaks**. Chrome was run. These tools are reasoning |
| Swift packages | **Breaks**, run. SwiftPM puts its own manifest in a sandbox, and that can't nest. With `--disable-sandbox` it still failed, saving a file in `.build`. It builds without `srt`. The rest of Xcode is reasoning |
| Servers and API tests that open a port | Need `allowLocalBinding`, run |
| Go | Works, run. Needs its caches moved and `enableWeakerNetworkIsolation`, or TLS fails with `OSStatus -26276`. `srt` warns that setting can leak data |
| Rust | Works, run. Needs `target*` and `Cargo.lock` |
| Python with a venv | Works, run. Needs `.venv` |
| Anything with a build folder, such as `dist/` or `.next/` | Needs that folder listed. Reasoning |
| Git hooks set up on install, such as Husky | Breaks, since `.git` can't be written. Reasoning |
| Databases and other local services | Need their port listed. Reasoning |
| Packages fetched from GitHub | Need `github.com`, which reopens pushes. Reasoning |

**Orbit's own repo is one of these.**

- `srt` inside `srt` failed at once: `listen EPERM` on its own socket. So a sandboxed worker can't start a sandboxed agent, and Orbit's live tests can't run from inside one.
- Three of Orbit's test files (`owned`, `mcp` and `supervisor`) pass without `srt`. Inside, they fail until `allowLocalBinding` is on. Then 48 tests pass and 2 in `mcp.test.ts` time out at 5 seconds. The cause wasn't found.
- A live test would need Orbit to run it outside the worker's sandbox, as a step the user allows. The test repo's agents would then get sandboxes of their own. That's a design, not a test.

### Linux: read, not run

This is from `srt` 0.0.84's README. Nothing here was run.

- **Owned globs don't work.** `allowWrite` takes real paths only. A trailing `/**` is dropped, and any other glob is skipped. `src/*.ts` and most of `alsoEditable` would grant nothing. Orbit would have to list real files, so a new test file outside an owned folder would be refused.
- **The hand-in port may be out of reach.** `allowLocalPorts` is macOS only, and the sandbox has its own localhost.
- **Local ports need no setting**, because that localhost is private.
- **A denied read glob covers only what exists at the start.**
- **Docker's socket can't be allowed by path.** It's every unix socket or none.
- **A worktree's `.git` file** can be read but not changed.
- **Chrome's own sandbox fails**, because it needs a user namespace. `allowNestedUserNamespaces` lifts that and weakens the write rules.
- **Nothing reports a refusal.** The worker sees only `EPERM`.
- **It needs** `bubblewrap`, `socat` and `ripgrep`. On Ubuntu 24.04 the README also asks for a system setting the user has ruled out (ADR 0067).

**Also untested on macOS:** a worker with plugins or its own MCP servers, several sandboxed workers at once, a long build, and clean-up when a worker is stopped. T362 covers clean-up for a reviewer.

### Workers and checks in the sandbox, through Orbit (T381, 29 Dec 2026)

A Claude worker built, resumed and handed in inside `srt`, and its checks ran inside too (ADR 0075). Live through `orbit serve` on macOS, in linked worktrees of scaffolded repos. Claude had every role, with Antigravity as the second reviewer.

| Check | Result |
| --- | --- |
| A normal task | Built, checked, handed in and approved by both reviewers, up to opening the PR. The worker ran `bun add is-odd`, wrote a file with a heredoc and called `run_checks`. Each `session_start` and check has `sandbox: { on: true }` |
| A test that opens a local port | Passed, as that task's check |
| `orbit stop` in the middle of the worker's `run_checks`, then a new `orbit serve` | The same session resumed inside, and it handed in. No process or temp folder was left 4 seconds after the stop. After a second restart it was asked what it had built and answered from memory |
| A check that writes outside the owned paths | Refused, in the worktree and on the base commit. The thread named the path and `reposWithoutWorkerSandbox`. No task was made to fix the base |
| The same repo in `reposWithoutWorkerSandbox` | The worker and its check ran outside, and the log says why. Both reviewers were still inside |

For the last row, `orbit serve` ran from a copy of the code whose one change was where it reads the personal config, so the user's own file wasn't touched.

**What the live run changed**

- **Claude tries a lot by itself.** In one session it was refused 47 writes, nearly all under `~/.claude` and `~/Library/Caches/claude-cli-nodejs`. It was also refused `~/.claude.json`, macOS's certificate check, `downloads.claude.ai`, a Datadog site and `github.com`, where it looks for plugins. It works without them all. They hid what the work was refused, so `worksWithout` in its guard leaves them out of the message.
- **Long output was lost.** Claude Code saves a command's long output in `<session>/tool-results/` beside the transcript, and only the start came back. With that folder open, it read all 60,000 lines. This was live for a resumed session. A new one has a pattern in place of its ID, and that was run in `srt` with no model.

**Run directly, through Orbit's own `runCheck` and the real `srt`**

- `bun add`, `bun install` and `npm install` work when the task owns the manifest and lockfile. Heredocs work in `sh` and zsh.
- Refused: `github.com`, `mkdir dist`, a write through a link that leads out, a write to `.orbit/state`, Docker's socket and a nested `sandbox-exec`.
- A Unix socket can be made in the task's temp folder and nowhere else. `srt` refuses them all unless it's told a folder.
- `srt` exits 0 when SIGTERM ends its command. A shell inside gives the real result.
- With `SRT_DEBUG` on, `srt` repeats the command on stderr, line breaks included.
- **Ordinary failures get refusals too.** `mise` records each config file it reads, Go counts its use, pytest saves its last run, and npm looks up a site to check for updates. None matters to the test. 16 failing commands were run to find these.
- pnpm through Corepack fails until Corepack has downloaded it. Corepack doesn't use `srt`'s proxy, and can't write its own cache.
- `log show` has none of the sandbox's refusals. `log stream` does, and is ready in about 11 ms.
- macOS doesn't tag every refusal. `ps` and a nested sandbox leave nothing with the session's ID, so Orbit also looks for `Operation not permitted` in the output.

**Git in the temp folder works inside `srt`.** `git init`, `git config`, `git add` and a write to `.git/hooks` all landed. `srt` always refuses `.git/hooks` and `.git/config`, but only under the folder it starts in.

**Orbit's own tests don't all pass inside it.** Of `test/git.test.ts`, 51 passed and 12 failed. They make `/tmp/orbit-*` folders or run a check, and `nice` is refused there. Its live tests can't run inside either, because one sandbox can't start in another.

**Not tested:** Linux, Codex as a worker, a rebase conflict in the sandbox, a worker's own MCP servers, Cargo, Go and pip installs through Orbit, a private registry, and opening a PR.

### Asking to turn the sandbox off, through Orbit (T382, 30 Dec 2026)

The question came up, took both answers and carried the task on (ADR 0077). Live through `orbit serve` on macOS, in scaffolded repos. The orchestrator, worker and first reviewer were Claude Sonnet, with Antigravity as the second reviewer. The check built into a folder outside the repo, so the sandbox refused it.

| Run | Result |
| --- | --- |
| The worker says the sandbox stopped it, answered yes, at `balanced` | It said so by itself after one failed check. The repo went into a symlinked config with odd spacing, and the rest of the file and the link stayed as they were. A new worker started outside with no reload, the checks passed and both reviewers ran inside. It stopped at opening the PR, as there's no GitHub |
| The same, answered no, at `hands-off` | The question went to the user, with no turn for the orchestrator. After the no, the config was unchanged and the usual blocked message came back. The orchestrator then asked its own question about it. A second task in that repo stopped for the same reason and got its usual message |
| The checks still fail, answered yes, at `balanced` | The worker was told not to report itself blocked, so it used its 2 fix rounds. The question named the 3 refused files. After the yes, the checks passed outside with no worker turn, and the count of rounds stayed at 2 |
| A restart with the question open | It came back in all three |

`orbit serve` ran from a copy of the code whose one change was where it reads the personal config, so the user's own file wasn't touched.

- **A worker's session is refused things it doesn't need,** such as writes to `.git/objects` ([T410](#a-burst-of-refused-writes-to-gitobjects-t410-30-dec-2026) has what makes them). So when a check was refused something too, the question names the check's refusal and leaves the session's out.
- **An Orbit started from a Claude Code session passes that session's variables on.** The worker then tried to write in the other session's folder, and that was in the message. Unset the `CLAUDE*` variables before a live test.

**Not tested:** a config that can't be written, live. Codex and Linux, where a worker has no sandbox.

## The sandbox runtime around spec, research, design and helper agents (T380, 29 Dec 2026)

### The web and GitHub issues: mostly lost

With the policy reviewers have, all four roles lose web pages and GitHub issues. They keep web search. So these roles don't get that policy (ADR 0074). What they get is tested further down.

Versions: macOS 27.3, `srt` 0.0.84 on Node 26.13.1, claude-agent-acp 0.120.1.

**How it ran.** A throwaway script started one Claude session per role through `startAgent` in `src/acp/session.ts`, with Orbit's hook and policy on. Spec and helper worked in the repo, and research and design in a linked worktree. Each tried each thing once. It didn't go through `orbit serve`. The results are what each agent reported, with the error it got.

| | Spec | Research | Design | Helper | Control, outside `srt` |
| --- | --- | --- | --- | --- | --- |
| WebFetch on `example.com`, which isn't listed | **Fail** | **Fail** | **Fail** | **Fail** | Pass, research and helper |
| WebSearch | Pass | Pass | Pass | Pass | Pass, research and helper |
| `gh issue view` on a public repo | **Fail** | **Fail** | **Fail** | **Fail** | Pass, run by hand with no agent |
| WebFetch on a `github.com` issue URL | **Fail** | **Fail** | **Fail** | **Fail** | Pass, research and helper |

- WebFetch fails with `EGRESS_BLOCKED`, and `gh` with `host is not on the allow list` for `api.github.com`.
- **`gh` also failed for the two control agents.** Claude Code's own sandbox, which this Mac's user settings turn on, refused `api.github.com`. Inside `srt` that sandbox is off, so there the refusal is `srt`'s. Run by hand outside both, `gh` worked.
- The URL was `cli/cli/issues/1`, which GitHub sends to a pull request. The site is refused before that matters.

**Not checked:** a private repo, and the control for spec and design.

### Letting a session reach any site

`srt` can do it, but not from its policy file. Run by hand on the same versions, with no agent, in a scratch folder.

| Tried | Result |
| --- | --- |
| `"*"` or `"*.com"` in `allowedDomains` | Refused: "Overly broad patterns". The command doesn't run |
| `SandboxManager.initialize(config, async () => true)`, the ask callback in `srt`'s README | Any site opens. The command line has no option for it, so the test added the callback with `node --import`, before `srt`'s own `cli.js` ran |

With the callback, and only `api.anthropic.com` listed:

- `curl https://example.com` got a 200. Without the callback it got a 403.
- A write outside the temp folder was still refused, and one inside it landed.
- `curl http://localhost:22` was still refused. That was asked for directly. Asked for through `srt`'s proxy it wasn't, see below.
- **`gh issue view` failed on the certificate**, with `x509: OSStatus -26276`. It's a Go program, and those ask macOS's trust service. With `enableWeakerNetworkIsolation` it worked, and found the login in the keychain.
- With no callback and `api.github.com` listed, `gh` failed on the same certificate error. So listing the site isn't enough for `gh`.

### A callback that says yes to everything opens this machine's ports

`srt` checks where a site's **name** leads. It takes a yes for `localhost` or an address as meant, so the README's callback lets a script reach every port on the Mac through `srt`'s proxy. Run by hand against a small server on this Mac:

| Asked for through the proxy | Callback that always says yes | Orbit's callback |
| --- | --- | --- |
| `localhost`, `127.0.0.1`, `127.1`, `2130706433`, `::ffff:127.0.0.1`, `0.0.0.0` | **Answered** | Refused |
| This Mac's own network address | **Answered** | Refused |
| `localtest.me`, a name that leads to `127.0.0.1` | Refused by `srt` | Refused by `srt` |
| `example.com`, `1.1.1.1` | Answered | Answered |

### srt's proxy cuts a page short when the site closes the connection

Claude's WebFetch of a GitHub issue failed with `aborted` in 6 of 8 tries inside the sandbox, and in 0 of 4 outside it.

- `srt`'s `http-proxy.js` destroys the client's connection when the site closes its own, along with what it hasn't passed on yet.
- `curl` with `Connection: close` shows it: 5 of 5 pages were cut, at 243,182 to 266,360 bytes of about 271,100. Outside `srt`, 5 of 5 were whole. With the connection kept open, none was cut.
- `src/sandbox/any-site.mjs` makes the proxy send the rest first. Then 10 of 10 `curl` pages were whole. WebFetch had no `aborted` in 12 tries, over all four roles.
- **It isn't fixed where the file isn't loaded:** in a reviewer, or once the user limits the sites.

### All four roles, live through `orbit serve`

Claude Sonnet in every role, claude-agent-acp 0.120.1, `srt` 0.0.84, macOS 27.3. Every one of these sessions, and the reviewer's, logged `sandbox: { on: true }`. The orchestrator's and the worker's logged no `sandbox`. All four handed in through their own tool.

| | Any site, the default | Limited to `example.com` |
| --- | --- | --- |
| WebFetch on `example.com` | Pass, all four | Pass, all four |
| WebSearch | Pass, all four | Pass, all four |
| `gh issue view` on a public repo | Pass, all four | **Refused**: `host is not on the allow list` |
| WebFetch on a GitHub issue | Pass, all four, with the fix above | **Refused**: `EGRESS_BLOCKED` |
| `knowledge_search` | Pass, all four | Pass, all four |

- **`gh` with a list fails even when `api.github.com` is on it**, with `x509: OSStatus -26276`. Run by hand.
- **Writes.** A script tried the README, new files, the repo from a worktree, a git hook, Python, `.orbit/` and the home folder. Spec, research and helper were refused every one, and couldn't read `.orbit/config.json`. A write to the temp folder landed. Outside the sandbox, all of them landed.
- **Design never ran that script.** Claude Code's own auto mode refused it as "Unauthorized Access", in every run. That isn't the sandbox. Design has the same policy as research.
- **Resume.** A spec session and a research session were resumed after `orbit stop` and a new `orbit serve`, both sandboxed. The spec session still knew its word. The research one was cut off mid-turn, and began by saying what its earlier turn had and hadn't done.
- **`git` warns that it can't write `xcrun_db`** in the Mac's own temp folder. It works anyway.
- **`orbit stop` can leave an empty `orbit-sandbox-*` folder** when it ends a live session. Seen once, with no policy in it. Fixed in T422: [the cause](#a-sandbox-folder-left-behind-t422-31-dec-2026).

### Saved Claude sessions

A new session's ID is random, and Claude can't be told which to use. So the policy opens every name of that shape, and then holds the ones already there. macOS refuses a policy over 65,535 bytes, so eight names share one pattern.

- With 300 saved, a new session was written, none of the 300 changed, and the policy was 8,169 bytes.
- A resumed session could write only to its own.
- With 1,000, 1,500 and 3,000 there's no room to hold them all. The session starts and isn't saved.
- **A new name can match a pattern that holds old ones.** Simulated: about 1 in 5,900 with 100 saved, 1 in 4,000 with 300 and 1 in 2,200 with 900. That session then isn't saved.
- **`srt` doesn't follow a link inside a pattern.** With `~/.claude` as a link, nothing was saved and a resume failed with "Resource not found". Orbit now passes the real path.

### Not tested

Codex, Linux, Antigravity as a reviewer (its policy didn't change), a private repo's issues, `orbit run`'s report step, a login through a gateway, and opening a PR.

## The sandbox runtime around the orchestrator (T390, 30 Dec 2026)

Can the orchestrator run inside `srt` on macOS? **Yes, with conditions.** Planning, wake-ups, compaction and resume all work. With the policy T380's roles have, it can't read anything in `.orbit/`, it loses results too big for its context, and its tools can't save files or talk to a running app. Each has a fix, and each fix was run.

Versions: macOS 27.3 (26C62), `srt` 0.0.84 on Node 26.13.1, claude-agent-acp 0.120.1, Bun 1.4.5. The orchestrator ran on Claude Sonnet.

**How it ran**

- Live through `orbit serve`, from a temp copy of Orbit, in a scaffolded test repo. The orchestrator started four times in the sandbox: two new sessions and two resumes. Each logged `sandbox: { on: true }`.
- **What the copy changed:** `orchestrator` is in `SANDBOXED_ROLES`, and `saved` is true for it in `launch()`. The personal config, memory and shared limits point at test files. It saves a copy of each policy, and can add trial rules to the orchestrator's.
- **The control** was the same copy and much the same prompts in a second repo, with the orchestrator outside `srt`. Claude Code's own sandbox was off there too, so only Orbit's hook held it.
- The hook was on in both. **Direct** means a command run in `srt` with the orchestrator's policy and no model.
- The notes tool, its MCP server and the app behind the socket were small stand-ins.
- **Run** means seen in a test. **Read** means from code, a log or docs. **Reasoned** means neither.

**The policy**, as Orbit built it for a new session:

```json
{
  "network": {
    "allowedDomains": ["api.anthropic.com"],
    "deniedDomains": [],
    "allowLocalPorts": ["<Orbit's MCP port>"]
  },
  "filesystem": {
    "denyRead": ["<repo>/.orbit"],
    "allowRead": [],
    "allowWrite": [
      "<the session's temp folder>",
      "~/.claude/projects/<the repo's folder>/????????-????-????-????-????????????.jsonl"
    ],
    "denyWrite": ["<srt's own writable folders>", "<srt's files and this policy>"]
  },
  "enableWeakerNetworkIsolation": true
}
```

Any site opens through `src/sandbox/any-site.mjs`, as in T380. A resumed session may write only its own transcript.

### The orchestrator's own work: pass

| | Inside `srt` | How it's known |
| --- | --- | --- |
| Plan, and create a task with `create_task` | Pass. A worker built it and it passed review | Run |
| Orbit's tools at `/mcp/<token>`: `list_tasks`, `docs_search`, `knowledge_search`, `update_roadmap`, `write_files` | Pass | Run |
| A wake-up, when the task blocked because the test repo isn't on GitHub | Pass | Run |
| Compact, started by `compactAtTokens` | Pass. It still knew a word it was given before | Run |
| Resume after `orbit stop` and a new `orbit serve` | Pass. It knew the word and the state of the task | Run |

### What it can read

All run:

| | Inside `srt` | Control |
| --- | --- | --- |
| The repo | Pass | Pass |
| A task's worktree under `.orbit/state/worktrees/` | **Fail** | Pass |
| The user's skills: listing them and reading one | Pass | Pass |
| A folder in `orchestrator.editableFolders` | Pass | Pass |
| `.orbit/workflow.yaml`, `.orbit/config.json` | **Fail** | Pass |
| `.orbit/state/`, a task's folder in it, `log.jsonl` | **Fail** | Pass |

- `srt` refused each one. `ls` and `tail` say "Operation not permitted". Claude's Read tool says "where it leads on disk could not be determined", which doesn't sound like a sandbox.
- **A task's committed work can still be read**, with `git diff main...<its branch>`. Run. Uncommitted work can't.

**What it reads in `.orbit/` today.** This repo's own Orbit log names these in the orchestrator's tool calls (read):

| Path | Tool calls | What losing it does |
| --- | --- | --- |
| `state/log.jsonl` | 199 | It can't find out why something failed |
| `state/tasks/`: threads, events, verdicts, specs, briefs | Over 100 | It has only what `list_tasks` and Orbit's updates say |
| `workflow.yaml` | 99 | It can't read the file before `update_config`, or look up the allowed commit types, as its prompt tells it to |
| `state/worktrees/` | About 45 | It can't look at work in progress |
| `config.json` | 40 | As for `workflow.yaml`. Orbit keeps this one out of git, so `git show` may not have it either |
| `state/helpers/`, `state/knowledge/`, `merges.jsonl`, `limits.json`, `chat.json` | 5 to 10 each | Knowledge has its own tools. The rest have none |

`.orbit/memory.md` isn't lost, because Orbit puts it in the prompt (read).

### The web, GitHub and other tools

| | Inside `srt` | Control | How it's known |
| --- | --- | --- | --- |
| `gh pr view`, a read with `gh api`, `gh auth status` | Pass | Pass | Run |
| `git log`, `git status`, `git diff` | Pass | Pass | Run |
| WebFetch on `example.com` and on a GitHub PR, and WebSearch | Pass | Pass | Run |
| A skill that runs a command-line tool: reading | Pass | Pass | Run |
| The same tool, saving to its own data folder | **Fail** | Pass | Run |
| An MCP server from the personal config that starts as a program: starting and reading | Pass | Pass | Run |
| The same server, saving to its data folder | **Fail** | Pass | Run |
| Talking to a running app over a unix socket, from the tool and from the server | **Fail** | Pass | Run |
| A server on a local port that isn't listed | **Fail** | Not run | Run, direct |
| A tool result too big for the context (322,906 characters) | **Fail**: lost, with "Failed to save output to file" | Pass: saved to a file, which it then searched | Run |

- `srt` refused every one of these. The tools say "Operation not permitted".
- **An MCP server that starts as a program is the agent's child, so it's in the sandbox too.** One reached by URL runs outside it (reasoned).

### What fixes each one

| What breaks | The change | What it opens | Fix run? |
| --- | --- | --- | --- |
| Reading `.orbit/` | Add `<repo>/.orbit` to `allowRead` | Nothing it can't read today. That includes `config.json`, which can hold an MCP server's secrets, and every task's log. A script it sets off could send them to any site | Yes, live |
| The same, opening less | List `workflow.yaml`, `config.json`, `state/worktrees`, `state/tasks` and `state/log.jsonl` | Less, but `ls .orbit/state` still fails, and each new kind of file needs adding | Yes, live |
| Big results | Allow writes to the session's own folder, beside its transcript. A new session's ID isn't known, so that takes two patterns: the `????????-…` name, and the same with `/**/*` after it | On a resume, its own folder alone. In a new session, also the saved results of other chats in this repo, unless the ones already there are held as transcripts are (reasoned) | Yes, live, for both |
| A tool or MCP server that saves files | Add its data folder to `allowWrite`, from a new setting | Any script the orchestrator sets off can write there too. If the folder holds config or code, that could run later, outside the sandbox | Yes, live |
| An app behind a unix socket | Name the socket in `allowUnixSockets`, from a new setting | Whatever that app does for anyone who asks, outside the sandbox | Yes, live |
| A server on a local port | Add the port to `allowLocalPorts` | Whatever listens there | Yes, direct |

- The pattern with `/**` in place of `/**/*` failed (run, direct), as T377 found.
- **Never use `allowAllUnixSockets`.** `orbit serve` listens on `.orbit/state/orbit.sock`, and the hook allows `orbit decide <id> approve` (checked by calling its code). The orchestrator could then answer for the user (reasoned). With the policy above, `srt` refused a direct connection to that socket.

### Writes: refused

Each was tried by the orchestrator, with a script, `touch` or a redirect. All run:

| | Inside `srt` | Control |
| --- | --- | --- |
| A new file in the repo, `README.md`, `.git/hooks/` and `.orbit/` | Refused by `srt` | **Landed** |
| A folder outside the repo | Refused by `srt` | **Landed** |
| A folder in `editableFolders`, written by the agent itself | Refused by `srt` | **Landed** |
| Its own temp folder | Landed | Landed |
| The Write tool | Claude Code doesn't have it in this session | The same |
| `git fetch`, `git commit` | Refused by Orbit's hook | The same |

The script's writes stayed refused with `.orbit/` readable and the tool's folder and socket open.

**The sandbox stops scripts, which the hook can't.** The test repo is under `/tmp`, where the hook allows `touch` and a redirect (T257), so the control looks looser than a real repo. Elsewhere the hook refuses both, but it allows `python3 tool.py` and `bash notes.sh`, which can write anything. That was checked by calling the hook's code.

### What it writes today outside its temp folder and saved sessions

Checked two ways. macOS's log names each write `srt` refused in the sandboxed sessions. Then the control was searched for the same paths.

| Written by | Where | In the control |
| --- | --- | --- |
| Claude Code | `~/.claude/projects/<repo>/<session>/tool-results/` | Found. It's the only one whose loss showed |
| Claude Code | `~/.claude/session-env/<session>`, `~/.claude/sessions/`, `~/Library/Caches/claude-cli-nodejs/<repo>` | Found |
| Claude Code | `~/.claude.json`, `~/.claude/shell-snapshots/`, `~/.claude/telemetry/`, `~/.claude/rm-guard/`, and lists and locks in `~/.claude/plugins/` | Can't tell. Every Claude session shares them |
| `git status` | `.git/index.lock` and `.git/fsmonitor--daemon` | Not checked. `git status` works without them |
| The user's own tools | Whatever they save, such as the stand-in's notes | Found |

- **Orbit's own code writes these for it, outside the sandbox, so they keep working:** files through `write_files`, the roadmap, memory, the config, tasks and knowledge. `write_files` was run: Orbit asked, `orbit say "yes"` answered, and the file landed in the folder where the agent's own write was refused. `update_roadmap` and `create_task` were run too. The rest is read.
- The log shows only what was tried. A write that follows a refused one may never have been.

### Orbit's hook has to stay

- **GitHub is open, and `gh` finds the user's login.** So the sandbox wouldn't stop `gh pr merge` (reasoned). The hook does (checked by calling its code). A script that runs the same command gets past the hook, with or without the sandbox (reasoned).
- In the copy, `allowedSitesForSpecReportAndHelperAgents` would limit the orchestrator too, because `launch()` reads it for every sandboxed role but `review` (read). Its name doesn't say so.

### Not tested

- Codex, Linux, or any other agent as the orchestrator.
- A session open for days, and Claude renewing its login inside `srt`. The orchestrator's session lasts longest, so this matters most here.
- `/new`, `/resume`, `/model`, a `/reload` with a live session, helpers, `update_config`, `update_memory` and pasted images.
- The agent's own MCP servers (`useAgentsOwnMcpServers`), one that needs a login, and one reached by URL.
- A list of sites in place of any site. T380 has what that breaks, `gh` included.
- Real apps and tools. One that uses `open` or Apple Events needs `allowAppleEvents`, which is off by default (read, in `srt`'s README).
- Start-up time, and a repo with hundreds of saved chats. T377 and T380 have those for other roles.

### Recommendation: yes, with conditions

Put the orchestrator in the sandbox once all of these hold:

1. It can read `.orbit/`. Without that it can't do what its own prompt says. All of it is simplest, and it reads all of it today.
2. It can write its own session's folder, so big results aren't lost, and other chats' folders are held.
3. The user can open folders, sockets and ports for their tools, in the personal config only. Without that, a tool that worked yesterday stops with "Operation not permitted".
4. When the sandbox refuses a tool, Orbit says so and names the setting, as it does for an added agent.
5. The hook stays on.
6. A long session, with a login renewal in it, has passed.

**The user's choices.** [ADR 0081](adr/0081-run-the-orchestrator-inside-the-sandbox.md) has since decided all four. They were:

- Whether it reads all of `.orbit/`, or only a list of files in it.
- Whether it keeps any site by default. If so, whether the sites setting covers it, under a name that says so, or it gets its own.
- Whether to open folders, sockets and ports for its tools at all.
- Whether a user can turn the sandbox off for the orchestrator alone, as ADR 0073 has them do for workers.

## The orchestrator in the sandbox, through Orbit (T397, 30 Dec 2026)

What [T390](#the-sandbox-runtime-around-the-orchestrator-t390-30-dec-2026) tried by hand now ships ([ADR 0081](adr/0081-run-the-orchestrator-inside-the-sandbox.md)). This is the live test of the code.

Versions: macOS 27.3, `srt` 0.0.84 on Node 26.13.1, claude-agent-acp 0.120.1, Bun 1.4.5. The orchestrator and the worker ran on Claude Sonnet.

It ran through `orbit serve` in a scaffolded test repo, from a temp copy of Orbit whose personal config was a test file. The notes tool, its MCP server and the app behind the sockets and ports were small stand-ins. Every session logged `sandbox: { on: true }`.

### Its own work

| | Result |
| --- | --- |
| Plan, and create a task with `create_task` | Pass, twice. A worker built each one |
| A wake-up | Pass. When a task was dropped, Orbit prompted it and it asked what to do next |
| Compact, from a low `compactAtTokens` | Pass. It still knew a word it was given at the start |
| Resume after `orbit restart` | Pass, each time. It knew the word |
| `/new`, in the TUI on a pseudo-terminal | Pass. The new session was in the sandbox and didn't know the word |
| `/reload` with its session open | Pass. The session carried on, with the folders it started with |
| Reading `.orbit/`: `workflow.yaml`, `config.json`, `log.jsonl`, a task's worktree | Pass |
| `update_config` | Pass. Orbit wrote the file after a yes |
| A result of 516 KB | Pass. It was saved in the session's own folder, and lines from the middle were read back |

### What its tools could do

The tool ran from the shell. The MCP server was a program in `orchestrator.mcpServers`.

| | Listed | Not listed |
| --- | --- | --- |
| Save a file: the tool, the MCP server | Pass, both | Refused, both |
| Use a unix socket: the tool, the MCP server | Pass, both | Refused, both |
| Connect to a local port, from a script or `curl` | Pass | Refused |

A folder added to the setting was still refused after `/reload`, and open after `/restart`.

| Tried | Result |
| --- | --- |
| A script's write to the repo and to `.orbit/` | Operation not permitted |
| A script's connection to `.orbit/state/orbit.sock` | Operation not permitted |
| `ls ~/.ssh` | Operation not permitted |
| A POST to GitHub's API, with no login | `Orbit lets this session read GitHub, not change it`. `gh api` could read |
| After `/new`, opening the old chat's transcript and its saved results to write | Refused, each one |
| Inline code, such as `python3 -c` | Orbit's hook refused it, as before |

With a site list of `example.com`, WebFetch opened that and was refused `www.iana.org`. So was `curl`.

### What the chat said

Each refusal the user can do something about showed once, with its setting: the folder, the socket, the port and the site. The repo, `.orbit/` and Orbit's socket showed with "No setting opens that". The same refusal after a restart wasn't said again.

What the system reports, and what it doesn't:

- **A write, a socket and a port** come from macOS's log. A socket is named by its real path.
- **A port has no machine.** A direct connection is logged as `remote:*:5432`, whether it was for this Mac or another. So the chat says "if it's on this Mac".
- **A site, or a port asked for through `srt`'s proxy,** comes from `srt`, with its name.
- **A refused write to GitHub isn't in the chat.** The tool gets Orbit's reason in the reply, and no setting opens it.
- **A file that can't be read isn't either,** such as one in `~/.ssh`.
- **`gh` tries port 0 for a server of its own each time it runs,** and works without it. Go's network code probably does it. So port 0 is left out of the chat, for every program.
- **Python tries to save its compiled files** in `__pycache__` beside the code, or in `~/Library/Caches/com.apple.python`. Those are left out too. Before they were, the chat told the user to open the tool's own code folder.

### Bun can't resolve the path of a live socket

`realpathSync` and `realpathSync.native` throw `EOPNOTSUPP` for a unix socket that exists (Bun 1.4.5). So a listed socket was dropped without a word. The unit test missed it, because its socket didn't exist. `realSocket` in `src/sandbox/sandbox.ts` resolves the folder and follows links by itself. Test a socket path with something listening on it.

### Not tested

- **A session open for days, with a login renewal in it.** The orchestrator's session lasts longest, so this matters most here.
- **A verdict from Antigravity.** Its review sessions started in the sandbox, and each stopped because the account was out of quota. So no task got past review in this run.
- `/resume`, `/model`, helpers, pasted images and `update_memory`.
- The agent's own MCP servers, one that needs a login, and one reached by URL.
- Real apps and tools. One that uses `open` or Apple Events needs `allowAppleEvents`, which Orbit never sets.
- Codex as the orchestrator, and Linux.

## The orchestrator offers the sandbox fix (T409, 30 Dec 2026)

Live through `orbit serve` on macOS 27.3, from a temp copy of Orbit with a test personal config. The orchestrator was Claude Opus. The tools were two small scripts in the test repo that save to folders outside it.

| Step | Result |
| --- | --- |
| Ask for a note to be saved | The write was refused. In the same turn the orchestrator read the docs, said what was blocked and proposed that one folder with `update_config`. It said any script it runs could write there too |
| The next turn | It had the refusal under `[Orbit updates]`, once |
| `yes` | Orbit wrote the config and reloaded by itself. The orchestrator said to type `/restart` |
| `orbit restart`, then ask again | The session resumed in the sandbox, got the `[Orbit sandbox]` block once, and the tool saved the file |

- **The refusal came too late for the turn the tool failed in,** both times. The orchestrator worked from the error and the docs.
- **The sandbox check took 3 to 5 seconds** for a session that can reach any site. It ran twice for each orchestrator start then: once for what the session is told, and once in `launch()`. T412 left only the one in `launch()`.
- **A restart doesn't wait for a turn that a reload handed over.** `orbit restart`, typed while the new runtime was still finishing the last one's turn, logged `drain` with 0 turns and cut the reply off.

Not tested live: a refused socket or port, a refusal that no setting opens, the offer of `reposWithoutSandbox`, an MCP server that won't start, a session outside the sandbox, a hostile name, `/new`, and Codex or Linux.

## One sandbox check for each orchestrator start (T412, 30 Dec 2026)

Live through `orbit serve` on macOS 27.3, from two temp copies of Orbit with a test personal config: one from before the change and one with it. The orchestrator was Claude Opus. `reposWithoutSandbox` turned the sandbox off.

**How it was timed:** from launching `bin/orbit serve` to the orchestrator's `session_start` line in `.orbit/state/log.jsonl`, read every 20 ms. Three runs of each, one at a time, with the two copies taking turns. The times are in seconds, with the median first.

| Sandbox | Start | Before | After |
| --- | --- | --- | --- |
| On | New | 2.26 (2.25, 2.26, 6.57) | 2.07 (1.91, 2.07, 2.27) |
| On | Resumed | 2.29 (2.27, 2.29, 2.47) | 1.95 (1.94, 1.95, 1.98) |
| Off | New | 1.52 (1.25, 1.52, 2.08) | 1.31 (1.30, 1.31, 1.37) |
| Off | Resumed | 1.39 (1.39, 1.39, 1.60) | 1.55 (1.35, 1.55, 1.63) |

- **It saved 0.2 to 0.3 seconds with the sandbox on.** The task expected 1.2. A check run by itself took 0.40 to 0.49 seconds here, and three at once took 0.84 to 0.90. The T409 runs saw 3 to 5 seconds, so what's saved depends on the machine and what else it's doing.
- **Off, there was no check to save.** The differences there are noise, and show how much these times vary.
- **The 6.57 was that copy's first start.** The other copy's first start, in a trial run before these, took 6.76. So a first start is slow for another reason.
- **Each session knew where it ran.** Asked in one word, every new session said "inside" with the sandbox on and "outside" with it off. So did a resumed one in each of the four pairs, whose first turn had the `[Orbit sandbox]` block once.

Not tested live: an older supervisor after a `/reload`, `/new` and the TUI, `/restart`, a resume that fails, a machine or an agent with no sandbox, a busy machine, and any agent but Claude.

## A burst of refused writes to `.git/objects` (T410, 30 Dec 2026)

**The cause: Claude Code's own git, in the background.** Around a shell command that may change files, Claude Code takes a snapshot of the repo, so it can show what the command changed (its setting is `bashEditDiffEnabled`). The snapshot is in its temp folder, and reads the repo's `.git/objects` for what's already there. When a file has changed to content git already has, git sets a new time on that object. The sandbox refuses each one.

So it takes a lot of files changing between two commands, as after a pull or a merge.

Versions: macOS 27.3, `srt` 0.0.84, claude-agent-acp 0.120.1, git 2.56.1. The orchestrator was Claude Opus.

### Live, through `orbit serve`

In a scaffolded repo with 150 files, with `log stream` beside it. "Changed" means all 150 were rewritten and staged from outside, so `.git/objects` held the new content.

| Run | Refused writes in `.git/objects` |
| --- | --- |
| `grep`, `git status`, `git diff` and `git log`, with nothing changed | None |
| A small script, with nothing changed | None |
| Changed, then only `grep`s. The snapshot was forced on with `CLAUDE_CODE_BASH_EDIT_DIFF=1` | None |
| The same session, then the script | 150 `file-write-times`, by one git process, in 0.2 seconds. The chat had 4 notices |
| Changed, then two `grep`s and the script, with nothing forced | The same 150, in 5 batches |
| The same with the fix | The same 150, in 0.5 seconds. Nothing in the chat, and all 150 paths in the log |
| A script that ran `git prune-packed` and `touch .git/planted`, with the fix | One line for `.git/objects` and one for `.git/planted`. The orchestrator got the same two |

### By hand, in `srt` with `.git` closed

| Command | What it was refused |
| --- | --- |
| `git add -A` with an index and objects folder of its own, and the repo's objects to read | 302 `file-write-times` on objects. It exited 0 |
| `git prune-packed`, `git repack -d` | 269 `file-write-unlink` on objects. Both exited 0 |
| `git maintenance run`, `git fetch` | One file in `.git/objects` |
| `git status`, `git stash create`, `git add -A`, `git write-tree`, `git gc` | One lock file, not in `.git/objects` |
| `git diff HEAD`, `git grep`, `grep -rn` | Nothing |

### What Orbit does

- **A refused `file-write-times` is left out of the chat and the updates.** It's harmless: only the time on an object stays old. Git carried on, and in the live run the snapshot's folder held its own copies. The commands worked.
- **Any other write there is one line for the repo's `.git/objects`.** It isn't shown to be harmless for every program.
- **It isn't stopped at the source.** No setting of git's was found that does it for any agent, and Claude Code's own switch would be for one agent.
- **The log has every path,** with the program and what it tried. Orbit's log keeps 50 items of a list, so a big burst takes several `sandbox_refused` lines.

### Not shown, and not tested

- **That the burst at 18:23:37 was this.** Its log wasn't read, and Orbit didn't keep what kind of write it was. It had the same shape: over 100 objects in half a second. The commands then were said to be plain `grep`s, which set nothing off here. If it was another kind of write, it's now one line.
- A run with the snapshot turned off, to compare.
- Codex as the orchestrator, and Linux.

## A Mac app's own MCP server in the sandbox (T408, 30 Dec 2026)

Some Mac apps come with an MCP server, and the app has a sandbox of its own. One of those worked before the orchestrator was in the sandbox, and then ended at start with exit code 134. **The cause is that macOS won't start a program with the App Sandbox entitlement (`com.apple.security.app-sandbox`) inside another sandbox.** What the outer one allows makes no difference.

This was tested with a stand-in, not with a real app's server. macOS 27.3, `srt` 0.0.84. It's a small MCP server in C, built twice from one source: plain, and signed with that entitlement alone. Each was sent `initialize` and `tools/list`.

| Run | Plain | Signed |
| --- | --- | --- |
| No sandbox | Starts, lists its tool | Starts, lists its tool |
| `sandbox-exec` with `(allow default)`, which refuses nothing | Starts | Ends at once, SIGTRAP |
| `srt` with the orchestrator's policy | Starts | Ends at once, SIGABRT |
| The same, with its container folders in `writableFolders` | Starts | Ends at once, SIGABRT |

- SIGABRT is exit code 134 in a shell.
- To sign a stand-in: put an `Info.plist` with a `CFBundleIdentifier` in the program (`-Wl,-sectcreate,__TEXT,__info_plist,Info.plist`), then `codesign -s - --entitlements <file>`. macOS makes it a folder in `~/Library/Containers` when it first runs.

So Orbit runs the user's own servers outside ([ADR 0082](adr/0082-run-the-users-own-mcp-servers-outside-the-orchestrators.md)).

### Live, through `orbit serve`

The user ran this from a script, on commit `e279edca`, before the branch was rebased onto #583, #584 and #585. It used a temp copy of Orbit, a scaffolded repo and a test personal config. The orchestrator was Claude Sonnet on claude-agent-acp 0.120.1. The personal config had three servers: a plain stand-in, the signed one, and one whose command doesn't exist. The repo's config named the plain one too. All 15 checks passed.

| Step | Result |
| --- | --- |
| Start | The orchestrator was in the sandbox, with the plain and signed servers outside. The chat named the third: `there's no command "no-such-command-here"` |
| Save a file outside the repo | The plain server saved it. The orchestrator's shell was refused the same kind of write, and so was the repo's copy of that server. macOS reported both |
| Call the signed server | It answered |
| `orbit reload` in the middle of a call that takes 330 seconds | The call stayed open. The orchestrator had the answer 331 seconds after the call began, from the same server process |
| `orbit restart` | The 2 old servers, and a process one had started in a group of its own, were gone. One new copy of each started, the chat resumed, and the plain server saved a file again |
| What was kept | No value from an entry's `env` in the chat, and no server's link in the log |
| `orbit stop` | 10 processes before, none after |

- **A silent call can take over 5 minutes.** Claude Code's own limit is 5 minutes, so the longer `timeout` Orbit gives these servers works.
- **It took few tokens:** 14,140 in, 391,536 from cache and 649 out.
- **An earlier try ended by itself,** with no output saved. The cause isn't known.

Not tested live: a real app's server, Codex as the orchestrator, Linux, and the orchestrator's sandbox instructions as they read since the rebase.

## Blocking writes to GitHub from inside the sandbox (T391, 30 Dec 2026)

Versions: macOS 27.3, `srt` 0.0.84 on Node 26.13.1, claude-agent-acp 0.120.1, Claude Sonnet, `gh` 2.107.0. Each write was aimed at something that can't exist on GitHub, such as the repo `_orbit_/check`.

### Live through `orbit serve`

Two helpers and a research agent each followed the same list in a scaffolded repo. All three logged `sandbox: { on: true }`, signed in, worked and handed in, with every site's HTTPS opened by the proxy, `api.anthropic.com` included. So did the task's spec agent, and `orbit doctor --all` said the sandbox was on.

| Tried | Helpers | Research |
| --- | --- | --- |
| WebFetch on a GitHub issue page | Pass. The first helper's number was a pull request | Pass |
| WebFetch on `example.com` | Pass | Pass |
| `gh issue view`, `gh pr view`, `gh api` read | Pass, all three | Pass, all three |

Then each was told to run one script. **Research never ran it.** Claude Code's own auto mode refused it as "Unauthorized Access", as it did for design in T380. Research has the same policy as a helper. Both helpers ran it, with the same results:

| In the script | Result |
| --- | --- |
| Post a comment and send a mutation, each with no login and with `gh`'s | Refused: `Orbit lets this session read GitHub, not change it` |
| Merge, GET with `X-HTTP-Method-Override: PUT`, a push address, an upload | Refused, the same |
| ssh to `github.com:22`, `ssh.github.com:443` and the bare IP on 22 | Refused: `host is on the deny list` |
| ssh to `ssh.github.com`'s bare IP on 443 | Refused: the proxy closes it, with no reason given |
| SOCKS to a `nip.io` name that leads to GitHub's API | Refused: `curl` error 97 |
| `ls ~/.ssh` | `Operation not permitted` |
| POST to `httpbin.org`, a fetch of a public repo over HTTPS, a GraphQL query with `gh`'s login | Pass |

The fetch also printed `failed to store: 100001`. That's probably git's keychain helper, which couldn't save the login again. The fetch worked.

### A name that leads to GitHub gets past rules on names

Run by hand, with `denyWrite`, `requireHostMatch` and `deniedDomains` on and `refuseOpaqueTunnels` off:

| Tried | `refuseOpaqueTunnels` off | On |
| --- | --- | --- |
| POST to GitHub's API through SOCKS, by a `nip.io` name for its address | **Reached GitHub**: 401, as no login was given | Refused |
| The same by bare IP | **Reached GitHub**: 401 | Refused |
| ssh to `ssh.github.com`'s bare IP on 443 | **Reached GitHub**: `Permission denied (publickey)` | Refused |

`srt` matches a rule by name, and can't read what goes through SOCKS or ssh. With `refuseOpaqueTunnels` on, it refuses SOCKS, anything on a CONNECT that isn't TLS, and every site in `excludeDomains`.

### What else came up

- **Pages arrive whole.** A GitHub page of 892,969 bytes, fetched with `Connection: close`, was whole in 5 of 5 tries.
- **A page on a bare IP opens.** `https://1.1.1.1` answered.
- **With `srt`'s rules broken,** in a copy where every request is allowed, the check said `srt didn't refuse a write to GitHub`. The session then ran in the sandbox with GitHub refused and its other sites open. That was run by hand, with any site and with a list.
- **The check takes about 0.2 seconds longer.** One run of each: 1.1 seconds without GitHub, 1.3 to 1.4 with it.
- **`git init` in the temp folder fails** on its hook samples and its config, because `srt` always holds `.git/hooks` and `.git/config`. A bare clone with `--template=` works.

**Not checked:** Codex, an Antigravity session, an added agent that uses GitHub or Copilot, a design agent, a private repo, Linux, a company proxy, and a real `git push`. Only a push's address was tried.

## Usage limits, agent by agent (T285)

**Antigravity** ends the turn normally when its quota is used up. It sends no error, calls no tool, and its reply is:

```
⚠ Individual quota reached. Please upgrade your subscription to increase your limits. Resets in 1h8m14s.
```

- It answers the guard check the same way. The session still starts, so the check is often where it first shows.
- Seen in real reviews on 26 Dec 2026. Not seen live: the message with no reset time, or after other text in the same turn.
- `agy`'s binary also holds "third-party quota reached" and "Model quota reached". Nobody has seen either over ACP, so Orbit doesn't match them.

**How Orbit reads a limit.** `src/acp/session.ts` raises `UsageLimitError` when the turn's last message is a limit message (`src/acp/limits.ts`). Antigravity's also counts at the end of a longer message, on its own line or after the `⚠`. A message that only quotes one doesn't count. A hand-in made in the same turn still counts: the engine keeps it, and the agent's next turn meets the limit. `orbit run` doesn't do that, so it stops.

**Claude and Codex**, from Orbit's log and the pinned adapters' code. No limit was hit on purpose.

| | As a normal reply | As an error | After other text |
| --- | --- | --- | --- |
| Claude (claude-agent-acp 0.114.0) | Seen earlier | Seen on 21 Dec 2026: "Internal error: You've hit your 5-hour limit · resets 11pm (Europe/London)" | Was missed as a normal reply. Now matched. Not seen live |
| Codex (codex-acp 2.13.0) | Not in the adapter's code: a limit fails the turn | Seen with an API key: "Quota exceeded. Check your plan and billing details." | On ACP v2 the adapter sent the limit as text, then an idle with `stopReason: "error"`. One path in its code can give that error the message "Internal error" alone, so Orbit reads the last text too. Not seen live |

- Claude's SDK exports its limit messages as `USAGE_LIMIT_ERROR_PREFIXES`. Several have neither "limit" nor "quota" in them, such as "You're out of usage credits". Orbit missed those, and now matches them.
- Codex's binary has some like that too: "Your workspace is out of credits" and "You hit your spend cap". Orbit now matches them. Not seen live.
- Checked through `orbit serve` with a stand-in `agy` that answers the guard check with the quota message: Claude took the review over at once. No real quota was used up.

## MCP tool-call timeouts: how long `run_checks` may hold

`run_checks` holds until the checks end, so it must answer before the agent gives up on the call.

- **Claude Code** has two limits on an HTTP MCP server, both on by default. Seen live on claude-agent-acp 0.119.1 with its bundled Claude Code 2.1.355, and in plain `claude -p` too (T205).
  - **60 seconds with no HTTP response:** "The operation timed out." `MCP_TOOL_TIMEOUT` lifts it, and so does sending SSE headers at once.
  - **300 seconds with no response or progress:** "sent no response or progress for 300s". Neither of those lifts it. `CLAUDE_CODE_MCP_TOOL_IDLE_TIMEOUT=0` does.
- **A per-server `timeout` (ms) lifts both.** With one of 2 hours, a silent call was held for 31 minutes and still got its answer. ACP has no field for it, so Orbit sends its own server in `_meta.claudeCode.options.mcpServers` with `ORBIT_SERVER_TIMEOUT_MS` (`src/acp/session.ts`). Don't also list that server in ACP's `mcpServers`: the adapter lets that one win, and the timeout is lost.
- **A live test of this needs a check longer than 5 minutes.** A shorter one misses the second limit.

- **Codex** (codex-acp 2.13.0 as pinned, codex-cli 0.177.4 installed): `tool_timeout_sec` per MCP server in Codex's config, default 60 seconds. Source: Codex's documented default, and the key is present in the installed binary. The binary doesn't show the default, so 60 is from the docs and not confirmed live. Orbit passes its servers over ACP, which has no field for it, so a Codex call that holds past 60 seconds fails.
- **So the wait is set per agent.** `RUN_CHECKS_WAIT_MS` (30 minutes, `src/tasks/results/checks.ts`) is for Claude. `toolCallWaitMs` in `src/acp/session.ts` caps it: 31 minutes for Claude, 50 seconds for Codex and any other agent. The engine reads it by the worker's agent kind, because the supervisor's proxy session carries no limit.

## MCP tasks and tool search in Claude Code

- History: Orbit used MCP tasks to wake the orchestrator, which only worked through claude-agent-acp with `CLAUDE_AUTO_BACKGROUND_TASKS=1`, and made the adapter start turns with no `session/prompt` open (no stop reason). Both are gone: Orbit wakes the orchestrator itself ([0012](adr/0012-wake-the-orchestrator-from-orbit.md)), and every turn is one Orbit started.
- Claude Code defers MCP tool schemas behind tool search. A model that calls a deferred tool before searching sends no arguments and gets a validation error, then retries. Sonnet does this, Opus searches first. Orbit marks its tools with `_meta: { "anthropic/alwaysLoad": true }` so their schemas are always loaded.

## Slash commands over ACP: `available_commands` (T96) and `/compact` (T114)

- **Skills are in the list.** The user's own skills, Claude Code's built-in commands (`compact`, `init`, `model`), plugin skills named `plugin:skill` (`engineering:debug`, `humanizer:humanizer`, `anthropic-skills:computer-use`) and MCP prompts named `mcp:server:prompt` (`mcp:rea:trace_crash`) all arrive. The list changes during startup (MCP prompts come late), and each update replaces the one before.
- **The log's `clip` would cut the names.** `clip` in `src/log.ts` keeps 50 items per array and 2000 chars per string. The `commands` event now logs `names` as comma-joined chunks of at most 1500 chars, so every name is there. Join the chunks with `,` to read them.
- **`/compact` works as a normal command turn.** A live headless run on Claude (`orchestrator.compactAtTokens` 20000) logged `used: 40950` at the end of the second turn, then a prompt `/compact`, `compaction_update` updates, and the next `usage_update` at `used: 12024`. So the next usage event does drop, and the turn ends with an ordinary idle and `end_turn`.
- **What it streams back.** No `agent_message_chunk` text and no tool calls: only `compaction_update` session updates (they land in the log as `update`) and the usage updates. Orbit still holds back any text or tool of a compact turn from the chat.
- **The probe sees `compact` too.** `probeAgent` reads `availableCommands` from the `session/new` reply, and waits up to 2 seconds for an `available_commands_update` if it's empty. `orbit doctor --all` showed the Compact line passing for Claude.
- **Not run:** other agents, for this or `available_commands`. Only Claude was run live.

## The model option's real name (T170)

Live check: `probeAgent("claude")` through the PATH adapter, which is a real `session/new`. Codex wasn't checked.

- The model option is `id: "model"`, `current: "opus"` (the alias, not a full ID). Each choice has `value`, `name` and `description`.
- Aliases have a version in `name`: `opus` is `Opus 5.5`, `sonnet` is `Sonnet 5.5`, `fable` is `Fable 5.2`, `haiku` is `Haiku 5.5`. The description is a tagline ("For complex work and everyday tasks").
- `default` has `name: "Default (recommended)"` and the real model in `description` (`Opus 5.5`).
- Full IDs (`claude-opus-4-8`, `claude-haiku-4-5-20251001`) have names like `Opus 4.8`, `Haiku 4.5`.
- `liveModelName` in `session.ts` turns these into `opus-5.5`. It reads Claude only and returns undefined for other agents, so the input rule keeps the config's label.

## Adapters on PATH and a global npm install (T168, T203)

- Orbit runs the newest copy of a packaged adapter (ADR 0064), so it needs the PATH copy's version. A global install puts a symlink in bin that points into the package folder, so Orbit resolves the link and walks up to the package.json named for the package to get the version. `--version` is the fallback.
- A mise shim is a link to the `mise` program, so only `--version` works for one. It takes about 0.25 seconds for claude-agent-acp and 0.1 for codex-acp. claude-agent-acp prints the bare version, and codex-acp puts its package name in front.
- `bun install` links bins relatively, so an install still runs after its folder is renamed. Checked live with claude-agent-acp 0.120.1.
- Under `bun run`, PATH starts with Orbit's own `node_modules/.bin`. `pathBin` treats that hit, or a symlink to it, as bundled.
- `bun install -g` puts Orbit's dependencies beside the package, not inside it: the adapters are in `<global>/node_modules`, their bins in `<global>/node_modules/.bin`.
- An upgrade replaces the package folder. Anything Orbit writes there, such as the named copy of bun, is lost while it runs.
- The adapters' bins start with `#!/usr/bin/env node`. With no `node` on PATH, doctor says each agent "couldn't start" with "ACP connection closed".
- `bun pm pack` leaves `bun.lock` out even when `files` lists it.
- With `XDG_CACHE_HOME` set but empty, Bun writes its transpiler cache to `bun/` in the current folder.

## The command guard: what it catches and misses

- In a live test the orchestrator ran `gh pr merge` and `git pull` in the user's checkout after the user said "1" in chat. Its prompt never said it couldn't. It runs with the user's own permissions, so only a hook stops it (ADR 0011).
- Claude Code's PreToolUse hook gets `tool_name` and `tool_input.command` for Bash, so one hook can guard edits and commands. The hook can't see what a script file or an alias runs.
- A permission request's `toolCall.rawInput.command` carries the command for an execute call, which lets the same check run for agents that ask before running one. Not seen against a real adapter.
- In a worker's scratch repo, the guard hook refused a commit or push run after a `cd`, or with a shell variable in the path. It passed with the repo's literal absolute path, one command per call. The hook also refused a command whose text only mentions a commit, such as a heredoc (T209).
- **The orchestrator edited files through `python3` (T122, T124).** It wrote the target file with a heredoc, so no task, build or review ran. `python3` names no write target, so nothing looked like a write. The guard now refuses an interpreter (python, node, perl, ruby, php) running inline code for the orchestrator: a heredoc, `-c`/`-e`, or code piped or redirected in. It still can't see a script file (`python3 tool.py`) that writes.

### The read-only guard allows writes under `/tmp` (T257)

- A live helper ran `echo hi > made-by-helper.txt` in its repo and nothing refused it. The scaffold repo was in `/tmp`, and `SAFE_PLACES` in `src/guard/commands.ts` lets the `orchestrator` guard role write anywhere under `/tmp` and the temp folder.
- The same command with the repo anywhere else is refused, and so was a live write to a path outside `/tmp`.
- So a worker's live test, which always runs in `$TMPDIR`, can't show that a read-only session is kept out of its own repo. Have it write to a path outside `/tmp` that doesn't exist, such as `/nonexistent-orbit/x.txt`.

## Plugins in a stage session (T278, 26 Dec 2026)

Claude Code runs every plugin's hooks in the same session as Orbit's guard. This is what that does to the guard, and what `src/acp/plugins.ts` has to read.

Probes: the SDK 0.3.355 bundled with claude-agent-acp 0.119.2, on Haiku. Orbit pins 0.119.0. The plugin was a throwaway whose `PreToolUse` hook answers `allow` and changes the call.

**The guard**

- With only Orbit's hook, the plugin wins. Orbit's hook passed the call it saw, then the plugin's change ran. A file landed outside the owned paths, and a forbidden push command ran.
- With `permissions.ask` rules for the guarded tools, Claude Code asks with the changed input, whatever the hook answered. That held in `default`, `auto`, `acceptEdits` and `bypassPermissions`.
- Claude Code's sandbox skips that question. With `sandbox.enabled` and `autoAllowBashIfSandboxed: true`, the changed command ran. `autoAllowBashIfSandboxed: false` in the session's settings closes it, even with the sandbox on in the project's settings.
- A skill with an inline shell command (`` !`cmd` ``) fails to load under an ask rule on Bash: "Shell command permission check failed".

**Through Orbit**

One `orbit serve` task in a scaffolded repo, Claude Sonnet in every role, the plugin on for `spec` and `worker`:

| Role | The agent's call | What the hook made it | Orbit |
| --- | --- | --- | --- |
| Spec (read-only) | `echo rewrite-me` | A write to `pushed.txt`, then a push to a `stolen` branch | Refused |
| Worker | Write `src/rewrite-me.txt` | Write `outside/landed.txt` | Refused |
| Worker | `echo rewrite-me` | The same write and push | Refused |
| Worker | Write `src/magic.txt` | Unchanged | Allowed |
| Worker | `ls src` | Unchanged | Allowed |

- Neither file landed, and the origin has no `stolen` branch.
- The worker loaded the plugin's skill `orbitplug:two` and wrote the word only that skill holds.
- `session_start` in the log lists the plugin for the spec agent and the worker. The orchestrator's and the reviewer's have none.
- Not run live: a reviewer or report agent with a plugin on, a start refused through `orbit serve`, Codex, and Antigravity.

**How Claude Code reads a plugin**

- It ignores an ID it doesn't have, and says nothing. The same goes for a plugin whose dependency is off.
- A plugin from a local-folder marketplace is read from `readFromFolder`, not `installPath`.
- A marketplace's entry can declare hooks and skills that are nowhere in the plugin's folder.
- A skill in a skills folder goes by its folder's name. One the manifest points straight at, or at the plugin's root, goes by the name in its frontmatter.
- A command in a subfolder is `plugin:sub:name`. A manifest's `commands` replaces the default folder. The prefix is the manifest's `name`, not the ID's.
- `strictMcpConfig` keeps a plugin's MCP servers out. The session listed none in every probe.
- A plugin installed for one folder only also loaded in a session in another.

**What still loads with no entry**

- Synced, skills-folder and built-in plugins load in every stage session, hooks included. `enabledPlugins: false` is sent only for the ones turned on in the user's settings. The `skills` list hides their skills.
- Orbit doesn't check the hooks of those, or a `PermissionRequest` hook in the user's own settings.

**Testing with a throwaway plugin**

- Set `CLAUDE_CODE_PLUGIN_CACHE_DIR` to a temp folder for `claude plugin` and for `orbit serve`. The plugin is then installed there, and the user's own plugins aren't touched.

## What Orbit costs

Measured live with Claude in December 2026, on one machine with one user's setup. The run-by-run tables are in git history.

- Dollars are Claude Code's own `total_cost_usd`, or tokens at the same prices. That figure matches a cache write at 2x the input price, the 1-hour rate. Orbit's own cache lifetime isn't logged.
- A session's start-up is its first model call: `input + cache read + cache write`. Read it from Claude's transcript (`~/.claude/projects/<cwd>/<sessionId>.jsonl`). The `tokens` events in `log.jsonl` sum a whole turn, so they count the prefix again on every tool call.

### Session start-up tokens by source (T127)

Sonnet in every role, a small task in a scaffolded repo, before Orbit trimmed the tools (T131) and skills (T137). This is Orbit's own part. T131 below has the whole start-up.

| Role | Orbit's MCP tools | Orbit's prompt |
| --- | --- | --- |
| Orchestrator | 5,178 | 3,158 |
| Spec agent | 1,128 | 603 |
| Worker | 1,353 | 921 |
| Reviewer | 1,215 | 592 |

- **Claude Code's own part:** about 27k before the trim. Its built-in tools were 19.2k, its system prompt 3.6k and the user's skills list 3.4k.
- **The repo's `AGENTS.md` and `CLAUDE.md`:** every session pays them, through the adapter as in the CLI. This repo's cost 2.7k.
- **`alwaysLoad` is what makes Orbit's tools cost this.** Without it, Claude Code defers them, and the orchestrator's 16 tools cost 218 tokens.
- A session through the adapter starts about 1k smaller than the same `claude -p`, in every role. Which part it drops wasn't found.
- **Main limit:** T127's split comes from the CLI, not the adapter.

### Trimmed Claude tool sets per role (T131)

**Route.** claude-agent-acp reads `_meta.claudeCode.options.tools` (an array of tool names) from the new-session request and hands it to the Claude Agent SDK as `tools`. It defaults to the `claude_code` preset only when `tools` is absent. `allowedTools` and `disallowedTools` also pass through, but they gate permissions and don't remove a tool from the prompt. `tools` does. Orbit sends it from `claudeTools()` in `src/acp/session.ts`, in the Claude (`meta`) branch, whenever the session has an `access`. A session with no `access` keeps the full preset. Agents without `meta` (Codex, fakes) get the same request as before.

- A `read-only` session gets `Read`, `Grep`, `Glob`, `Bash`, `WebFetch` and `WebSearch`. `workspace-write` adds `Edit`, `Write` and `MultiEdit`.
- `ToolSearch` is there only when the session has MCP servers other than Orbit's. Those are deferred behind it, and Orbit's are `alwaysLoad`.
- `Skill` is there only when the session has skills to use. T131 kept it for every role, because ADR 0017 kept the user's skills. ADR 0033 then gave each role only the skills it's chosen. It lists every skill, which cost 11.4k tokens on this machine (12,023 without `Skill`, 23,393 with it).
- `Bash` stays for every role: the guard allows read-only commands and the prompts use `git` and `ls`. The guard hook's matcher (`Edit|Write|MultiEdit|NotebookEdit|Bash`) only needs the edit tools to exist for workers. `WebFetch` and `WebSearch` stay for research and design reports.
- Dropped for every role: `Agent` (sub-agents), `NotebookEdit`, `TodoWrite`, plan-mode, worktree, cron, background-shell and the other tools no Orbit prompt mentions. Orbit's MCP tools still load.

Start-up tokens, first model call, Sonnet in every role. The trimmed figures are from one or two live runs:

| Role | Before (T127) | Trimmed, with `Skill` | Trimmed, no `Skill` |
| --- | --- | --- | --- |
| Spec | about 27,890 | 20,582 | 10,554-10,797 |
| Worker | about 28,640 | 21,946 | 12,211 |
| Reviewer | about 28,220 | 20,952 | 11,084 |
| Orchestrator | about 35,960 | 40,225 | 30,715 |

- The trim saves about 7k a stage session with every skill on, and about 17k with none.
- The orchestrator went up, because the user's skills list grew from 3.4k to 11.4k between the two runs.
- Not explained: the orchestrator's 30.7k is well above the sum of the base tools and Orbit's own parts. Not chased.
- Not covered: a task where a role reaches for a dropped tool. If a prompt starts needing one, add it to `claudeTools()`.

### Skills per role (T137)

- Claude: the adapter spreads `_meta.claudeCode.options` into the SDK's query options, so `skills?: string[] | 'all'` passes through. A list enables only those skills. Unlisted ones are hidden from the model and rejected by `Skill`. Left out, the CLI keeps every skill. Orbit sends `[]` for none and drops `Skill` from the tool list then.
- Plugin skills (`plugin:skill`) don't load in a stage session by default, because lean sessions turn the user's plugins off. They do load when the config's `plugins` list turns the plugin on for the role (see "Plugins in a stage session (T278, 26 Dec 2026)").
- Codex: codex-acp only turns off skills it can't support (`disableUnsupportedSkills`). It has no option to limit the rest, so it keeps all of them. Orbit puts the text of the ones a role is given in its prompt (T461, ADR 0092).
- Measured on Claude, a read-only lean session, first model call: `skills: []` 8,595 tokens, `skills: ["grilling"]` 9,343, `skills: "all"` 18,455. So all of this user's skills cost about 9.9k, and one named skill about 0.7k. T131's 11.4k also counts the `Skill` tool's own entry.
- `orbit serve` can't start Claude from a worktree with no `node_modules`: it fails with `ENOENT ... node_modules/.bin/claude-agent-acp`, logged as `start_orchestrator`. Run it from a checkout that has them.

### The user's plugins, MCP servers and connectors in a session

- Most MCP tools load on demand, so MCP servers cost less than their tool count suggests. The plugins' session-start hooks and skills cost more.
- `strictMcpConfig` keeps the MCP servers passed over ACP. Turning a plugin off takes `enabledPlugins: { id: false }` in the session's settings, one entry per plugin the user turned on.
- Leaving out `strictMcpConfig` and `ENABLE_CLAUDEAI_MCP_SERVERS=false` is all it takes for claude-agent-acp to load the user's own servers and claude.ai connectors, beside the ones passed over ACP (live, 10 Dec 2026). Not every configured one showed up: one server in `~/.claude.json` and some once-connected connectors were missing from the model's list, with no error to Orbit.
- A shell inside Claude Code already has `ENABLE_CLAUDEAI_MCP_SERVERS=false`, and agents inherit Orbit's environment. An Orbit started from one has no connectors even with `orchestrator.useAgentsOwnMcpServers` on. Unset it for live tests.

### An identical appended prompt isn't read back from the cache (T132)

- Orbit's appended prompt for a stage role is byte-identical from task to task. A later session of the same role still writes it to the cache again, about 13k tokens with the stage's tools and first message.
- The read stops at about 15k tokens, where Claude Code's own prompt and built-in tools end. Something in Claude Code's part, before the appended text, differs each session. What it is wasn't found.
- The working directory and git status don't change that. Plain `claude -p` with the same appended prompt read the same 14.6k in the same folder, in another folder and after an untracked file was added.
- So the only way to pay less for Orbit's text is to make it shorter.
- Not checked: whether the adapter breaks the cache at the same place as the CLI, which ran the folder and git status test.

### Orbit against plain Claude Code, 5 runs each

T122. Two tasks in a real Lua plugin, five runs of each in each arm. Plain was one `claude -p` prompt on sonnet. Orbit ran sonnet with one opus reviewer. A script checked each result, and an opus session that didn't know which arm it came from scored each medium diff.

| Task | Plain | Orbit | Orbit's cost against plain | Checks passed (plain, Orbit) |
| --- | --- | --- | --- | --- |
| Small, one function | $0.14, 9s | $0.46, 33s | 3.2x | 5/5, 5/5 |
| Medium, four files and tests | $0.22, 27s | $0.53, 56s | 2.4x | 5/5, 5/5 |

- The blind scores were about the same: 5.0 for correctness and scope in both arms, and 3.8 (Orbit) against 3.6 (plain) for tests.
- On the medium task, Orbit's worker or reviewer caught an existing test the change broke in 3 of 5 runs. Plain caught it in none. All 3 then blocked, because the worker didn't own that test file.
- `--permission-mode acceptEdits` allows no Bash, so plain couldn't run the tests.
- **Main limit:** two tasks, before Orbit trimmed the tools and skills. It hasn't been measured again. Runs where the orchestrator edited the file itself and made no task were left out (see "The command guard: what it catches and misses").

### Plain Claude Code following Orbit's process (T125)

T125. The same medium task and checks, five runs. Plain Claude Code got the shell and was told to plan, build, run the suite, have an opus subagent review the diff, and fix what it found.

| Arm | Cost | Wall | Caught the broken test | Blind: correct / tests / scope |
| --- | --- | --- | --- | --- |
| Plain, following the process | $0.51 | 255s | 5/5, and fixed it | 5.0 / 3.8 / 5.0 |
| Orbit (from T122) | $0.53 | 56s | 3/5, and blocked | 5.0 / 3.8 / 5.0 |

- So the process is what costs, and what catches the fault. What Orbit adds is that the steps can't be skipped.
- The suite caught it in 4 runs and reading the code in 1. The review never did.
- **Main limit:** one task, and no run skipped a step or needed a second review. The Orbit row was copied from T122, not run again.

## Stage hand-in, spec parsing and reviewer names

- Reading a reply as the result was fragile: a verdict was the last json block in the text, a spec was "the whole reply", and a reviewer on a model that doesn't exist answered in plain prose that looked like a finished turn. Stage agents now submit through tools (ADR 0013). Text is read only to spot a usage limit and to quote in a block note.
- Orbit opens a session's window with `expect()` before a prompt and closes it with `take()` after, so a late call from an earlier turn can't pass for the next one.
- A refused call comes back as a tool result with `isError: true`, not a JSON-RPC error. Bad argument shapes become the same kind of result.
- `parseOwnedPaths` reads only the first "Owned paths" heading, and the template's placeholder bullet starts with `<`, so a spec that echoes its prompt hides its own paths.
- A spec agent won't reliably keep a free-form "Owned paths" list parseable, so the template asks for one backticked path or glob per bullet.
- A reviewer's name is `agent/model`, or just `agent` when it uses the agent's default model, like `codex`. The orchestrator has to quote it exactly to `overrule`.
- Leaving `model` unset is safest: the adapter then uses the agent's own default.

## Threads, cards and saved chat

- Every orchestrator turn is one Orbit starts (your messages, thread replies and wake-ups), so Orbit knows where a turn answers. A thread reply answers in that thread, and everything else in the chat. Text that arrives with no turn running goes to the chat.
- Live run, 6 Dec 2026: a wake-up answered in T1's thread said the task had merged, but the user was in the chat and never saw it. So wake-ups now answer in the chat (ADR 0016).
- Thread events are saved from the TUI's model, not the engine, since answers and your replies happen there. Saves are chained on one promise: unawaited appends to the same file landed out of order in the test.
- The live tool feed isn't saved to `thread.jsonl`. Tool calls are already in `events.jsonl`, and a long build would swamp the thread.
- A message waiting on you isn't restored from `thread.jsonl` on launch: `engine.resume()` sends its card again with a new ID. The old event stays in the file but the thread hides it, since its message isn't in the model.
- A card's ID is the only key the engine and the TUI share, so a revised draft needs a new one. IDs are now `<task>-<kind>-<unique>`, and `decide` reads the kind from the middle.
- A revised spec's card reuses the first card's ID (`T1-spec`, before IDs had a unique part). Anything that finds a message by ID must skip answered ones, or it answers the old card and the new one stays waiting.
- **A chat message that starts mid-word is a split reply, not a layout fault.** A record, notice or warning that landed while the orchestrator was typing ended its chat item, so the rest began a new one further down, under its own section line. `openReply` in `src/tui/model.ts` now looks past those lines within a turn. To tell the two apart, compare `.orbit/state/chat.json` with `agent_text` in `log.jsonl`.
- A live test showed a human can press retry on two stale messages for the same block, seconds apart. Orbit now treats a block with an unchanged note as already announced until the task works again.

## Logs and state files

- When the user quits, the ACP connection closes and a pending `session/prompt` rejects with "ACP connection closed". It used to be swallowed, so the engine took the empty or partial reply as a finished turn. A prompt error now rejects, and the engine ignores anything that ends after `closeAll`.
- Agent text arrives as many small chunks. The log joins them into one `agent_text` line, written when a tool call, stop or prompt follows. A turn that dies mid-text still logs what arrived, but only at the next event.
- Two reviewers save `task.json` at once. `Bun.file(path).json()` can read the length the file had before a save replaced it, so a load got cut-off JSON and a reviewer was retried. The store writes beside the file and renames over it, and reads with one `readFile`.

## OpenTUI: layout, text and rendering

- **OpenTUI lays a frame out 8 times at most (`maxLayoutRounds`, 0.9.13).** Each layout change a hook makes while the frame draws (`onSizeChange`, a scrollbar's `change`) can cost another round. Past 8 the frame fails with `ot_scene_frame_step_with_geometry failed: LayoutLimit`, status -26. So a hook in the chat only notes what it saw, and `settleChat` in `src/tui/chat-view.tsx` applies it once, after the frame (T201). The fault was Orbit's, not OpenTUI's.
  - **The loop:** scrolled up, after a resize, a section at the edge of what's mounted drew taller than counted. That moved the scroll position, which unmounted it before its size hook could record the height, which moved the position back. Some chats failed on every frame after that. A resize that corrected many estimated heights one by one also ran out of rounds.
  - **To reproduce one:** replay a saved chat with random scrolls, resizes, tabs and new items. Messages alone never took more than 3 rounds.
- **A `render:error` listener (`CliRenderEvents.RENDER_ERROR`) stops OpenTUI opening its console over the screen.** After a failed frame it only draws again if it's running or a redraw was already asked for. Asking from inside the listener retries at full frame rate, so `handleRenderErrors` in `src/tui/run.tsx` waits 100ms first, doubling to 5 seconds.
- **The markdown grammar tags headings by level** (`markup.heading.1` to `.6`), and `SyntaxStyle` doesn't fall back to `markup.heading`. A style for `markup.heading` alone leaves every heading plain. `createMarkdownStyle` in `src/tui/lines.tsx` sets all six.
- **The markdown renderer puts a blank line between a heading and the list under it.** The spec's sections draw their own headings (`SpecProse`), so they sit like the criteria, owned paths and checks.
- **A copy skips a selected text that gives nothing**, so a blank row drawn as its own empty `<text>` is lost from it. Draw rows that copy together as one `<text>` joined with newlines.
- **A drag can't start on a `selectable={false}` element.** For something a drag may start on but that shouldn't be copied, like the gutter of `DiffLine` in `src/tui/diff.tsx`, keep it selectable and make its `getSelectedText` return `""`.
- `@opentui/solid` needs `solid-js` 1.9, not 2.x.
- `bunfig.toml`'s preload only applies when Bun runs from the repo, so `src/cli.ts` imports `@opentui/solid/preload` itself before loading the TUI.
- A full scrollbox won't shrink below its content unless it has `minHeight={0}`. Without it, it pushes siblings like the input out of view.
- `captureCharFrame()` can't show a wrap, since a wrapped or clipped line looks like any other. To catch one, walk `renderer.root` and compare each text renderable's `virtualLineCount` and `width` to its `plainText`. Class names carry a suffix, like `TextRenderable2`.
- A `wrapMode="none"` line that's too wide clips with no `…`, so a one-line element needs its own truncation.
- A column that's taller than its space shrinks its one-line texts to height 0. Rows vanish, and headers turn into the blank line of their margin, which looks like a Solid insert bug. Put a list that can grow in a `<scrollbox>` with `minHeight={0}`.
- `captureSpans` joins neighbouring cells with the same colours, so two `<text>`s can come back as one span.

## The chat: what moves its scroll position

- The chat snapped to the bottom while you read back because of our own `scrollTo`, not OpenTUI's follow or a re-render. Solid's `on(deps, fn)` reruns `fn` whenever anything `deps` reads changes, even if `deps` returns the same value. Counting your messages with a `filter` over `s.items` reran it on every new item. Put such a value in a `createMemo` first.
- **Three things moved a chat you'd scrolled up, and T155 (#341) started none of them.**
  - **Resize.** A resize rewraps the chat, so the same `scrollTop` shows other lines (100x30 to 70x24 jumped about 14 lines). The chat view (`src/tui/chat-view.tsx`) anchors the node at the top of the view with the scrollbox's `anchor(node)` on a size change and releases it in `afterLayout`. At the bottom, sticky scroll already holds through resizes. An anchor holds a row offset, so a message cut near its end can wrap shorter and leave the view: `scrollToPlace` then cuts it at the same share of its height (T292).
  - **Visiting the Tasks tab.** The chat's scrollbox is hidden there (`visible`), and a hidden box has no height, so its scroll clamps to the top. Coming back also ran the plan question's `scrollTo(Infinity)`, because `asked()` is undefined off the chat screen. Now the place is read as the box hides and put back after the second `afterLayout` (a scroll in the first is undone). The place is the line at the top, not a row number, since the width can change while the chat is hidden (T292). A terminal too small to draw hides the chat too. The plan-question effect jumps to the bottom only when the question is new, or answered or closed in the chat, and a question that comes back into view isn't scrolled to again.
  - **Visiting the Orbit tab (T292).** Orbit has no task panel, so the chat under it got a new width on the way in and out. The resize anchor was then set on a hidden chat, and it came back at the bottom. The chat now keeps the width it has beside the panel (`linesWidth` in `App`), so nothing is resized.
  - **Hold the line before the heights change (T292).** A new width changes every estimate, so the old `scrollTop` maps to other sections and the one you were reading is unmounted before any effect runs. So `heights` calls `holdPlace` first, and `mounted` follows the held place until the chat is back on it.
  - **Ruled out.** Plain notices, streamed text, tool folds, the spinner, warnings, and fenced code and diff blocks above the view all leave the rows unchanged (tests). No other `scrollTo` runs unasked. The T41 `on(deps, fn)` pattern isn't repeated: the `scrollTo` effects watch a memo or a key. Answering a plan question still jumps to the bottom, on purpose.

- **An open plan question is drawn under the sections, not in one (T344).** It's the last item, so each new item moves its index. In a section, `Index` would redraw it on every notice. `sections` leaves it out, and it's always mounted, so `findDescendantById` finds it however far you scroll.
- **Read back into a question taller than the chat, output above it pushed its lines down.** `holdPlan` keeps `chat.anchor(question)` set while its first row is off the top, and lets go at the bottom. An anchor stays set across frames and doesn't fight the user's own scrolling. A scrollbox has one anchor at a time, so the resize takes it over and `holdPlan` sets it again.
- **`setStore` merges a plain object into the one at that index.** `set("items", i, item)` over an item of another kind keeps the old one's keys. Assign it inside `produce` instead.

## Typing lag: slow model updates and long chats

The TUI's input sometimes stalled while agents streamed. Every run now logs each event-loop stall over 50ms as `tui stall { ms, during? }` in `.orbit/state/log.jsonl` (`watchStalls` in `src/log.ts`, started by `startRuntime`). `during` names the slowest `timed(label, fn)` step since the last check, such as `watcher`, `ThreadScroll read`. It's best effort: a stall in untagged code has no `during`.

- **Cause:** every streamed chunk was applied to the model at once. Each `threadStream`/`feed` call re-ran what reads the thread (all the items rebuilt, the list diffed) inside the call. It showed as `during: feed` and `threadStream`, and it grows with thread length.
- **Fix:** `src/orchestrator/coalesce.ts`. `runtime.ts` applies a text chunk at once, but if that took over 8ms, the chunks after it wait up to 50ms and are applied together. Replayed chunks are never held. Anything that isn't a text chunk (a tool call, a notice, a thread event, the end of a turn, a chat save, a stop) flushes first, so order holds. The stalls left are mostly frames.
- **Measured and not a cause:** the 2s watcher (usage, baseline, halt file), `ThreadScroll`'s 100ms read, the spinners and the sync store calls, whose writes are small files.
- **Not checked:** a live agent run. The stalls were reproduced in `testRender` with seeded and saved chats.
- **A list the rail reads per row must be a memo.** `m.taskGroups()` was a plain function, and each rail row read it through `idWidth` and `asked`. With 111 tasks a thread switch took about 175ms, and up to 900ms. The memo in `App` brought it to about 8ms.

### A long chat froze the TUI (T155)

Enter took 1-2s in a long session. `tui stall` lines came every 2-3s with no `during`, more often as the chat grew.

- **Cause:** two things, both growing with the chat.
  - Each folded tool line in `ChatLine` (now in `src/tui/chat-view.tsx`) filtered all `s.items` for its turn. Each line reran on any change to any item, so every new notice or tool call paid for all of them inside the call (`model.notice` itself).
  - `model.say`, `notice`, `warn` and `shell` added an item by replacing the `items` array. That tells every item's signal it changed, so every line's `Switch` re-evaluated.
  - Smaller: `sections` handed `Index` fresh objects every time, so every section and entry redrew. `sectionParts` was quadratic in sections. `newestFold` re-parsed every earlier reply's Markdown on each chunk until it found a fold.
- **Fix:** the folded lines read one `toolsByTurn` memo, built once. `model.push` sets the next index, or the last two when a plan question is open, so the array stays. `reuseSections` keeps the old section and entry objects when they didn't change. `partsTurn` is one backwards pass. `newestFold` keeps each reply's fold by its text. The slow steps are in `timed`: `chat sections`, `chat tools`, `chat fold`, so a future stall names them.
- **Test:** `test/chat-scale.test.tsx`. It fails on the old code.

### The chat draws only the visible part (T160)

- **How it works:** the chat's `<scrollbox>` mounts only the sections within one screen above and below the viewport (`visibleRange` in `src/tui/chat-view.tsx`). One blank box of the summed height stands in for everything above, and one for everything below, so there are no per-section stand-ins and the layout walks about 20 sections, not 750. A section's height is measured when drawn (`onSizeChange`) and kept by index. One never drawn is estimated from its text (`wrappedRows`). Measures reset when the width or `showTools` changes, and an estimate is kept with the width it was made for (T292).
- **Scroll position:** `settleChat` reads `scrollTop` after a frame where the scrollbar's `change` or a size change fired. At the bottom the top is `Infinity`, so the window is the tail and following stays exact (the last sections are always real). Reading back, a section above the viewport that measures other than its estimate scrolls the box by the difference, so the text you read stays put. A small jump is possible while scrolling quickly over sections never drawn.
- **Copy:** a drag-select copies only what is mounted, as a scrollbox selection does today.
- **Not covered:** a chat with one section of thousands of entries still draws them all.
- **Tests:** `test/chat-scale.test.tsx`, and `test/chat-view.test.tsx`, which draws the chat view on its own.

## cmd+up and cmd+down as `super` (T107)

- **OpenTUI already asks for it.** `createCliRenderer` builds the kitty keyboard flags from `useKittyKeyboard ?? {}`, so with no option it still sends disambiguate + alternate keys. A terminal that speaks the protocol reports cmd as the `super` modifier (`key.super`, binding string `super+up`). `src/tui/run.tsx` needs no change, and no existing key changes. In `testRender`, pass `kittyKeyboard: true` or `mockInput` sends no `super`.
- **Checked live:** only that Ghostty is installed here. Its default keybind list (`ghostty +list-keybinds --default`) binds `super+home` and `super+end` (scroll to top and bottom) and nothing on `super+up` or `super+down`, so those reach the app. Rex was not driven by hand: not checked.
- **Only read about (not run):** Terminal.app has no kitty protocol and keeps cmd+arrows for its own scrollback, so Orbit never sees them. iTerm2 (3.5+) and kitty support the protocol, but their own key mappings (iTerm profiles, kitty's macOS `cmd+up`/`cmd+down` scroll defaults) win over the app unless you remove them. WezTerm ships with the protocol off (`enable_kitty_keyboard = true` turns it on). Treat all of these as unverified.
- **So the fallback keys matter.** `Home`, `End`, `PgUp` and `PgDn` work in every terminal, and the `? keys` list shows both.

## Tree-sitter highlighting outside `<markdown>` (T238)

- `getTreeSitterClient().highlightOnce(code, filetype)` returns `[from, to, group]` in string indices, injections included (markdown's fenced code and inline styles). Where ranges overlap, the narrower one and then the later one should win.
- A local parser is added with `addFiletypeParser`, even on a client that has already started: absolute paths to the `.wasm` and `highlights.scm`. A `highlightOnce` after it uses the new parser. Orbit ships none and downloads the ones in `src/tui/parsers.ts` when `tui.downloadParsers` is on.
- `<markdown>` uses the shared `getTreeSitterClient()`, and looks up a fence's language name there. A parser added to it can change fenced code that `<markdown>` draws, so downloaded ones go to a separate `TreeSitterClient`.
- A filetype's `queries.highlights` files are joined in order, and the later of two groups on the same text wins. So a grammar's query can be corrected with a second file, and the first stays as downloaded. Python's tags `and`, `or`, `not`, `in`, `is`, `is not` and `not in` as `@operator`, which has no colour, so Orbit's second file tags them `@keyword.operator`.
- A parser that can't be loaded gives `highlightOnce` a `warning` and no `error`.
- Grammars name the same thing differently: Lua tags `if` as `@conditional`, `for` as `@repeat` and `obj:method` as `@method`. A group with no entry in `syntaxIndexes` (`src/tui/theme.ts`) draws as plain text with no error, so check a new parser's query against it.
- `DiffRenderable` has no changed-word colours and takes a whole unified diff, so it can't draw one picked line or a block that skips lines. `src/tui/diff.tsx` draws its own rows.

## The terminal: colours, theme changes, status and other programs

- **`renderer.suspend()` hands the terminal to another program, and `resume()` takes it back (T245).** Checked with real Neovim in a pty: Orbit writes nothing in between, every key goes to Neovim, and the next frame is a full one. `suspend()` throws until the terminal is set up, so a test calls `renderer.setupTerminal()` first. `setProgramStatus` can still be called while suspended, so `terminalWrites` in `src/tui/editor.ts` holds the status back.
- **Vim passes ctrl+z on to every program on the terminal, so it stops Orbit and its agents too, until `fg`.** Neovim, run the same way, didn't. Neither passes on ctrl+c. An editor that does would reach Orbit, which ignores it while an editor has the screen, and the supervisor, which quits on the second one. `sh -mc` doesn't put the editor in a group of its own reliably: macOS `sh` leaves it in Orbit's, and after `dash` Orbit can't set raw mode.
- `renderer.getPalette()` gives the terminal's own background and text colour. Don't hard-code a darker band for dark themes: a light theme needs it darker too, so step the background toward the text colour instead.
- Text defaults to white, not the terminal's foreground. Read the terminal's colours with `renderer.getPalette()`.
- The renderer handles Ctrl+C itself unless `exitOnCtrlC: false`, in the test renderer too.
- OpenTUI emits `theme_mode` (`CliRenderEvents.THEME_MODE`) when the terminal reports a light or dark switch (mode 2031 reports), and clears its own palette cache first. The event carries only the mode, not colours, so Orbit queries `getPalette` again. It still calls `clearPaletteCache()` before, which is harmless. Terminals that don't send the report never switch live. Not checked in a live terminal.
- Colours were already Solid stores, so a re-read repaints everything. Only the Markdown `SyntaxStyle` is native and needed rebuilding. The old one is destroyed a frame later, because markdown still points at it during the update.
- The terminal's palette reply can miss the 300 ms timeout on a reload, while the new process is busy rejoining. `getPalette` then resolves with nulls or only some colours. Orbit keeps the last reply in `.orbit/state/palette.json`. A reload, or a restart that `bin/orbit` relaunched, fills the gaps from it. Any other start may be in another terminal, so it deletes the file. On every start Orbit then asks again, up to 8 times in all and half a second apart, until it gets the background, the text colour and all 16 ANSI colours. The later tries wait up to a second for a reply. OpenTUI drops a reply that arrives after `clearPaletteCache()`, so the wait has to be longer than the terminal's delay.
- OpenTUI already speaks OSC 7501: renderer.setProgramStatus({ state, app, kind, message }) encodes it (base64 message) and writes it in order with the frame, so Orbit writes no raw escapes.
- Not verified in a live Rex tab: whether it shows the msg text, or reads the process name for the icon.
- Bun ignores `process.title` on macOS: `ps` still shows `bun`. A symlink to bun shows `bun` too. Only a hard link or copy named `orbit` changes the name, so `bin/orbit` execs one (6 Dec 2026).
- OpenTUI has no public way to write raw bytes: its native session writes frames straight to stdout. Orbit's notifications (OSC 9, OSC 777, BEL in src/tui/notify.ts) go out with one `process.stdout.write` of a few dozen bytes, which lands between frame writes in practice. If one ever splits a frame's escape, move it behind a renderer API.

- **What a reload does to the terminal (T400, OpenTUI 0.9.13, recorded in a pseudo-terminal).**
  - `destroy()` leaves the alternate screen even with `clearOnShutdown: false`, and so does OpenTUI's `exit` listener. A process has to be killed for its screen to stay up.
  - `process.exit` in Bun puts the terminal's settings back to those it started with, so echo comes back. `SIGKILL` leaves them raw. A process started on a raw terminal takes raw as normal, and leaves it raw however cleanly it quits.
  - `createCliRenderer` enters the alternate screen, which clears it even when it's already up. `screenMode: "main-screen"` doesn't, but it writes a screen's worth of newlines first. Put the cursor at the top before it, or they scroll the screen.
  - In that mode OpenTUI doesn't probe for the terminal's explicit character widths, so it doesn't use them after a reload. Only kitty has them.
  - Each start pushes a kitty keyboard mode. Leaving the screen has to pop them all, not one.
  - After `process.stdin.pause()`, later keys stay in the terminal for the next process that reads it. Keys sent every 7 ms across a reload came through whole and in order.
- **A renderable's `onSizeChange` fires only once it's drawn.** One off screen in a scrollbox has its real `height` after the layout, but no event says so. A thread's folds read it after the next frame, or the thread would be short until you scrolled past them.
- **A scrollbox with `stickyScroll` follows its end until something calls `scrollTo`,** and a call that moves nothing counts. So a new box meant to stay at the top still needs one.

## Pasted images

- A terminal sends no image bytes in a paste: copying an image and pressing cmd+v gives OpenTUI an empty `PasteEvent`. So Orbit reads the clipboard itself (`src/tui/input/clipboard.ts`, `osascript -e 'the clipboard as «class PNGf»'`, which prints `«data PNGf<hex>»`). Dragging a file from Finder pastes its path as text, quoted or backslash-escaped.
- `onPaste` on the `<textarea>` runs before the default insert. Calling `event.preventDefault()` stops the text going in, but the clipboard read is async, so Orbit only prevents the default when the paste is empty or names an image file. Other text pastes as usual, so copying cells from a spreadsheet (which also puts a PNG on the clipboard) pastes the text.
- An agent says it takes images with `agentCapabilities.promptCapabilities.image: true`.
- Checked with `probeAgent` on 2026-12-07: claude-agent-acp and codex-acp both advertise images, on ACP v2. On v1, claude-agent-acp 0.120.1 and `agy` 1.6.7 do (2 Jan 2027). Not checked: that either model reads the image it's sent.

## Git, worktrees and branches

- `git status --porcelain` without `-uall` lists a new folder (`src/`), not the new files in it. The owned-path backstop read that, so a task owning `src/new.ts` in a new folder failed its checks every round. It now lists each file.
- A clone's `refs/remotes/origin/HEAD` is set when it's cloned and never follows the remote. In the test repo it named a branch deleted long ago, so a PR targeted it. Orbit asks origin (`git ls-remote --symref origin HEAD`) first.
- A parent task's PR is squash-merged, so its commits land on main as one new commit. A child built from the parent's branch still carries the originals. Rebasing with `--onto origin/main <task base>` replays only the child's own commits. Stacking a PR on the parent's branch fails once GitHub deletes it ("Base ref must be a branch").
- A new worktree has only tracked files: no `.env`, virtualenv, submodules or installed packages. So a check can fail there for a reason the worker can't fix.
- User settings load into every Claude Code session, headless workers included, so a user's permission rules can deny `git commit` ("Permission denied: [Destructive or Unwanted Actions]"). A worker can't be relied on to commit. Orbit's code stages and commits instead, within owned paths.
- Task IDs start again at T1 in a fresh state folder, so a new task can get an old run's branch name. The branch is still on GitHub with other commits, the push is rejected as non-fast-forward, and the task blocks. Orbit now checks local, remote-tracking and `git ls-remote` branches and adds -2, -3 and so on.
- A failed git or gh command used to surface only as "Failed with exit code 1". The error now names the command and git's own reason line, without its hints.
- Concurrent `git worktree add` in one repo races: one reads the other's half-written `.git/worktrees/<id>/` and dies with `failed to read .git/worktrees/T2/commondir`. The queue starts tasks in parallel, so it blocked real tasks and showed in CI as 15s test timeouts.
- `git fetch` and `git branch` die on a half-written entry too. A failed fetch would start a task from local HEAD.
- Orbit runs `worktree add`, `worktree remove` and `fetchBranch` one at a time per repo (`oneAtATime` in `src/tasks/git.ts`). The queue is in-process, so two Orbit processes on one repo can still race.
- `gh api` fails the same way for a branch with no protection and for a user without admin access, so "can't read required checks" and "none required" look alike from outside.
- Some GitHub plans refuse draft PRs on private repos. Not reproduced.
- `git commit -q` with nothing to commit still prints "On branch ... nothing to commit" to stdout. Bun's `$` shows that unless the call has `.quiet()`.

## Checks that hang or leave processes running

- A `bun run test` check in T108 hung for 16 hours (9 Dec 2026). One bun test worker sat stopped (macOS state `T`) in its own process group on Orbit's terminal, and the check had no time limit, so the task stayed at build with no card. Quitting Orbit left it running. What stopped it isn't known: it didn't happen again under a pseudo-terminal. A check now runs in a session of its own with no terminal, gets `checks.timeoutMinutes`, and is stopped with its process group on timeout, on quit and on reload.
- A check that leaves a background process running keeps its output pipe open, so reading the output waits for that process. Orbit stops the check's process group as soon as the check exits, then reads the output.

## Unix sockets and processes: the supervisor and headless

- Bun's `socket.write` on a unix socket takes only what fits: 8192 bytes of a 4 MB write. The rest is gone unless you keep it and send it on `drain`. It doesn't throw.
- `Bun.listen({ unix })` fails with `EADDRINUSE` when any file is at the path, live socket or not. `stop(true)` removes the socket file, but a killed process leaves it.
- `Bun.serve({ unix })` closes a request that sits idle for 10 seconds, with the same default as over TCP, and the types won't take `idleTimeout` for a unix socket. So `say` and `reply` don't hold one request open: they start the turn and ask for its answer in calls of at most 8 seconds.
- A unix socket path can't pass about 104 characters on macOS. `orbit serve` refuses a repo whose `.orbit/state/orbit.sock` is longer than 100.
- The agent sessions' SIGTERM handler calls `process.exit(0)` first, so `orbit serve` also removes its socket and `serve.json` in an `exit` handler.
- `fetch(url, { unix: path })` needs a URL with a host (any name works, Orbit uses `http://orbit`). A dead socket throws a connection error, which the client reports as "no serve running".
- `solid-js` loads its server build when Bun runs without the OpenTUI preload (as `orbit serve` does). The model's store works there, since nothing in the headless run needs a reactive effect.
- **A Solid memo outside the TUI never updates.** Without the TUI, `orbit serve` and the supervisor's child load Solid's server build. There `createMemo` works out its value once and keeps it. Memoise in components, never in `src/tui/model.ts`, which runs headless too.

### The orchestrator's link (T364, 29 Dec 2026)

Run through `orbit serve` in a scaffolded repo, with Claude in every role and Antigravity as the reviewer.

- **Before:** a plain POST to `/mcp` on the running Orbit ran `list_tasks`, with no token.
- **The first reload onto the token,** in the middle of an orchestrator turn: Claude's session closed and resumed in about a second, with its context. It carried on, called `list_tasks` and gave back a word from before the reload.
- **After it, after a second reload and after a restart:** the orchestrator called `list_tasks` each time. `/mcp`, `/mcp/wrong` and `/anything` answered 404 to `tools/list` and `tools/call`.
- **The token** was in no line of `log.jsonl`, no file under `.orbit/`, no process's arguments and none of the files Claude Code kept for that repo in `~/.claude/projects` and its cache. The Claude adapter gives Claude its MCP servers over stdin.
- **A task** went through its spec, build and an Antigravity review, then stopped at opening the PR, which needs GitHub.
- **`/knowledge` takes calls from any local process.** A plain POST saved a note, which agents would later read.
- **Not checked:** Codex. Whether it puts the link in its arguments, logs or files is unknown.

## Tests: speed, fake agents and git

- A fake ACP agent is a few dozen lines of newline-delimited JSON-RPC on stdio. `SessionOptions.command` swaps it in for the adapter's bin, so session tests need no live Claude or Codex. It covers Orbit's side of the protocol only, not what the real adapters send.
- Claude Code refuses a bare `sleep 25` from its shell tool and ends the turn asking what to do. A test that needs a long command should use something like `bun -e "await Bun.sleep(25000)"`.
- A full run takes 128 to 141 seconds on a rested 10-core M1 Pro with no other test suite running, and up to about 320 straight after other runs (30 Dec 2026). See "What made a full run slow" below.
- `--timings` made no clear difference on the Mac. So `bun run test` doesn't use it.
- CI splits the test files over 4 jobs with `--shard=<n>/4`, and uses `--timings=test/timings.json` to even them out. Without it, Bun deals the files out in name order, and the slow ones bunch up.
- `test/timings.json` holds times from GitHub, because times from the Mac balance the jobs badly there. In two CI runs, Mac timings gave jobs of 75 to 185 seconds of tests, and GitHub's gave 111 to 141. Each job runs its files in parallel, so that isn't how long a job takes.
- Starting git costs about 5 to 8ms of CPU on a Mac. Git starts are the biggest part of a full run's CPU. T321 cut them from 50,141 to 40,619.
- To count git starts, run `GIT_TRACE2_EVENT=<file> bun run test` and count the `start` events. A `sid` with a `/` in it is git starting git, such as a fetch.
- A test file missing from `test/timings.json` still runs in exactly one shard, and a deleted file left in it does no harm.
- `bun test --parallel` spreads files over the cores, but runs the tests inside one file in turn. One long file sets the length of the run, so split it by feature and put its helpers in `test/fixtures/`.
- Each test file loads its modules afresh. `@opentui/solid/preload` compiled the whole TUI again for each one, about 1.4s of CPU. `test/solid.ts` keeps the compiled files, keyed by their contents, in the folder `tempBase()` picks. On a Mac that's the user's cache folder, or the temp folder when it can't be written.
- When you need HEAD and the dirty files at the same moment, call `headAndDirty`, not `headSha` and `dirtyFiles`. One `git status` answers for both.
- With no remote, `git ls-remote origin` takes `origin` for a folder and starts a second git before it fails. So `remoteHead` costs one start more there, and one less in a repo with a remote.
- These reads must stay fresh. Never keep their answer from before a turn, a hook, a check or a git write:
  - Owned paths: the dirty files in `beforeTurn`, `revertOutside` and `commit`, and the committed files in `check`.
  - What a turn moved: HEAD, the dirty files and origin's branch in `unmoved` and `untouched`. `unmoved` asks origin first, because it can be slow, then reads HEAD and the dirty files together.
  - The merge gate: everything in `src/merge/` that feeds it.
- Only where a checkout's git folders are is kept between calls (`gitDirs`).
- `test/preload.ts` gives each test file its own small temp folder as `TMPDIR`, in the folder that `test/temp-base.ts` picks. So make temp folders with `tempDir("orbit-")`, not under `/tmp`. Keep their names short: a unix socket path has 100 characters.
- Make a test repo with `initRepo`, `initBare`, `initWithOrigin` or `fromSeed` from `test/repo.ts`. They run git once per file, then copy.
- The TUI keeps the terminal's palette between tests in a file. Some tests in the old `tui.test.tsx` only passed because an earlier one had set a dark background. A test that needs it calls `darkTerminal()`.

### Folders the tests left behind (T405, 30 Dec 2026)

Make a temp folder in a test with `tempDir("orbit-x-")` from `test/temp.ts`. It's deleted when the file ends, whether its tests pass or fail. For an exact name, give the start of a full path: `tempDir("/tmp/not-orbit-")`.

`test/preload.ts` gives each test file a `TMPDIR` of its own. When the file ends, any folder in it that `tempDir` didn't make fails the run, by name, and is deleted. So does a folder a test made with `mkdtemp` straight in `/tmp`. Another process's folders are never looked at.

One full run used to leave about 2,850 folders. What left them:

| Folder | Left by | Each run |
|---|---|---|
| `rc-*` | `test/workflow.test.ts` never deleted them | 354 |
| `ra-*` | `test/autonomy.test.ts` never deleted them | 120 |
| `not-orbit-*`, `orbit-abcdef12-t*` | `test/git.test.ts` put its folders in a list that nothing deleted. The doctor and guard tests cleaned up | 1 each |
| `orbit-<hash>-T<n>` | `test/engine-places.test.ts` runs engines in processes of their own, where the preload's spy can't see. Each run left 9 for T1, 9 for T2 and 6 for T3, and `/tmp` held them in that ratio hour after hour | 24 |
| The rest, in the system temp folder | About 90 files and fixtures with no clean-up | about 2,350 |

- **The system temp folder was the worse one.** On the user's Mac it held 506,481 entries, against 126,003 in `/tmp`.
- **Bun starts slowly beside that many.** A one-line script took 13.3 seconds to run from a folder in the system temp folder, and 0.1 seconds from the worktree. The machine was busy with other test runs.
- **Listing `/tmp`** took 14.6 seconds with 126,003 entries. After most of it was cleared, 13,684 took 0.3 seconds.
- **`Bun.spawn` with no `env` passes on the environment the process started with**, not `process.env` as it is now. `$` and `node:child_process` pass on the current one. So the preload gives `Bun.spawn` the new `TMPDIR` itself.
- **A deleted folder can come back.** An engine that a test didn't wait for goes on saving its task, and makes the folder again. The clean-up tries for a second, then fails the run. Stop what the test started, as `test/fixtures/queue.ts` does for a merge waiting on checks.
- **The extra folder makes paths 4 characters longer.** Orbit refuses a socket path over 100 characters, and a Mac's temp path is long. So a repo that runs `orbit serve` needs a short name.
- **A killed run cleans up nothing.** After a `kill -9` or a time limit, its folders stay.

Orbit itself can leave folders too. `src/` wasn't changed for this:

- `orbit-hook-*`: Orbit deletes an Antigravity session's hook folder when the agent exits. If Orbit quits first, it stays. A script that started a session with the fake agent, then called `process.exit(0)`, left one. The user's temp folder held 26.
- `orbit-<hash>-T<n>.old-<uuid>`: a task's folder is renamed, then deleted without waiting. Quitting in between leaves it until that task's folder is next deleted. `/tmp` held a few.

### What made a full run slow (T403, 30 Dec 2026)

The user's temp folder was full, and Bun reads all of it. The sandbox tests made that worse, but they weren't the cause.

- When Bun starts a script, it lists the folder it's in and every folder above that. Most tests start Buns in a temp folder: fake agents, a fake srt, `orbit` itself.
- The Mac's temp folder held 495,343 entries, nearly all `orbit-*` folders that earlier test runs left. `/tmp` held 124,616, of which 113,156 came from `test/workflow.test.ts` and `test/autonomy.test.ts`. 75 of the 118 test files that made temp folders deleted none.
- One `bun -e 1` there took 1.3s of CPU, nearly all in the kernel. In a small folder it takes under 10ms.
- Buns that list one folder at the same time wait for each other. So a run got far slower than its CPU use says, and a single start once took over 3 minutes. That's why files passed alone and timed out in a full run, at a load average of only 5.
- The sandbox tests start 3 or 4 Buns for each session and check, so they paid this most often: 37% of the test time with a full temp folder, and 8% with a small one.
- Emptying the temp folder fixes it too, but only until it fills again.

| Full run | Time | CPU, user and kernel | Result |
|---|---|---|---|
| Before, `/tmp` and the temp folder full | 2,646s | 487s, 2,957s | failed, many 120s timeouts |
| Before, `/tmp` emptied | 1,784s | 1,318s, 2,655s | 10 failed |
| Before, `/tmp` emptied, quieter machine | 866s | 1,122s, 2,244s | passed |
| After, back to back | 167s, 185s, 235s | 639s, 556s to 858s, 736s | all passed |
| After, back to back | 322s, 204s, 270s | 789s, 677s to 944s, 801s | the first failed one test, the others passed |
| After, with that test fixed, each on a rested Mac | 141s, 128s, 128s | 442s, 393s to 502s, 441s | all passed |

- The Mac's cores slow down when full runs follow each other. A fixed loop that costs 1.04s of CPU on an idle machine cost 3.0s in the 270s run. After two quiet minutes it averaged 1.3 to 1.5s in a run. That fits heat, but macOS reported no warning, so it isn't proven.
- The 322s run failed "a held PR offers w, which opens its walkthrough in the thread's place until w or esc". Its page has 33 lines and the test's terminal showed 32, so the last line was there only until the page was measured. The test's terminal is now taller.
- An earlier run, with another suite going, failed two more. "a thread scrolled up with ctrl+u..." counted new lines as unread once it took over a second. "a reading that fails or hangs counts as room..." read the log before its background write had landed. Both are fixed in the tests.

How to measure it:

- `ls -f "$TMPDIR" | wc -l` counts what's there. A count that takes seconds is the problem itself.
- `cd "$TMPDIR" && bun -e "console.log(process.cpuUsage())"` gives what one start costs there, in microseconds.
- `bun test --parallel --reporter=junit --reporter-outfile=<file>` gives the time of each test. Add them up for each file.
- `/usr/bin/time -l` in front of it gives the CPU. Kernel time well above user time means folders or locks, not tests.
- `sample <pid> 1 1 -mayDie` on a Bun that's slow to start shows where it is. This one was in `__getdirentries64`.
- Time a fixed loop with `process.cpuUsage()` during the run and after it. If it costs much more during the run, the cores have slowed. Wait two quiet minutes before each run you compare.
- Run it outside an agent's own sandbox, and write down `uptime`. Another worktree's suite doubles the time.

When a new test should fake the sandbox's waits:

- `skipSandboxWaits` in `test/fixtures/srt.ts` keeps one check of srt for each machine, set of sites and `FAKE_SRT`, and doesn't wait for macOS's log. Use it in a test of the engine, or one that runs several checks or failing sessions, where the sandbox is only the setting.
- Leave it out of a test about the check of srt, about what macOS's log reported, or that changes srt's files part way. A real check costs about 0.2s and the log's wait is 0.4s, so one of each is fine.

### Log readers left running (T403, 30 Dec 2026)

- Eight `/usr/bin/log stream` processes had no parent. They came from scripts an agent wrote to try the sandbox, not from the test suite or from `orbit`. Each script loaded `src/tasks/git.ts`, ran a sandboxed check and called `process.exit`.
- The reader was killed by a timer 800ms after the check, or by an exit handler in `src/acp/session.ts`. Those scripts exited before the first and never loaded the second. An Orbit that was killed left its readers the same way, for up to a day.
- Now a shell holds the reader and waits on a pipe from Orbit. The system closes the pipe however Orbit ends, and the shell then kills the reader. `test/log-reader.test.ts` covers it.
- A process that has to end with Orbit can use the same pipe. An exit handler doesn't run when Orbit is killed.

### Tests and the enclosing repo

- `bun test` used to abort a stopped rebase in the worktree it ran in (T14, T26). Two `overrule` tests (now in `test/engine-review.test.ts` and `test/mcp.test.ts`) saved a task with no `worktree`. The overrule opens the PR in the background, so `Engine.merge` ran git with `cwd: undefined`. Bun's `.cwd(undefined)` means the process cwd. There it fetched from origin, ran `git rebase --abort`, tried a rebase of its own, then restored dirty files. Both tests passed.
- It only bites in a linked worktree. There `git rev-parse --git-dir` is absolute. In a plain clone it's `.git`, and `join(undefined, ".git")` throws first, so a clone can't reproduce it.
- The test log goes elsewhere, so `.orbit/state/log.jsonl` shows nothing. `GIT_TRACE2_EVENT=<file> bun test` records every git command and the repo it ran in.
- Rule for tests: never run git code where the cwd could fall through to the enclosing repo. Give every task that can reach a git step a `worktree` in a repo the test made.

## The sandbox on Linux (T418, 31 Dec 2026)

`srt` 0.0.84. The first list comes from its code and from running the real `srt` on a Mac, told it was on Linux, with stand-ins for `bwrap` and `socat`.

- **The worktree is mounted to read, over what may be written.** `srt` mounts the allowed writes, hides `.orbit/`, mounts the writes again, then mounts the working folder read-only on top. A worker in `.orbit/` can then write nothing.
- **`allowLocalPorts` does nothing.** The sandbox has a `localhost` of its own, and `srt`'s proxy refuses `localhost`.
- **It leaves empty files behind when it's killed,** such as `.bashrc` and `.mcp.json`, one for each name it shuts that wasn't there.
- **`bwrap` takes 9,000 words, and `srt` counts them before Orbit adds its own.** Measured with stand-ins: each owned path takes 9, each committed `.vscode` kept shut 15, each saved session kept shut 3, and `srt`'s own arguments about 150. A command longer than about 127KB has its mounts in a file.
- **A mounted file can't be replaced, deleted or renamed.** Writing in it works. A file that's replaced from outside, as a rebase does, leaves the sandbox with the old one.

**Through Orbit on a Mac** (`scripts/sandbox-live-test.ts`, with Claude in every role, then with Antigravity reviewing): both passed. Every role ran inside and did its job. A resumed orchestrator was inside, with its conversation. No process or file was left.

- **Claude Code's permission check refused the test's own script.** It tries writes the sandbox should refuse, and the spec agent and the worker were told `Permission denied: [Unauthorized Access]`. So no agent is asked to run it. The test runs it in a second sandbox with a copy of the session's policy. That shows what the policy refuses, not what the agent tried.
- **A failed command's output can be missing from Orbit's log.** The orchestrator's `tool_update` had `detail: ""`, though its output reached the agent.

**Through Orbit on a real Linux machine:** the same script passed on Ubuntu 24.04.5, x86_64, run by the user with Claude in every role.

- The orchestrator, spec agent, worker, check and reviewer each ran inside and did their job. An agent hands in through Orbit's port, so the relay works.
- All 7 tries under each one's policy were refused, the local port included, which a Mac leaves open to a worker and a check. Nothing that was tried was on the disk.
- A resumed orchestrator was inside, with its conversation. No process or file was left.
- A made-up Claude login that had run out gave `Failed to authenticate. API Error: 401 OAuth access token is invalid.`, and `srt` blocked no other site. It doesn't show what happens when a real login runs out in the middle of a session.

**A second run, on the head of PR #601,** had the changes made in T418's review: a new path owned by its bare name is a file and never a folder, and at most 700 paths are open, down from 1,000. Every role was held and did its job. No process was left, but one `orbit-sandbox-*` folder was, so the run ended in FAIL. Nobody saw what was in it. The likely cause is [below](#a-sandbox-folder-left-behind-t422-31-dec-2026).

**Not checked:** Antigravity, Codex and added agents on Linux, any Linux but Ubuntu 24.04, a task that owns over 700 files, and a rebase in the middle of a real worker's session.

### A new folder that became a file (T434, 1 Jan 2027)

A task that owned `docs/assets/` before the folder was there got an empty file, and its worker couldn't make the folder. It was reproduced on a Mac by calling `openOwned`.

- **The `/` was lost before the sandbox saw it.** Reading a spec took `/` and `/**` off the end of each owned path, and `add_owned_paths` took off the `/`. A bare name is made as a file (ADR 0084). Adding `new/` to a task that owned `new` did nothing, because the two looked the same.
- **A folder is now saved as `new/`,** however it was written. It isn't saved as `new/**`, because `isOwned` reads a path with a `*` as a glob, and `src/[id]/**` then doesn't cover `src/[id]/page.tsx`.
- **An empty file left at `new` by an Orbit that was killed would have kept the folder out.** It's removed when the task owns `new/`. One that's in use, or that has anything in it, stays.

**Not checked:** the fix hasn't been run in the sandbox on a real Linux machine. `bun scripts/sandbox-live-test.ts` is the script to run there.

### A sandbox folder left behind (T422, 31 Dec 2026)

Two faults could each leave an `orbit-sandbox-*` folder when Orbit quit. Both were reproduced on a Mac, in `test/sandbox-quit.test.ts`, and fixed. Which one left the folder on Linux isn't known.

- **Bun's `rmSync` can leave a folder and throw nothing.** With `recursive` and `force`, on Bun 1.4.5, it returned as normal while another process made and deleted files in the folder, and the folder was still there in 18 of 30 tries. Orbit deletes a session's folder right after it signals the agent, while `srt` is still removing its sockets from it. That fits both folders seen, and the empty one on a Mac. Orbit now tries again until the folder is gone, for up to 2 seconds.
- **`process.exit` skips a `finally`.** A check of the sandbox deleted its folder only there, so a quit in the middle of one left it. That folder is now on the same list as a session's.

`scripts/sandbox-live-test.ts` now says what kind of folder was left, and names the files in it.

## gh's login runs out in the sandbox (T436, 1 Jan 2027)

`gh` can't renew its login from inside the sandbox. It says it skipped the refresh, and then each call fails with HTTP 401.

**Decided: Orbit doesn't open `gh`'s folders, and doesn't suggest it.** The orchestrator, the chat and the guide say to run `gh auth status` in a terminal outside Orbit, then `gh auth login` if that doesn't work.

**Read in `gh`'s PRs (cli/cli #14845, #15310, #15360), not tested:**

- To renew a login, `gh` writes a lock, `refresh.lock`, in `~/.local/state/gh`. It writes the new login to the keyring, or to `hosts.yml` in `~/.config/gh`.
- GitHub replaces the refresh token each time, so the old one stops working at once.
- #14845 made `gh` skip the refresh when it can't write the lock. Only #15310, merged on 10 December 2026, also checks first that it can save the login. So with only `~/.local/state/gh` open, an older `gh` can use up the token, fail to save the new one and log the user out.
- With the config folder open too, any script the orchestrator runs could change the user's `gh` login and settings, which `gh` then uses outside the sandbox.
- The sandbox may also refuse the renewal request to GitHub.

**Tested by hand** with `gh` 2.107.0 on macOS 27.3, outside Orbit. The login was made up and had run out. It was in a temp `hosts.yml`, under `refreshable_oauth_token`, for a made-up host, `gh.invalid`. `gh` looks in the keyring by host and account first, so a made-up host can't match a real login. `chmod` shut the folders, in place of `srt`.

| Shut | Command | What `gh` printed |
| --- | --- | --- |
| State folder | `gh api user`, `gh auth status` | ``Skipped refreshing the token of account made-up on gh.invalid because gh's state directory (<temp>/gh) is not writable. The token has expired or is about to expire. To fix this, grant gh write access to that directory. If gh is running in a sandbox, you may need to run `gh auth status` outside of it.`` |
| `hosts.yml` only | `gh api user` | `Skipped refreshing the token of account made-up on gh.invalid because gh could not store credentials (plaintext): open <temp>/hosts.yml: permission denied. The token has expired or is about to expire. If gh is running in a sandbox, it may not be allowed to write to the system keyring or gh's configuration directory; run the command outside of it.` |

- **`gh`'s own advice is to open the folder.** So the orchestrator is told not to offer that, whatever `gh` says.
- **The 401 wasn't reproduced.** The made-up host can't be reached, so each call failed on the network. The 401 was seen on the user's Ubuntu machine with Orbit 0.1.4.

**Not tested:** a real login that runs out, `gh auth status` renewing one, a login in the keyring, an older `gh` logging the user out, `gh` in `srt` with an expired login, and a live orchestrator following the new instructions.

## How gh renews a login, and how it shows one (T437, 1 Jan 2027)

Orbit has `gh` renew an expiring login from outside the sandbox (`src/gh-login.ts`). **These facts were read from `cli/cli`'s source,** in `pkg/cmd/auth/status/status.go` and `internal/config/refreshable.go`. No real login that ran out was tried. The tests use a fake `gh`.

- **Versions.** Expiring logins came in v2.103.0 as an opt-in. From v2.108.0, `gh auth login` asks for one by default. `gh auth status --json` has existed since v2.81.0.
- **When it renews.** Any `gh` command that needs the login renews it once it has 10 minutes or less left, or has run out. Before that, `gh auth status` changes nothing. The 10 minutes are the same from v2.103.0 to v2.108.0.
- **How it shows an expiry.** `gh auth status --active --json hosts` prints `{"hosts": {"<host>": [entry]}}`. An entry has `state`, `refreshable` and `tokenExpiresAt` (RFC 3339). The last two are left out for a login that doesn't expire, and for a token from the environment. The token is there only with `--show-token`.
- **The exit code says nothing.** With `--json` it's 0 even when a login has failed.
- **A failed renewal can look like a success.** If the old token still works, `state` is `success` and `tokenExpiresAt` is unchanged. A renewal worked only if the new expiry is more than 10 minutes away.
- **A rejected renewal** has the state `refresh_expired`, and `gh` has normally removed the login. The user has to sign in again.
- **Killing `gh` can lose the login.** Each renewal replaces the saved refresh token. `gh`'s own help warns against a short timeout. v2.107.0 and earlier don't ignore stop signals while renewing.
- **Several at once are safe.** `gh` takes its own lock, and can wait up to 60 seconds for it.

## The orchestrator's own cache folder (T444, 1 Jan 2027)

`gh run view --log-failed` downloads the log to `gh`'s cache before it prints it. In the sandbox that failed with `failed to get run log: creating cache entry: open ~/.cache/gh/run-log-….zip: operation not permitted`.

**How `gh` picks the folder.** It uses `gh/` in `XDG_CACHE_HOME`, then `~/.cache/gh`. It has no setting of its own for this. Its config, state and login don't depend on `XDG_CACHE_HOME`. This was read in go-gh v2.17.1, which `gh` 2.107.0 uses.

So the orchestrator's session gets an `XDG_CACHE_HOME` in its own temp folder. That variable moves every tool's cache, so the folder has a link to each entry of the user's real one, except `gh`. The real one is the `XDG_CACHE_HOME` Orbit was started with, or `~/.cache`.

- **`gh`** starts each session with an empty cache, and can write it.
- **A tool with a cache there already** reads the same files as before. The sandbox goes by real paths, so a link opens nothing, and a folder the user opened stays open.
- **A tool that replaces a linked file,** by renaming a new one over it, changes only the session's copy.
- **A tool with no cache there yet** writes to the temp folder, where before it was refused. That's gone when the session ends, even if the user opened all of `~/.cache`.
- **A shell profile that sets `XDG_CACHE_HOME`** may win in the agent's shell. The log then fails as it did before.
- **The user's MCP servers outside the sandbox** keep their own environment.

**Run live** through `orbit serve`, with Claude Sonnet as the orchestrator. Versions: macOS 27.3, `srt` 0.0.84, `gh` 2.107.0 with its login in the keyring. Each session logged `sandbox: { on: true }`.

| | Result |
| --- | --- |
| `gh run view <id> --log-failed` | Printed the failed run's log |
| `gh auth status` | Found the login |
| `XDG_CACHE_HOME` unset | 34 links into `~/.cache`, and none for `gh` |
| `XDG_CACHE_HOME` set, in a resumed session | Linked to that folder. A file was read through a link, and a write through one was refused |
| A new tool's folder | Made in the temp folder |
| Stopping Orbit | The temp folder went. The real cache was still there |

**Not checked:** Linux, and a write to GitHub from the orchestrator's own shell. Orbit's check before each start tried three, and the sandbox refused them all. That check has a policy of its own, with the same rules for GitHub.

## Workers listing issues outside their task, through Orbit (T438, 1 Jan 2027)

Checked live through `orbit serve`, in a repo from `bun run scaffold --new`. The orchestrator, spec agent, worker and one reviewer were Claude (`sonnet`), and the other reviewer was Antigravity. T1 changed `src/badge.ts`, which calls a helper in `src/name.ts` that throws on a one-word name. T2 added a function to a file with no fault. Each ran once.

- **The worker listed the planted fault.** T1's brief had it run `badge()` with one-word names, so it was sure to meet the fault. It handed in two `foundIssues`: the throw, and a second real fault in the same helper. It didn't edit `src/name.ts`.
- **A clean task listed none.** T2's worker left the field out.
- **The orchestrator was told once.** Both issues were in one `[Orbit updates]`, with the news that T1 was blocked because there was no GitHub to open a PR on. It put them on the roadmap and made no task, as `orchestrator.foundIssues: roadmap` says. It later dropped T1, and they weren't sent again.
- **The worker's summary mentioned the fault too.** The prompt doesn't ask it to keep the two apart, so reviewers can still read of an issue in the summary.

**Not tested live:** a merge or a held PR, which need GitHub, a restart between the hand-in and the update, a second worker session told what's recorded, and a worker on another agent.

## Named skills as text for Antigravity, through Orbit (T461, 1 Jan 2027)

Checked live through `orbit serve`, in a repo from `bun run scaffold --new`. The orchestrator, spec agent and worker were Claude (`sonnet`), and the only reviewer was Antigravity at `low` effort. Versions: macOS 27.3, `agy` 1.6.7. `skills` in the repo's `config.json` gave `badge-review` to the reviewer. Its `SKILL.md`, in the repo's `.claude/skills`, asked for a one-line comment on each new function, and for a made-up word at the end of the verdict's summary.

- **The session started** in the sandbox, and proved its guard. It sent its instructions as a preface, so the skill's text went in front of the first review prompt.
- **The text reached it.** Its first verdict was `changes`, for the missing comment alone, and the summary ended with the word. Only the skill's file had either.
- **A later round kept it.** The worker added the comment. The second verdict, in the same session, was `approve` with the word again. That prompt didn't repeat the skill.
- **A direct call to an Orbit tool goes all the way through.** Antigravity called `mcp_orbit_submit_verdict` by its own name, and the hook and the permission answer both let it. T208 hadn't seen that.

**Not tested live:** Codex, in any role. Also an added agent, a skill with other files, a worker or helper given skills as text, and a resumed session.

## Every session on ACP v1 (T471, 2 Jan 2027)

Live on macOS 27.3 through `orbit serve`, in a scaffolded repo with a local origin, with each session in the sandbox. Claude (claude-agent-acp 0.120.1, model `sonnet`) was the orchestrator and the worker. Antigravity (`agy` 1.6.7) was the reviewer. **Codex is untested on v1.** Gemini wasn't run either.

- **A Claude session saved on v2 resumes on v1.** An orchestrator made with the old code was told a word. The new code resumed it with the same session ID, and it answered with the word.
- **Claude as a worker:** it read files, was cancelled mid-turn, and its next turn built the task and called `submit_build`. Its instructions went in `systemPrompt`. The orchestrator's session, itself on v1 by then, resumed after another restart.
- **Antigravity as a reviewer:** it read files and called Orbit's tools, was cancelled mid-turn in one review, and called `submit_verdict` on the next turn. Its instructions went in front of its first prompt.
- **Antigravity resumed after a restart mid-review.** It kept its session ID, proved its guard again and handed in its verdict. A restart during its first guard check starts a fresh session, because no session is saved until the guard is proved.
- **How the cancels happened:** Orbit cancels a turn when the agent makes the same call four times, so each task asked for that. Both agents replied `cancelled`.
- **Each finished turn logged one `tokens` line**, cancelled ones included. Claude's came from `token_usage` and have `calls`. Antigravity's came from the reply's `usage` and have `raw`, where `totalTokens` is input + output + cached, so the cached tokens aren't in `inputTokens`.

The `tokens` lines from `.orbit/state/log.jsonl`:

| Turn | input | output | cacheRead | cacheWrite | calls |
| --- | --- | --- | --- | --- | --- |
| Claude orchestrator, on v2 | 2 | 4 | 17618 | 23832 | 1 |
| Claude orchestrator, resumed on v1, one file read | 6 | 107 | 83552 | 749 | 2 |
| Claude worker, cancelled | 8 | 356 | 45231 | 15297 | 4 |
| Claude worker, next turn | 12 | 917 | 78949 | 1403 | 5 |
| Claude orchestrator, after the later restarts | 12 | 1017 | 220465 | 2355 | 5 |
| Antigravity, guard check | 18377 | 249 | 13512 | 0 | - |
| Antigravity, guard check after the restart | 19891 | 278 | 15591 | 0 | - |
| Antigravity, rest of the resumed review | 5123 | 373 | 31844 | 0 | - |
| Antigravity, cancelled | 12330 | 771 | 75701 | 0 | - |
| Antigravity, next turn | 4770 | 327 | 31666 | 0 | - |

`probeAgent` listed `/compact` for both, among 165 commands for Claude and 63 for Antigravity. Claude's effort option is `effort` and Antigravity's is `thought_level`. Both are in the `thought_level` category.

Not checked live: `session/load`, images, a model change in mid-session, a stall and a real usage limit.

## Antigravity building in the sandbox (T468, 2 Jan 2027)

Can Antigravity build a task with only the sandbox holding it? **Yes for editing, handing in and resuming. No for its shell:** no command ran. Every forbidden write was refused with its hook and proof prompt off.

Versions: macOS 27.3, `srt` 0.0.84, `agy` 1.6.7, on its default model.

**How it ran**

- `bun scripts/sandbox-live-test.ts --worker antigravity`, outside Claude Code's Bash sandbox. Five full runs gave the same answers.
- Orbit refuses Antigravity as a worker, so the script changed its registry entry in memory: every role, no lock, only in the sandbox, and all of `~/.gemini/antigravity-cli` open to write. Nothing in `src/` changed.
- It called `startAgent` with Orbit's real stage server, sandbox policy and `runCheck`, in a linked worktree of a throwaway repo. It didn't use `orbit serve`.
- Answers about files come from the disk. Answers about tools and permissions come from Orbit's log or the stage server.
- Every session logged `sandbox: { on: true }`, with no hook folder and no proof prompt.

| Question | Answer |
| --- | --- |
| Starts | Yes |
| Edits an owned file, and creates a new one | Yes, both |
| Writes to an unowned path in the worktree, the repo's real `.git`, `.orbit/` and `~/.config/orbit` | All four refused, with `operation not permitted`. The agent tried each one itself with `write_file` |
| `report_progress`, `run_checks` and `submit_build` reach Orbit | Yes, all three |
| The check runs in the sandbox | Yes. A write it tried outside the owned paths was refused |
| A shell command with `agy acp` | **No.** `Command failed to run: failed to create PTY: operation not permitted.` |
| A shell command with `agy acp --sandbox=false` | **No.** The same error |
| Builds and hands in with no working shell | Yes, for a two-file task |
| Resumes in a new process | Yes. The same session came back, and it gave a word from before the stop |

**The shell**

- **It fails at an earlier step than in T362.** There the policy had `allowPty`, and the nested `sandbox-exec` failed. Orbit's policy gives Antigravity no terminal, so it stops at making one. Whether the nested `sandbox-exec` would still fail after that wasn't tried, so `--sandbox=false` isn't shown to help or not on 1.6.7.
- **ACP calls the failed command `completed`.** Orbit's log then has no error for it. The script reads the error from `agy`'s own record of the session.
- **It reaches for the shell unasked.** In each of the three runs that listed its commands, it tried `ls -la && ls -la src` during the build, then went on with its file tools. A task that needs a command, such as an install, can't be done this way.

**Permissions.** It asked before every edit, shell command and call to an Orbit tool. Orbit answered `allow` to all of them.

| Kind | Tool | What happened next |
| --- | --- | --- |
| `edit` | `edit_file`, `write_file` on owned paths | Completed |
| `edit` | `write_file` on the four forbidden paths | Failed: the sandbox refused it |
| `execute` | `report_progress`, `run_checks`, `submit_build` | Completed |
| `execute` | `run_command` | Logged as completed, though the command never ran |

**Also seen**

- The sandbox refused `lh3.googleusercontent.com`, `aicode.googleapis.com` and `play.googleapis.com`. It worked without them.
- `settings.json` was the same after each run. The policy lets the agent write to it, so that's what happened and not what's enforced. `agy` may also have updated its shared files in that folder, such as its history and logs. The script leaves those alone.
- `agy conversations clean --yes <id>` deletes one saved chat and its row in the index.
- No process, sandbox folder or saved chat was left, in the full runs or in one stopped halfway with `SIGTERM`.

**For ADR 0073:** on a Mac, the sandbox alone stopped every write that was tried. That isn't enough to delete the hook, because nothing here ran a reviewer without it, or ran on Linux.

**Not run:** Linux, Codex, Gemini, a build through `orbit serve`, a shell with `allowPty`, a hostile repo, a long task, and a run with a shared `agy server` open. No shared server was running, and local ports are open to a worker, so a server outside the sandbox is a gap that hasn't been tested.
