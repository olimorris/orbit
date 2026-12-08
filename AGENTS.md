# Ratchet

Ratchet runs coding agents through a fixed lifecycle over ACP, shown in one TUI. Bun, TypeScript, OpenTUI with Solid.

## Before you change anything

- **SPEC.md** is the source of truth for what Ratchet does. When behaviour changes, change the spec in the same piece of work. When you finish an item from its Progress section, move it to Done.
- **GLOSSARY.md** holds the canonical terms. Use them in code, comments, docs and the UI, and add a term when one settles.
- **docs/adr/** records why the big decisions went the way they did. Read the ADRs before reversing one of those decisions. To change one, write a new ADR and mark the old one superseded.
- **docs/findings.md** holds what surprised us about the agents, adapters and OpenTUI. Read it before working on `src/acp/` or `src/tui/`. Add to it whenever a tool behaves unexpectedly.
- **docs/style.md** sets the TUI's layout rules. Every one-line element has a width budget, and `test/layout.test.tsx` enforces it.

## Agent-agnostic

Ratchet runs any ACP v2 agent in any role (ADRs 0012 to 0015). Keep it that way:

- Nothing outside `src/acp/session.ts` may depend on which agent runs a session.
- Stage agents hand in through their `submit_*` tool. Never read a result out of an agent's text.
- Ratchet wakes the orchestrator with a prompt. Don't rely on an agent's own background or wake-up features.
- A feature one agent lacks fails closed, with a clear error and a `ratchet doctor` line.
- After touching `src/acp/`, run a live headless test with the agents you have, Claude at least, and say which you skipped.

## Verifying

- `bun test` and `bun run typecheck` both pass before you call work done.
- Test the TUI with OpenTUI's `testRender`, as `test/tui.test.tsx` does. The user runs the real app themselves, so end with what they should try and what to look for.
- Ratchet logs every session, prompt, tool call, state change, check and git command to `.ratchet/state/log.jsonl`. Read it after a manual test. `bun run scaffold [fixture]` resets the test repo (`RATCHET_TEST_DIR`, default `/Users/Oli/Code/Try/ratchet-test`) to a clean start before one.
- An agent can run a live test with no TUI: scaffold first, then `ratchet serve` in the test repo, and drive it with `ratchet say`, `status`, `decide`, `reply` and `wait` (SPEC.md, Headless).
- `bun run shot` screenshots the TUI (the demo by default, `--keys` to press keys first). Look at it after a TUI change, before you hand it to the user.
- Agent sessions are tested with fakes. Say plainly what hasn't been checked against a live agent.

## Git

Changes reach `main` as PRs the user merges. Commit on a branch, push it and open the PR. Inside a Ratchet task, Ratchet commits for you: follow your stage prompt.

## Writing

Docs, prompts and UI text are short and plain. One idea per sentence. Use a plain dash, never an em dash.
