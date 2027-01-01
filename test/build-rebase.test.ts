import { afterAll, expect, test } from "bun:test";
import { $ } from "bun";
import { existsSync } from "node:fs";
import { join } from "node:path";
import { Engine, type Card, type StartAgent } from "../src/tasks/engine.ts";
import { TaskStore } from "../src/tasks/store.ts";
import { defaultWorkflow, type Workflow } from "../src/config/workflow.ts";
import type { Forge } from "../src/merge/forge.ts";
import { push, rebasing } from "../src/tasks/git.ts";
import { serveMcp } from "../src/mcp/server.ts";
import { callTool, ownedFrom, specMarkdown, verdictArgs } from "./fixtures/stage.ts";
import { withStages } from "./fixtures/lifecycle.ts";
import { initWithOrigin } from "./repo.ts";
import { tempDir } from "./temp.ts";

const servers: { stop(): void }[] = [];
afterAll(() => {
  for (const s of servers) s.stop();
});
const tmp = () => tempDir("orbit-br-");
const until = async (f: () => boolean | Promise<boolean>, ms = 30_000) => {
  const end = Date.now() + ms;
  while (!(await f())) {
    if (Date.now() > end) throw new Error("timed out waiting");
    await Bun.sleep(20);
  }
};
const sha = async (cwd: string, ref = "HEAD") => (await $`git rev-parse ${ref}`.cwd(cwd).text()).trim();

type Turn = { cwd: string; text: string };

type Played = "block" | void;
type Options = {
  maxReviews?: number;
  /** Plays the nth review, from 1. It returns "block" to report itself blocked, and otherwise the reviewer approves. */
  review?: (n: number) => Played;
};

/** A repo with an origin, and a worker whose turns `work` plays. It returns "block" to report itself blocked. */
async function setup(work: (turn: Turn, n: number) => Promise<Played>, o: Options = {}) {
  const repo = await tmp();
  const origin = await tmp();
  await initWithOrigin(repo, origin, { track: true });

  const turns: Turn[] = [];
  const reviewPrompts: string[] = [];
  let reviewSessions = 0;
  const cards: Card[] = [];
  const notices: string[] = [];
  const store = new TaskStore(repo);
  const agents: StartAgent = async (a) => {
    if (a.instructions?.includes("You are a reviewer")) reviewSessions++;
    return {
      async prompt(text: string) {
        if (a.instructions?.includes("You are a spec agent"))
          await callTool(a, "submit_spec", { markdown: specMarkdown(ownedFrom(text)) });
        else if (a.instructions?.includes("You are a reviewer")) {
          reviewPrompts.push(text);
          if (o.review?.(reviewPrompts.length) === "block") await callTool(a, "report_blocked", { reason: "stuck" });
          else await callTool(a, "submit_verdict", verdictArgs("approve"));
        } else {
          const turn = { cwd: a.cwd, text };
          turns.push(turn);
          if ((await work(turn, turns.length)) === "block") await callTool(a, "report_blocked", { reason: "stuck" });
          else await callTool(a, "submit_build", { summary: "Done." });
        }
        a.onEvent({ kind: "done", stopReason: "end_turn" });
      },
      async cancel() {},
      close() {},
    };
  };
  const forge: Forge = {
    async open(cwd, branch) {
      await push(cwd, branch);
      return "https://example.test/pr/1";
    },
    async view() {
      return { state: "OPEN", base: "main", mergeable: "MERGEABLE", checks: [] };
    },
    async required() {
      return [];
    },
    async merge() {
      return "no";
    },
    async close() {
      return undefined;
    },
  };
  const workflow: Workflow = {
    ...defaultWorkflow,
    spec: { ...defaultWorkflow.spec, advance: "auto" },
    reviewers: [{ agent: "claude" }],
    maxReviews: o.maxReviews ?? defaultWorkflow.maxReviews,
    done: { checks: [], criteria: [], docsToKeepCurrent: [] },
  };
  const engine = new Engine(
    repo,
    withStages(workflow),
    store,
    agents,
    { task: () => {}, card: (c) => cards.push(c), feed: () => {}, notice: (t) => notices.push(t) },
    { worker: "You are a worker", reviewer: "You are a reviewer", spec: "You are a spec agent" },
    { workers: 2, checkWait: { total: 3, every: 1 } },
    forge,
  );
  servers.push(serveMcp(engine, store));

  const load = async (id = "T1") => (await store.load(id))!;
  const blocked = (id = "T1") =>
    until(
      async () => (await store.load(id))?.status === "blocked" && cards.some((c) => c.id.startsWith(`${id}-blocked-`)),
    );
  const held = (id = "T1") =>
    until(
      async () => (await store.load(id))?.status === "needs-you" && cards.some((c) => c.id.startsWith(`${id}-merge-`)),
    );
  /** The PR is held again after a send-back. Returns the newest held message. */
  const heldTwice = async () => {
    const mergeCards = () => cards.filter((c) => c.id.startsWith("T1-merge-"));
    await until(async () => mergeCards().length === 2 && (await load()).status === "needs-you");
    return mergeCards()[1]!;
  };
  /** Something else lands on origin's main. */
  const moveMain = async (file: string, text: string) => {
    await Bun.write(join(repo, file), text);
    await $`git add -- ${file} && git commit -qm moved`.cwd(repo).quiet();
    await push(repo, "main");
    return sha(repo);
  };
  return {
    repo,
    origin,
    store,
    engine,
    turns,
    cards,
    notices,
    reviewPrompts,
    reviewSessions: () => reviewSessions,
    load,
    blocked,
    held,
    heldTwice,
    moveMain,
  };
}

