// Creating, ordering, sending back, dropping and recreating tasks, and halting the run.
import { expect, test } from "bun:test";
import { halt, lift } from "../src/halt/state.ts";
import { $ } from "bun";
import { join } from "node:path";
import { type StartAgent } from "../src/tasks/engine.ts";
import { type Task } from "../src/tasks/store.ts";
import * as git from "../src/tasks/git.ts";
import type { Forge } from "../src/merge/forge.ts";
import {
  setUpEngine,
  until,
  offline,
  counted,
  tempRepo,
  fakeAgents,
  harness,
  ownFile,
  done,
} from "./fixtures/engine.ts";
import { tempDir } from "./temp.ts";

const originCheck = setUpEngine();

test("a repo with no commits refuses the task, so the orchestrator can tell you", async () => {
  const dir = tempDir();
  await $`git init -q`.cwd(dir);
  const h = harness(dir, fakeAgents({ write: [] }));
  await expect(h.engine.createTask({ title: "x", brief: "x", owned: ["src"] })).rejects.toThrow("no commits");
});

test("a repo without a GitHub origin refuses the task, in the chat too", async () => {
  await originCheck.real(async () => {
    const repo = await tempRepo();
    const h = harness(repo, fakeAgents({ write: [] }));
    for (const [setUp, wording] of [
      ["true", "no remote named origin"],
      ["git remote add origin https://gitlab.com/o/r.git", "isn't on GitHub"],
    ] as const) {
      await $`sh -c ${setUp}`.cwd(repo).quiet();
      const found = (await git.originProblem(repo))!;
      const message = `${found.problem} ${found.fix}`;
      expect(message).toContain(wording);
      await expect(h.engine.createTask({ title: "x", brief: "x", owned: ["src"] })).rejects.toThrow(message);
      expect(h.notices.at(-1)).toBe(message);
    }
    expect(await h.store.load("T1")).toBeUndefined();
    expect(h.tasks.size).toBe(0);
  });
});

test("independent tasks run in parallel, up to the worker limit", async () => {
  const repo = await tempRepo();
  const peak = { now: 0, max: 0 };
  const h = harness(repo, fakeAgents({ write: ownFile, slow: 800, peak }), 2);
  for (const n of ["1", "2", "3"]) await h.engine.createTask({ title: n, brief: n, owned: [`src/T${n}.ts`] });
  for (const id of ["T1", "T2", "T3"]) await h.engine.decide(await h.specCard(id), "approve");
  expect(h.tasks.get("T3")?.status).toBe("queued");
  expect(h.tasks.get("T3")?.note).toBe("Waiting for a free worker. 2 are busy.");
  await until(() => ["T1", "T2", "T3"].every((id) => done(h, id)));
  expect(peak.max).toBe(2);
});

test("tasks that own the same paths run one after the other", async () => {
  const repo = await tempRepo();
  const peak = { now: 0, max: 0 };
  const h = harness(repo, fakeAgents({ write: ownFile, slow: 100, peak }));
  await h.engine.createTask({ title: "a", brief: "a", owned: ["src"] });
  await h.engine.createTask({ title: "b", brief: "b", owned: ["src/T2.ts"] });
  await h.engine.decide(await h.specCard("T1"), "approve");
  await h.engine.decide(await h.specCard("T2"), "approve");
  expect(h.tasks.get("T2")?.note).toBe("Waiting for T1, which owns some of the same paths.");
  await until(() => done(h, "T1") && done(h, "T2"));
  expect(peak.max).toBe(1);
});

