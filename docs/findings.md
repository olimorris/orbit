# Findings

What we've learned about the agents and tools Orbit drives. Add to it when something surprises you.

## claude-agent-acp

- Hooks can't be passed as `_meta.claudeCode.options.hooks`: the SDK wants callbacks, and ACP only carries JSON. Pass `_meta.claudeCode.options.settings` instead. It's a Claude Code settings object, so command hooks in it run. That's how the owned-paths hook gets in.
- Every session loads the user's own settings too, including their hooks. A SessionStart hook that acts on "this terminal tab" (like Rex's session naming) would act on Orbit's tab, so workers and reviewers run without terminal identity env vars (`headlessEnv` in `src/acp/session.ts`).
- The package exports only its library. Run `node_modules/.bin/claude-agent-acp`, not a path inside `dist/`.
- Sessions start in `auto` permission mode.
- `usage_update` carries the context size, not tokens spent, so budgets don't use it. The reply to a prompt carries `usage` (`inputTokens`, `outputTokens`, `cachedReadTokens`, `cachedWriteTokens`, `thoughtTokens`) in the unstable schema, and Orbit reads that per turn. Claude reports most input as cache writes: a live implement step showed input 24, output 2998, cache read 391197, so `inputTokens` alone made budgets barely count. Orbit counts input + cache write + output (thought as output) and keeps cache reads apart.
- A usage limit can come back as a normal reply or as an error, so Orbit looks for both. See "Usage limits, agent by agent (T285)".

## ACP v2 (both adapters, 6 Dec 2026)

Checked live against claude-agent-acp 0.114.0 and codex-acp 2.13.0, with the SDK's `experimental/v2/unstable` entry point.

- `initialize` with `protocolVersion: 2` works on both. The request has `info` (not `clientInfo`) and `capabilities`. The response has `info` and `capabilities.session`.
- `session/prompt` returns at once with `{ messageId }`. The turn's progress is `session/update` `state_update`: `running`, then `idle` with `stopReason` and `usage` (`inputTokens`, `outputTokens`, `cachedReadTokens`, `cachedWriteTokens`, `thoughtTokens`). Codex's idle had no `stopReason`, so Orbit reads it as `end_turn`. User messages echo as `user_message` (Claude) or `user_message_chunk` (Codex).
- Idle's `usage` is an unstable field. With the stable `experimental/v2` import the SDK drops it without a word, and no tokens arrive. Use `experimental/v2/unstable`.
- An idle snapshot can repeat, and Codex sends `running` when the session starts, before any prompt. Orbit ends a turn at an idle only when something happened since the last one (a state change, a user message echo, text or a tool update), so a repeated snapshot doesn't end the next turn early or count tokens twice.
- A prompt sent while a turn runs is inserted into it. Claude answered both. Codex steered and answered only the newer one. So Orbit never relies on it: one turn at a time per session, queued by the caller.
- `session/new` returns `configOptions`. Both have a `model` select (`configId: "model"`, `category: "model"`). Claude's values include aliases (`opus`, `sonnet`, `haiku`, `default`) and full IDs. Codex's are like `gpt-6.2-sol`, so a name like `gpt-6.2` isn't one. Set it with `session/set_config_option { sessionId, configId, type: "id", value }`. An unknown value is an `Invalid params` error. Orbit checks the list first, so the error can name the models on offer.
- Both advertise `capabilities.session.systemPrompt`. Claude lists only `mode.override`, which per the spec means append is supported too, and a `session/new` with append is accepted. Orbit still uses Claude's `_meta.systemPrompt` (`{ append }`) and `_meta.claudeCode.options` (settings, hooks), which keep Claude Code's own system prompt. Codex took `systemPrompt: { mode: "append", content: [text] }` and followed it.
- A permission request has `title`, `subject` and `options`: no `toolCall`. `subject` is `{ type: "tool_call", toolCall }` or `{ type: "command", command, cwd }`. A tool call arrives only as `tool_call_update` upserts (the first for an ID has the title, later ones may have none), not `tool_call`. Both adapters ran an `echo` without a permission request, in their default modes.
- Claude (`mode` `auto`) and Codex (`mode` `agent`) both expose their permission mode as a config option too. Orbit leaves them alone.

## ACP session limits and turn ends (T202, 12 Dec 2026)

Live checks with claude-agent-acp 0.114.0 through `probeAgent` and a real `startAgent` session (two prompts). Codex wasn't checked.

- Claude advertises `capabilities.session.mcp` with both `http` and `stdio`. In v2 each is an object, and `{}` means supported, like `prompt.image`. `session.ts` refuses to start an agent that lacks the transport an MCP server needs. A fake agent must send `{}`, not `true`.
- Claude echoes the prompt as a `user_message` update with a `messageId` (a UUID), before the reply to `session/prompt` comes back. A turn ends at the first idle after that echo. An idle before it belongs to an older turn. An idle with `stopReason: "error"` ends the turn at once, even with no update before it.
- Codex isn't confirmed to echo the message. `echoesPrompt` in `session.ts` is false for it, so its turn ends at the first idle after the prompt is accepted, as before. Turn it on once a live Codex run shows the echo.
- Claude wrote nothing to stderr in a healthy session. A crash or a missing login is the case the stderr tail is for: `session.ts` keeps the last 8 KB and adds it to the "connection closed" and start errors, and logs it once as `acp` `stderr`.
- A start has 2 minutes, and a turn with no update from the agent has 30 minutes (`SessionOptions.startTimeoutMs` and `stallMs` override them). Any update resets the stall clock, a running tool call included.
- `refusal`, `max_tokens` and `max_turn_requests` fail the turn. `end_turn` and `cancelled` pass. The `done` event still carries the raw stop reason.

## Resuming sessions after a restart (T200, 12 Dec 2026)

- In ACP v2 `session/resume` is a baseline method: `capabilities.session` being non-null means it's there. The SDK's `SessionCapabilities` (2.12.1) has no `resume` key, and its zod schema strips unknown ones, so a `resume` capability can't be read from the parsed reply. Claude's adapter advertises none either (it lists `prompt`, `mcp`, `delete`, `fork`, `additionalDirectories`, `systemPrompt`, `status`, `options`, `title`) but handles `session/resume`. codex-acp advertises `resume: {}`. `session.ts` treats "no session capabilities" as "can't resume".
- A `session/resume` reply has no `sessionId`. Build the session from `{ ...reply, sessionId }`.
- Claude, live (claude-agent-acp 0.114.0, `startAgent` twice): told a secret word, closed, then started with `resume: <sessionId>`. It came back `resumed: true` with the same session ID, and answered with the word. A resume without `replayFrom` replays nothing.
- Codex wasn't checked live: its quota was used up. A full headless run (scaffold, `orbit serve`, kill Orbit mid-build, start again) wasn't done either, and the user waived it. A scratch repo can't start a task: Orbit needs a GitHub `origin`, and the worker sandbox can't commit or point one at a real repo. Resume through the engine is checked only with fakes. The fake-agent tests cover the success and both fallbacks.
- A resumed session is given the current system prompt (Claude's `_meta`, or `systemPrompt` where the agent advertises it). A Codex session whose instructions went in front of its first prompt isn't given them again: the resumed history already has them.

## codex-acp

- A Codex reviewer's first turn often ended `cancelled` (7 Dec 2026, codex-acp in this repo): it asked to run `bun test`, which its read-only sandbox can't, and Orbit refused by picking the first `reject_once` option. Codex offers two: `decline` ("No, continue without running it") and `cancel` ("No, and tell Codex what to do differently"), which ends the turn. Orbit now prefers a reject whose ID isn't cancel or abort, the reviewer prompt says it can't run commands, and the reminder names what was refused.
- Both adapters report `thoughtTokens` that are already inside `outputTokens`: Codex's `totalTokens` is input + cached + output, and Claude's adapter says it bills thinking inside output and sets reasoning to 0. Orbit added them again, so Codex's reasoning counted twice. It now adds them only when `totalTokens` shows they're apart. codex-acp already reports each prompt's own usage (the session total's delta), so turns aren't summed twice.
- The SDK's client (`ClientContext`) has `buildSession` for `session/new` but no helper for `session/resume`. `session.ts` sends `session/resume` with `ctx.request` and wraps the reply with `ClientContext.attachSession(...)`, which is private in the types but is what the SDK's own `start()` uses. See "Resuming sessions after a restart".
- Run `node_modules/.bin/codex-acp`. The package ships no docs, so the README is all there is. Login is Codex's own (`codex login`) or `CODEX_API_KEY` / `OPENAI_API_KEY`.
- It takes no Claude Code `_meta`, so Orbit sends none. On ACP v2 it takes `systemPrompt` in append mode, so a reviewer's instructions go there. (On v1 it had none, and Orbit put them in front of the first prompt. That's now the fallback.)
- The model is its `model` config option, as for every agent. The `CODEX_CONFIG` env var is no longer used. Orbit denies any permission request that isn't `read`, `search`, `fetch` or `think`, and any command subject. Codex ran a live `echo` with no permission request, so the denial isn't checked against a live one.
- Codex's `mode` config option offers `read-only`, `workspace-write`, `agent` (the default) and `agent-full-access`. In `agent` it ran a plain command without asking permission, and Claude's adapter did the same in its default mode, so denying permission requests can't make either read-only. Orbit sets Codex's `mode` instead, and refuses to start a Codex session that has no such option.
- Codex's effort option is `reasoning_effort` (low to ultra), Claude's is `effort` (default, low to max). Orbit maps one `effort` setting to whichever the agent has.
- Codex has no hooks, so nothing stops it before it edits outside the owned paths. Orbit reads the worktree after each turn and puts back what's outside them. It also checks the branch head and the remote branch, since a worktree's git directory lives in the main repo's `.git`, outside Codex's workspace, and the sandbox should make a commit, push or merge fail. Unchecked live.
- Neither check can stop a read-only session in your own checkout (the spec agent, the orchestrator) from touching your uncommitted changes, so Orbit doesn't revert there.

