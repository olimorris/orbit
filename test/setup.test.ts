import { afterAll, expect, test } from "bun:test";
import { $ } from "bun";
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { Engine, type Card, type StartAgent } from "../src/tasks/engine.ts";
import { TaskStore, type Task } from "../src/tasks/store.ts";
import { checkConfig, loadWorkflow } from "../src/config/load.ts";
import { defaultWorkflow, type Workflow } from "../src/config/workflow.ts";
import { serveMcp } from "../src/mcp/server.ts";
import * as git from "../src/tasks/git.ts";
import { plain as plainFormat } from "../src/tasks/git.ts";
import type { Forge } from "../src/merge/forge.ts";
import { callTool, ownedFrom, specMarkdown, verdictArgs } from "./fixtures/stage.ts";
import { skipOriginCheck } from "./fixtures/origin.ts";
import { withStages } from "./fixtures/lifecycle.ts";
import { initRepo } from "./repo.ts";
import { tempDir } from "./temp.ts";

skipOriginCheck();

const servers: { stop(): void }[] = [];
afterAll(() => {
  for (const s of servers) s.stop();
});

const until = async (f: () => boolean) => {
  const end = Date.now() + 15_000;
  while (!f() && Date.now() < end) await Bun.sleep(25);
  expect(f()).toBe(true);
};

async function tempRepo() {
  const dir = tempDir("orbit-setup-");
  await initRepo(dir);
  return dir;
}

/** The repo has no remote, so no forge call is made. */
const unused = async (): Promise<never> => {
  throw new Error("offline");
};
const offline: Forge = { open: unused, view: unused, required: unused, merge: unused, close: unused };

/** work runs as each worker turn, with the worktree and the turn's number. */
async function start(workflow: Partial<Workflow>, work: (cwd: string, turn: number) => Promise<void>) {
  const repo = await tempRepo();
  const store = new TaskStore(repo);
  const tasks = new Map<string, Task>();
  const cards: Card[] = [];
  const workers: string[] = [];
  const prompts: string[] = [];
  const agents: StartAgent = async (o) => {
    if (o.instructions?.includes("You are a worker")) workers.push(o.cwd);
    return {
      async prompt(text: string) {
        if (o.instructions?.includes("You are a spec agent"))
          await callTool(o, "submit_spec", { markdown: specMarkdown(ownedFrom(text), "SPEC") });
        else if (o.instructions?.includes("You are a reviewer")) await callTool(o, "submit_verdict", verdictArgs());
        else {
          prompts.push(text);
          await work(o.cwd, prompts.length);
          await callTool(o, "submit_build", { summary: "Done." });
        }
        o.onEvent({ kind: "done", stopReason: "end_turn" });
      },
      async cancel() {},
      close() {},
    };
  };
  const engine = new Engine(
    repo,
    withStages({ ...defaultWorkflow, ...workflow }),
    store,
    agents,
    {
      task: (t) => tasks.set(t.id, t),
      card: (c) => cards.push(c),
      brief: () => {},
      feed: () => {},
      thread: () => {},
      notice: () => {},
      update: () => {},
    },
    { worker: "You are a worker", reviewer: "You are a reviewer", spec: "You are a spec agent" },
    { workers: 1 },
    offline,
  );
  servers.push(serveMcp(engine, store));
  const t = await engine.createTask({ title: "Add a", brief: "a", owned: ["a.txt"] });
  const spec = () => cards.findLast((c) => c.id.includes("-spec-"));
  await until(() => !!spec());
  await engine.decide(spec()!.id, "approve");
  const task = () => tasks.get(t.id)!;
  const settled = () => until(() => ["done", "blocked", "needs-you"].includes(tasks.get(t.id)?.status ?? ""));
  /** The finished task's worktree is kept while it holds uncommitted files. */
  const file = (name: string) => join(repo, ".orbit/state/worktrees", t.id, name);
  const read = (name: string) => readFileSync(file(name), "utf8");
  return { repo, engine, cards, workers, prompts, task, settled, file, read };
}

const write = (cwd: string, name: string, text: string) => Bun.write(join(cwd, name), text).then(() => {});

test("worktreeSetup runs once in the new worktree, before the worker, and not again on a retry", async () => {
  let there = false;
  const h = await start(
    { hooks: { worktreeSetup: ['echo "$ORBIT_TASK $ORBIT_BRANCH" >> .setup-ran'] } },
    async (cwd, turn) => {
      there = existsSync(join(cwd, ".setup-ran"));
      if (turn === 1) throw new Error("boom");
      await write(cwd, "a.txt", "a\n");
    },
  );
  await h.settled();
  expect(h.task().status).toBe("blocked");
  expect(there).toBe(true);
  await h.engine.decide(h.cards.findLast((c) => c.id.includes("-blocked-"))!.id, "approve");
  await until(() => h.task().status === "done");
  expect(h.read(".setup-ran")).toBe(`${h.task().id} ${h.task().branch}\n`);
});

