// The watch on main after a merge, on its own with a fake forge and clock, then in the merge stage and the engine.
import { expect, test } from "bun:test";
import { $ } from "bun";
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { defaultWorkflow } from "../src/config/workflow.ts";
import { halt, lift } from "../src/halt/state.ts";
import type { BranchCheck, Forge, WorkflowRerun } from "../src/merge/forge.ts";
import { MainWatch, mainWatchFile, type MainBreakage, type WatchPolicy } from "../src/merge/main-watch.ts";
import { fakeAgents, harness, repoWithOrigin, setUpEngine, until } from "./fixtures/engine.ts";
import { PR, setup, setUpMergeStage } from "./fixtures/merge-stage.ts";

setUpEngine();
setUpMergeStage();

const MINUTE = 60_000;
type State = BranchCheck["state"];

/** The required check, as a GitHub Actions run. */
const ci = (state: State): BranchCheck => ({ name: "ci", state, workflowRun: "12" });
/** A required check from outside GitHub Actions. */
const lint = (state: State): BranchCheck => ({ name: "lint", state });
const pr = (task: string) => `https://example.test/pr/${task.slice(1)}`;

type Setup = {
  rerun?: () => WorkflowRerun;
  fixFails?: boolean;
  required?: () => string[] | undefined;
};

/** A watch over a repo with a real origin. main is what GitHub says of its newest commit. */
async function watching(o: Setup = {}) {
  const repo = await repoWithOrigin();
  const main = { sha: "before", checks: [ci("pass")] };
  const calls = { readings: 0, required: 0, reruns: [] as string[][] };
  /** Each PR's merge commit, as GitHub gives it. */
  const mergeCommits = new Map<string, string>();
  const fixes: MainBreakage[] = [];
  const updates: string[] = [];
  const clock = { now: 1_000_000 };
  const reload = { draining: false, closing: false };
  /** The open main-fix task. */
  const fix: { open?: { id: string } } = {};
  /** Runs while the fix task is being created. */
  const during: { fix?: () => void } = {};
  const forge: Pick<Forge, "view" | "required" | "branchChecks" | "rerunWorkflows"> = {
    view: async (_c, url) => ({ state: "MERGED", checks: [], mergeCommit: mergeCommits.get(url) }),
    required: async () => {
      calls.required++;
      return o.required ? o.required() : ["ci"];
    },
    branchChecks: async () => {
      calls.readings++;
      return { sha: main.sha, checks: [...main.checks] };
    },
    rerunWorkflows: async (_c, runs) => {
      calls.reruns.push(runs);
      return o.rerun?.() ?? { result: "started" };
    },
  };
  const start = () =>
    new MainWatch({
      repo,
      forge,
      reload,
      openFix: async () => fix.open,
      fixMain: async (breakage) => {
        fixes.push(breakage);
        during.fix?.();
        if (o.fixFails) return undefined;
        fix.open ??= { id: `T${90 + fixes.length}` };
        return fix.open;
      },
      wakeOrchestrator: (text) => updates.push(text),
      now: () => clock.now,
    });
  const h = {
    repo,
    calls,
    fixes,
    updates,
    reload,
    fix,
    during,
    forge,
    watch: start(),
    /** The next Orbit takes over. */
    restart: () => {
      h.watch = start();
    },
    /** Orbit saw this task's PR merge, as commit `sha`. */
    merge: (task: string, sha: string, policy: Partial<WatchPolicy> = {}, base = "main") => {
      mergeCommits.set(pr(task), sha);
      h.watch.merged({ task, pr: pr(task), base, head: `head-${task}` }, { checkRetries: 0, ...policy });
    },
    /** main's newest commit is now `sha`. */
    at: (sha: string, ...checks: BranchCheck[]) => Object.assign(main, { sha, checks }),
    /** The minutes pass, and the timer looks once. */
    tick: async (minutes = 1) => {
      clock.now += minutes * MINUTE;
      await h.watch.look();
    },
    saved: () => JSON.parse(readFileSync(mainWatchFile(repo), "utf8")),
  };
  return h;
}