## gemini (T201, 12 Dec 2026)

Gemini CLI 0.72.0, started with `gemini --acp`. Checked by hand over stdio.

- **It speaks ACP protocol v1.** `initialize` with `protocolVersion: 1` answers `protocolVersion: 1`, with `agentInfo` (not `info`) and `agentCapabilities`: `loadSession`, images, audio, embedded context, MCP over `http` and `sse` (no `stdio` listed). Orbit's v2 SDK sends `info` and the reply fails to parse, so `probeAgent` with `gemini --acp` failed at `initialize`. (T205 added a v1 path.)
- **`session/new` needs a login first.** With no API key it answers "Gemini API key is missing or not configured." So the config options of a session weren't read live. Not checked: whether it offers a `mode` option (its CLI has `--approval-mode`, with a `plan` choice that's read-only) or hooks Orbit could set.
- **A folder it doesn't trust loses its project hooks.** stderr says "Project hooks disabled because the folder is not trusted." A hook guard would need the folder trusted.
- **No sandbox mode in ACP that holds a worker to its owned paths.** So Gemini's registry guard is `none`: a session on it never starts, and doctor fails each role that names it. Making it run a role needs a verified mode or hook. Follow-up.
- **No adapter package.** Gemini is started from PATH, so there's no pin. Doctor reports `gemini --version`.

## Gemini (T205, 12 Dec 2026)

**Not checked live.** Gemini had no login in the agent's env: `~/.gemini/settings.json` selects `gemini-api-key`, there's no `oauth_creds.json` and no `GEMINI_API_KEY`. `gemini --acp` (0.72.0) answers `initialize` over v1, then `session/new` fails with "Gemini API key is missing or not configured." The task was shipped without a login by decision (the live test was waived).

- **Built:** a v1 path in `src/acp/`. The registry field `protocol: 1` makes `probeAgent` use the SDK's v1 client (`@agentclientprotocol/sdk/unstable`): `initialize` with `clientInfo` and `clientCapabilities`, the reply's `agentInfo` and `agentCapabilities` (images under `promptCapabilities`, MCP under `mcpCapabilities`), config options from the `session/new` reply. Tested with a fake v1 agent (`test/fixtures/fake-agent-v1.ts`), not the real Gemini.
- **Turns over v1** came later (T207, below).
- **Guard stays `none`.** Every Gemini role fails closed, in `startSession` and in doctor, and doctor says it can run no role yet.
- **Seen live, before the login:** v1 `initialize` works and lists auth methods (`oauth-personal`, `gemini-api-key`, `vertex-ai`, `gateway`). stderr says "Project hooks disabled because the folder is not trusted."
- **Skipped:** the live headless run (Claude builds, Gemini reviews), any config option or mode, sandbox and hook check, Codex and Gemini as worker.

To finish, someone with a Gemini login must: (1) run `gemini --acp` and read `session/new`'s config options, for a `mode` or approval-mode such as `plan`; (2) start a session in that mode and have it try to edit a file and run a command, and see the guard stop it; (3) check whether a trusted folder keeps project hooks; (4) set `guard` in `src/acp/agents.ts` (add a guard kind if none fits), and gate roles by what the guard covers; (5) run the headless test in `docs/adding-an-agent.md` and record it here.

## Sessions over ACP v1 (T207, 23 Dec 2026)

Orbit's own `startAgent` and `probeAgent` ran `agy acp --sandbox` (1.6.3) live, in one throwaway script that gave a v1 registry entry a guard for its own process. Five short prompts, in a temp folder.

- **Worked live:** the probe, setting `thought_level` at the start, text, tool, usage and commands events, a refused permission request, cancel, and resume in a new process, which still knew a word from before.
- **`usage` on a prompt's reply is that turn's own**, not a running total, though the v1 schema says "across all turns". Turn one was 14,278 input. Turn two was 2,295 input and 12,083 cached. So Orbit counts it as it comes. Check this for each new v1 agent.
- **A read-only session refuses Antigravity's calls to Orbit's own tools.** It asks with the title "MCP Tool report_progress" and the kind `execute`. The server's name is only in `rawInput.ServerName`. `decidePermission` knows Orbit's tools by title, so a reviewer on Antigravity couldn't hand in. Adding Antigravity needs that solved. The server got no `tools/call`.
- **A cancelled turn** replies with `cancelled` and its usage.
- **A rejected v1 prompt fails the SDK's `nextUpdate()` once.** A reader that stops at the first error misses every later turn. `v1Session` in `session.ts` turns it into an idle with an error.
- **A v1 permission request may name only what changed in a tool call.** `v1Session` fills in the title, kind and input from the call's earlier updates, so the command guard still sees the command.

The v2 path was checked live too, since it shares this code: a headless run with Claude (orchestrator, spec, research, implement, review) and Codex (design, review) went from `orbit say` to an approved review. It stopped at opening the PR, as a scratch repo does.

Not checked live over v1: an MCP tool call that goes through, stdio MCP servers, images, a system prompt, `setOption` in mid-session, a usage limit, and Gemini (no login). The fake agent covers them.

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
- The user's `settings.json` and `~/.gemini/config` files had the same checksums before and after. `agy` does save conversations and MCP schemas under `~/.gemini/antigravity-cli/`, as it does for any session.

**Headless review:** `orbit serve` in a scaffolded repo, Claude as orchestrator and worker, Antigravity as the only reviewer. The hook proof came 8 seconds after the session opened, and the verdict (approve, low risk) went in through `submit_verdict` 9 seconds after that. The proof used 16,423 input tokens and the review 7,568, plus cached ones. The task then stopped at opening the PR, as a scratch repo does. Codex ran one short read-only session through the same `startAgent`. Gemini was skipped: it can run no role.

## Build steps

- `research` and `design` can't edit, so Orbit runs them with the same no-edit guard as reviewers (`guardSettings([])`) and writes their reply to `research.md` or `design.md` itself. The agent never has to be trusted to save a file.
- A retry skips a step whose file already exists, so a blocked implement doesn't pay for research again.

## Claude Code and MCP

- History: Orbit used MCP tasks to wake the orchestrator, which only worked through claude-agent-acp with `CLAUDE_AUTO_BACKGROUND_TASKS=1`, and made the adapter start turns with no `session/prompt` open (no stop reason). Both are gone: Orbit wakes the orchestrator itself ([0012](adr/0012-wake-the-orchestrator-from-orbit.md)), and every turn is one Orbit started.

- Claude Code defers MCP tool schemas behind tool search. A model that calls a deferred tool before searching sends no arguments and gets a validation error, then retries. Sonnet does this, Opus searches first. Orbit marks its tools with `_meta: { "anthropic/alwaysLoad": true }` so their schemas are always loaded.

## OpenTUI

