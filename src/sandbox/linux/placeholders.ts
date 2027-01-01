import { lstatSync, mkdirSync, rmdirSync, unlinkSync, utimesSync, writeFileSync, type Stats } from "node:fs";
import { homedir } from "node:os";
import { basename, dirname, join, relative, resolve } from "node:path";
import { isOwned } from "../../guard/owned.ts";
import { ALWAYS_SHUT, cantOpen } from "../owned-policy.ts";
import { inFull, realPath } from "../../paths.ts";

/**
 * Opens a build's owned paths on Linux (ADR 0084). The sandbox there mounts each path a build may write, so a path has to
 * exist first, and there are no patterns. A file that isn't there yet gets an empty placeholder. Its time is the ID of the
 * process that made it, which no real file has, so one the build never wrote is told from one it did. Orbit's git calls
 * leave those out (git.ts), and they go when the session or check ends.
 */

/**
 * The most paths a build can have open. The rest stay shut. bwrap takes 9,000 words and exits when it's given more. Each
 * path here takes 9: srt mounts it twice, because the worktree is in `.orbit/`, and linux.mjs once more.
 */
export const MOST_MOUNTS = 700;
const WORDS_A_MOUNT = 9;
/** What a file or folder kept shut takes at most. */
const WORDS_A_SHUT = 20;
/** What these may take together. srt's own arguments, the ports and the saved sessions kept shut need the rest. */
const MOST_WORDS = 7000;
/** The highest process ID Linux gives. */
const LAST_PID = 2 ** 22;

const isGlob = (p: string) => p.includes("*");
const at = (path: string) => lstatSync(path, { throwIfNoEntry: false });
const stamped = (s: Stats) =>
  s.mtimeMs % 1000 === 0 && s.mtimeMs > 0 && s.mtimeMs <= LAST_PID * 1000 ? s.mtimeMs / 1000 : 0;
/** The process that made this placeholder, or 0 when it's a real file. */
const madeBy = (s: Stats | undefined) => (s?.isFile() && s.size === 0 ? stamped(s) : 0);
const stamp = (path: string) => utimesSync(path, process.pid, process.pid);
const runs = (pid: number) => {
  try {
    process.kill(pid, 0);
    return true;
  } catch (e) {
    return (e as { code?: string }).code === "EPERM";
  }
};
const quietly = (run: () => void) => {
  try {
    run();
  } catch {
    /* it's gone, or something is in it */
  }
};

/** Whether an untracked file isn't the task's: a placeholder nothing wrote, or an empty one srt made for a name it shuts. */
export function isPlaceholder(worktree: string, file: string): boolean {
  const s = at(join(worktree, file));
  return madeBy(s) > 0 || (ALWAYS_SHUT.includes(file) && !!s?.isFile() && s.size === 0);
}

/** Removes the untracked files that aren't the task's. */
export function removePlaceholders(worktree: string, untracked: string[]) {
  for (const f of untracked) if (isPlaceholder(worktree, f)) quietly(() => unlinkSync(join(worktree, f)));
}

/**
 * Whether a path that isn't there is meant as a folder. A name alone can't say, as `bin/deploy` could be either, so it's a
 * file unless the task says otherwise: with a `/` at the end, or by owning something in it.
 */
const meansFolder = (p: string, owned: string[]) => p.endsWith("/") || owned.some((o) => o.startsWith(`${p}/`));

/** An owned path that opens a whole folder, which is in the first group. The group is empty for the whole repo. */
const FOLDER_PATTERN = /^(?:(.*)\/)?\*\*(?:\/\*)?$/;

/** Whether an owned path covers everything in a folder, asked of isOwned itself. */
const ownsAllIn = (cwd: string, folder: string, owned: string) =>
  ["x", ".x", "x/y", ".x/.y"].every((below) => isOwned(cwd, folder ? `${folder}/${below}` : below, [owned]));

