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
bun run test           # every test, with the test files in parallel
bun run test:changed   # only the test files your branch adds or changes
bun run typecheck      # tsc, with no output files
bun run format         # lays out the code with Biome
bun run format:check   # fails when a file isn't laid out that way, and changes nothing
```

To run one test file, use `bun test test/<name>.test.ts`.

To make `git blame` skip the commit that formatted all the code, as GitHub does, run this once in your clone:

```sh
git config blame.ignoreRevsFile .git-blame-ignore-revs
```

Outside an Orbit task, run everything before you open a PR.

In an Orbit task, run the tests that cover the code you changed, by name. Then run `bun run test:changed` and the typecheck. GitHub runs the rest before merge.

- `test:changed` compares the files on disk with the commit your branch left `main` at, so work you haven't committed counts. It doesn't work out which tests cover a change.
- In a task's worktree, under `.orbit/state/worktrees/`, a run that names no test file stops at once and says what to run instead.
- If a task's spec asks for a full run, turn the stop off: `ORBIT_ALLOW_FULL_TEST_RUN=1 bun run test`.

Make a temp folder in a test with `tempDir` from `test/temp.ts`, which deletes it when the file ends. A run fails if its tests leave a folder behind, and names it.

CI runs four kinds of job on each PR (`.github/workflows/ci.yml`):

- `static` runs the format check, the typecheck and `python3 docs/adr/adr.py check`.
- `test` runs as 4 jobs side by side, each with its own share of the test files (`--shard=<n>/4`). If one fails, the others still finish.
- `sandbox` runs `test/sandbox-shots.test.ts` on a Mac. It's the only test file that starts the real sandbox. In the `test` jobs, which run on Ubuntu, its tests skip unless the sandbox works there. CI doesn't set that up. This job sets `ORBIT_REQUIRE_SANDBOX=1`, which makes them fail instead of skip when the sandbox can't start.
- `check` runs last, and passes only if all the others did. The merge rules look for that name, so don't change it.

`test/timings.json` says how long each test file takes on GitHub, so CI can give the 4 jobs about the same amount of work. No test run changes it, and a test file that isn't in it still runs. Refresh it when one `test` job takes much longer than the others. This reads the times from the log of a CI run that passed:

```sh
gh run view <run> --log | bun -e '
const files = {}; let file;
for (const line of (await Bun.stdin.text()).split("\n")) {
  const name = line.match(/##\[group\](test\/\S+):/)?.[1];
  if (name) files[file = name] ??= 0;
  const took = line.match(/\(pass\).*\[([\d.]+)ms\]/)?.[1];
  if (took && file) files[file] += Number(took);
}
for (const f in files) files[f] = Math.round(files[f]);
await Bun.write("test/timings.json", JSON.stringify({ version: 1, files }, Object.keys(files).sort().concat("version", "files"), 2) + "\n");
'
```

Don't use `--update-timings` on a Mac for this. The same files take different times there, and the jobs come out less even.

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
- `bun run scaffold [fixture]` resets the existing test repo in `ORBIT_TEST_DIR` to a clean start.

Inside an Orbit task, run live tests in your own temp folder, never in `ORBIT_TEST_DIR`. Orbit accepts a local `origin` when both repos are in the task's own `$TMPDIR` (and the guard lets a worker run any git command, commit and push included, there), so `bun run scaffold --new $TMPDIR/t` with an absolute path is enough. Opening a PR still needs GitHub, so a live test there stops at the PR.

After touching `src/acp/`, or changing what agents are told or can call (prompts, skills, MCP tools), run a live test:

- Run it through Orbit over ACP (`orbit serve`, driven with `orbit say`, `status`, `decide`, `reply` and `wait`; see [Headless](guide/headless.md)). Calling an agent's own CLI doesn't count.
- Use Claude for every role, and Antigravity (`agy acp`) as a reviewer. Don't test on Codex.
- Read `.orbit/state/log.jsonl` in the test repo afterwards. It has every session, prompt, tool call, check and git command.
- Say plainly what you skipped.

## Test the sandbox live

`bun scripts/sandbox-live-test.ts` runs an orchestrator, a spec agent, a worker, a check and a reviewer through Orbit, all on Claude, in a throwaway repo. For each it says whether it ran inside the sandbox, whether it did its job and whether a write it shouldn't make landed. The last line is `PASS` or `FAIL`, and the exit code matches.

- It took 34 seconds on a Mac, and uses a little of your Claude quota.
- Claude Code can refuse to run a script that tries writes like these. So the test itself runs that script, in a second sandbox with each session's own policy.
- `--reviewer antigravity` has Antigravity review.
- `--worker antigravity` runs a different test, [below](#antigravity-as-a-worker).
- `KEEP_LOG=<file>` copies Orbit's log there when it fails. The log can hold what the agents read.

Run it on a real Linux machine after you upgrade `srt`.

### Antigravity as a worker

`bun scripts/sandbox-live-test.ts --worker antigravity` runs a real `agy acp` as a worker that only the sandbox holds, with its own hook and proof prompt off. Orbit lets Antigravity only review, so the script changes that in its own memory and starts the session without `orbit serve`.

- It prints an answer for starting and editing, refused writes, Orbit's tools, the shell, resume and permissions. A "no" is a result. The run ends in `FAIL` only when a question got no answer, a forbidden write landed or something was left behind.
- It needs `agy` installed and logged in. It takes about 80 seconds on a Mac, and uses a little of your Antigravity quota. It hasn't been run on Linux.
- Run it outside any other sandbox, Claude Code's Bash sandbox included. One sandbox can't start in another.
- It tries to make one new file with a random name in `~/.config/orbit`, and deletes it if it lands.
- It deletes its repo, its temp folder and the chats it saved. It stops only the processes it started, so an `agy` you have open keeps running.

The last results are in [findings](findings.md#antigravity-building-in-the-sandbox-t468-2-jan-2027).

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

Release PRs come from the `olimorris-bot` GitHub App, so CI runs on them without approval. The workflow needs the `RELEASE_APP_CLIENT_ID` repository variable and the `RELEASE_APP_PRIVATE_KEY` repository secret.

Until 1.0, a breaking change bumps the minor version, and a feature or a fix bumps the patch.

The setup is in `.github/workflows/release-please.yml` and `release-please-config.json`.

## Before you change something

- [AGENTS.md](../AGENTS.md) has the rules for working on Orbit, for people and agents.
- [Architecture](architecture.md) says how the parts talk to each other, and [where to look](architecture.md#where-to-look) in the code.
- [The ADRs](adr/) say why things are the way they are. `python3 docs/adr/adr.py find <paths>` lists the ones that cover the files you're changing.
