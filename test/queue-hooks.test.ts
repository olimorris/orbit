// The hooks that run when a task ends, and merges parked by a reload.
import { expect, test } from "bun:test";
import { $ } from "bun";
import { realpathSync } from "node:fs";
import { join } from "node:path";
import { loadWorkflow } from "../src/config/workflow.ts";
import { defaultMerge } from "../src/merge/gate.ts";
import type { Forge } from "../src/merge/forge.ts";
import { initLog, stopLog } from "../src/log.ts";
import { setUpQueue, tmp, repoWith, until, type Plan, fakeForge, harness } from "./fixtures/queue.ts";

setUpQueue();

// Hooks: your own commands on Orbit's events.

const lines = async (file: string) =>
  (await Bun.file(file).exists()) ? (await Bun.file(file).text()).trim().split("\n") : [];
/** A command that notes the event and its variables, one line per run. */
const record = (file: string) =>
  `echo "$ORBIT_EVENT|$ORBIT_TASK|$ORBIT_PR|$ORBIT_BASE|$ORBIT_SHA|$ORBIT_NOTE" >> ${file}`;

test("loadWorkflow reads hooks as a command or a list, and tells an unset postMerge from an empty one", async () => {
  const repo = await tmp();
  const load = async (yaml: string) => {
    await Bun.write(join(repo, ".orbit/workflow.yaml"), yaml);
    return (await loadWorkflow(repo)).hooks;
  };
  expect(await load("hooks:\n  postMerge: ./deploy.sh\n  taskDone:\n    - a\n    - b\n  taskBlocked: c\n")).toEqual({
    postMerge: ["./deploy.sh"],
    taskDone: ["a", "b"],
    taskBlocked: ["c"],
  });
  expect((await load("hooks:\n  postMerge: []\n")).postMerge).toEqual([]);
  expect((await load("done:\n  checks: []\n")).postMerge).toBeUndefined();
  expect(await load("hooks:\n  postMerge: 3\n  taskDone: [a, 1]\n  taskBlocked: { run: c }\n")).toEqual({
    postMerge: undefined,
    taskDone: undefined,
    taskBlocked: undefined,
  });
});

for (const empty of [false, true]) {
  test(`a merge with postMerge ${empty ? "set to []" : "commands"} replaces the local base update`, async () => {
    const repo = await repoWith(true);
    const out = join(await tmp(), "out");
    const origin = (await $`git remote get-url origin`.cwd(repo).text()).trim();
    const before = await $`git rev-parse HEAD`.cwd(repo).text();
    const f = fakeForge();
    f.forge.merge = async () => {
      const other = await tmp();
      await $`git clone -q ${origin} ${other}`.quiet();
      await $`git config user.email t@t && git config user.name t && git commit -qm landed --allow-empty && git push -q origin main`
        .cwd(other)
        .quiet();
      return undefined;
    };
    const postMerge = empty ? [] : [record(out), `pwd -P >> ${out}`];
    const h = harness(repo, {}, { forge: f.forge, workflow: { hooks: { postMerge, taskDone: [record(out)] } } });
    await h.engine.createTask({ title: "Add a", brief: "a", owned: ["T1.txt"] });
    await until(() => h.cards.some((c) => c.id.startsWith("T1-merge-")));
    await h.engine.decide(h.cards.find((c) => c.id.startsWith("T1-merge-"))!.id, "approve");
    await until(
      async () =>
        h.status("T1") === "done" && !h.tasks.get("T1")?.worktree && (await lines(out)).length === (empty ? 1 : 3),
    );
    const pr = h.tasks.get("T1")!.pr!;
    const done = `taskDone|T1|${pr}|||Merged by Orbit, as you approved.`;
    expect(await lines(out)).toEqual(
      empty ? [done] : [`postMerge|T1|${pr}|main|abc|Merged by Orbit, as you approved.`, realpathSync(repo), done],
    );
    expect(await $`git rev-parse HEAD`.cwd(repo).text()).toBe(before);
    expect(h.notices.some((n) => n.text.startsWith("Updated local"))).toBe(false);
  });
}

test("a PR left open runs taskDone, and a merge you didn't ask Orbit for runs no postMerge", async () => {
  const repo = await repoWith(true);
  const out = join(await tmp(), "out");
  const h = harness(repo, {}, { workflow: { hooks: { postMerge: [record(out)], taskDone: [record(out)] } } });
  await h.engine.createTask({ title: "Add a", brief: "a", owned: ["T1.txt"] });
  await until(() => h.cards.some((c) => c.id.startsWith("T1-merge-")));
  await h.engine.decide(h.cards.find((c) => c.id.startsWith("T1-merge-"))!.id, "reject");
  await h.engine.hooksIdle();
  expect((await lines(out)).map((l) => l.split("|").slice(0, 2).join("|"))).toEqual(["taskDone|T1"]);
});

test("a failing hook leaves the task done, runs the rest, and reports the end of its output", async () => {
  const repo = await repoWith();
  const out = join(await tmp(), "out");
  const logFile = join(await tmp(), "log.jsonl");
  initLog(repo, {}, logFile);
  const bad = "seq 1 12; echo oops >&2; exit 3";
  const h = harness(repo, {}, { workflow: { hooks: { taskDone: [bad, record(out)] } } });
  await h.engine.createTask({ title: "Add a", brief: "a", owned: ["T1.txt"] });
  await until(async () => (await lines(out)).length === 1);
  stopLog();
  expect((await h.store.load("T1"))!.status).toBe("done");
  expect(h.notices.filter((n) => n.tone === "bad")).toEqual([
    { tone: "bad", text: `The taskDone hook failed: ${bad}\nExit code 3.\n4\n5\n6\n7\n8\n9\n10\n11\n12\noops` },
  ]);
  const logged = (await lines(logFile)).map((l) => JSON.parse(l)).find((e) => e.event === "hook_failed");
  expect(logged).toMatchObject({ task: "T1", hook: "taskDone", command: bad, code: 3 });
  expect(logged.output).toContain("oops");
});

