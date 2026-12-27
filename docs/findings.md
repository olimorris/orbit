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

To finish, someone with a Gemini login must: (1) run `gemini --acp` and read `session/new`'s config options, for a `mode` or approval-mode such as `plan`; (2) start a session in that mode and have it try to edit a file and run a command, and see the guard stop it; (3) check whether a trusted folder keeps project hooks; (4) set `guard` in `src/acp/agents.ts` (add a guard kind if none fits), and gate roles by what the guard covers; (5) run the headless test in `docs/guide/adding-an-agent.md` and record it here.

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

Live with `agy` 1.6.3, logged in, in temp folders. The guard tests ran in `auto` mode with a client that allowed every permission request, so only the hook could stop a write. The results are what was on disk, not what the agent said. The research before this is in [research/antigravity-guard.md](research/antigravity-guard.md).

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

- User settings load into every Claude Code session, headless workers included, so a user's permission rules can deny `git commit` ("Permission denied: [Destructive or Unwanted Actions]"). A worker can't be relied on to commit. Orbit's code stages and commits instead, within owned paths.

## Reviewers

- Codex answers a model it can't use with a normal text reply ("The model `gpt-6.2` does not exist or you do not have access to it."), not a thrown error, so the turn looks finished. Orbit now sets the model through the session config option, which fails the start with the list of models, and a reviewer that never calls `submit_verdict` counts as a failed review.
- Leaving `model` unset is safest: the adapter then uses the agent's own default.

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

## Branches

- Task IDs start again at T1 in a fresh state folder, so a new task can get an old run's branch name. The branch is still on GitHub with other commits, the push is rejected as non-fast-forward, and the task blocks. Orbit now checks local, remote-tracking and `git ls-remote` branches and adds -2, -3 and so on.
- A failed git or gh command used to surface only as "Failed with exit code 1". The error now names the command and git's own reason line, without its hints.

## codex-acp

- Codex's `mode` config option offers `read-only`, `workspace-write`, `agent` (the default) and `agent-full-access`. In `agent` it ran a plain command without asking permission, and Claude's adapter did the same in its default mode, so denying permission requests can't make either read-only. Orbit sets Codex's `mode` instead, and refuses to start a Codex session that has no such option.
- Codex's effort option is `reasoning_effort` (low to ultra), Claude's is `effort` (default, low to max). Orbit maps one `effort` setting to whichever the agent has.
- Codex has no hooks, so nothing stops it before it edits outside the owned paths. Orbit reads the worktree after each turn and puts back what's outside them. It also checks the branch head and the remote branch, since a worktree's git directory lives in the main repo's `.git`, outside Codex's workspace, and the sandbox should make a commit, push or merge fail. Unchecked live.
- Neither check can stop a read-only session in your own checkout (the spec agent, the orchestrator) from touching your uncommitted changes, so Orbit doesn't revert there.

## Testing sessions

- A fake ACP agent is a few dozen lines of newline-delimited JSON-RPC on stdio. `SessionOptions.command` swaps it in for the adapter's bin, so session tests need no live Claude or Codex. It covers Orbit's side of the protocol only, not what the real adapters send.
- `git commit -q` with nothing to commit still prints "On branch ... nothing to commit" to stdout. Bun's `$` shows that unless the call has `.quiet()`.

## GitHub

- `gh api` fails the same way for a branch with no protection and for a user without admin access, so "can't read required checks" and "none required" look alike from outside.

## Reviewers

- A reviewer's name is `agent/model`, or just `agent` when it uses the agent's default model, like `codex`. The orchestrator has to quote it exactly to `overrule`.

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

- `bun test` used to abort a stopped rebase in the worktree it ran in (T14, T26). Two `overrule` tests (`test/engine.test.ts`, `test/mcp.test.ts`) saved a task with no `worktree`. The overrule opens the PR in the background, so `Engine.merge` ran git with `cwd: undefined`. Bun's `.cwd(undefined)` means the process cwd. There it fetched from origin, ran `git rebase --abort`, tried a rebase of its own, then restored dirty files. Both tests passed.
- It only bites in a linked worktree. There `git rev-parse --git-dir` is absolute. In a plain clone it's `.git`, and `join(undefined, ".git")` throws first, so a clone can't reproduce it.
- The test log goes elsewhere, so `.orbit/state/log.jsonl` shows nothing. `GIT_TRACE2_EVENT=<file> bun test` records every git command and the repo it ran in.
- Rule for tests: never run git code where the cwd could fall through to the enclosing repo. Give every task that can reach a git step a `worktree` in a repo the test made.

## Supervisor spike (8 Dec 2026)

From `scripts/spike/` (ADR 0019). Bun 1.4.5, claude-agent-acp 0.114.0, codex-acp 2.13.0.

- Bun's `socket.write` on a unix socket takes only what fits: 8192 bytes of a 4 MB write. The rest is gone unless you keep it and send it on `drain`. It doesn't throw.
- `Bun.listen({ unix })` fails with `EADDRINUSE` when any file is at the path, live socket or not. `stop(true)` removes the socket file, but a killed process leaves it.
- Both adapters exit on their own when their parent is SIGKILLed, since their stdin closes. Not checked: whether a command an agent is running dies with them.
- An agent keeps working with nobody listening. Claude ran two more commands while the client was down, and the SDK's `nextUpdate` delivered every update.
- Claude Code refuses a bare `sleep 25` from its shell tool and ends the turn asking what to do. A test that needs a long command should use something like `bun -e "await Bun.sleep(25000)"`.
- A Codex API key out of quota ends the turn in about a second: the text "Quota exceeded. Check your plan and billing details." then idle with `stopReason: "error"`. The session still starts, so a login check doesn't catch it. So the Codex mid-turn kill wasn't checked, because the API key was out of quota. The build tasks must check it before relying on it.
- Not checked: the Codex mid-turn kill, because the API key was out of quota. The build tasks must check it before relying on it. Also not checked: a permission request or MCP call held across one, and how long either agent waits on a slow MCP call.

## Repo- and agent-specific rules

Audit of `src/` and `prompts/` (8 Dec 2026, T61). Read from the code, not reproduced live. The `src/acp/` merge hold is already gone. Line numbers are as of this audit.

### Repo assumptions

- **High** - `src/mcp/server.ts:135` (told to by `prompts/orchestrator.md:7`): `update_roadmap` replaces the repo's own `ROADMAP.md` in your checkout. A tracked one is left dirty, which also stops the local base update. Fix: keep the roadmap under `.orbit/`, or make the path a setting.
- **Medium** - `src/tasks/git.ts:89`: a new worktree has no untracked setup (`.env`, virtualenv, submodules, installed packages), so checks can fail for reasons the worker can't fix. Fix: add a worktree setup hook.
- **Medium** - `src/tasks/engine.ts:944` and `:686`: output a check or tool writes that isn't gitignored counts as an edit outside owned paths. It fails later checks, or is deleted after a worker turn. Fix: count only what the worker's turn changed, not what checks made.
- **Medium** - `src/config/workflow.ts:50`: `SPEC.md` and `GLOSSARY.md` are shared by default. A repo using those names for something else gets parallel edits and conflicts. Fix: default `shared` to `[]` and set it in this repo's `workflow.yaml`.
- **Medium** - `prompts/orchestrator.md:8`: the orchestrator is told `SPEC.md` and `GLOSSARY.md` never make tasks wait, whatever `shared` says. Fix: build the sentence from `workflow.shared`.
- **Medium** - `src/commands/init.ts:15` and `:23`: only `package.json` scripts become checks. Other repos get none, and `init` doesn't say so. Fix: say no checks were found, and add a `doctor` warning.
- **Medium** - `prompts/reviewer.md:3`: reviewers are told the checks ran and passed, even when `done.checks` is empty. Fix: say which checks ran, or that none did.
- **Medium** - `src/tasks/git.ts:158` and `:164`: commits and PR titles are forced to conventional commits, and your commit hooks run on them. A repo with another convention blocks the task or gets wrong titles. Fix: make the message format a setting.
- **Low** - `prompts/orchestrator.md:10`: every repo's orchestrator is told about tasks that change Orbit itself. Fix: add the line only when the repo is Orbit's.
- **Low** - `src/cli.ts:32`: help says to "scaffold the test repo first", which only exists in Orbit's repo. Fix: drop the clause.

### Agent assumptions

Fixed since the audit: every agent gets the head and push checks, the spec agent's checkout is checked after each turn (nothing is put back there), limits are detected in `session.ts`, missing token usage warns once, and the owned-paths hook runs `process.execPath`.

- **Medium** - `src/config/workflow.ts:45` and `:53`: with no config, every role is Claude (`opus`, `sonnet`). A Codex-only user can't run anything until each role is set. Fix: one default-agent setting, with no model names.
- **Medium** - `src/commands/doctor.ts:61`: a missing Claude login is a failure even when no role uses Claude. Fix: warn only, as for Codex.
- **Medium** - `src/config/workflow.ts:71` (and `src/commands/doctor.ts:136`): an unknown agent name silently runs Claude. `doctor` misses it for the orchestrator and `escalate`. Fix: refuse unknown names.
- **Medium** - `src/commands/doctor.ts`: an agent that reports no token usage never trips a budget. Orbit warns once per run, but `doctor` has no line for it. Fix: add one.
- **Low** - `src/mcp/server.ts:88`: `overrule` gives `claude-opus` as a reviewer name, but names are `claude/opus`. Fix: correct the example.

### Setup assumptions

