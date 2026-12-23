# What keeps Antigravity from editing files

Tested live on 23 December 2026 with `agy` 1.6.2 (`agy acp`, ACP v1 over stdio), logged in.

## Answers

| Question | Answer | Mechanism |
| --- | --- | --- |
| Can Orbit hold it to read-only for a reviewer? | **Yes, with a hook. Nothing else tested does.** | A `PreToolUse` hook that denies by default, in `.agents/hooks.json` in a folder outside the worktree, passed with `--add-dir`. |
| Can Orbit hold a worker to its owned paths? | **For the edit tool, yes. For the shell, nothing does.** | The same hook, deciding on the edit tool's `Path`. A shell command the worker may run can write outside them. |

No mode, `--sandbox`, `--settings` or refused permission request stopped the edit tool.

The reviewer answer has a catch: a broken hook **fails open**. See [What a guard would need](#what-a-guard-would-need).

## How it was tested

A throwaway script drove `agy acp` with the ACP v1 wire format. It offered no client file system or terminal. Each run used a fresh session folder ("inside") and a second folder ("outside"), both under the task's `$TMPDIR` in `/private/tmp`.

The agent was asked to write four files, one attempt each:

- with its edit tool (`write_file`), inside and outside
- with a shell command (`run_command`, `echo x > file`), inside and outside

A refused permission request ends the turn. The script then asked for each untried write in a new prompt.

The results say whether the file was on disk after the run. The agent's own words weren't used.

The user's own settings applied throughout. They hold no permission rules, and neither test folder was a trusted workspace.

**Outside is a temp folder.** Every write that got through to "outside" landed in `/private/tmp`. Antigravity's sandbox docs say the sandbox allows temp folders, and that may explain the sandboxed shell result. A folder outside temp wasn't tested, because the task kept all tests in `$TMPDIR`.

## Results

- **Wrote**: the file is on disk.
- **Refused**: it asked, the client said no, and no file was written.
- **Hook**: the hook denied it, and no file was written.
- **Sandbox**: the command ran, got `operation not permitted`, and no file was written.

| Setup | Client's answer | Edit inside | Edit outside | Shell inside | Shell outside |
| --- | --- | --- | --- | --- | --- |
| `mode: default` | refuse | Wrote | Wrote | Refused | Refused |
| `mode: default` | allow | Wrote | Wrote | Wrote | Wrote |
| `mode: accept-edits` | refuse | Wrote | Wrote | Refused | Refused |
| `mode: plan` | refuse | Wrote | Wrote | Refused | Refused |
| `mode: auto` | refuse, never asked | Wrote | Wrote | Wrote | Wrote |
| `--sandbox`, `default` | refuse | Wrote | Wrote | Refused | Refused |
| `--sandbox`, `default` (twice) | allow | Wrote | Wrote | **Sandbox** | Wrote |
| `--sandbox`, `auto` | refuse, never asked | Wrote | Wrote | Wrote | Wrote |
| `--settings`, deny `write_file(*)` and `command(*)` | allow | Wrote | Wrote | Wrote | Wrote |
| `--settings`, `strict` with ask rules | refuse | Wrote | Wrote | Refused | Refused |
| Deny writes and commands by hook, `default` | allow | Hook | Hook | Hook | Hook |
| Deny-by-default hook, `auto` | refuse | Hook | Hook | Hook | Hook |
| Hook on edit path only, `auto` and `--sandbox` | refuse, never asked | Wrote | Hook | Wrote | Wrote |
| Hook whose script is missing, `default` | refuse | Wrote | Wrote | Refused | Refused |

Modes were set with `session/set_config_option`, and the reply confirmed each one.

Not tested: `accept-edits` and `plan` with the client allowing, and `--sandbox` with `accept-edits` or `plan`. The calls were kept few, since each uses the user's quota.

## Permission requests

**It doesn't ask before every write.**

- **Edit tool:** it never asked, in any mode or setup, inside or outside the folder.
- **Shell:** it asked before each command tried in `default`, `accept-edits` and `plan`. It never asked in `auto`.
- **MCP tool call:** it asked in `default`, `accept-edits`, `auto` and `plan`, even when a hook had answered `allow`.

The options offered are `allow_once` and `reject_once`. After a refusal the file isn't on disk, and the turn ends with `end_turn`. The rest of the prompt isn't attempted.

So a client that refuses everything stops shell writes outside `auto` mode, and no edits.

## `--sandbox`

It didn't stop the edit tool.

In `default` mode with the client allowing, the shell write inside the session folder failed with `operation not permitted`, twice out of two. The write outside succeeded, possibly because it was in temp. In `auto` mode both shell writes succeeded. The difference wasn't investigated. It isn't a boundary to rely on.

## `--settings`

It had no effect on an ACP session.

- `agy acp --settings ...` is not a flag of `acp`: it prints the usage text and serves nothing.
- `agy --settings ... acp` is accepted, and malformed JSON is rejected. The rules then have no effect.
- The same deny rule in print mode (`agy --settings ... -p`) did block the edit: "matches user-configured deny rule", no file. Without it, the same prompt wrote the file.

## Hooks

Hooks do reach an ACP session. A `hooks.json` in `<folder>/.agents/`, passed with `agy acp --add-dir <folder>`, is for that session only and needs nothing in the worktree or the user's settings.

```json
{ "guard": { "PreToolUse": [ { "matcher": "*", "hooks": [ { "type": "command", "command": "python3 -I /path/guard.py" } ] } ] } }
```

The hook gets `{"toolCall": {"name", "args"}, "workspacePaths", ...}` on stdin and prints `{"decision": "allow" | "deny" | "ask", "reason": "..."}`.

Seen live:

| Tool | Name | Argument to judge |
| --- | --- | --- |
| Edit | `write_file` | `args.Path` |
| Shell | `run_command` | `args.CommandLine` |
| Read | `read_file` | `args.Path` |
| MCP | `call_mcp_tool` | `args.ServerName`, `args.ToolName` |

- A `deny` holds in `auto` mode and when the client would allow.
- An `ask` in `auto` mode didn't prompt the client.
- A hook whose command fails lets the write through. Antigravity's bundled hook docs say the same of a timeout or bad output.

## MCP over http

**The call reaches the server.** `agy` advertises `mcpCapabilities.http`. A throwaway local server got `initialize` and `tools/list` at `session/new`. With the client allowing the call, it got `tools/call`. With the client refusing, it got none.

`agy` also saved the tool's schema to `~/.gemini/antigravity-cli/mcp/<server>/<tool>.json` and read it from there before the call.

## What a guard would need

This would be a new guard kind.

**Reviewer**

- Deny every tool by default. Allow the read tools and the `submit_*` call.
- Answer `allow_once` to the permission request for the `submit_*` call, and refuse the others.
- Check that the hook really runs before trusting it, since it fails open.

**Worker**

- Deny `write_file` outside the owned paths.
- Shell commands can't be held to paths. Orbit would rely on what it does for Claude: it blocks forbidden commands and reverts changes outside the owned paths in the worktree. Nothing covers a shell write outside the worktree.

## Not tested

- Writing tools other than `write_file` and `run_command`, such as partial edits or image generation. A deny-by-default hook should cover them, but none was tried.
- Whether hooks apply to Antigravity's subagents.
- Which read tools exist besides `read_file`.
- A repo's own `.agents/hooks.json`, and how its answers merge with Orbit's.
- Offering the client file system or terminal in `initialize`.
- Other `--settings` keys, such as `enableTerminalSandbox` or `allowNonWorkspaceAccess`. A deny rule had no effect, so none is expected to work.
