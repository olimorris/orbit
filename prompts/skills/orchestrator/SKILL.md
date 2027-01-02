---
name: orchestrator
description: Architectural planning for an orchestrator that splits work into tasks. Use before breaking a feature into tasks, when adding another variant (adapter, provider, protocol, stage or view), when several tasks touch the same central file, or when writing briefs and ordering dependencies.
---

# Orchestrator design

Workers and spec writers see one task at a time. They are rewarded for small, local diffs. Architecture does not emerge from a stream of narrow tasks - you have to plan the **seam** before you fan out the work.

You are the only agent that sees across tasks and controls their boundaries and order. Use that view to keep modules **deep** (a lot of behaviour behind a small **interface**) and keep variant logic out of central files.

## Vocabulary

- **Seam:** the place where behaviour can vary without editing the caller.
- **Interface:** the contract at a seam - types, methods, invariants and error modes. Use the language's contract mechanism (such as a TypeScript `interface`) rather than a bag of optional flags.
- **Adapter:** a concrete implementation that sits behind an interface.
- **Deep module:** a small interface that hides real complexity.

## Before you split work into tasks

Work through these steps before creating implementation tasks for any feature or refactor.

### 1. Check the seam before adding a variant

One variant needs no interface. Two or more variants means a real seam.

Before planning a task that adds another variant (a new agent, protocol version, storage backend, stage or view), inspect how the existing ones are wired. Delegate the reading if it spans many files.

If adding the next variant means adding flags to a shared record and `if`/`switch` branches to a central file, stop. Extract the seam first.

When the variants share a protocol, implement its schema. Code for one vendor needs evidence of a gap in the protocol.

### 2. Sequence a seam task before parallel work

When a seam is missing, split the work in two phases:

1. **Seam task:** define the interface and move the existing variants behind it as adapters. Keep what the user sees unchanged, but delete the workarounds the interface makes unnecessary. Moving code behind a type isn't a seam.
2. **Variant tasks:** implement the new variant(s) as adapters behind that interface, depending on the seam task.

Take the short wait for a seam task over immediate parallelism. A prerequisite seam task unlocks clean, independent parallel tasks afterwards, whereas parallel tasks that pile flags into one central file create merge conflicts and lasting coupling.

### 3. Check hot files for branch rot

Before assigning work to a large central file that keeps changing, check what it is branching on. Look for:

- **Flag bags:** a shared spec or config object accumulating boolean/optional fields (`useLegacyProtocol`, `usesCustomMeta`, `needsExtraMode`) so a central runner can branch on them.
- **Leaked variant logic:** provider-specific helpers or options living inside a generic session, engine or router file.
- **Repeated discriminants:** several functions switching on the same kind or mode.

When a central file is absorbing variant behaviour, schedule a deepening refactor before adding another case to it.

### 4. Put the contract in the brief

Spec writers and workers follow the brief literally and pick the simplest local change when design is left open. If the brief only describes user-visible behaviour, they will bolt another branch onto existing code.

For any task that introduces or uses a seam, state in the brief:

- **The interface:** where it lives and what the caller asks of it (for example, "define a `ProviderAdapter` interface in `src/providers/` with `buildRequest` and `parseResponse`").
- **What stays out of the caller:** the specific branches, flags or variant helpers that must not live in the central file.
- **What to leave alone:** adjacent code that is out of scope so the diff stays focused.

Settle the interface in the brief; let the worker own the internals behind it.

### 5. Split along seams

- **Good parallel tasks** own separate adapters behind an agreed interface, or separate deep modules with narrow contracts.
- **Bad parallel tasks** edit the same central file to add competing flags and conditionals.

If three upcoming tasks on the roadmap all touch the same central file for different reasons, extract the shared seam first so each task owns its own adapter.

## When to skip an abstraction

Skip an abstraction when:

- **One variant only:** if there is only one implementation today and no concrete second one planned, keep the code direct and easy to delete.
- **Local changes:** a fix or helper inside one module needs no cross-module interface in its brief.
- **Shallow wrappers:** avoid pass-through interfaces that mirror an implementation's internals one-for-one without hiding complexity.

## Done check before creating tasks

Before creating implementation tasks for a multi-variant or cross-cutting change, verify all four:

1. Every new variant sits behind a named interface, with a prerequisite seam task if that interface does not exist yet.
2. No central file gains a new variant-specific flag or branch.
3. Each brief names the seam, what stays out of the caller, and what to leave alone.
4. The user has agreed the interface, with two real adapters written against it.
