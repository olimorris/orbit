---
date: 2026-12-29
topics: ["agents", "permissions", "config"]
paths: ["src/agents/**", "src/guard/**", "src/sandbox/**", "src/acp/session.ts", "src/acp/capability.ts", "src/config/sandbox-settings.ts", "src/runtime.ts", "src/commands/doctor.ts"]
amends: [69, 70, 73]
amended_by: [75, 76, 81]
---

# Run every agent that only reads inside the sandbox

## Status

Changes part of three decisions. The rest of each stands:

- [0069](0069-run-reviewers-inside-the-sandbox-where-its-installed.md): more roles than a reviewer are sandboxed, and those roles can reach more than their agent's own sites.
- [0070](0070-ship-the-sandbox-with-orbit-on-by-default.md): `reposWithoutSandbox` covers these roles too, and so do the check, doctor's line and the chat's warning.
- [0073](0073-move-to-one-sandbox-for-every-agent-in-place-of-each-agents.md): it left open whether these roles keep web pages and GitHub issues. They do. The four roles are now in the sandbox on macOS.

Changed in part by [0075](0075-run-workers-and-orbits-checks-inside-the-sandbox.md): workers and the checks Orbit runs for a task are sandboxed too, with a setting of their own. Where the text below says workers aren't, that decision replaces it.

Changed in part by [0076](0076-let-sandboxed-agents-read-github-but-not-change-it.md): a script in these roles can still read GitHub, but can't change anything there. Where the text below says it can use the user's GitHub login, 0076 replaces it.

Changed in part by [0081](0081-run-the-orchestrator-inside-the-sandbox.md): the orchestrator is sandboxed too, and `allowedSitesForSpecReportAndHelperAgents` is now `allowedSitesForAllButWorkersAndReviewers`, which covers it. Where the text below says otherwise, 0081 replaces it.

## Context

Spec, research, design and helper agents change nothing, as reviewers do. But only their agent's own lock held them, and a script they set off runs where that lock never looks.

These roles look things up. Under the policy reviewers have, [a live run](../findings.md#the-sandbox-runtime-around-spec-research-design-and-helper-agents-t380-29-dec-2026) showed they lose web pages and GitHub issues, and keep only web search. The user chose to let them reach what they could before, and to let the config limit it.

## Decision

**On macOS, every Claude session that only reads starts inside `srt`, apart from the orchestrator's.** That's the roles `spec`, `research`, `design`, `helper` and `review`, and `report` in `orbit run`. Any agent whose guard has `sandbox` data gets the same in the roles it can have. Its own lock stays on. Workers and the orchestrator aren't sandboxed yet, and Codex keeps its own sandbox mode.

**The rules from 0069 and 0070 hold for all of them.** When the sandbox can't run, the lock holds the agent alone, and the log, the chat and doctor say so. A failure inside a working sandbox is never tried again outside it.

**They can write only to their temp folder and where the session is saved.** A spec agent works in the repo itself and is resumed after a restart, so its session is saved. A helper's and one from `orbit run` aren't.

**A new session can't change a transcript that's already there.** A repo's folder also holds the user's own chats, often hundreds, and one rule each makes a policy macOS refuses. So eight names share one pattern. With too many even for that, about 1,000, the session isn't saved.

**Spec, research, design and helper agents reach any site by default.** `allowedSitesForSpecReportAndHelperAgents` in the personal config limits them to a list, besides their agent's own sites. A value that can't be read allows none of the others. Reviewers never get either: they read code nobody has checked, so they keep their agent's own sites.

**"Any site" never means this machine.** `localhost`, and each address this machine has, is refused however it's written.

**"Any site" is a callback, loaded with `node --import` before `srt`'s own `cli.js`.** `srt`'s policy file refuses a bare `*`, and its command line has no option for the callback in its API. The file is `src/sandbox/any-site.mjs`. Everything else about how a session starts stays `srt`'s own code.

- The check runs `srt` with the callback when the session will.
- The callback only ever adds sites, so losing it opens nothing. If it can't load, the session starts in the sandbox with its agent's own sites, and doctor and the chat warn.

**The same file stops `srt` cutting pages short.** When a site closes the connection after a page, `srt`'s proxy throws away what it hasn't passed on. Claude's fetches of GitHub issues failed on it more often than not. The file sends the rest first, with a function `srt` already has. It's loaded only where any site is allowed, so with a list some pages can still fail.

**`enableWeakerNetworkIsolation` is on only when any site is allowed.** `gh` can't check a certificate without it. `srt`'s docs say it opens a way to send data out, which adds nothing where every site is open. With a list it would be a way round the list, so it's off and `gh` doesn't work.

## Alternatives rejected

- **A launcher of Orbit's own that calls `srt`'s API.** It would have to copy how `cli.js` reads and refuses a settings file, quotes the command, handles a signal before and after the start, passes on exit codes and cleans up. A mistake in that copy could drop a rule. Orbit pins `srt`'s exact version, so the small patch can't break without a change to Orbit.
- **A callback that says yes to everything**, as in `srt`'s README. `srt` checks where a site's name leads, but not `localhost` or a bare address. A live run reached a server on this machine through `srt`'s proxy.
- **Orbit fetches pages and issues for the agent, through tools.** It keeps scripts off the web. It costs new tools, and an agent could still put what it has read in an address it asks for. The user chose the simpler way.
- **Search only**, unless the user lists sites. Research would be worse by default than it was.
- **Leave research and helpers outside.** Their scripts could still change the user's files.
- **Allow every site but keep `gh` broken.** Issues in a private repo have no other way in.
- **Read the site list from the repo's files too.** It only limits, but a repo could then stop your agents working.

## Consequences

- Easier: nothing a spec, research, design or helper agent sets off can change the repo or the user's files.
- **Still open: a script one of these agents sets off can send what it can read to any site, and use the user's GitHub login if it can read it.** That's so without the sandbox too. The list of sites closes most of it.
- Still open: these roles reach other machines on the network, as before.
- Harder: a spec agent or helper can't read anything in `.orbit/`, so a helper can't look into Orbit's own log.
- Harder: a new session's random name can match a pattern that holds the old ones, about once in 2,000 with 900 saved. It then isn't saved, and a restart begins a fresh one.
- The user's own chats that start after a spec session does aren't held against it.
- Before a new `srt` version ships, see whether it still cuts pages short. A test fails when it doesn't, and then that fix can go. Also check that an unlisted site opens, that `gh` works, and that `localhost`, `127.0.0.1` and this machine's own address are refused through the proxy.
- Before Claude's command reader goes (0073), something else has to stop a script using the user's GitHub login in these roles, since GitHub is open to them.
- Must stay true: a reviewer never gets the callback or the list.
- The user means the sandbox to replace every agent's own lock in time. This adds the evidence for these roles on macOS. It doesn't remove a lock.