test("a task that builds on another waits for it, then starts from its branch", async () => {
  const repo = await tempRepo();
  const h = harness(repo, fakeAgents({ write: ownFile, slow: 50 }));
  await h.engine.createTask({ title: "a", brief: "a", owned: ["src/T1.ts"] });
  await h.engine.createTask({ title: "b", brief: "b", owned: ["src/T2.ts"], after: ["T1"] });
  await h.engine.decide(await h.specCard("T2"), "approve");
  expect(h.tasks.get("T2")?.note).toBe("Waiting for T1 to finish.");
  expect(h.notices.at(-1)).toBe("Approved T2's spec. It's queued: waiting for T1 to finish.");
  await h.engine.decide(await h.specCard("T1"), "approve");
  await until(() => done(h, "T2"));
  const t2 = h.tasks.get("T2")!;
  expect(await $`git show ${t2.branch}:src/T1.ts`.cwd(repo).nothrow().text()).toContain("x");
});

test("a task starts from main, not the branch of an after task whose PR merged", async () => {
  const repo = await tempRepo();
  const forge: Forge = { ...offline, view: async () => ({ state: "MERGED", sha: "abc", base: "main", checks: [] }) };
  const h = harness(repo, fakeAgents({ write: ownFile }), 3, undefined, {}, forge);
  await h.engine.createTask({ title: "a", brief: "a", owned: ["src/T1.ts"] });
  await h.engine.createTask({ title: "b", brief: "b", owned: ["src/T2.ts"] });
  await h.engine.decide(await h.specCard("T1"), "approve");
  await h.engine.decide(await h.specCard("T2"), "approve");
  // Cleanup saves the task again after it's done, so the PR is set once the worktree is gone.
  await until(() => ["T1", "T2"].every((id) => done(h, id) && !h.tasks.get(id)!.worktree));
  // T1's PR merged. T2's work is only on its branch. Neither is on this repo's main, so each shows where T3 started.
  await h.engine.moves.change((await h.store.load("T1"))!, { pr: "https://example.test/pr/1" });
  await h.engine.createTask({ title: "c", brief: "c", owned: ["src/T3.ts"], after: ["T1"] });
  await h.engine.decide(await h.specCard("T3"), "approve");
  await until(() => done(h, "T3"));
  const has = async (id: string, file: string) =>
    (await $`git cat-file -e ${h.tasks.get(id)!.branch}:${file}`.cwd(repo).quiet().nothrow()).exitCode === 0;
  expect(await has("T3", "src/T1.ts")).toBe(false);

  // With a mix, only the unmerged after task's branch is used.
  await h.engine.createTask({ title: "d", brief: "d", owned: ["src/T4.ts"], after: ["T1", "T2"] });
  await h.engine.decide(await h.specCard("T4"), "approve");
  await until(() => done(h, "T4"));
  expect(await has("T4", "src/T1.ts")).toBe(false);
  expect(await has("T4", "src/T2.ts")).toBe(true);
});

test("a task whose dependency is dropped comes to you", async () => {
  const repo = await tempRepo();
  const h = harness(repo, fakeAgents({ write: ownFile }));
  await h.engine.createTask({ title: "a", brief: "a", owned: ["src/T1.ts"] });
  await h.engine.createTask({ title: "b", brief: "b", owned: ["src/T2.ts"], after: ["T1"] });
  await h.engine.decide(await h.specCard("T2"), "approve");
  await h.engine.decide(await h.specCard("T1"), "reject");
  await h.reach("T2", "blocked");
  expect(h.tasks.get("T2")?.note).toContain("T1 was dropped");
});

test("create_task refuses a dependency that doesn't exist", async () => {
  const repo = await tempRepo();
  const h = harness(repo, fakeAgents({ write: [] }));
  await expect(h.engine.createTask({ title: "b", brief: "b", owned: ["src"], after: ["T9"] })).rejects.toThrow(
    "There's no task T9",
  );
});

