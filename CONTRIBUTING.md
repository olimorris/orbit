# Contributing

Pull requests from outside are welcome.

- **A small fix**, such as a bug or a typo: open a PR straight away.
- **Anything bigger**, such as a new feature or a change in how Orbit behaves: [open an issue](https://github.com/olimorris/orbit/issues/new) first, so we can agree on it before you build it.

## Report a security problem

Don't open a public issue. [Report it privately on GitHub](https://github.com/olimorris/orbit/security/advisories/new) instead. The same form is on the repo's **Security** tab, under **Report a vulnerability**.

## Make the change

1. Fork the repo and create a branch from `main`.
2. Run `bun install`. [Development](docs/development.md) says how to run your copy, test it and make a repo to try it in.
3. Read [AGENTS.md](AGENTS.md). Its rules on code, docs and decisions apply to people as well as agents.
4. If you change what a user does or sees, change the [guide](docs/guide/getting-started.md#all-the-guides) that covers it in the same PR.

To add an agent, follow [Adding an agent](docs/adding-an-agent.md).

## Run the checks

CI runs these on every PR. Run them before you open one:

```sh
python3 docs/adr/adr.py check
bun run format:check
bun run typecheck
bun run test
```

In an Orbit task, don't run every test. Run the tests that cover the code you changed, by name, then `bun run test:changed` and the typecheck. GitHub runs the rest before merge.

If you changed the guides or the docs site, run `bun run docs:build` too. CI doesn't.

## Open the PR

Fill in the [PR template](.github/pull_request_template.md). It asks how you know the change works, and how you used AI.

Start the title with its type, then say what changes:

- `feat: ...` for something new
- `fix: ...` for a bug
- `docs: ...` for docs alone
- `chore: ...` for the rest

The title matters because PRs are squash merged. It becomes the commit on `main`, and Release Please reads those commits to pick the next version and write the changelog. Add a `!` for a breaking change, such as `feat!: ...`.

## If you use Orbit on this repo

Orbit tells its orchestrator, spec agents, workers and reviewers to read this file on every task. Where it clashes with Orbit's own rules, Orbit's rules win. So a worker doesn't commit or open the PR: Orbit does.
