---
date: 2026-12-06
topics: ["lifecycle", "agents"]
paths: ["src/tasks/results/stage-tools.ts", "src/mcp/server.ts", "src/commands/run.ts", "src/helpers/helpers.ts", "prompts/**"]
amended_by: [19, 22, 23, 66]
---
# Stage agents submit through tools

## Context

Stage agents (the spec agent, research, design, the worker, reviewers) used to hand off by what they said. Orbit took the spec as the whole reply, saved research and design from the reply, and pulled a reviewer's verdict out of the last json block. That broke in quiet ways: a preamble or code fence in a spec, a reviewer on a missing model that answered in prose, a verdict block with the wrong keys. Each needed its own parsing and its own guess at what went wrong.

Every session already has an MCP link to Orbit's server for the knowledge tools, and Claude Code and Codex both call MCP tools. A tool has a schema, so a bad call can be refused with the reason while the agent is still there to fix it.

## Decision

- A stage agent finishes only by calling its stage's tool: `submit_spec`, `submit_research`, `submit_design`, `submit_build` or `submit_verdict`. `report_blocked` is the other way out for any of them. Orbit reads no reply as a result.
- Orbit validates each call against a schema (zod) and returns the reason as a tool error, so the agent can call again in the same turn. `submit_spec` also needs every heading in the spec template and a backticked owned path.
- Each session gets its own MCP URL, `/stage/<token>`. The unguessable token maps to its task, role and session, so a call is always tied to the right task, and a session sees only its own tool, `report_blocked` and the knowledge tools. The token stops working when the session closes. The orchestrator keeps its own tools at its own URL. (Since [0066](0066-give-the-orchestrators-tools-a-link-only-its-session-has.md), that URL has a token too.)
- A turn that ends without the call gets one reminder in the same session. If that fails too, the task blocks with a note naming the tool. A reviewer in that state has failed its review: Orbit retries it once, then blocks the task, as before.
- Orbit still saves each result as a file (`spec.md`, `research.md`, `design.md`, `build.md`, `review.json`), so the summary and the threads work as they did.

## Consequences

- Easier: no text parsing. A result is exactly what passed its schema, and a spec without owned paths can't reach the user.
- Easier: a refused call is fixed in the turn that made it, which costs less than a retry from scratch.
- Easier: `report_blocked` gives an agent a clear way to say it can't go on, such as a worker that needs a file it doesn't own.
- Harder: every agent that can be a stage agent must call MCP tools. A read-only session has to be allowed to call Orbit's own tools, which `decidePermission` now does by tool title. That title shape is unverified against a live Codex.
- Harder: an agent that talks instead of calling the tool costs one extra prompt, and then blocks the task.
- Harder: the engine holds a registry of open stage sessions, and the MCP server has to be running before any stage starts.
