---
date: 2027-01-01
topics: ["agents", "permissions"]
paths: ["src/sandbox/decide.ts", "src/sandbox/sandbox.ts", "src/acp/session.ts", "src/acp/capability.ts", "src/runtime.ts", "src/commands/doctor.ts", "src/tasks/git.ts", "src/tasks/engine.ts"]
---

# One module decides a session's sandbox, and every caller asks it

## Context

Six places worked out whether a session is sandboxed: its own start, a probe's, the runtime, the checks, the engine and doctor. Each picked the opt-out list, the sites and the environment itself. They had drifted apart, so doctor or the orchestrator's prompt could say something that wasn't true of the session.

The supervisor is loaded once and starts the sessions, so what decides for them can't import the settings loader, the engine or the TUI ([0019](0019-keep-agents-in-a-supervisor-across-a-reload.md)).

## Decision

**`src/sandbox/decide.ts` decides, and every caller asks it.** It takes what is about to start (a session's role, a probe or a check), the agent's guard, the settings and the environment. It gives whether that's sandboxed, the sites it reaches, and why not when it isn't.

**The rules are in that file alone.** They are which roles are sandboxed, which opt-out list each goes by, and which get the sites the user allows. A probe of an agent that only the sandbox holds is decided as its reviews are.

**Only it calls `checkSandbox`,** which stays in `sandbox.ts` as the step that tries `srt`. Several decisions asked for together share one try.

**A caller that has read the settings passes them.** One that hasn't leaves them out, and the module looks them up in the personal config.

**Where two callers disagree, the session is right.** Whatever reports on a session before it starts uses `headlessEnv()`, which a session's environment is built on. It leaves out the agent's own variables and its lock's, because only the start knows those.

**The reasons have an order:** the role is never sandboxed, the agent has no sandbox settings, the system is untested, the user took the repo out, `srt` doesn't work.

## Alternatives rejected

- **Correct each caller and leave the rules where they were.** Nothing would stop them drifting again.
- **Put the rules in `sandbox.ts`.** That file builds policies and is long already. The tests also replace `checkSandbox` through its module, which works only when the caller is in another file.
- **Have doctor start a session and read what it found.** It costs a login and a start for each role.

## Consequences

- Easier: a new role is one line in `ROLE_RULES`, and doctor and the prompts follow it.
- Easier: one table test covers every role, list and system.
- Harder: a change to these rules needs a full restart, because the supervisor loads them once.
- Must stay true: nothing else in `src/` calls `checkSandbox`. `test/sandbox-decide.test.ts` checks this.
- Must stay true: `decide.ts` imports only what `session.ts` already loads.
- Must stay true: doctor's line tries `srt` once for all its roles, and never when the user took them all out.
