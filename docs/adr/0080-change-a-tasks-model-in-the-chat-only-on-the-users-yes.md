---
date: 2026-12-30
topics: ["agents", "permissions", "orchestrator"]
paths: ["src/tasks/engine.ts", "src/tasks/queue.ts", "src/tasks/model-pick.ts", "src/tasks/worker-seat.ts", "src/mcp/server.ts", "src/guard/commands.ts", "src/orchestrator/messages.ts"]
---

# Change a task's model in the chat only on the user's yes

## Context

The user says "run this with Sonnet" in the chat. The orchestrator had no way to pass that on. The user had to open the task's thread and use `/model`, and for a new task the worker could already be running.

A model's own choice of model is a different thing. It changes what the work costs and how good it is, and a model can't be trusted to say the user asked for it. So a tool that sets a task's model needs the user's own answer.

That answer can come from `orbit say` in a shell. The orchestrator and the workers have a shell too.

## Decision

**The orchestrator proposes, the user answers and Orbit's code applies it.** There are two ways in: `propose_model` for an open task, and `modelPick` on `create_task` for a new one. Both open one plan question that names the task, the worker or reviewer, what it would run now and the new pick. This follows `update_config` ([0034](0034-let-the-orchestrator-change-config-after-you-confirm.md)).

**Only the user's yes applies a pick, at every autonomy level.** `hands-off` doesn't skip the question. A yes goes through the same code as `/model` in a thread. Any other answer, a dismissal or `close_question` leaves the model as it was. No MCP tool says yes.

**A pick that can't be made is refused before the user is asked.** The checks are the picker's. On `create_task`, a refusal creates no task.

**The worker or reviewer asked about waits.** It starts no new session until the question is settled, so its first session after a yes runs the pick. A running session carries on, as do the task's other stages and reviewers. A task that only waits for this takes no worker place.

**The question, the pick and the wait are in plain files.** They survive a reload and a restart. A yes given while Orbit restarts is saved, and applied when it's back.

**No agent runs `orbit say`.** The command guard refuses it for every role, whatever it says, also behind `bash -c`, `env` and the other wrappers it looks through. The one exception is a test repo in the session's own temp folder, because live tests need it. This also stops an agent answering an `update_config` or `write_files` question.

## Alternatives rejected

- **Apply the pick at once, since the user asked for it.** Orbit has only the orchestrator's word for that. It could be wrong, or misled by something it read.
- **Skip the question at `hands-off`.** Autonomy sets what the orchestrator may decide. This is the user's own instruction, so there's nothing to delegate.
- **Let the work start on the usual model, and switch on a yes.** The first turn often does most of the work, and it would be paid for twice.
- **Hold the whole task.** Its other stages and reviewers don't depend on the answer.
- **Refuse `orbit say` only when it answers a question.** The guard sees the command line. It can't tell which question is open, or what a variable holds.

## Consequences

- Easier: the user names a model where they're already talking, before any work starts.
- Harder: a question left open holds that worker or reviewer for as long as it's open. The task's status note says so.
- Harder: an agent can no longer drive an Orbit with `orbit say`, except in a test repo in its own temp folder.
- One plan question is open at a time, so two picks take two questions.

**Still open:**

- **The guard reads the command line.** A script that runs `orbit say`, or one that talks to Orbit's socket itself, gets past it. Inside the sandbox, a worker's script can't open `.orbit/`, so it can't reach that socket. An agent outside the sandbox has only the guard.
- **Whether the user named the model.** The prompt and the tool descriptions tell the orchestrator never to pick one itself. Code can't check that, but the user sees the question.