test("a failed worktreeSetup command blocks the task before any worker starts, and later commands don't run", async () => {
  const h = await start({ hooks: { worktreeSetup: ["echo nope; exit 3", "touch .later"] } }, async () => {});
  await h.settled();
  expect(h.task().status).toBe("blocked");
  expect(h.task().note).toContain("echo nope; exit 3");
  expect(h.task().note).toContain("Exit code 3.");
  expect(h.workers).toEqual([]);
  expect(existsSync(h.file(".later"))).toBe(false);
});

test("files setup and checks wrote outside owned paths are left alone and don't fail the step", async () => {
  const h = await start(
    {
      hooks: { worktreeSetup: ["echo env > .env; echo changed > README.md"] },
      // Fails the first time, so a second round runs with the check's output already there.
      done: {
        checks: ["echo out >> report.txt; ! test -f a.txt || grep -q two a.txt"],
        criteria: [],
        docsToKeepCurrent: [],
        checkRetries: 0,
      },
    },
    async (cwd, turn) => write(cwd, "a.txt", turn === 1 ? "one\n" : "two\n"),
  );
  await h.settled();
  expect(h.task().status).toBe("done");
  expect(h.prompts).toHaveLength(2);
  expect(h.prompts[1]).not.toContain("outside your owned paths");
  expect(h.read(".env")).toBe("env\n");
  expect(h.read("README.md")).toBe("changed\n");
  expect(h.read("report.txt")).toBe("out\nout\n");
  expect((await $`git show --name-only --format= ${h.task().branch!}`.cwd(h.repo).text()).trim()).toBe("a.txt");
});

test("what a worker's turn creates, changes or deletes outside owned paths is put back and reported", async () => {
  const h = await start(
    { hooks: { worktreeSetup: ["echo env > .env; echo keep > .keep; echo changed > README.md"] } },
    async (cwd, turn) => {
      await write(cwd, "a.txt", "a\n");
      if (turn > 1) return;
      await write(cwd, ".env", "mine\n");
      await write(cwd, "new.txt", "new\n");
      await $`rm .keep && git checkout -q README.md && git add -A`.cwd(cwd).quiet();
    },
  );
  await h.settled();
  expect(h.task().status).toBe("done");
  for (const f of [".env", ".keep", "README.md", "new.txt"]) expect(h.prompts[1]).toContain(f);
  expect(h.read(".env")).toBe("env\n");
  expect(h.read(".keep")).toBe("keep\n");
  expect(h.read("README.md")).toBe("changed\n");
  expect(existsSync(h.file("new.txt"))).toBe(false);
});

test("commits: plain commits with the task title unchanged", async () => {
  const h = await start({ commits: plainFormat }, async (cwd) => write(cwd, "a.txt", "a\n"));
  await h.settled();
  expect((await $`git log -1 --format=%s ${h.task().branch!}`.cwd(h.repo).text()).trim()).toBe("Add a");
});

test("workflow.yaml reads worktreeSetup and commits", async () => {
  const repo = await tempRepo();
  const load = async (yaml: string) => {
    await Bun.write(join(repo, ".orbit/workflow.yaml"), yaml);
    return loadWorkflow(repo);
  };
  expect(await load("hooks:\n  worktreeSetup: bun install\ncommits: plain\n")).toMatchObject({
    commits: plainFormat,
    hooks: { worktreeSetup: ["bun install"] },
  });
  expect((await load("done: {}\n")).commits.format).toBe("{type}({scope}): {subject}");
  expect(await load("commits:\n  format: '{id} {subject}'\n  types: [a]\n  scopes: [s]\n")).toMatchObject({
    commits: { format: "{id} {subject}", types: ["a"], scopes: ["s"] },
  });
  const bad = async (yaml: string) => {
    await Bun.write(join(repo, ".orbit/workflow.yaml"), yaml);
    return (await checkConfig(repo)).lifecycle.map((p) => p.message);
  };
  expect(await bad("commits: fancy\n")).toEqual([expect.stringContaining('commits is "fancy"')]);
  expect(await bad("commits:\n  format: '{nope}'\n")).toEqual([expect.stringContaining("unknown placeholder {nope}")]);
  expect(await bad("commits:\n  types: []\n  scopes: [1]\n")).toHaveLength(2);
  expect(await bad("commits:\n  format: '{type}: {title}'\n")).toEqual([]);
});

test("a rebase carries on past a tracked file a setup command changed, and puts the change back", async () => {
  const repo = await tempRepo();
  const wt = await git.addWorktree(repo, "T1", "x");
  await Bun.write(join(repo, "other.txt"), "more\n");
  await git.commitFiles(repo, ["other.txt"], "other");
  await Bun.write(join(wt.path, "README.md"), "set up\n");
  expect(await git.rebaseOnto(wt.path, await git.revParse(repo, "main"), wt.base)).toEqual({ conflicts: [] });
  expect(readFileSync(join(wt.path, "README.md"), "utf8")).toBe("set up\n");
});
