# Development

How to run Orbit from source, check a change and work on the docs site.

## Run from source

Follow the [install steps](guide/getting-started.md#install). There's no build step: `bin/orbit` runs the TypeScript in your clone, so the `orbit` command in any repo runs your changes.

- After a change, `/reload` runs the new code and keeps your agents working. A change to the supervisor needs `/restart`. See [Reload](guide/updating.md#reload).
- `orbit --demo` opens the TUI with sample tasks and starts no agents.
- `bun run dev` runs `src/cli.ts` straight from the clone, without `bin/orbit`. Run that way, `/restart` asks you to start Orbit again yourself.

## Tests and types

```sh
bun run test        # every test, with the test files in parallel
bun run typecheck   # tsc, with no output files
```

To run one test file, use `bun test test/<name>.test.ts`. CI runs both commands on each PR, and `python3 docs/adr/adr.py check` too.

## The docs site

The guides are also a site, built with VitePress from `docs/index.md` and `docs/guide/`.

```sh
bun run docs:dev     # run it locally
bun run docs:build   # build it to docs/.vitepress/dist
```

`docs:build` fails on a dead link.

## Before you change something

- [AGENTS.md](../AGENTS.md) has the rules for working on Orbit, for people and agents.
- [Architecture](architecture.md) says how the parts talk to each other.
- [The ADRs](adr/) say why things are the way they are.
