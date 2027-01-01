---
date: 2026-12-30
topics: ["agents", "permissions"]
paths: ["src/guard/**", "src/sandbox/**", "src/acp/session.ts", "src/acp/capability.ts"]
amends: [74]
amended_by: [81]
---

# Let sandboxed agents read GitHub but not change it

## Status

Changes part of [0074](0074-run-every-agent-that-only-reads-inside-the-sandbox.md): spec, research, design and helper agents still reach any site, but nothing they start can change anything on GitHub. When that can't be made sure of, GitHub is shut to them. The rest of 0074 stands.

It settles the open point in [0073](0073-move-to-one-sandbox-for-every-agent-in-place-of-each-agents.md) about a script using the user's GitHub login, for the sessions that are sandboxed today. It removes no agent's lock.

Changed in part by [0081](0081-run-the-orchestrator-inside-the-sandbox.md): the orchestrator gets the same GitHub rules, and can't read `~/.ssh` either.

## Context

0074 let these roles reach any site, because they read web pages and issues. It left one thing open: a script one of them sets off could comment, push or merge with the user's GitHub login. The command reader looks at the command line, not at what a script does.

`srt` can refuse a request by its method and path, when its proxy opens HTTPS to look. It gets the certificate it needs for that into the sandbox by itself.

## Decision

**A sandboxed session that can reach GitHub can read it and change nothing there.** The proxy refuses the request, so it makes no difference which program sent it, which agent started that, or whose login it has. The rule is in `src/sandbox/github.ts`, and says nothing about agents.

**It applies wherever GitHub is within reach:** any site is allowed, or a site in the agent's own list or the user's is GitHub's. That includes an added reviewer whose `allowedSites` names it. A session that can't reach GitHub keeps the policy it had. Workers and checks ([0075](0075-run-workers-and-orbits-checks-inside-the-sandbox.md)) are that today: none of their sites is GitHub's. A worker would get the rule if its agent's own sites named it.

**GitHub is** `github.com` and everything under it, `*.githubusercontent.com`, `ghcr.io`, and `/mcp` on `*.githubcopilot.com`. That last one is GitHub's own MCP server, whose tools comment and merge. The rest of that site is where Copilot's models are, so it's left alone.

**Anything but a plain GET or HEAD is a write.** A GET that carries a body or names another method counts as one. Two POSTs are let through:

- `git-upload-pack` on a repo, which is how git fetches.
- A GraphQL request that is purely a query. `gh` sends its reads this way.

**A GraphQL request has to be readable to get through.** `src/sandbox/github-query.mjs` reads the body and the document. GitHub reads them again afterwards, so anything two readers could take differently is refused: a key given twice, an unknown key, a form, a packed body, another charset, a block string, or more than 256 KB. `srt` takes this callback only through its API, so `github-writes.mjs` adds it with `node --import`, as `any-site.mjs` is.

**The proxy opens HTTPS for every site in such a session, the agent's own included.** What it can't see into, it refuses (`refuseOpaqueTunnels`). This matters more than it looks. Anyone can have a name that leads to GitHub's address, such as one under `nip.io`. Through a SOCKS connection to that name, [a live run](../findings.md#blocking-writes-to-github-from-inside-the-sandbox-t391-30-dec-2026) reached GitHub's API with every other rule here in place.

**That closes ssh too,** by name and by address, on every port. Port 22 and `ssh.github.com` are also denied by name. `~/.ssh`, and wherever its links lead, can't be read in the spec, research, design, helper and `report` roles.

**The check proves it before each session.** `srt` runs with the session's own setup, and an API write, a mutation and a push address must each come back with Orbit's refusal. All three are aimed at things that can't exist, with no login.

**When the block can't be put in place, GitHub is shut.** The session stays in the sandbox. One that would reach any site gets its agent's own sites alone, as when `any-site.mjs` can't load. One with a list keeps it, apart from GitHub. The session's log line, the chat's warning and doctor say why. It never leaves the sandbox for this.

**Where the sandbox is off or can't run at all, [0070](0070-ship-the-sandbox-with-orbit-on-by-default.md) still holds.** The agent has its own lock alone, and GitHub is open.

## Alternatives rejected

- **Shut GitHub in these roles.** They'd lose the issues and pull requests that a spec is often about.
- **Give the sandbox a stand-in token.** On a Mac the real one stays in the keychain, which can't be hidden from it. The proxy would also add the real token to writes.
- **A read-only token.** The user has to make one for each owner and renew it, and the main login is still there.
- **Orbit fetches issues for the agent.** 0074 rejected it, and it still leaves the login within a script's reach.
- **Leave the agent's own sites out of HTTPS opening** (`excludeDomains`). `srt` then can't tell them from a connection that hides something, so `refuseOpaqueTunnels` would refuse them. Claude works with its own site opened.
- **Refuse every bare IP address.** It would leave the names that lead to GitHub. Refusing what can't be seen covers both, and pages on an address still open.
- **Look for the word "mutation".** It blocks a query that only searches for it, and an escaped key hides a real one.

## Consequences

- Easier: a script in these roles can't push, merge, comment or call a writing API on GitHub.
- **Still open: the login itself.** A hostile script can read the token from the macOS keychain and send it to another site, where it can be used as the user. Hiding the keychain's folder doesn't stop it.
- Still open: other code hosts, npm, and GitHub Enterprise on its own domain.
- Still open: a relay on another site that passes a request on. It needs the token sent to it, so it's the first point again.
- Still open: with `allowLocalPorts`, a proxy of the user's own that listens on this machine.
- Still open: a GitHub address an added agent's list gives as a bare number. The list is read by name.
- Harder: only web requests get out. ssh to any site, a database or a mail server is refused, and so is a program that insists on a site's own certificate, or has one of its own to show.
- Harder: some reads go too. Git LFS files, a clone of a gist and GitHub's MCP server all read with a POST.
- Harder: a session start takes about 0.2 seconds longer.
- `gh` still doesn't work once the user sets a list of sites. That's its certificate check, as before.
- **When `srt`'s version changes,** run the live test again and check that:
  - a REST write, a mutation, a push address and an upload are refused, with a login and without
  - `gh issue view`, `gh pr view`, a `gh api` read, a fetch and an issue page work
  - a SOCKS connection to a name that leads to GitHub's address is refused, and ssh to its bare address on port 443
  - Claude signs in and hands in with HTTPS opened by the proxy
  - `ruleCallbacks`, `denyWrite`, `refuseOpaqueTunnels` and `requireHostMatch` still mean what they do here
- Must stay true: the rule never tests which agent it has, and GitHub is never left out of HTTPS opening.
