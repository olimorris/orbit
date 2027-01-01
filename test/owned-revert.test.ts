import { afterAll, expect, onTestFinished, test } from "bun:test";
import { $ } from "bun";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { Engine, type StartAgent } from "../src/tasks/engine.ts";
import { TaskStore, type Task } from "../src/tasks/store.ts";
import { testGlobs } from "../src/config/autonomy.ts";
import { loadWorkflow } from "../src/config/load.ts";
import { defaultWorkflow, type Workflow } from "../src/config/workflow.ts";
import { initLog, stopLog } from "../src/log.ts";
import { serveMcp } from "../src/mcp/server.ts";
import type { Forge } from "../src/merge/forge.ts";
import { briefOf, callTool, ownedFrom, specMarkdown, verdictArgs } from "./fixtures/stage.ts";
import { skipOriginCheck } from "./fixtures/origin.ts";
import { withStages } from "./fixtures/lifecycle.ts";
import { tempDir } from "./temp.ts";

// A worker that changes files outside its owned paths, the way a real agent might. Orbit puts them back after the turn.
skipOriginCheck();

const until = async (f: () => boolean, ms = 25_000) => {
  const end = Date.now() + ms;
  while (!f() && Date.now() < end) await Bun.sleep(25);
  expect(f()).toBe(true);
};
const refuse = async () => {
  throw new Error("offline");
};
const offline: Forge = { open: refuse, view: refuse, required: refuse, merge: refuse, close: refuse };
const servers: { stop(): void }[] = [];
afterAll(() => {
  for (const s of servers) s.stop();
});

/** A repo whose main holds README.md, docs/guide.md, config/app.json and src/seed.ts. */
async function tempRepo() {
  const dir = tempDir();
  await $`git init -q -b main && git config user.email t@t && git config user.name t && echo hi > README.md && mkdir -p docs config src && echo guide > docs/guide.md && echo '{}' > config/app.json && echo seed > src/seed.ts && git add . && git commit -qm init`.cwd(
    dir,
  );
  return dir;
}

type Run = {
  /** Runs in the worktree on the worker's first turn, after it writes src/a.ts. */
  first?: (cwd: string) => Promise<void>;
  /** Runs first on every turn, not just the first, so the task blocks with its worktree kept for a look. */
  always?: boolean;
  /** Runs once when the worker's session starts, before any turn. Stands in for a setup command's output. */
  setup?: (cwd: string) => Promise<void>;
  workflow?: Partial<Workflow>;
};

/** Runs one task that owns src to its end or its block, and returns what a test needs to look at. */
async function run(opts: Run) {
  const repo = await tempRepo();
  const log = join(tempDir("orbit-log-"), "log.jsonl");
  initLog(repo, {}, log);
  onTestFinished(() => stopLog());
  const prompts: string[] = [];
  const agents: StartAgent = async (o) => {
    if (o.instructions?.includes("You are a worker")) await opts.setup?.(o.cwd);
    let turns = 0;
    return {
      async prompt(text: string) {
        if (o.instructions?.includes("You are a spec agent"))
          await callTool(o, "submit_spec", { markdown: specMarkdown(ownedFrom(text), "SPEC DRAFT\n" + briefOf(text)) });
        else if (o.instructions?.includes("You are a reviewer"))
          await callTool(o, "submit_verdict", verdictArgs("approve"));
        else {
          prompts.push(text);
          await Bun.write(join(o.cwd, "src/a.ts"), `x${turns}\n`);
          if (turns++ === 0 || opts.always) await opts.first?.(o.cwd);
          await callTool(o, "submit_build", { summary: "Done." });
        }
        o.onEvent({ kind: "done", stopReason: "end_turn" });
      },
      async cancel() {},
      close() {},
    };
  };
  const tasks = new Map<string, Task>();
  const cards: { id: string }[] = [];
  const store = new TaskStore(repo);
  const engine = new Engine(
    repo,
    withStages({ ...defaultWorkflow, ...opts.workflow }),
    store,
    agents,
    { task: (t) => tasks.set(t.id, t), card: (c) => cards.push(c), feed: () => {}, thread: () => {}, notice: () => {} },
    { worker: "You are a worker", reviewer: "You are a reviewer", spec: "You are a spec agent" },
    { workers: 1 },
    offline,
  );
  servers.push(serveMcp(engine, store));
  await engine.createTask({ title: "Add a", brief: "x", owned: ["src"] });
  await until(() => cards.length > 0);
  await engine.decide(cards[0]!.id, "approve");
  await until(() => ["done", "blocked"].includes(tasks.get("T1")?.status ?? ""));
  const task = tasks.get("T1")!;
  const branch = task.branch!;
  const wt = task.worktree ?? join(repo, ".orbit/state/worktrees/T1");
  /** What the task's branch holds at path, or undefined. */
  const onBranch = async (path: string) => {
    const r = await $`git show ${branch}:${path}`.cwd(repo).quiet().nothrow();
    return r.exitCode === 0 ? r.text() : undefined;
  };
  const branchFiles = async () =>
    (await $`git diff --name-only main...${branch}`.cwd(repo).text()).split("\n").filter(Boolean);
  const logged = () => {
    stopLog();
    return readFileSync(log, "utf8")
      .trim()
      .split("\n")
      .map((l) => JSON.parse(l))
      .filter((l) => l.event === "reverted_outside_owned");
  };
  return { repo, task, prompts, onBranch, branchFiles, logged, at: (p: string) => join(wt, p) };
}

