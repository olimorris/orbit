import { afterAll, expect, test } from "bun:test";
import { $ } from "bun";
import { rm } from "node:fs/promises";
import { join } from "node:path";
import { defaultWorkflow } from "../src/config/workflow.ts";
import { serveMcp } from "../src/mcp/server.ts";
import type { Forge } from "../src/merge/forge.ts";
import { Engine, type Card, type StartAgent } from "../src/tasks/engine.ts";
import { TaskStore, type Task } from "../src/tasks/store.ts";
import {
  buildWalkthrough,
  changeOf,
  parseRef,
  parseSteps,
  pickLines,
  takeWalkthrough,
  SAVED,
  PENDING,
} from "../src/tasks/results/walkthrough.ts";
import { withStages } from "./fixtures/lifecycle.ts";
import { githubOrigin } from "./fixtures/origin.ts";
import { callTool, specMarkdown, verdictArgs } from "./fixtures/stage.ts";
import { tempDir } from "./temp.ts";

const dirs: string[] = [];
const servers: { stop(): void }[] = [];
afterAll(async () => {
  for (const s of servers) s.stop();
  for (const d of dirs) await rm(d, { recursive: true, force: true });
});
const tmp = async () => {
  const d = tempDir("orbit-walk-");
  dirs.push(d);
  return d;
};
const sh = (cwd: string, script: string) => $`sh -ec ${script}`.cwd(cwd).quiet().text();
const save = (message: string) => `git add -A && git commit -qm ${message}`;

const OLD = "one\ntwo\nthree\nfour\nfive\nsix\nseven\neight\nnine\nten\n";

/** main has src.txt and old.txt. The task's branch changes line 2, drops line 8 and deletes old.txt. */
async function changedRepo() {
  const repo = await tmp();
  await sh(repo, "git init -q -b main && git config user.email t@t && git config user.name t");
  await Bun.write(join(repo, "src.txt"), OLD);
  await Bun.write(join(repo, "old.txt"), "gone\nfor good\n");
  await sh(repo, `${save("init")} && git checkout -qb task`);
  const base = (await sh(repo, "git rev-parse HEAD")).trim();
  await Bun.write(join(repo, "src.txt"), OLD.replace("two", "TWO").replace("eight\n", ""));
  await rm(join(repo, "old.txt"));
  await sh(repo, save("change"));
  return { repo, base };
}

test("a ref is a path with a line, a range or nothing", () => {
  expect(parseRef("src/a.ts:10-24")).toEqual({ path: "src/a.ts", from: 10, to: 24 });
  expect(parseRef("src/a.ts:10")).toEqual({ path: "src/a.ts", from: 10, to: 10 });
  expect(parseRef("src/a.ts")).toEqual({ path: "src/a.ts" });
  expect(parseRef("src/a.ts:9-2")).toBeUndefined();
  expect(parseRef("src/a.ts:0")).toBeUndefined();
});

test("a walkthrough is a list of steps, each with a title, why and refs", () => {
  expect(parseSteps([{ title: " A\nstep ", why: "Because.", refs: [] }])).toEqual([
    { title: "A step", why: "Because.", refs: [] },
  ]);
  for (const bad of [
    "steps",
    [],
    [{ title: "A" }],
    [{ title: "", why: "w", refs: [] }],
    [{ title: "A", why: "w", refs: "src" }],
    [{ title: "A", why: "w", refs: [1] }],
    [null],
  ])
    expect(parseSteps(bad)).toBeUndefined();
});