const headOf = async (repo: string) => (await $`git rev-parse main`.cwd(repo).text()).trim();

/** Commits to main and pushes it. Returns the new commit. */
async function pushCommit(repo: string, name: string): Promise<string> {
  await $`git commit -q --allow-empty -m ${name} && git push -q origin main`.cwd(repo).quiet();
  return headOf(repo);
}

test("after a merge the required checks are followed until they finish, and a pass says nothing", async () => {
  const h = await watching();
  h.merge("T1", "c1");
  h.at("c1", ci("pending"), { name: "optional", state: "fail" });
  await h.tick();
  await h.tick();
  expect(h.calls.readings).toBe(2);
  h.at("c1", ci("pass"), { name: "optional", state: "fail" });
  await h.tick();
  expect(h.saved()).toMatchObject({ merges: [], lastGood: "c1" });
  await h.tick();
  expect(h.calls).toMatchObject({ readings: 3, required: 1 });
  expect(h.updates).toEqual([]);
  expect(h.fixes).toEqual([]);
});

test("a reading of the commit from before the merge never counts", async () => {
  const h = await watching();
  const before = await headOf(h.repo);
  const merged = await pushCommit(h.repo, "merge");
  h.merge("T1", merged);
  h.at(before, ci("fail"));
  await h.tick();
  expect(h.updates).toEqual([]);
  expect(h.saved().merges).toHaveLength(1);
  h.at(merged, ci("pass"));
  await h.tick();
  expect(h.saved()).toMatchObject({ merges: [], lastGood: merged });
  expect(h.updates).toEqual([]);
});

test("a PR with no merge commit on GitHub is looked for by its own head", async () => {
  const h = await watching();
  const pushed = await pushCommit(h.repo, "pushed to main");
  h.watch.merged({ task: "T1", pr: pr("T1"), base: "main", head: pushed }, { checkRetries: 0 });
  h.at(pushed, ci("fail"));
  await h.tick();
  expect(h.updates).toHaveLength(1);
});

test("a merge that was taken off the branch is dropped after 15 minutes", async () => {
  const h = await watching();
  const before = await headOf(h.repo);
  h.merge("T1", await pushCommit(h.repo, "merge"));
  h.at(before, ci("fail"));
  await h.tick(14);
  expect(h.saved().merges).toHaveLength(1);
  await h.tick();
  expect(existsSync(mainWatchFile(h.repo))).toBe(false);
  expect(h.updates).toEqual([]);
});

test("a merge commit that git never got is dropped after 15 minutes, and a later merge is still judged", async () => {
  const h = await watching();
  h.merge("T1", "f".repeat(40));
  const later = await pushCommit(h.repo, "T2");
  h.merge("T2", later);
  h.at(later, ci("fail"));
  await h.tick(14);
  expect(h.updates).toEqual([]);
  expect(h.saved().merges).toHaveLength(2);
  await h.tick();
  await h.tick();
  expect(h.updates).toHaveLength(1);
  expect(h.updates[0]).toContain(`: T2 (${pr("T2")}).`);
});

test("a merge commit git hasn't got is waited for while origin can't be fetched", async () => {
  const h = await watching();
  h.merge("T1", "f".repeat(40));
  h.at(await headOf(h.repo), ci("fail"));
  // The branch is read once first, so only the fetch fails.
  await h.tick();
  await $`git remote set-url origin /nowhere/at/all`.cwd(h.repo).quiet();
  await h.tick(20);
  expect(h.saved().merges).toHaveLength(1);
});

test("a required check that hasn't appeared counts as pending for 15 minutes, then is left out", async () => {
  const h = await watching({ required: () => ["ci", "e2e"] });
  h.merge("T1", "c1");
  h.at("c1", ci("fail"));
  await h.tick();
  await h.tick(14);
  expect(h.updates).toEqual([]);
  await h.tick();
  expect(h.updates).toHaveLength(1);
  expect(h.fixes[0]!.checks).toEqual(["ci"]);
});