/** Every file git knows of or would add. */
function filesOf(cwd: string): string[] {
  const p = Bun.spawnSync(["git", "-C", cwd, "ls-files", "-z", "--cached", "--others", "--exclude-standard"], {
    stdin: "ignore",
    stdout: "pipe",
    stderr: "ignore",
    env: { ...process.env, GIT_OPTIONAL_LOCKS: "0" },
  });
  return p.exitCode === 0 ? [...new Set(p.stdout.toString().split("\0").filter(Boolean))].sort() : [];
}

/** How many sessions of this process use each path made here. */
const users = new Map<string, number>();

export type OpenOwned = {
  /** Every path to mount for writing, by its real path. The folder itself when the task owns all of it. */
  paths: string[];
  /** Files and folders inside those that stay shut. */
  shut: string[];
  /** Whether something outside replaced one of them, such as a rebase. The sandbox then has the old one, or can't write it. */
  moved(): boolean;
  /** Removes what was made and never written. */
  close(): void;
};

/**
 * cwd is a real path. keeps: it's a session's, which lasts, so it takes over a placeholder that a check made. A check
 * leaves a session's alone.
 */
export function openOwned(cwd: string, owned: string[], keeps = true): OpenOwned {
  const made = { files: new Set<string>(), folders: new Set<string>() };
  const full = (rel: string) => join(cwd, rel);
  const open = (rel: string) => !cantOpen([rel]).length && realPath(full(rel)) === full(rel);
  const makeFolder = (path: string) => {
    if (path === cwd || at(path)) return;
    makeFolder(dirname(path));
    mkdirSync(path);
    made.folders.add(path);
  };
  /** Makes what isn't there, and claims a placeholder that's left over. */
  const ready = (rel: string, folder: boolean) => {
    const path = full(rel),
      found = at(path);
    if (!found) {
      makeFolder(folder ? path : dirname(path));
      if (folder) return stamp(path);
      writeFileSync(path, "", { flag: "wx" });
      stamp(path);
      made.files.add(path);
      return;
    }
    const by = folder ? stamped(found) : madeBy(found);
    if (by && (by === process.pid || keeps || !runs(by))) {
      if (by !== process.pid) stamp(path);
      (folder ? made.folders : made.files).add(path);
    } else if (users.has(path)) made.folders.add(path);
  };
  /** What's at a path that's owned as a folder, once a file that only held its place is gone. One in use stays. */
  const foundForFolder = (rel: string) => {
    const path = full(rel),
      found = at(path),
      by = madeBy(found);
    if (by === 0) return found;
    // A new process can be given the ID of the one that left it, so its own ID alone doesn't say it's in use.
    const isInUse = by === process.pid ? users.has(path) || made.files.has(path) : runs(by);
    if (isInUse) return found;
    quietly(() => unlinkSync(path));
    return at(path);
  };
  const folders = new Set<string>(),
    files = new Set<string>();
  let listed: string[] | undefined;
  const all = () => (listed ??= filesOf(cwd));
  const whole = (rel: string, p: string) => ownsAllIn(cwd, rel, p);
  const isName = (n: string) => n !== "" && n !== "." && n !== "..";
  const before = new Set([".claude", ...ALWAYS_SHUT].filter((n) => at(full(n))));
  const close = () => {
    for (const path of [...made.files, ...made.folders]) {
      const left = (users.get(path) ?? 1) - 1;
      if (left > 0) users.set(path, left);
      else users.delete(path);
    }
    // One with another process's ID is now that one's to remove.
    for (const path of made.files)
      if (!users.has(path) && madeBy(at(path)) === process.pid) quietly(() => unlinkSync(path));
    for (const path of [...made.folders].sort((a, b) => b.length - a.length)) {
      const found = at(path);
      if (found && !users.has(path) && [0, process.pid].includes(stamped(found))) quietly(() => rmdirSync(path));
    }
    // srt leaves these when it's killed.
    if (!folders.has("")) return;
    const left = ALWAYS_SHUT.filter((n) => !before.has(n) && at(full(n))?.size === 0);
    for (const n of left) quietly(() => unlinkSync(full(n)));
    if (!before.has(".claude")) quietly(() => rmdirSync(full(".claude")));
  };
  try {
    for (const p of owned) {
      if (!isGlob(p)) {
        const rel = p.replace(/\/+$/, "");
        if (!rel.split("/").every(isName) || !open(rel)) continue;
        const isForFolder = meansFolder(p, owned);
        const found = isForFolder ? foundForFolder(rel) : at(full(rel));
        const folder = found ? found.isDirectory() : isForFolder;
        if (found && !folder && !found.isFile()) continue;
        try {
          ready(rel, folder);
        } catch {
          // A file is where one of its folders would be. It stays shut.
          continue;
        }
        (folder ? folders : files).add(rel);
        continue;
      }
      if (p.startsWith("!")) continue;
      const base = FOLDER_PATTERN.exec(p);
      if (base && base[1] === undefined) {
        if (whole("", p)) folders.add("");
        continue;
      }
      if (base && !/[[\]{}*?\\]/.test(base[1]!)) {
        const rel = base[1]!;
        if (!rel.split("/").every(isName) || !open(rel) || !whole(rel, p)) continue;
        const found = foundForFolder(rel);
        if (found && !found.isDirectory()) continue;
        try {
          ready(rel, true);
        } catch {
          continue;
        }
        folders.add(rel);
        continue;
      }
      if (base) {
        const glob = new Bun.Glob(base[1]!);
        const dirs = new Set<string>();
        for (const f of all()) for (let d = dirname(f); d !== "."; d = dirname(d)) dirs.add(d);
        for (const d of dirs) if (glob.match(d) && whole(d, p) && at(full(d))?.isDirectory() && open(d)) folders.add(d);
      }
      for (const f of all()) if (isOwned(cwd, f, [p]) && at(full(f))?.isFile() && open(f)) files.add(f);
    }
    // Packages are installed there, and the task's commit never holds it.
    if (at(full("package.json")) && open("node_modules") && (at(full("node_modules"))?.isDirectory() ?? true)) {
      ready("node_modules", true);
      folders.add("node_modules");
    }
  } catch (e) {
    close();
    throw e;
  }
  const under = (rel: string) => {
    if (folders.has("")) return rel !== "";
    for (let d = dirname(rel); d !== "."; d = dirname(d)) if (folders.has(d)) return true;
    return false;
  };
  // srt shuts these where it starts and a little below. Those git knows of are shut however deep they are.
  const names = [
    ...new Set(
      all().flatMap((f) => {
        const low = `/${f.toLowerCase()}/`;
        return ALWAYS_SHUT.flatMap((n) => {
          const i = low.indexOf(`/${n}/`);
          return i < 0 ? [] : [full(f.slice(0, i + n.length))];
        });
      }),
    ),
  ].filter(at);
  const inside = (path: string, opened: string[]) => opened.some((p) => path.startsWith(`${p}/`));
  const wanted = [...folders, ...files].filter((rel) => !under(rel)).map((rel) => (rel ? full(rel) : cwd));
  const left = MOST_WORDS - WORDS_A_SHUT * names.filter((n) => inside(n, wanted)).length;
  const paths = wanted.slice(0, Math.max(0, Math.min(MOST_MOUNTS, Math.floor(left / WORDS_A_MOUNT))));
  const shut = names.filter((n) => inside(n, paths));
  for (const path of [...made.files, ...made.folders]) users.set(path, (users.get(path) ?? 0) + 1);
  const ids = paths.map((path) => [path, at(path)?.ino] as const);
  return { paths, shut, moved: () => ids.some(([path, ino]) => at(path)?.ino !== ino), close };
}