test("send_back gives a blocked task to its worker again with the note", async () => {
  const repo = await tempRepo();
  const prompts: string[] = [];
  const base = fakeAgents({ write: ownFile });
  let fail = true;
  const agents: StartAgent = async (o) => {
    const s = await base(o);
    return {
      ...s,
      async prompt(text: string) {
        prompts.push(text);
        if (fail && !o.instructions?.includes("reviewer") && !o.instructions?.includes("spec agent")) {
          fail = false;
          throw new Error("boom");
        }
        return s.prompt(text);
      },
    };
  };
  const h = harness(repo, agents);
  await h.engine.createTask({ title: "a", brief: "a", owned: ["src/T1.ts"] });
  await h.engine.decide(await h.specCard("T1"), "approve");
  await h.reach("T1", "blocked");
  await h.engine.sendBack("T1", "Use tabs");
  await until(() => done(h, "T1"));
  expect(h.answered).toEqual(["T1 sent back: Use tabs"]);
  expect(prompts.some((p) => p.includes("Use tabs"))).toBe(true);
});

test("drop_task stops a task for good, even mid-build", async () => {
  const repo = await tempRepo();
  const ended = { n: 0 },
    started = { n: 0 };
  const h = harness(repo, counted(fakeAgents({ write: ownFile, slow: 200 }), ended, started));
  await h.engine.createTask({ title: "a", brief: "a", owned: ["src/T1.ts"] });
  await h.engine.decide(await h.specCard("T1"), "approve");
  // The worker's turn has started: "working" alone comes before its worktree and session, which a slow runner shows.
  await until(() => started.n >= 2);
  await h.engine.dropTask("T1", "Not needed");
  // The spec agent's turn and the worker's have ended. Once their flows end, nothing more can happen.
  await until(() => ended.n >= 2);
  await h.engine.reload.idle("flow");
  expect((await h.store.load("T1"))?.status).toBe("dropped");
  expect(h.cards.filter((c) => c.title.includes("blocked"))).toEqual([]);
});

test("a dropped task's item moves to Done in the roadmap file", async () => {
  const repo = await tempRepo();
  const h = harness(repo, fakeAgents({ write: ownFile }));
  await h.engine.createTask({ title: "a", brief: "a", owned: ["src/T1.ts"] });
  await Bun.$`mkdir -p ${join(repo, "docs")}`;
  await Bun.write(join(repo, "docs/ROADMAP.md"), "# Roadmap\n\n## Plan\n\n- **T1 - a.** Do a.\n  - more\n- Other\n");
  await h.engine.dropTask("T1", "Not needed");
  const text = await Bun.file(join(repo, "docs/ROADMAP.md")).text();
  expect(text).toBe(
    "# Roadmap\n\n## Plan\n\n- Other\n\n## Done\n\n- **T1 - a.** Dropped: The orchestrator dropped it: Not needed.\n",
  );
});

test("a halt stops a task without a card, and lifting it carries the task on", async () => {
  const repo = await tempRepo();
  const prompts: string[] = [];
  const h = harness(repo, fakeAgents({ write: (p) => (prompts.push(p), []) }));
  halt(repo);
  // Orbit closed while T1 was working, under a halt: it waits, with nothing for you to answer.
  await h.store.save({ id: "T1", title: "a", stage: "build", status: "working", owned: ["src"] });
  await h.engine.resume();
  expect(h.tasks.get("T1")).toMatchObject({ status: "blocked", halted: true });
  expect(h.tasks.get("T1")?.note).toContain("carries on when the halt is lifted");
  expect(h.cards).toEqual([]);
  lift(repo);
  await h.engine.lifted();
  expect(h.tasks.get("T1")?.halted).toBeUndefined();
  await until(() => prompts.length > 0);
  expect(h.tasks.get("T1")?.status).not.toBe("blocked");
  expect(h.notices).toContain("Halt lifted. T1 carries on from where it was.");
});

