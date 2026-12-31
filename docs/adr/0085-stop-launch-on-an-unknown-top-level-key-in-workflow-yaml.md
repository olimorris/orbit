---
date: 2026-12-31
topics: ["config"]
paths: ["src/config/workflow-reading.ts", "src/config/problems.ts"]
amends: [63]
---

# Stop launch on an unknown top-level key in workflow.yaml

## Status

Changes one part of [0063](0063-never-read-a-settings-old-name-and-always-say-the-new-one.md): the rule that an old name stops launch wherever an unknown key does. `shared:` still only warns. The rest of it stands.

## Context

`stagess:` in `.orbit/workflow.yaml` was ignored in silence. Orbit then ran with its default agents, checks and merge policy, and the user thought it had theirs.

The file was also read twice, once for its values and once for its problems. A wrong shape could pass the check and then stop the load. Orbit reloads by itself after a yes to a config change ([0079](0079-reload-by-itself-after-a-confirmed-config-change.md)), so one yes could leave Orbit unable to start.

## Decision

**Any top-level key Orbit doesn't know in `workflow.yaml` stops launch.** The error names the key and lists the ones it takes. The user made this choice.

- **Two kinds of key keep their warning and don't stop launch:** an old name in `src/config/renamed.ts`, and `addedAgents:`, which Orbit reads only from the personal config.
- **A key that only holds a YAML anchor is unknown too**, such as `x-shared:`.
- **It covers the top level only.** An unknown key under `stages:` is still ignored, and `config.json` doesn't change.

**A value that must be a list and isn't stops launch too:** `checks`, `reviewers`, `instructions.skills`, `instructions.rules.always` and `instructions.rules.never`, wherever the file holds them.

**One function reads the file.** `readWorkflow` in `src/config/workflow-reading.ts` gives its values, its problems and where each value came from. Starting, `orbit doctor`, `orbit config` and `update_config` all use it, so `update_config` refuses what a start would.

## Alternatives rejected

- **Warn about an unknown key and carry on.** The key can hold the merge policy or the checks, and Orbit won't guess at those.
- **Accept keys that start with `x-`.** Nobody has asked for it, and it can be added later without breaking a file.
- **Keep two readers and test that they agree.** Each new field would need the same rule written twice.

## Consequences

- Easier: a typo at the top of the file is found at once, and a yes to `update_config` can't write a `workflow.yaml` that stops the next start.
- Harder: a file that loaded before can stop launch after an update. One with `done.checks` as text has to make it a list.
- Must stay true: a new top-level key is added to the list in `workflow-reading.ts`, unless it comes from the `SETTINGS` table, which the list reads.
