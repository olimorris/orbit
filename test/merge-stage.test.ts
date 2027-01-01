// The merge stage: the gate, held PRs, your approval, and what GitHub says about a PR.
import { expect, test } from "bun:test";
import { $ } from "bun";
import { rm } from "node:fs/promises";
import { join } from "node:path";
import { defaultWorkflow } from "../src/config/workflow.ts";
import type { Card } from "../src/tasks/engine.ts";
import { cardKind } from "../src/tasks/moves.ts";
import { type Task } from "../src/tasks/store.ts";
import type { PrState } from "../src/merge/forge.ts";
import { reasonText, tryText, type Check } from "../src/merge/gate.ts";
import { type MergeDeps } from "../src/merge/stage.ts";
import { initLog, stopLog } from "../src/log.ts";
import { runMerges } from "../src/merge/record.ts";
import { takeWalkthrough } from "../src/tasks/results/walkthrough.ts";
import { setUpMergeStage, PR, type Setup, setup, handedShots } from "./fixtures/merge-stage.ts";

setUpMergeStage();

const mergeCards = (cards: Card[]) => cards.filter((c) => cardKind(c.id) === "merge");

test("a PR the gate passes is merged, and the engine updates and frees the task", async () => {
  const h = await setup();
  await h.stage.run(h.task);
  expect(await h.load()).toMatchObject({ status: "done", note: "Merged by Orbit: the merge gate passed." });
  expect(h.calls.merged).toEqual([PR]);
  // Only a held PR is marked ready on its own. The forge's merge does it for this one.
  expect(h.calls.ready).toEqual([]);
  expect(h.asked).toEqual(["commit T1", "merged T1 main abc123"]);
  // A reload doesn't wait for the flow, waited while the PR updated, and waited for the tidy after the merge.
  expect(h.registered.atMerge).toEqual(["T1"]);
  expect(h.registered.begun).toContain("opening");
  expect(h.registered.begun).toContain("tidy");
  expect(h.reload.count()).toBe(0);
  expect(h.notices).toContain(`T1 merged: ${PR}`);
});

test("a PR the gate holds waits for you with its evidence, and gives up its worker slot", async () => {
  const h = await setup({ merge: { maxRisk: "none" } });
  await h.stage.run(h.task);
  const t = await h.load();
  expect(t.status).toBe("needs-you");
  expect(t.gate?.reasons).toEqual([{ why: "user-merges" }]);
  expect(mergeCards(h.cards)).toHaveLength(1);
  const message = [
    "### Held because",
    '- merge.maxRisk is "none", so you merge every PR',
    "",
    "### Not re-reviewed",
    "None.",
    "",
    "### Messages to the worker",
    "None.",
    "",
    "### Commits since review",
    "None on record.",
    "",
    "### Checks",
    "None read by the gate.",
    "",
    "### Waivers",
    "None.",
    "",
    "### What to try",
    "- Read the PR, then merge it.",
  ].join("\n");
  expect(mergeCards(h.cards)[0]!.summary).toBe(
    `${PR}\n\n${message}\n\nApprove to merge it now, or leave it open to merge yourself.`,
  );
  // The orchestrator hears only that it's held: no held text and no verdicts.
  expect(h.news).toEqual([
    `T1 passed review and its PR is open: ${PR}. Orbit's merge gate held it for the user. The task's thread shows them why. Say one line only about this PR: merge, or don't and why.`,
  ]);
  expect(h.calls.merged).toEqual([]);
  expect(h.calls.ready).toEqual([PR]);
  expect(h.asked).toContain("release T1");
});

for (const [how, ready] of [
  ["GitHub refuses", async () => "no permission"],
  [
    "the call throws",
    async () => {
      throw new Error("no permission");
    },
  ],
] as const) {
  test(`a held PR waits for you as usual when marking it ready fails: ${how}`, async () => {
    const fine = await setup({ merge: { maxRisk: "none" } });
    await fine.stage.run(fine.task);
    const h = await setup({ merge: { maxRisk: "none" }, ready });
    const file = join(h.repo, ".orbit/state/log.jsonl");
    initLog(h.repo, {}, file);
    try {
      await h.stage.run(h.task);
    } finally {
      stopLog();
    }
    expect(h.calls).toMatchObject({ ready: [PR], merged: [] });
    const t = await h.load();
    expect(t).toMatchObject({ stage: "merge", status: "needs-you" });
    expect(t.gate).toEqual((await fine.load()).gate!);
    expect(mergeCards(h.cards).map((c) => c.summary)).toEqual(mergeCards(fine.cards).map((c) => c.summary));
    expect(h.news).toEqual(fine.news);
    expect(h.asked).not.toContain("block T1");
    const logged = (await Bun.file(file).text()).split("\n").filter((l) => l.includes("pr_ready_failed"));
    expect(logged).toHaveLength(1);
    expect(logged[0]).toContain("no permission");
  });
}

/** Runs a shell script in the repo, as someone changing the task's branch or main would. */
const sh = (repo: string, script: string) => $`sh -ec ${script}`.cwd(repo).quiet().text();
const save = (message: string, file: string, text = file) =>
  `echo ${text} > ${file} && git add ${file} && git commit -qm '${message}'`;

test("a held PR lists the commits after the reviewed one, leaving out the base's and unchanged rebased copies", async () => {
  const h = await setup({ merge: { maxRisk: "none" } });
  await h.store.save({ ...h.task, reviewedHead: (await sh(h.repo, "git rev-parse HEAD")).trim() });
  await h.stage.run(await h.load());
  expect(mergeCards(h.cards).at(-1)!.summary).toContain("### Commits since review\nNone.\n\n");

  // main moves, the branch is rebased onto it, gets two commits nobody reviewed, then merges a newer main.
  await sh(h.repo, `git checkout -q main && ${save("main: m", "m.txt")} && git push -q origin main`);
  await sh(
    h.repo,
    `git checkout -q orbit/t1 && git rebase -q main && ${save("feat: add b", "b.txt")} && ${save("fix: add c", "c.txt")}`,
  );
  await sh(h.repo, `git checkout -q main && ${save("main: n", "n.txt")} && git push -q origin main`);
  await sh(h.repo, "git checkout -q orbit/t1 && git merge -q --no-edit main && git push -q -f origin orbit/t1");
  const [c, b] = (await sh(h.repo, "git log --no-merges --format=%h -2 orbit/t1 ^main")).trim().split("\n");
  await h.stage.run(await h.load());
  expect(mergeCards(h.cards).at(-1)!.summary).toContain(
    `### Commits since review\n- ${b} feat: add b\n- ${c} fix: add c\n\n`,
  );
});

