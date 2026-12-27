import { afterAll, expect, setDefaultTimeout, spyOn, test } from "bun:test";
import { $ } from "bun";
import { mkdtemp } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Engine, type Card, type StartAgent } from "../src/tasks/engine.ts";
import { UsageLimitError } from "../src/acp/limits.ts";
import { TaskStore, type Task } from "../src/tasks/store.ts";
import { defaultWorkflow, type Workflow } from "../src/config/workflow.ts";
import type { Forge, PrView } from "../src/merge/forge.ts";
import * as git from "../src/tasks/git.ts";
import { push } from "../src/tasks/git.ts";
import { serveMcp } from "../src/mcp/server.ts";
import { callTool, ownedFrom, specMarkdown, verdictArgs } from "./fixtures/stage.ts";
import { githubOrigin } from "./fixtures/origin.ts";
import { withStages } from "./fixtures/lifecycle.ts";
import { quickGit } from "./repo.ts";

// Generous: with many tasks running at once, one rebase can take well over 15 seconds.
setDefaultTimeout(120_000);
quickGit();
const servers: { stop(): void }[] = [];
afterAll(() => { for (const s of servers) s.stop(); });
const tmp = () => mkdtemp(join(tmpdir(), "orbit-mr-"));
const until = async (f: () => boolean, ms = 45_000) => {
  const end = Date.now() + ms;
  while (!f()) { if (Date.now() > end) throw new Error("timed out waiting"); await Bun.sleep(20); }
};
const remote = async (repo: string, branch: string) => (await $`git ls-remote --heads origin ${branch}`.cwd(repo).text()).split("\t")[0]!;

/**
 * T1 and T2 both held at merge. Approving T1 merges it on a fake forge, which moves main and says what T2's PR is.
 * limits: what the worker says instead of resolving a rebase's conflict, one message a try.
 */
