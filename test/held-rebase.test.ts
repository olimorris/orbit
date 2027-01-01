import { afterAll, expect, test } from "bun:test";
import { $ } from "bun";
import { join } from "node:path";
import { Engine, type Card, type StartAgent } from "../src/tasks/engine.ts";
import { TaskStore, type Task } from "../src/tasks/store.ts";
import { defaultWorkflow, type Workflow } from "../src/config/workflow.ts";
import { defaultMerge } from "../src/merge/gate.ts";
import { isConflict, type Forge, type PrView } from "../src/merge/forge.ts";
import { push } from "../src/tasks/git.ts";
import { serveMcp } from "../src/mcp/server.ts";
import { callTool, ownedFrom, specMarkdown, verdictArgs } from "./fixtures/stage.ts";
import { withStages } from "./fixtures/lifecycle.ts";
import { initWithOrigin } from "./repo.ts";
import { tempDir } from "./temp.ts";

const servers: { stop(): void }[] = [];
afterAll(() => {
  for (const s of servers) s.stop();
});

const tmp = () => tempDir("orbit-held-");
const CONFLICT = "X Pull request o/r#1 is not mergeable: the merge commit cannot be cleanly created.";
const POLICY = "X Pull request o/r#1 is not mergeable: the base branch policy prohibits the merge.";

/** A repo with one commit and a bare origin with main on it. */
async function repoWithOrigin() {
  const dir = await tmp();
  const origin = await tmp();
  await initWithOrigin(dir, origin, { track: true });
  return dir;
}

const until = async (f: () => boolean, ms = 15_000) => {
  const end = Date.now() + ms;
  while (!f()) {
    if (Date.now() > end) throw new Error("timed out waiting");
    await Bun.sleep(20);
  }
};

const remote = async (repo: string, branch: string) =>
  (await $`git ls-remote --heads origin ${branch}`.cwd(repo).text()).split("\t")[0]!;
/** A file at the branch's head on origin. The worktrees share the repo's objects, so there's nothing to fetch. */
const onOrigin = async (repo: string, branch: string, file: string) =>
  $`git show ${(await remote(repo, branch)) + ":" + file}`.cwd(repo).text();

/** A forge over a real origin: open sends the branch there, view reads its head, and merge answers from errors, in turn. */
function originForge(errors: (string | undefined)[]) {
  const merges: string[] = [];
  let at: { cwd: string; branch: string };
  const forge: Forge = {
    async open(cwd, branch) {
      at = { cwd, branch };
      await push(cwd, branch);
      return "https://example.test/pr/1";
    },
    async view(): Promise<PrView> {
      return {
        state: "OPEN",
        sha: await remote(at.cwd, at.branch),
        base: "main",
        checks: [{ name: "ci", state: "pass" }],
      };
    },
    async required() {
      return ["ci"];
    },
    async merge(_cwd, _pr, sha) {
      merges.push(sha);
      return errors[merges.length - 1];
    },
    async close() {
      return undefined;
    },
  };
  return { forge, merges };
}

type Setup = {
  errors: (string | undefined)[];
  main?: Record<string, string>;
  resolve?: string;
  fix?: string;
  checks?: string[];
};