test("taskBlocked runs when a block is announced, not when an unchanged one is restored", async () => {
  const repo = await repoWith();
  const out = join(await tmp(), "out");
  const h = harness(
    repo,
    {
      work: async () => {
        throw new Error("boom");
      },
    },
    { workflow: { hooks: { taskBlocked: [record(out)] } } },
  );
  await h.engine.createTask({ title: "Add a", brief: "a", owned: ["T1.txt"] });
  await until(async () => (await lines(out)).length === 1);
  const task = (await h.store.load("T1"))!;
  expect((await lines(out))[0]).toBe(`taskBlocked|T1||||${task.note}`);
  await h.engine.decide(h.cards.find((c) => c.id.startsWith("T1-blocked-"))!.id, "approve");
  // The retry works again before it blocks, so it's announced again. Restoring the same note directly isn't.
  await until(async () => (await lines(out)).length === 2);
  const again = (await h.store.load("T1"))!;
  await (h.engine as any).blocked(again, again.note);
  await h.engine.hooksIdle();
  expect(await lines(out)).toHaveLength(2);
});

// A merge carries on with what it was doing.

/** A task whose PR is open and held for you. */
async function heldPr(repo: string, plan: Plan, forge: Forge, owned: string) {
  const h = harness(repo, plan, { forge });
  await h.engine.createTask({ title: "One", brief: "a", owned: [owned] });
  await until(() => h.cards.some((c) => c.id.startsWith("T1-merge-")));
  return h;
}

test("a parked merge whose PR conflicts is rebased by the worker, pushed, and gated", async () => {
  const repo = await repoWith(true);
  const plan: Plan = {
    work: async ({ prompt, cwd }) => {
      await Bun.write(join(cwd, "README.md"), prompt.includes("Orbit is rebasing") ? "both\n" : "one\n");
    },
  };
  const h = await heldPr(repo, plan, fakeForge().forge, "README.md");
  const t1 = (await h.store.load("T1"))!;
  h.engine.closeAll();
  await h.store.save({ ...t1, stage: "merge", status: "working", parked: true });
  await $`echo main > README.md && git commit -qam elsewhere && git push -q origin main`.cwd(repo).quiet();

  // The fake open never pushes, so the PR conflicts until Orbit pushes the rebased branch.
  const pushed = async () => (await $`git ls-remote --heads origin ${t1.branch}`.cwd(repo).text()) !== "";
  const f = fakeForge({ view: async () => ({ mergeable: (await pushed()) ? "MERGEABLE" : "CONFLICTING" }) });
  const next = harness(repo, plan, { forge: f.forge });
  await next.engine.resume();
  await until(() => next.cards.some((c) => c.id.startsWith("T1-merge-")));
  expect(next.seen.flatMap((s) => s.prompts).join()).toContain("conflict markers: README.md");
  expect(await $`git show origin/${t1.branch}:README.md`.cwd(repo).text()).toBe("both\n");
  expect(f.opened).toEqual([]);
  expect((await next.store.load("T1"))!.status).toBe("needs-you");
});

test("a PR waiting on checks doesn't delay another that's ready to merge", async () => {
  const repo = await repoWith(true);
  const f = fakeForge({
    view: async (pr) => ({ checks: [{ name: "ci", state: pr.includes("/t1-") ? "pending" : "pass" }] }),
  });
  const h = harness(
    repo,
    {},
    {
      forge: f.forge,
      workflow: { merge: { ...defaultMerge, maxRisk: "high", required: ["ci"] } },
      checkWait: { total: 60_000, every: 25 },
    },
  );
  await h.engine.createTask({ title: "a", brief: "a", owned: ["T1.txt"] });
  await until(() => h.tasks.get("T1")?.stage === "merge" && !!h.tasks.get("T1")?.pr);
  await h.engine.createTask({ title: "b", brief: "b", owned: ["T2.txt"] });
  await until(() => h.status("T2") === "done");
  expect(f.mergedByUs).toHaveLength(1);
  expect(h.tasks.get("T1")).toMatchObject({ stage: "merge", status: "working" });
  h.engine.closeAll();
});

test("an approved PR that a reload parked is merged as you approved, with no second gate", async () => {
  const repo = await repoWith(true);
  let stuck = false;
  const h = await heldPr(
    repo,
    {},
    fakeForge({ view: async () => (stuck ? new Promise<never>(() => {}) : {}) }).forge,
    "T1.txt",
  );
  stuck = true;
  await h.engine.decide(h.cards.find((c) => c.id.startsWith("T1-merge-"))!.id, "approve");
  await until(async () => !!(await h.store.load("T1"))!.approved);
  await h.engine.park();
  h.engine.closeAll();

  const f = fakeForge();
  const next = harness(repo, {}, { forge: f.forge });
  await next.engine.resume();
  await until(() => next.status("T1") === "done");
  expect(f.mergedByUs).toHaveLength(1);
  expect((await next.store.load("T1"))!.note).toBe("Merged by Orbit, as you approved.");
});
