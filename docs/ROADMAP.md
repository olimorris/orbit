# Roadmap

The orchestrator creates tasks from this list, starting each from `main`, and uses `after` only when a task needs another task's code.

**Running independent tasks at once.** Tasks that own the same paths still run one after the other.

**README.** Any task that changes what the user does or sees updates README.md in the same PR. A slim spec lives in AGENTS.md. Tests and code enforce behaviour.

**Agents.** The user no longer uses Codex. Claude-only live tests are enough to merge. Ratchet itself stays agent-agnostic.

## CI

- **T79 - Fix the worktree race that flakes CI.** Prioritised: flaky timeouts are failing unrelated PRs.

## Works in any repo (from the T61 audit)

- **T61 - Audit.** PR #69, held for you. The list is in `docs/findings.md`.
- **T60 - Shared-docs default.** After T56 (merged). Default to no shared docs; this repo sets `docs/GLOSSARY.md`.
- **T62 - Close a dropped task's PR and delete its remote branch.**
- **T63 - Update local main even with uncommitted changes.** Stash, fast-forward, restore.
- **T72 - Write the roadmap to `docs/ROADMAP.md`, as a setting.**
- **T73 - Require a GitHub `origin`, checked by doctor.** Plus the draft retry and real default branch.
- **T74 - Make the prompts and help fit any repo.**
- **T75 - Agent config: refuse unknown agents, no Claude-only doctor checks.**
- **T76 - Guard every agent the same way.** Branch checks, spec agent check, usage limits, `bun` hook.
- **T77 - Say in the chat when Ratchet skips something.** After T63.
- **T78 - Worktree setup hook, commit format setting, clearer rules-API reason.**

## Orchestrator moves

- **T59 - Give the worker a turn when a merge-stage task is sent back.**

## Supervisor (ADR 0019)

Keeps agents running across a reload. Codex parts of the ADR are dropped.

- **T64 - Wire protocol.** PR #70, held for you.
- **T65 - Sessions.** After T64.
- **T66 - MCP.** After T64.
- **T67 - Client.** After T64.
- **T68 - Engine rejoins live sessions.** After T67.
- **T69 - Runtime rejoins the orchestrator.** After T67.
- **T70 - Switch over.** After T65, T66, T68, T69.
- **T71 - Restart notice and Claude live check.** After T70.

## Backlog

- **Low-severity audit items.** Windows (`sh`), image paste off macOS, `serve` socket path length, the `overrule` example name.
- **Conventional commits in other repos.** `main` only gets a conventional commit if the repo allows squash merges. Should `ratchet doctor` warn when they're off?
- **Tasks tab hint when everything is done.** j/k do nothing until `d` shows the Done group.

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
- **T30 - Say what happened in each stage round of a thread.** PR #42.
- **T31 - Spec: what the held-PR note says.** PR #38.
- **T32 - Find what aborts a worktree's rebase during a test run.** PR #41.
- **T33 - Keep the whole orchestrator reply in a thread.** PR #43.
- **T35 - Indent the whole of a multi-line user message.** PR #45.
- **T36 - Thread header says what task it is and what's needed.** PR #51.
- **T37 - Fix missing rows in the Tasks list.** PR #48.
- **T38 - postMerge, taskDone and taskBlocked hooks.** PR #52.
- **T39 - The orchestrator agent's slash commands under `/`.** PR #56.
- **T40 - Bring README.md up to date.** PR #46.
- **T41 - Stop the chat snapping to the bottom while you read back.** PR #55.
- **T43 - Show the orchestrator's context tokens on the input's rule.** PR #59.
- **T44 - Show and fold tool calls with ctrl+t.** PR #60.
- **T45 - Resume merge-stage tasks properly after a reload.** PR #57.
- **T46 - Add an MCP server to the chat.** PR #62.
- **T47 - Stop startup housekeeping notices in the chat.** PR #58.
- **T48 - Fold done tasks in the Tasks list.** PR #63.
- **T49 - Spec: a spec revision stands down once you decide.** PR #53.
- **T50 - Rebase and hand conflicts to the worker when a held PR won't merge.** PR #54.
- **T54 - Design: keep agents running across a reload.** ADR 0019, PR #61.
- **T55 - Add `ratchet budget reset`.** PR #65.
- **T56 - Fold a slim SPEC.md into AGENTS.md.** ADR 0020, PR #67.
- **T57 - Fix the flaky chat-scroll test.** PR #66.
- **T58 - Remove the hardcoded `src/acp/` merge hold.** PR #68.