test("an edit to a tracked file outside the owned paths is restored, never committed and logged by name", async () => {
  const r = await run({
    first: async (cwd) => {
      await Bun.write(join(cwd, "README.md"), "hi\nhacked\n");
    },
  });
  expect(r.task.status).toBe("done");
  expect(await r.onBranch("README.md")).toBe("hi\n");
  expect(await r.branchFiles()).toEqual(["src/a.ts"]);
  expect(r.logged()[0].files).toEqual(["README.md"]);
  // The worker is told once which file went back.
  expect(r.prompts).toHaveLength(2);
  expect(r.prompts[1]).toContain("README.md");
});

test("a new file in a new directory outside the owned paths is removed and never committed", async () => {
  const r = await run({
    first: async (cwd) => {
      await Bun.write(join(cwd, "scratch/deep/notes.md"), "n\n");
    },
  });
  expect(r.task.status).toBe("done");
  expect(await r.onBranch("scratch/deep/notes.md")).toBeUndefined();
  expect(await r.branchFiles()).toEqual(["src/a.ts"]);
  expect(r.logged()[0].files).toEqual(["scratch/deep/notes.md"]);
});

test("a tracked file deleted outside the owned paths comes back with its contents and the deletion is never committed", async () => {
  const r = await run({
    first: async (cwd) => {
      await $`rm docs/guide.md config/app.json`.cwd(cwd);
    },
  });
  expect(r.task.status).toBe("done");
  expect(await r.onBranch("docs/guide.md")).toBe("guide\n");
  expect(await r.branchFiles()).toEqual(["src/a.ts"]);
  expect(r.logged()[0].files.sort()).toEqual(["config/app.json", "docs/guide.md"]);
});

test("changes made through a shell command are put back: sed -i on a tracked file, and a script the worker writes and runs", async () => {
  const r = await run({
    first: async (cwd) => {
      await $`sed -i.bak 's/hi/bye/' README.md && rm README.md.bak`.cwd(cwd);
      // The script sits outside the owned paths too, and writes two more files.
      await Bun.write(
        join(cwd, "tools/gen.sh"),
        "echo generated > config/out.txt\necho '{\"a\":1}' > config/app.json\n",
      );
      await $`sh tools/gen.sh`.cwd(cwd);
    },
  });
  expect(r.task.status).toBe("done");
  expect(await r.branchFiles()).toEqual(["src/a.ts"]);
  expect(r.logged()[0].files.sort()).toEqual(["README.md", "config/app.json", "config/out.txt", "tools/gen.sh"]);
});