test("a check that passes after its rerun tells nobody and creates nothing", async () => {
  const h = await watching();
  h.merge("T1", "c1", { checkRetries: 1 });
  h.at("c1", ci("fail"));
  await h.tick();
  expect(h.calls.reruns).toEqual([["12"]]);
  h.at("c1", ci("pending"));
  await h.tick();
  h.at("c1", ci("pass"));
  await h.tick();
  expect(h.saved().lastGood).toBe("c1");
  expect(h.updates).toEqual([]);
  expect(h.fixes).toEqual([]);
});

test("a check is rerun as often as the merged task's lifecycle says, then reported once", async () => {
  const h = await watching();
  h.merge("T1", "c1", { checkRetries: 2 });
  h.at("c1", ci("fail"));
  for (let i = 0; i < 5; i++) await h.tick();
  expect(h.calls.reruns).toHaveLength(2);
  expect(h.updates).toHaveLength(1);
});

test("a rerun waits for the check's workflow to end, and the wait uses no rerun", async () => {
  let ended = false;
  const h = await watching({ rerun: () => ({ result: ended ? "started" : "still-running" }) });
  h.merge("T1", "c1", { checkRetries: 1 });
  h.at("c1", ci("fail"));
  await h.tick();
  await h.tick();
  expect(h.updates).toEqual([]);
  ended = true;
  await h.tick();
  expect(h.saved().current.commit.reruns).toBe(1);
  await h.tick();
  expect(h.updates).toHaveLength(1);
});

test("a failed check that can't be rerun counts as a breakage", async () => {
  const refused = await watching({ rerun: () => ({ result: "refused", why: "no permission" }) });
  refused.merge("T1", "c1", { checkRetries: 1 });
  refused.at("c1", ci("fail"));
  await refused.tick();
  expect(refused.updates).toHaveLength(1);

  const notActions = await watching({ required: () => ["lint"] });
  notActions.merge("T1", "c1", { checkRetries: 1 });
  notActions.at("c1", lint("fail"));
  await notActions.tick();
  expect(notActions.calls.reruns).toEqual([]);
  expect(notActions.updates).toHaveLength(1);
});

test("the update names the checks, the commit, the merges since the last good one and the fix task", async () => {
  const h = await watching();
  h.merge("T1", "c1");
  h.at("c1", ci("pass"));
  await h.tick();
  h.merge("T2", "c2");
  h.merge("T3", "c2");
  h.at("c2", ci("fail"));
  await h.tick();
  expect(h.updates).toEqual([
    `main is broken: required check ci fails on its newest commit, c2. Merged since the last good commit, c1: T2 (${pr("T2")}), T3 (${pr("T3")}). T91 is the task to fix it.`,
  ]);
  expect(h.fixes[0]).toMatchObject({ lastGood: "c1", merges: [{ task: "T2" }, { task: "T3" }] });
});

test("the update still goes out when the fix task can't be created, and says so", async () => {
  const h = await watching({ fixFails: true });
  h.merge("T1", "c1");
  h.at("c1", ci("fail"));
  await h.tick();
  await h.tick();
  expect(h.updates).toHaveLength(1);
  expect(h.updates[0]).toContain("Orbit couldn't create a task to fix it");
});

test("while the fix task is open, only a check not yet reported sends another update", async () => {
  const h = await watching({ required: () => ["ci", "lint"] });
  h.merge("T1", "c1");
  h.at("c1", ci("fail"), lint("pass"));
  await h.tick();
  h.merge("T2", "c2");
  h.at("c2", ci("fail"), lint("pass"));
  await h.tick();
  expect(h.updates).toHaveLength(1);
  h.merge("T3", "c3");
  h.at("c3", ci("fail"), lint("fail"));
  await h.tick();
  expect(h.updates).toHaveLength(2);
  for (const part of ["checks ci, lint fail", "T1", "T2", "T3", "T91"]) expect(h.updates[1]).toContain(part);
  // The fix merged, and it didn't help.
  h.fix.open = undefined;
  h.merge("T91", "c4");
  h.at("c4", ci("fail"), lint("pass"));
  await h.tick();
  expect(h.updates).toHaveLength(3);
});