test("lifting a halt never saves a task it stopped as blocked with no halt, so the run isn't taken for idle", async () => {
  const repo = await tempRepo();
  const h = harness(repo, fakeAgents({ write: [] }));
  const stages = ["spec", "build", "review", "merge"] as const;
  for (const [i, stage] of stages.entries())
    await h.store.save({ id: `T${i + 1}`, title: "a", stage, status: "blocked", halted: true, owned: [`src/${i}`] });
  // Only how lifted() saves them is under test, so none of them goes on to work.
  h.engine["build"] = async () => {};
  h.engine["draftSpec"] = async () => {};
  h.engine["mergeStage"].run = async () => {};
  const saves: Task[] = [];
  const save = h.store.save.bind(h.store);
  h.store.save = async (t) => {
    saves.push({ ...t });
    await save(t);
  };
  await h.engine.lifted();
  expect(saves.filter((t) => t.status === "blocked" && !t.halted)).toEqual([]);
  expect((await h.store.list()).map((t) => [t.status, t.halted])).toEqual([
    ["working", undefined],
    ["queued", undefined],
    ["queued", undefined],
    ["working", undefined],
  ]);
});

test("a task a halt stopped carries on at start when the halt was lifted while Orbit was closed", async () => {
  const repo = await tempRepo();
  const prompts: string[] = [];
  const h = harness(repo, fakeAgents({ write: (p) => (prompts.push(p), []) }));
  await h.store.save({
    id: "T1",
    title: "a",
    stage: "build",
    status: "blocked",
    halted: true,
    owned: ["src"],
    note: "Stopped by orbit halt.",
  });
  await h.engine.resume();
  expect(h.cards).toEqual([]);
  await until(() => prompts.length > 0);
  expect(h.tasks.get("T1")?.status).not.toBe("blocked");
});

test("a halted task's open question shows after a restart, and closes when the halt is lifted", async () => {
  const repo = await tempRepo();
  const h = harness(repo, fakeAgents({ write: [] }));
  halt(repo);
  await h.store.save({
    id: "T1",
    title: "a",
    stage: "build",
    status: "blocked",
    halted: true,
    owned: ["src"],
    note: "Stopped by orbit halt.",
  });
  await h.engine.askUser("T1", "Q?", ["x", "y"]);
  h.cards.length = 0;
  await h.engine.resume();
  expect(h.cards.map((c) => c.id.split("-")[1])).toEqual(["question"]);
  lift(repo);
  await h.engine.lifted();
  expect(h.tasks.get("T1")?.question).toBeUndefined();
  expect(h.answered).toEqual(["T1 Orbit moved the task on, so the question is closed."]);
});

test("recreate_task drops the task, copies it, and moves a queued dependent to the copy", async () => {
  const h = harness(await tempRepo(), fakeAgents({ write: ownFile, slow: 100 }));
  await h.engine.createTask({ title: "a", brief: "Do a.", owned: ["src/T1.ts"] });
  await h.engine.decide(await h.specCard("T1"), "approve");
  await until(() => !!h.tasks.get("T1")?.branch);
  const old = (await h.store.load("T1"))!;
  await h.store.save({ id: "T2", title: "b", stage: "build", status: "queued", owned: ["src/T2.ts"], after: ["T1"] });
  const r = await h.engine.recreateTask("T1", "wrong approach");
  expect(r.copy.id).toBe("T3");
  expect(r.waiting).toEqual(["T2"]);
  expect((await h.store.load("T1"))?.status).toBe("dropped");
  expect(await h.store.load("T3")).toMatchObject({ title: "a", owned: ["src/T1.ts"] });
  expect(await h.store.read("T3", "brief.md")).toBe(
    `Do a.\n\nRecreated from T1, because wrong approach. Its branch is ${old.branch}. Ask the worker to read it with git if it helps, for example \`git diff <base>...${old.branch}\`.\n`,
  );
  // The old task's flow and the queue have settled.
  await h.engine.reload.idle("flow");
  const dep = (await h.store.load("T2"))!;
  expect(dep.after).toEqual(["T3"]);
  expect(dep.status).toBe("queued");
  expect(dep.note ?? "").not.toContain("dropped");
});