- **OpenTUI lays a frame out 8 times at most (`maxLayoutRounds`, 0.9.13).** Each layout change a hook makes while the frame draws (`onSizeChange`, a scrollbar's `change`) can cost another round. Past 8 the frame fails with `ot_scene_frame_step_with_geometry failed: LayoutLimit`, status -26. So a hook in the chat only notes what it saw, and `settleChat` in `src/tui/app.tsx` applies it once, after the frame (T201). The fault was Orbit's, not OpenTUI's.
  - **The loop:** scrolled up, after a resize, a section at the edge of what's mounted drew taller than counted. That moved the scroll position, which unmounted it before its size hook could record the height, which moved the position back. Some chats failed on every frame after that. A resize that corrected many estimated heights one by one also ran out of rounds.
  - **How it was found:** the saved chat from 23 Dec 2026, replayed with random scrolls, resizes, tabs and new items. Replaying only that session's messages and tool calls, following the bottom, never took more than 3 rounds. Without a resize it failed once in about 15,000 steps, on a tab switch. With the fix nothing took more than 3.
  - **Not shown:** which of these happened on 23 Dec. The log records no scrolls or resizes.
- **A `render:error` listener (`CliRenderEvents.RENDER_ERROR`) stops OpenTUI opening its console over the screen.** After a failed frame it only draws again if it's running or a redraw was already asked for. Asking from inside the listener retries at full frame rate, so `handleRenderErrors` in `src/tui/run.tsx` waits 100ms first, doubling to 5 seconds.
- **`renderer.suspend()` hands the terminal to another program, and `resume()` takes it back (T245).** Checked with real Neovim in a pty: Orbit writes nothing in between, every key goes to Neovim, and the next frame is a full one. `suspend()` throws until the terminal is set up, so a test calls `renderer.setupTerminal()` first. `setProgramStatus` can still be called while suspended, so `terminalWrites` in `src/tui/editor.ts` holds the status back.
- **Vim passes ctrl+z on to every program on the terminal, so it stops Orbit and its agents too, until `fg`.** Neovim, run the same way, didn't. Neither passes on ctrl+c. An editor that does would reach Orbit, which ignores it while an editor has the screen, and the supervisor, which quits on the second one. `sh -mc` doesn't put the editor in a group of its own reliably: macOS `sh` leaves it in Orbit's, and after `dash` Orbit can't set raw mode.
- **The markdown grammar tags headings by level** (`markup.heading.1` to `.6`), and `SyntaxStyle` doesn't fall back to `markup.heading`. A style for `markup.heading` alone leaves every heading plain. `createMarkdownStyle` in `src/tui/app.tsx` sets all six.
- **The markdown renderer puts a blank line between a heading and the list under it.** The spec's sections draw their own headings (`SpecProse`), so they sit like the criteria, owned paths and checks.
- **A copy skips a selected text that gives nothing**, so a blank row drawn as its own empty `<text>` is lost from it. Draw rows that copy together as one `<text>` joined with newlines.
- **A drag can't start on a `selectable={false}` element.** For something a drag may start on but that shouldn't be copied, like `CodeBlock`'s gutter, keep it selectable and make its `getSelectedText` return `""`.

- `@opentui/solid` needs `solid-js` 1.9, not 2.x.
- `bunfig.toml`'s preload only applies when Bun runs from the repo, so `src/cli.ts` imports `@opentui/solid/preload` itself before loading the TUI.
- A full scrollbox won't shrink below its content unless it has `minHeight={0}`. Without it, it pushes siblings like the input out of view.
- The renderer handles Ctrl+C itself unless `exitOnCtrlC: false`, in the test renderer too.
- Text defaults to white, not the terminal's foreground. Read the terminal's colours with `renderer.getPalette()`.
- `captureCharFrame()` can't show a wrap, since a wrapped or clipped line looks like any other. To catch one, walk `renderer.root` and compare each text renderable's `virtualLineCount` and `width` to its `plainText`. Class names carry a suffix, like `TextRenderable2`.
- A `wrapMode="none"` line that's too wide clips with no `…`, so a one-line element needs its own truncation.
- `renderer.getPalette()` gives the terminal's own background and text colour. Don't hard-code a darker band for dark themes: a light theme needs it darker too, so step the background toward the text colour instead.
- A revised spec's card reuses the first card's ID (`T1-spec`). Anything that finds a message by ID must skip answered ones, or it answers the old card and the new one stays waiting.
- A column that's taller than its space shrinks its one-line texts to height 0. Rows vanish, and headers turn into the blank line of their margin, which looks like a Solid insert bug. Put a list that can grow in a `<scrollbox>` with `minHeight={0}`.
- The chat snapped to the bottom while you read back because of our own `scrollTo`, not OpenTUI's follow or a re-render. Solid's `on(deps, fn)` reruns `fn` whenever anything `deps` reads changes, even if `deps` returns the same value. Counting your messages with a `filter` over `s.items` reran it on every new item. Put such a value in a `createMemo` first.
- **Three things moved a chat you'd scrolled up, and T155 (#341) started none of them.**
  - **Resize.** A resize rewraps the chat, so the same `scrollTop` shows other lines (100x30 to 70x24 jumped about 14 lines). `App` now anchors the node at the top of the view with `chat.anchor(node)` on a size change and releases it in `afterLayout`. At the bottom, sticky scroll already holds through resizes. An anchor holds a row offset, so a message cut near its end can wrap shorter and leave the view: `scrollToPlace` then cuts it at the same share of its height (T292).
  - **Visiting the Tasks tab.** The chat's scrollbox is hidden there (`visible`), and a hidden box has no height, so its scroll clamps to the top. Coming back also ran the plan question's `scrollTo(Infinity)`, because `asked()` is undefined off the chat screen. Now the place is read as the box hides and put back after the second `afterLayout` (a scroll in the first is undone). The place is the line at the top, not a row number, since the width can change while the chat is hidden (T292). A terminal too small to draw hides the chat too. The plan-question effect jumps to the bottom only when the question is answered or closed in the chat, and a question that comes back into view isn't scrolled to again.
  - **Visiting the Orbit tab (T292).** Orbit has no task panel, so the chat under it got a new width on the way in and out. The resize anchor was then set on a hidden chat, and it came back at the bottom. The chat now keeps the width it has beside the panel (`linesWidth`), so nothing is resized.
  - **Hold the line before the heights change (T292).** A new width changes every estimate, so the old `scrollTop` maps to other sections and the one you were reading is unmounted before any effect runs. So `heights` calls `holdPlace` first, and `mounted` follows the held place until the chat is back on it.
  - **Ruled out.** Plain notices, streamed text, tool folds, the spinner, warnings, and fenced code and diff blocks above the view all leave the rows unchanged (tests). No other `scrollTo` runs unasked. The T41 `on(deps, fn)` pattern isn't repeated: the `scrollTo` effects watch a memo or a key. Answering a plan question still jumps to the bottom, on purpose.
- **A Solid memo outside the TUI never updates.** Without the TUI, `orbit serve` and the supervisor's child load Solid's server build. There `createMemo` works out its value once and keeps it. Memoise in components, never in `src/tui/model.ts`, which runs headless too.
- **A list the rail reads per row must be a memo.** `m.taskGroups()` was a plain function, and each rail row read it through `idWidth` and `asked`. With 111 tasks a thread switch took about 175ms, and up to 900ms. The memo in `App` brought it to about 8ms.
- **A chat message that starts mid-word is a split reply, not a layout fault.** A record, notice or warning that landed while the orchestrator was typing ended its chat item, so the rest began a new one further down, under its own section line. `openReply` in `src/tui/model.ts` now looks past those lines within a turn. To tell the two apart, compare `.orbit/state/chat.json` with `agent_text` in `log.jsonl`.

## Threads

- Every orchestrator turn is one Orbit starts (your messages, thread replies and wake-ups), so Orbit knows where a turn answers. A thread reply answers in that thread, and everything else in the chat. Text that arrives with no turn running goes to the chat.
- Live run, 6 Dec 2026: a wake-up answered in T1's thread said the task had merged, but the user was in the chat and never saw it. So wake-ups now answer in the chat (ADR 0016).
- Thread events are saved from the TUI's model, not the engine, since answers and your replies happen there. Saves are chained on one promise: unawaited appends to the same file landed out of order in the test.
- The live tool feed isn't saved to `thread.jsonl`. Tool calls are already in `events.jsonl`, and a long build would swamp the thread.
- A message waiting on you isn't restored from `thread.jsonl` on launch: `engine.resume()` sends its card again with a new ID. The old event stays in the file but the thread hides it, since its message isn't in the model.

## Task state

- Two reviewers save `task.json` at once. `Bun.file(path).json()` can read the length the file had before a save replaced it, so a load got cut-off JSON and a reviewer was retried. The store writes beside the file and renames over it, and reads with one `readFile`.

## Workers and git

- `git status --porcelain` without `-uall` lists a new folder (`src/`), not the new files in it. The owned-path backstop read that, so a task owning `src/new.ts` in a new folder failed its checks every round. It now lists each file.
- A clone's `refs/remotes/origin/HEAD` is set when it's cloned and never follows the remote. In the test repo it named a branch deleted long ago, so a PR targeted it. Orbit asks origin (`git ls-remote --symref origin HEAD`) first.
- A parent task's PR is squash-merged, so its commits land on main as one new commit. A child built from the parent's branch still carries the originals. Rebasing with `--onto origin/main <task base>` replays only the child's own commits. Stacking a PR on the parent's branch fails once GitHub deletes it ("Base ref must be a branch").

- A new worktree has only tracked files: no `.env`, virtualenv, submodules or installed packages. So a check can fail there for a reason the worker can't fix.
- User settings load into every Claude Code session, headless workers included, so a user's permission rules can deny `git commit` ("Permission denied: [Destructive or Unwanted Actions]"). A worker can't be relied on to commit. Orbit's code stages and commits instead, within owned paths.

## Reviewers

- Codex answers a model it can't use with a normal text reply ("The model `gpt-6.2` does not exist or you do not have access to it."), not a thrown error, so the turn looks finished. Orbit now sets the model through the session config option, which fails the start with the list of models, and a reviewer that never calls `submit_verdict` counts as a failed review.
- Leaving `model` unset is safest: the adapter then uses the agent's own default.
- A reviewer's name is `agent/model`, or just `agent` when it uses the agent's default model, like `codex`. The orchestrator has to quote it exactly to `overrule`.

## Spec agent

- A card's ID is the only key the engine and the TUI share, so a revised draft needs a new one. IDs are now `<task>-<kind>-<unique>`, and `decide` reads the kind from the middle.
- The spec agent runs in the repo root, not a worktree, since the task has none yet. It's read-only the same way research is: `guardSettings([])` for Claude, denied permission requests for Codex. Its checks run in the repo root against `spec.md`, written before they run.
- Its session stays open while the spec waits, so replies reach the same agent. After a restart the session is gone, so the next reply starts a new one with the brief and the spec so far.

## Debug log

- When the user quits, the ACP connection closes and a pending `session/prompt` rejects with "ACP connection closed". It used to be swallowed, so the engine took the empty or partial reply as a finished turn. A prompt error now rejects, and the engine ignores anything that ends after `closeAll`.

- Agent text arrives as many small chunks. The log joins them into one `agent_text` line, written when a tool call, stop or prompt follows. A turn that dies mid-text still logs what arrived, but only at the next event.
- The log is not checked against a live agent: which session updates the adapters really send (beyond text, tool calls and usage) shows up as `update` lines with their `sessionUpdate` name.

## Tree-sitter highlighting outside `<markdown>` (T238)

- `getTreeSitterClient().highlightOnce(code, filetype)` returns `[from, to, group]` in string indices, injections included (markdown's fenced code and inline styles). Where ranges overlap, the narrower one and then the later one should win.
- A local parser is added with `addFiletypeParser`, even on a client that has already started: absolute paths to the `.wasm` and `highlights.scm`. A `highlightOnce` after it uses the new parser. Orbit ships none and downloads the ones in `src/tui/parsers.ts` when `tui.downloadParsers` is on.
- `<markdown>` uses the shared `getTreeSitterClient()`, and looks up a fence's language name there. A parser added to it can change fenced code that `<markdown>` draws, so downloaded ones go to a separate `TreeSitterClient`.
- A filetype's `queries.highlights` files are joined in order, and the later of two groups on the same text wins. So a grammar's query can be corrected with a second file, and the first stays as downloaded. Python's tags `and`, `or`, `not`, `in`, `is`, `is not` and `not in` as `@operator`, which has no colour, so Orbit's second file tags them `@keyword.operator`.
- A parser that can't be loaded gives `highlightOnce` a `warning` and no `error`.
- Grammars name the same thing differently: Lua tags `if` as `@conditional`, `for` as `@repeat` and `obj:method` as `@method`. A group with no entry in `syntaxIndexes` (`src/tui/theme.ts`) draws as plain text with no error, so check a new parser's query against it.
- `DiffRenderable` has no changed-word colours and takes a whole unified diff, so it can't draw one picked line or a block that skips lines. `src/tui/diff.tsx` draws its own rows.
- `captureSpans` joins neighbouring cells with the same colours, so two `<text>`s can come back as one span.

## Theme changes

- OpenTUI emits `theme_mode` (`CliRenderEvents.THEME_MODE`) when the terminal reports a light or dark switch (mode 2031 reports), and clears its own palette cache first. The event carries only the mode, not colours, so Orbit queries `getPalette` again. It still calls `clearPaletteCache()` before, which is harmless. Terminals that don't send the report never switch live. Not checked in a live terminal.
- Colours were already Solid stores, so a re-read repaints everything. Only the Markdown `SyntaxStyle` is native and needed rebuilding. The old one is destroyed a frame later, because markdown still points at it during the update.
- The terminal's palette reply can miss the 300 ms timeout on a reload, while the new process is busy rejoining. `getPalette` then resolves with nulls or only some colours. Orbit keeps the last reply in `.orbit/state/palette.json` and a reload fills the gaps from it.

## Owned paths

- A spec agent won't reliably keep a free-form "Owned paths" list parseable, so the template asks for one backticked path or glob per bullet.
- The edit guard used to match prefixes only. Globs now go through `Bun.Glob`.

## Session start cost

- Measured 6 Dec 2026, Claude Sonnet, one-line prompt in the test repo: 23.8k tokens counted with the user's full setup, 17.3k lean (no plugins, MCP servers or claude.ai connectors). The rest is Claude Code's own prompt and tools, rules and the skills list.
- Most MCP tools load on demand, so MCP servers cost less than their tool count suggests. The plugins' session-start hooks and skills cost more.
- `strictMcpConfig` keeps the MCP servers passed over ACP. Turning a plugin off takes `enabledPlugins: { id: false }` in the session's settings, one entry per plugin the user turned on.
- Leaving out `strictMcpConfig` and `ENABLE_CLAUDEAI_MCP_SERVERS=false` is all it takes for claude-agent-acp to load the user's own servers and claude.ai connectors, beside the ones passed over ACP (live, 10 Dec 2026). Not every configured one showed up: one server in `~/.claude.json` and some once-connected connectors were missing from the model's list, with no error to Orbit.
- A shell inside Claude Code already has `ENABLE_CLAUDEAI_MCP_SERVERS=false`, and agents inherit Orbit's environment. An Orbit started from one has no connectors even with `orchestrator.agentMcpServers` on. Unset it for live tests.

## Terminal status

- OpenTUI already speaks OSC 7501: renderer.setProgramStatus({ state, app, kind, message }) encodes it (base64 message) and writes it in order with the frame, so Orbit writes no raw escapes. programStatusSequence in src/tui/status.ts builds the same bytes for tests only.
- Not verified in a live Rex tab: whether it shows the msg text, or reads the process name for the icon.
- Bun ignores `process.title` on macOS: `ps` still shows `bun`. A symlink to bun shows `bun` too. Only a hard link or copy named `orbit` changes the name, so `bin/orbit` execs one (6 Dec 2026).

## Stage hand-in

- Reading a reply as the result was fragile: a verdict was the last json block in the text, a spec was "the whole reply", and a reviewer on a model that doesn't exist answered in plain prose that looked like a finished turn. Stage agents now submit through tools (ADR 0013). Text is read only to spot a usage limit and to quote in a block note.
- Orbit opens a session's window with `expect()` before a prompt and closes it with `take()` after, so a late call from an earlier turn can't pass for the next one.
- A refused call comes back as a tool result with `isError: true`, not a JSON-RPC error. Bad argument shapes become the same kind of result.
- `parseOwnedPaths` reads only the first "Owned paths" heading, and the template's placeholder bullet starts with `<`, so a spec that echoes its prompt hides its own paths.
- Not verified live: whether a read-only session may call the tools without a permission prompt. `decidePermission` allows a read-only session to call a tool whose title names Orbit's server and one of its tools (`mcp__orbit__submit_spec`, `orbit/submit_spec`). The title shape is a guess. Check the `permission` lines in the log.

## Codex permission requests

- Codex asks permission before every MCP tool call, even in read-only mode. The request's title is a generic "Run MCP tool?", its kind is `execute`, and its subject carries only the tool call's ID. The tool's name ("orbit: submit_design") is in the `tool_call_update` that comes just before. Orbit remembers each call's title by ID and checks that. Seen live on codex-acp 2.13.0.
- Orbit's tools pass only when the whole title is the tool's name, so a command that mentions one never does.
- A tool missing from `orbitTool` in `src/acp/session.ts` is refused on a Codex orchestrator, which is read-only. Codex reports it as "user cancelled MCP tool call". Eight were missing: `update_config`, `update_memory`, `add_owned_paths`, `waive`, `approve_spec`, `revise_spec`, `docs_search` and `docs_read`. Seen live on codex-acp 2.13.0 with `docs_search`: its `permission` line chose `cancel`, while `list_tasks` got `allow_once`. With the names added, all eight got `allow_once` live.
- A new tool on `/mcp` must be added to `orbitTool`. A test in `test/session.test.ts` reads the served list and names any tool that's missing.
- A Claude orchestrator asks no permission for Orbit's tools, so it never showed the fault. It called the same eight live with no `permission` line in the log.

## Knowledge tools

- Every agent session gets Orbit's knowledge tools over a second MCP URL (`/knowledge`) on the same server, so only the orchestrator sees the task tools. Tested through the JSON-RPC layer only, not in a live Claude or Codex session.
- Not verified: whether a read-only Claude session lets MCP tool calls through without a permission prompt, and whether the Codex read-only denial blocks `knowledge_add` (it denies anything that isn't a read, so it likely does).

## Retries and budgets

- A live test showed a human can press retry on two stale messages for the same block, seconds apart. Orbit now treats a block with an unchanged note as already announced until the task works again.
- A tiny task (spec, research, design, implement, two reviewers) counts about 270k tokens, because every step starts a fresh session that reads the repo. Budget accordingly.

## The merge guard

- In a live test the orchestrator ran `gh pr merge` and `git pull` in the user's checkout after the user said "1" in chat. Its prompt never said it couldn't. It runs with the user's own permissions, so only a hook stops it (ADR 0011).
- Claude Code's PreToolUse hook gets `tool_name` and `tool_input.command` for Bash, so one hook can guard edits and commands. The hook can't see what a script file or an alias runs.
- A permission request's `toolCall.rawInput.command` carries the command for an execute call, which lets the same check run for agents that ask before running one. Not seen against a real adapter.
- In a worker's scratch repo, the guard hook refused a commit or push run after a `cd`, or with a shell variable in the path. It passed with the repo's literal absolute path, one command per call. The hook also refused a command whose text only mentions a commit, such as a heredoc (T209).

## Branches

- Task IDs start again at T1 in a fresh state folder, so a new task can get an old run's branch name. The branch is still on GitHub with other commits, the push is rejected as non-fast-forward, and the task blocks. Orbit now checks local, remote-tracking and `git ls-remote` branches and adds -2, -3 and so on.
- A failed git or gh command used to surface only as "Failed with exit code 1". The error now names the command and git's own reason line, without its hints.

## Testing sessions

- A fake ACP agent is a few dozen lines of newline-delimited JSON-RPC on stdio. `SessionOptions.command` swaps it in for the adapter's bin, so session tests need no live Claude or Codex. It covers Orbit's side of the protocol only, not what the real adapters send.
- `git commit -q` with nothing to commit still prints "On branch ... nothing to commit" to stdout. Bun's `$` shows that unless the call has `.quiet()`.

## GitHub

- `gh api` fails the same way for a branch with no protection and for a user without admin access, so "can't read required checks" and "none required" look alike from outside.
- Some GitHub plans refuse draft PRs on private repos. Not reproduced.

## Headless

- `Bun.serve({ unix })` closes a request that sits idle for 10 seconds, with the same default as over TCP, and the types won't take `idleTimeout` for a unix socket. So `say` and `reply` don't hold one request open: they start the turn and ask for its answer in calls of at most 8 seconds.
- A unix socket path can't pass about 104 characters on macOS. `orbit serve` refuses a repo whose `.orbit/state/orbit.sock` is longer than 100.
- The agent sessions' SIGTERM handler calls `process.exit(0)` first, so `orbit serve` also removes its socket and `serve.json` in an `exit` handler.
- `fetch(url, { unix: path })` needs a URL with a host (any name works, Orbit uses `http://orbit`). A dead socket throws a connection error, which the client reports as "no serve running".
- `solid-js` loads its server build when Bun runs without the OpenTUI preload (as `orbit serve` does). The model's store works there, since nothing in the headless run needs a reactive effect.

## Pasted images

- A terminal sends no image bytes in a paste: copying an image and pressing cmd+v gives OpenTUI an empty `PasteEvent`. So Orbit reads the clipboard itself (`src/tui/clipboard.ts`, `osascript -e 'the clipboard as «class PNGf»'`, which prints `«data PNGf<hex>»`). Dragging a file from Finder pastes its path as text, quoted or backslash-escaped.
- `onPaste` on the `<textarea>` runs before the default insert. Calling `event.preventDefault()` stops the text going in, but the clipboard read is async, so Orbit only prevents the default when the paste is empty or names an image file. Other text pastes as usual, so copying cells from a spreadsheet (which also puts a PNG on the clipboard) pastes the text.
- In ACP v2 `capabilities.session.prompt.image` is an object, and `{}` means supported. A bare `true` fails the SDK's schema and is dropped, so a fake agent must send `image: {}`.
- Checked with `probeAgent` on 2026-12-07: claude-agent-acp and codex-acp both advertise `session.prompt.image`. Not checked: that either model reads the image it's sent.


## Tests and the enclosing repo

- `bun test` used to abort a stopped rebase in the worktree it ran in (T14, T26). Two `overrule` tests (now in `test/engine-review.test.ts` and `test/mcp.test.ts`) saved a task with no `worktree`. The overrule opens the PR in the background, so `Engine.merge` ran git with `cwd: undefined`. Bun's `.cwd(undefined)` means the process cwd. There it fetched from origin, ran `git rebase --abort`, tried a rebase of its own, then restored dirty files. Both tests passed.
- It only bites in a linked worktree. There `git rev-parse --git-dir` is absolute. In a plain clone it's `.git`, and `join(undefined, ".git")` throws first, so a clone can't reproduce it.
- The test log goes elsewhere, so `.orbit/state/log.jsonl` shows nothing. `GIT_TRACE2_EVENT=<file> bun test` records every git command and the repo it ran in.
- Rule for tests: never run git code where the cwd could fall through to the enclosing repo. Give every task that can reach a git step a `worktree` in a repo the test made.

## Test speed

- A full run takes about 2 minutes on a 10-core M1 Pro with no other test suite running. Measured on 2026-12-28, in this order:

  | Run | Time | Load average at the start (1, 5, 15 min) |
  |---|---|---|
  | Without `--timings`, writing the timings file | 119s | 4.6, 4.4, 3.7 |
  | Without `--timings` | 119s | 7.9, 27.2, 36.4 |
  | With `--timings` | 124s | 7.6, 21.2, 32.5 |
  | With `--timings` (one timing test failed) | 114s | 7.9, 18.0, 28.8 |
  | Without `--timings` | 134s | 7.8, 15.5, 25.8 |

  The high 5 and 15 minute loads are left over from earlier test runs. Only other full test suites were ruled out, not other work on the Mac.
- `--timings`, with times measured on the Mac, made no clear difference there. The runs with it overlap the ones without. So `bun run test` doesn't use it.
- CI splits the test files over 4 jobs with `--shard=<n>/4`, and uses `--timings=test/timings.json` to even them out. Without it, Bun deals the files out in name order, and the slow ones bunch up.
- `test/timings.json` holds times from GitHub, because times from the Mac balance the jobs badly there. This adds up each file's test time in two CI runs from before the split. The timings came from a third run:

  | Seconds of tests in each job | Run 1 | Run 2 |
  |---|---|---|
  | No timings file | 118, 88, 88, 189 | 139, 97, 100, 207 |
  | Timings from the Mac | 76, 162, 75, 170 | 96, 174, 88, 185 |
  | Timings from GitHub | 111, 127, 112, 134 | 136, 134, 132, 141 |

  Each job runs its files in parallel, so these aren't how long a job takes. That hasn't been measured on GitHub yet.
- A test file missing from `test/timings.json` still runs in exactly one shard, and a deleted file left in it does no harm.
- `bun test --parallel` spreads files over the cores, but runs the tests inside one file in turn. One long file sets the length of the run, so split it by feature and put its helpers in `test/fixtures/`.
- Each test file loads its modules afresh. `@opentui/solid/preload` compiled the whole TUI again for each one, about 1.4s of CPU. `test/solid.ts` keeps the compiled files in the temp folder, keyed by their contents.
- Starting git costs about 5 to 8ms of CPU on a Mac. Git starts were over two thirds of a full run's CPU when there were 50,000 of them, and they're still the biggest part. T321 cut them:

  | Git starts in a full run | Before | After |
  |---|---|---|
  | All | 50,141 | 40,619 |
  | `rev-parse HEAD` | 9,197 | 4,069 |
  | `status` | 6,799 | 6,679 |
  | `remote` | 3,904 | 1,299 |
  | `rev-parse --git-common-dir` | 2,068 | 0 |

- To count them, run `GIT_TRACE2_EVENT=<file> bun run test` and count the `start` events. A `sid` with a `/` in it is git starting git, such as a fetch.
- When you need HEAD and the dirty files at the same moment, call `headAndDirty`, not `headSha` and `dirtyFiles`. `status` hardly fell because it now answers for HEAD too.
- With no remote, `git ls-remote origin` takes `origin` for a folder and starts a second git before it fails. So `remoteHead` costs one start more there, and one less in a repo with a remote.
- These reads must stay fresh. Never keep their answer from before a turn, a hook, a check or a git write:
  - Owned paths: the dirty files in `beforeTurn`, `revertOutside` and `commit`, and the committed files in `check`.
  - What a turn moved: HEAD, the dirty files and origin's branch in `unmoved` and `untouched`. `unmoved` asks origin first, because it can be slow, then reads HEAD and the dirty files together.
  - The merge gate: everything in `src/merge/` that feeds it.
- Only where a checkout's git folders are is kept between calls (`gitDirs`).
- Make a test repo with `initRepo`, `initBare`, `initWithOrigin` or `fromSeed` from `test/repo.ts`. They run git once per file, then copy.
- The TUI keeps the terminal's palette between tests in a file. Some tests in the old `tui.test.tsx` only passed because an earlier one had set a dark background. A test that needs it calls `darkTerminal()`.

## Supervisor spike (8 Dec 2026)

From a throwaway spike for ADR 0019, now only in git history. Bun 1.4.5, claude-agent-acp 0.114.0, codex-acp 2.13.0.

- Bun's `socket.write` on a unix socket takes only what fits: 8192 bytes of a 4 MB write. The rest is gone unless you keep it and send it on `drain`. It doesn't throw.
- `Bun.listen({ unix })` fails with `EADDRINUSE` when any file is at the path, live socket or not. `stop(true)` removes the socket file, but a killed process leaves it.
- Both adapters exit on their own when their parent is SIGKILLed, since their stdin closes. Not checked: whether a command an agent is running dies with them.
- An agent keeps working with nobody listening. Claude ran two more commands while the client was down, and the SDK's `nextUpdate` delivered every update.
- Claude Code refuses a bare `sleep 25` from its shell tool and ends the turn asking what to do. A test that needs a long command should use something like `bun -e "await Bun.sleep(25000)"`.
- A Codex API key out of quota ends the turn in about a second: the text "Quota exceeded. Check your plan and billing details." then idle with `stopReason: "error"`. The session still starts, so a login check doesn't catch it.
- Claude rejoins mid-turn. Through `orbit serve` (T71), a reload in the middle of an orchestrator, spec agent, worker or reviewer turn lost no turn and ran none twice.
- Claude retries a held MCP call. It got "Orbit is reloading. Nothing happened. Call this again." after 45 seconds, called again at once, and that call went through once (T71).
- Not checked: the Codex mid-turn kill, because the API key was out of quota. Check it before relying on it.
- Also not checked: a permission request while Orbit is down, a held call the agent gave up on, a delivered call that was never answered, a held `initialize` or `tools/list`, and how long either agent waits on a slow MCP call.

## Concurrent worktrees

- Concurrent `git worktree add` in one repo races: one reads the other's half-written `.git/worktrees/<id>/` and dies with `failed to read .git/worktrees/T2/commondir`. The queue starts tasks in parallel, so it blocked real tasks and showed in CI as 15s test timeouts.
- `git fetch` and `git branch` die on a half-written entry too. A failed fetch would start a task from local HEAD.
- Orbit runs `worktree add`, `worktree remove` and `fetchBranch` one at a time per repo (`oneAtATime` in `src/tasks/git.ts`). The queue is in-process, so two Orbit processes on one repo can still race.

## Checks

- A `bun run test` check in T108 hung for 16 hours (9 Dec 2026). One bun test worker sat stopped (macOS state `T`) in its own process group on Orbit's terminal, and the check had no time limit, so the task stayed at build with no card. Quitting Orbit left it running. What stopped it isn't known: it didn't happen again under a pseudo-terminal. A check now runs in a session of its own with no terminal, gets `checks.minutes`, and is stopped with its process group on timeout, on quit and on reload.
- A check that leaves a background process running keeps its output pipe open, so reading the output waits for that process. Orbit stops the check's process group as soon as the check exits, then reads the output.

## Typing lag

The TUI's input sometimes stalled while agents streamed. Every run now logs each event-loop stall over 50ms as `tui stall { ms, during? }` in `.orbit/state/log.jsonl` (`watchStalls` in `src/log.ts`, started by `startRuntime`). `during` names the slowest `timed(label, fn)` step since the last check, such as `watcher`, `ThreadScroll read`. It's best effort: a stall in untagged code has no `during`.

- **Cause:** every streamed chunk was applied to the model at once. Each `threadStream`/`feed` call re-ran what reads the thread (all the items rebuilt, the list diffed) inside the call. It showed as `during: feed` and `threadStream`, and it grows with thread length.
- **Fix:** `src/tui/coalesce.ts`. `runtime.ts` applies a text chunk at once, but if that took over 8ms, the chunks after it wait up to 50ms and are applied together. Replayed chunks are never held. Anything that isn't a text chunk (a tool call, a notice, a thread event, the end of a turn, a chat save, a stop) flushes first, so order holds. The stalls left are mostly frames.
- **Measured and not a cause:** the 2s watcher (usage, baseline, halt file), `ThreadScroll`'s 100ms read, the spinners and the sync store calls, whose writes are small files.
- **Not checked:** a live agent run. The stalls were reproduced in `testRender` with seeded and saved chats.

### A long chat froze the TUI (T155)

Enter took 1-2s in a long session. `tui stall` lines came every 2-3s with no `during`, more often as the chat grew.

- **Cause:** two things, both growing with the chat.
  - Each folded tool line in `ChatLine` (`src/tui/app.tsx`) filtered all `s.items` for its turn. Each line reran on any change to any item, so every new notice or tool call paid for all of them inside the call (`model.notice` itself).
  - `model.say`, `notice`, `warn` and `shell` added an item by replacing the `items` array. That tells every item's signal it changed, so every line's `Switch` re-evaluated.
  - Smaller: `sections` handed `Index` fresh objects every time, so every section and entry redrew. `sectionParts` was quadratic in sections. `newestFold` re-parsed every earlier reply's Markdown on each chunk until it found a fold.
- **Fix:** the folded lines read one `toolsByTurn` memo, built once. `model.push` sets the next index, so the array stays. `reuseSections` keeps the old section and entry objects when they didn't change. `partsTurn` is one backwards pass. `newestFold` keeps each reply's fold by its text. The slow steps are in `timed`: `chat sections`, `chat tools`, `chat fold`, so a future stall names them.
- **Test:** `test/chat-scale.test.tsx`. It fails on the old code.

### The chat draws only the visible part (T160)

- **How it works:** the chat's `<scrollbox>` mounts only the sections within one screen above and below the viewport (`visibleRange` in `src/tui/chat-window.ts`). One blank box of the summed height stands in for everything above, and one for everything below, so there are no per-section stand-ins and the layout walks about 20 sections, not 750. A section's height is measured when drawn (`onSizeChange`) and kept by index. One never drawn is estimated from its text (`wrappedRows`). Measures reset when the width or `showTools` changes, and an estimate is kept with the width it was made for (T292).
- **Scroll position:** `settleChat` reads `scrollTop` after a frame where the scrollbar's `change` or a size change fired. At the bottom the top is `Infinity`, so the window is the tail and following stays exact (the last sections are always real). Reading back, a section above the viewport that measures other than its estimate scrolls the box by the difference, so the text you read stays put. A small jump is possible while scrolling quickly over sections never drawn.
- **Copy:** a drag-select copies only what is mounted, as a scrollbox selection does today.
- **Not covered:** a chat with one section of thousands of entries still draws them all.
- **Tests:** `test/chat-scale.test.tsx` (2500 items, a fraction mounted, last lines at the bottom, scroll to the top, stay put as items arrive, send and `End` resume following, plan question scrolls into view) and `test/chat-window.test.ts`.

## The orchestrator's chat was lost after a reload (T233)

- **A rejoin never saved the agent session ID.** `startOrchestrator` set `chatAcp` (the chat's link to the agent session) and wrote `orchestrator-session.json`. `adopt`, which takes over the supervisor's kept session after `/reload`, did neither, so `chat.json` was saved with no `acp`. A full restart then resumed the session but `readChat(..., acp)` matched nothing, and the chat was gone. Fixed: `adopt` saves the ID from the supervisor's `welcome`.
- **A failed resume threw the chat away.** It now stays on screen above the "Couldn't resume" notice. The fresh session gets no history.
- **Not found: what wrote `3d2c57cb`.** On 2026-12-14 the saved ID was `3d2c57cb`, which has no transcript. Ruled out: only `startOrchestrator` writes `orchestrator-session.json`, from a started session's ID, and `log.jsonl` has no orchestrator `session_start` between the resume of `5aba44ad` at 17:48:10 on 13 Dec and the failure at 07:13. The tests use temp repos. So the write came from outside this log, which is still unexplained. The only trace of the ID is an empty `~/.claude/session-env/3d2c57cb` folder made at 20:54:07 on 13 Dec.
- **Unproven hypothesis:** `claude-agent-acp` (`dist/v1/acp-agent.js`, `createSession`) gives a probe (`optionsOnly`) a random Claude session ID, and a fresh-context restart (`publicSessionId`) a random private ID under the kept public one. Either could make an empty session-env folder. Nothing shows the adapter told Orbit such an ID.
- **Self-check:** on a start with no kept session, if `chat.json`'s `acp` differs from `orchestrator-session.json`, the chat's ID is resumed and `orchestrator_session_mismatch` is logged. A live headless run (start, chat, `/reload`, restart) kept one ID and resumed it.

## What Claude's adapter sends in `available_commands` (T96)

- **Skills are in the list.** A live headless run (`orbit serve` in a `bun run scaffold --new` repo, Claude via `claude-agent-acp`, one `orbit say`) logged `count: 125`, then 127, 133 and 128 as the adapter sent more updates. `worthwhile-tests` was among them. The user's own skills, Claude Code's built-in commands (`compact`, `init`, `model`), plugin skills named `plugin:skill` (`engineering:debug`, `humanizer:humanizer`, `anthropic-skills:computer-use`) and MCP prompts named `mcp:server:prompt` (`mcp:rea:trace_crash`) all arrive. The list changes during startup (MCP prompts come late), and each update replaces the one before.
- **Why the skill seemed missing.** The `/` list opened only when `/` was the first character, so a skill typed mid-line (`please use /wor`) showed nothing. It now opens on a `/word` anywhere and offers the agent's commands.
- **The log cut the names.** `clip` in `src/log.ts` keeps 50 items per array and 2000 chars per string. The `commands` event now logs `names` as comma-joined chunks of at most 1500 chars, so every name is there. Join the chunks with `,` to read them.
- **Not run:** other agents (Codex, Gemini, and the rest). Only Claude was run live.

## cmd+up and cmd+down as `super` (15 Dec 2026, T107)

- **OpenTUI already asks for it.** `createCliRenderer` builds the kitty keyboard flags from `useKittyKeyboard ?? {}`, so with no option it still sends disambiguate + alternate keys. A terminal that speaks the protocol reports cmd as the `super` modifier (`key.super`, binding string `super+up`). `src/tui/run.tsx` needs no change, and no existing key changes. In `testRender`, pass `kittyKeyboard: true` or `mockInput` sends no `super`.
- **Checked live:** only that Ghostty is installed here. Its default keybind list (`ghostty +list-keybinds --default`) binds `super+home` and `super+end` (scroll to top and bottom) and nothing on `super+up` or `super+down`, so those reach the app. Rex was not driven by hand: not checked.
- **Only read about (not run):** Terminal.app has no kitty protocol and keeps cmd+arrows for its own scrollback, so Orbit never sees them. iTerm2 (3.5+) and kitty support the protocol, but their own key mappings (iTerm profiles, kitty's macOS `cmd+up`/`cmd+down` scroll defaults) win over the app unless you remove them. WezTerm ships with the protocol off (`enable_kitty_keyboard = true` turns it on). Treat all of these as unverified.
- **So the fallback keys matter.** `Home`, `End`, `PgUp` and `PgDn` work in every terminal, and the `? keys` list shows both.

## `/compact` over ACP (T114)

- **It works as a normal command turn.** A live headless run (`orbit serve` in a `bun run scaffold --new` repo, Claude via `claude-agent-acp`, `orchestrator.compactAt` 20000, two `orbit say`) logged `used: 40950` at the end of the second turn, then a prompt `/compact`, `compaction_update` updates, and the next `usage_update` at `used: 12024`. So the next usage event does drop, and the turn ends with an ordinary idle and `end_turn`.
- **What it streams back.** No `agent_message_chunk` text and no tool calls: only `compaction_update` session updates (they land in the log as `update`) and the usage updates. Orbit still holds back any text or tool of a compact turn from the chat.
- **The probe sees `compact` too.** `probeAgent` reads `availableCommands` from the `session/new` reply, and waits up to 2 seconds for an `available_commands_update` if it's empty. `orbit doctor --all` showed the Compact line passing for Claude.
- **Not run:** Codex and the other agents. Only Claude was run live.

## What Orbit costs

Measured live with Claude in December 2026, on one machine with one user's setup. The run-by-run tables are in git history.

- Dollars are Claude Code's own `total_cost_usd`, or tokens at the same prices. That figure matches a cache write at 2x the input price, the 1-hour rate. Orbit's own cache lifetime isn't logged.
- A session's start-up is its first model call: `input + cache read + cache write`. Read it from Claude's transcript (`~/.claude/projects/<cwd>/<sessionId>.jsonl`). The `tokens` events in `log.jsonl` sum a whole turn, so they count the prefix again on every tool call.

### Session start-up tokens by source

T127. Sonnet in every role, 4 `orbit serve` runs of one small task in a scaffolded repo. The split adds one source at a time to a plain `claude -p` session with no plugins or MCP servers.

| Role | Claude Code's own | Orbit's MCP tools | Orbit's prompt | Whole start-up |
| --- | --- | --- | --- | --- |
| Orchestrator | 26,936 | 5,178 | 3,158 | about 35,960 |
| Spec agent | 26,936 | 1,128 | 603 | about 27,890 |
| Worker | 26,936 | 1,353 | 921 | about 28,640 |
| Reviewer | 26,936 | 1,215 | 592 | about 28,220 |

- **Orbit's part:** about 1.7k to 2.3k tokens in a worker's, reviewer's or spec agent's session, and about 8k in the orchestrator's. On a small task (orchestrator, worker, one reviewer) that's 13% of the start-up tokens, about $0.06.
- **Claude Code's own part:** about 27k. Its built-in tools are 19.2k, its system prompt 3.6k and the user's skills list 3.4k. A lean session was 17.3k on 6 Dec 2026. How much of the growth is Claude Code's and how much the user's setup isn't known.
- **The repo's `AGENTS.md` and `CLAUDE.md`:** every session pays them, through the adapter as in the CLI. This repo's cost 2.7k. The scaffolded repo has neither, so the table leaves them out.
- **The rest:** the first message was 23 tokens for the orchestrator and 250 to 330 for a stage. The user's `bear` MCP server added 1.8k to the orchestrator.
- **`alwaysLoad` is what makes Orbit's tools cost this.** Without it, Claude Code defers them, and the orchestrator's 16 tools cost 218 tokens.
- A session through the adapter starts about 1k smaller than the same `claude -p`, in every role. Which part it drops wasn't found.
- `--setting-sources project` started smaller on its own (20.3k) than with `--disable-slash-commands` added (23.4k). Not explained.
- **Main limit:** the split comes from the CLI, not the adapter. It's from before Orbit trimmed the tools (T131) and skills (T137), below.

### Orbit against plain Claude Code, 5 runs each

T122. Two tasks in a real Lua plugin, five runs of each in each arm. Plain was one `claude -p` prompt on sonnet. Orbit ran sonnet with one opus reviewer. A script checked each result, and an opus session that didn't know which arm it came from scored each medium diff.

| Task | Plain | Orbit | Orbit's cost against plain | Checks passed (plain, Orbit) |
| --- | --- | --- | --- | --- |
| Small, one function | $0.14, 9s | $0.46, 33s | 3.2x | 5/5, 5/5 |
| Medium, four files and tests | $0.22, 27s | $0.53, 56s | 2.4x | 5/5, 5/5 |

- The blind scores were about the same: 5.0 for correctness and scope in both arms, and 3.8 (Orbit) against 3.6 (plain) for tests.
- On the medium task, Orbit's worker or reviewer caught an existing test the change broke in 3 of 5 runs. Plain caught it in none. All 3 then blocked, because the worker didn't own that test file.
- `--permission-mode acceptEdits` allows no Bash, so plain couldn't run the tests.
- **Main limit:** two tasks, before Orbit trimmed the tools and skills. It hasn't been measured again. Runs where the orchestrator edited the file itself and made no task were left out (see "The orchestrator edited files through `python3`").

### Plain Claude Code following Orbit's process

T125. The same medium task and checks, five runs. Plain Claude Code got the shell and was told to plan, build, run the suite, have an opus subagent review the diff, and fix what it found.

| Arm | Cost | Wall | Caught the broken test | Blind: correct / tests / scope |
| --- | --- | --- | --- | --- |
| Plain, following the process | $0.51 | 255s | 5/5, and fixed it | 5.0 / 3.8 / 5.0 |
| Orbit (from T122) | $0.53 | 56s | 3/5, and blocked | 5.0 / 3.8 / 5.0 |

- So the process is what costs, and what catches the fault. What Orbit adds is that the steps can't be skipped.
- The suite caught it in 4 runs and reading the code in 1. The review never did.
- **Main limit:** one task, and no run skipped a step or needed a second review. The Orbit row was copied from T122, not run again.

## Claude Code doesn't read an identical appended prompt back from the cache (T132, 21 Dec 2026)

- Orbit's appended prompt for a stage role is byte-identical from task to task. A later session of the same role still writes it to the cache again, about 13k tokens with the stage's tools and first message.
- The read stops at about 15k tokens, where Claude Code's own prompt and built-in tools end. Something in Claude Code's part, before the appended text, differs each session. What it is wasn't found.
- The working directory and git status don't change that. Plain `claude -p` with the same appended prompt read the same 14.6k in the same folder, in another folder and after an untracked file was added.
- So the only way to pay less for Orbit's text is to make it shorter.
- Not checked: whether the adapter breaks the cache at the same place as the CLI, which ran the folder and git status test.

## MCP tool-call timeouts (how long `run_checks` may hold)

Found for T116. `run_checks` holds until the checks end, so the ceiling must stay under each agent's MCP tool-call timeout.

- **Claude Code** (claude-agent-acp 0.114.0, claude-agent-sdk 0.3.333, its native `claude` binary): the default is `1e8` ms, about 27.8 hours. Source: the binary's code, not docs. A per-server `timeout` (at least 1000 ms) or `MCP_TOOL_TIMEOUT` overrides it, and the result is clamped to 2147483647 ms. The server's own help text calls it a "hard wall-clock limit per call; progress notifications do not extend it". Not tested live.
- **Codex** (codex-acp 2.13.0 as pinned, codex-cli 0.177.4 installed): `tool_timeout_sec` per MCP server in Codex's config, default 60 seconds. Source: Codex's documented default, and the key is present in the installed binary. The binary doesn't show the default, so 60 is from the docs and not confirmed live. Orbit passes its servers over ACP, which has no field for it, so a Codex call that holds past 60 seconds fails.
- So one constant wastes the gain. `RUN_CHECKS_WAIT_MS` (30 minutes, `src/tasks/checks.ts`) is for Claude, and `toolCallWaitMs` in `src/acp/session.ts` caps it per session (24 hours for Claude, 50 seconds for Codex and any other agent). The engine reads it by the worker's agent kind, because the supervisor's proxy session carries no limit.

## The orchestrator edited files through `python3` (T122, fixed in T124)

In T122's runs the orchestrator often edited the target file itself with a `python3` heredoc in Terminal. No task was made, so no build or review ran. The guard split the heredoc into plain words and `python3` names no write target, so nothing looked like a write. The guard now refuses an interpreter (python, node, perl, ruby, php) running inline code for the orchestrator: heredoc, `-c`/`-e`, or code piped or redirected in. The reason tells it to hand the change to a task. A script file (`python3 tool.py`) that writes is still not seen.

## Trimmed Claude tool sets per role (21 Dec 2026, T131)

Follows "Session start-up tokens by source" (T127), which found Claude Code's built-in tools cost 19.2k of a ~27k start-up.

**Route.** claude-agent-acp reads `_meta.claudeCode.options.tools` (an array of tool names) from the new-session request and hands it to the Claude Agent SDK as `tools`. It defaults to the `claude_code` preset only when `tools` is absent. `allowedTools` and `disallowedTools` also pass through, but they gate permissions and don't remove a tool from the prompt. `tools` does. Orbit sends it from `claudeTools()` in `src/acp/session.ts`, in the Claude (`meta`) branch, whenever the session has an `access`. A session with no `access` keeps the full preset. Agents without `meta` (Codex, fakes) get the same request as before.

**Tool set per role**

| `access` | Roles | Tools |
| --- | --- | --- |
| `read-only` | orchestrator, spec agent, reviewers, research and design reports, `orbit run` reviewers | `Read`, `Grep`, `Glob`, `Bash`, `Skill`, `WebFetch`, `WebSearch` |
| `workspace-write` | workers | the above plus `Edit`, `Write`, `MultiEdit` |
| either, with `agentMcpServers` on | | plus `ToolSearch` (the user's own MCP servers are deferred behind it; Orbit's are `alwaysLoad`) |

- `Bash` stays for every role: the guard allows read-only commands and the prompts use `git` and `ls`. The guard hook's matcher (`Edit|Write|MultiEdit|NotebookEdit|Bash`) only needs the edit tools to exist for workers. `WebFetch` and `WebSearch` stay for research and design reports.
- `Skill` stays for every role: sessions keep the user's and the repo's skills (ADR 0017), and turning skills off is out of scope. It is the biggest part of the trimmed set: the tool lists every skill, which cost 11.4k tokens on this machine (12,023 without `Skill`, 23,393 with it). That is more than T127's 3.4k skills figure because the user has more skills now. A user with few skills pays far less.
- Dropped for every role: `Agent` (sub-agents), `NotebookEdit`, `TodoWrite`, plan-mode, worktree, cron, background-shell and the other tools no Orbit prompt mentions. Orbit's MCP tools still load.
- Cost of the sets alone, measured with `claude -p --tools ...` (first call): read-only without `Skill` 12,023, with `Skill` 23,393, with `Skill` and edit tools 23,967. The full preset, in T127's run, was 26.9k.

**Start-up tokens, before and after** (first model call, `input + cache read + cache write`, from `~/.claude/projects/<cwd>/<sessionId>.jsonl`, as T127). Same setup as T127 (sonnet in every role, scaffolded "full" repo, one task with a full spec). "Before" is T127's range. "After, with `Skill`" is the shipped set, 1 live run. "After, no `Skill`" is a first live run before `Skill` was added back (reviewer feedback: ADR 0017), kept to show where the cost is.

| Role | `access` | Before (T127) | After, with `Skill` | After, no `Skill` |
| --- | --- | --- | --- | --- |
| Spec | read-only | 27,879-27,905 | 20,582 | 10,554-10,797 |
| Worker | workspace-write | 28,623-28,662 | 21,946 | 12,211 |
| Reviewer | read-only | 28,197-28,244 | 20,952 | 11,084 |
| Orchestrator | read-only | 35,955-35,963 | 40,225 | 30,715 |

- So the shipped saving is about **7k per stage session** (25%), not 17k. The other ~10k is the skills list, which Orbit keeps by design. The skills list is bigger on this machine than in T127, so part of the gap is the user's setup growing, not only Orbit's change. **The orchestrator costs more than before:** a fresh orchestrator session (new `orbit serve` in a new scaffolded repo, first call from its transcript) started at 40,225, against T127's ~35.96k. T127's figure included 1.8k for the user's `bear` MCP server, which this run didn't have, so the like-for-like gap is about +6k. Keeping `Skill` adds about 9.5k to the orchestrator (30,715 without, 40,225 with), and that outweighs what the trimmed built-in tools save it, because the skills list has grown since T127 (11.4k now against 3.4k then). Dropping the user's skills would take the numbers in the last column, but that's a separate decision.

- Live runs, Claude in every role. First run (no `Skill`): the orchestrator created the task, the spec agent handed in (`submit_spec`), the worker wrote `hello.txt` and handed in (`submit_build`), and the reviewer handed in (`submit_verdict`). Second run (with `Skill`, the shipped set): the spec agent, worker and reviewer did the same for `hello2.txt`. The orchestrator created that task too. A third fresh run measured only the orchestrator's start-up and its task creation. Each stopped at "Couldn't open a PR" (no GitHub), as expected. The task had no checks configured, so the worker's `run_checks` had nothing to run.
- Not explained: the orchestrator's 30.7k is well above the sum of the base tools and Orbit's own parts. Not chased.
- Not covered: a task where a role reaches for a dropped tool. If a prompt starts needing one, add it to `claudeTools()`.

## Skills per role (21 Dec 2026, T137)

- Claude: the adapter spreads `_meta.claudeCode.options` into the SDK's query options, so `skills?: string[] | 'all'` passes through. A list enables only those skills. Unlisted ones are hidden from the model and rejected by `Skill`. Left out, the CLI keeps every skill. Orbit sends `[]` for none and drops `Skill` from the tool list then.
- Plugin skills (`plugin:skill`) don't load in a stage session by default, because lean sessions turn the user's plugins off. They do load when the config's `plugins` list turns the plugin on for the role (T278, below).
- Codex: codex-acp only turns off skills it can't support (`disableUnsupportedSkills`). It has no option to limit the rest, so Orbit treats it as all or none. A skill list on a Codex role fails the start, and with none it keeps all of them.
- Measured 21 Dec 2026, Claude (claude-agent-acp, the CLI's default model), a read-only lean session in a scaffolded repo, first model call, `input + cache read + cache write`, on this machine's skills: `skills: []` 8,595 tokens (no `Skill` tool, and the agent said it had no skills). `skills: "all"` 18,455. `skills: ["grilling"]` 9,343, and the agent listed only `grilling`. So skills cost about 9.9k here, and one named skill about 0.7k. This is a smaller figure than T131's 11.4k because that one also counted the `Skill` tool's own entry. This run was a direct session through `startAgent`, not a full `orbit serve` task. A full `orbit serve` run from a task worktree can't start Claude: the worktree has no `node_modules`, so `orbit serve` fails at start with `ENOENT ... worktrees/T137/node_modules/.bin/claude-agent-acp` (logged as `start_orchestrator`). Run it from a checkout that has `node_modules`. The `[]` and one-skill cases show the adapter passes `skills` through and that an empty list hides every skill.

- OpenTUI has no public way to write raw bytes: its native session writes frames straight to stdout. Orbit's notifications (OSC 9, OSC 777, BEL in src/notify.ts) go out with one `process.stdout.write` of a few dozen bytes, which lands between frame writes in practice. If one ever splits a frame's escape, move it behind a renderer API.

## Adapter on PATH (T168)

- Orbit runs a packaged adapter from PATH first (ADR 0035). A global install puts a symlink in bin that points into the package folder, so doctor resolves the link and walks up to the package.json named for the package to get the version. `--version` is the fallback.
- Under `bun run`, PATH starts with Orbit's own `node_modules/.bin`. `pathBin` treats that hit, or a symlink to it, as bundled.

## The model option's real name (T170, 22 Dec 2026)

Live check: `probeAgent("claude")` through the PATH adapter, which is a real `session/new`. Codex wasn't checked.

- The model option is `id: "model"`, `current: "opus"` (the alias, not a full ID). Each choice has `value`, `name` and `description`.
- Aliases have a version in `name`: `opus` is `Opus 5.5`, `sonnet` is `Sonnet 5.5`, `fable` is `Fable 5.2`, `haiku` is `Haiku 5.5`. The description is a tagline ("For complex work and everyday tasks").
- `default` has `name: "Default (recommended)"` and the real model in `description` (`Opus 5.5`).
- Full IDs (`claude-opus-4-8`, `claude-haiku-4-5-20251001`) have names like `Opus 4.8`, `Haiku 4.5`.
- `liveModelName` in `session.ts` turns these into `opus-5.5`. It reads Claude only and returns undefined for other agents, so the input rule keeps the config's label.

## A global install from npm (T203, Bun 1.4.5)

- `bun install -g` puts Orbit's dependencies beside the package, not inside it: the adapters are in `<global>/node_modules`, their bins in `<global>/node_modules/.bin`.
- An upgrade replaces the package folder. Anything Orbit writes there, such as the named copy of bun, is lost while it runs.
- The adapters' bins start with `#!/usr/bin/env node`. With no `node` on PATH, doctor says each agent "couldn't start" with "ACP connection closed".
- `bun pm pack` leaves `bun.lock` out even when `files` lists it.
- With `XDG_CACHE_HOME` set but empty, Bun writes its transpiler cache to `bun/` in the current folder.

## Antigravity reads AGENTS.md when told to (T249, 24 Dec 2026)

Live with `agy` 1.6.4 as the only reviewer, through `orbit serve` in scaffolded repos with an `AGENTS.md` at the root. Claude was the orchestrator and worker.

- In two runs whose brief never mentioned the file, the review prompt named its path once. The reviewer's first reads after that prompt included `AGENTS.md`, and they completed before `submit_verdict`. `.orbit/state/log.jsonl` shows it as a `tool_call` named `File AGENTS.md` with the role `review`.
- Both verdicts were approve, and their summaries named the closing line that only `AGENTS.md` asks for.
- The work followed the file's rule both times, so these runs don't show a reviewer catching a broken rule. There was also no run without the paragraph to compare with.

## The read-only guard allows writes under `/tmp` (T257, 24 Dec 2026)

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
- The task stopped at "Couldn't open a PR" (no GitHub), as expected.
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

## Usage limits, agent by agent (T285, 26 Dec 2026)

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
| Codex (codex-acp 2.13.0) | Not in the adapter's code: a limit fails the turn | Seen with an API key: "Quota exceeded. Check your plan and billing details." | The adapter sends the limit as text, then an idle with `stopReason: "error"`. One path in its code can give that error the message "Internal error" alone, so Orbit reads the last text too. Not seen live |

- Claude's SDK exports its limit messages as `USAGE_LIMIT_ERROR_PREFIXES`. Several have neither "limit" nor "quota" in them, such as "You're out of usage credits". Orbit missed those, and now matches them.
- Codex's binary has some like that too: "Your workspace is out of credits" and "You hit your spend cap". Orbit now matches them. Not seen live.

**Live, 26 Dec 2026**, through `orbit serve` in scaffolded repos, with Claude as orchestrator, worker and fallback:

- With real `agy` as the reviewer, the guard check passed and its verdict went in as normal.
- With a stand-in `agy` on `PATH` (the fake v1 agent) that answers the guard check with the quota message, Claude took the review over in the same second and approved it.
- Both tasks stopped at opening the PR, as a scratch repo does. The real quota wasn't used up, and Codex wasn't run.