/** Why a worker couldn't make, write or replace a path, and what to own so that it can. Both are sentences for the user. */
export type OwnedPathFix = { path: string; problem: string; advice: string };

/**
 * Checks a path a worker says it couldn't make, write or replace. Undefined when nothing is wrong with it, or when no owned
 * path would help. editable: every path and pattern its session may edit. mounted: it's in the Linux sandbox. Call it
 * before the session closes, because the placeholders go then.
 */
export function ownedPathFix(
  worktree: string,
  named: string,
  editable: string[],
  mounted: boolean,
): OwnedPathFix | undefined {
  const root = realPath(worktree);
  const path = pathInRepo(root, named);
  if (!path || cantOpen([path]).length) return undefined;
  const fix = (problem: string, own: string, when = ""): OwnedPathFix | undefined => {
    // It has that already, so owning it isn't what's missing.
    if (editable.includes(own)) return undefined;
    return { path, problem, advice: when ? `${when}, own \`${own}\`.` : `Own \`${own}\`.` };
  };
  const asNamed = named.endsWith("/") ? `${path}/**` : path;

  const owned = isOwned(root, path, editable) || editable.some((p) => ownsAllIn(root, path, p));
  if (!owned) return fix("The task doesn't own it.", asNamed);
  if (!mounted) return undefined;

  // From the top, because looking inside a file throws.
  const firstNotFolder = withParents(path)
    .reverse()
    .find((p) => !at(join(root, p))?.isDirectory());
  // It's a folder, so the worker has it already.
  if (!firstNotFolder) return undefined;
  if (isPlaceholder(root, firstNotFolder))
    return fix(
      `Orbit made an empty file at \`${firstNotFolder}\`, because the task owns it by its bare name.`,
      `${firstNotFolder}/**`,
      "If it's meant to be a folder",
    );
  const found = at(join(root, firstNotFolder));
  const isBelowFile = found && firstNotFolder !== path;
  if (isBelowFile || isInOpenFolder(root, path, editable)) return undefined;

  if (!found)
    return fix("It's a new file that only a pattern covers, and the sandbox can't open one of those.", asNamed);
  const folder = dirname(path);
  // Only owning the whole repo would let it replace a file at the top.
  if (!found.isFile() || folder === ".") return undefined;
  return fix(
    "The task owns this file and not its folder, so the sandbox lets the worker write in it, but not delete, rename or replace it.",
    `${folder}/**`,
  );
}

