import { $ } from "bun";
import { cpSync, existsSync, readFileSync, readdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { Exec } from "../src/commands/doctor.ts";
import { githubOrigin } from "./fixtures/origin.ts";
import { tempDir } from "./temp.ts";

/** For doctor: gh and claude answer from here, so it never reaches GitHub or Anthropic. Git runs for real. */
export const offline: Exec = async (cmd, cwd) => {
  if (cmd[0] === "git") {
    const r = await $`${cmd}`.cwd(cwd).quiet().nothrow();
    return { ok: r.exitCode === 0, out: r.stdout.toString().trim() };
  }
  if (cmd[0] === "claude") return { ok: true, out: JSON.stringify({ loggedIn: true, authMethod: "test" }) };
  return { ok: false, out: "" };
};

/** Made once for each test file, then copied. */
const seeds = new Map<string, Promise<string[]>>();

/**
 * Fills empty folders with copies of the ones `make` fills, which it does once for each name in a test file. A copy is
 * far quicker than the git commands behind it. A repo's config may name another of the folders, as its origin does, so
 * those paths are put right.
 */
export async function fromSeed(
  name: string,
  dirs: string[],
  make: (...seeds: string[]) => Promise<unknown>,
): Promise<void> {
  for (const dir of dirs)
    if (readdirSync(dir).length) throw new Error(`${dir} isn't empty, so a repo can't be copied into it.`);
  let made = seeds.get(name);
  if (!made) {
    seeds.set(
      name,
      (made = (async () => {
        const at = dirs.map(() => tempDir("orbit-seed-"));
        await make(...at);
        return at;
      })()),
    );
  }
  const from = await made;
  for (const [i, dir] of dirs.entries()) {
    // Git's sample hooks are most of a new repo's files, and nothing runs them.
    cpSync(from[i]!, dir, { recursive: true, filter: (f) => !f.endsWith(".sample") });
    for (const config of [join(dir, ".git/config"), join(dir, "config")]) {
      if (existsSync(config))
        writeFileSync(
          config,
          from.reduce((text, seed, n) => text.replaceAll(seed, dirs[n]!), readFileSync(config, "utf8")),
        );
    }
  }
}

const makeRepo = (dir: string) =>
  $`git init -q -b main && git config user.email t@t && git config user.name t && echo hi > README.md && git add . && git commit -qm init`
    .cwd(dir)
    .quiet();
// A push to a repo starts git's maintenance there, which outlives the push. Its lock file could go while a seed is copied.
// quickGit can't stop it, as git drops GIT_CONFIG_COUNT for the receiving side.
const makeBare = (dir: string) => $`git init -q --bare -b main && git config receive.autogc false`.cwd(dir).quiet();

/** Makes an empty folder a repo on main with a user and one commit, "init", of a README.md that says hi. */
export const initRepo = (dir: string) => fromSeed("repo", [dir], makeRepo);

/** Makes an empty folder a bare repo on main, for a repo's origin. */
export const initBare = (dir: string) => fromSeed("bare", [dir], makeBare);

/** initRepo with an initBare origin that passes for GitHub and has main. track: main tracks it, as after a push with -u. */
export const initWithOrigin = (dir: string, origin: string, o: { track?: boolean } = {}) =>
  fromSeed(o.track ? "tracking" : "origin", [dir, origin], async (repo, bare) => {
    await makeBare(bare!);
    await makeRepo(repo!);
    await githubOrigin(repo!, bare!);
    await $`git push -q ${o.track ? ["-u"] : []} origin main`.cwd(repo!).quiet();
  });

/**
 * For every test, from the preload: git starts no maintenance process after a commit or a fetch, syncs nothing to disk
 * and skips your own global gitignore, which may hold .orbit/. The repos are thrown away. Set through the environment, so
 * no git call is added and what a test starts gets it too.
 */
export function quickGit(env: Record<string, string | undefined> = process.env) {
  const config = {
    "maintenance.auto": "false",
    "gc.auto": "0",
    "core.fsync": "none",
    "core.excludesFile": "/dev/null",
  };
  let n = Number(env.GIT_CONFIG_COUNT ?? 0);
  // A test worker runs the preload once for each file, in one environment.
  if (Array.from({ length: n }, (_, i) => env[`GIT_CONFIG_KEY_${i}`]).includes("core.fsync")) return;
  for (const [key, value] of Object.entries(config)) {
    env[`GIT_CONFIG_KEY_${n}`] = key;
    env[`GIT_CONFIG_VALUE_${n++}`] = value;
  }
  env.GIT_CONFIG_COUNT = String(n);
}
