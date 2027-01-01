// The worker-resolved rebase on its own: a temp repo with an origin, a scripted worker, and fake checks. No engine.
import { afterAll, expect, test } from "bun:test";
import { $ } from "bun";
import { rm } from "node:fs/promises";
import { join } from "node:path";
import * as git from "../src/tasks/git.ts";
import { isOwned } from "../src/guard/owned.ts";
import type { Forge } from "../src/merge/forge.ts";
import { ChecksStillFail } from "../src/tasks/results/hand-in.ts";
import { Moves } from "../src/tasks/moves.ts";
import { Rebase, type RebaseRejoin, type RebaseTurn } from "../src/tasks/rebase.ts";
import { TaskStore, type Task } from "../src/tasks/store.ts";
import { fromSeed, initBare } from "./repo.ts";
import { tempDir } from "./temp.ts";

const dirs: string[] = [];
afterAll(async () => {
  for (const d of dirs) await rm(d, { recursive: true, force: true });
});
const tmp = async () => {
  const d = tempDir("orbit-rebase-");
  dirs.push(d);
  return d;
};

/** A handover pausing the work, as the engine's Paused is. */
class Handover extends Error {}

type Worker = (wt: string, turn: RebaseTurn) => Promise<void>;

/**
 * The task's branch, one commit ahead of main, both on a bare origin. A second clone stands for others landing work on
 * main. checks: what the checks find, given how many times they ran.
 */
async function setup(
  o: {
    owned?: string[];
    worker?: Worker;
    checks?: (runs: number, wt: string) => Promise<string[]> | string[];
    handover?: () => boolean;
  } = {},
) {
  const wt = await tmp();
  const bare = await tmp();
  const other = await tmp();
  await fromSeed("branch", [wt, bare, other], async (wt, bare, other) => {
    await initBare(bare!);
    await $`git init -q -b main && git config user.email t@t && git config user.name t && echo hi > README.md && echo a > a.txt && git add . && git commit -qm init`
      .cwd(wt!)
      .quiet();
    await $`git remote add origin ${bare} && git push -q origin main`.cwd(wt!).quiet();
    await $`git clone -q ${bare} ${other} && git config user.email o@o && git config user.name o`.cwd(other!).quiet();
    await $`git checkout -qb orbit/t1`.cwd(wt!).quiet();
  });
  const base = (await $`git rev-parse HEAD`.cwd(wt).text()).trim();
  const store = new TaskStore(await tmp());
  const task: Task = {
    id: "T1",
    title: "Change a",
    stage: "merge",
    status: "working",
    owned: o.owned ?? ["a.txt"],
    worktree: wt,
    branch: "orbit/t1",
    base,
  };
  await store.save(task);
  const turns: RebaseTurn[] = [];
  const thread: string[] = [];
  const notices: string[] = [];
  let runs = 0;
  const rebase: Rebase = new Rebase({
    store,
    moves: new Moves({
      repo: store.repo,
      store,
      on: { task: () => {}, card: () => {}, feed: () => {}, notice: () => {} },
      forge: {} as Forge,
      cleanUp: async () => {},
    }),
    on: { notice: (n) => notices.push(n), thread: (_id, text) => thread.push(text) },
    worker: {
      turn: async (_t, turn) => {
        turns.push(turn);
        await o.worker?.(wt, turn);
        return "Done.";
      },
    },
    widen: async (_t, files) => files,
    checks: {
      run: async () => {
        const n = runs++;
        return { problems: (await o.checks?.(n, wt)) ?? [], refused: ["a write to dist/a.js"] };
      },
      // As the engine commits: owned files, the extra ones, and what a rebase resolved outside the owned paths.
      commit: async (t, extra) => {
        const allowed = [...extra, ...(await rebase.resolvedOutside(t))];
        const files = (await git.dirtyFiles(wt)).filter((f) => isOwned(wt, f, t.owned) || allowed.includes(f));
        return git.commitFiles(wt, files, "fix: " + t.title);
      },
    },
    reload: { noTurns: () => false, handedOver: (e) => e instanceof Handover && !!o.handover?.() },
    maxRounds: 2,
  });
  /** A commit on the task's branch. */
  const mine = async (file: string, text: string) => {
    await Bun.write(join(wt, file), text);
    await $`git add . && git commit -qm mine`.cwd(wt).quiet();
  };
  /** Someone else's commit, landed on main on origin. */
  const theirs = async (file: string, text: string) => {
    await Bun.write(join(other, file), text);
    await $`git add . && git commit -qm theirs && git push -q origin main`.cwd(other).quiet();
  };
  const read = (file: string) => Bun.file(join(wt, file)).text();
  const head = async () => (await $`git rev-parse HEAD`.cwd(wt).text()).trim();
  const log = async () => (await $`git log --format=%s`.cwd(wt).text()).trim().split("\n");
  return {
    wt,
    bare,
    other,
    store,
    task,
    rebase,
    turns,
    thread,
    notices,
    mine,
    theirs,
    read,
    head,
    log,
    runs: () => runs,
  };
}