async function two(mergeable: string[], heldEvery?: number, limits: string[] = []) {
  const repo = await tmp();
  const origin = await tmp();
  await $`git init -q --bare -b main`.cwd(origin).quiet();
  await $`git init -q -b main && git config user.email t@t && git config user.name t && echo hi > README.md && git add . && git commit -qm init`.cwd(repo).quiet();
  await githubOrigin(repo, origin);
  await push(repo, "main");

  const branches = new Map<string, { cwd: string; branch: string }>();
  let moved = false;
  const pr2 = "https://example.test/pr/2";
  let merged = "";
  const asked: string[] = [];
  const rebased: { sha?: string } = {};
  const merges: string[] = [];
  const views: string[] = [];
  /** main moves on origin, and from then on T2's PR reads the answers in `mergeable`. */
  const moveMain = async (subject: string) => {
    await Bun.write(join(repo, "README.md"), "main\n");
    await $`git add . && git commit -qm ${subject}`.cwd(repo).quiet();
    await push(repo, "main");
    moved = true;
  };
  const forge: Forge = {
    // Numbered by task, not by the order they open: T2 can finish first, and the tests count on /1 being T1.
    async open(cwd, branch) { await push(cwd, branch); const url = `https://example.test/pr/${branch.match(/\/t(\d+)/)![1]}`; branches.set(url, { cwd, branch }); return url; },
    async view(_cwd, pr): Promise<PrView> {
      views.push(pr);
      const b = branches.get(pr)!;
      const sha = await remote(b.cwd, b.branch);
      if (pr.endsWith("/2") && moved) { rebased.sha ??= sha; asked.push(sha); }
      // After T1's merge, T2's PR reads each answer in turn, then the last one for good.
      // Once T2's branch has been rebased, it merges cleanly.
      const m = pr.endsWith("/2") && moved && sha === rebased.sha ? mergeable[Math.min(asked.length - 1, mergeable.length - 1)] : "MERGEABLE";
      return { state: pr === merged ? "MERGED" : "OPEN", sha, base: "main", mergeable: m, checks: [{ name: "ci", state: "pass" }] };
    },
    async required() { return ["ci"]; },
    async merge(_cwd, pr, sha) {
      merges.push(pr + "@" + sha);
      if (pr.endsWith("/1")) await moveMain("moved");
      return undefined;
    },
    async close() { return undefined; },
  };
  const prompts: string[] = [];
  const cards: Card[] = [];
  const thread: string[] = [];
  const answered: string[] = [];
  const notices: string[] = [];
  const tasks = new Map<string, Task>();
  const store = new TaskStore(repo);
  const agents: StartAgent = async (a) => ({
    async prompt(text: string) {
      if (a.instructions?.includes("You are a spec agent")) await callTool(a, "submit_spec", { markdown: specMarkdown(ownedFrom(text)) });
      else if (a.instructions?.includes("You are a reviewer")) await callTool(a, "submit_verdict", verdictArgs("approve"));
      else {
        prompts.push(text);
        if (text.includes("Orbit is rebasing") && limits.length) throw new UsageLimitError("claude", limits.shift()!);
        await Bun.write(join(a.cwd, "README.md"), text.includes("Orbit is rebasing") ? "both\n" : "task\n");
        await callTool(a, "submit_build", { summary: "Done." });
      }
      a.onEvent({ kind: "done", stopReason: "end_turn" });
    },
    async cancel() {},
    close() {},
  });
  const workflow: Workflow = { ...defaultWorkflow, spec: { ...defaultWorkflow.spec, advance: "auto" }, done: { checks: [], criteria: [], docs: [] } };
  /** An Orbit on this repo. A second one is what a restart starts. */
  const start = () => new Engine(repo, withStages(workflow), store, agents,
    { task: (t) => tasks.set(t.id, t), card: (c) => cards.push(c), feed: () => {}, notice: (n) => notices.push(n), thread: (id, text) => thread.push(id + ": " + text), answered: (id, text) => answered.push(id + ": " + text) },
    { worker: "You are a worker", reviewer: "You are a reviewer", spec: "You are a spec agent" },
    { workers: 2, checkWait: { total: 3, every: 1 }, heldEvery, limitGap: 0 }, forge);
  const engine = start();
  servers.push(serveMcp(engine, store));
  const again = async () => {
    const next = start();
    servers.push(serveMcp(next, store));
    await next.resume();
    return { engine: next, store };
  };
  /** T2's PR was merged on GitHub. */
  const close = (sha: string) => { forge.states = async (_cwd, prs) => new Map(prs.map((pr) => [pr, { state: pr.endsWith("/2") ? "MERGED" : "OPEN", sha }])); merged = pr2; };
  await engine.createTask({ title: "Add a", brief: "a", owned: ["README.md"] });
  await engine.createTask({ title: "Add b", brief: "b", owned: ["README.md"] });
  await until(() => cards.some((c) => c.id.startsWith("T1-merge-")) && cards.some((c) => c.id.startsWith("T2-merge-")));
  const t2 = (await store.load("T2"))!;
  const before = await remote(repo, t2.branch!);
  const mergeT1 = async () => {
    await engine.decide(cards.find((c) => c.id.startsWith("T1-merge-"))!.id, "approve");
    await until(() => tasks.get("T1")?.status === "done");
  };
  return { engine, answered, notices, repo, store, cards, tasks, thread, prompts, merges, asked, t2, before, mergeT1, workflow, views, moveMain, again, close };
}

test("a held PR that a merge makes conflict is rebased, resolved by the worker and sent through the gate", async () => {
  const s = await two(["CONFLICTING"]);
  await s.mergeT1();
  await until(() => s.cards.filter((c) => c.id.startsWith("T2-merge-")).length === 2);
  expect(s.prompts.some((p) => p.includes("Orbit is rebasing"))).toBe(true);
  expect(await remote(s.repo, s.t2.branch!)).not.toBe(s.before);
  expect((await s.store.load("T2"))!).toMatchObject({ stage: "merge", status: "needs-you" });
  expect((await s.store.load("T2"))!.sentBack ?? 0).toBe(0);
  expect(s.thread.some((t) => t.startsWith("T2:") && t.includes("made this PR conflict"))).toBe(true);
});

test("rebasing a held PR closes its open question, so the new merge card stands and another can be asked", async () => {
  const s = await two(["CONFLICTING"]);
  await s.engine.askUser("T2", "Merge it?", ["yes", "no"]);
  await s.mergeT1();
  await until(() => s.cards.filter((c) => c.id.startsWith("T2-merge-")).length === 2);
  expect((await s.store.load("T2"))!.question).toBeUndefined();
  expect(s.answered).toContain("T2: Orbit moved the task on, so the question is closed.");
  expect(s.cards.filter((c) => c.taskId === "T2").at(-1)!.id).toMatch(/^T2-merge-/);
  await s.engine.askUser("T2", "And now?", ["yes", "no"]);
});