const create = (engine: Engine, owned = ["README.md", "a.txt"], after?: string[]) =>
  engine.createTask({ title: "Add a", brief: "a", owned, after });

for (const how of ["sent back", "retried"]) {
  test(`a build that's ${how} is rebased onto main before the worker's turn`, async () => {
    const seen: boolean[] = [];
    const s = await setup(async (t, n) => {
      seen.push(existsSync(join(t.cwd, "main.txt")));
      await Bun.write(join(t.cwd, "a.txt"), "work\n");
      if (n === 1) return "block";
    });
    await create(s.engine);
    await s.blocked();
    const main = await s.moveMain("main.txt", "new\n");
    if (how === "sent back") await s.engine.sendBack("T1", "carry on");
    else await s.engine.decide(s.cards.find((c) => c.id.startsWith("T1-blocked-"))!.id, "approve");
    await s.held();
    expect(seen).toEqual([false, true]);
    expect((await s.load()).base).toBe(main);
  });
}

/** A task blocked with work on README.md, which main then changes too. The worker writes `resolution` over the conflict. */
async function conflicting(resolution: string, owned?: string[]) {
  const s = await setup(async (t, n) => {
    if (t.text.includes("Orbit is rebasing")) return void (await Bun.write(join(t.cwd, "README.md"), resolution));
    if (n === 1) {
      await Bun.write(join(t.cwd, "README.md"), "task\n");
      return "block";
    }
  });
  await create(s.engine);
  await s.blocked();
  const task = await s.load();
  // The work is committed first, so the task can then stop owning the file.
  await $`git add README.md && git commit -qm work`.cwd(task.worktree!).quiet();
  if (owned) await s.store.save({ ...task, owned });
  const before = await sha(task.worktree!);
  const main = await s.moveMain("README.md", "main\n");
  await s.engine.sendBack("T1", "use the new name");
  return { ...s, task, before, main };
}

test("a conflict goes to the worker, then the build carries on with the note, even for a file it doesn't own", async () => {
  const s = await conflicting("both\n", ["a.txt"]);
  await s.held();
  expect(s.turns[1]!.text).toContain("Orbit is rebasing");
  expect(s.turns[1]!.text).toContain("conflict markers: README.md");
  expect(s.turns[2]!.text).toContain("use the new name");
  expect(await Bun.file(join(s.task.worktree!, "README.md")).text()).toBe("both\n");
  expect((await s.load()).base).toBe(s.main);
  expect(JSON.parse((await s.store.read("T1", "resolved.json"))!)).toEqual(["README.md"]);
});

test("a rebase that fails leaves the branch as it was and blocks the task", async () => {
  const s = await conflicting("<<<<<<< ours\nstill\n>>>>>>> theirs\n");
  await until(
    async () => (await s.load()).status === "blocked" && !!(await s.load()).note?.includes("conflict markers"),
  );
  expect(await sha(s.task.worktree!)).toBe(s.before);
  expect(await rebasing(s.task.worktree!)).toBe(false);
  expect(s.turns).toHaveLength(2);
  expect(await s.store.read("T1", "rebase-due.json")).toBe("");

  // A build that no send-back or retry caused, as after a halt or a restart.
  await s.store.save({ ...(await s.load()), status: "blocked", halted: true });
  await s.engine.lifted();
  // The merge stage does its own rebase and hits the same conflict, so the task ends blocked there.
  await until(async () => (await s.load()).status === "blocked" && (await s.load()).stage === "merge");
  expect(s.turns[2]!.text).toStartWith("# Task T1");
  expect(s.turns[2]!.text).not.toContain("use the new name");
  expect((await s.load()).base).toBe(s.task.base);
});