test("a judged commit isn't judged again after its fix task is dropped, or for a merge seen late", async () => {
  const h = await watching();
  h.merge("T1", "c1");
  h.at("c1", ci("fail"));
  await h.tick();
  h.fix.open = undefined;
  await h.tick();
  expect(h.calls.readings).toBe(1);
  h.merge("T2", "c1");
  await h.tick();
  await h.tick();
  expect(h.calls.readings).toBe(2);
  expect(h.updates).toHaveLength(1);
  expect(h.fixes).toHaveLength(1);
});

test("when main moves during a watch, the new commit is followed and every merge stays listed", async () => {
  const h = await watching();
  const first = await pushCommit(h.repo, "T1");
  h.merge("T1", first, { checkRetries: 1 });
  h.at(first, ci("fail"));
  await h.tick();
  expect(h.calls.reruns).toHaveLength(1);
  // A push with no Orbit merge. The new commit has reruns of its own.
  const second = await pushCommit(h.repo, "someone's push");
  h.at(second, ci("fail"));
  await h.tick();
  expect(h.calls.reruns).toHaveLength(2);
  const third = await pushCommit(h.repo, "T2");
  h.merge("T2", third);
  h.at(third, ci("pending"));
  await h.tick();
  expect(h.updates).toEqual([]);
  h.at(third, ci("fail"));
  await h.tick();
  await h.tick();
  expect(h.updates).toHaveLength(1);
  expect(h.updates[0]).toContain(third);
  expect(h.updates[0]).toContain(`T1 (${pr("T1")}), T2 (${pr("T2")})`);
});

test("many merges share one timer, and nothing is read with none to watch", async () => {
  const h = await watching();
  const stop = h.watch.watch(5, () => true);
  try {
    await Bun.sleep(50);
    expect(h.calls.readings).toBe(0);
    h.at("c1", ci("pass"));
    for (const task of ["T1", "T2", "T3"]) h.merge(task, "c1");
    await until(() => h.saved().lastGood === "c1");
    await Bun.sleep(50);
    expect(h.calls).toMatchObject({ readings: 1, required: 1 });
  } finally {
    stop();
  }
});

const noRequiredNames: [string, () => string[] | undefined][] = [
  ["the branch requires no checks", () => []],
  ["the required checks can't be read", () => undefined],
  [
    "reading the required checks throws",
    () => {
      throw new Error("offline");
    },
  ],
];
for (const [what, required] of noRequiredNames) {
  test(`nothing is read, created or reported when ${what}`, async () => {
    const h = await watching({ required });
    h.merge("T1", "c1");
    h.at("c1", ci("fail"));
    await h.tick();
    await h.tick();
    expect(h.calls).toMatchObject({ readings: 0, required: 1 });
    expect(h.updates).toEqual([]);
    expect(h.fixes).toEqual([]);
    expect(existsSync(mainWatchFile(h.repo))).toBe(false);
  });
}

test("nothing is created or reported when no required check appears", async () => {
  const h = await watching();
  h.merge("T1", "c1");
  h.at("c1", { name: "optional", state: "fail" });
  await h.tick();
  await h.tick(15);
  await h.tick();
  expect(h.calls.readings).toBe(2);
  expect(h.updates).toEqual([]);
  expect(h.fixes).toEqual([]);
});

test("nothing is watched with a forge that can't read a branch, or for a PR merged into another branch", async () => {
  const stacked = await watching();
  stacked.merge("T1", "c1", {}, "orbit/t0");
  await stacked.tick();
  expect(stacked.calls).toMatchObject({ readings: 0, required: 0 });
  expect(existsSync(mainWatchFile(stacked.repo))).toBe(false);

  const blind = await watching();
  blind.forge.branchChecks = undefined;
  blind.merge("T1", "c1");
  expect(existsSync(mainWatchFile(blind.repo))).toBe(false);
});

