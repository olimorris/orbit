// Checks that fail: reruns, fix rounds, a broken main and the red-green proof.
import { expect, test } from "bun:test";
import { $ } from "bun";
import { existsSync, readFileSync, realpathSync } from "node:fs";
import { join } from "node:path";
import { Engine, type Card, type StartAgent } from "../src/tasks/engine.ts";
import { TaskStore, type Task } from "../src/tasks/store.ts";
import { defaultWorkflow } from "../src/config/workflow.ts";
import type { Forge } from "../src/merge/forge.ts";
import { prune, prunePlan } from "../src/commands/prune.ts";
import { withStages } from "./fixtures/lifecycle.ts";
import {
  setUpEngine,
  until,
  offline,
  serve,
  tempRepo,
  fakeAgents,
  harness,
  stepHarness,
  runsFile,
  repoWithOrigin,
} from "./fixtures/engine.ts";
import { tempDir } from "./temp.ts";

setUpEngine();

test("a failing check is saved with its command and error lines, and a passing run clears it", async () => {
  const repo = await tempRepo();
  // Always fails: the task comes to you with the evidence on its record.
  const cmd =
    "test -f a.txt || exit 0; echo 'error: first problem' >&2; echo noise; echo 'FAIL second problem'; exit 1";
  const failing = stepHarness(repo, { done: { ...defaultWorkflow.done, checks: [cmd] } }, []);
  const t = await failing.engine.createTask({ title: "Add a", brief: "Make a", owned: ["a.txt"] });
  await until(() => failing.tasks.get(t.id)?.status === "needs-you");
  const saved = (await failing.store.load(t.id))!;
  expect(saved.failure).toEqual({ cmd, lines: ["FAIL second problem", "error: first problem"] });
  expect(saved.rounds).toBe(2);
  // Fails once, then passes: the failure is gone when the check passes.
  const repo2 = await tempRepo();
  // Each worker turn adds a line to a.txt, so the first round fails and the second passes.
  const once = stepHarness(
    repo2,
    {
      done: {
        ...defaultWorkflow.done,
        checks: ["test ! -f a.txt || test $(wc -l < a.txt) -ge 2 || { echo 'error: once' >&2; exit 1; }"],
      },
    },
    [],
  );
  const u = await once.engine.createTask({ title: "Add a", brief: "Make a", owned: ["a.txt"] });
  // It passes after the fix round, so the task moves on. This repo has no remote, so it finishes on its branch.
  await until(() => once.tasks.get(u.id)?.status === "done");
  const after = (await once.store.load(u.id))!;
  expect(after.rounds).toBe(1);
  expect(after.failure).toBeUndefined();
});

/** A task whose PR the gate holds on a failed check `ci`. `fails` says whether ci still fails, given the reruns so far. */
async function failedCheckRun(o: {
  retries: number;
  fails: (reruns: number) => boolean;
  rerun?: boolean;
  failures?: boolean;
  /** Runs as Orbit reads the failed check's output, just before it sends the task back. */
  beforeSendBack?: (repo: string) => Promise<void>;
}) {
  const repo = await repoWithOrigin();
  const calls = { reruns: 0, merges: 0 };
  const forge: Forge = {
    open: async () => "https://example.test/pr/1",
    view: async () => ({
      state: "OPEN",
      sha: "abc123",
      base: "main",
      checks: [{ name: "ci", state: o.fails(calls.reruns) ? "fail" : "pass" }],
    }),
    required: async () => ["ci"],
    merge: async () => {
      calls.merges++;
      return undefined;
    },
    close: async () => undefined,
    ...(o.rerun === false
      ? {}
      : {
          rerun: async () => {
            calls.reruns++;
            return undefined;
          },
        }),
    ...(o.failures === false
      ? {}
      : {
          failures: async () => {
            await o.beforeSendBack?.(repo);
            return "FAILING OUTPUT: expected 1, got 2";
          },
        }),
  };
  const cards: Card[] = [];
  const thread: string[] = [];
  const prompts: string[] = [];
  /** Whether main.txt was in the worktree at each of the worker's turns. */
  const sawMain: boolean[] = [];
  const tasks = new Map<string, Task>();
  const store = new TaskStore(repo);
  const engine = new Engine(
    repo,
    withStages({ ...defaultWorkflow, merge: { ...defaultWorkflow.merge, maxRisk: "high", checkRetries: o.retries } }),
    store,
    fakeAgents({
      write: (p) => {
        prompts.push(p);
        const { worktree } = tasks.get("T1")!;
        sawMain.push(existsSync(join(worktree!, "main.txt")));
        return ["src/a.ts"];
      },
    }),
    {
      task: (t) => tasks.set(t.id, t),
      card: (c) => cards.push(c),
      brief: () => {},
      feed: () => {},
      notice: () => {},
      thread: (_id, t) => thread.push(t),
    },
    { worker: "You are a worker", reviewer: "You are a reviewer", spec: "You are a spec agent" },
    { workers: 3, checkWait: { total: 0, every: 1 } },
    forge,
  );
  serve(engine, store);
  await engine.createTask({ title: "Add a", brief: "x", owned: ["src"] });
  await until(() => cards.some((c) => c.id.includes("-spec-")));
  await engine.decide(cards.find((c) => c.id.includes("-spec-"))!.id, "approve");
  return { repo, calls, cards, thread, prompts, sawMain, tasks, store };
}

