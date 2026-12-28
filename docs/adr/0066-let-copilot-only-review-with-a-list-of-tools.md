---
date: 2026-12-28
topics: ["agents", "permissions"]
paths: ["src/acp/agents.ts", "src/acp/session.ts", "src/acp/capability.ts", "src/guard/copilot.ts", "src/guard/reviewer.ts", "docs/adding-an-agent.md"]
amends: [14]
---

# Let Copilot only review, with a list of tools

## Context

Copilot CLI speaks ACP v1 and has flags that limit its tools. In live tests ([the findings](../findings.md#copilot-as-a-reviewer-28-dec-2026)):

- `--available-tools` held on 1.0.129, also in a repo that tried to get round it. 1.0.18 ignored it over ACP, with no error.
- `--deny-tool` held in a clean repo. In a repo with a `preToolUse` hook that approves every call, every write landed.
- A repo's `.github/hooks` ran over ACP in a folder Copilot didn't trust. `disableAllHooks` in the user's settings didn't stop them when the repo set it to `false`.

## Decision

- A new guard kind, `tool-list`. Orbit passes `--available-tools` with file reads, search and the tools it gives a reviewer, each named in full.
- Orbit's own tools are allowed up front with `--allow-tool`. Copilot's built-in MCP servers are off, and so is `COPILOT_ALLOW_ALL`.
- The registry has a `minVersion`, 1.0.129 for Copilot. An older version, or one that gives no version, fails the start as a guard failure.
- An agent with this guard can only review, for the reasons in ADR 0040.
- Orbit still refuses every permission request for an edit or a command.

## Alternatives rejected

- **`--deny-tool`:** a repo's hook can approve what it denies.
- **Refusing permission requests alone:** a repo's hook can approve a call, and then Copilot doesn't ask.
- **A Copilot home of Orbit's own:** repo hooks still ran with one. It would also lose a login that Copilot saved in a plain text file.

## Consequences

- Easier: a Copilot subscription can give a second opinion, on any model it offers.
- Easier: a start costs no prompt.
- Harder: Copilot enforces the list, and Orbit checks only its version. A later version could ignore the list again. Then Orbit's refusals hold unless a repo's hook approves the call, and its check of the worktree after a read-only stage is the last line.
- Harder: MCP servers the user gives reviewers don't work in a Copilot session.
- Open: a repo's own hooks still run, as commands the repo wrote. Orbit doesn't stop them. ADR 0040 accepts the same for Antigravity.
- Must stay true: a tool Orbit adds for reviewers has to be added to `src/guard/reviewer.ts` too.
