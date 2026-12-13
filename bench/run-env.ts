import { existsSync, realpathSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, isAbsolute, join, relative, resolve } from "node:path";

/** Ratchet's own repo: the folder above bench/. */
export const ROOT = resolve(import.meta.dir, "..");
/** Where scripts/scaffold.ts points the manual-test repo when RATCHET_TEST_DIR is unset. */
const DEFAULT_TEST_DIR = "/Users/Oli/Code/Try/ratchet-test";

const real = (p: string) => { let q = resolve(p); const tail: string[] = []; while (!existsSync(q) && dirname(q) !== q) { tail.unshift(q.slice(dirname(q).length + 1)); q = dirname(q); } return join(existsSync(q) ? realpathSync(q) : q, ...tail); };
const inside = (child: string, parent: string) => { const r = relative(parent, child); return r !== "" && !r.startsWith("..") && !isAbsolute(r); };

/**
 * Throws unless `dir` is a fresh place a run may use: inside the temp folder, not Ratchet's own repo, not the manual-test
 * repo, and not holding either of them. Every run goes through this before it writes anything.
 */
export function assertRunDir(dir: string, opts: { tmp?: string; root?: string; testDir?: string } = {}): string {
  const tmp = real(opts.tmp ?? tmpdir());
  const root = real(opts.root ?? ROOT);
  const testDir = real(opts.testDir ?? process.env.RATCHET_TEST_DIR ?? DEFAULT_TEST_DIR);
  const d = real(dir);
  for (const [name, p] of [["Ratchet's own repo", root], ["RATCHET_TEST_DIR", testDir]] as const) {
    if (d === p || inside(d, p) || inside(p, d)) throw new Error(`Refusing to run in ${dir}: it is, or holds, ${name} (${p}).`);
  }
  if (!inside(d, tmp)) throw new Error(`Refusing to run in ${dir}: a run only happens in a new folder under the temp folder (${tmp}).`);
  if (existsSync(d)) throw new Error(`Refusing to run in ${dir}: it already exists. A run starts in a fresh folder.`);
  return d;
}


/** Throws when any remote in the list isn't a path inside `dir`. Runs push only to the local origin beside the repo. */
export function assertLocalRemotes(dir: string, urls: string[]) {
  for (const u of urls) {
    const path = u.replace(/^file:\/\//, "");
    if (!isAbsolute(path) || !inside(real(path), real(dir))) throw new Error(`Refusing to run: remote ${u} isn't a local path inside ${dir}.`);
  }
}