test("a range takes its new lines, with the removed lines next to them", () => {
  const diff = "diff --git a/f b/f\n--- a/f\n+++ b/f\n@@ -1,5 +1,4 @@\n a\n-b\n+B\n c\n-d\n e\n";
  expect(pickLines(diff, 2, 2)?.lines).toEqual(["-b", "+B"]);
  expect(pickLines(diff, 1, 3)?.lines).toEqual([" a", "-b", "+B", " c", "-d"]);
  // A removal sits between new lines 3 and 4, so either side names it.
  expect(pickLines(diff, 3, 3)?.lines).toEqual([" c", "-d"]);
  expect(pickLines(diff, 4, 4)?.lines).toEqual(["-d", " e"]);
  // Nothing changed in the range, and a path alone is only for a deleted file.
  expect(pickLines(diff, 1, 1)).toBeUndefined();
  expect(pickLines(diff)).toBeUndefined();
});

test("each line has its number, the old file's for a removed one", () => {
  // Three lines added at the top, so the old and new numbers differ from there on.
  const diff = "@@ -1,6 +1,8 @@\n+x\n+y\n+z\n a\n b\n-c\n-d\n+D\n e\n-f\n";
  expect(pickLines(diff, 4, 7)?.numbers).toEqual([4, 5, 3, 4, 6, 7, 6]);
  // A ref that starts partway through a change keeps every removed line's own number.
  expect(pickLines("@@ -10,3 +20,3 @@\n-a\n+x\n+y\n b\n", 21, 21)).toEqual({ lines: ["-a", "+y"], numbers: [10, 21] });
  expect(pickLines("deleted file mode 100644\n@@ -1,2 +0,0 @@\n-a\n-b\n")).toEqual({
    lines: ["-a", "-b"],
    numbers: [1, 2],
  });
});

test("the lines come from the commit, and a ref that names no change is left out", async () => {
  const { repo, base } = await changedRepo();
  const store = new TaskStore(repo);
  const task: Task = { id: "T1", title: "x", stage: "build", status: "working", owned: [], worktree: repo, base };
  const value = {
    summary: "s",
    walkthrough: [
      { title: "Shout", why: "Louder.", refs: ["src.txt:2", "src.txt:5", "nope.txt:1", "src.txt"] },
      { title: "Trim", why: "Less.", refs: ["./src.txt:7-8", "old.txt"] },
    ],
  };
  await takeWalkthrough(store, task, value);
  expect(value).toEqual({ summary: "s" } as never);
  await buildWalkthrough(store, task);
  expect(JSON.parse((await store.read("T1", SAVED))!).steps).toEqual([
    { title: "Shout", why: "Louder.", blocks: [{ path: "src.txt", lines: ["-two", "+TWO"], numbers: [2, 2] }] },
    {
      title: "Trim",
      why: "Less.",
      blocks: [
        { path: "src.txt", lines: [" seven", "-eight", " nine"], numbers: [7, 8, 8] },
        { path: "old.txt", lines: ["-gone", "-for good"], numbers: [1, 2] },
      ],
    },
  ]);
  expect(await store.read("T1", PENDING)).toBeUndefined();
});

test("a waiting walkthrough is dropped once a later hand-in without one changed the files", async () => {
  const { repo, base } = await changedRepo();
  const store = new TaskStore(await tmp());
  const task: Task = { id: "T1", title: "x", stage: "build", status: "working", owned: [], worktree: repo, base };
  await takeWalkthrough(store, task, { walkthrough: [{ title: "Shout", why: "Louder.", refs: ["src.txt:2"] }] });
  await takeWalkthrough(store, task, {});
  expect(await store.read("T1", PENDING)).toBeDefined();
  await Bun.write(join(repo, "src.txt"), "rewritten\n");
  await takeWalkthrough(store, task, {});
  expect(await store.read("T1", PENDING)).toBeUndefined();
});

test("a clean rebase leaves the change the same, and whitespace doesn't", async () => {
  const { repo, base } = await changedRepo();
  const made = await changeOf(repo, base, "HEAD");
  expect(made).toBeDefined();
  // main gains another file, so the task's commit is replayed on a new one.
  await sh(repo, "git checkout -q main");
  await Bun.write(join(repo, "other.txt"), "zero\n");
  await sh(repo, `${save("other")} && git checkout -q task && git rebase -q main`);
  expect(await changeOf(repo, "main", "HEAD")).toBe(made!);
  await Bun.write(join(repo, "src.txt"), (await Bun.file(join(repo, "src.txt")).text()).replace("TWO", "TWO "));
  await sh(repo, save("space"));
  expect(await changeOf(repo, "main", "HEAD")).not.toBe(made!);
});