/** A worker that resolves each conflict by writing "both". */
const resolves: Worker = async (wt, turn) => {
  if (turn.flow.then === "conflict") for (const f of turn.flow.files) await Bun.write(join(wt, f), "both\n");
};

test("a clean rebase replays the task's commits onto origin's branch, with no worker turn and no checks", async () => {
  const h = await setup();
  await h.mine("a.txt", "mine\n");
  await h.theirs("b.txt", "theirs\n");
  expect(await h.rebase.onto(h.task, "main")).toBe(true);
  expect(await h.log()).toEqual(["mine", "theirs", "init"]);
  expect(h.task.base).toBe((await $`git rev-parse origin/main`.cwd(h.wt).text()).trim());
  expect(h.turns).toEqual([]);
  expect(h.runs()).toBe(0);
  expect(await h.rebase.unchecked(h.task)).toEqual([]);
});

test("with origin's branch still at the task's base, the branch and its uncommitted files stay as they are", async () => {
  const h = await setup();
  await h.mine("a.txt", "mine\n");
  await Bun.write(join(h.wt, "README.md"), "edited\n");
  const head = await h.head(),
    base = h.task.base;
  expect(await h.rebase.onto(h.task, "main")).toBe(true);
  expect(await h.head()).toBe(head);
  expect(h.task.base).toBe(base);
  expect(await h.read("README.md")).toBe("edited\n");
  expect(h.turns).toEqual([]);
  // Origin's branch is read again each time, so a commit that lands later is seen.
  await h.theirs("b.txt", "theirs\n");
  expect(await h.rebase.onto(h.task, "main")).toBe(true);
  expect(await h.log()).toEqual(["mine", "theirs", "init"]);
  expect(await h.read("README.md")).toBe("edited\n");
});

test("a conflict goes to the worker, the rebase carries on, and the checks run once it's resolved", async () => {
  const h = await setup({ worker: resolves });
  await h.mine("a.txt", "mine\n");
  await h.theirs("a.txt", "theirs\n");
  expect(await h.rebase.onto(h.task, "main")).toBe(true);
  expect(h.turns).toHaveLength(1);
  expect(h.turns[0]!).toMatchObject({
    extra: ["a.txt"],
    joined: false,
    flow: { then: "conflict", onto: "origin/main", files: ["a.txt"], round: 0 },
  });
  expect(h.turns[0]!.prompt).toContain("conflict markers: a.txt");
  expect(await h.read("a.txt")).toBe("both\n");
  expect(await git.rebasing(h.wt)).toBe(false);
  expect(await h.log()).toEqual(["mine", "theirs", "init"]);
  expect(h.runs()).toBe(1);
  // The checks passed, so nothing is owed.
  expect(await h.rebase.unchecked(h.task)).toEqual([]);
});

test("a worker that leaves conflict markers fails the rebase, and the branch stays as it was", async () => {
  const h = await setup();
  await h.mine("a.txt", "mine\n");
  await h.theirs("a.txt", "theirs\n");
  const before = await h.head();
  await expect(h.rebase.onto(h.task, "main")).rejects.toThrow("The worker left conflict markers in a.txt");
  expect(await git.rebasing(h.wt)).toBe(false);
  expect(await h.head()).toBe(before);
  expect(await h.read("a.txt")).toBe("mine\n");
  expect(await git.dirtyFiles(h.wt)).toEqual([]);
});