test("a held PR lists a commit that changed in a rebase, and one only on origin's branch", async () => {
  const h = await setup({ merge: { maxRisk: "none" } });
  await h.store.save({ ...h.task, reviewedHead: (await sh(h.repo, "git rev-parse HEAD")).trim() });
  // The reviewed commit's patch changes, and someone else pushes on top of it.
  await sh(
    h.repo,
    "echo resolved > a.txt && git commit -qa --amend -m 'feat: add a, resolved' && git push -q -f origin orbit/t1",
  );
  await sh(
    h.repo,
    `git checkout -qb theirs && ${save("docs: theirs", "t.txt")} && git push -q origin theirs:orbit/t1 && git checkout -q orbit/t1`,
  );
  await h.stage.run(await h.load());
  expect((await h.load()).gate?.commits?.map((x) => x.slice(x.indexOf(" ") + 1))).toEqual([
    "feat: add a, resolved",
    "docs: theirs",
  ]);
});

test("a held PR you approve merges without the gate", async () => {
  const h = await setup({ merge: { maxRisk: "none" } });
  await h.stage.run(h.task);
  await h.stage.run(await h.load(), { why: "approved" });
  expect(await h.load()).toMatchObject({ status: "done", note: "Merged by Orbit, as you approved." });
  expect(h.calls.merged).toEqual([PR]);
});

test("a failed check is rerun, and merges once it passes", async () => {
  const h = await setup({ ci: (n) => (n < 1 ? "fail" : "pass") });
  await h.stage.run(h.task);
  expect(h.calls.reruns).toBe(1);
  expect(h.calls.merged).toEqual([PR]);
  expect((await h.load()).checkReruns).toEqual({ head: "abc123", count: 1 });
  expect(h.thread).toContain("T1: Reran failed check ci (rerun 1 of 1).");
  expect(h.asked.some((a) => a.startsWith("sendBack"))).toBe(false);
});

test("a check that fails again after its rerun goes back to the worker once, then the PR waits for you", async () => {
  const h = await setup({ ci: () => "fail" });
  await h.stage.run(h.task);
  expect(h.calls.reruns).toBe(1);
  expect(h.asked).toContain("sendBack T1 ci FAILING OUTPUT");
  expect(mergeCards(h.cards)).toEqual([]);
  // The worker's fix comes back with the same head, and ci still fails: no second rerun or send-back.
  await h.stage.run(await h.load());
  expect(h.calls.reruns).toBe(1);
  expect(h.asked.filter((a) => a.startsWith("sendBack"))).toHaveLength(1);
  expect((await h.load()).status).toBe("needs-you");
  expect(mergeCards(h.cards)).toHaveLength(1);
  expect(h.calls.merged).toEqual([]);
});

test("a check that also fails on main creates a fix task and holds the PR for it, with no card", async () => {
  const h = await setup({ ci: () => "fail", main: () => "fail" });
  await h.stage.run(h.task);
  const fix = await h.load("T2");
  expect(fix).toMatchObject({ mainFix: true, owned: [], title: "Fix the broken main: ci" });
  expect(await h.store.read("T2", "brief.md")).toContain("mainsha");
  expect(await h.load()).toMatchObject({
    status: "working",
    heldBy: "T2",
    note: "Waiting for T2, which fixes the broken main",
  });
  expect(h.asked.some((a) => a.startsWith("sendBack"))).toBe(false);
  expect(h.cards).toEqual([]);
  // It waits for the fix task, not for you.
  expect(h.calls.ready).toEqual([]);
  expect(h.notices.some((n) => n.includes("created T2"))).toBe(true);
});

test("while a fix task is open, a PR the gate passes waits for it instead of merging", async () => {
  const h = await setup();
  await h.store.save({ id: "T2", title: "fix", stage: "build", status: "working", owned: [], mainFix: true });
  await h.stage.run(h.task);
  expect(h.calls.merged).toEqual([]);
  expect(await h.load()).toMatchObject({ status: "working", heldBy: "T2" });
});

test("once the fix task merges, the held PR is brought up to date and goes through the gate again", async () => {
  let broken = true;
  const h = await setup({ ci: () => (broken ? "fail" : "pass"), main: () => (broken ? "fail" : "pass") });
  await h.stage.run(h.task);
  expect((await h.load()).heldBy).toBe("T2");
  broken = false;
  const fix = { ...(await h.load("T2")), status: "done" as const };
  await h.store.save(fix);
  await h.stage.release(fix);
  expect(h.asked).toContain("unconflict T1 main");
  expect(await h.load()).toMatchObject({ status: "done" });
  expect((await h.load()).heldBy).toBeUndefined();
  expect(h.calls.merged).toEqual([PR]);
  expect(h.thread).toContain("T1: T2 merged. Bringing this PR up to main and running the merge gate again.");
});

test("a PR that conflicts at the gate is rebased by the engine once, then merged", async () => {
  let rebased = false;
  let looks = 0;
  const h = await setup({
    // The PR is fine when it's updated, and conflicts by the time the gate looks.
    view: () =>
      looks++ === 0 ? {} : rebased ? { sha: "def456", mergeable: "MERGEABLE" } : { mergeable: "CONFLICTING" },
    unconflict: async () => {
      rebased = true;
      return "def456";
    },
  });
  await h.stage.run(h.task);
  expect(h.asked.filter((a) => a.startsWith("unconflict"))).toEqual(["unconflict T1 main"]);
  expect(h.stage.flow("T1")?.path).toBe("gate");
  expect(h.calls.merged).toEqual([PR]);
});

test("a failure blocks the task at merge, and leaves no reload waiting", async () => {
  const h = await setup();
  await h.store.save({ ...h.task, worktree: join(h.repo, "gone") });
  await h.stage.run({ ...h.task, worktree: join(h.repo, "gone") });
  expect(await h.load()).toMatchObject({ stage: "merge", status: "blocked" });
  expect((await h.load()).note).toStartWith("Couldn't update the PR.");
  expect(h.reload.count()).toBe(0);
});

const two = { bugfix: { maxRisk: "low" }, feature: { maxRisk: "none" } } as const;

test("each task is gated on its own lifecycle's merge policy", async () => {
  const bugfix = await setup({ lifecycles: two, lifecycleName: "bugfix" });
  await bugfix.stage.run(bugfix.task);
  expect(bugfix.calls.merged).toEqual([PR]);

  const feature = await setup({ lifecycles: two, lifecycleName: "feature" });
  await feature.stage.run(feature.task);
  expect(feature.calls.merged).toEqual([]);
  expect((await feature.load()).gate?.reasons).toEqual([{ why: "user-merges" }]);
});