test("a file a rebase changes after the hand-in loses its refs, not shows other lines", async () => {
  const repo = await tmp();
  const write = (name: string, lines: string[]) => Bun.write(join(repo, name), lines.join("\n") + "\n");
  const text = ["a", "b", "c", "d", "e", "f", "g", "h", "i", "j"];
  await sh(repo, "git init -q -b main && git config user.email t@t && git config user.name t");
  await write("src.txt", text);
  await write("own.txt", ["x"]);
  await sh(repo, `${save("init")} && git checkout -qb task`);
  // The task's two commits: the first will conflict, the second adds lines above what the first changed.
  await write(
    "src.txt",
    text.map((l) => (l === "h" ? "H" : l)),
  );
  await write("own.txt", ["X"]);
  await sh(repo, save("first"));
  await write("src.txt", ["new", "newer", ...text.map((l) => (l === "h" ? "H" : l))]);
  await sh(repo, `${save("second")} && git checkout -q main`);
  await write(
    "src.txt",
    text.map((l) => (l === "h" ? "theirs" : l)),
  );
  await sh(repo, `${save("theirs")} && git checkout -q task && ! git rebase -q main`);

  // The worker resolves the first commit's conflict and hands in, numbering lines as they are now.
  await write(
    "src.txt",
    text.map((l) => (l === "h" ? "H" : l)),
  );
  const store = new TaskStore(await tmp());
  const task: Task = {
    id: "T1",
    title: "x",
    stage: "merge",
    status: "working",
    owned: [],
    worktree: repo,
    base: (await sh(repo, "git rev-parse main")).trim(),
  };
  await takeWalkthrough(store, task, {
    walkthrough: [{ title: "Shout", why: "Louder.", refs: ["src.txt:8-10", "own.txt:1"] }],
  });
  await sh(repo, "git add -A && GIT_EDITOR=true git rebase --continue");
  await buildWalkthrough(store, task);
  expect(JSON.parse((await store.read("T1", SAVED))!).steps).toEqual([
    { title: "Shout", why: "Louder.", blocks: [{ path: "own.txt", lines: ["-x", "+X"], numbers: [1, 1] }] },
  ]);
});