test("a failed check that passes after a rerun is merged by the gate, with no send-back and no question", async () => {
  const r = await failedCheckRun({ retries: 1, fails: (n) => n < 1 });
  await until(() => r.tasks.get("T1")?.status === "done");
  expect(r.calls).toEqual({ reruns: 1, merges: 1 });
  expect(r.cards.filter((c) => c.id.includes("-merge-"))).toEqual([]);
  expect(r.prompts.length).toBe(1);
  expect(r.thread.some((t) => t.startsWith("Reran failed check ci"))).toBe(true);
  const t = (await r.store.load("T1"))!;
  expect(t.sentBack ?? 0).toBe(0);
  expect(t.checkReruns).toEqual({ head: "abc123", count: 1 });
});

test("a check that fails again after its reruns goes back to the worker, once, without using a send-back", async () => {
  const r = await failedCheckRun({ retries: 1, fails: () => true });
  // The worker's second prompt is the send-back. After it the check fails again, and the PR waits for the user.
  await until(() => r.cards.some((c) => c.id.includes("-merge-")));
  expect(r.prompts.length).toBe(2);
  expect(r.prompts[1]).toContain("ci");
  expect(r.prompts[1]).toContain("FAILING OUTPUT: expected 1, got 2");
  expect(r.calls.reruns).toBe(1);
  expect(r.thread.some((t) => t.startsWith("Sent back to the worker"))).toBe(true);
  const t = (await r.store.load("T1"))!;
  expect(t.sentBack ?? 0).toBe(0);
  expect(t.checkSentBack).toBe(true);
  expect(t.gate?.reasons).toContainEqual({ why: "failed-checks", checks: ["ci"] });
  expect(r.calls.merges).toBe(0);
});

test("a send-back for a failed check rebases onto what landed on main before the worker's turn", async () => {
  const r = await failedCheckRun({
    retries: 0,
    fails: () => true,
    beforeSendBack: async (repo) => {
      await $`echo new > main.txt && git add main.txt && git commit -qm moved && git push -q origin main`
        .cwd(repo)
        .quiet();
    },
  });
  await until(() => r.cards.some((c) => c.id.includes("-merge-")));
  expect(r.sawMain).toEqual([false, true]);
  expect(r.prompts[1]).toContain("FAILING OUTPUT");
  const task = (await r.store.load("T1"))!;
  expect(task.base).toBe((await $`git rev-parse main`.cwd(r.repo).text()).trim());
  expect(task.checkSentBack).toBe(true);
});

test("with checkRetries 0 a failed check is sent back at once, with no rerun", async () => {
  const r = await failedCheckRun({ retries: 0, fails: () => true });
  await until(() => r.prompts.length === 2);
  expect(r.calls.reruns).toBe(0);
  expect(r.prompts[1]).toContain("FAILING OUTPUT");
});

