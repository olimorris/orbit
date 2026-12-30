// A held PR that main makes conflict is rebased and sent through the gate again.
import { expect, spyOn, test } from "bun:test";
import { $ } from "bun";
import { type Task } from "../src/tasks/store.ts";
import * as git from "../src/tasks/git.ts";
import { push } from "../src/tasks/git.ts";
import { setUpHeld, tmp, until, remote, two } from "./fixtures/merge-rebase.ts";

setUpHeld();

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
  await $`git clone -q -b ${s.t2.branch!} ${url} . && git config user.email o@o && git config user.name o && echo theirs > theirs.txt && git add . && git commit -qm theirs`
    .cwd(clone)
    .quiet();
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
  } finally {
    fetch.mockRestore();
    s.engine.closeAll();
  }
});

test("the chat says an approval waits for the rebase, and says it's merging only when it merges", async () => {
  const s = await two(["CONFLICTING"]);
  // The check of T2's branch is held open, so the approval lands while T2 still shows as held.
  const { rebases } = s.engine as unknown as { rebases: { originKept(t: Task): Promise<boolean> } };
  const originKept = rebases.originKept.bind(rebases);
  const reached = Promise.withResolvers<void>(),
    go = Promise.withResolvers<void>();
  rebases.originKept = async (t) => {
    reached.resolve();
    await go.promise;
    return originKept(t);
  };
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
  expect(s.merges.filter((m) => m.includes("/2@"))).toEqual([
    `https://example.test/pr/2@${await remote(s.repo, s.t2.branch!)}`,
  ]);
  expect(s.prompts.filter((p) => p.includes("Orbit is rebasing"))).toHaveLength(1);
});