// The whole path: the worker hands in refs, Orbit commits, opens the PR and holds or merges it.
async function engineRun(maxRisk: "none" | "high", walkthroughs: unknown[]) {
  const repo = await tmp(),
    bare = await tmp();
  await sh(bare, "git init -q --bare -b main");
  await sh(repo, "git init -q -b main && git config user.email t@t && git config user.name t");
  await Bun.write(join(repo, "src.txt"), "one\ntwo\nthree\n");
  await sh(repo, save("init"));
  await githubOrigin(repo, bare);
  await sh(repo, "git push -q origin main");
  let turns = 0,
    branch = "";
  const agents: StartAgent = async (o) => ({
    async prompt() {
      if (o.instructions?.includes("You are a spec agent"))
        await callTool(o, "submit_spec", { markdown: specMarkdown(["src.txt"], "SPEC") });
      else if (o.instructions?.includes("You are a reviewer")) await callTool(o, "submit_verdict", verdictArgs());
      else {
        const n = turns++;
        await sh(o.cwd, n ? "echo more >> src.txt" : "printf 'one\\nTWO\\nthree\\n' > src.txt");
        const r = await callTool(o, "submit_build", {
          summary: "Done.",
          ...(walkthroughs[n] === undefined ? {} : { walkthrough: walkthroughs[n] }),
        });
        expect(r.isError).toBeFalsy();
      }
      o.onEvent({ kind: "done", stopReason: "end_turn" });
    },
    async cancel() {},
    close() {},
  });
  const merged: string[] = [];
  const forge: Forge = {
    open: async (_c, b) => {
      branch = b;
      await sh(repo, `git push -q origin ${b}`);
      return "https://example.test/pr/1";
    },
    view: async () => ({
      state: merged.length ? "MERGED" : "OPEN",
      sha: (await sh(bare, `git rev-parse ${branch}`)).trim(),
      base: "main",
      checks: [],
    }),
    required: async () => [],
    merge: async (_c, pr) => {
      merged.push(pr);
      return undefined;
    },
    close: async () => undefined,
  };
  const cards: Card[] = [],
    tasks = new Map<string, Task>();
  const store = new TaskStore(repo);
  const engine = new Engine(
    repo,
    withStages({
      ...defaultWorkflow,
      spec: { ...defaultWorkflow.spec, advance: "auto" },
      merge: { ...defaultWorkflow.merge, maxRisk, withoutChecks: true },
    }),
    store,
    agents,
    { task: (t) => tasks.set(t.id, structuredClone(t)), card: (c) => cards.push(c), feed: () => {}, notice: () => {} },
    { worker: "You are a worker", reviewer: "You are a reviewer", spec: "You are a spec agent" },
    { workers: 1, checkWait: { total: 0, every: 1 } },
    forge,
  );
  servers.push(serveMcp(engine, store));
  const until = async (f: () => boolean) => {
    const end = Date.now() + 40_000;
    while (!f() && Date.now() < end) await Bun.sleep(25);
    expect(f()).toBe(true);
  };
  await engine.createTask({ title: "Shout", brief: "Shout", owned: ["src.txt"] });
  /** The PR has been held n times and waits for you. */
  const held = (n = 1) =>
    until(() => cards.filter((c) => c.id.includes("-merge-")).length >= n && tasks.get("T1")?.status === "needs-you");
  return { repo, engine, store, tasks, until, held, merged };
}

const step = [{ title: "Shout", why: "Louder.", refs: ["src.txt:2"] }];

test("a held PR carries the walkthrough, until a later commit brings no new one", async () => {
  const h = await engineRun("none", [step, undefined]);
  await h.held();
  const shown = [
    { title: "Shout", why: "Louder.", blocks: [{ path: "src.txt", lines: ["-two", "+TWO"], numbers: [2, 2] }] },
  ];
  expect(h.tasks.get("T1")!.walkthrough).toEqual(shown);
  // Saved on the task, so a restart keeps it.
  expect((await new TaskStore(h.repo).load("T1"))!.walkthrough).toEqual(shown);
  await h.engine.sendBack("T1", "Add a line.");
  await h.held(2);
  expect(h.tasks.get("T1")!.walkthrough).toBeUndefined();
});

test("a new walkthrough in a later hand-in replaces the saved one", async () => {
  const h = await engineRun("none", [step, [{ title: "More", why: "And more.", refs: ["src.txt:4"] }]]);
  await h.held();
  await h.engine.sendBack("T1", "Add a line.");
  await h.held(2);
  expect(h.tasks.get("T1")!.walkthrough).toEqual([
    { title: "More", why: "And more.", blocks: [{ path: "src.txt", lines: ["+more"], numbers: [4] }] },
  ]);
});

test("a hand-in with no walkthrough, a malformed one or a bad ref never stops the task", async () => {
  for (const given of [
    undefined,
    "not steps",
    [{ title: "Bad" }],
    [{ title: "A", why: "B", refs: ["nope:1", "src.txt:900"] }],
  ]) {
    const h = await engineRun("high", [given]);
    await h.until(() => ["done", "blocked", "needs-you"].includes(h.tasks.get("T1")?.status ?? ""));
    expect(h.tasks.get("T1")).toMatchObject({ status: "done" });
    expect(h.merged).toHaveLength(1);
  }
});