test("a file already dirty before the turn is left alone, and a turn that changes it further gets its pre-turn contents back", async () => {
  const setup = async (cwd: string) => {
    await Bun.write(join(cwd, "config/app.json"), '{"setup":true}\n');
    await Bun.write(join(cwd, "config/generated.txt"), "from setup\n");
  };
  // The worker offends on every turn, so the task blocks and its worktree is kept to look at.
  // A turn that leaves the setup files be: only the README is put back.
  const calm = await run({
    setup,
    always: true,
    first: async (cwd) => {
      await Bun.write(join(cwd, "README.md"), "hi\nno\n");
    },
  });
  expect(calm.task.status).toBe("blocked");
  expect(readFileSync(calm.at("config/app.json"), "utf8")).toBe('{"setup":true}\n');
  expect(readFileSync(calm.at("config/generated.txt"), "utf8")).toBe("from setup\n");
  expect(readFileSync(calm.at("README.md"), "utf8")).toBe("hi\n");
  for (const entry of calm.logged()) expect(entry.files).toEqual(["README.md"]);

  // A turn that changes them: they go back to the setup's output, not the committed version.
  const busy = await run({
    setup,
    always: true,
    first: async (cwd) => {
      await Bun.write(join(cwd, "config/app.json"), '{"worker":true}\n');
      await $`rm config/generated.txt`.cwd(cwd);
    },
  });
  expect(busy.task.status).toBe("blocked");
  expect(readFileSync(busy.at("config/app.json"), "utf8")).toBe('{"setup":true}\n');
  expect(readFileSync(busy.at("config/generated.txt"), "utf8")).toBe("from setup\n");
  expect(busy.logged()[0].files.sort()).toEqual(["config/app.json", "config/generated.txt"]);
  // Nothing outside src reached the branch.
  expect(await busy.branchFiles()).toEqual([]);
});

test("owned.alsoEditable keeps a matching file and owns it, while a file outside it still goes back", async () => {
  const r = await run({
    workflow: { owned: { alsoEditable: ["config/**"] } },
    first: async (cwd) => {
      await Bun.write(join(cwd, "config/app.json"), '{"ok":1}\n');
      await Bun.write(join(cwd, "README.md"), "hi\nno\n");
    },
  });
  expect(r.task.status).toBe("done");
  expect(await r.onBranch("config/app.json")).toBe('{"ok":1}\n');
  expect(await r.onBranch("README.md")).toBe("hi\n");
  expect(r.task.owned).toEqual(["src", "config/app.json"]);
  expect(r.logged()[0].files).toEqual(["README.md"]);
});

test("hands-off, with no owned.alsoEditable written, keeps test/x.test.ts and README.md and owns them", async () => {
  const home = tempDir("orbit-home-");
  const was = process.env.HOME;
  process.env.HOME = home;
  onTestFinished(() => {
    process.env.HOME = was;
  });
  // The level's default is read from the repo's config when the workflow loads.
  const probe = await tempRepo();
  await Bun.write(join(probe, ".orbit/config.json"), JSON.stringify({ autonomy: "hands-off" }));
  const workflow = await loadWorkflow(probe);
  expect(workflow.owned.alsoEditable).toEqual([...testGlobs, "README.md"]);
  const r = await run({
    workflow: { owned: workflow.owned },
    first: async (cwd) => {
      await Bun.write(join(cwd, "test/x.test.ts"), "t\n");
      await Bun.write(join(cwd, "README.md"), "hi\nmore\n");
      await Bun.write(join(cwd, "docs/guide.md"), "changed\n");
    },
  });
  expect(r.task.status).toBe("done");
  expect(await r.onBranch("test/x.test.ts")).toBe("t\n");
  expect(await r.onBranch("README.md")).toBe("hi\nmore\n");
  expect(await r.onBranch("docs/guide.md")).toBe("guide\n");
  expect(r.task.owned).toEqual(["src", "README.md", "test/x.test.ts"]);
});

test("a done.docsToKeepCurrent file the spec didn't list is kept and committed", async () => {
  const r = await run({
    workflow: { done: { ...defaultWorkflow.done, docsToKeepCurrent: ["docs/guide.md"] } },
    first: async (cwd) => {
      await Bun.write(join(cwd, "docs/guide.md"), "guide\nupdated\n");
      await Bun.write(join(cwd, "README.md"), "hi\nno\n");
    },
  });
  // README.md isn't a doc here, so it goes back and the doc stays.
  expect(r.task.status).toBe("done");
  expect(await r.onBranch("docs/guide.md")).toBe("guide\nupdated\n");
  expect(await r.onBranch("README.md")).toBe("hi\n");
  expect(r.logged()[0].files).toEqual(["README.md"]);
});