test("a send-back after a failed rebase rebases again", async () => {
  const s = await conflicting("<<<<<<< ours\nstill\n>>>>>>> theirs\n");
  await until(
    async () => (await s.load()).status === "blocked" && !!(await s.load()).note?.includes("conflict markers"),
  );
  await s.engine.sendBack("T1", "try again");
  await until(() => s.turns.length === 3);
  expect(s.turns[2]!.text).toContain("Orbit is rebasing");
  await until(
    async () => (await s.load()).status === "blocked" && (await s.store.read("T1", "rebase-due.json")) === "",
  );
});

test("a task stacked on an unmerged parent isn't rebased", async () => {
  const s = await setup(async (t, n) => {
    await Bun.write(join(t.cwd, n === 1 ? "a.txt" : "b.txt"), "work\n");
    if (n === 2) return "block";
  });
  await create(s.engine, ["a.txt"]);
  await s.held();
  await s.engine.decide(s.cards.find((c) => c.id.startsWith("T1-merge-"))!.id, "reject");
  await create(s.engine, ["b.txt"], ["T1"]);
  await s.blocked("T2");
  const task = await s.load("T2");
  await s.moveMain("main.txt", "new\n");
  await s.engine.sendBack("T2", "carry on");
  await s.held("T2");
  expect((await s.load("T2")).base).toBe(task.base);
  expect(existsSync(join(s.turns[2]!.cwd, "main.txt"))).toBe(false);
});

test("a failed fetch skips the rebase with a notice, and the turn still runs", async () => {
  const s = await setup(async (t, n) => {
    await Bun.write(join(t.cwd, "a.txt"), "work\n");
    if (n === 1) return "block";
  });
  await create(s.engine);
  await s.blocked();
  const base = (await s.load()).base;
  // As a clone has it. Then the remote's URL stops leading to the bare repo.
  await $`git remote set-head origin main`.cwd(s.repo).quiet();
  await $`git remote set-url origin /nowhere`.cwd(s.repo).quiet();
  await s.engine.sendBack("T1", "carry on");
  await until(() => s.turns.length === 2);
  expect(s.notices.some((n) => n.includes("wasn't rebased onto origin/main"))).toBe(true);
  expect((await s.load()).base).toBe(base);
});

test("a base that can't be found without origin skips the rebase too", async () => {
  const s = await setup(async (_t, n) => (n === 1 ? "block" : undefined));
  await create(s.engine);
  await s.blocked();
  await $`git remote set-url origin /nowhere`.cwd(s.repo).quiet();
  await s.engine.sendBack("T1", "carry on");
  await until(() => s.turns.length === 2);
  expect(s.notices.some((n) => n.startsWith("T1's branch wasn't rebased"))).toBe(true);
});

/** T1 stopped at merge, its PR held, or at review, its reviewer blocked. Each turn adds a line to a.txt and notes whether it saw main.txt. */
async function stoppedAt(stage: "merge" | "review", o: Options = {}) {
  const sawMain: boolean[] = [];
  const s = await setup(
    async (t, n) => {
      sawMain.push(existsSync(join(t.cwd, "main.txt")));
      await Bun.write(join(t.cwd, "a.txt"), `work ${n}\n`);
    },
    // Orbit tries a reviewer that blocked once more, so it takes two to stop the task.
    { review: (n) => (stage === "review" && n <= 2 ? "block" : undefined), ...o },
  );
  await create(s.engine);
  await (stage === "merge" ? s.held() : s.blocked());
  expect((await s.load()).stage).toBe(stage);
  return { ...s, sawMain };
}

for (const stage of ["merge", "review"] as const) {
  test(`a task sent back from ${stage} is rebased onto main before the worker's turn`, async () => {
    const s = await stoppedAt(stage);
    const main = await s.moveMain("main.txt", "new\n");
    await s.engine.sendBack("T1", "carry on");
    await until(() => s.turns.length === 2);
    await s.held();
    expect(s.sawMain).toEqual([false, true]);
    expect(s.turns[1]!.text).toContain("carry on");
    expect((await s.load()).base).toBe(main);
    expect(await s.store.read("T1", "rebase-due.json")).toBe("");
  });
}

