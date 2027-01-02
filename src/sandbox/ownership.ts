import { homedir } from "node:os";
import { basename, dirname, join, relative, resolve } from "node:path";
import { isOwned } from "../guard/owned.ts";
import { inFull, realPath } from "../paths.ts";
import type { PathProblem } from "./interface.ts";
import { cantOpen } from "./owned-policy.ts";

/** What a task owns, asked about a path that its worker named. The answer is the same on every system, in the sandbox or out. */

/** Where a path the worker named really is, from the repo's root. Undefined for the root itself, and for one outside it. */
export function pathInRepo(root: string, named: string): string | undefined {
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

/** Whether an owned path covers everything in a folder, asked of isOwned itself. */
export const ownsAllIn = (cwd: string, folder: string, owned: string) =>
  ["x", ".x", "x/y", ".x/.y"].every((below) => isOwned(cwd, folder ? `${folder}/${below}` : below, [owned]));

/** Whether the task owns a path, or everything in it. */
export const isEditable = (root: string, path: string, editable: string[]) =>
  isOwned(root, path, editable) || editable.some((owned) => ownsAllIn(root, path, owned));

/**
 * What to own, for a path the task doesn't own. Undefined when it owns the path, or when no owned path would help.
 * editable: every path and pattern its session may edit.
 */
export function notOwned(worktree: string, named: string, editable: string[]): PathProblem | undefined {
  const root = realPath(worktree);
  const path = pathInRepo(root, named);
  if (!path || cantOpen([path]).length) return undefined;
  if (isEditable(root, path, editable)) return undefined;
  const own = named.endsWith("/") ? `${path}/**` : path;
  // It has that already, so owning it isn't what's missing.
  if (editable.includes(own)) return undefined;
  return { path, problem: "The task doesn't own it.", advice: `Own \`${own}\`.` };
}