test("checks that still fail after the worker's fix rounds throw, and stay owed", async () => {
  const h = await setup({ worker: resolves, checks: () => ["`ci` failed"] });
  await h.mine("a.txt", "mine\n");
  await h.theirs("a.txt", "theirs\n");
  const stop = await h.rebase.onto(h.task, "main").catch((e) => e);
  expect(stop).toBeInstanceOf(ChecksStillFail);
  expect(stop.message).toStartWith("Checks still fail after rebasing orbit/t1 and 2 fix rounds");
  expect(stop.refused).toEqual(["a write to dist/a.js"]);
  expect(h.turns.map((t) => t.flow.then)).toEqual(["conflict", "rebaseCheck", "rebaseCheck"]);
  expect(h.turns[1]!).toMatchObject({ extra: ["a.txt"], joined: false, flow: { then: "rebaseCheck", round: 0 } });
  expect(h.turns[1]!.prompt).toContain("`ci` failed");
  expect(h.runs()).toBe(3);
  // The rebase itself finished. A retry or an update of the PR runs the checks again.
  expect(await git.rebasing(h.wt)).toBe(false);
  expect(await h.rebase.unchecked(h.task)).toEqual(["a.txt"]);
});

test("a file resolved outside the owned paths is reported, and the next commit may include it", async () => {
  const h = await setup({ worker: resolves });
  await h.mine("README.md", "mine\n");
  await h.theirs("README.md", "theirs\n");
  expect(await h.rebase.onto(h.task, "main")).toBe(true);
  expect(await h.rebase.resolvedOutside(h.task)).toEqual(["README.md"]);
  // A later turn changes it again: the commit takes it, as it takes an owned file.
  await Bun.write(join(h.wt, "README.md"), "later\n");
  await Bun.write(join(h.wt, "c.txt"), "not owned\n");
  await h.rebase.commit(h.task);
  expect(await $`git show HEAD:README.md`.cwd(h.wt).text()).toBe("later\n");
  expect(await git.dirtyFiles(h.wt)).toEqual(["c.txt"]);
});

test("in a conflict turn, what was already uncommitted stays and what the worker changes elsewhere is put back", async () => {
  const h = await setup({
    worker: async (wt, turn) => {
      await resolves(wt, turn);
      await Bun.write(join(wt, "new folder/not mine.txt"), "x\n");
    },
  });
  await h.mine("a.txt", "mine\n");
  await h.theirs("a.txt", "theirs\n");
  await Bun.write(join(h.wt, "from setup.txt"), "setup\n");
  expect(await h.rebase.onto(h.task, "main")).toBe(true);
  expect(h.turns[0]!.flow).toMatchObject({ dirty: expect.arrayContaining(["a.txt", "from setup.txt"]) });
  expect(await git.dirtyFiles(h.wt)).toEqual(["from setup.txt"]);
});

test("a worker that commits or pushes in a conflict turn fails the rebase, and the branch stays as it was", async () => {
  const commits: Worker = async (wt, turn) => {
    await resolves(wt, turn);
    await $`git add a.txt && git commit -qm sneaky`.cwd(wt).quiet();
  };
  const pushes: Worker = async (wt, turn) => {
    await resolves(wt, turn);
    await $`git push -q origin HEAD:refs/heads/orbit/t1`.cwd(wt).quiet();
  };
  for (const [worker, why] of [
    [commits, "The worker moved the branch orbit/t1"],
    [pushes, "The worker pushed orbit/t1"],
  ] as const) {
    const h = await setup({ worker });
    await h.mine("a.txt", "mine\n");
    await h.theirs("a.txt", "theirs\n");
    const before = await h.head();
    await expect(h.rebase.onto(h.task, "main")).rejects.toThrow(why);
    expect(await git.rebasing(h.wt)).toBe(false);
    expect(await h.head()).toBe(before);
  }
});

