import { $ } from "bun";
import { realpathSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { defaultBranch, fetchBranch } from "./tasks/git.ts";

/** What the latest check found. A field is missing when that check is up to date or couldn't run. */
export type Behind = {
  /** Commits origin's default branch has that the running Orbit code doesn't. */
  orbit?: { count: number; branch: string };
  /** Commits origin/<default> has that the local default branch doesn't. */
  main?: { count: number; branch: string };
};

export const CHECK_EVERY_MS = 5 * 60 * 1000;

/** The directory holding Orbit's source: the repo containing src/cli.ts. */
export const sourceDir = () => fileURLToPath(new URL("..", import.meta.url));

const git = async (cwd: string, ...args: string[]) => {
  const r = await $`git ${args}`.cwd(cwd).quiet().nothrow();
  return r.exitCode === 0 ? r.text().trim() : undefined;
};

/** HEAD of the checkout holding Orbit's source, or undefined when it isn't one. */
export async function runningCommit(dir = sourceDir()): Promise<string | undefined> {
  const top = await git(dir, "rev-parse", "--show-toplevel");
  if (!top) return undefined;
  try {
    if (realpathSync(top) !== realpathSync(dir)) return undefined;
  } catch {
    return undefined;
  }
  return git(dir, "rev-parse", "HEAD");
}

/** Commits on origin/<branch> that `ours` lacks, or undefined when it can't be counted. */
export async function countBehind(cwd: string, ours: string, branch: string): Promise<number | undefined> {
  const n = await git(cwd, "rev-list", "--count", `${ours}..origin/${branch}`);
  const count = n === undefined ? NaN : Number(n);
  return Number.isInteger(count) ? count : undefined;
}

type Check = { cwd: string; running?: string; dir?: string };

/** Both checks, keeping a count of 0 for up to date, so it differs from unknown. */
async function inspect(opts: Check): Promise<Behind> {
  const one = async (repo: string, ours: (branch: string) => string) => {
    try {
      const branch = await defaultBranch(repo);
      if (!(await fetchBranch(repo, branch))) return;
      const count = await countBehind(repo, ours(branch), branch);
      if (count !== undefined) return { count, branch };
    } catch {
      /* unknown */
    }
  };
  const { running } = opts;
  return {
    orbit: running ? await one(opts.dir ?? sourceDir(), () => running) : undefined,
    main: await one(opts.cwd, (branch) => `refs/heads/${branch}`),
  };
}

/** Only what's behind. */
const onlyBehind = (r: Behind): Behind => ({
  ...(r.orbit?.count ? { orbit: r.orbit } : {}),
  ...(r.main?.count ? { main: r.main } : {}),
});

/** One check of both. Never throws: anything that fails leaves that field out. */
export const checkBehind = async (opts: Check): Promise<Behind> => onlyBehind(await inspect(opts));

const plural = (n: number) => `${n} commit${n === 1 ? "" : "s"}`;
export const orbitLine = (b: NonNullable<Behind["orbit"]>) =>
  `Running Orbit is ${plural(b.count)} behind origin/${b.branch}. /reload to run the new code.`;
export const mainLine = (b: NonNullable<Behind["main"]>) =>
  `Local ${b.branch} is ${plural(b.count)} behind origin/${b.branch}. Pull it.`;

/**
 * Checks now (in the background), then every 5 minutes. `notice` is called once when a check turns from not behind to
 * behind. A check that can't run doesn't count as a turn. `latest()` is the most recent result.
 */
export function watchBehind(opts: { cwd: string; notice: (text: string) => void; every?: number; dir?: string }) {
  let latest: Behind = {};
  let stopped = false;
  let busy = false;
  let ours: string | undefined;
  const told = { orbit: false, main: false };
  const lines = { orbit: orbitLine, main: mainLine };
  const check = async () => {
    if (busy || stopped) return;
    busy = true;
    try {
      const next = await inspect({ cwd: opts.cwd, running: ours, dir: opts.dir });
      if (stopped) return;
      latest = onlyBehind(next);
      for (const key of ["orbit", "main"] as const) {
        const found = next[key];
        if (!found) continue;
        if (found.count && !told[key]) opts.notice(lines[key](found));
        told[key] = found.count > 0;
      }
    } catch {
      /* unknown */
    } finally {
      busy = false;
    }
  };
  const start = async () => {
    // Held so a timer tick can't check before the running commit is known.
    busy = true;
    ours = await runningCommit(opts.dir).catch(() => undefined);
    busy = false;
    await check();
  };
  const ready = start();
  const timer = setInterval(() => void check(), opts.every ?? CHECK_EVERY_MS);
  timer.unref?.();
  return {
    latest: () => latest,
    /** Resolves when the first check is done. */
    ready,
    stop() {
      stopped = true;
      clearInterval(timer);
    },
  };
}
