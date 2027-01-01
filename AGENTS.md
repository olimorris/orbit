# Orbit

Orbit runs coding agents through a user-defined lifecycle, over ACP, shown in one TUI. Bun, TypeScript, OpenTUI with Solid.

## What Orbit is

Orbit is a factory. The user is the owner: they set the vision and judge the output. The orchestrator is the floor manager: it plans, starts workers and gets work delivered. Autonomy (`hands-on`, `balanced`, `hands-off`) sets what the orchestrator decides and when the user may talk to a worker (`hands-on` only). Check every feature and fix against this.

Invariants (no lifecycle can turn these off):

- **Code decides, models advise.** A stage passes only on code-run checks. Read stage results only from `submit_*` tool calls, never from an agent's text.
- **Scoped writes.** Workers edit only their owned paths. Every other stage is read-only. Only Orbit's code commits, pushes and merges, through the merge gate (which requires a reviewer's verdict unless `merge.withoutReview` is set). Rounds, budgets and halt stop any stage.
- **Agent-agnostic.** Orbit never runs a model loop itself. Every agent runs over ACP in the roles its verified guard in `src/agents/` covers. Nothing outside `src/acp/session.ts` may depend on which agent or ACP version runs a session; shared code reads the guard shape. Wake the orchestrator with a prompt, not an agent's own background features. A feature one agent lacks fails closed with a clear error and an `orbit doctor` line.
- **Plain files.** All state is in readable, diffable files. There is no database.
- **Two processes.** `src/supervisor/main.ts` holds only the agent sessions and MCP listener, and is loaded once (`/reload` replaces only its child). Keep task logic and imports out of it; put anything that must survive `/reload` in a file or session `meta`.

## Before you change code

The architecture, design system, findings and glossary docs are long. Never read one whole: list its headings (`grep -n '^#' <file>`) or search it first, then read only the sections that bear on your change.

- **Any change:** run `python3 docs/adr/adr.py find <paths>` and follow the ADRs that apply. Record expensive-to-reverse or superseding decisions in the same PR with `python3 docs/adr/adr.py new` and run `python3 docs/adr/adr.py check`. Use canonical terms from `docs/GLOSSARY.md`, and add one when it settles.
- **Changing `src/tui/`:** follow `docs/design-system.md` (principles, layout, `Overflow` overlay registration in `src/tui/windows/overlays.ts` and `test/overlays.test.tsx`, and `Verifying a UI change`) and search `docs/findings.md` first.
- **Changing `src/acp/`, `src/agents/`, `src/guard/`, `src/sandbox/`, prompts, skills or MCP tools:** search `docs/findings.md` first, check `docs/adding-an-agent.md` for guard and agent rules, and run a live test over ACP as `docs/development.md` ("Make a test repo") describes. Add to `docs/findings.md` whenever a tool behaves unexpectedly.
- **Changing how the engine, MCP tools or supervisor talk:** read and update the relevant sections of `docs/architecture.md` in the same piece of work.
- **Adding or renaming a config key:** follow `docs/architecture.md` ("Naming a setting").
- **Changing user-visible behaviour:** update the matching page in `docs/guide/` in the same piece of work. Change `README.md` only when something it says changes (ADR 0059).

## Verifying

- Run `bun run format` after your last edit. CI fails on a file it would change.
- In an Orbit task, run the tests covering your change by name (`bun test test/<name>.test.ts`), then pass `bun run test:changed` and `bun run typecheck`. GitHub runs the rest before merge, and a full run stops in a task worktree.
- Outside a task, pass `bun run test` and `bun run typecheck`.
- For live tests, `scaffold`, `ORBIT_TEST_DIR`, sandbox tests and reading `.orbit/state/log.jsonl`, see `docs/development.md`.
- Agent sessions are tested with fakes. Say plainly what has not been checked against a live agent.

## Git

Changes reach `main` as PRs the user merges. Commit on a branch, push it and open the PR. Inside an Orbit task, Orbit commits for you: follow your stage prompt.

## Writing

Docs, prompts and UI text are short and plain. One idea per sentence. Use a plain dash, never an em dash.