for (const [what, o, name] of [
  ["a name no lifecycle has", { lifecycles: two, lifecycleName: "chore" }, "chore"],
  ["a name in a repo without lifecycles:", { lifecycleName: "bugfix" }, "bugfix"],
  ["no name in a repo with lifecycles:", { lifecycles: two }, undefined],
] as const) {
  test(`${what} holds the PR, and your approval still merges it`, async () => {
    const h = await setup({ ...o, ci: () => "fail" });
    await h.stage.run(h.task);
    expect(h.calls).toMatchObject({ merged: [], reruns: 0 });
    const reason = { why: "no-lifecycle" as const, ...(name ? { name } : {}) };
    expect(await h.load()).toMatchObject({ status: "needs-you", gate: { reasons: [reason] } });
    expect(reasonText(reason)).toContain(name ? `"${name}"` : "names no lifecycle");
    expect(tryText(reason)).toStartWith("Merge it yourself, or put ");
    const message = mergeCards(h.cards).at(-1)!.summary;
    expect(message).toContain("- " + reasonText(reason));
    expect(message).toContain("- " + tryText(reason));

    await h.stage.run(await h.load(), { why: "approved" });
    expect(h.calls.merged).toEqual([PR]);
    expect((await h.load()).status).toBe("done");
  });
}

test("failed checks are rerun as often as the task's lifecycle says", async () => {
  const h = await setup({
    lifecycles: { bugfix: { checkRetries: 0 }, feature: { checkRetries: 2 } },
    lifecycleName: "feature",
    ci: () => "fail",
  });
  await h.stage.run(h.task);
  expect(h.calls.reruns).toBe(2);
});

test("the cooldown counts the gate's merges from every lifecycle together", async () => {
  const h = await setup({
    lifecycles: { bugfix: { cooldown: 60 }, feature: { cooldown: 60 } },
    lifecycleName: "bugfix",
  });
  await h.stage.run(h.task);
  expect(h.calls.merged).toEqual([PR]);

  const other: Task = {
    ...h.task,
    id: "T2",
    stage: "merge",
    status: "working",
    pr: "https://example.test/pr/2",
    lifecycleName: "feature",
  };
  await h.store.save(other);
  await h.store.write(
    "T2",
    "review.json",
    JSON.stringify([{ verdict: "approve", risk: "low", summary: "ok", findings: [] }]),
  );
  await h.stage.run(other);
  expect(h.calls.merged).toEqual([PR]);
  expect((await h.load("T2")).gate?.reasons).toMatchObject([{ why: "cooldown", minutes: 60 }]);
});

test("a PR already merged on GitHub finishes the task through work.merged, with no merge call or record", async () => {
  const h = await setup({ view: () => ({ state: "MERGED" }) });
  await h.stage.run(h.task);
  expect(await h.load()).toMatchObject({ status: "done", note: "The PR was merged outside Orbit." });
  expect(h.calls.merged).toEqual([]);
  expect(h.asked).toContain("merged T1 main abc123");
  expect(h.asked.some((a) => a.startsWith("block"))).toBe(false);
  expect(h.notices).toContain(`T1 done: its PR was merged outside Orbit: ${PR}`);
  expect(runMerges(h.repo, 0)).toEqual([]);
});

test("a PR already merged finishes a task held for a fix when the fix task releases it", async () => {
  let broken = true;
  const h = await setup({
    ci: () => (broken ? "fail" : "pass"),
    main: () => (broken ? "fail" : "pass"),
    view: () => (broken ? {} : { state: "MERGED" }),
  });
  await h.stage.run(h.task);
  expect((await h.load()).heldBy).toBe("T2");
  broken = false;
  const fix = { ...(await h.load("T2")), status: "done" as const };
  await h.store.save(fix);
  await h.stage.release(fix);
  expect(await h.load()).toMatchObject({ status: "done", note: "The PR was merged outside Orbit." });
  expect(h.asked).toContain("merged T1 main abc123");
});

test("a CLOSED PR still blocks the task", async () => {
  const h = await setup({ view: () => ({ state: "CLOSED" }) });
  await h.stage.run(h.task);
  expect(h.asked).toContain("block T1");
  expect((await h.load()).note).toContain("Couldn't merge the PR.");
  expect(h.asked.some((a) => a.startsWith("merged"))).toBe(false);
});

test("withoutReview doesn't merge a task whose saved stages have a review, even after its named lifecycle lost it", async () => {
  const h = await setup({ lifecycles: { bugfix: { withoutReview: true } }, lifecycleName: "bugfix", dropReview: true });
  await rm(join(h.store.dir("T1"), "review.json"));
  const task = { ...h.task, lifecycle: defaultWorkflow.lifecycle };
  await h.store.save(task);
  await h.stage.run(task);
  expect(h.calls.merged).toEqual([]);
  expect((await h.load()).gate?.reasons).toEqual([{ why: "no-review" }]);
  // With no review stage saved either, withoutReview applies.
  const free = await setup({
    lifecycles: { bugfix: { withoutReview: true } },
    lifecycleName: "bugfix",
    dropReview: true,
  });
  await rm(join(free.store.dir("T1"), "review.json"));
  const bare = { ...free.task, lifecycle: defaultWorkflow.lifecycle.filter((s) => s.kind !== "review") };
  await free.store.save(bare);
  await free.stage.run(bare);
  expect(free.calls.merged).toEqual([PR]);
});

test("a PR already merged keeps its body: no Screenshots update", async () => {
  const h = await setup({ view: () => ({ state: "MERGED" }) });
  await handedShots(h);
  await h.stage.run(h.task);
  expect(h.calls.described).toEqual([]);
  expect(await h.load()).toMatchObject({ status: "done" });
});

test("two checks of a held PR that was merged on GitHub finish the task once", async () => {
  const h = await setup({ view: () => ({ state: "MERGED" }) });
  await h.store.save({ ...h.task, status: "needs-you" });
  const rebaseHeld = (
    h.stage as unknown as { rebaseHeld(c: { moved: Map<string, string> }): Promise<void> }
  ).rebaseHeld.bind(h.stage);
  const moved = new Map([["main", "abc"]]);
  await Promise.all([rebaseHeld({ moved }), rebaseHeld({ moved })]);
  expect(h.asked.filter((a) => a.startsWith("merged T1"))).toHaveLength(1);
  expect(h.notices.filter((n) => n.includes("merged outside Orbit"))).toHaveLength(1);
  expect(await h.load()).toMatchObject({ status: "done" });
});

test("an approval that lands while a held-PR check finishes a merged PR doesn't finish the task twice", async () => {
  const h = await setup({ view: () => ({ state: "MERGED" }) });
  await h.store.save({ ...h.task, status: "needs-you" });
  const inner = h.stage as unknown as {
    rebaseHeld(c: { moved: Map<string, string> }): Promise<void>;
    claimed: Set<string>;
  };
  // Wait on the claim itself: a poll can miss a claim that's taken and released between two looks.
  const claim = new Promise<void>((resolve) => {
    const add = inner.claimed.add.bind(inner.claimed);
    inner.claimed.add = (id) => {
      resolve();
      return add(id);
    };
  });
  const check = inner.rebaseHeld({ moved: new Map([["main", "abc"]]) });
  await claim;
  await Promise.all([h.stage.run(await h.load(), { why: "approved" }), check]);
  expect(h.asked.filter((a) => a.startsWith("merged T1"))).toHaveLength(1);
  expect(h.notices.filter((n) => n.includes("merged outside Orbit"))).toHaveLength(1);
  expect(await h.load()).toMatchObject({ status: "done" });
});

