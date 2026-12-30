import { realpathSync } from "node:fs";
import { basename, dirname, isAbsolute, join, relative, resolve } from "node:path";

/** `/tmp/orbit-<8 hex>-<id>`, as `taskTmp` in src/tasks/git.ts builds it, with /tmp resolved through symlinks. */
const TASK_TMP = /^(?:\/private)?\/tmp\/orbit-[0-9a-f]{8}-[^/]+/;

export function real(path: string): string | undefined {
  try {
    return realpathSync(path);
  } catch {
    return undefined;
  }
}

/** The task temp folder `path` is, or (unless `exact`) is inside, with symlinks resolved. Undefined when it isn't in one. */
export function taskTmpOf(path: string | undefined, exact = false): string | undefined {
  const p = path ? real(path) : undefined;
  const m = p?.match(TASK_TMP)?.[0];
  return m && (!exact || m === p) ? m : undefined;
}

export function within(root: string, path: string): boolean {
  const rel = relative(root, path);
  return rel === "" || (rel !== ".." && !rel.startsWith("../") && !isAbsolute(rel));
}

function git(dir: string, args: string[]) {
  const p = Bun.spawnSync(["git", "-C", dir, ...args], { stdout: "pipe", stderr: "pipe", stdin: "ignore" });
  return { code: p.exitCode, out: p.stdout.toString().trim() };
}

const lines = (s: string) => s.split("\n").filter(Boolean);

/** True when `path` is an absolute local path that lies in `tmp`. */
export function localIn(tmp: string, path: string): boolean {
  if (!isAbsolute(path) || path.includes("://")) return false;
  // A folder that doesn't exist yet counts by its nearest parent that does, so `..` and symlinks can't lead out.
  let p = resolve(path),
    rest = "";
  for (let r = real(p); !r; r = real(p)) {
    rest = join(basename(p), rest);
    p = dirname(p);
    if (p === "/") return false;
  }
  return within(tmp, join(real(p)!, rest));
}

/** True when the repo at `dir` lies in `tmp` and every remote URL it has is a local path in `tmp`. Any error means false. */
export function scratchRepo(dir: string, tmp: string): boolean {
  const at = real(dir);
  if (!at || !within(tmp, at)) return false;
  const top = git(at, ["rev-parse", "--show-toplevel"]);
  const topReal = top.code === 0 ? real(top.out) : undefined;
  if (!topReal || !within(tmp, topReal)) return false;
  // The URLs as written in config, then as git uses them after url.<base>.insteadOf. Exit 1 from config means none.
  const raw = git(at, ["config", "--get-regexp", "^remote\\..*\\.(push)?url$"]);
  if (raw.code !== 0 && raw.code !== 1) return false;
  const urls = lines(raw.out).map((l) => l.slice(l.indexOf(" ") + 1));
  const names = git(at, ["remote"]);
  if (names.code !== 0) return false;
  for (const n of lines(names.out)) {
    for (const extra of [[], ["--push"]]) {
      const r = git(at, ["remote", "get-url", ...extra, "--all", n]);
      if (r.code !== 0) return false;
      urls.push(...lines(r.out));
    }
  }
  return urls.every((u) => localIn(tmp, u));
}