test("a branch whose origin copy has commits the task lacks isn't rebased or pushed", async () => {
  const h = await setup();
  await h.mine("a.txt", "mine\n");
  await $`git push -q -u origin orbit/t1`.cwd(h.wt).quiet();
  // Someone else pushes to the task's branch on origin.
  await $`git fetch -q origin && git checkout -q orbit/t1 && echo extra > d.txt && git add . && git commit -qm extra && git push -q origin orbit/t1`
    .cwd(h.other)
    .quiet();
  const pushed = (await $`git rev-parse orbit/t1`.cwd(h.other).text()).trim();
  expect(await h.rebase.originKept(h.task)).toBe(false);
  expect(h.thread).toEqual([
    "orbit/t1 on origin has commits the task's branch lacks, so Orbit didn't rebase the PR or push to it. It stays as it was.",
  ]);
  expect((await $`git ls-remote origin orbit/t1`.cwd(h.wt).text()).split("\t")[0]).toBe(pushed);
  // One that only lags behind the task's branch is fine.
  const fresh = await setup();
  await fresh.mine("a.txt", "mine\n");
  await $`git push -q -u origin orbit/t1`.cwd(fresh.wt).quiet();
  await fresh.mine("a.txt", "more\n");
  expect(await fresh.rebase.originKept(fresh.task)).toBe(true);
});

test("after a reload in the conflict turn, the rebase carries on from it without a new prompt", async () => {
  // The old Orbit hands over during the worker's turn: the rebase stays stopped.
  let paused = true;
  const h = await setup({
    handover: () => true,
    worker: async (wt, turn) => {
      if (paused) throw new Handover("Orbit is reloading");
      await resolves(wt, turn);
    },
  });
  await h.mine("a.txt", "mine\n");
  await h.theirs("a.txt", "theirs\n");
  await expect(h.rebase.onto(h.task, "main")).rejects.toBeInstanceOf(Handover);
  expect(await git.rebasing(h.wt)).toBe(true);
  // The new Orbit rejoins with the turn as it was saved. The worker resolves it in the running turn.
  paused = false;
  const saved = h.turns[0]!.flow as RebaseRejoin;
  expect(await h.rebase.onto(h.task, "main", saved)).toBe(true);
  expect(h.turns).toHaveLength(2);
  expect(h.turns[1]!).toMatchObject({ joined: true, flow: { then: "conflict", round: 0, files: ["a.txt"] } });
  expect(await git.rebasing(h.wt)).toBe(false);
  expect(await h.log()).toEqual(["mine", "theirs", "init"]);
  expect(await h.read("a.txt")).toBe("both\n");
  expect(h.runs()).toBe(1);
  expect(await h.rebase.unchecked(h.task)).toEqual([]);
});

test("after a reload in a turn fixing the checks, the checks carry on from the next round", async () => {
  const h = await setup({ worker: resolves, checks: (runs) => (runs === 0 ? ["`ci` failed"] : []) });
  await h.mine("a.txt", "mine\n");
  await h.theirs("a.txt", "theirs\n");
  expect(await h.rebase.onto(h.task, "main")).toBe(true);
  expect(h.turns.map((t) => t.flow.then)).toEqual(["conflict", "rebaseCheck"]);
  // As if Orbit reloaded during that rebaseCheck turn: the checks are still owed, and the saved turn rejoins.
  await h.store.write("T1", "rebase.json", JSON.stringify(["a.txt"]));
  const before = await h.head();
  const saved: RebaseRejoin = { then: "rebaseCheck", round: 0, extra: ["a.txt"] };
  await h.rebase.checks(h.task, saved);
  expect(h.turns).toHaveLength(3);
  expect(h.turns[2]!).toMatchObject({ prompt: "", extra: ["a.txt"], joined: true, flow: saved });
  expect(h.runs()).toBe(3);
  expect(await h.head()).toBe(before);
  expect(await h.rebase.unchecked(h.task)).toEqual([]);
});

test("an owned path renamed on main during the worker's turn counts under its new name", async () => {
  let h: Awaited<ReturnType<typeof setup>>;
  h = await setup({
    worker: async (wt, turn) => {
      await resolves(wt, turn);
      await Bun.write(join(wt, "new.txt"), "x\n");
      await h.store.change("T1", () => ({ owned: ["a.txt", "new.txt"] }));
    },
  });
  await h.mine("a.txt", "mine\n");
  await h.theirs("a.txt", "theirs\n");
  expect(await h.rebase.onto(h.task, "main")).toBe(true);
  expect(await h.read("new.txt")).toBe("x\n");
  expect(await h.rebase.resolvedOutside(h.task)).toEqual([]);
  expect((await h.store.load("T1"))!.owned).toEqual(["a.txt", "new.txt"]);
});
