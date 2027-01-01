import { readdirSync, readlinkSync, realpathSync } from "node:fs";
import { basename, dirname, join, resolve } from "node:path";

const codeOf = (e: unknown) => (e as { code?: string }).code;

/** A path in full: `~/` is the home folder. */
export const inFull = (path: string, home: string) =>
  resolve(path === "~" ? home : path.startsWith("~/") ? join(home, path.slice(2)) : path);

/** Where a path leads once every link is followed, for a file or folder that may not exist yet. Throws on a link loop. */
export function realPath(path: string, links = 0): string {
  try {
    return realpathSync.native(path);
  } catch (e) {
    if (codeOf(e) !== "ENOENT") throw e;
  }
  if (dirname(path) === path) return path;
  const parent = realPath(dirname(path), links);
  let to: string | undefined;
  try {
    to = readlinkSync(path);
  } catch {
    /* not a link: it doesn't exist */
  }
  if (to === undefined) return join(parent, basename(path));
  if (links > 40) throw new Error(`too many links at ${path}`);
  return realPath(resolve(parent, to), links + 1);
}

/** Where the links among a folder's entries lead. deep looks in its subfolders too, but not in one called skip. A link that loops leads nowhere. */
export function linkedFrom(folder: string, deep: boolean, skip?: string): string[] {
  let entries;
  try {
    entries = readdirSync(folder, { withFileTypes: true });
  } catch (e) {
    if (codeOf(e) === "ENOENT") return [];
    throw e;
  }
  return entries.flatMap((entry) => {
    const path = join(folder, entry.name);
    if (entry.isSymbolicLink()) {
      try {
        return [realPath(path)];
      } catch (e) {
        if (codeOf(e) === "ELOOP") return [];
        throw e;
      }
    }
    return deep && entry.isDirectory() && entry.name !== skip ? linkedFrom(path, true, skip) : [];
  });
}