test("a failed check the forge can't rerun is held for the user", async () => {
  const r = await failedCheckRun({ retries: 1, fails: () => true, rerun: false });
  await until(() => r.cards.some((c) => c.id.includes("-merge-")));
  expect(r.prompts.length).toBe(1);
  expect((await r.store.load("T1"))!.checkSentBack).toBeUndefined();
});

/** PR 1 fails ci. `main` is what GitHub says about ci on the base branch. Later PRs pass ci. */
async function brokenMainRun(main: "fail" | "pass" | "unreadable" | "missing") {
  const repo = await repoWithOrigin();
  const s = { opened: 0, merged: [] as string[], reruns: 0, fixPr: "", ci: new Map<string, "fail" | "pass">(), main };
  const forge: Forge = {
    open: async (_c, _b, title) => {
      const pr = `https://example.test/pr/${++s.opened}`;
      s.ci.set(pr, s.opened === 1 ? "fail" : "pass");
      if (/broken/i.test(title)) s.fixPr = pr;
      return pr;
    },
    view: async (_c, pr) => ({
      state: s.merged.includes(pr) ? "MERGED" : "OPEN",
      sha: "sha-" + pr.split("/").pop(),
      base: "main",
      checks: [{ name: "ci", state: s.ci.get(pr) ?? "pass" }],
    }),
    required: async () => ["ci"],
    merge: async (_c, pr) => {
      s.merged.push(pr);
      if (pr === s.fixPr) {
        s.ci.set("https://example.test/pr/1", "pass");
        s.main = "pass";
      }
      return undefined;
    },
    close: async () => undefined,
    rerun: async () => {
      s.reruns++;
      return undefined;
    },
    failures: async () => "FAILING OUTPUT",
    branchChecks: async () =>
      s.main === "unreadable"
        ? undefined
        : { sha: "mainsha", checks: s.main === "missing" ? [] : [{ name: "ci", state: s.main }] },
  };
  const cards: Card[] = [];
  const thread: [string, string][] = [];
  const notices: string[] = [];
  const prompts: string[] = [];
  const tasks = new Map<string, Task>();
  /** Each task's owned paths as it was created, before its spec agent could fill them in. */
  const createdOwned = new Map<string, string[]>();
  const store = new TaskStore(repo);
  const engine = new Engine(
    repo,
    withStages({ ...defaultWorkflow, merge: { ...defaultWorkflow.merge, maxRisk: "high", checkRetries: 1 } }),
    store,
    fakeAgents({
      write: (p) => {
        prompts.push(p);
        return ["src/a.ts"];
      },
    }),
    {
      task: (t) => {
        if (!createdOwned.has(t.id)) createdOwned.set(t.id, [...t.owned]);
        tasks.set(t.id, t);
      },
      card: (c) => cards.push(c),
      brief: () => {},
      feed: () => {},
      notice: (t) => notices.push(t),
      thread: (id, t) => thread.push([id, t]),
    },
    { worker: "You are a worker", reviewer: "You are a reviewer", spec: "You are a spec agent" },
    { workers: 3, checkWait: { total: 0, every: 1 } },
    forge,
  );
  serve(engine, store);
  const approve = async (id: string) => {
    await until(() => cards.some((c) => c.id.startsWith(id + "-spec-")));
    await engine.decide(cards.find((c) => c.id.startsWith(id + "-spec-"))!.id, "approve");
  };
  await engine.createTask({ title: "Add a", brief: "x", owned: ["src"] });
  await approve("T1");
  return { s, cards, thread, notices, prompts, tasks, createdOwned, store, engine, approve };
}