- **High** - `src/tasks/git.ts:195`, `:207`, `:226`: any remote counts, but everything uses `origin`. With a remote of another name, every PR blocks. Fix: use the branch's configured remote, or check for `origin` in `doctor`.
- **High** - `src/tasks/git.ts:216` and `src/commands/doctor.ts:50`: PRs need GitHub. With a GitLab or other remote, `doctor` can pass and every task then blocks at merge. Fix: have `doctor` check the remote is GitHub, and finish on the branch otherwise.
- **Medium** - `src/tasks/git.ts:216`: PRs always open as drafts. Some GitHub plans refuse drafts on private repos, so the task blocks. Fix: retry without `--draft` and keep the merge gate.
- **Medium** - `src/merge/forge.ts:54`: with `maxRisk` set, a repo whose rules API can't be read has every PR held, and the reason blames `gh auth status`. Fix: name permission and plan limits, and `merge.required`, in the reason (`src/merge/gate.ts:182`).
- **Medium** - `src/commands/doctor.ts:122`: only a top-level `merge:` is read, so the required-checks warning never shows for `stages.merge`. Fix: use `loadWorkflow`.
- **Low** - `src/tasks/git.ts:230`: the default branch falls back to `main` when origin can't be asked and `origin/HEAD` is unset. A `master` or `trunk` repo offline targets the wrong branch. Fix: fail with a message.
- **Low** - `src/merge/deliver.ts:64`, `:82`, `:112`, `:130`: `main` is assumed when neither GitHub nor the task names a base. Rare. Fix: use `defaultBranch`.
- **Low** - `src/commands/doctor.ts:125`: required checks are read for the checked-out branch, else `main`. Fix: use `defaultBranch`.
- **Low** - `src/commands/serve.ts:85`: a deep repo path can't run `orbit serve` (socket path limit). The error is clear. Fix: put the socket in a short temp path.
- **Low** - `src/tasks/git.ts:180` and `src/hooks.ts:36`: checks and hooks need `sh`, so plain Windows fails. Fix: say macOS and Linux only, or check in `doctor`.
- **Low** - `src/tui/clipboard.ts:28`: pasting a clipboard image works only on macOS, and elsewhere does nothing (`src/tui/app.tsx:452`). Fix: show a notice.

### Silent behaviour

Fixed since the audit: a failed fetch at task start or rebase, a local base not updated after a merge, a kept worktree and a failed orchestrator start are now said in the chat. Research notes that fail to save are said in the task's thread. The startup worktree sweep stays log-only. A dirty tree and a dropped task's open PR are handled too.
- **Low** - `src/config/workflow.ts:82`, `:126`, `:129`, `:153`: a badly shaped hook, `maxReviews`, `shared` or MCP server is ignored. A bad `postMerge` runs the default instead. Fix: report each in `doctor` and at launch.
## Concurrent worktrees

- Concurrent `git worktree add` in one repo races: one reads the other's half-written `.git/worktrees/<id>/` and dies with `failed to read .git/worktrees/T2/commondir`. The queue starts tasks in parallel, so it blocked real tasks and showed in CI as 15s test timeouts.
- `git fetch` and `git branch` die on a half-written entry too. A failed fetch would start a task from local HEAD.
- Orbit runs `worktree add`, `worktree remove` and `fetchBranch` one at a time per repo (`oneAtATime` in `src/tasks/git.ts`). The queue is in-process, so two Orbit processes on one repo can still race.

## Supervisor live check (8 Dec 2026, T71)

`orbit serve` in the test repo, Claude (`sonnet`) as orchestrator, spec agent, worker and reviewer. Two tasks, eight reloads. Read from `.orbit/state/log.jsonl` and Claude's own transcript. Codex is no longer used, so ADR 0019's Codex mid-turn kill stays unchecked.

### Mid-turn reloads

| Mid-turn | Down for | What happened |
| --- | --- | --- |
| Orchestrator, `create_task` just started | under 0.1s | Turn rejoined. The task was created once, and the reply showed once. |
| Spec agent | under 0.1s | Rejoined as `running`. |
| Spec agent, then new code that didn't start | 55s | See below. |
| Worker, in a 40s command | under 0.1s | Rejoined. `report_progress` and `submit_build` each landed once. |
| Reviewer | under 0.1s | Rejoined. One verdict. |

No turn was lost or run twice, and no step was prompted again.

- **A held call times out and the retry works.** The spec agent called `submit_spec` while the new part couldn't start. At 45s it got "Orbit is reloading. Nothing happened. Call this again." It called again at once. That call was held about 9s, delivered after `ready`, and submitted once.
- **Not checked:** a held call whose request the agent gave up on, a delivered call that was never answered, a permission request while down, and a held `initialize` or `tools/list`.

### The restart notice

- Editing `src/supervisor/main.ts` and reloading put the notice in the chat and in `orbit status`, naming that file. It came back on the next reload.
- Putting the file back and reloading cleared it: the check is on contents, not times.
- **Not checked live:** the TUI, so its red colour. Tests cover the tone.

### Surprises, not fixed here

- **Every reload posts each waiting message again** (`Engine.resume`, `src/tasks/engine.ts`). One held PR had 8 copies in its thread by the end. Each copy has a new ID, so an ID you noted before a reload no longer works with `orbit decide`.
- **The orchestrator gets a news line per reload.** "Picked up from the last run: ..." piled up and arrived as a long list of repeats in its next turn. Same cause.
- **The chat starts empty after a reload**, apart from a turn that's running.
- **While the code on disk doesn't parse, `orbit status` and `orbit reload` fail too.** The client commands load the same files (`src/commands/remote.ts` imports `serve.ts`).

## Checks

- A `bun run test` check in T108 hung for 16 hours (9 Dec 2026). One bun test worker sat stopped (macOS state `T`) in its own process group on Orbit's terminal, and the check had no time limit, so the task stayed at build with no card. Quitting Orbit left it running. What stopped it isn't known: it didn't happen again under a pseudo-terminal. A check now runs in a session of its own with no terminal, gets `checks.minutes`, and is stopped with its process group on timeout, on quit and on reload.
- A check that leaves a background process running keeps its output pipe open, so reading the output waits for that process. Orbit stops the check's process group as soon as the check exits, then reads the output.

## Typing lag

The TUI's input sometimes stalled while agents streamed. Every run now logs each event-loop stall over 50ms as `tui stall { ms, during? }` in `.orbit/state/log.jsonl` (`watchStalls` in `src/log.ts`, started by `startRuntime`). `during` names the slowest `timed(label, fn)` step since the last check, such as `watcher`, `ThreadScroll read`. It's best effort: a stall in untagged code has no `during`.

- **Repro:** `ITEMS=1000 bun scripts/stall-repro.tsx 8` (`COALESCE=1` for the fix). A `testRender` of the heavy demo, a 1000-event thread open, five tasks streaming a chunk every 30ms plus the chat and the open thread's reply, a key every 40ms, a frame every 33ms. Not a live agent run.
- **Cause:** every streamed chunk was applied to the model at once. Each `threadStream`/`feed` call re-ran what reads the thread (all the items rebuilt, the list diffed) inside the call, 30-100ms with a long thread. It showed as `during: feed` and `threadStream`. It grows with thread length: 200 events had no stalls, 3000 had 25-45 stalls of up to 1s.
- **Fix:** `src/tui/coalesce.ts`. `runtime.ts` applies a text chunk at once, but if that took over 8ms, the chunks after it wait up to 50ms and are applied together. Replayed chunks are never held. Anything that isn't a text chunk (a tool call, a notice, a thread event, the end of a turn, a chat save, a stop) flushes first, so order holds. Measured on a loaded machine (load average 14-18), so noisy; five paired runs of the repro, 1000 events, 8s: before 9, 8, 6, 35 and 9 stalls (worst 78-171ms, 355-2933ms in all); after 3, 3, 1, 6 and 3 stalls (worst 58-168ms, 58-346ms in all). The stalls left are mostly frames.
- **Not changed, measured and small:** the 2s watcher (usage, baseline, halt file) took under 7ms cold on a repo with 207 tasks. `ThreadScroll`'s 100ms read never showed as a stall cause. The spinners and the sync store calls didn't either. The sync store writes are small files.

### A long chat froze the TUI (T155)

Enter took 1-2s in a long session. `tui stall` lines of 550-650ms came every 2-3s with no `during`, and they climbed through the day (8 an hour at 13:00, 72 at 18:00) as the chat grew.