test("a PR that's UNKNOWN at first is rebased once GitHub says it conflicts", async () => {
  const s = await two(["UNKNOWN", "CONFLICTING"]);
  await s.mergeT1();
  await until(() => s.cards.filter((c) => c.id.startsWith("T2-merge-")).length === 2);
  expect(await remote(s.repo, s.t2.branch!)).not.toBe(s.before);
});

for (const answer of ["MERGEABLE", "UNKNOWN"]) {
  test(`a held PR that's ${answer} is left alone`, async () => {
    const s = await two([answer]);
    const cards = s.cards.length;
    await s.mergeT1();
    // T2's PR was read after T1's merge, so the check ran and found nothing to rebase.
    await until(() => s.asked.length > 0);
    expect(await remote(s.repo, s.t2.branch!)).toBe(s.before);
    expect(s.cards.length).toBe(cards);
    expect((await s.store.load("T2"))!).toMatchObject({ stage: "merge", status: "needs-you", note: s.t2.note });
    expect(s.prompts.some((p) => p.includes("Orbit is rebasing"))).toBe(false);
  });
}

test("a PR branch with commits the task lacks isn't rebased or pushed to", async () => {
  const s = await two(["CONFLICTING"]);
  const clone = await tmp();
  const url = (await $`git remote get-url origin`.cwd(s.repo).text()).trim();
  await $`git clone -q -b ${s.t2.branch!} ${url} . && git config user.email o@o && git config user.name o && echo theirs > theirs.txt && git add . && git commit -qm theirs`.cwd(clone).quiet();
  await push(clone, s.t2.branch!);
  const theirs = await remote(s.repo, s.t2.branch!);
  await s.mergeT1();
  await until(() => s.thread.some((t) => t.startsWith("T2:") && t.includes("has commits the task's branch lacks")));
  expect(await remote(s.repo, s.t2.branch!)).toBe(theirs);
  expect(s.prompts.some((p) => p.includes("Orbit is rebasing"))).toBe(false);
  expect((await s.store.load("T2"))!).toMatchObject({ stage: "merge", status: "needs-you" });
});

test("the held card is answered when Orbit rebases the PR, and a stale one does nothing", async () => {
  const s = await two(["CONFLICTING"]);
  await s.mergeT1();
  await until(() => s.cards.filter((c) => c.id.startsWith("T2-merge-")).length === 2);
  expect(s.answered.some((a) => a.startsWith("T2:"))).toBe(true);
  const stale = s.cards.find((c) => c.id.startsWith("T2-merge-"))!.id;
  const merges = s.merges.length;
  await s.store.save({ ...(await s.store.load("T2"))!, status: "working" });
  await s.engine.decide(stale, "approve");
  await s.engine.decide(stale, "reject");
  expect((await s.store.load("T2"))!.status).toBe("working");
  expect(s.merges.length).toBe(merges);
});

test("a held PR that a move of main outside Orbit makes conflict is rebased and sent through the gate", async () => {
  const s = await two(["CONFLICTING"], 50);
  await s.moveMain("feat: merged on GitHub (#9)");
  await until(() => s.cards.filter((c) => c.id.startsWith("T2-merge-")).length === 2);
  expect(s.prompts.some((p) => p.includes("Orbit is rebasing"))).toBe(true);
  expect(await remote(s.repo, s.t2.branch!)).not.toBe(s.before);
  expect((await s.store.load("T2"))!).toMatchObject({ stage: "merge", status: "needs-you" });
  const line = s.thread.find((t) => t.startsWith("T2:") && t.includes("origin/main moved"))!;
  expect(line).toContain("feat: merged on GitHub (#9)");
  expect(line).not.toContain("T1");
  s.engine.closeAll();
});

