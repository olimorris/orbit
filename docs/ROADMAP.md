# Roadmap

The orchestrator creates tasks from this list, starting each from `main`, and uses `after` only when a task needs another task's code.

**Running independent tasks at once.** Tasks that own the same paths still run one after the other.

**README.** Any task that changes what the user does or sees updates README.md in the same PR.

## Agent Found Fixes

Fixes agents found while building. The orchestrator creates a task for each without asking.

- **T27 - Spec: a spec revision stands down once you decide.** PR #36, sent back to resolve a conflict with main. Owns `SPEC.md`.
- **T33 - Keep the whole orchestrator reply in a thread.** A progress or result event mid-reply splits it and the first part is lost after a restart. Owns `src/tui/model.ts`, `test/`.
- **T37 - Fix missing rows in the Tasks list.** The open task's row and the Queued and Done headers rendered blank. Owns `src/tui/thread.tsx`, `test/`, `docs/findings.md`.

## Tasks tab and chat

- **T30 - Say what happened in each stage round of a thread.** PR #42, held for a live test. Owns `src/tui/thread.tsx`, `src/tasks/`, `src/mcp/server.ts`, `src/acp/session.ts`, `src/tui/model.ts`, `test/`, `SPEC.md`.
- **T34 - Fold done tasks in the Tasks list.** `d` toggles. Owns `src/tui/thread.tsx`, `src/tui/app.tsx`, `src/tui/model.ts`, `test/`, `SPEC.md`.
- **T35 - Indent the whole of a multi-line user message.** Owns `src/tui/app.tsx`, `src/tui/thread.tsx`, `test/`.
- **T36 - Thread header says what task it is and what's needed.** A shaded band, and a second line naming what's needed. The rule reads `439k spent · 6% of context`. Owns `src/tui/thread.tsx`, `src/tui/app.tsx`, `src/tui/theme.ts`, `test/`, `SPEC.md`, `docs/style.md`.

## Chat

- **T9 - Add an MCP server to the chat.** PR #28, sent back to resolve a conflict with main. Owns `src/acp/session.ts`, `src/config/`, `src/tui/`, `test/`.
- **T39 - The orchestrator agent's slash commands under `/`.** From ACP `available_commands_update`. Also highlights the match tab picks. Owns `src/acp/session.ts`, `src/tui/app.tsx`, `src/tui/model.ts`, `src/runtime.ts`, `test/`, `SPEC.md`, `README.md`.

## Hooks

- **T38 - postMerge, taskDone and taskBlocked hooks.** In `.ratchet/workflow.yaml`. The fast-forward after a merge becomes postMerge's default, with an ADR. Owns `src/merge/`, `src/config/`, `src/tasks/engine.ts`, `src/runtime.ts`, `test/`, `SPEC.md`, `README.md`, `docs/adr/`.

## Docs

- **T40 - Bring README.md up to date.** Owns `README.md`.

## Backlog

- **Conventional commits in other repos.** `main` only gets a conventional commit if the repo allows squash merges. Should `ratchet doctor` warn when they're off?
- **Global permission rules.** Should one set of rules apply the same way to every agent, instead of Claude's hook and Codex's sandbox?
- **One agent for every stage.** Should one agent be able to do every stage, so a task never leaves the chat?
- **Approve a spec in writing.** Should a reply that clearly says yes, like "This is fine", count as approval?

## Done

- **T1 - Paste images into the chat and replies.** PR #18.
- **T2 - Make a thread reply look different from the chat.** PR #19.
- **T5 - Open a thread at the first unread message.** PR #22.
- **T7 - Remove Foreman from the spec and code.** PR #20.
- **T8 - Show how full the orchestrator's context is, and task totals in threads.** PR #23.
- **T11 - Show a task's tokens and models by stage.** PR #24.
- **T12 - Keep a message's choices open after a written reply.** PR #26.
- **T13 - Hand a merge conflict to the task's worker.** PR #25.
- **T17 - Start a task from origin/main.** PR #29.
- **T18 - Stop a spec revision once its draft is approved.** PR #33.
- **T19 - Let the orchestrator widen a task's owned paths.** PR #32.
- **T21 - Don't retry a blocked merge on every restart.** PR #34.
- **T22 - Fix the flaky reviewer-retry test.** PR #27.
- **T23 - Make the held-PR note match what the worker did.** PR #35.
- **T24 - Hold a PR that touches `src/acp/` without a live test.** PR #31.
- **T25 - Fold the orchestrator's tool calls in the chat.** PR #30.
- **T26 - Fast-forward local main after a merge.** PR #40.
- **T28 - Keep a merge-conflict rebase alive while the worker resolves it.** PR #37.
- **T29 - One-line status for each task.** PR #39.
- **T31 - Spec: what the held-PR note says.** PR #38.
- **T32 - Find what aborts a worktree's rebase during a test run.** PR #41.