const MERGING = "Merging T1's PR as you asked.";
const WAITS = "Orbit is rebasing T1's PR. It merges once that's done, as you asked.";

/**
 * T1 held with a PR that conflicts until it's rebased. The check of its branch and the rebase each wait to be let on.
 * The gate would hold it, so only an approval merges it.
 */
async function conflictingHeld(o: { kept?: boolean; rebase?: () => string | undefined } = {}) {
  const gate = () => ({ reached: Promise.withResolvers<void>(), go: Promise.withResolvers<void>() });
  const kept = gate(),
    rebase = gate();
  let clean = false;
  const h = await setup({
    merge: { maxRisk: "none" },
    view: () => (clean ? { sha: "def456", mergeable: "MERGEABLE" } : { mergeable: "CONFLICTING" }),
    originKept: async () => {
      kept.reached.resolve();
      await kept.go.promise;
      return o.kept ?? true;
    },
    unconflict: async () => {
      rebase.reached.resolve();
      await rebase.go.promise;
      const head = o.rebase ? o.rebase() : "def456";
      clean = !!head;
      return head;
    },
  });
  await h.store.save({ ...h.task, status: "needs-you" });
  const held = await h.load();
  const check = (h.stage as unknown as Held).rebaseHeld({ moved: new Map([["main", "abc"]]) });
  const approve = () => h.stage.run({ ...held }, { why: "approved" });
  const rebases = () => h.asked.filter((a) => a.startsWith("unconflict")).length;
  return { ...h, kept, rebase, check, approve, rebases };
}

test("an approval that lands while a check has the conflicting PR merges it once, after the rebase", async () => {
  const h = await conflictingHeld();
  await h.kept.reached.promise;
  await h.approve();
  expect(h.notices).toEqual([WAITS]);
  h.kept.go.resolve();
  await h.rebase.reached.promise;
  expect(h.calls.merged).toEqual([]);
  // Saved, so a reload during the rebase keeps it.
  expect(await h.load()).toMatchObject({ status: "working", approved: true });
  expect(h.notices).not.toContain(MERGING);
  h.rebase.go.resolve();
  await h.check;
  expect(h.calls.merged).toEqual([PR]);
  expect(h.rebases()).toBe(1);
  expect(await h.load()).toMatchObject({ status: "done", note: "Merged by Orbit, as you approved." });
  expect(h.notices.filter((n) => n === MERGING)).toHaveLength(1);
});

test("an approval that lands during the rebase waits for it, and a second one changes nothing", async () => {
  const h = await conflictingHeld();
  h.kept.go.resolve();
  await h.rebase.reached.promise;
  await h.approve();
  await h.approve();
  expect(await h.load()).toMatchObject({ status: "working", approved: true });
  expect(h.calls.merged).toEqual([]);
  expect(h.notices.filter((n) => n === WAITS)).toHaveLength(1);
  expect(h.notices).not.toContain(MERGING);
  h.rebase.go.resolve();
  await h.check;
  expect(h.calls.merged).toEqual([PR]);
  expect(h.rebases()).toBe(1);
  expect(await h.load()).toMatchObject({ status: "done", note: "Merged by Orbit, as you approved." });
});

test("an approval that lands while the rebase's own change is being saved merges the PR once, and a second one changes nothing", async () => {
  const h = await conflictingHeld();
  const saving = Promise.withResolvers<void>(),
    go = Promise.withResolvers<void>();
  const change = h.store.change.bind(h.store);
  let held = false;
  h.store.change = async (id, make) => {
    let hold = false;
    const now = await change(id, (saved) => {
      const fields = make(saved);
      hold = !held && !!fields && "gate" in fields && fields.gate === undefined;
      return fields;
    });
    if (hold) {
      held = true;
      saving.resolve();
      await go.promise;
    }
    return now;
  };
  h.kept.go.resolve();
  h.rebase.go.resolve();
  await saving.promise;
  // Not waited for: each approval's own save is behind the one held open.
  const approvals = [h.approve(), h.approve()];
  expect(h.notices.filter((n) => n === WAITS)).toHaveLength(1);
  go.resolve();
  await Promise.all([h.check, ...approvals]);
  expect(h.calls.merged).toEqual([PR]);
  expect(h.rebases()).toBe(1);
  expect(await h.load()).toMatchObject({ status: "done", note: "Merged by Orbit, as you approved." });
  expect(h.notices.filter((n) => n === WAITS)).toHaveLength(1);
  expect(h.notices.filter((n) => n === MERGING)).toHaveLength(1);
});

test("a rebased PR you haven't approved goes back through the gate", async () => {
  const h = await conflictingHeld();
  h.kept.go.resolve();
  h.rebase.go.resolve();
  await h.check;
  expect(h.rebases()).toBe(1);
  expect(h.calls.merged).toEqual([]);
  expect(await h.load()).toMatchObject({ stage: "merge", status: "needs-you" });
  expect(h.notices).not.toContain(MERGING);
});

test("a state check that began before the rebase leaves it alone, so an approval still waits", async () => {
  const h = await conflictingHeld();
  await h.kept.reached.promise;
  // The state check lists T1 while it's held, and GitHub answers once the rebase is under way.
  const asked = Promise.withResolvers<void>(),
    answer = Promise.withResolvers<void>();
  h.forge.states = async () => {
    asked.resolve();
    await answer.promise;
    return new Map([[PR, { state: "MERGED" }]]);
  };
  const states = (h.stage as unknown as { finishMerged(): Promise<unknown> }).finishMerged();
  await asked.promise;
  h.kept.go.resolve();
  await h.rebase.reached.promise;
  answer.resolve();
  await states;
  h.forge.states = undefined;
  await h.approve();
  expect(h.notices).toContain(WAITS);
  expect(h.notices).not.toContain(MERGING);
  expect(h.calls.merged).toEqual([]);
  h.rebase.go.resolve();
  await h.check;
  expect(h.calls.merged).toEqual([PR]);
  expect(h.rebases()).toBe(1);
  expect(await h.load()).toMatchObject({ status: "done", note: "Merged by Orbit, as you approved." });
});

