# Orbit

Orbit runs coding agents through a lifecycle the user defines, over ACP, shown in one TUI. Bun, TypeScript, OpenTUI with Solid.

## What Orbit is

Orbit is a factory. You're the owner: you set the vision and say what the output should look like. The orchestrator is your floor manager, who knows every task. It plans, starts workers and gets the work delivered.

Autonomy is a sliding scale: `hands-on`, `balanced` or `hands-off` (ADR 0024). It sets how often the orchestrator comes to you and what it may decide for you. You never talk to a worker, except at `hands-on`. Check every feature and fix against this.

Principles:

- **Code decides, models advise.** A stage passes only when its checks, run by code, pass.
- **The user defines the lifecycle. Code keeps the guarantees.** No lifecycle can turn these off (ADR 0022):
  - A stage passes only on code-run checks.
  - Stage agents hand in only through a tool.
  - Workers edit only their owned paths. Every other stage is read-only. The orchestrator edits no file, with three exceptions. Orbit's code writes one of the three config files after the user picks yes to its `update_config` proposal (ADR 0034). It writes a memory file, `.orbit/memory.md` for this project or `~/.config/orbit/memory.md` for every repo, when the orchestrator calls `update_memory`, with no question (ADR 0038, ADR 0048). It writes files outside the repo, only in the folders the user lists in `orchestrator.editableFolders`, after the user picks yes to the orchestrator's `write_files` proposal (ADR 0041).
  - Only Orbit's code commits, pushes and merges, through the merge gate.
  - Nothing merges by itself without a reviewer's verdict, unless the project sets `merge.withoutReview` for a lifecycle with no `review` stage (ADR 0032).
  - Rounds, budgets and halt stop any stage.
  - Every role runs on any supported agent whose guard covers it. Antigravity can only review (ADR 0040). An agent the user adds can only review, and only inside the sandbox (ADR 0072).
  - All state is in plain files.
- **Any agent, one view.** Every agent is driven over ACP and shown in the same TUI.
- **Orbit never runs a model loop itself.** All model work goes through an existing agent.
- **Plain files.** All state is in files you can read and diff. There's no database.

The core model:

- **Lifecycle:** the ordered stages every task goes through, after planning. Each stage has a kind: `spec`, `report`, `build`, `review` or `merge`. `spec` is first, `merge` is last and there's at least one `build`.
- **Default lifecycle:** `spec -> research -> design -> build -> review -> merge`, with research and design only when set. A written `lifecycle:` in `workflow.yaml` replaces it (ADR 0022). A repo can instead name several lifecycles under `lifecycles:`, with a `defaultLifecycle`, and each task runs one (ADR 0025). The engine walks each task's saved stage list, and a task's coarse `stage` still reads `build` during research and design.
- **Roles:** the orchestrator plans with the user. A spec agent writes each task's spec, except a small task's: the orchestrator's brief is its spec when it passes the spec checks (ADR 0030). A worker implements it. Reviewers judge it side by side.
- **Owned paths:** each task's spec lists the paths its worker may edit. Orbit blocks or reverts any other edit.
- **Merge gate:** Orbit's code merges a PR only when the merge policy allows it: required checks, risk, protected paths and size. Otherwise it waits for the user.

## Two processes

`orbit` and `orbit serve` run as a supervisor (`src/supervisor/main.ts`) with the rest as its child, the reloadable part (ADR 0019). `/reload` replaces only the child.

- The supervisor holds the agent sessions and the MCP listener. Keep task logic out of it.
- What it imports is loaded once. A change there needs a full restart, so keep its imports few.
- Anything a step needs after a reload goes in a file or the session's `meta`.

## Before you change anything

The findings, architecture, design system and glossary docs below are long, so never read one whole. List its headings (`grep -n '^#' docs/findings.md`) or search it first, then read only the sections that bear on your change.