test("recreate_task closes the open question on a task that was already dropped", async () => {
  const h = harness(await tempRepo(), fakeAgents({ write: [] }));
  await h.store.save({ id: "T1", title: "a", stage: "build", status: "dropped", owned: ["src/a.ts"] });
  await h.engine.askUser("T1", "Q?", ["x", "y"]);
  const r = await h.engine.recreateTask("T1", "back");
  expect((await h.store.load("T1"))?.question).toBeUndefined();
  expect(h.answered).toEqual([`T1 recreated as ${r.copy.id}: back`]);
});

test("recreate_task refuses a done or missing task, and copies an already dropped one", async () => {
  const h = harness(await tempRepo(), fakeAgents({ write: [] }));
  await h.store.save({ id: "T1", title: "a", stage: "build", status: "done", owned: ["src/a.ts"] });
  await h.store.save({ id: "T2", title: "b", stage: "build", status: "dropped", owned: ["src/b.ts"], after: ["T1"] });
  await h.store.write("T2", "brief.md", "Do b.");
  await expect(h.engine.recreateTask("T1", "x")).rejects.toThrow("T1 is already done");
  await expect(h.engine.recreateTask("T9", "x")).rejects.toThrow("There's no task T9");
  expect((await h.store.list()).map((t) => t.id)).toEqual(["T1", "T2"]);
  const r = await h.engine.recreateTask("T2", "back");
  expect(r.copy).toMatchObject({ title: "b", owned: ["src/b.ts"], after: ["T1"] });
  expect(await h.store.read(r.copy.id, "brief.md")).toBe("Do b.\n\nRecreated from T2, because back.\n");
});

test("recreate_task takes a new title and after, and an empty after clears it", async () => {
  const h = harness(await tempRepo(), fakeAgents({ write: [] }));
  await h.store.save({ id: "T1", title: "a", stage: "build", status: "done", owned: ["src/a.ts"] });
  await h.store.save({ id: "T2", title: "b", stage: "build", status: "done", owned: ["src/b.ts"] });
  await h.store.save({ id: "T3", title: "c", stage: "build", status: "dropped", owned: ["src/c.ts"], after: ["T1"] });
  const titled = await h.engine.recreateTask("T3", "x", { title: "new" });
  expect(titled.copy).toMatchObject({ title: "new", after: ["T1"] });
  const moved = await h.engine.recreateTask("T3", "x", { after: ["T2"] });
  expect(moved.copy).toMatchObject({ title: "c", after: ["T2"] });
  const cleared = await h.engine.recreateTask("T3", "x", { after: [] });
  expect(cleared.copy.after).toBeUndefined();
});

test("recreate_task changes nothing when the new after is missing, dropped or would loop", async () => {
  const h = harness(await tempRepo(), fakeAgents({ write: [] }));
  await h.store.save({ id: "T1", title: "a", stage: "build", status: "blocked", owned: ["src/a.ts"] });
  await h.store.save({ id: "T2", title: "b", stage: "build", status: "queued", owned: ["src/b.ts"], after: ["T1"] });
  await h.store.save({ id: "T3", title: "c", stage: "build", status: "queued", owned: ["src/c.ts"], after: ["T2"] });
  await h.store.save({ id: "T4", title: "d", stage: "build", status: "dropped", owned: ["src/d.ts"] });
  const before = await h.store.list();
  await expect(h.engine.recreateTask("T1", "x", { after: ["T9"] })).rejects.toThrow("There's no task T9");
  await expect(h.engine.recreateTask("T1", "x", { after: ["T4"] })).rejects.toThrow("T4 was dropped");
  await expect(h.engine.recreateTask("T1", "x", { after: ["T1"] })).rejects.toThrow("can't build on T1");
  await expect(h.engine.recreateTask("T1", "x", { after: ["T3"] })).rejects.toThrow("can't build on T1");
  expect(await h.store.list()).toEqual(before);
});