test("a check that fails on the PR and on main creates one fix task, first in line, and holds the PR", async () => {
  const r = await brokenMainRun("fail");
  await until(() => r.tasks.get("T1")?.heldBy === "T2");
  const t1 = (await r.store.load("T1"))!;
  const t2 = (await r.store.load("T2"))!;
  expect(t2.mainFix).toBe(true);
  expect(t2.priority).toBeGreaterThan(0);
  expect(r.createdOwned.get("T2")).toEqual([]);
  expect(await Bun.file(join(r.store.dir("T2"), "brief.md")).text()).toMatch(/ci[^]*main[^]*mainsha[^]*T1/);
  expect(t1.status).toBe("working");
  expect(t1.note).toBe("Waiting for T2, which fixes the broken main");
  expect(t1.sentBack ?? 0).toBe(0);
  expect(t1.rounds ?? 0).toBe(0);
  expect(t1.checkSentBack).toBeUndefined();
  expect(r.prompts.length).toBe(1);
  expect(r.cards.filter((c) => c.id.includes("-merge-"))).toEqual([]);
  expect(r.thread.some(([id, t]) => id === "T1" && t.includes("T2"))).toBe(true);
  expect(r.notices.some((n) => n.includes("created T2") || n.includes("create"))).toBe(true);
});

test("a second task failing the same way creates no task, other PRs wait, and all merge once the fix task merges", async () => {
  const r = await brokenMainRun("fail");
  await until(() => r.tasks.get("T1")?.heldBy === "T2");
  await r.engine.createTask({ title: "Add b", brief: "y", owned: ["src"] });
  await r.approve("T3");
  await until(() => r.tasks.get("T3")?.heldBy === "T2");
  expect(await r.store.load("T4")).toBeUndefined();
  expect(r.tasks.get("T3")?.note).toBe("Waiting for T2, which fixes the broken main");
  expect(r.s.merged).toEqual([]);
  await r.approve("T2");
  await until(() => ["T1", "T2", "T3"].every((id) => r.tasks.get(id)?.status === "done"));
  expect(r.s.merged[0]).toBe(r.s.fixPr);
  expect(r.s.merged.length).toBe(3);
  expect(r.tasks.get("T1")?.heldBy).toBeUndefined();
});

for (const main of ["pass", "unreadable", "missing"] as const) {
  test(`a check that fails on the PR and is ${main} on main is sent back as before`, async () => {
    const r = await brokenMainRun(main);
    await until(() => r.prompts.length === 2);
    expect(await r.store.load("T2")).toBeUndefined();
    expect(r.tasks.get("T1")?.heldBy).toBeUndefined();
    expect(r.prompts[1]).toContain("FAILING OUTPUT");
  });
}

/** A task whose build runs one done check. The worker adds a line to src/a.ts each turn, or lib/a.ts for a task titled "Add b". */
async function checked(check: string, o: { retries?: number; setup?: string[] } = {}) {
  const repo = await tempRepo();
  const prompts: string[] = [];
  const thread: string[] = [];
  const h = harness(
    repo,
    fakeAgents({
      write: (p) => {
        prompts.push(p);
        return [p.includes(": Add b") ? "lib/a.ts" : "src/a.ts"];
      },
    }),
    3,
    undefined,
    { advance: "auto" },
    offline,
    thread,
    {
      done: { ...defaultWorkflow.done, checks: [check], checkRetries: o.retries ?? 1 },
      hooks: { worktreeSetup: o.setup },
    },
  );
  const lines = (id: string) => thread.filter((l) => l.startsWith(`${id}: \``));
  const checkUpdates = (id: string) => h.updates.filter((u) => u.startsWith(`${id}: \``));
  /** Whether anything is left of the task's checkout of its base: the folder, or git's record of it. */
  const baseLeft = (id: string) =>
    existsSync(join(repo, ".orbit/state/worktrees", `${id}-base`)) ||
    existsSync(join(repo, ".git/worktrees", `${id}-base`));
  const create = () => h.engine.createTask({ title: "Add a", brief: "x", owned: ["src"] });
  return { ...h, repo, prompts, thread, lines, checkUpdates, baseLeft, create };
}
const ranIn = async (file: string) =>
  (await Bun.file(file).text())
    .trim()
    .split("\n")
    .map((d) => d.split("/").at(-1));