/** Where a path the worker named really is, from the repo's root. Undefined for the root itself, and for one outside it. */
function pathInRepo(root: string, named: string): string | undefined {
  const full = named.startsWith("~") ? inFull(named, homedir()) : resolve(root, named);
  const path = relative(root, throughLinks(full) ?? dirname(root));
  // isOwned takes any name that starts like this as outside.
  return path === "" || path.startsWith("..") ? undefined : path;
}

/** realPath for a path that may have a file where one of its folders would be. Undefined when its links loop. */
function throughLinks(path: string): string | undefined {
  try {
    return realPath(path);
  } catch (e) {
    if ((e as { code?: string }).code !== "ENOTDIR") return undefined;
  }
  const parent = throughLinks(dirname(path));
  return parent && join(parent, basename(path));
}

/** A path and each folder it's in, up to the repo's root, which is left out. */
function withParents(path: string): string[] {
  const parent = dirname(path);
  return parent === "." ? [path] : [path, ...withParents(parent)];
}

/** Whether a folder above this path is there and opened whole, so anything can be done to what's in it. */
function isInOpenFolder(root: string, path: string, editable: string[]): boolean {
  const opensFolders = editable.filter((p) => !isGlob(p) || (!p.startsWith("!") && FOLDER_PATTERN.test(p)));
  return [...withParents(path).slice(1), ""].some(
    (folder) => at(join(root, folder))?.isDirectory() && opensFolders.some((p) => ownsAllIn(root, folder, p)),
  );
}