/** T1's PR is open and held, then main moves on. */
async function held(o: Setup) {
  const repo = await repoWithOrigin();
  const f = originForge(o.errors);
  const prompts: string[] = [];
  let reviews = 0;
  const cards: Card[] = [];
  const thread: string[] = [];
  const tasks = new Map<string, Task>();
  const store = new TaskStore(repo);
  const agents: StartAgent = async (a) => ({
    async prompt(text: string) {
      if (a.instructions?.includes("You are a spec agent"))
        await callTool(a, "submit_spec", { markdown: specMarkdown(ownedFrom(text)) });
      else if (a.instructions?.includes("You are a reviewer")) {
        reviews++;
        await callTool(a, "submit_verdict", verdictArgs("approve"));
      } else {
        prompts.push(text);
        const edit = text.includes("Orbit is rebasing")
          ? o.resolve
          : text.includes("Orbit rebased")
            ? o.fix
            : text.includes("## From the orchestrator")
              ? `task\n${prompts.length}\n`
              : "task\n";
        if (edit !== undefined) await Bun.write(join(a.cwd, "README.md"), edit);
        await callTool(a, "submit_build", { summary: "Done." });
      }
      a.onEvent({ kind: "done", stopReason: "end_turn" });
    },
    async cancel() {},
    close() {},
  });
  // Built once: a test changes it while the engine runs.
  const workflow = withStages({
    ...defaultWorkflow,
    spec: { ...defaultWorkflow.spec, advance: "auto" },
    done: { checks: o.checks ?? [], criteria: [], docsToKeepCurrent: [] },
  });
  const engine = new Engine(
    repo,
    workflow,
    store,
    agents,
    {
      task: (t) => tasks.set(t.id, t),
      card: (c) => cards.push(c),
      feed: () => {},
      notice: () => {},
      thread: (_id, text) => thread.push(text),
    },
    { worker: "You are a worker", reviewer: "You are a reviewer", spec: "You are a spec agent" },
    { workers: 1, checkWait: { total: 0, every: 1 } },
    f.forge,
  );
  servers.push(serveMcp(engine, store));

  await engine.createTask({ title: "Add a", brief: "a", owned: ["README.md"] });
  await until(() => cards.some((c) => c.id.startsWith("T1-merge-")));
  const task = (await store.load("T1"))!;
  // Without its own worktree, git would run in this repo.
  expect(task.worktree).toStartWith(repo);
  const before = await remote(repo, task.branch!);
  for (const [p, text] of Object.entries(o.main ?? { "other.txt": "main\n" })) await Bun.write(join(repo, p), text);
  await $`git add . && git commit -qm moved`.cwd(repo).quiet();
  await push(repo, "main");

  const approve = async () => {
    await engine.decide(cards.find((c) => c.id.startsWith("T1-merge-"))!.id, "approve");
    await until(() => tasks.get("T1")?.status === "done" || tasks.get("T1")?.status === "blocked");
    return (await store.load("T1"))!;
  };
  return {
    repo,
    engine,
    store,
    workflow,
    cards,
    tasks,
    f,
    task,
    before,
    approve,
    prompts,
    thread,
    reviews: () => reviews,
  };
}

const conflicting = { "README.md": "main\n" };

test("only a conflict counts as one", () => {
  expect(isConflict(CONFLICT)).toBe(true);
  expect(isConflict(POLICY)).toBe(false);
});

test("an approved PR that conflicts is rebased and merged without asking again", async () => {
  const s = await held({ errors: [CONFLICT] });
  // Nothing rebases a held PR before a merge is tried.
  expect(await remote(s.repo, s.task.branch!)).toBe(s.before);
  expect(await s.approve()).toMatchObject({ status: "done", note: "Merged by Orbit, as you approved." });
  expect(s.f.merges).toEqual([s.before, await remote(s.repo, s.task.branch!)]);
  expect(await onOrigin(s.repo, s.task.branch!, "other.txt")).toBe("main\n");
  expect(s.cards.filter((c) => c.id.startsWith("T1-")).length).toBe(1);
});

test("a conflicting rebase goes to the worker, and the checks run before the PR is updated", async () => {
  const s = await held({
    errors: [CONFLICT],
    main: conflicting,
    resolve: "broken\n",
    fix: "both\n",
    checks: ["! grep broken README.md"],
  });
  const done = await s.approve();
  expect(done.status).toBe("done");
  expect(s.prompts.some((p) => p.includes("so its PR can merge") && p.includes("conflict markers: README.md"))).toBe(
    true,
  );
  expect(s.prompts.at(-1)).toContain("its checks now fail");
  expect(await onOrigin(s.repo, s.task.branch!, "README.md")).toBe("both\n");
  expect(done.rounds ?? 0).toBe(0);
  expect(done.sentBack ?? 0).toBe(0);
});

const failures: [string, Partial<Setup>, string][] = [
  [
    "leftover markers",
    { resolve: "<<<<<<< HEAD\nmain\n=======\ntask\n>>>>>>> task\n" },
    "conflict markers in README.md",
  ],
  [
    "checks that keep failing",
    { resolve: "broken\n", checks: ["! grep broken README.md"] },
    "Checks still fail after rebasing",
  ],
];
for (const [name, setup, note] of failures) {
  test(`${name} block the task at merge, and the PR isn't updated`, async () => {
    const s = await held({ errors: [CONFLICT], main: conflicting, ...setup });
    const blocked = await s.approve();
    expect(blocked).toMatchObject({ stage: "merge", status: "blocked" });
    expect(blocked.note).toContain(note);
    expect(await remote(s.repo, s.task.branch!)).toBe(s.before);
    expect(s.f.merges.length).toBe(1);
  });
}