test("held PRs whose base hasn't moved aren't looked at", async () => {
  const s = await two(["CONFLICTING"], 50);
  const views = s.views.length;
  // The watcher fetches each held base on every tick. Two fetches after this point prove it has looked at least twice.
  const fetch = spyOn(git, "fetchBranch");
  try {
    await until(() => fetch.mock.calls.length >= 2);
    expect(s.views.length).toBe(views);
  } finally { fetch.mockRestore(); s.engine.closeAll(); }
});

test("the chat says an approval waits for the rebase, and says it's merging only when it merges", async () => {
  const s = await two(["CONFLICTING"]);
  // The check of T2's branch is held open, so the approval lands while T2 still shows as held.
  const { rebases } = s.engine as unknown as { rebases: { originKept(t: Task): Promise<boolean> } };
  const originKept = rebases.originKept.bind(rebases);
  const reached = Promise.withResolvers<void>(), go = Promise.withResolvers<void>();
  rebases.originKept = async (t) => { reached.resolve(); await go.promise; return originKept(t); };
  const merging = (id: string) => s.notices.filter((n) => n === `Merging ${id}'s PR as you asked.`).length;

  await s.engine.decide(s.cards.find((c) => c.id.startsWith("T1-merge-"))!.id, "approve");
  // Nothing is in T1's way.
  expect(merging("T1")).toBe(1);
  await reached.promise;
  await s.engine.decide(s.cards.find((c) => c.id.startsWith("T2-merge-"))!.id, "approve");
  expect(s.notices).toContain("Orbit is rebasing T2's PR. It merges once that's done, as you asked.");
  expect(merging("T2")).toBe(0);
  go.resolve();
  await until(() => s.tasks.get("T2")?.status === "done");
  expect(merging("T2")).toBe(1);
  expect(await s.store.load("T2")).toMatchObject({ note: "Merged by Orbit, as you approved." });
  expect(s.merges.filter((m) => m.includes("/2@"))).toEqual([`https://example.test/pr/2@${await remote(s.repo, s.t2.branch!)}`]);
  expect(s.prompts.filter((p) => p.includes("Orbit is rebasing"))).toHaveLength(1);
});

const LIMIT = "Individual quota reached. Resets in 2s.";
const waits = (s: Awaited<ReturnType<typeof two>>) => s.engine.moves.next("T2", (t) => !!t.limited);

test("a worker's usage limit in a merge's rebase makes the task wait at merge, then the rebase runs again by itself", async () => {
  const s = await two(["CONFLICTING"], undefined, [LIMIT]);
  const waiting = waits(s);
  await s.mergeT1();
  const t = await waiting;
  expect(t).toMatchObject({ stage: "merge", status: "queued", note: expect.stringMatching(/^Claude is out of quota until /) });
  // The rebase was aborted, and the task's commits are kept.
  expect(await git.rebasing(t.worktree!)).toBe(false);
  expect(await git.headSha(t.worktree!)).toBe(s.before);
  await until(() => s.cards.some((c) => c.taskId === "T2" && c.title.includes("out of quota")));
  expect(s.cards.find((c) => c.title.includes("out of quota"))).toMatchObject({ stage: "merge", waits: true, summary: expect.stringContaining("Orbit then tries the merge again") });
  await until(() => s.cards.filter((c) => c.id.startsWith("T2-merge-")).length === 2);
  expect(s.prompts.filter((p) => p.includes("Orbit is rebasing"))).toHaveLength(2);
  expect(await remote(s.repo, s.t2.branch!)).not.toBe(s.before);
  const end = (await s.store.load("T2"))!;
  expect(end).toMatchObject({ stage: "merge", status: "needs-you" });
  expect([end.rounds ?? 0, end.sentBack ?? 0, end.reviews]).toEqual([0, 0, s.t2.reviews]);
  expect(s.answered).toContain("T2: Orbit is trying the merge again");
});

test("your retry of a merge that waits for a worker's usage limit runs its rebase at once", async () => {
  const s = await two(["CONFLICTING"], undefined, ["Individual quota reached. Resets in 3h."]);
  const waiting = waits(s);
  await s.mergeT1(); await waiting;
  await until(() => s.cards.some((c) => c.title.includes("out of quota")));
  await s.engine.decide(s.cards.find((c) => c.title.includes("out of quota"))!.id, "approve");
  await until(() => s.cards.filter((c) => c.id.startsWith("T2-merge-")).length === 2);
  expect(s.prompts.filter((p) => p.includes("Orbit is rebasing"))).toHaveLength(2);
});