test("the lifecycle's requiredChecks win over GitHub's", async () => {
  const h = await watching();
  h.merge("T1", "c1", { requiredChecks: ["lint"] });
  h.at("c1", ci("fail"), lint("pass"));
  await h.tick();
  expect(h.calls.required).toBe(0);
  expect(h.saved().lastGood).toBe("c1");
});

test("the next Orbit carries on with the reruns used, the last good commit and the merges", async () => {
  const h = await watching();
  h.merge("T1", "c1");
  h.at("c1", ci("pass"));
  await h.tick();
  h.merge("T2", "c2", { checkRetries: 1 });
  h.at("c2", ci("fail"));
  await h.tick();
  expect(h.calls.reruns).toHaveLength(1);
  h.restart();
  await h.tick();
  expect(h.calls.reruns).toHaveLength(1);
  // Once for each of the two watches.
  expect(h.calls.required).toBe(2);
  expect(h.updates).toHaveLength(1);
  expect(h.updates[0]).toContain("since the last good commit, c1: T2 (");
});

test("a reload that lands while the fix is being created leaves the update to the next Orbit", async () => {
  const h = await watching();
  h.merge("T1", "c1");
  h.at("c1", ci("fail"));
  h.during.fix = () => {
    h.reload.draining = true;
  };
  await h.tick();
  expect(h.fix.open).toEqual({ id: "T91" });
  expect(h.updates).toEqual([]);
  h.during.fix = undefined;
  h.reload.draining = false;
  h.restart();
  await h.tick();
  expect(h.updates).toHaveLength(1);
  expect(h.updates[0]).toContain("T91 is the task to fix it");
});

test("a failure inside the watch, or a damaged file, is never thrown", async () => {
  const h = await watching();
  h.merge("T1", "c1");
  const { branchChecks } = h.forge;
  h.forge.branchChecks = async () => {
    throw new Error("gh broke");
  };
  await h.tick();
  h.forge.branchChecks = branchChecks;
  h.at("c1", ci("pass"));
  await h.tick();
  expect(h.saved().lastGood).toBe("c1");
  writeFileSync(mainWatchFile(h.repo), "not json");
  h.merge("T2", "c2");
  expect(h.saved().merges).toHaveLength(1);
});

// In the merge stage.

/** T1 merges with its checks passing, and ci then fails on the commit that made. outside: you merged it on GitHub. */
async function mergedThenBroken(o: { outside?: boolean } = {}) {
  const h = await setup({
    main: () => "fail",
    merge: { maxRisk: o.outside ? "none" : "high" },
    view: () => ({ mergeCommit: "mainsha", ...(o.outside ? { state: "MERGED" } : {}) }),
  });
  await h.stage.run(h.task);
  expect((await h.load()).status).toBe("done");
  expect(h.news.some((text) => text.includes("is broken"))).toBe(false);
  return h;
}

/** Runs the stage's watch until the orchestrator has heard this. */
async function watchUntilTold(h: Awaited<ReturnType<typeof setup>>, text: string) {
  const stop = h.stage.watchMain(5, () => true);
  try {
    await until(() => h.news.some((news) => news.includes(text)));
  } finally {
    stop();
  }
}

for (const outside of [false, true]) {
  const how = outside ? "by you on GitHub with maxRisk none" : "by Orbit";
  test(`a PR merged ${how} that leaves main broken gets one fix task, and stays done`, async () => {
    const h = await mergedThenBroken({ outside });
    await watchUntilTold(h, "T2 is the task to fix it");
    expect(await h.load("T2")).toMatchObject({ mainFix: true, title: "Fix the broken main: ci" });
    const brief = (await h.store.read("T2", "brief.md"))!;
    for (const part of ["check ci fails", "mainsha", `T1: ${PR}`]) expect(brief).toContain(part);
    expect(h.notices.at(-1)).toContain("Orbit created T2 to fix it");
    const said = [brief, ...h.news, ...h.notices, ...h.thread];
    expect(said.filter((text) => /waits? for|waiting for/i.test(text))).toEqual([]);
    const merged = await h.load();
    expect(merged.status).toBe("done");
    expect(merged.heldBy).toBeUndefined();
  });
}

