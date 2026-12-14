# Rename Ratchet to Orbit

## Status

Accepted, 2026-12-14.

## Context

The Orbit view, with the lifecycle drawn as rings around the repo ([ADR 0026](0026-bring-the-lifecycle-back-as-the-orbit.md), [ADR 0027](0027-make-the-orbit-a-full-window-tab.md)), is the product's main selling point. It's what people see and remember. The product was still called Ratchet, so the name said less than the screen did.

## Decision

The product takes its name from the Orbit view. It's called Orbit everywhere: the header, help, errors, prompts and docs.

The Orbit view keeps its name, so the third tab still reads "Orbit", and `src/tui/orbit.*` keeps its file names. Docs say "the Orbit view" where "Orbit" alone could mean the product.

What moved:

- **Bin and package.** `bin/ratchet` is `bin/orbit`. The package, its `bin` entry, `bun.lock` and the release-please package name are `orbit`. The named bun copy is `node_modules/.cache/orbit/orbit`.
- **MCP tools.** The server is `orbit`, so agents see `mcp__orbit__*`. Every prompt, hook and allow-list follows.
- **Env vars.** `RATCHET_*` is `ORBIT_*`. The internal ones (`_SUPERVISOR`, `_SUPERVISOR_PID`, `_SUPERVISED`, `_RESTARTS`) switch outright. The event variables set for user commands ([ADR 0018](0018-run-your-commands-on-ratchets-events.md)) are set under both names for one release, with equal values. The `RATCHET_*` names go in a later release.
- **State and config folders.** `.ratchet/` is `.orbit/`, and `~/.config/ratchet/` is `~/.config/orbit/`. This includes the socket (`orbit.sock`), the supervisor's temp folder (`/tmp/orbit-`) and `.gitignore`.
- **Branches.** Task branches are `orbit/t<n>-...`, and the screenshots branch is `orbit/shots`.
- **Scaffold dir.** The default test repo is `.../orbit-test`.

### Migration

On start, for the repo folder and the config folder alike:

- Only the old folder exists: Orbit renames it to the new name and writes one line to `.orbit/state/log.jsonl`.
- Both exist: Orbit stops before doing anything else. The error names both folders and says to merge or remove one.
- Only the new folder exists, or neither: nothing happens.
- `orbit doctor` has a line for each folder. It passes when only the new one exists or neither does, and fails, naming the fix, when both exist.

A supervisor still running under the old name is never adopted. Orbit never connects to `.ratchet/state/ratchet.sock`, `serve.json` or `RATCHET_SUPERVISOR`. If `.ratchet/state/` names a live process, Orbit moves nothing and stops with an error that says to stop the running Ratchet first. The old process can then shut down cleanly.

All of this lives in `src/migrate.ts`, so the places that still say "ratchet" are easy to see.

## Consequences

- An existing repo and user keep their state and config, with no step by hand.
- This replaces the earlier "no backward compatibility for renames" rule for the product's own folders. That rule still covers settings keys.
- Task branches already open under `ratchet/` are not renamed. `orbit reset` only removes `orbit/t*` branches, so old ones go by hand.
- ADRs 0001 to 0028 and `docs/findings.md` keep the old name, as a record of what was true then.
- Commands that read `RATCHET_*` event variables keep working for one release.