test("a PR merged on GitHub while its task waits for a usage limit is finished without waiting for the reset", async () => {
  const s = await two(["CONFLICTING"], undefined, ["Individual quota reached. Resets in 3h."]);
  const waiting = waits(s);
  await s.mergeT1(); await waiting;
  s.close(await remote(s.repo, s.t2.branch!));
  await s.engine.resume();
  await until(() => s.tasks.get("T2")?.status === "done");
  expect(s.prompts.filter((p) => p.includes("Orbit is rebasing"))).toHaveLength(1);
});

test("a merge whose wait ends just as its PR is found merged on GitHub is taken once, and finished once", async () => {
  const s = await two(["CONFLICTING"], undefined, [LIMIT]);
  const waiting = waits(s);
  await s.mergeT1(); await waiting;
  s.close(await remote(s.repo, s.t2.branch!));
  const stage = (s.engine as unknown as { mergeStage: { run(t: Task): Promise<void>; finishMerged(): Promise<Task | undefined> } }).mergeStage;
  const runs = spyOn(stage, "run");
  // The merge is held just before it's saved as working, so its file still says it waits.
  const taking = Promise.withResolvers<void>(), go = Promise.withResolvers<void>();
  const update = s.engine.moves.update.bind(s.engine.moves);
  const held = spyOn(s.engine.moves, "update").mockImplementation(async (task, change) => {
    if (task.id === "T2" && change?.stage === "merge" && change.status === "working") { taking.resolve(); await go.promise; }
    return update(task, change);
  });
  try {
    await taking.promise;
    expect(await s.store.load("T2")).toMatchObject({ stage: "merge", status: "queued", limited: expect.anything() });
    expect(await stage.finishMerged()).toBeUndefined();
    expect((await s.store.load("T2"))!.status).toBe("queued");
    go.resolve();
    expect(runs).toHaveBeenCalledTimes(1);
    await runs.mock.results[0]!.value;
  } finally { go.resolve(); held.mockRestore(); runs.mockRestore(); }
  // The next check finds nothing left to finish.
  expect(await stage.finishMerged()).toBeUndefined();
  expect(await s.store.load("T2")).toMatchObject({ stage: "merge", status: "done", note: "The PR was merged outside Orbit." });
  expect(s.notices.filter((n) => n.startsWith("T2 done:"))).toHaveLength(1);
  expect(s.merges.filter((m) => m.includes("/2@"))).toEqual([]);
});

test("a usage limit with no reset time in a merge's rebase blocks the task as before", async () => {
  const s = await two(["CONFLICTING"], undefined, ["Quota exceeded."]);
  const blocked = s.engine.moves.next("T2", (t) => t.status === "blocked");
  await s.mergeT1();
  expect((await blocked).note).toBe("Couldn't rebase the PR after another merge. Claude usage limit: Quota exceeded.");
});

for (const restarts of [false, true]) test(`a worker's usage limit in a sent back build's rebase makes the build wait, and the rebase and the note both come again${restarts ? " after a restart" : ""}`, async () => {
  const s = await two(["CONFLICTING"], undefined, [LIMIT]);
  await s.store.save({ ...s.t2, stage: "build", step: "build", status: "blocked", note: "Stuck" });
  await s.moveMain("moved");
  const waiting = waits(s);
  await s.engine.sendBack("T2", "Make it blue.");
  expect(await waiting).toMatchObject({ stage: "build", status: "queued", sentBack: 1 });
  let store = s.store;
  if (restarts) { s.engine.closeAll(); store = (await s.again()).store; }
  const at = s.prompts.length;
  await until(() => s.prompts.length >= at + 2);
  expect(s.prompts[at]).toContain("Orbit is rebasing your branch onto origin/main before you carry on");
  expect(s.prompts[at + 1]).toContain("## From the orchestrator\nMake it blue.");
  await until(() => s.tasks.get("T2")?.status === "needs-you");
  const end = (await store.load("T2"))!;
  expect([end.stage, end.sentBack, end.rounds ?? 0]).toEqual(["merge", 1, 0]);
  expect(end.base).not.toBe(s.t2.base);
});
