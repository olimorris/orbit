import { expect, spyOn, test } from "bun:test";
import { $ } from "bun";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import * as gitLib from "../src/tasks/git.ts";
import { checkBehind, runningCommit, watchBehind } from "../src/behind.ts";
import { pollUntil as until } from "./poll.ts";
import { formatStatus } from "../src/commands/remote.ts";
import type { Status } from "../src/commands/serve.ts";
import { tempDir } from "./temp.ts";

const tmp = () => tempDir("orbit-behind-");
const g = (cwd: string, cmd: string) => $`sh -c ${"git " + cmd}`.cwd(cwd).quiet().text();
// Plumbing, so the temp repos need no identity config.
const commit = async (cwd: string, name: string) => {
  writeFileSync(join(cwd, name), name);
  const env = "GIT_AUTHOR_NAME=t GIT_AUTHOR_EMAIL=t@t GIT_COMMITTER_NAME=t GIT_COMMITTER_EMAIL=t@t";
  const script = `git add -A && tree=$(git write-tree) && parent=$(git rev-parse -q --verify HEAD | sed 's/^/-p /'); ${env} git commit-tree $parent -m ${name} $tree | xargs git update-ref HEAD`;
  await $`sh -c ${script}`.cwd(cwd).quiet();
};

/** A bare origin and two clones: `work` (what's checked) and `other` (pushes new commits). */
async function setup() {
  const root = tmp();
  const origin = join(root, "origin.git");
  mkdirSync(origin);
  await g(origin, "init -q --bare -b main");
  const work = join(root, "work");
  const other = join(root, "other");
  await g(root, `clone -q ${origin} work`);
  await g(work, "checkout -q -b main");
  await commit(work, "a");
  await g(work, "push -q origin main");
  await g(root, `clone -q ${origin} other`);
  return { root, origin, work, other };
}
const pushTwo = async (other: string) => {
  await commit(other, "b");
  await commit(other, "c");
  await g(other, "push -q origin main");
};

test("counts commits behind for the running commit and local main", async () => {
  const { work, other } = await setup();
  const running = await runningCommit(work);
  expect(running).toBeTruthy();
  await pushTwo(other);
  const r = await checkBehind({ cwd: work, running, dir: work });
  expect(r.orbit).toEqual({ count: 2, branch: "main" });
  expect(r.main).toEqual({ count: 2, branch: "main" });
});

test("up to date shows nothing", async () => {
  const { work } = await setup();
  const r = await checkBehind({ cwd: work, running: await runningCommit(work), dir: work });
  expect(r).toEqual({});
});

test("can't check: no origin, not a checkout, unreachable", async () => {
  const bare = tmp();
  await g(bare, "init -q -b main");
  await commit(bare, "a");
  expect(await checkBehind({ cwd: bare, running: await runningCommit(bare), dir: bare })).toEqual({});
  const plain = tmp();
  expect(await runningCommit(plain)).toBeUndefined();
  expect(await checkBehind({ cwd: plain })).toEqual({});
  const { work, origin, other } = await setup();
  await pushTwo(other);
  await g(work, `remote set-url origin ${join(origin, "gone")}`);
  expect(await checkBehind({ cwd: work, running: await runningCommit(work), dir: work })).toEqual({});
});

test("local main up to date, running commit still behind", async () => {
  const { work, other } = await setup();
  const running = await runningCommit(work);
  await pushTwo(other);
  await g(work, "fetch -q origin");
  await g(work, "merge -q --ff-only origin/main");
  const r = await checkBehind({ cwd: work, running, dir: work });
  expect(r.main).toBeUndefined();
  expect(r.orbit?.count).toBe(2);
});

test("one notice when newly behind, none while still behind", async () => {
  const { work, other } = await setup();
  await pushTwo(other);
  const notices: string[] = [];
  // Each check fetches twice (running Orbit, then local main). Several more fetches after the first check prove the timer ran again while still behind.
  const fetch = spyOn(gitLib, "fetchBranch");
  const w = watchBehind({ cwd: work, dir: work, every: 30, notice: (t) => notices.push(t) });
  try {
    await w.ready;
    const first = fetch.mock.calls.length;
    await until(() => fetch.mock.calls.length >= first + 6);
  } finally {
    w.stop();
    fetch.mockRestore();
  }
  expect(notices.length).toBe(2);
  expect(notices[0]).toContain("Running Orbit is 2 commits behind origin/main");
  expect(notices[1]).toContain("Local main is 2 commits behind origin/main");
  expect(w.latest().main?.count).toBe(2);
});

test("status lines name Orbit, local main and the count", () => {
  const s: Status = { tasks: [], waiting: [], orchestrator: "idle", halted: false, needsYou: false, settled: true };
  const out = formatStatus({
    ...s,
    orbitBehind: { count: 3, branch: "main" },
    mainBehind: { count: 1, branch: "main" },
  });
  expect(out).toContain("Running Orbit is 3 commits behind origin/main");
  expect(out).toContain("Local main is 1 commit behind origin/main");
  expect(formatStatus(s)).not.toContain("behind");
});

test("a failed check between two behind ones adds no second notice", async () => {
  const { work, origin, other } = await setup();
  await pushTwo(other);
  const notices: string[] = [];
  const w = watchBehind({ cwd: work, dir: work, every: 30, notice: (t) => notices.push(t) });
  const until = async (done: () => boolean) => {
    while (!done()) await Bun.sleep(10);
  };
  await w.ready;
  await g(work, `remote set-url origin ${join(origin, "gone")}`);
  await until(() => !w.latest().main);
  await g(work, `remote set-url origin ${origin}`);
  await until(() => !!w.latest().main);
  w.stop();
  expect(notices.length).toBe(2);
});

test("an npm install inside another git repo gets no Orbit notice", async () => {
  const { work, other } = await setup();
  const installed = join(work, "node_modules/@olimorris/orbit");
  mkdirSync(installed, { recursive: true });
  await pushTwo(other);
  expect(await runningCommit(installed)).toBeUndefined();
  const notices: string[] = [];
  const w = watchBehind({ cwd: work, dir: installed, notice: (t) => notices.push(t) });
  await w.ready;
  w.stop();
  expect(w.latest().orbit).toBeUndefined();
  expect(notices).toEqual([expect.stringContaining("Local main is 2 commits behind")]);
});
