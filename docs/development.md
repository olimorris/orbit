# Development

How to run, test and release Orbit. [Contributing](../CONTRIBUTING.md) says how to send a change.

## Run from source

Clone the repo and link its `orbit` command:

```sh
git clone https://github.com/olimorris/orbit.git
cd orbit
bun install
ln -s "$PWD/bin/orbit" ~/.local/bin/orbit
```

`~/.local/bin` has to exist and be on your PATH. The link points into the clone, so keep the clone where it is.

There's no build step: `bin/orbit` runs the TypeScript in your clone, so the `orbit` command in any repo runs your changes.

- After a change, `/reload` runs the new code and keeps your agents working. A change to the supervisor needs `/restart`. See [Reload](guide/updating.md#reload).
- `orbit --demo` opens the TUI with sample tasks, and runs none of them.
- `bun run dev` runs `src/cli.ts` straight from the clone, without `bin/orbit`. Run that way, `/restart` asks you to start Orbit again yourself.

## Tests and types

```sh
bun run test        # every test, with the test files in parallel
bun run typecheck   # tsc, with no output files
```

To run one test file, use `bun test test/<name>.test.ts`. CI runs both commands on each PR, and `python3 docs/adr/adr.py check` too.

The tests use fake agents. A change to how Orbit talks to agents needs a live test as well.

## Make a test repo

To try Orbit with real agents, build a throwaway repo from your clone, then give it a private repo on GitHub:

```sh
bun run scaffold --new ~/orbit-test
cd ~/orbit-test
git remote remove origin
gh repo create orbit-test --private --source . --push
orbit
```

- `scaffold` makes a git repo at `~/orbit-test`, with a config and one commit. Its `origin` is a bare repo beside it, at `~/orbit-test.origin.git`. Neither path can exist already.
- The next two commands swap that local `origin` for one on GitHub. Without a GitHub `origin`, Orbit refuses to create a task. Tasks then open real PRs in your throwaway repo.
- Keep the path short. Orbit puts a unix socket in the repo, and socket paths have a length limit.
- Don't put it in `/tmp` to test a guard. Orbit's command guard lets some roles write anywhere there, so a write that should be blocked can pass.
- The config comes from `scripts/fixtures/full`, which uses Claude and Codex. Add `review` to the end of the `scaffold` command for one that forces a second round of review.

Inside an Orbit task, an agent can skip the GitHub repo. Orbit accepts a local `origin` when both repos are in the task's own temp folder, so `bun run scaffold --new $TMPDIR/t` is enough. Opening a PR still needs GitHub, so a live test there stops at the PR.

Afterwards, read `.orbit/state/log.jsonl` in the test repo. It has every session, prompt, tool call, check and git command. To drive Orbit with no TUI, see [Headless](guide/headless.md).

## The docs site

The guides are also a site, built with VitePress from `docs/index.md` and `docs/guide/`.

```sh
bun run docs:dev     # run it locally
bun run docs:build   # build it to docs/.vitepress/dist
```

`docs:build` fails on a dead link to a page. It doesn't check `#anchor` links.

## Releases

Version 0.1.0 went out this way, through npm's trusted publishing.

1. Each push to `main` runs [Release Please](https://github.com/googleapis/release-please). It keeps a release PR open with the next version and the changelog, both worked out from the commit titles.
2. Merging that PR tags a GitHub release.
3. A second job in the same workflow then publishes `@olimorris/orbit` to npm. npm lists this repo's workflow as a trusted publisher for the package, so the repo stores no npm token.

Until 1.0, a breaking change bumps the minor version, and a feature or a fix bumps the patch.

The setup is in `.github/workflows/release-please.yml` and `release-please-config.json`.

## Before you change something

- [AGENTS.md](../AGENTS.md) has the rules for working on Orbit, for people and agents.
- [Architecture](architecture.md) says how the parts talk to each other, and [where to look](architecture.md#where-to-look) in the code.
- [The ADRs](adr/) say why things are the way they are. `python3 docs/adr/adr.py find <paths>` lists the ones that cover the files you're changing.