test("an approval is tried when the check ends without rebasing the PR", async () => {
  const h = await conflictingHeld({ kept: false });
  await h.kept.reached.promise;
  await h.approve();
  h.kept.go.resolve();
  h.rebase.go.resolve();
  await h.check;
  // As with any approval of a PR that conflicts, the merge rebases it.
  await settle(async () => (await h.load()).status === "done");
  expect(h.notices.indexOf(MERGING)).toBeGreaterThan(h.notices.indexOf(WAITS));
  expect(h.calls.merged).toEqual([PR]);
  expect(h.rebases()).toBe(1);
});

test("an approval of a PR that Orbit couldn't rebase is tried once, and the card says why it didn't merge", async () => {
  const h = await conflictingHeld({ rebase: () => undefined });
  h.kept.go.resolve();
  await h.rebase.reached.promise;
  await h.approve();
  h.rebase.go.resolve();
  await h.check;
  expect(h.rebases()).toBe(1);
  expect(h.calls.merged).toEqual([]);
  expect(await h.load()).toMatchObject({ status: "blocked" });
  expect(h.cards.at(-1)!.summary).toContain("The PR conflicts with main");
});

for (const when of ["while a check has the PR", "during the rebase"]) {
  test(`a failed rebase spends an approval that landed ${when}, and the card says why`, async () => {
    const h = await conflictingHeld({
      rebase: () => {
        throw new Error("conflict markers in a.txt");
      },
    });
    if (when === "during the rebase") h.kept.go.resolve();
    await (when === "during the rebase" ? h.rebase : h.kept).reached.promise;
    await h.approve();
    h.kept.go.resolve();
    h.rebase.go.resolve();
    await h.check;
    const t = await h.load();
    expect(t).toMatchObject({ stage: "merge", status: "blocked" });
    expect(t.approved).toBeUndefined();
    expect(h.cards).toHaveLength(1);
    expect(h.cards[0]!.summary).toContain("conflict markers in a.txt");
    expect(h.calls.merged).toEqual([]);
    expect(h.notices).not.toContain(MERGING);
  });
}

test("a held PR keeps its walkthrough through a clean rebase, and loses it when the change differs", async () => {
  let head = "";
  const h = await setup({ merge: { maxRisk: "none" }, view: () => ({ sha: head }) });
  const push = async (script: string) => {
    head = (await sh(h.repo, `${script} && git push -qf origin orbit/t1 && git rev-parse HEAD`)).trim();
  };
  await push("true");
  await takeWalkthrough(h.store, h.task, {
    walkthrough: [{ title: "Add a", why: "It was missing.", refs: ["a.txt:1"] }],
  });
  const shown = [{ title: "Add a", why: "It was missing.", blocks: [{ path: "a.txt", lines: ["+a"], numbers: [1] }] }];
  await h.stage.run(h.task);
  expect((await h.load()).walkthrough).toEqual(shown);

  // main moves, and the branch is rebased onto it: a new head, the same change.
  const before = head;
  await push(
    `git checkout -q main && ${save("other", "other.txt")} && git push -q origin main && git checkout -q orbit/t1 && git rebase -q main`,
  );
  expect(head).not.toBe(before);
  await h.stage.run(await h.load());
  expect((await h.load()).walkthrough).toEqual(shown);

  await push(save("more", "a.txt", "b"));
  await h.stage.run(await h.load());
  expect((await h.load()).status).toBe("needs-you");
  expect((await h.load()).walkthrough).toBeUndefined();
});

test("a PR whose head Orbit can't read shows no walkthrough", async () => {
  const h = await setup({ merge: { maxRisk: "none" }, view: () => ({ sha: undefined }) });
  await takeWalkthrough(h.store, h.task, {
    walkthrough: [{ title: "Add a", why: "It was missing.", refs: ["a.txt:1"] }],
  });
  await h.stage.run(h.task);
  expect((await h.load()).status).toBe("needs-you");
  expect((await h.load()).walkthrough).toBeUndefined();
});

const prOf = (n: number) => `https://example.test/pr/${n}`;
const settle = async (f: () => boolean | Promise<boolean>) => {
  const end = Date.now() + 10_000;
  while (!(await f())) {
    if (Date.now() > end) throw new Error("timed out waiting");
    await Bun.sleep(5);
  }
};
type Held = { rebaseHeld(c: { merged: Task } | { moved: Map<string, string> }): Promise<void> };

/** A harness whose forge answers for the PRs' states: those in `merged` read MERGED. */
async function watched(merged: number[], o: Setup = {}) {
  const mergedUrls = new Set(merged.map(prOf));
  const h = await setup({
    ...o,
    view: (pr) => (mergedUrls.has(pr) ? { state: "MERGED", mergeable: "UNKNOWN" } : { mergeable: "CONFLICTING" }),
  });
  const asks: string[][] = [];
  let down = false;
  h.forge.states = async (_c, prs) => {
    asks.push(prs);
    return down ? undefined : new Map(prs.map((pr) => [pr, { state: mergedUrls.has(pr) ? "MERGED" : "OPEN" }]));
  };
  /** A task waiting at merge. T1 is the harness's own. */
  const wait = async (n: number, status: Task["status"] = "needs-you", more: Partial<Task> = {}) => {
    const t: Task =
      n === 1
        ? { ...h.task, status, ...more }
        : { id: `T${n}`, title: `Task ${n}`, stage: "merge", status, owned: [], pr: prOf(n), prBase: "main", ...more };
    await h.store.save(t);
  };
  /** Runs state checks every 5ms until `f` holds. */
  const check = async (f: () => boolean | Promise<boolean>, allowed = () => true) => {
    const stop = h.stage.watchStates(5, allowed);
    try {
      await settle(f);
    } finally {
      stop();
    }
  };
  const done = async (id: string) => (await h.load(id)).status === "done";
  return {
    ...h,
    asks,
    wait,
    check,
    done,
    down: (d: boolean) => {
      down = d;
    },
  };
}

test("a state check finishes merged PRs of held and blocked tasks in one call, and leaves a blocked open one alone", async () => {
  const h = await watched([1, 2]);
  await h.wait(1);
  await h.wait(2, "blocked", { question: { id: "q", text: "Retry?" } });
  await h.wait(3, "blocked", { note: "stuck" });
  await h.check(async () => (await h.done("T1")) && (await h.done("T2")));
  expect(h.asks[0]).toEqual([prOf(1), prOf(2), prOf(3)]);
  expect(await h.load("T1")).toMatchObject({ note: "The PR was merged outside Orbit." });
  expect((await h.load("T2")).question).toBeUndefined();
  expect(await h.load("T3")).toMatchObject({ status: "blocked", note: "stuck" });
  expect(h.asked.filter((a) => a.includes("T3"))).toEqual([]);
});

test("a state check that fails changes nothing, and the next asks again", async () => {
  const h = await watched([1]);
  await h.wait(1);
  h.down(true);
  await h.check(() => h.asks.length >= 2);
  expect(await h.load()).toMatchObject({ status: "needs-you" });
  expect(h.asked).toEqual([]);
  h.down(false);
  await h.check(() => h.done("T1"));
});

