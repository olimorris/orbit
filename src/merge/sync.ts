import { $ } from "bun";
import { realpathSync } from "node:fs";
import { join, relative, sep } from "node:path";
import { log } from "../log.ts";
import * as git from "../tasks/git.ts";

export type SkipReason = "no remote" | "other branch" | "dirty tree" | "diverged" | "fetch failed" | "merge failed";
export type Synced = { moved: true; files: string[] } | { moved: false; skipped?: SkipReason };

/** The src/ folder of the Ratchet that's running. */
export const SOURCE = join(import.meta.dir, "..");

/**
 * Brings your local copy of a merged PR's base branch up to origin. It only fast-forwards the checked-out branch, with
 * no changes to tracked files. Otherwise the repo stays as it was, and the log says why.
 */
export async function syncBase(repo: string, base: string, task?: string): Promise<Synced> {
  const skip = (reason: SkipReason, error?: string): Synced => {
    log("engine", "base_sync_skipped", { base, reason, ...(error ? { error } : {}) }, task);
    return { moved: false, skipped: reason };
  };
  if (!(await git.hasRemote(repo))) return skip("no remote");
  // The slow part comes first, so a checkout or an edit you make during it is seen by the checks below.
  if (!(await git.fetchBranch(repo, base))) return skip("fetch failed");
  if ((await git.currentBranch(repo)) !== base) return skip("other branch");
  if (await git.trackedChanges(repo)) return skip("dirty tree");
  const r = await git.fastForward(repo, base);
  if ("skipped" in r) return skip(r.skipped, r.error);
  // Already there, such as when you updated it yourself.
  if (r.from === r.to) return { moved: false };
  log("engine", "base_synced", { base, from: r.from, to: r.to }, task);
  return { moved: true, files: r.files };
}

/** Whether any of these files, named from the repo's top folder, is under the running Ratchet's src/. */
export async function changedSource(repo: string, files: string[], source = SOURCE): Promise<boolean> {
  const top = (await $`git rev-parse --show-toplevel`.cwd(repo).quiet().text()).trim();
  const dir = relative(realpathSync(top), realpathSync(source)).split(sep).join("/");
  if (!dir || dir === ".." || dir.startsWith("../")) return false;
  return files.some((f) => f.startsWith(dir + "/"));
}