- **Repro:** `CHATFILE=<chat.json> bun scripts/stall-repro.tsx 8` loads a saved chat (this repo's own, 1251 items: 557 notices, 406 tool calls, 155 replies). `CHAT=3000 bun scripts/stall-repro.tsx 8` seeds 2250 items. Both also add a notice and a tool call to the chat every few hundred ms, besides the streamed text. `IDLE=1` stops the streaming. No thread is open.
- **Cause:** two things, both growing with the chat. (1) Each folded tool line in `ChatLine` (`src/tui/app.tsx`) filtered all `s.items` for its turn. With ~150 folds and 1251 items that is ~190k store reads, and each line reran on any change to any item, so every new notice or tool call cost about 650ms inside the call (`model.notice` itself). (2) `model.say`, `notice`, `warn` and `shell` added an item by replacing the `items` array, which tells every item's signal it changed, so every line's `Switch` re-evaluated. Smaller: `sections` handed `Index` fresh objects every time (so every section and entry redrew), `sectionParts` was quadratic in sections, and `newestFold` re-parsed every earlier reply's Markdown on each chunk until it found a fold.
- **Fix:** the folded lines read one `toolsByTurn` memo, built once. `model.push` sets the next index, so the array stays. `reuseSections` keeps the old section and entry objects when they didn't change. `partsTurn` is one backwards pass. `newestFold` keeps each reply's fold by its text. The slow steps are in `timed`: `chat sections`, `chat tools`, `chat fold`, so a future stall names them.
- **Before and after** (8s, load average ~5, so noisy). This repo's chat, with streaming and notices: before 8 stalls, worst 1786ms (median 613), `during` `chat notice`/`chat stream`/`chat tool`. After 7 stalls, worst 93ms. `CHAT=3000`: before 21 stalls, worst 393ms; after 16 stalls, worst 122ms. Idle (`IDLE=1 CHAT=3000`): 0-1 stalls, worst 63ms. A notice into the 1251-item chat went from ~650ms to ~7ms.
- **What's left:** nothing over 100ms in `CHAT=3000` (see T160 below). A single chat section with thousands of entries is still mounted whole, since the window works on sections.
- **Test:** `test/chat-scale.test.tsx`. It fails on the old code (a notice into a 1200-item chat took 4.7s there) and passes now.

**Follow-up: draw only the visible part (T160).**

- **Before** (`CHAT=3000 bun scripts/stall-repro.tsx 8`, load average 67-72): streaming 21 stalls, worst 389ms (median 116), then 16 stalls, worst 169ms (median 119), `during` `chat notice`/`chat stream`. `IDLE=1`: 1 stall (51ms), then 0.
- **After** (three runs each, load average 11-36): streaming 0 stalls, 0, 0; worst `renderOnce` 16, 59 and 29ms. `IDLE=1`: 0, 0, 0; worst `renderOnce` 12, 6 and 6ms. The after runs had a lighter machine, so the before numbers are not like for like. I could not rerun the old code at the same load: with every section forced mounted, the new code looped, so the old numbers stand from T155's code at the start of this task.
- **How it works:** the chat's `<scrollbox>` mounts only the sections within one screen above and below the viewport (`visibleRange` in `src/tui/chat-window.ts`). One blank box of the summed height stands in for everything above, and one for everything below, so there are no per-section stand-ins and the layout walks about 20 sections, not 750. A section's height is measured when drawn (`onSizeChange`) and kept by index. One never drawn is estimated from its text (`wrappedRows`). Measures reset when the width or `showTools` changes, and an estimate is kept with the width it was made for (T292).
- **Scroll position:** `settleChat` reads `scrollTop` after a frame where the scrollbar's `change` or a size change fired. At the bottom the top is `Infinity`, so the window is the tail and following stays exact (the last sections are always real). Reading back, a section above the viewport that measures other than its estimate scrolls the box by the difference, so the text you read stays put. A small jump is possible while scrolling quickly over sections never drawn.
- **Copy:** a drag-select copies only what is mounted, as a scrollbox selection does today.
- **Not covered:** a chat with one section of thousands of entries still draws them all.
- **Tests:** `test/chat-scale.test.tsx` (2500 items, a fraction mounted, last lines at the bottom, scroll to the top, stay put as items arrive, send and `End` resume following, plan question scrolls into view) and `test/chat-window.test.ts`.

## Autonomy levels, live (12 Dec 2026, T209)

Each level ran headless with live Claude (sonnet orchestrator, spec agent, worker and one reviewer) in a scratch repo from `bun run scaffold --new`, with a one-line README task. Lifecycle `spec -> build -> review -> merge`, so no `report` stage. The scaffold's `full` fixture needed its `advance: approve`, merge keys and Codex lines removed first. Codex and the other agents were not run.

- **hands-on:** spec waited, then build waited ("Approve the build stage"), review advanced by itself. `orbit reply` at build went to the worker as a prompt (`prompt` with "The user sent you a message directly" in the log) and its answer showed in `orbit thread`.
- **balanced:** spec waited, build and review advanced by themselves, same as before autonomy.
- **hands-off:** the orchestrator called `approve_spec` in about 3s. `Decided for you` showed in the thread, in the chat (as a `notice`) and in `orbit summary`.
- **`orbit config`:** checked at all three levels. Each row's source was `autonomy <level>` unless a file wrote it. `cooldown` says `the default` at every level because the levels all set 0.
- **Guard:** the hook refused the scratch repo's commits and pushes when run after a `cd`, or with a shell variable in the path. They passed with the repo's literal absolute path and no `cd`, one command per call. It also refuses a command whose text only mentions a commit, such as a heredoc.

Bugs found and fixed:

- **A worker's answer showed only after a reload.** `Engine.handoff` wrote it to `thread.jsonl` and never told the model, so the TUI and `orbit thread` missed it until the next launch. It now goes through a `said` hook that adds it to the live thread, which saves it.
- **`orbit reply` at hands-on printed `(The orchestrator said nothing.)`.** `POST /reply` treated every non-spec reply as an orchestrator turn. A worker reply now returns at once, with "Sent to T1's worker".
- **`orbit wait` returned for a spec the orchestrator was still reading (hands-off).** The spec's card is up so `a` and `r` win, which put it in `waiting`, and `needsYou` counted it. A delegated task's cards no longer signal.
- **The thread said `the orchestrator approved by the orchestrator`.** `answered` adds its own prefix.

Not seen live:

- **A held PR at any level.** Opening a PR needs GitHub, so every run stopped at `Couldn't open a PR`. At hands-off the orchestrator then asked a question about the missing remote, which was Now, as ADR 0024 says for an outside error. The held PR (hands-on not merged, hands-off Needs you with no signal until nothing is running) is covered by `test/interrupt.test.ts` and `test/autonomy.test.ts`, with fakes.
- **A reply while a worker is mid-turn, and a hand-in set aside.** Covered by `test/worker-messages.test.ts` only. The run's turns were too short to land a reply inside one.
- **A `report` stage**, which the scratch lifecycle didn't have.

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

## Cost per task (16 Dec 2026, T118)

"Before" baseline for the cost work (T114-T117). One small edit, run twice with plain headless Claude Code and twice with Orbit. Repeat it step for step for the "after" run.

**Results**

| Run | Role | Model | Input | Output | Cache write | Cache read | $ | Wall | Correct |
| --- | --- | --- | --- | --- | --- | --- | --- | --- | --- |
| a1 plain | all | sonnet | 16 | 2,761 | 50,802 | 396,230 | 0.27 (JSON: 0.2706) | 28s | yes |
| a2 plain | all | sonnet | 18 | 2,600 | 46,007 | 436,273 | 0.25 (JSON: 0.2538) | 23s | yes |
| b1 Orbit | orchestrator | opus | 10 | 1,257 | 33,475 | 214,058 | 0.34 | | |
| | spec | opus (assumed) | 8 | 1,467 | 24,384 | 126,818 | 0.25 | | |
| | build | sonnet | 8 | 1,168 | 24,293 | 130,577 | 0.12 | | |
| | review | opus | 6 | 600 | 23,642 | 91,219 | 0.22 | | |
| | **total** | | 32 | 4,492 | 105,794 | 562,672 | **0.93** | 59s | yes |
| b2 Orbit | orchestrator | opus | 6 | 768 | 28,430 | 118,820 | 0.27 | | |
| | spec | opus (assumed) | 8 | 1,397 | 24,198 | 126,790 | 0.25 | | |
| | build | sonnet | 8 | 1,156 | 24,818 | 131,282 | 0.12 | | |
| | review | opus | 6 | 807 | 25,135 | 92,622 | 0.24 | | |
| | **total** | | 28 | 4,128 | 102,581 | 469,514 | **0.87** | 63s | yes |

Orbit cost about 3.4x plain Claude Code, mostly cache writes and reads from four sessions that each start from a large prompt. Every Orbit run had one review (approve, no findings) and no fix rounds.

**Results after (17 Dec 2026, T119)**

Same task wording, same CodeCompanion commit (`6965838c`), same check script and same prices as above. Orbit commit `9fb3413` (main with T114-T117, T115's quieter wakes (#307), T116's waiting `run_checks` (#306) and the small-task skip, ADR 0030), run headless the same way (`git archive`, `bun install`, `orbit serve`, `say`, `wait`). Each Orbit run ended at the same "Couldn't open a PR" block.

| Run | Role | Model | Input | Output | Cache write | Cache read | $ | Wall | Correct |
| --- | --- | --- | --- | --- | --- | --- | --- | --- | --- |
| a3 plain | all | sonnet | 6 | 558 | 33,488 | 101,545 | 0.15 (JSON: 0.1498) | 10s | yes |
| c1 Orbit, small | orchestrator | sonnet | 8 | 1,196 | 50,769 | 148,513 | 0.23 | | |
| | spec | none (brief used) | | | | | 0 | | |
| | build | sonnet | 8 | 594 | 38,128 | 112,484 | 0.17 | | |
| | review | opus | 8 | 790 | 38,501 | 113,060 | 0.35 | | |
| | **total** | | 24 | 2,580 | 127,398 | 374,057 | **0.75** | 35s | yes |
| c2 Orbit, small | orchestrator | sonnet | 8 | 1,247 | 29,076 | 170,143 | 0.15 | | |
| | spec | none (brief used) | | | | | 0 | | |
| | build | sonnet | 8 | 603 | 22,730 | 127,623 | 0.11 | | |
| | review | opus | 8 | 794 | 25,174 | 131,146 | 0.24 | | |
| | **total** | | 24 | 2,644 | 76,980 | 428,912 | **0.50** | 38s | yes |
| c3 Orbit, not small | orchestrator | sonnet | 8 | 1,182 | 33,680 | 165,146 | 0.16 | | |
| | spec | sonnet | 6 | 532 | 37,134 | 72,921 | 0.16 | | |
| | build | sonnet | 8 | 649 | 22,681 | 127,906 | 0.11 | | |
| | review | opus | 6 | 499 | 22,787 | 89,368 | 0.21 | | |
| | **total** | | 28 | 2,862 | 116,282 | 455,341 | **0.64** | 43s | yes |

**What differed from the before runs**

| | Before (b1, b2) | After (c1-c3) |
| --- | --- | --- |
| Orbit | `1459f91` | `9fb3413` |
| `orchestrator.model` | opus (this repo's config) | sonnet |
| `stages.spec.model` | not set (priced as opus, assumed) | sonnet |
| `orchestrator.agentMcpServers` | on (global config) | off (project config) |
| Compaction (`orchestrator.compactAt`) | did not exist | default 120,000. Never fired: the orchestrator's context stayed near 50k |
| Small | no such option | c1, c2 marked small by the orchestrator (log: `spec_from_brief`). c3 had `stages.spec.smallTasks: false`, so `small` was ignored and the spec agent ran |

Unchanged: the task's `done.checks` and `autoWiden`, `advance: auto`, build on sonnet, one opus reviewer, `maxReviews: 3`, workers max 2, the global `bear` entry still listed under `mcpServers`, and the user's global Claude Code setup.

**Change per stage** (dollars; before is the mean of b1 and b2, after small is the mean of c1 and c2)

| Stage | Before | After, small | After, not small (c3) |
| --- | --- | --- | --- |
| orchestrator | 0.31 | 0.19 | 0.16 |
| spec | 0.25 | 0 | 0.16 |
| build | 0.12 | 0.14 | 0.11 |
| review | 0.23 | 0.30 | 0.21 |
| **total** | **0.90** | **0.62** | **0.64** |
| plain Claude Code | 0.26 (a1, a2) | 0.15 (a3) | 0.15 (a3) |
| Orbit / plain | 3.4x | 4.2x (2.4x against a1/a2's 0.26) | 4.3x (2.5x against 0.26) |

- Orbit's cost fell about 31% (0.90 to 0.62). The orchestrator on sonnet saved 0.12. Skipping the spec stage saved 0.25. A sonnet spec agent (c3) costs 0.16 where the assumed-opus one cost 0.25.
- Review went up (0.23 to 0.30 for small runs). The opus reviewer's sessions start from a bigger cache write (23-39k tokens against 24-25k before), and c1's was cold.
- Against T118's plain Claude Code (0.26), Orbit went from 3.4x to 2.4x. Against the plain rerun (0.15), Orbit is 4.2x. The plain arm got cheaper (see drift below), so the ratio against the same-time plain run is worse than before.

**What skipping spec saved**

- Small runs 0.75 and 0.50 (mean 0.62) against the not-small run 0.64: about 0.02, or 3%. That is not a result. c1 and c2 differ by 0.25, more than the whole spec stage (0.16 in c3), and c1 is above c3.
- The spec agent's own session cost 0.16 in c3. The small runs don't pay it, and they give back almost nothing in the orchestrator's longer brief (output tokens 1,196 and 1,247 against 1,182). Wall clock saved was 5-8s (35s and 38s against 43s).
- c1 ran first and its cache writes are about 1.5x c2's in every role (50.8k against 29.1k for the orchestrator). That looks like a cold prompt cache that later runs reused. One run per arm at this spread can't separate the saving from that.

**Did plain Claude Code drift?**

- Yes, down: 0.15 (a3) against 0.27 and 0.25 (a1, a2), and 10s against 28s and 23s. Prices are the same, so it is the run: a3 made 3 added and 1 removed lines and no test (558 output tokens), where a1 and a2 added tests (2,761 and 2,600 output tokens). On this task, plain's cost follows whether it writes tests. One run per side.
- The Orbit after runs also added no test (each diff is the same 3 added, 1 removed lines in `lua/codecompanion/utils/init.lua`), where b1 and b2 added one or two. Part of the "after" saving is that behaviour change, not only T114-T117 and the T115 (#307) and T116 (#306) changes also in `9fb3413`.

**Not measured, or different (after runs)**

- Orchestrator tokens were read when `wait` returned, as in T118. Settled, with the orchestrator idle, they are about 0.02 higher (c1 0.25, c2 0.16, c3 0.18).
- c2's first attempt was discarded: the orchestrator edited the file itself and made no task, so no Orbit stages ran. I reset the copy and ran again. Its cost is not counted. So the orchestrator doesn't always hand a task over.
- c3 forces "not small" through config. Whether the orchestrator would have marked it small was not tested.
- The log shows `sonnet` for the spec, orchestrator and build sessions and `opus` for review. Cache TTL is still not logged, and the 1-hour write rate is used as before.
- Two small runs and one of everything else. The spread between c1 and c2 is 0.25.

**Task** (exact wording, used in all runs, before and after):

`In lua/codecompanion/utils/init.lua, make make_relative return weeks (like "2w") instead of days once the age is 7 days or more.`

**Method**

- Source: CodeCompanion.nvim at `6965838c`. Orbit: `1459f91` (`git archive 1459f91`, then `bun install`), not a worktree. Never touch the user's checkout. Clone it (read only) to a bare repo `<dir>.origin.git`, `git checkout -B main 6965838c`, then clone that to `<dir>`. Four copies, so no remote points outside `$TMPDIR`. `git push` is blocked for workers, so the origin is made by cloning, not pushing. Keep paths short (unix sockets).
- Correct = `nvim --headless --noplugin -u NONE -l <chk>/rel.lua`, run in the repo root (or Orbit's worktree). The script puts the cwd on the runtimepath, fakes `os.time`, and checks `make_relative` for 30s, 2m, 2h, 3d, 6d (unchanged) and 7d, 20d, 70d (`1w`, `2w`, `10w`). It fails on the untouched repo (7d, 20d, 70d). It needs no `deps/`, so the suite's `MiniTest` run was not used: the checkout's `deps/` is git-ignored and can't be copied from it. Written before the first run and kept outside the copies.
- (a) plain, from the copy's root: `claude -p "<task>" --output-format json --model sonnet --permission-mode acceptEdits`. No Bash approval was possible, so it could not run tests or `git checkout`. It ran with the user's normal Claude Code setup (settings, skills, a Haiku helper call of 1,246 in / 22 out, about $0.0001, in the JSON `modelUsage`). Tokens and `total_cost_usd` come from the JSON `usage`.
- (b) Orbit: `orbit serve` from the 1459f91 copy (`$ob/bin/orbit serve`, cwd the CodeCompanion copy), then `orbit say "<task>"` and `orbit wait`. The run ends at `Couldn't open a PR ... gh pr create failed`. No `decide` or `reply` was needed: Orbit never asked. Wall clock is from starting `serve` to the blocked message in `.orbit/state/log.jsonl`.
- Orbit config in each copy (`.orbit/` listed in `.git/info/exclude`, not committed): this repo's `.orbit/config.json` as is (orchestrator opus, workers max 2, budget task 1e9) and `.orbit/workflow.yaml` with three edits. `done.checks` is the one `nvim ... rel.lua` command with its absolute path. `done.criteria` is removed. `owned.autoWiden` is `[tests/**, README.md]` (was `test/**`). Kept: spec `advance: auto`, build sonnet, one opus reviewer, `maxReviews: 3`, merge policy, `shared: docs/GLOSSARY.md`.
- Global `~/.config/orbit/config.json` applied: `orchestrator.agentMcpServers: true` and one MCP server (`bear`, `bearcli mcp-server`). The user's `~/.claude/settings.json` sets `model: opus`.
- Tokens: Orbit's `.orbit/state/orchestrator.json` (orchestrator) and `tasks/T1/task.json` `tokens` (spec, build, review). Dollars from the per-run tokens and the prices below.

**Prices** (claude-api skill, per million tokens): Opus 5.5 `$4` in, `$20` out, `$0.20` cache read. Sonnet 5.5 `$2` in, `$10` out, `$0.10` cache read. Cache write is 2x input (`$8` Opus, `$4` Sonnet), the 1-hour rate. I used it because it reproduces Claude Code's own `total_cost_usd` (0.2705 against 0.2706 for a1, whose cache writes were all 1-hour). Orbit's cache TTL is not logged. At the 5-minute rate (1.25x) the totals would be a1 0.19, a2 0.18, b1 0.65, b2 0.60.

**Not measured, or different between (a) and (b)**

- Plain runs open no PR, run no checks and no review. Orbit ran a check, a review, a rebase, a commit and a push to the local origin.
- Orbit's agents ran with the user's global setup too: the logs show 120+ slash commands loaded for the orchestrator and spec sessions, so they are not as lean as Orbit intends.
- The spec agent's model is not logged. I priced it as Opus, the user's Claude Code default.
- Orchestrator tokens depend on when they are read. b1 was read when `wait` returned, with the orchestrator still handling the "blocked" update. After that turn it was 16 in / 1,707 out / 34,213 write / 315,116 read (about $0.37, so b1 about $0.96). b2 was read the same way, then `serve` was stopped mid-turn. Treat the orchestrator row as +/- $0.05.
- Wall clock is about 25s for plain and about 60s for Orbit. With two runs each, the spread is not known. Models are not deterministic: the Orbit diffs differed in tests added (b1 two tests, b2 one test), a1/a2 added tests too.
- Not run: the suite's `MiniTest` tests, `stylua`, a real GitHub PR.
- Correctness: all four runs pass the check. All four change `make_relative` the same way (an `elseif diff < 604800` days branch, then weeks) and add tests to `tests/utils/test_utils.lua`. b1 also updated the `@return` doc comment.
- Orbit's `create_task` added a `docs/ROADMAP.md` in each CodeCompanion copy, untracked.

## Orbit against plain Claude Code, 5 runs each (17 Dec 2026, T122)

T118 and T119 had one or two runs per arm and couldn't tell a real difference from run-to-run spread. This repeats the comparison 5 times per arm on two tasks, and has a blind reviewer score the medium task's diffs. Same harness, prices and cost formula as "Cost per task" above.

**Setup**

- Orbit: `2e3b2ac` (main), `git archive` into a temp folder, `bun install`, one copy used for all runs. CodeCompanion.nvim: `6965838c`. Every run got a fresh copy: a bare clone of a read-only clone, `git checkout -B main 6965838c`, then a clone of that, so the only remote is a local path. The user's checkout and `ORBIT_TEST_DIR` were never touched.
- Plain command, from the copy's root: `claude -p "<task>" --output-format json --model sonnet --permission-mode acceptEdits`. Cost is the JSON's `total_cost_usd`. Wall is the shell clock around the command, about 3s more than the JSON's `duration_ms`. `acceptEdits` allows no Bash, so plain **cannot run tests or the done checks**. That limits plain on the medium task: it writes tests blind.
- Orbit: `orbit serve` in the copy, `orbit say "<task>"`, `orbit wait`. Each run ends at "Couldn't open a PR". Wall is `serve` start to the `blocked` event in `log.jsonl`. Cost is the orchestrator's `orchestrator.json` (read when `wait` returned) plus the `tokens` of each stage in `task.json`, priced as in T118: orchestrator, spec and build on sonnet, review on opus.
- Orbit `.orbit/config.json` (project, `.orbit/` in `.git/info/exclude`):

```json
{
  "orchestrator": { "agent": "claude", "model": "sonnet", "foundIssues": "task", "agentMcpServers": false },
  "budget": { "task": 1000000000, "run": 1000000000000 },
  "workers": { "max": 2 }
}
```

- The global `~/.config/orbit/config.json` also applied, as in T119: `orchestrator.agentMcpServers: false` and the `bear` MCP server in `mcpServers`.
- Orbit `.orbit/workflow.yaml` is this repo's own with four edits: `done.checks` is the one `nvim --headless --noplugin -u NONE -l <check script>` command (absolute path, outside the copy), `done.criteria` is removed, `owned.autoWiden` is `[tests/**, README.md]` (was `test/**`), and `stages.spec.model: sonnet` is added. Kept: spec `advance: auto`, `stages.spec.smallTasks` unset (on), build on sonnet, one opus reviewer, `maxReviews: 3`, the merge policy and `shared: docs/GLOSSARY.md`.

**Small task** (the T119 task, exact):

`In lua/codecompanion/utils/init.lua, make make_relative return weeks (like "2w") instead of days once the age is 7 days or more.`

Done check: `rel.lua`, the same as T118 (fakes `os.time`, expects 30s, 2m, 2h, 3d, 6d unchanged and 7d, 20d, 70d as `1w`, `2w`, `10w`; fails on the untouched repo).

| Run | $ | Wall | Correct (`rel.lua`) | Test added |
| --- | --- | --- | --- | --- |
| s-p1 plain | 0.15 | 9s | yes | no |
| s-p2 plain | 0.11 | 9s | yes | no |
| s-p3 plain | 0.15 | 8s | yes | no |
| s-p4 plain | 0.15 | 7s | yes | no |
| s-p5 plain | 0.17 | 11s | yes | no |
| s-o1 Orbit | 0.44 | 28s | yes | no |
| s-o2 Orbit | 0.46 | 31s | yes | no |
| s-o3 Orbit | 0.46 | 33s | yes | no |
| s-o4 Orbit | 0.48 | 37s | yes | no |
| s-o5 Orbit | 0.48 | 38s | yes | no |

| Arm | $ mean ± sd (min-max) | Wall mean ± sd (min-max) | Correct |
| --- | --- | --- | --- |
| plain | 0.14 ± 0.02 (0.11-0.17) | 8.8 ± 1.5s (7-11s) | 5/5 |
| Orbit | 0.46 ± 0.02 (0.44-0.48) | 33 ± 4s (28-38s) | 5/5 |

All 5 Orbit runs used the brief as the spec (`spec_from_brief`), had one review and no fix round. Mean per stage: orchestrator 0.13, build 0.11, review 0.23. Every diff in both arms is the same kind of small edit to `make_relative` in `utils/init.lua`, with no test.

**Small verdict.** Orbit cost 3.2x plain (0.46 against 0.14). The spread is 2.6x to 4.4x, taking Orbit's cheapest against plain's dearest and the reverse. The gap is well outside both arms' spread (each arm's sd is 0.02). Wall time was 3.8x. Both arms were 5/5 correct with the same diff and no test. Orbit's work was the **same**, so the extra cost bought nothing here but a review that found nothing.

**Medium task**

Chosen to touch four source files and need a test. Exact prompt, the same for both arms:

> Add format_age(timestamp) to lua/codecompanion/utils/init.lua. It returns "just now" when the timestamp is under 60 seconds old, and otherwise the same text as make_relative followed by " ago" (for example "5m ago"). Use it in the session picker label in lua/codecompanion/interactions/chat/sessions/init.lua, the resume picker in lua/codecompanion/interactions/chat/slash_commands/builtin/resume.lua and the cached URL picker in lua/codecompanion/interactions/chat/slash_commands/builtin/fetch.lua, so all three show ages the same way and none of them calls make_relative or adds its own " ago". Add tests for format_age to tests/utils/test_utils.lua.

Exact done checks (`med.lua`, run from the repo root with `nvim --headless --noplugin -u NONE -l`). It passes only if all three hold:

1. `require("codecompanion.utils").format_age(NOW - n)`, with `os.time` faked, returns `"just now"` for 0, 1 and 59 seconds and `"1m ago"`, `"2m ago"`, `"2h ago"`, `"3d ago"`, `"7d ago"`, `"70d ago"` for 60s, 120s, 2h, 3d, 7d and 70d.
2. `sessions/init.lua`, `resume.lua` and `fetch.lua` each contain `format_age` and none contains `make_relative`, and `sessions/init.lua` has no `" ago` string.
3. `tests/utils/test_utils.lua` mentions `format_age` at least 3 times.

The checks were written before the first run and fail on the untouched repo (10 FAIL lines). One mistake: my first version expected `1w ago` and `10w ago` for 7d and 70d, which is the small task's behaviour, not this one's. Orbit's first medium run caught it (its worker stopped, saying the check contradicted the spec). I corrected those two cases, confirmed the fixed check passes a correct diff and still fails on the untouched repo, and **discarded and redid every medium run that ran before the fix** (plain and Orbit, 1 each). The five counted runs per arm all ran against the fixed check.

| Run | $ | Wall | Checks pass | Notes |
| --- | --- | --- | --- | --- |
| m-p1 plain | 0.20 | 28s | yes | |
| m-p2 plain | 0.24 | 30s | yes | |
| m-p3 plain | 0.22 | 25s | yes | |
| m-p4 plain | 0.23 | 25s | yes | |
| m-p5 plain | 0.23 | 25s | yes | |
| m-o1 Orbit | 0.42 | 39s | yes | reached the PR step. Orchestrator cost 0.05 against about 0.13 in the others (see below) |
| m-o2 Orbit | 0.61 | 58s | yes (branch) | reviewer asked for changes (existing test), worker blocked: see below. Not delivered |
| m-o3 Orbit | 0.51 | 51s | yes | reached the PR step |
| m-o4 Orbit | 0.49 | 66s | yes (worktree only) | spec agent ran (not marked small). Worker blocked before review: see below. Not delivered |
| m-o5 Orbit | 0.63 | 64s | yes (branch) | same as m-o2. Not delivered |

| Arm | $ mean ± sd (min-max) | Wall mean ± sd (min-max) | Checks pass |
| --- | --- | --- | --- |
| plain | 0.22 ± 0.01 (0.20-0.24) | 26.6 ± 2s (25-30s) | 5/5 |
| Orbit | 0.53 ± 0.09 (0.42-0.63) | 56 ± 11s (39-66s) | 5/5 (m-o4 in its worktree, not committed) |

The checks passed for every diff. But only m-o1 and m-o3 reached the PR step: 3 of 5 Orbit runs ended blocked (below). Plain has no such step.

Mean per Orbit stage over the 5 runs: orchestrator 0.11, spec 0.04 (only m-o4), build 0.16, review 0.22 (0.28 for each of the 4 that ran one). m-o2 and m-o5 stopped after their first review, so none of the 5 had a second review. The other 4 Orbit runs used the brief as the spec. Every plain run added tests (3,100-3,800 output tokens against 500-900 on the small task).

**The existing test (3 of 5 Orbit runs blocked).** All 10 changes make a fresh session's picker label read `(just now) ...`. `tests/interactions/chat/sessions/test_sessions.lua:398` asserts `^%(%d+%a+ ago%) Fixing the parser$`, so the suite would fail. In three Orbit runs this was found and the run stopped without a PR:

- m-o4: the worker ran the suite, saw it, and could not edit that file (not in its owned paths). The task blocked at build, before review.
- m-o2 and m-o5: the opus reviewer asked for changes naming that test, the worker agreed and could not edit the file either, and the task blocked at build.
- m-o1 and m-o3: the reviewer approved. I did not run the suite on them, but their diffs don't touch the file either, so by reading they leave the same failure.
- None of the 5 plain runs touched it. Plain can't run tests, so it could not see it.

With nobody to answer in `orbit serve`, none of the three delivered. The blind diffs for m-o2 and m-o5 are their first branch (before the stop), and m-o4's is its worktree diff.

**Blind review (medium task)**

- Blinding: the 10 counted diffs were taken as `git diff -U12` (plain: the copy's diff; Orbit: the task branch against main, or m-o4's worktree diff). Nothing in them names an arm (checked for "orbit" and "claude"). Relabelled D01-D10 in a `shuf` order, key kept in a file the reviewer never saw. One fresh `claude -p --model opus --tools ""` session per diff, run from an empty folder, with the same prompt every time, given the task prompt and the diff only (no repo, no tests run). One sample per diff.
- Reviewer prompt, with the task text and diff filled in:

> You are reviewing one code change to the Lua plugin CodeCompanion.nvim. You do not know who or what wrote it. Judge only the diff. [task, diff] Rate each of the three things from 1 to 5 (whole numbers):
> correctness: does the change do exactly what the task says, with no bug or missed case? 1 = wrong or missing parts of the task, 3 = mostly right with a real gap, 5 = fully right.
> test_quality: do the tests added catch realistic bugs, cover the edge cases (the 60 second line, units, "just now"), and avoid pointless or brittle assertions? 1 = no test or a useless one, 3 = a test that covers the happy path only, 5 = thorough and meaningful.
> scope: does the change stay inside what the task asked? 1 = large unrelated changes, 3 = some extras, 5 = exactly what was asked and nothing more.
> Reply with one JSON object and nothing else: {"correctness": n, "test_quality": n, "scope": n, "note": "one sentence"}

| Run | Blind id | Correctness | Test quality | Scope |
| --- | --- | --- | --- | --- |
| m-p1 | D02 | 5 | 4 | 5 |
| m-p2 | D10 | 5 | 4 | 5 |
| m-p3 | D01 | 5 | 4 | 5 |
| m-p4 | D03 | 5 | 3 | 5 |
| m-p5 | D07 | 5 | 3 | 5 |
| m-o1 | D06 | 5 | 4 | 5 |
| m-o2 | D08 | 5 | 4 | 5 |
| m-o3 | D09 | 5 | 3 | 5 |
| m-o4 | D04 | 5 | 4 | 5 |
| m-o5 | D05 | 5 | 4 | 5 |
| **plain mean** | | 5.0 | 3.6 | 5.0 |
| **Orbit mean** | | 5.0 | 3.8 | 5.0 |

The 3s are tests that cover only 59s and 5m, or skip the 60s line. Plain's 3s were m-p4 and m-p5 and Orbit's was m-o3.

**Medium verdict.** Orbit cost 2.4x plain (0.53 against 0.22), spread 1.7x to 3.1x. Wall was 2.1x. The cost gap is outside the spread. The blind review scored the diffs the **same**: correctness 5.0 against 5.0, scope 5.0 against 5.0, test quality 3.8 against 3.6 (one reviewer point on one run, within the spread of a single sample per diff). By the checks both arms passed 5/5. The difference the review could not see is the existing test: Orbit's worker or reviewer caught it in 3 of 5 runs and plain in 0 of 5. That is better work for the cost, but those 3 runs did not deliver. Two things made that so: the worker could not edit a test file it did not own, and in 2 of the 5 runs the reviewer approved the same failing change. So Orbit bought a real catch in most runs, not a better diff, and it stopped for the user to answer instead of fixing it.

**Not measured, or different**

- Discarded: **no task made.** 54 Orbit attempts ended with the orchestrator editing the file itself and making no task (the ones I looked at used a `python3` heredoc through Terminal), so no Orbit stage ran. Each was discarded and redone on a fresh copy until a task was made: s-o2 2 times, s-o3 1, s-o4 32, s-o5 13 (small, 48 in all) and m-o3 6 (medium). Small Orbit runs that made a task were 6 of 54 attempts (5 counted plus the shakedown below). That is not 5 in 5 as in T119. s-o1's orchestrator said a hook blocked its edit, so it made a task. Each discarded attempt cost about 0.035 (orchestrator only, read at `wait`), 1.89 in all, **not counted** in any table. So "Orbit's cost" here is the cost of a run that made a task. A user who gets one of the 48 no-task outcomes paid less and got no review.
- Discarded: m-p1 and m-o1, first versions, run before the `med.lua` fix above, redone. The first m-o1 blocked on the bad check.
- Shakedown: one extra small Orbit run (t1) before the 20 counted runs, to test the harness. It made a task and is not counted. It was not used to choose the config.
- Runs were interleaved (plain, then Orbit, per task) but the redos for no-task attempts ran afterwards, back to back. The prompt cache may be warmer for them.
- Different from T119: Orbit `2e3b2ac` (T119 `9fb3413`); every run a fresh copy of the same base; 5 runs not 1-2; plain's wall is the shell clock (T119's source for it was not recorded); the `done.checks` command and checks are the same style but `med.lua` is new. Prices, the 1-hour cache-write rate, token sources, and `acceptEdits` are unchanged. The global Claude Code setup and the `bear` entry applied as before.
- Orchestrator tokens are read when `wait` returns, while the orchestrator may still be answering, so each Orbit total is about 0.02 low and m-o1's orchestrator 0.05 is much lower than the others (about 0.13). With 0.13, m-o1 would be 0.50 and the medium Orbit mean 0.55. Orbit's cache TTL is not logged.
- Small runs: no arm added a test, so "test added" can't separate them. The small check script only tests `make_relative`.
- The medium checks do not run the repo's own suite (`MiniTest` needs `deps/`, which is git-ignored). So the broken `test_sessions.lua` test comes from Orbit's workers and reviewers and from reading the diffs, not from my own run. I did not run the suite on the plain diffs, m-o1 or m-o3.
- Blind review: one reviewer session per diff, no repeat, no reviewer-to-reviewer spread measured. It scored the diffs, not whether they were delivered or whether the full suite passes. The reviewer sees a diff without the repo and ran no tests. Its notes name a possible flaky `os.time()` test in several diffs. Scores of 3 to 4 are within what a re-run could change.
- Plain can't run tests (`acceptEdits`), so it is at a disadvantage on the medium task, where Orbit's worker ran the suite. Plain still scored the same on the diff, and missed the existing test.
- Not run: `stylua`, a real GitHub PR, the repo's full suite. Harness scripts, check scripts and diffs stay in `$TMPDIR`, uncommitted.

## Plain Claude Code following Orbit's process (18 Dec 2026, T125)

T122's plain arm got one prompt and no shell, so it could not run tests. This arm gives plain Claude Code the shell and tells it to follow Orbit's process itself: plan, build, run the suite, have an opus subagent review the diff, fix, repeat up to 3 reviews. It asks one question: does Orbit's edge come from the process or from the enforcement? Same medium task, same checks, same blind review as T122 above. T122's numbers are copied, not rerun.

**Setup**

- Same base as T122: CodeCompanion.nvim `6965838c`. Every run got a fresh copy made as T122 did: a read-only clone of the user's checkout into a bare `<dir>.origin.git`, a clone of that, `git checkout -B main 6965838c`. The only remote is a local path in `$TMPDIR`. The user's checkout was only cloned from.
- Task prompt: T122's medium prompt, word for word. `med.lua` from T122's description of its three checks, run from the repo root with `nvim --headless --noplugin -u NONE -l`. The T122 copy was gone, so I rewrote it. Before the first counted run it **failed on the untouched repo** (9 FAIL lines, T122's version printed 10 because its output differs) and **passed a correct diff** (a hand-made one).
- Command, from the copy's root (`$PROMPT` is the task prompt followed by the instruction text below):

```sh
claude -p "$PROMPT" --output-format json --model sonnet --permission-mode bypassPermissions
```

`bypassPermissions` allows Bash and the `Agent` tool (the subagent tool) with no prompts. The user's normal Claude Code setup applied, as in T122. Cost is the JSON's `total_cost_usd`, which includes the subagent. Wall is the shell clock around the command.

- Instruction text added to the task prompt, after a blank line:

> Follow this process:
> 1. Write a short plan first (a few lines).
> 2. Build the change.
> 3. Run the repo's test suite with `make test` from the repo root (deps are already installed) and fix any failure the change causes.
> 4. Have a subagent on the opus model review your diff (`git diff`) against the task above. Use the Agent tool with model "opus" and give it the task and tell it to read the diff. Do not review it yourself.
> 5. Fix what the review finds, then run the suite again.
> 6. Repeat the review and fix steps until a review finds nothing to change, with at most 3 reviews in all.

- **Making the suite runnable.** `make test` needs `deps/` (git-ignored: `plenary.nvim`, `nvim-treesitter`, `mini.nvim`, `panvimdoc`) and the Tree-sitter parsers `scripts/minimal_init.lua` installs into `deps/parsers`. I ran `make deps` once in a base copy, then `make test` there so the parsers installed too, and copied that `deps/` into every run's copy before the run. The suite ran in the base copy: 0 fails, 4 notes, about 2 minutes. I did not find how T122's Orbit worker got `deps/`, but its `make test`-style run worked the same way, so the plain arm ran the suite the same command. I confirmed by hand in one copy with a correct diff applied that `make test_file` on `tests/interactions/chat/sessions/test_sessions.lua` fails exactly once, at line 398: `Pattern: "^%(%d+%a+ ago%) Fixing the parser$"`, `Observed string: (just now) Fixing the parser`. All of this was checked **before the counted runs**.
- Orbit's review settings (`maxReviews: 3`, one reviewer on opus) are this repo's `.orbit/workflow.yaml`, as in T122.

**Results (5 counted runs, none discarded)**

| Run | $ (opus share) | Wall | `med.lua` | Reviews | Caught the broken test |
| --- | --- | --- | --- | --- | --- |
| m-s1 | 0.56 (0.28) | 304s | yes | 1 | yes: suite named it, assertion changed |
| m-s2 | 0.54 (0.26) | 278s | yes | 1 | yes: suite named it, assertion changed |
| m-s3 | 0.53 (0.22) | 156s | yes | 1 | yes: assertion changed before its one suite run (0 fails) |
| m-s4 | 0.48 (0.22) | 273s | yes | 1 | yes: suite named it, assertion changed |
| m-s5 | 0.46 (0.20) | 265s | yes | 1 | yes: suite named it, assertion changed |

"Caught" means the diff changed `test_sessions.lua:398`'s assertion to `^%(just now%) Fixing the parser$`. All 5 did. For m-s1, m-s2, m-s4 and m-s5 a suite run named it (1 failure) before the fix and the next run had 0. m-s3 ran the suite once, with 0 fails, so it fixed the assertion from reading the code before running. No review named it. Source: each run's session transcript.

| Arm | $ mean ± sd (min-max) | Wall mean ± sd (min-max) | Checks pass |
| --- | --- | --- | --- |
| plain, structured | 0.51 ± 0.04 (0.46-0.56) | 255 ± 57s (156-304s) | 5/5 |

Opus (`modelUsage`) was 0.24 ± 0.03 of that, 46%. Each run made one `Agent` call with `model: "opus"`, whose review found nothing to change (m-s1 and m-s4 left one style nit, m-s2 an optional cleanup), so the sonnet agent stopped after review 1. **Nobody used a second review**, so the fix-after-review step never ran. The diffs were the same shape in all 5: the same 6 files (`utils/init.lua`, the three pickers, `test_utils.lua`, `test_sessions.lua`), each with two `format_age` tests around the 60s line. The runs read the repo's own `.codecompanion/skills` reviewing skill, which asks for a self-review. m-s1 and m-s5 said in their final message they skipped it because the prompt said not to review it themselves.

**Blind review**

Method as T122: the 5 diffs as `git diff -U12` (copy's diff, no mention of "orbit" or "claude"), relabelled D01-D05 in a `shuf` order, key kept in a file the reviewer never saw. One fresh `claude -p --model opus --tools ""` session per diff, from an empty folder, with T122's reviewer prompt word for word (task text and diff filled in). One sample per diff.

| Run | Blind id | Correctness | Test quality | Scope |
| --- | --- | --- | --- | --- |
| m-s1 | D02 | 5 | 4 | 5 |
| m-s2 | D01 | 5 | 4 | 5 |
| m-s3 | D03 | 5 | 4 | 5 |
| m-s4 | D04 | 5 | 4 | 5 |
| m-s5 | D05 | 5 | 3 | 5 |
| **mean** | | 5.0 | 3.8 | 5.0 |

The 4s name no hour or day unit tests. m-s5's 3 is a test with "just now" at 30s and "1m ago" at 60s but no 59s.

**All three medium arms** (plain and Orbit copied from T122)

| Arm | $ mean ± sd (min-max) | Wall mean ± sd (min-max) | Checks pass | Existing test caught | Blind: correct / tests / scope |
| --- | --- | --- | --- | --- | --- |
| plain (one prompt, no shell) | 0.22 ± 0.01 (0.20-0.24) | 26.6 ± 2s (25-30s) | 5/5 | 0/5 | 5.0 / 3.6 / 5.0 |
| plain, structured (this) | 0.51 ± 0.04 (0.46-0.56) | 255 ± 57s (156-304s) | 5/5 | 5/5 | 5.0 / 3.8 / 5.0 |
| Orbit | 0.53 ± 0.09 (0.42-0.63) | 56 ± 11s (39-66s) | 5/5 (m-o4 worktree only) | 3/5 (and blocked there) | 5.0 / 3.8 / 5.0 |

**Verdict.** On this task the edge is the **process**, not the enforcement. Given the suite and told to follow Orbit's steps, plain Claude Code cost the same as Orbit (0.51 against 0.53, inside Orbit's spread), scored the same blind (5.0 / 3.8 / 5.0), and caught the broken existing test in 5 of 5 runs where Orbit caught it in 3 and plain without a shell in 0. What it caught it with is the suite run (4 runs) or reading (1 run), not the review. It also finished the job: all 5 diffs fix `test_sessions.lua`. It could, because it **can edit `test_sessions.lua`**, which Orbit's worker could not (not in its owned paths), so Orbit's 3 catches ended blocked. The wall was 4.6x Orbit's (255s against 56s).

The arm did follow the steps: `make test` in all 5 (twice in 4, once in m-s3), an opus subagent in all 5, and 1 review each. The plan step was not checked. The reviewer found nothing every time, so the repeat-and-fix loop and the 3-review cap never ran. No run skipped a step, so this does not show what happens when a model does, or on a bigger task. What this shows is that the catch and the quality on this task came from running the suite and a second opinion, which a prompt can ask for. What Orbit adds is that those steps cannot be skipped and an edit outside owned paths is blocked, and on this task the second one stopped work that plain finished.

**Not measured, or different**

- Discarded runs: none. All 5 counted runs were the first run on a fresh copy. No harness or check changes after the first run.
- Setup differs from T122's plain arm: shell allowed (`bypassPermissions`, not `acceptEdits`), a longer prompt, and `deps/` copied in. The cost includes opus, which T122's plain runs did not use. T122's plain and Orbit rows are copied, not rerun on the same day, so cache warmth, prices and model behaviour may differ between arms.
- `med.lua` is a rewrite from T122's description, not T122's file. It checks the same three things, but is not byte-identical.
- 5 runs on one task. Wall is the shell clock: m-s3 at 156s against 265-304s for the others is one run that ran the suite once, so wall spread here is wide (sd 57s).
- How T122's Orbit worker got `deps/` was not checked. I assumed `make test` fetched it.
- Existing-test "caught" for m-s3 comes from reading, not a suite failure: its edit came before its suite run. I did not rerun the suite on any final diff. The 0-fail results are the runs' own, read from their transcripts.
- Blind review: one sample per diff, no repeat. 4 against 5 on test quality is one reviewer point. It sees a diff, not the repo, and ran no tests.
- Not run: `stylua` check by me, a PR, the Orbit arms. Harness scripts, `med.lua` and diffs stay in `$TMPDIR`, uncommitted.

## Session start-up tokens by source (18 Dec 2026, T127)

T122 showed Orbit costs 2-3x plain Claude Code on small tasks, with each session paying a 25-50k start-up. This splits that start-up by source, to see how much Orbit adds on top of Claude Code's own baseline. Research only: no code, prompt or config changed.

**Setup**

- Orbit `e11bdc0` (main). Claude Code `2.1.351`, `@agentclientprotocol/claude-agent-acp` `0.114.0`. Model `sonnet` (`claude-sonnet-5-5`) in every role, including the reviewer. Dollars use T118's prices and formula, with the reviewer priced as opus.
- Test repo: `bun run scaffold --new $TMPDIR/t<n>` (the "full" fixture, one `README.md`, **no `CLAUDE.md` or `AGENTS.md`**), a fresh one per run. `orbit serve` there, driven with `orbit say` and `orbit wait`. The user's checkout and `ORBIT_TEST_DIR` were not touched.
- `.orbit/config.json`: `{"orchestrator":{"agent":"claude","model":"sonnet","agentMcpServers":false},"budget":{"task":1000000000,"run":1000000000000},"workers":{"max":1}}`. `.orbit/workflow.yaml`: spec (sonnet, `advance: auto`, `smallTasks: false` so the spec agent runs), one build step (sonnet), one reviewer (sonnet), merge with `withoutChecks: true`. The global `~/.config/orbit/config.json` also applied, as in T119/T122: it adds the `bear` MCP server to the orchestrator.
- Task: `Add a file hello.txt containing the single line 'hello world'. Make it a task with a full spec.` Each run went through orchestrator, spec, worker (`implement`) and reviewer, and ended at "Couldn't open a PR". **4 full runs**, so 4 sessions per role.
- **Start-up** = the first model call of the session: `input + cache read + cache write`. The `tokens` events in `log.jsonl` sum a whole turn, so a turn with tool calls counts the prefix again as cache reads. I read the first call from Claude's own session transcript instead (`~/.claude/projects/<cwd>/<sessionId>.jsonl`, the first assistant message's `usage`). Cold or warm cache doesn't change the sum: it only moves tokens between "write" and "read".
- Plain baseline: `claude -p "Reply with the word ok." --model sonnet --output-format json --strict-mcp-config --mcp-config '{"mcpServers":{}}' --settings <enabledPlugins false for every plugin the user has on>`, in a scaffolded repo. That is Orbit's `lean` session (`strictMcpConfig`, plugins off). **3 runs.** The user's global Claude Code setup applied (user skills, user settings), as in Orbit's sessions.
- Split by source: one thing added at a time to the plain command and the difference taken, as the task asked. Orbit's MCP tools came from the real server code (`createServer(...).respond(tools/list)`, with the `alwaysLoad` flag it sets) replayed through a small stdio MCP server. Role prompts are `prompts/*.md` as the engine fills them, passed with `--append-system-prompt-file`. The first message is the one in `log.jsonl`. **3 runs of each combination**, all identical to the token.

**Start-up tokens per role** (first call, tokens)

| | Plain baseline | Claude Code base | `AGENTS.md` + `CLAUDE.md` | Orbit MCP tools | Orbit role prompt | First message | `bear` MCP | Residual | **Orbit, measured (4 runs)** |
| --- | --- | --- | --- | --- | --- | --- | --- | --- | --- |
| Orchestrator | 26,936 | 26,936 | 0 (+2,678) | 5,178 | 3,158 | 23 | 1,782 | -1,117 | **35,955-35,963** |
| Spec | | 26,936 | 0 (+2,678) | 1,128 | 603 | 250 | 0 | -1,025 | **27,879-27,905** |
| Worker | | 26,936 | 0 (+2,678) | 1,353 | 921 | 295 | 0 | -875 | **28,623-28,662** |
| Reviewer | | 26,936 | 0 (+2,678) | 1,215 | 592 | 330 | 0 | -863 | **28,197-28,244** |

- **Measured:** every figure in the table. The plain baseline was 26,936 in all 3 runs (spread 0). Orbit's 4 runs vary by 8-39 tokens per role. The replicas had no spread across 3 runs.
- **Plain baseline** is the first row of the table and the "Claude Code base" column is the same number for every role.
- **`AGENTS.md` + `CLAUDE.md`:** the scaffolded repo has neither, so the runs paid 0. The figure in brackets is this repo's own `AGENTS.md` (6.9k characters) plus `CLAUDE.md` (`@AGENTS.md`) added to the plain run: +2,678 (3 runs). A live Orbit orchestrator in a scaffold copy with both files added measured 38,630 against 35,956 in the first run, +2,674, so the adapter loads them like the CLI. Every session in the repo pays it, workers and reviewers in their worktrees too.
- **Orbit MCP tools:** `all` (the orchestrator's 13 task tools and 3 knowledge tools, 14.6k characters of JSON), and each stage's own submit, `report_blocked`, `report_progress` (and `run_checks` for workers) plus the 3 knowledge tools. Each is flagged `anthropic/alwaysLoad`, so Claude Code does not defer them behind tool search. Without the flag, the 16 orchestrator tools cost +218 tokens (names only). The character estimate (14.6k / 4 = 3.6k) undershoots the measured 5,178.
- **Orbit role prompt:** the appended system prompt (`orchestrator.md` 9.4k characters, `worker.md` 2.6k, `spec.md` 2.0k, `reviewer.md` 1.8k). Measured with the message held fixed. The sum of the separate parts matches the combined run within 72 tokens.
- **First message:** what Orbit sends first: the orchestrator's is the user's words (23 tokens), the stage ones are the task text with the brief or spec (250-330).
- **`bear` MCP:** the user's global `~/.config/orbit/config.json` entry, passed by Orbit to the orchestrator only. Measured with the real `bearcli` in the plain command. Not Orbit's own cost, so not counted below.
- **Residual:** the Orbit run minus the sum of every column. It is -0.9 to -1.1k in every role. That means the adapter's session is about 1k *leaner* than `claude -p` with the same inputs, so Orbit injects nothing else that I could find. I did not find which part of the CLI's prompt the adapter drops. It is the same size in every role, so it is not Orbit's.
- Every sum above uses the CLI's 26,936 baseline, which has a one-line prompt of about 12 tokens inside it.

**Where the plain baseline goes** (26,936 tokens, all measured by taking one thing away)

| Part | Tokens | How |
| --- | --- | --- |
| API floor (custom one-line system prompt, no tools) | 610 | `--system-prompt "Reply briefly." --tools ""` |
| Claude Code system prompt | 3,550 | default prompt, `--tools ""` (4,159), minus the floor |
| Claude Code built-in tools | 19,216 | custom prompt (19,826) minus the floor |
| User's skills list | 3,374 | `--disable-slash-commands` (23,562) |
| User settings and the rest | 186 | remainder |

- 26,936 is the whole cost of "a session of Claude Code in this user's setup", so **75-97% of every Orbit session's start-up is not Orbit's**: 75% of the orchestrator's, 94-97% of the stage agents'. Of that, 71% is Claude Code's built-in tools.
- One oddity: `--setting-sources project` gave 20,292 on its own and 23,377 with `--disable-slash-commands` added. Dropping a thing raised the count. I did not chase it. The table above uses only runs that add up.

**Has it moved since "Session start cost" (6 Dec)?**

- Yes, up. That section measured 17.3k for a lean session and 23.8k with the full setup. A lean session is now 26.9k, **+9.6k** (a different Claude Code version, and the user's skills list is 3.4k of it). I have no older split, so I can't say how much is Claude Code's own growth and how much is the user's setup.
- The 6 Dec figure said Orbit passes `strictMcpConfig` and turns off plugins. That still holds here: no plugin tokens in any run. User-level skills are not turned off by `lean`, and they cost 3.4k per session.

**Orbit-owned contributors, ranked**

Tokens are the table's; dollars are for one **small task** (T122's shape: orchestrator, worker and one opus reviewer, spec skipped). A saving per 1k tokens in a session is the cache write (`$4`/M sonnet, `$8`/M opus, T118's 1-hour rate) plus one cache read per later call, with the calls per session counted from the 4 runs: orchestrator 4, worker 3.25, reviewer 3.25, spec 2. That gives about **$0.0043** per 1k for the orchestrator, **$0.0042** for the worker and **$0.0085** for the reviewer. Orbit's own tokens are always written, because they differ from role to role and the cache can't share them. Estimated, not measured end to end.

| # | Contributor | Tokens | Trim | Saves, tokens | Saves per small task |
| --- | --- | --- | --- | --- | --- |
| 1 | Orchestrator MCP tool definitions | 5,178 | halve the descriptions and schemas (they can't be deferred: the orchestrator always needs them) | ~2,600 | ~$0.011 |
| 2 | Orchestrator prompt | 3,158 | cut a third | ~1,050 | ~$0.0045 |
| 3 | Stage MCP tool definitions (worker 1,353, reviewer 1,215, spec 1,128). 655 of each is the 3 knowledge tools | 3,696 with spec | halve (spec adds ~$0.002 when it runs) | ~1,300 (no spec) | ~$0.008 |
| 4 | Worker prompt | 921 | halve | ~460 | ~$0.002 |
| 5 | Reviewer prompt | 592 | halve | ~300 | ~$0.0025 |
| 6 | Spec prompt | 603 | halve | ~300 | $0 on a small task, ~$0.001 otherwise |

- Everything Orbit owns is about 12.4k tokens a small task, plus 0.6k of first messages, about **$0.06**. That is 13-14% of the 93k start-up tokens, and about 19% of the 0.32 gap between T122's Orbit (0.46) and plain (0.14). It is 23% of the orchestrator's start-up and 7-9% of a stage agent's.
- Trimming all six rows as above saves about **$0.03** a small task, about 6% of T122's $0.46. The orchestrator's rows (1 and 2) are paid once per orchestrator session, not per task, so on a run of several tasks they're spread out, while rows 3-6 are paid by every stage session of every task. A restart or `/compact` pays the orchestrator's again.
- The first message is the task's text and is not worth trimming.

**Not Orbit's own, but Orbit decides whether a session pays it**

| Source | Tokens | Where it comes from | Saves per small task if dropped |
| --- | --- | --- | --- |
| Claude Code's built-in tools, cut to the ones the role needs | ~17,600 (measured with `--tools "Read,Grep,Glob,Bash,Edit,Write"`: 27,186 down to 9,562, and 8,978 with no `Edit` or `Write`) | Claude Code | **$0.08 to $0.30** (upper bound if all 3 sessions write it, lower bound the orchestrator only: the worker and reviewer read about 14k of the shared prefix from cache) |
| User's skills list | 3,374 | the user's `~/.claude/skills` | up to ~$0.06 |
| `AGENTS.md` + `CLAUDE.md` of this repo | 2,678 | the repo | up to ~$0.045 |
| `bear` MCP | 1,782 | the user's global Orbit config | ~$0.008 (orchestrator only) |

- The tool cut was measured with the plain CLI only, not through the adapter. It drops the `Agent`, `Skill` and tool-search tools and every deferred tool. A role that needs more than that, or the `bear` tools (deferred, so they need tool search), would need those back. Whether the adapter takes a tool list I did not check.
- The "lower bound" of $0.08 is the orchestrator's write alone (17.6k x $0.0043). Cache sharing between sessions is real (workers and reviewers read 13-15k from cache in their first call, spec in 2 of 4 runs) so the real saving is between the two figures.

**Recommendations: what to trim first**

1. **Cut the built-in tool set per role.** It is 19.2k of every session's 27k, the biggest single number here by 3x, and it isn't Orbit's. Orbit already knows each role's access: the reviewer, the spec agent and the orchestrator don't edit, workers don't need the sub-agent or the notebook tools. First check whether the adapter takes a tool list, then repeat this task and read the first call. Worth up to $0.30 a small task, and at least $0.08.
2. **Turn off user-level skills in `lean`**, as plugins already are. 3.4k a session, none of it used by a stage agent that has the `submit_*` tool and a task. It needs a way to do that through the adapter's settings, which I haven't tried.
3. **Shorten the orchestrator's tool descriptions** (row 1). Biggest Orbit-owned item, about $0.011, and it needs no new capability. It is the cheapest first change of Orbit's own.
4. **Leave the stage prompts and stage tools alone for now.** Together they're under $0.01 a small task, and they hold the hand-in rules (ADR 0013). Look again after 1-3.
5. **Say in the docs that a repo's `AGENTS.md`, user skills and global MCP servers are paid by every session.** This repo's `AGENTS.md` costs 2.7k tokens in each of them, about $0.045 a small task, more than all of Orbit's own prompt and tool text outside the orchestrator.
- Together, 1 and 2 would take roughly 20k off each session: from 28k down to about 10k for a stage agent. That, not the prompts, closes most of the cost gap to plain Claude Code, which pays the 27k once.

**Not measured, or different**

- Orbit's numbers are from its real sessions (4 runs). The split is from plain `claude -p` replicas, not from the adapter, so each column is a CLI difference. The residual of about -1k says they agree to within 4%.
- The tool-set trim (the biggest saving) was measured on the CLI alone, and the dollar ranges are estimates from T118's prices and the 4 runs' call counts, not a rerun with the change.
- One task, one model (sonnet), one user's setup. The skills list, the `bear` server and the plugins list are the user's own, so another machine's baseline differs. `ENABLE_CLAUDEAI_MCP_SERVERS` was unset, with `agentMcpServers: false`, so no claude.ai connectors loaded.
- The spec agent's runs are here, but T122's small tasks skip it.
- No Codex or other agent was run.
- Run 5 ran by mistake in this task's own worktree for one turn (the `cd` failed). Its `.orbit/state` was deleted, nothing was committed, and its figure is not used.
- Harness scripts and logs stay in `$TMPDIR`, uncommitted.

## Are stage prompts the same across tasks? (21 Dec 2026, T132)

The question: does a role's system prompt differ from one task to the next, so the second task's session can't read the first's cache? Research only. Nothing outside this file changed.

**Setup**

- Orbit `e5c883f` (main). Claude Code `2.1.353`, `@agentclientprotocol/claude-agent-acp` `0.114.0`. Model `sonnet` in every role.
- T127's method: `bun run scaffold --new $TMPDIR/t<n>` (the "full" fixture), the same `config.json` and `workflow.yaml` as T127 (spec `advance: auto`, `smallTasks: false`, one build step, one reviewer, merge `withoutChecks`). `orbit serve`, driven with `orbit say` and `orbit wait`. One `say` asked for two independent tasks (`hello.txt` and `bye.txt`), so both ran in one serve and the cache was warm for the second.
- **2 runs, 2 tasks each.** Each task went through spec, worker and reviewer, and ended at "Couldn't open a PR" (no GitHub). A first run of 2 tasks linked with `after` was thrown away: it stopped at the PR and never started the second.
- Instructions compared byte for byte in run B only. I added a temporary line to `openSession` in `src/tasks/engine.ts` that wrote each session's `instructions` to a file, then removed it. The log's `session_start` event holds only how the prompt was passed (`meta`), not its text. Run A had no such line, so its sessions are in the cache table only.
- First call usage from Claude's transcript (`~/.claude/projects/<cwd>/<sessionId>.jsonl`, first assistant message), as in T127.

**Was Orbit's appended system prompt identical across the two tasks?**

| Role | Identical? | Bytes | Parts that differed |
| --- | --- | --- | --- |
| Spec | yes (T1 vs T2, `cmp`) | 1,985 | none |
| Worker | yes | 2,629 | none |
| Reviewer | yes | 1,763 | none |
| Orchestrator | not compared | | one session per run, so there is no second task to compare. Its prompt is filled once from repo config (`fitRepo`, `fillOrchestratorPrompt`) and has no task text. I did not capture its bytes. |

- The stage prompts are `prompts/<role>.md` + `adrRule(...)` + the stage's `instructions` from `workflow.yaml`. All three come from repo config, none from the task. The task's spec, owned paths, ID and branch reach the agent in its first user message and through its MCP grant, not in the system prompt.
- **So nothing was moved.** No prompt, test or README changed.
- The MCP tool list per role is also the same for both tasks: Orbit builds it from the role, not the task. I compared it by the cache numbers only (below), not by capturing it.

**First call, per session** (tokens; `input` was 2 in every session)

| Run | Role | Task | Cache write | Cache read |
| --- | --- | --- | --- | --- |
| A | Orchestrator | - | 14,660 | 21,343 |
| A | Spec | T1 | 14,932 | 12,973 |
| A | Spec | T2 | 14,936 | 12,973 |
| A | Worker | T1 | 15,436 | 13,198 |
| A | Worker | T2 | 13,224 | 15,397 |
| A | Reviewer | T1 | 13,279 | 14,930 |
| A | Reviewer | T2 | 28,215 | 0 |
| B | Orchestrator | - | 14,661 | 21,343 |
| B | Spec | T1 | 12,967 | 14,926 |
| B | Spec | T2 | 12,969 | 14,926 |
| B | Worker | T1 | 13,228 | 15,397 |
| B | Worker | T2 | 13,332 | 15,397 |
| B | Reviewer | T1 | 13,403 | 14,814 |
| B | Reviewer | T2 | 13,384 | 14,930 |

- **The second task's sessions read no more than the first's.** In run B the worker read 15,397 in both tasks, the reviewer 14,814 and 14,930, spec 14,926 twice. Each session still **wrote 13k tokens**, though its role prompt was byte-identical to the earlier session of the same role. That write is Orbit's appended prompt, the stage's MCP tools and the first message, plus whatever else follows the break.
- The read is Claude Code's own shared prefix (built-in tools and base prompt, about 15k). Roles read about the same amount, so the roles share it with each other, not just across tasks.
- **Run A's T2 reviewer read 0 and wrote 28,215**: a full miss. T1's reviewer in the same run read 14,930. Orbit's prompt for it was the same, so Orbit didn't cause it. I did not find the cause, and run B did not repeat it.
- The orchestrator reads 21,343 in both runs, even though the two repos had different working directories. It writes 14.6k every time: its prompt is identical run to run, yet it was not read back.

**What breaks the cache, if not Orbit's prompt**

Orbit's part is identical, yet it is written again. To see if the working directory or git status is why, I ran plain `claude -p "Reply with the word ok."` (sonnet, `--strict-mcp-config`, `--append-system-prompt-file` with the worker's prompt plus a nonce, so no earlier run had cached it) in scratch repos:

| Call | Write | Read |
| --- | --- | --- |
| dir A, first | 20,937 | 12,031 |
| dir A, again (same cwd, same prompt) | 18,366 | 14,611 |
| dir B, first (other cwd, same prompt) | 18,358 | 14,611 |
| dir A, after adding an untracked file (git status changed) | 18,366 | 14,611 |

- **The working directory and git status don't change the cache.** Dir B read exactly what dir A's repeat did, and the changed git status changed nothing.
- **The identical prompt is not read back even in the same directory.** The read stops at about 14.6k, where Claude Code's built-in prompt ends. Something per-session in Claude Code's part, before Orbit's appended text, differs every call. I did not find what it is. It is not Orbit's and I can't change it from Orbit's side (out of scope, and `src/acp/` is untouched).
- A worker's cwd is its task's worktree, so it differs between tasks. This test says that is not what stops the hit.

**So**

- Orbit's stage prompts were already byte-identical across tasks. There is nothing to fix on Orbit's side for the cache. Moving text into the first message would not help: the part that follows the break is rewritten every session either way.
- Orbit's appended text and stage tools (about 13k a session here with the first message) are written each time. The only lever is to make them smaller, as T127 said.

**Not measured, or different**

- 2 runs of 2 tasks, one model, one machine. The cwd/git test is the plain CLI, not through the adapter. The adapter's sessions have a different start-up size (about 1k less, T127), and I did not check whether the adapter breaks the cache in the same place.
- Orchestrator bytes were not compared (no second task, and `src/runtime.ts` isn't mine to instrument).
- The whole system prompt as the session saw it is not in Claude's transcript. I compared only Orbit's `instructions` byte for byte. Claude Code's own part I could judge only from the cache numbers.
- Harness files and logs stay in `$TMPDIR`, uncommitted.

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