test("no second state check starts while one runs", async () => {
  const h = await watched([]);
  await h.wait(1);
  let calls = 0;
  const answer = Promise.withResolvers<void>();
  h.forge.states = async (_c, prs) => {
    calls++;
    await answer.promise;
    return new Map(prs.map((pr) => [pr, { state: "OPEN" }]));
  };
  const stop = h.stage.watchStates(5, () => true);
  await settle(() => calls === 1);
  await Bun.sleep(100);
  stop();
  answer.resolve();
  // Batches run one at a time, so a second check would only have queued one. Any that did has run once this settles.
  await (h.stage as unknown as { finishing: Promise<unknown> }).finishing;
  expect(calls).toBe(1);
});

test("a state check asks nothing with no PR waiting, under a halt or while draining", async () => {
  const none = await watched([1]);
  await none.wait(1, "working");
  const halted = await watched([1]);
  await halted.wait(1);
  const draining = await watched([1]);
  await draining.wait(1);
  void draining.reload.drain();
  const stops = [
    none.stage.watchStates(5, () => true),
    halted.stage.watchStates(5, () => false),
    draining.stage.watchStates(5, () => true),
  ];
  await Bun.sleep(100);
  for (const stop of stops) stop();
  expect([none.asks, halted.asks, draining.asks]).toEqual([[], [], []]);
});

for (const how of ["a state check", "Orbit's own merge"]) {
  test(`every merged PR is finished before a conflicting held PR is rebased, after ${how}`, async () => {
    const h = await watched([2, 3]);
    // The conflicting one comes first, so it would be rebased first if the check took them in order.
    await h.wait(1);
    await h.wait(2);
    await h.wait(3);
    const rebased = () => h.asked.includes("unconflict T1 main");
    if (how === "a state check") await h.check(rebased);
    else await (h.stage as unknown as Held).rebaseHeld({ merged: { ...h.task, id: "T9" } });
    expect(
      h.asked
        .filter((a) => a.startsWith("merged") || a.startsWith("unconflict"))
        .map((a) => a.split(" ").slice(0, 2).join(" ")),
    ).toEqual(["merged T2", "merged T3", "unconflict T1"]);
  });
}

test("a state check, a base check and your approval that overlap finish a merged PR once", async () => {
  const h = await watched([1]);
  await h.wait(1);
  const stale = await h.load();
  const stop = h.stage.watchStates(5, () => true);
  await Promise.all([
    (h.stage as unknown as Held).rebaseHeld({ merged: { ...h.task, id: "T9" } }),
    h.stage.run(stale, { why: "approved" }),
  ]);
  await settle(() => h.done("T1"));
  stop();
  expect(h.asked.filter((a) => a.startsWith("merged T1"))).toHaveLength(1);
  expect(await h.load()).toMatchObject({ status: "done" });
});

test("a held-PR check finishes a merged PR without waiting for mergeable", async () => {
  // No states, so only the held-PR check's own look finds the merge.
  const h = await setup({ view: () => ({ state: "MERGED", mergeable: "UNKNOWN" }) });
  await h.store.save({ ...h.task, status: "needs-you" });
  const wait = (h.stage as unknown as { d: MergeDeps }).d;
  wait.checkWait = { total: 3_600_000, every: 3_600_000 };
  await (h.stage as unknown as Held).rebaseHeld({ merged: { ...h.task, id: "T9" } });
  expect(await h.load()).toMatchObject({ status: "done" });
});

test("a merged PR whose cleanup fails is finished by the next state check", async () => {
  let fails = 1;
  const h = await watched([1], {
    tidy: async () => {
      if (fails-- > 0) throw new Error("disk full");
    },
  });
  await h.wait(1);
  const finishes = () => h.asked.filter((a) => a.startsWith("merged T1")).length;
  await h.check(async () => finishes() === 2 && (await h.done("T1")));
  expect(h.asked).toContain("block T1");
});

test("a merged PR whose cleanup keeps failing stops being tried by the state check, and your retry finishes it", async () => {
  let broken = true;
  const h = await watched([1], {
    tidy: async () => {
      if (broken) throw new Error("disk full");
    },
  });
  await h.wait(1);
  const finishes = () => h.asked.filter((a) => a.startsWith("merged T1")).length;
  const blocks = () => h.asked.filter((a) => a === "block T1").length;
  const stop = h.stage.watchStates(5, () => true);
  await settle(() => blocks() === 2);
  await Bun.sleep(100);
  stop();
  expect(finishes()).toBe(2);
  expect(await h.load()).toMatchObject({ status: "blocked", note: "Couldn't finish the merged PR. disk full" });
  broken = false;
  await h.stage.run(await h.load());
  expect(finishes()).toBe(3);
  expect(await h.load()).toMatchObject({ status: "done" });
});

test("a base check that finishes a merged PR on another base checks the held PRs on that base too", async () => {
  const h = await watched([2]);
  await h.wait(1);
  await h.wait(2);
  // Only `other` moved for this check. T2's merge is what moved main.
  await (h.stage as unknown as Held).rebaseHeld({ moved: new Map([["other", "abc"]]) });
  expect(await h.done("T2")).toBe(true);
  expect(h.asked).toContain("unconflict T1 main");
});

const ci = (...states: Check["state"][]): Check[] => states.map((state, i) => ({ name: `c${i}`, state }));
/** The checks each task sent to the screen had, without repeats. */
const shownChecks = (shown: Task[]) =>
  shown
    .map((t) => (t.prChecks ? `${t.prChecks.passed}/${t.prChecks.total}${t.prChecks.failed ? " failed" : ""}` : "none"))
    .filter((c, i, all) => c !== all[i - 1]);

test("each reading while the gate waits for checks reaches the screen, and is saved", async () => {
  // The update before the gate reads the PR too, so the first answer comes more than once.
  const views = [
    ci("pending", "pending"),
    ci("pending", "pending"),
    ci("pending", "pending"),
    ci("pass", "pending"),
    ci("pass", "pass"),
  ];
  let n = 0;
  const h = await setup({
    merge: { required: ["c0", "c1"] },
    checkWait: { total: 1000, every: 1 },
    view: () => ({ checks: views[Math.min(n++, views.length - 1)]! }),
  });
  await h.stage.run(h.task, { why: "deliver" });
  expect(await h.load()).toMatchObject({ status: "done", prChecks: { passed: 2, failed: 0, total: 2 } });
  expect(shownChecks(h.shown)).toEqual(["none", "0/2", "1/2", "2/2"]);
});

test("a reading that can't be saved or shown changes nothing about the merge", async () => {
  const h = await setup();
  h.store.patchPrChecks = () => {
    throw new Error("disk full");
  };
  await h.stage.run(h.task);
  expect(await h.load()).toMatchObject({ status: "done" });
  expect(h.calls.merged).toEqual([PR]);
});

