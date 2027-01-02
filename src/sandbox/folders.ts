import { existsSync, mkdirSync, mkdtempSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

/** The folder each sandboxed process gets, and what Orbit cleans up as it quits. */

/** Every folder this process made and hasn't deleted yet, with what to do before it's deleted. */
const folders = new Map<string, () => void>();

/** What ends each thing that outlives its folder, such as a reader of the system's log. */
const stopsOnQuit = new Set<() => void>();

/** Has Orbit call this as it quits. The function it returns calls it now, and only once. */
export function stopOnQuit(stop: () => void): () => void {
  stopsOnQuit.add(stop);
  return () => {
    if (stopsOnQuit.delete(stop)) stop();
  };
}

/**
 * A folder for one process, with a temp folder in it. Whatever else is put beside that is out of the process's reach.
 * beforeDelete runs once, before removeFolder or removeSandboxes deletes the folder.
 */
export function makeFolder(beforeDelete: () => void): { dir: string; tmp: string } {
  const dir = mkdtempSync(join(realpathSync(tmpdir()), "orbit-sandbox-"));
  folders.set(dir, beforeDelete);
  const tmp = join(dir, "tmp");
  mkdirSync(tmp);
  return { dir, tmp };
}

/** Deletes a folder, and says whether it's gone. Bun's rmSync can leave one that a process is writing in, and throw nothing. */
function deleteFolder(dir: string): boolean {
  try {
    rmSync(dir, { recursive: true, force: true });
  } catch {
    /* whether it's still there is what counts */
  }
  return !existsSync(dir);
}

/** Runs what comes before a folder is deleted, once. An error there mustn't keep the folder. */
function runBeforeDelete(dir: string) {
  const beforeDelete = folders.get(dir);
  folders.set(dir, () => {});
  try {
    beforeDelete?.();
  } catch {
    /* the folder still has to go */
  }
}

/** Deletes one folder. One that's still being written in stays in `folders`, so quitting deletes it. */
export function removeFolder(dir: string) {
  // Quitting may have done it already.
  if (!folders.has(dir)) return;
  runBeforeDelete(dir);
  if (deleteFolder(dir)) folders.delete(dir);
}

/** How long quitting keeps trying to delete the folders. */
const DELETE_MS = 2000;

/**
 * Deletes every folder that's left once Orbit has told every agent to stop. An agent or its sandbox can still be writing in one
 * as it ends, so each is tried until it's gone. Nothing in one is read once its process has started.
 */
export function removeSandboxes() {
  for (const stop of stopsOnQuit) {
    try {
      stop();
    } catch {
      /* it has ended already, and the others still have to */
    }
  }
  stopsOnQuit.clear();
  for (const dir of folders.keys()) runBeforeDelete(dir);
  const until = Date.now() + DELETE_MS;
  for (;;) {
    for (const dir of folders.keys()) {
      if (deleteFolder(dir)) folders.delete(dir);
    }
    if (!folders.size || Date.now() >= until) return;
    // This runs as the process exits, when nothing asynchronous does.
    Bun.sleepSync(10);
  }
}