test("a second conflict blocks the task after one rebase", async () => {
  const s = await held({ errors: [CONFLICT, CONFLICT] });
  const blocked = await s.approve();
  expect(blocked).toMatchObject({ stage: "merge", status: "blocked" });
  expect(blocked.note).toContain("cannot be cleanly created");
  expect(s.f.merges.length).toBe(2);
});

test("another merge error blocks the task with no rebase", async () => {
  const s = await held({ errors: [POLICY] });
  const blocked = await s.approve();
  expect(blocked).toMatchObject({ stage: "merge", status: "blocked", base: s.task.base });
  expect(blocked.note).toContain("base branch policy");
  expect(await remote(s.repo, s.task.branch!)).toBe(s.before);
  expect(s.f.merges.length).toBe(1);
});

test("your retry at merge rebases a conflicting PR with no worker turn, and goes through the gate", async () => {
  const s = await held({ errors: [POLICY, CONFLICT] });
  await s.approve();
  // The gate now allows it, so it's the gate that merges.
  s.workflow.merge = { ...defaultMerge, maxRisk: "high" };
  const turns = s.prompts.length;
  await s.engine.decide(s.cards.find((c) => c.id.startsWith("T1-blocked-"))!.id, "approve");
  await until(() => s.tasks.get("T1")?.status === "done");
  expect(s.prompts.length).toBe(turns);
  expect((await s.store.load("T1"))!.sentBack ?? 0).toBe(0);
  expect((await s.store.load("T1"))!.note).toBe("Merged by Orbit: the merge gate passed.");
  expect(s.f.merges.length).toBe(3);
  expect(await onOrigin(s.repo, s.task.branch!, "other.txt")).toBe("main\n");
});

test("your retry at merge that only runs the merge again owes no rebase", async () => {
  const s = await held({ errors: [POLICY] });
  await s.approve();
  const turns = s.prompts.length;
  await s.engine.decide(s.cards.find((c) => c.id.startsWith("T1-blocked-"))!.id, "approve");
  await until(() => s.cards.filter((c) => c.id.startsWith("T1-merge-")).length === 2);
  expect(await s.store.read("T1", "rebase-due.json")).toBeUndefined();
  expect((await s.store.load("T1"))!.base).toBe(s.task.base);
  expect(await remote(s.repo, s.task.branch!)).toBe(s.before);
  expect(s.prompts.length).toBe(turns);
});

for (const owed of [undefined, { fix: "The reviewers asked for changes. Fix the name.", then: "review" }] as const) {
  const how = owed
    ? "gives the worker its owed fix round rebases first"
    : "only runs the reviewers again owes no rebase";
  test(`your retry at review that ${how}`, async () => {
    const s = await held({ errors: [] });
    await s.store.save({ ...s.task, stage: "review", step: "review", status: "blocked", note: "Stuck" });
    if (owed) s.store.setNextJob("T1", { job: owed });
    const turns = s.prompts.length,
      reviews = s.reviews();
    await s.engine.decide("T1-blocked-1", "approve");
    await until(() => s.cards.filter((c) => c.id.startsWith("T1-merge-")).length === 2);
    const task = (await s.store.load("T1"))!;
    expect(s.reviews()).toBeGreaterThan(reviews);
    expect(s.prompts.length).toBe(turns + (owed ? 1 : 0));
    if (owed) {
      expect(s.prompts.at(-1)).toContain("Fix the name.");
      expect(task.base).not.toBe(s.task.base);
      expect(await onOrigin(s.repo, s.task.branch!, "other.txt")).toBe("main\n");
    } else {
      expect(task.base).toBe(s.task.base);
      expect(await s.store.read("T1", "rebase-due.json")).toBeUndefined();
    }
  });
}