test("waiting PRs' checks come from the one state request, and a PR merged with unread checks is still finished", async () => {
  const h = await watched([]);
  await h.wait(1);
  await h.wait(2, "blocked");
  await h.wait(3);
  const answers: Record<number, PrState> = {
    1: { state: "OPEN", sha: "a", checks: ci("pass", "fail", "pending") },
    2: { state: "OPEN", sha: "b", checks: ci("pass", "pending") },
    3: { state: "MERGED", sha: "c" },
  };
  let views = 0,
    asks = 0;
  const view = h.forge.view;
  h.forge.view = async (c, pr) => {
    views++;
    return pr === prOf(3) ? { state: "MERGED", sha: "c", base: "main", checks: [] } : view(c, pr);
  };
  h.forge.states = async (_c, prs) => {
    asks++;
    return new Map(prs.map((pr) => [pr, answers[[1, 2, 3].find((n) => prOf(n) === pr)!]!]));
  };
  const read = async () => !!(await h.load("T1")).prChecks && !!(await h.load("T2")).prChecks;
  // The answer for T3 is held back, so no merge makes its own calls yet.
  const merged = answers[3]!;
  answers[3] = { state: "OPEN", sha: "c" };
  await h.check(read);
  expect(views).toBe(0);
  expect(asks).toBeGreaterThan(0);
  expect((await h.load("T1")).prChecks).toEqual({ passed: 1, failed: 1, total: 3 });
  expect((await h.load("T2")).prChecks).toEqual({ passed: 1, failed: 0, total: 2 });
  expect(h.shown.map((t) => t.id).sort()).toEqual(["T1", "T2"]);
  answers[3] = merged;
  await h.check(() => h.done("T3"));
});

test("a new head whose checks can't be read clears the last result on screen, and the same head keeps it", async () => {
  const h = await watched([]);
  await h.wait(1);
  let answer: PrState | undefined = { state: "OPEN", sha: "a", checks: ci("pass") };
  let asks = 0;
  h.forge.states = async () => {
    asks++;
    return answer && new Map([[PR, answer]]);
  };
  const again = () => {
    const from = asks;
    return h.check(() => asks >= from + 2);
  };
  await h.check(async () => !!(await h.load()).prChecks);
  for (answer of [{ state: "OPEN", sha: "a" }, undefined]) {
    await again();
    expect((await h.load()).prChecks).toEqual({ passed: 1, failed: 0, total: 1 });
  }
  answer = { state: "OPEN", sha: "b" };
  await again();
  expect((await h.load()).prChecks).toBeUndefined();
  expect(shownChecks(h.shown)).toEqual(["1/1", "none"]);
});

for (const how of ["at merge", "during the build"]) {
  test(`a push ${how} takes the old commit's checks off, and they stay off while GitHub answers with the old head`, async () => {
    // Held, so it's still at merge after the gate. GitHub answers with the old head until `caughtUp`.
    let caughtUp = false,
      fresh = "";
    const h = await setup({
      merge: { maxRisk: "none" },
      view: () => ({ sha: caughtUp ? fresh : old, checks: caughtUp ? ci("pending") : ci("fail") }),
    });
    const old = (await sh(h.repo, "git rev-parse HEAD")).trim();
    await h.stage.run(h.task);
    expect((await h.load()).prChecks).toEqual({ passed: 0, failed: 1, total: 1 });

    await sh(h.repo, save("fix: a", "fix.txt"));
    if (how === "during the build") await sh(h.repo, "git push -q origin orbit/t1");
    fresh = (await sh(h.repo, "git rev-parse HEAD")).trim();
    h.shown.length = 0;
    await h.stage.run(await h.load());
    expect((await sh(h.repo, "git ls-remote origin orbit/t1")).split("\t")[0]).toBe(fresh);
    expect(await h.load()).toMatchObject({ status: "needs-you" });
    expect((await h.load()).prChecks).toBeUndefined();
    expect(shownChecks(h.shown).at(-1)).toBe("none");

    // The state check hears of the old head too, then of the new one.
    let asks = 0;
    h.forge.states = async () => {
      asks++;
      return new Map([
        [PR, { state: "OPEN", ...(caughtUp ? { sha: fresh, checks: ci("pass") } : { sha: old, checks: ci("fail") }) }],
      ]);
    };
    const until = async (f: () => boolean | Promise<boolean>) => {
      const stop = h.stage.watchStates(5, () => true);
      try {
        await settle(f);
      } finally {
        stop();
      }
    };
    await until(() => asks >= 2);
    expect((await h.load()).prChecks).toBeUndefined();
    caughtUp = true;
    await until(async () => !!(await h.load()).prChecks);
    expect((await h.load()).prChecks).toEqual({ passed: 1, failed: 0, total: 1 });
  });
}

test("a merge keeps what another flow saved on the task while its PR was opening", async () => {
  const h = await setup({ merge: { maxRisk: "none" } });
  await h.store.save({ ...h.task, pr: undefined, prBase: undefined });
  const task = await h.load();
  const open = h.forge.open;
  h.forge.open = async (...a) => {
    await h.store.change("T1", () => ({ priority: 7, owned: ["b.txt"] }));
    return open(...a);
  };
  await h.stage.run(task);
  expect(await h.load()).toMatchObject({ status: "needs-you", pr: PR, prBase: "main", priority: 7, owned: ["b.txt"] });
  expect(task).toMatchObject({ priority: 7, owned: ["b.txt"] });
});

test("a held PR that stopped being held while origin was asked isn't rebased", async () => {
  let h: Awaited<ReturnType<typeof setup>>;
  h = await setup({
    view: () => ({ mergeable: "CONFLICTING" }),
    originKept: async () => {
      await h.store.change("T1", () => ({ stage: "build", status: "queued" }));
      return true;
    },
  });
  await h.store.save({ ...h.task, status: "needs-you" });
  await (h.stage as unknown as { rebaseHeld(c: { merged: Task }): Promise<void> }).rebaseHeld({
    merged: { ...h.task, id: "T9" },
  });
  expect(await h.load()).toMatchObject({ stage: "build", status: "queued" });
  expect(h.asked).toEqual([]);
});

const rerunsFile = (h: Awaited<ReturnType<typeof setup>>) => Bun.file(join(h.store.dir("T1"), "pr-reruns.json"));
type Ci = "pass" | "fail" | "pending";
/** The view's checks, by name. */
const checksAre = (states: Record<string, Ci>) => ({
  checks: Object.entries(states).map(([name, state]) => ({ name, state })),
});
/** A line as `gh run view --log-failed` prints it. */
const logLine = (job: string, text: string) => `${job}\tRun tests\t2027-01-01T10:00:00.1234567Z ${text}`;