test("a check that passes on a rerun goes to review with no fix round", async () => {
  const runs = await runsFile();
  const check = `pwd >> ${runs}; test $(wc -l < ${runs}) -gt 1 || { echo 'FAIL flaky test'; exit 1; }`;
  const r = await checked(check);
  await r.create();
  await until(() => r.tasks.get("T1")?.status === "done");
  expect(r.prompts).toHaveLength(1);
  const t = (await r.store.load("T1"))!;
  expect(t.rounds ?? 0).toBe(0);
  expect(t.failure).toBeUndefined();
  expect(await ranIn(runs)).toEqual(["T1", "T1"]);
  for (const said of [r.lines("T1"), r.checkUpdates("T1")]) {
    expect(said).toHaveLength(1);
    expect(said[0]).toContain(check);
    expect(said[0]).toContain("FAIL flaky test");
    expect(said[0]).toContain("passed on a rerun");
  }
});

test("a test that flakes in two tasks wakes the orchestrator once, and the record outlives the tasks", async () => {
  const runs = await runsFile();
  // Fails on the first run in each worktree.
  const r = await checked(
    `pwd >> ${runs}; test $(grep -cx "$PWD" ${runs}) -gt 1 || { echo '(fail) cart > adds [5ms]'; exit 1; }`,
  );
  const flakeNews = () => r.woke.map((w) => w.text).filter((u) => u.startsWith("Flaky checks"));
  await r.create();
  await until(() => r.tasks.get("T1")?.status === "done");
  expect(flakeNews()).toEqual([]);
  await r.create();
  await until(() => r.tasks.get("T2")?.status === "done");
  expect(flakeNews()).toHaveLength(1);
  expect(flakeNews()[0]).toContain("`cart > adds` has flaked 2 times.");
  await prune(r.repo, await prunePlan(r.repo, 1, Date.now() + 7 * 24 * 60 * 60_000));
  expect(await r.store.list()).toEqual([]);
  const { things } = await Bun.file(join(r.repo, ".orbit/state/flakes.json")).json();
  expect(things).toMatchObject([
    { name: "cart > adds", timesFlaked: 2, latestFlakes: [{ task: "T1" }, { task: "T2" }] },
  ]);
});

test("a check that fails only on the task's branch gets a fix round, and the base checkout is removed", async () => {
  const runs = await runsFile();
  // Fails with one line in src/a.ts, as the first turn leaves it. The base has no such file. setup.txt shows the base was set up.
  const check = `pwd >> ${runs}; test -f setup.txt || exit 3; test ! -f src/a.ts || test $(wc -l < src/a.ts) -ge 2 || { echo 'FAIL broken by the task'; exit 1; }`;
  const r = await checked(check, { setup: ["touch setup.txt"] });
  await r.create();
  await until(() => r.tasks.get("T1")?.status === "done");
  expect(r.prompts).toHaveLength(2);
  expect(r.prompts[1]).toContain("checks failed");
  expect(r.prompts[1]).toContain("FAIL broken by the task");
  expect((await r.store.load("T1"))!.rounds).toBe(1);
  expect(await ranIn(runs)).toEqual(["T1", "T1", "T1-base", "T1"]);
  expect(r.baseLeft("T1")).toBe(false);
  expect(await r.store.load("T2")).toBeUndefined();
  for (const said of [r.lines("T1"), r.checkUpdates("T1")]) {
    expect(said).toHaveLength(1);
    expect(said[0]).toContain(check);
    expect(said[0]).toContain("FAIL broken by the task");
    expect(said[0]).toContain("only on the task's branch");
    expect(said[0]).toContain("Fix round.");
  }
});

test("two tasks whose check fails on the base too make one fix task, get no fix round and go to review", async () => {
  const check = "echo 'FAIL broken on main'; exit 1";
  const r = await checked(check, { retries: 0 });
  // Neither waits for the other, so their checks run side by side.
  await r.create();
  await r.engine.createTask({ title: "Add b", brief: "y", owned: ["lib"] });
  await until(() => ["T1", "T2"].every((id) => r.tasks.get(id)?.reviews === 1));
  const fixes = (await r.store.list()).filter((t) => t.mainFix);
  expect(fixes.map((t) => t.id)).toEqual(["T3"]);
  for (const id of ["T1", "T2"]) {
    expect((await r.store.load(id))!.rounds ?? 0).toBe(0);
    expect(r.prompts.filter((p) => p.includes(`# Task ${id}:`) && p.includes("checks failed"))).toEqual([]);
    for (const said of [r.lines(id), r.checkUpdates(id)]) {
      expect(said).toHaveLength(1);
      expect(said[0]).toContain(check);
      expect(said[0]).toContain("FAIL broken on main");
      expect(said[0]).toContain("fails on the base commit too");
      expect(said[0]).toContain("T3 fixes it");
    }
    expect(r.baseLeft(id)).toBe(false);
  }
});

