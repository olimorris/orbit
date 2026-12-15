import { existsSync, realpathSync } from "node:fs";
import { mkdir, symlink } from "node:fs/promises";
import { homedir, tmpdir } from "node:os";
import { dirname, isAbsolute, join, relative, resolve } from "node:path";

/** Orbit's own repo: the folder above scripts/fidelity. */
export const ROOT = resolve(import.meta.dir, "../..");
/** Where scripts/scaffold.ts points the manual-test repo when ORBIT_TEST_DIR is unset. */
const DEFAULT_TEST_DIR = "/Users/Oli/Code/Try/orbit-test";

/** The caps every run gets. Both are recorded in the run's JSON. */
export const CAPS = {
  /** budget.run, in counted tokens (input, cache writes and output, never cache reads). Profiles may set less. */
  runTokens: 2_000_000,
  /** budget.task, in counted tokens, where the profile sets none of its own. */
  taskTokens: 1_000_000,
  /** Wall-clock limit for a whole run, in minutes. */
  timeoutMin: 45,
};

const real = (p: string) => {
  let q = resolve(p);
  const tail: string[] = [];
  while (!existsSync(q) && dirname(q) !== q) { tail.unshift(q.slice(dirname(q).length + 1)); q = dirname(q); }
  return join(existsSync(q) ? realpathSync(q) : q, ...tail);
};
const inside = (child: string, parent: string) => { const r = relative(parent, child); return r !== "" && !r.startsWith("..") && !isAbsolute(r); };

/**
 * Throws unless `dir` is a fresh place a run may use: inside the temp folder, not Orbit's own repo, not ORBIT_TEST_DIR,
 * and not holding either of them. Every run goes through this before it writes anything.
 */
export function assertRunDir(dir: string, opts: { tmp?: string; root?: string; testDir?: string } = {}): string {
  const tmp = real(opts.tmp ?? tmpdir());
  const root = real(opts.root ?? ROOT);
  const testDir = real(opts.testDir ?? process.env.ORBIT_TEST_DIR ?? DEFAULT_TEST_DIR);
  const d = real(dir);
  for (const [name, p] of [["Orbit's own repo", root], ["ORBIT_TEST_DIR", testDir]] as const) {
    if (d === p || inside(d, p) || inside(p, d)) throw new Error(`Refusing to run in ${dir}: it is, or holds, ${name} (${p}).`);
  }
  if (!inside(d, tmp)) throw new Error(`Refusing to run in ${dir}: a run only happens in a new folder under the temp folder (${tmp}).`);
  if (existsSync(d)) throw new Error(`Refusing to run in ${dir}: it already exists. A run starts in a fresh folder.`);
  return d;
}

/** Throws when any remote isn't a local path inside `dir`. Runs push only to the local origin beside the repo. */
export function assertLocalRemotes(dir: string, urls: string[]) {
  if (!urls.length) throw new Error(`Refusing to run: ${dir} has no remote, so there's no local origin to push to.`);
  for (const u of urls) {
    const path = u.replace(/^file:\/\//, "");
    if (!isAbsolute(path) || !inside(real(path), real(dir))) throw new Error(`Refusing to run: remote ${u} isn't a local path inside ${dir}.`);
  }
}

/**
 * A HOME for the serve process with only Claude's login linked in, and no ~/.config/orbit. Orbit reads the personal
 * config from HOME, so this keeps the user's own settings out of a run.
 */
export async function fakeHome(dir: string): Promise<string> {
  const home = join(dir, "home");
  await mkdir(home, { recursive: true });
  const real = homedir();
  for (const p of [".claude", ".claude.json", ".gitconfig", ".config/claude", ".local", "Library/Keychains"]) {
    if (!existsSync(join(real, p))) continue;
    await mkdir(dirname(join(home, p)), { recursive: true });
    await symlink(join(real, p), join(home, p));
  }
  return home;
}

/** Runs a command and collects its output. */
export async function run(cmd: string[], cwd: string, env?: Record<string, string>): Promise<{ out: string; err: string; code: number }> {
  const p = Bun.spawn(cmd, { cwd, env: env ?? (process.env as Record<string, string>), stdout: "pipe", stderr: "pipe", stdin: "ignore" });
  const [out, err, code] = await Promise.all([new Response(p.stdout).text(), new Response(p.stderr).text(), p.exited]);
  return { out, err, code };
}

export const git = (cwd: string, ...args: string[]) => run(["git", ...args], cwd);