test("a send-back from merge updates the PR's branch and clears the old gate before the worker's turn", async () => {
  const atTurn: { pushed: string; head: string; hasMain: boolean; gate: unknown }[] = [];
  const s = await setup(async (t, n) => {
    if (n === 2) {
      const task = await s.load();
      const pushed = await sha(s.origin, task.branch);
      const log = await $`git log --format=%s ${pushed}`.cwd(s.origin).text();
      atTurn.push({ pushed, head: await sha(t.cwd), hasMain: log.includes("moved"), gate: task.gate });
    }
    await Bun.write(join(t.cwd, "a.txt"), `work ${n}\n`);
  });
  await create(s.engine);
  await s.held();
  const before = await s.load();
  expect(before.gate).toBeDefined();
  const old = await sha(s.origin, before.branch);
  await s.moveMain("main.txt", "new\n");
  await s.engine.sendBack("T1", "carry on");
  await s.heldTwice();
  expect(atTurn).toHaveLength(1);
  const [seen] = atTurn;
  expect(seen!.pushed).not.toBe(old);
  expect(seen!.pushed).toBe(seen!.head);
  expect(seen!.hasMain).toBe(true);
  expect(seen!.gate).toBeUndefined();
});

test("a conflict after a send-back from merge goes to the worker first, then the note", async () => {
  const s = await setup(async (t, n) => {
    const resolving = t.text.includes("Orbit is rebasing");
    await Bun.write(join(t.cwd, "README.md"), resolving ? "both\n" : `task ${n}\n`);
  });
  await create(s.engine);
  await s.held();
  const main = await s.moveMain("README.md", "main\n");
  await s.engine.sendBack("T1", "use the new name");
  await s.heldTwice();
  expect(s.turns).toHaveLength(3);
  expect(s.turns[1]!.text).toContain("Orbit is rebasing");
  expect(s.turns[1]!.text).toContain("before you carry on");
  expect(s.turns[1]!.text).not.toContain("use the new name");
  expect(s.turns[2]!.text).toContain("use the new name");
  expect((await s.load()).base).toBe(main);
});

test("with a review left, new reviewers judge the whole change again after a send-back's rebase", async () => {
  const s = await stoppedAt("merge");
  expect([s.reviewPrompts.length, s.reviewSessions()]).toEqual([1, 1]);
  await s.moveMain("main.txt", "new\n");
  await s.engine.sendBack("T1", "carry on");
  await s.heldTwice();
  expect([s.reviewPrompts.length, s.reviewSessions()]).toEqual([2, 2]);
  expect(s.reviewPrompts[1]).not.toContain("What changed since your last review");
});

test("with maxReviews used up, no reviewer runs after a send-back's rebase and the PR is held, saying so", async () => {
  const s = await stoppedAt("merge", { maxReviews: 1 });
  const main = await s.moveMain("main.txt", "new\n");
  await s.engine.sendBack("T1", "carry on");
  const card = await s.heldTwice();
  expect(s.reviewPrompts).toHaveLength(1);
  expect(await s.load()).toMatchObject({ stage: "merge", status: "needs-you", base: main });
  expect(card.summary).toContain("the task has had 1 review, the most it can have");
  expect(card.summary).toContain("stages.review.maxReviews");
  expect(card.actions).toEqual(["merge", "leave it", "review again"]);
});

test("a task sent back from merge while stacked on an unmerged parent isn't rebased", async () => {
  const s = await setup(async (t, n) => {
    await Bun.write(join(t.cwd, n === 1 ? "a.txt" : "b.txt"), `work ${n}\n`);
  });
  await create(s.engine, ["a.txt"]);
  await s.held();
  await s.engine.decide(s.cards.find((c) => c.id.startsWith("T1-merge-"))!.id, "reject");
  await create(s.engine, ["b.txt"], ["T1"]);
  await s.held("T2");
  const { base } = await s.load("T2");
  await s.moveMain("main.txt", "new\n");
  await s.engine.sendBack("T2", "carry on");
  await until(() => s.turns.length === 3);
  await s.held("T2");
  expect((await s.load("T2")).base).toBe(base);
  expect(existsSync(join(s.turns[2]!.cwd, "main.txt"))).toBe(false);
});

for (const [what, knowsBase] of [
  ["fetched", true],
  ["found", false],
] as const) {
  test(`a base that can't be ${what} after a send-back from merge skips the rebase with a notice, and the turn still runs`, async () => {
    const s = await stoppedAt("merge");
    const { base } = await s.load();
    if (knowsBase) await $`git remote set-head origin main`.cwd(s.repo).quiet();
    await $`git remote set-url origin /nowhere`.cwd(s.repo).quiet();
    await s.engine.sendBack("T1", "carry on");
    await until(() => s.turns.length === 2);
    expect(s.turns[1]!.text).toContain("carry on");
    expect(s.notices.some((n) => n.startsWith("T1's branch wasn't rebased"))).toBe(true);
    expect((await s.load()).base).toBe(base);
  });
}