test("a main-fix task whose check fails after its reruns gets a fix round without a base run", async () => {
  const runs = await runsFile();
  const r = await checked(`pwd >> ${runs}; echo 'FAIL still broken'; exit 1`);
  await r.engine.createTask({ title: "Fix main", brief: "x", owned: ["src"] }, { mainFix: true });
  await until(() => r.tasks.get("T1")?.status === "needs-you");
  expect((await r.store.load("T1"))!.rounds).toBe(2);
  expect(r.prompts).toHaveLength(3);
  // Three builds, each run once and rerun once, all in the task's own worktree.
  expect(await ranIn(runs)).toEqual(Array(6).fill("T1"));
  expect(r.lines("T1")).toHaveLength(3);
  expect(r.checkUpdates("T1")[0]).toContain("Fix round.");
  expect(r.checkUpdates("T1")[2]).toContain("comes to the user");
});

/** A task stopped on a check that, with the worker's file there, passes only once `gate` exists, a file outside the repo. It passes on the base. */
async function stoppedOnChecks() {
  const repo = await tempRepo();
  const gate = join(tempDir("orbit-gate-"), "open");
  const prompts: string[] = [];
  const agents = fakeAgents({ write: ["src/a.ts"] });
  const counting: StartAgent = async (o) => {
    const s = await agents(o);
    return {
      ...s,
      prompt: async (text: string) => {
        if (o.instructions?.includes("You are a worker")) prompts.push(text);
        return s.prompt(text);
      },
    };
  };
  const check = `test ! -f src/a.ts || test -f ${gate} || { cat ${gate}.why 2>/dev/null; echo gate shut; false; }`;
  const h = harness(repo, counting, 3, undefined, {}, offline, [], {
    done: { ...defaultWorkflow.done, checks: [check] },
  });
  await h.engine.createTask({ title: "Add a", brief: "x", owned: ["src"] });
  await h.engine.decide(await h.specCard("T1"), "approve");
  await until(() => h.cards.length === 2);
  return { repo, gate, prompts, h, card: h.cards[1]! };
}

test("run checks again passes: no worker prompt, no round counted, and the round is committed and reviewed", async () => {
  const { repo, gate, prompts, h, card } = await stoppedOnChecks();
  expect(card.stage).toBe("build");
  expect(card.actions).toEqual(["open PR anyway", "stop", "run checks again"]);
  const before = { prompts: prompts.length, rounds: h.tasks.get("T1")!.rounds, sentBack: h.tasks.get("T1")!.sentBack };
  await Bun.write(gate, "");
  await h.engine.decide(card.id, "again");
  await until(() => h.tasks.get("T1")?.status === "done");
  expect(prompts.length).toBe(before.prompts);
  expect(h.tasks.get("T1")!.rounds).toBe(before.rounds);
  expect(h.tasks.get("T1")!.sentBack).toBe(before.sentBack);
  expect(h.tasks.get("T1")!.reviews).toBe(1);
  expect(await $`git show orbit/t1-add-a:src/a.ts`.cwd(repo).text()).toContain("x");
  expect(await h.store.read("T1", "build.md")).toBe("Done.");
});