test("a send-back at merge gives the worker the note, reviews again and updates the PR, up to the limit", async () => {
  const s = await held({ errors: [POLICY] });
  await s.approve();
  const heldCards = () => s.cards.filter((c) => c.id.startsWith("T1-merge-")).length;
  let head = s.before;
  for (const n of [1, 2]) {
    const cards = heldCards(),
      reviews = s.reviews();
    await s.engine.sendBack("T1", `Note ${n}.`);
    await until(() => heldCards() > cards);
    expect(s.prompts.at(-1)).toContain(`## From the orchestrator\nNote ${n}.`);
    expect(s.reviews()).toBeGreaterThan(reviews);
    const task = (await s.store.load("T1"))!;
    expect(task).toMatchObject({ stage: "merge", status: "needs-you", sentBack: n, pr: s.task.pr });
    const now = await remote(s.repo, task.branch!);
    expect(now).not.toBe(head);
    head = now;
  }
  const turns = s.prompts.length;
  await expect(s.engine.sendBack("T1", "Note 3.")).rejects.toThrow(
    "Ask the user to retry it in its thread, or drop it",
  );
  expect(s.tasks.get("T1")).toMatchObject({ stage: "merge", status: "needs-you" });
  expect(s.prompts.length).toBe(turns);
  expect(s.f.merges.length).toBe(1);
});

/** Someone else adds a commit to the PR's branch, from their own clone. Returns the new head. */
async function pushElsewhere(repo: string, branch: string) {
  const clone = await tmp();
  const url = (await $`git remote get-url origin`.cwd(repo).text()).trim();
  await $`git clone -q -b ${branch} ${url} . && git config user.email o@o && git config user.name o && echo theirs > theirs.txt && git add . && git commit -qm theirs`
    .cwd(clone)
    .quiet();
  await push(clone, branch);
  return remote(repo, branch);
}

for (const fetched of [false, true]) {
  test(`your retry leaves a PR branch that's ahead alone${fetched ? ", once its commits are fetched" : ""}`, async () => {
    const s = await held({ errors: [POLICY] });
    await s.approve();
    const theirs = await pushElsewhere(s.repo, s.task.branch!);
    if (fetched) await $`git fetch -q origin`.cwd(s.repo).quiet();
    await s.engine.decide(s.cards.find((c) => c.id.startsWith("T1-blocked-"))!.id, "approve");
    // No rejected push: the retry reaches the gate, which holds the PR for you again.
    await until(() => s.cards.filter((c) => c.id.startsWith("T1-merge-")).length === 2);
    expect(await remote(s.repo, s.task.branch!)).toBe(theirs);
    expect(
      s.thread.filter((t) => t.includes("has commits the task's branch lacks, so Orbit pushed nothing")).length,
    ).toBe(1);
  });
}

test("a send-back on a PR branch someone else pushed to blocks, and overwrites nothing", async () => {
  const s = await held({ errors: [POLICY] });
  await s.approve();
  const theirs = await pushElsewhere(s.repo, s.task.branch!);
  await $`git fetch -q origin`.cwd(s.repo).quiet();
  await s.engine.sendBack("T1", "Change it.");
  await until(() => s.tasks.get("T1")?.status === "blocked");
  expect((await s.store.load("T1"))!.note).toContain("Orbit pushed nothing");
  expect(await remote(s.repo, s.task.branch!)).toBe(theirs);
  expect(s.f.merges.length).toBe(1);
});

test("a send-back's edit to a file a rebase resolved outside owned paths reaches the PR", async () => {
  const s = await held({ errors: [CONFLICT, POLICY], main: conflicting, resolve: "both\n" });
  // README.md is in the task's commits but no longer owned, so the rebase resolves it outside the owned paths.
  await s.store.save({ ...(await s.store.load("T1"))!, owned: ["a.txt"] });
  await s.approve();
  expect(await onOrigin(s.repo, s.task.branch!, "README.md")).toBe("both\n");
  const cards = s.cards.filter((c) => c.id.startsWith("T1-merge-")).length;
  await s.engine.sendBack("T1", "Change it.");
  await until(() => s.cards.filter((c) => c.id.startsWith("T1-merge-")).length > cards);
  expect(await onOrigin(s.repo, s.task.branch!, "README.md")).toBe(`task\n${s.prompts.length}\n`);
});
