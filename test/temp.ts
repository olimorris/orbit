import { spyOn } from "bun:test";
import * as fs from "node:fs";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, realpathSync } from "node:fs";
import * as fsp from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import * as git from "../src/tasks/git.ts";
import { tempBase } from "./temp-base.ts";

/** The temp folder this run was started with. A --parallel worker runs many files in one environment, so it's kept there. */
const systemTmp = (process.env.ORBIT_TEST_TMPDIR ??= tmpdir());
/** Where each test file's own folder goes. */
export const testTmp = tempBase(systemTmp);

/** Folders to delete when the file ends. */
const made = new Set<string>();
/** Folders made straight in /tmp or the system temp folder, past the file's own one. */
const outside = new Set<string>();
/** Every folder made, any of which may be a repo that Orbit ran in. */
const repos = new Set<string>();
/** Task folders being deleted. Orbit renames one first and doesn't wait, so a process that ends here leaves the renamed one. */
const deleting: Promise<void>[] = [];
let root: string | undefined;

/**
 * Makes an empty temp folder, deleted when the test file ends, whether its tests pass or fail. Give the start of a name,
 * or of a full path for a test that needs an exact shape: tempDir("/tmp/not-orbit-").
 */
export function tempDir(name = "orbit-"): string {
  const dir = mkdtempSync(name.startsWith("/") ? name : join(tmpdir(), name));
  made.add(dir);
  return dir;
}

const real = (path: string) => {
  try {
    return realpathSync(path);
  } catch {
    return path;
  }
};

/** A new folder with a 3-letter name. A Mac's temp folder is long, and mkdtemp's name would push sockets in test repos past their limit. */
function shortDir(): string {
  for (;;) {
    const dir = join(testTmp, Math.random().toString(36).slice(2, 5));
    try {
      mkdirSync(dir, { mode: 0o700 });
      return dir;
    } catch (e) {
      if ((e as NodeJS.ErrnoException).code !== "EEXIST") throw e;
    }
  }
}

/**
 * From the preload, before a file's tests: TMPDIR becomes a folder of the file's own. What the tests and the processes they
 * start leave there is theirs, whatever else is using the system's.
 */
export function startTemp(): void {
  root = process.env.TMPDIR = shortDir();
  const shared = new Set([real(systemTmp), real(testTmp), real("/tmp")]);
  const note = (dir: string) => {
    repos.add(dir);
    if (shared.has(real(dirname(dir)))) outside.add(dir);
    return dir;
  };
  const { mkdtempSync: sync } = fs,
    { mkdtemp } = fsp;
  spyOn(fs, "mkdtempSync").mockImplementation(((...a: Parameters<typeof sync>) =>
    note(sync(...a) as string)) as typeof sync);
  spyOn(fsp, "mkdtemp").mockImplementation((async (...a: Parameters<typeof mkdtemp>) =>
    note((await mkdtemp(...a)) as string)) as typeof mkdtemp);
  // Bun.spawn with no env passes on the one this process started with, which has the old TMPDIR.
  const { spawn, spawnSync } = Bun,
    env = { ...process.env };
  const inFolder =
    (run: (...a: any[]) => unknown) =>
    (...a: any[]) => {
      const at = Array.isArray(a[0]) ? 1 : 0;
      if (!a[at]?.env) a[at] = { ...a[at], env };
      return run(...a);
    };
  Object.assign(Bun, { spawn: inFolder(spawn), spawnSync: inFolder(spawnSync) });
  // A test that leaves a task unfinished leaves the task's folder, as Orbit should. So these are deleted, not reported.
  const { makeTaskTmp, taskTmp } = git;
  spyOn(git, "makeTaskTmp").mockImplementation((repo, id) => {
    const fresh = !existsSync(taskTmp(repo, id));
    const dir = makeTaskTmp(repo, id);
    if (fresh) made.add(dir);
    return dir;
  });
  const { removeTaskTmp } = git;
  spyOn(git, "removeTaskTmp").mockImplementation((repo, id) => {
    const going = removeTaskTmp(repo, id);
    deleting.push(going);
    return going;
  });
}

/** From the preload, after a file's tests: deletes what they left, and fails naming each folder no helper was going to delete. */
export async function endTemp(): Promise<void> {
  await Promise.allSettled(deleting);
  // An Orbit started as its own process makes its tasks' folders where the spy can't see. Their names come from the repo's
  // path, so each is found by its exact name. Listing /tmp could find another run's.
  for (const repo of repos)
    for (let n = 1; n <= 20; n++)
      for (const path of [repo, real(repo)]) {
        const dir = git.taskTmp(path, `T${n}`);
        if (existsSync(dir)) made.add(dir);
      }
  const undeleted = () =>
    [
      ...readdirSync(root!, { withFileTypes: true })
        .filter((e) => e.isDirectory())
        .map((e) => join(root!, e.name)),
      ...outside,
    ].filter((dir) => !made.has(dir) && existsSync(dir));
  // Orbit deletes an agent's own folder once the agent has exited, which can be some seconds after its test on a slow machine.
  for (let tries = 0; undeleted().length && tries < 400; tries++) await Bun.sleep(25);
  const left = undeleted();
  // An engine that a test didn't wait for may still be writing, which stops a delete or brings the folder back.
  let there = [...made, ...left, root!];
  for (let tries = 0; there.length && tries < 40; tries++) {
    for (const dir of there) await fsp.rm(dir, { recursive: true, force: true }).catch(() => {});
    await Bun.sleep(25);
    there = [...made, ...left, root!].filter((dir) => existsSync(dir));
  }
  left.push(...there.filter((dir) => !left.includes(dir)));
  if (left.length)
    throw new Error(
      `The tests left ${left.length === 1 ? "a temp folder" : `${left.length} temp folders`} behind. Make each with tempDir from test/temp.ts:\n${left.join("\n")}`,
    );
}