- **docs/guide/** says what the user does and sees. When you change that behaviour, change the guide that covers it in the same piece of work. **README.md** sells Orbit and gets a reader started, so change it only when something it says does (ADR 0059).
- **docs/architecture.md** says how the parts talk: who starts each agent, how work reaches it, how it hands in and how Orbit waits. Read the sections on the parts involved before changing how the engine, the MCP tools or the supervisor talk to each other, and update them in the same piece of work.
- **docs/GLOSSARY.md** holds the canonical terms. Use them in code, comments, docs and the UI, and add a term when one settles.
- **docs/findings.md** holds what surprised us about the agents, adapters and OpenTUI. Search it before working on `src/acp/` or `src/tui/`. Add to it whenever a tool behaves unexpectedly.
- **docs/design-system.md** is the TUI's design system: principles, colours, glyphs, layout, width budgets and how to check a change. Follow the sections that cover your change whenever you change what the TUI shows.

## Decisions

Architecture decisions live in `docs/adr/`. Before planning or changing code, run `python3 docs/adr/adr.py find <paths you'll change>` and read the ADRs that bear on the change. Keep to them unless the user asks for something different.

When you make a decision that's expensive to reverse, or replace an earlier one, record it in the same PR with `python3 docs/adr/adr.py new` (see `new --help`), then run `python3 docs/adr/adr.py check`.

## UI taste

The user wants a clean, quiet UI. Most of their corrections take something away. Before you hand in a UI change, cut it until everything left tells them something they can't already see on screen.

- **Icon over words.** Passed checks are `#433 ✓`, not `#433 5/5 checks passed`.
- **Shortest name.** A PR is a clickable `#433`, not its URL.
- **Extend a line before you add one.** New state goes on the row that already shows the thing.
- **Say it once.** One heading covers a run of items. Don't repeat a stage or speaker on each.
- **Collapse what's long.** Show one line, and open the rest with a key.
- **Give the space back.** Pin only what needs the user now, and shrink it once they've replied.
- **Keymaps live under `?`.** The header carries none of them.

`docs/design-system.md` has the exact glyphs, colours and widths.

## Naming a setting

- Read the name with only the file open. If someone could guess wrong about what it does or who it acts on, rename it.
- A number says its unit, unless it's a plain count: `timeoutMinutes`, `compactAtTokens`.
- A true/false starts with a verb, and `true` does what it says: `keepAwake`, `pickSkillsForTasks`.
- A list says what's in it: `requiredChecks`, not `required`.
- Say how far it reaches when a neighbour differs: a limit that counts every open Orbit says `AcrossRepos`. Use the glossary's term where there is one.

## Agent-agnostic

Orbit runs any agent in every role its verified guard covers, over ACP v2 or v1 (ADRs 0012 to 0015, 0039, 0040, 0067 and 0072). Claude and Codex cover every role. Keep it that way:

- Nothing outside `src/acp/session.ts` may depend on which agent runs a session, or which ACP version it speaks.
- Each agent's guard is one description in `src/guard/`, all in the same shape. Shared code reads the shape. It never tests which agent it has, how that agent is held, or whether the user added it.
- An agent in the registry with no verified guard can run no role. Gemini is the one such agent.
- An agent whose guard holds only read-only can only review. In the registry that's Antigravity, and it proves its hook runs before each session starts.
- An agent the user adds (`addedAgents`) has no lock of its own, so it can only review, and it never starts without a working sandbox. Only the personal config can add one.
- Stage agents hand in through their `submit_*` tool. Never read a result out of an agent's text.
- Orbit wakes the orchestrator with a prompt. Don't rely on an agent's own background or wake-up features.
- A feature one agent lacks fails closed, with a clear error and a `orbit doctor` line.
- After touching `src/acp/`, or changing what agents are told or can call (prompts, skills, MCP tools), run a live test:
  - Run it through Orbit over ACP (`orbit serve`, see Verifying). Calling an agent's own CLI doesn't count.
  - Use Claude for every role, and Antigravity (`agy acp`) as a reviewer. Don't test on Codex.
  - Say what you skipped.

## Verifying

- Run `bun run format` after your last edit. CI fails on a file it would change.
- In an Orbit task, run the tests that cover the code you changed, by name: `bun test test/<name>.test.ts`. Then `bun run test:changed` and `bun run typecheck` both pass before you call work done. GitHub runs the rest before merge, and a full run stops at once in a task's worktree.
- Outside a task, run everything: `bun run test` and `bun run typecheck` both pass before you call work done.
- Test the TUI with OpenTUI's `testRender`, as the `test/tui-*.test.tsx` files do with `test/fixtures/tui.tsx`. The user runs the real app themselves, so end with what they should try and what to look for.
- No overlay may run past the terminal's last row. Add each new one to `src/tui/overlays.ts` and `test/overlays.test.tsx` (docs/design-system.md, Overflow).
- Orbit logs every session, prompt, tool call, state change, check and git command to `.orbit/state/log.jsonl`. Read it after a manual test. `bun run scaffold [fixture]` resets the test repo to a clean start before one. It requires `ORBIT_TEST_DIR`.
- A worker runs live tests in its own temp folder, never in `ORBIT_TEST_DIR`: `bun run scaffold --new $TMPDIR/t` builds a fresh test repo there with a local bare origin beside it (`$TMPDIR/t.origin.git`). The guard lets a worker run any git command, commit and push included, in a repo inside its own `$TMPDIR` whose remotes are all local paths in that folder. Use absolute paths and a short directory name, because unix socket paths are short. Orbit's pushes go to the local origin. Opening the PR needs GitHub, so live tests reach as far as the PR and stop there.
- An agent can run a live test with no TUI: scaffold first, then `orbit serve` in the test repo, and drive it with `orbit say`, `status`, `decide`, `reply` and `wait` (docs/guide/headless.md).
- After a TUI change, screenshot it and look before you hand it to the user, as docs/design-system.md's "Verifying a UI change" says.
- Agent sessions are tested with fakes. Say plainly what hasn't been checked against a live agent.

## Git

Changes reach `main` as PRs the user merges. Commit on a branch, push it and open the PR. Inside an Orbit task, Orbit commits for you: follow your stage prompt.

## Writing

Docs, prompts and UI text are short and plain. One idea per sentence. Use a plain dash, never an em dash.
