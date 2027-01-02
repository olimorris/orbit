---
date: 2027-01-02
topics: ["agents", "config"]
paths: ["src/agents/**"]
amends: [67, 72, 91]
status: proposed
---

# Describe every agent as plain data

## Status

Agreed, and takes effect when Orbit switches to it. Until then the schema and the four shipped entries exist, and nothing reads them. The change that makes the switch deletes `status: proposed`.

At the switch it changes part of three decisions:

- [0067](0067-describe-every-agents-guard-in-one-shape.md): shared code reads an agent's entry, in place of a guard with functions.
- [0072](0072-let-any-acp-agent-review-inside-the-sandbox.md): an agent the user adds is written in the same shape as a shipped one.
- [0091](0091-keep-each-agents-entry-and-guard-in-one-file.md): an agent's file holds only its entry, with no guard or login check.

## Context

A shipped agent is a registry entry and a guard, and both can hold functions. An agent the user adds is a few config keys with other names, and can only review. So supporting an agent in full still means writing code for it.

[0073](0073-move-to-one-sandbox-for-every-agent-in-place-of-each-agents.md) replaces each agent's own lock with one sandbox, and says an agent becomes an entry of data. It doesn't fix the fields.

## Decision

**Every ACP agent, shipped or added by the user, is one entry of plain data in one shape.** The shape is the strict zod schema `agentEntry` in `src/agents/contract.ts`. It's both the type and the parser.

**An entry has no functions.** It reads the same after a trip through JSON, so a shipped entry could be pasted into a config.

**The parser refuses an unknown key and names it.** A misspelt key would otherwise do nothing, and the user wouldn't know.

**The parser fills in no defaults.** `agentFrom` adds the name, the label and the default tool call time. A parsed entry stays the same as the one written.

**Nothing only Claude uses is in the contract.** It has no skills, plugins or edit hook, no placeholders for Orbit to fill in, and no field that turns off an agent's own MCP servers.

**No field or shipped entry names an operating system, or a path that only one has.** What differs between systems stays in the sandbox's code ([0093](superseded/0093-put-what-differs-between-systems-in-the-sandbox-behind-one.md)).

**Each shipped agent has one file in `src/agents/entries/`,** and a line in `index.ts` there.

## Alternatives rejected

- **Keep fields that only Claude uses, marked as optional.** Shared code would still have a path for one agent, and every other agent's author would have to work out that the field isn't for them.
- **Let an entry hold functions for the hard cases.** A config file can't hold one, so shipped and added agents would stay different.
- **Put the defaults in the schema.** A parsed entry would then hold values its author never wrote.

## Consequences

- Easier: adding an agent takes data and no code.
- Easier: one parser checks the shipped agents and the user's.
- Harder: until the switch, each shipped agent is described twice. A change to its command, package, sites or login has to be made in both places.
- Harder: what Orbit does for Claude alone needs another way to work after the switch, or goes. That includes the MCP server timeout it sends in `_meta`, which the contract has no place for.
- Must stay true: a field is added only when it isn't for one agent alone.