test("a PR check that passes on its rerun is a flake, with the output from before the rerun", async () => {
  const h = await setup({ ci: (n) => (n < 1 ? "fail" : "pass") });
  h.forge.failures = async () => (h.calls.reruns ? "NEW ATTEMPT" : logLine("ci", "(fail) a > b [3ms]"));
  await h.stage.run(h.task);
  expect(h.calls.merged).toEqual([PR]);
  expect(h.flakes()?.things).toMatchObject([
    {
      kind: "test",
      name: "a > b",
      timesFlaked: 1,
      latestFlakes: [{ task: "T1", check: "ci", output: logLine("ci", "(fail) a > b [3ms]") }],
    },
  ]);
  expect(await rerunsFile(h).exists()).toBe(false);
  expect(h.flakeNews).toEqual([]);
});

test("a PR that other rules still hold has its flake recorded", async () => {
  const h = await setup({ ci: (n) => (n < 1 ? "fail" : "pass"), merge: { maxLines: 0 } });
  await h.stage.run(h.task);
  expect((await h.load()).status).toBe("needs-you");
  expect(h.flakes()?.things).toMatchObject([{ kind: "check", name: "ci", timesFlaked: 1 }]);
});

test("output that can't be read still leaves a flake under the check's name", async () => {
  for (const failures of [
    undefined,
    async () => undefined,
    async () => {
      throw new Error("offline");
    },
  ]) {
    const h = await setup({ ci: (n) => (n < 1 ? "fail" : "pass") });
    h.forge.failures = failures;
    await h.stage.run(h.task);
    expect(h.calls.merged).toEqual([PR]);
    expect(h.flakes()?.things).toMatchObject([{ kind: "check", name: "ci" }]);
    expect(h.flakes()?.things[0]?.latestFlakes[0]?.output).toBeUndefined();
  }
});

/** ci was rerun and was still pending when Orbit gave up waiting, so the PR is held. */
async function rerunStillGoing() {
  const world: { ci?: Ci; sha: string } = { ci: "fail", sha: "abc123" };
  const h = await setup({ view: () => ({ sha: world.sha, ...checksAre(world.ci ? { ci: world.ci } : {}) }) });
  h.forge.failures = async () => "(fail) a > b";
  h.forge.rerun = async () => {
    world.ci = "pending";
    return undefined;
  };
  await h.stage.run(h.task);
  expect(h.flakes()).toBeUndefined();
  return { h, world };
}

test("a rerun check that passes only after Orbit restarts is recorded", async () => {
  const { h, world } = await rerunStillGoing();
  world.ci = "pass";
  await h.newStage().run(await h.load());
  expect(h.flakes()?.things).toMatchObject([{ name: "a > b", latestFlakes: [{ output: "(fail) a > b" }] }]);
});

test("a rerun check that passes while its PR is held is recorded when Orbit next looks", async () => {
  const { h } = await rerunStillGoing();
  h.forge.states = async (_c, prs) =>
    new Map(prs.map((pr) => [pr, { state: "OPEN", sha: "abc123", ...checksAre({ ci: "pass" }) }]));
  const stop = h.stage.watchStates(5, () => true);
  for (const end = Date.now() + 5000; !h.flakes() && Date.now() < end; ) await Bun.sleep(5);
  await Bun.sleep(30);
  stop();
  expect(h.flakes()?.things).toMatchObject([{ name: "a > b", timesFlaked: 1 }]);
});

test("no PR flake is recorded for a check that's missing, on a new head, or on a PR merged outside Orbit", async () => {
  const missing = await rerunStillGoing();
  missing.world.ci = undefined;
  await missing.h.newStage().run(await missing.h.load());
  expect(missing.h.flakes()).toBeUndefined();
  expect(await rerunsFile(missing.h).exists()).toBe(true);

  const pushed = await rerunStillGoing();
  Object.assign(pushed.world, { ci: "pass", sha: "def456" });
  await pushed.h.newStage().run(await pushed.h.load());
  expect(pushed.h.flakes()).toBeUndefined();
  expect(await rerunsFile(pushed.h).exists()).toBe(false);

  const outside = await rerunStillGoing();
  outside.world.ci = "pass";
  outside.h.calls.merged.push(PR);
  await outside.h.newStage().run(await outside.h.load());
  expect((await outside.h.load()).status).toBe("done");
  expect(outside.h.flakes()).toBeUndefined();
});

test("a check that fails its rerun and passes later isn't a flake, nor is one GitHub wouldn't rerun", async () => {
  let state: Ci = "fail";
  const h = await setup({ view: () => checksAre({ ci: state }) });
  await h.stage.run(h.task);
  state = "pass";
  await h.newStage().run(await h.load());
  expect(h.flakes()).toBeUndefined();

  const refused = await setup({ ci: () => "fail" });
  refused.forge.rerun = async () => "not a GitHub Actions run";
  await refused.stage.run(refused.task);
  expect(await rerunsFile(refused).exists()).toBe(false);
});

const twoChecksLog = [logLine("ci", "(fail) from ci"), logLine("lint", "(fail) from lint")].join("\n");

test("when one of two rerun checks passes, only its own tests are recorded", async () => {
  const h = await setup({ view: () => checksAre({ ci: h.calls.reruns ? "pass" : "fail", lint: "fail" }) });
  h.forge.failures = async () => twoChecksLog;
  await h.stage.run(h.task);
  expect(h.flakes()?.things.map((t) => t.name)).toEqual(["from ci"]);
  expect(h.flakes()?.things[0]?.latestFlakes[0]?.output).not.toContain("from lint");
});

test("two PR checks that name the same test count once for a rerun, even when they pass at different times", async () => {
  let states: Record<string, Ci> = { ci: "fail", lint: "fail" };
  const h = await setup({ view: () => checksAre(states) });
  h.forge.failures = async () => [logLine("ci", "(fail) same"), logLine("lint", "(fail) same")].join("\n");
  h.forge.rerun = async () => {
    states = { ci: "pass", lint: "pending" };
    return undefined;
  };
  await h.stage.run(h.task);
  expect(h.flakes()?.things).toMatchObject([{ name: "same", timesFlaked: 1 }]);
  states = { ci: "pass", lint: "pass" };
  await h.newStage().run(await h.load());
  expect(h.calls.merged).toEqual([PR]);
  expect(h.flakes()?.things).toMatchObject([{ name: "same", timesFlaked: 1 }]);
});

test("a flake record that can't be written doesn't stop the merge", async () => {
  const h = await setup({ ci: (n) => (n < 1 ? "fail" : "pass") });
  // A folder where the file goes.
  await Bun.write(join(h.repo, ".orbit/state/flakes.json/in-the-way"), "");
  await h.stage.run(h.task);
  expect(h.calls.merged).toEqual([PR]);
  expect(h.thread).toContain("T1: Reran failed check ci (rerun 1 of 1).");
});