test("the watch reuses an open fix task", async () => {
  const h = await mergedThenBroken();
  await h.store.save({ id: "T9", title: "fix", stage: "build", status: "working", owned: [], mainFix: true });
  await watchUntilTold(h, "T9 is the task to fix it");
  expect((await h.store.list()).filter((t) => t.mainFix)).toHaveLength(1);
});

test("a PR that finds the breakage after the watch is held for the watch's fix task", async () => {
  let prCheck: "pass" | "fail" = "pass";
  const h = await setup({ main: () => "fail", ci: () => prCheck, view: () => ({ mergeCommit: "mainsha" }) });
  await h.stage.run(h.task);
  await watchUntilTold(h, "T2 is the task to fix it");
  prCheck = "fail";
  const other = { ...h.task, id: "T7", pr: "https://example.test/pr/7" };
  await h.store.save(other);
  await h.store.write("T7", "review.json", (await h.store.read("T1", "review.json"))!);
  await h.stage.run(other);
  expect(await h.load("T7")).toMatchObject({ status: "working", heldBy: "T2" });
  expect((await h.store.list()).filter((t) => t.mainFix)).toHaveLength(1);
});

test("a merge that can't be recorded still finishes the task", async () => {
  const h = await setup({ main: () => "fail" });
  // A folder where the file goes makes the save fail.
  await $`mkdir -p ${mainWatchFile(h.repo)}/in-the-way`.quiet();
  await h.stage.run(h.task);
  expect((await h.load()).status).toBe("done");
  expect(h.asked.some((asked) => asked.startsWith("merged T1"))).toBe(true);
});

// In the engine.

test("the engine watches after resume(), pauses while halted, and the next engine reports with nothing else running", async () => {
  const repo = await repoWithOrigin();
  const main: { state: State; readings: number } = { state: "pending", readings: 0 };
  let merged = false;
  const forge: Forge = {
    open: async () => PR,
    view: async () => ({
      state: merged ? "MERGED" : "OPEN",
      sha: "abc123",
      base: "main",
      checks: [{ name: "ci", state: "pass" }],
      mergeCommit: merged ? "mainsha" : undefined,
    }),
    required: async () => ["ci"],
    merge: async () => {
      merged = true;
      return undefined;
    },
    close: async () => undefined,
    branchChecks: async () => {
      main.readings++;
      return { sha: "mainsha", checks: [{ name: "ci", state: main.state }] };
    },
  };
  const merge = { ...defaultWorkflow.merge, maxRisk: "high" as const, checkRetries: 0 };
  const limits = { checkWait: { total: 0, every: 1 }, mainCheckEvery: 10 };
  const start = () =>
    harness(repo, fakeAgents({ write: ["src/a.ts"] }), 3, undefined, {}, forge, [], { merge }, undefined, limits);

  const old = start();
  await old.engine.resume();
  await old.engine.createTask({ title: "Add a", brief: "x", owned: ["src"] });
  await old.engine.decide(await old.specCard("T1"), "approve");
  await until(() => main.readings > 1);
  // main's check is still running, and the task doesn't wait for it.
  await until(() => old.tasks.get("T1")?.status === "done");

  halt(repo);
  await Bun.sleep(100);
  const whileHalted = main.readings;
  await Bun.sleep(100);
  expect(main.readings).toBe(whileHalted);
  lift(repo);
  await until(() => main.readings > whileHalted);

  await old.engine.handOver();
  await Bun.sleep(100);
  const afterHandover = main.readings;
  main.state = "fail";
  await Bun.sleep(100);
  expect(main.readings).toBe(afterHandover);

  const next = start();
  await Bun.sleep(100);
  expect(main.readings).toBe(afterHandover);
  await next.engine.resume();
  const told = () => next.woke.find(({ text }) => text.includes("main is broken"));
  await until(() => !!told());
  expect(told()!.text).toContain("T2 is the task to fix it");
  expect(await next.store.load("T2")).toMatchObject({ mainFix: true });
  expect((await next.store.load("T1"))!.status).toBe("done");
});