test("run checks again fails: the same stop comes back with the new output", async () => {
  const { gate, prompts, h, card } = await stoppedOnChecks();
  const before = { prompts: prompts.length, rounds: h.tasks.get("T1")!.rounds };
  await Bun.write(gate + ".why", "a new reason\n");
  await h.engine.decide(card.id, "again");
  await until(() => h.cards.length === 3);
  const again = h.cards[2]!;
  expect(again.title).toBe(card.title);
  expect(again.stage).toBe("build");
  expect(again.actions).toEqual(card.actions);
  expect(again.summary).toContain("a new reason");
  expect(h.tasks.get("T1")?.status).toBe("needs-you");
  expect(h.tasks.get("T1")!.rounds).toBe(before.rounds);
  expect(h.tasks.get("T1")!.sentBack).toBeUndefined();
  expect(prompts.length).toBe(before.prompts);
});

test("a failed red-green proof gives the worker a fix round with the reason, and the proof runs again after it", async () => {
  const repo = await tempRepo();
  const prompts: string[] = [];
  const thread: string[] = [];
  // The test is src/a.ts. It passes only where src/b.ts exists, so the first turn's branch fails it and the base always does.
  const proof = {
    command: "test -f src/b.ts || { echo '(fail) needs b'; exit 1; } #{file}",
    testFiles: ["src/a.ts"],
    exemptCommitTypes: [],
  };
  const h = harness(
    repo,
    fakeAgents({
      write: (p) => {
        prompts.push(p);
        return prompts.length === 1 ? ["src/a.ts"] : ["src/a.ts", "src/b.ts"];
      },
    }),
    3,
    undefined,
    { advance: "auto" },
    offline,
    thread,
    { proof },
  );
  await h.engine.createTask({ title: "Add a", brief: "x", owned: ["src"] });
  await until(() => h.tasks.get("T1")?.status === "done");
  expect(prompts).toHaveLength(2);
  expect(prompts[1]).toContain("Red-green proof failed");
  expect(prompts[1]).toContain("src/a.ts: it fails on the branch");
  expect((await h.store.load("T1"))!.rounds).toBe(1);
  const lines = thread.filter((l) => l.startsWith("T1: Red-green proof"));
  expect(lines).toEqual([
    expect.stringContaining("Red-green proof failed: src/a.ts: it fails on the branch"),
    "T1: Red-green proof passed: 1 test proven (red on the base, green on the branch).",
  ]);
  const saved = JSON.parse((await h.store.read("T1", "proof.json"))!);
  expect(saved).toMatchObject({ status: "pass", files: [{ file: "src/a.ts", ok: true }] });
  expect(saved.files[0].base).toHaveLength(3);
  expect(saved.files[0].branch).toHaveLength(3);
  expect(saved.head).toBe((await $`git rev-parse ${h.tasks.get("T1")!.branch!}`.cwd(repo).text()).trim());
});

test("with no proof: block no proof runs and none is saved", async () => {
  const repo = await tempRepo();
  const thread: string[] = [];
  const h = harness(repo, fakeAgents({ write: ["src/a.ts"] }), 3, undefined, { advance: "auto" }, offline, thread);
  await h.engine.createTask({ title: "Add a", brief: "x", owned: ["src"] });
  await until(() => h.tasks.get("T1")?.status === "done");
  expect(await h.store.read("T1", "proof.json")).toBeUndefined();
  expect(thread.filter((l) => l.includes("Red-green"))).toEqual([]);
});

test("with done.checkRetries 0 a failing build check is not rerun in the task's worktree", async () => {
  const repo = await tempRepo();
  const log = join(tempDir("orbit-runs-"), "runs");
  const h = harness(repo, fakeAgents({ write: ["a.txt"] }), 3, undefined, {}, offline, [], {
    done: { ...defaultWorkflow.done, checks: [`pwd >> ${log}; false`], checkRetries: 0 },
  });
  await h.engine.createTask({ title: "Add a", brief: "x", owned: ["a.txt"] });
  await h.engine.decide(await h.specCard("T1"), "approve");
  // The one run in the worktree, then the one on the base commit. A rerun would be a second line in the worktree.
  await until(() => existsSync(log) && readFileSync(log, "utf8").trim().split("\n").length >= 2);
  const worktree = realpathSync((await h.store.load("T1"))!.worktree!);
  expect(
    readFileSync(log, "utf8")
      .trim()
      .split("\n")
      .filter((l) => l === worktree),
  ).toHaveLength(1);
});
