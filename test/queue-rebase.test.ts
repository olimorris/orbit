// Rebases before the PR opens, resolved by the worker, and reloads on the way.
import { expect, test } from "bun:test";
import { $ } from "bun";
import { join } from "node:path";
import { Engine } from "../src/tasks/engine.ts";
import { TaskStore, type Task } from "../src/tasks/store.ts";
import { defaultWorkflow, type Workflow } from "../src/config/workflow.ts";
import { defaultMerge } from "../src/merge/gate.ts";
import { serveMcp } from "../src/mcp/server.ts";
import { withStages } from "./fixtures/lifecycle.ts";
import {
  setUpQueue,
  servers,
  tmp,
  repoWith,
  until,
  type Seen,
  agentsFor,
  fakeForge,
  harness,
  gate,
} from "./fixtures/queue.ts";

setUpQueue();

type Conflict = {
  onMain?: Record<string, string>;
  fix?: Record<string, string>;
  checks?: string[];
  seed?: Record<string, string>;
  owned?: string[];
  land?: (repo: string) => Promise<void>;
  during?: (cwd: string) => Promise<void>;
  worker?: Workflow["implement"];
};

/** T1 and T2 build at once. T1 lands on main first, so T2's rebase meets it. resolve and fix are what T2's worker writes. */
async function docsConflict(
  files: { t1: Record<string, string>; t2: Record<string, string> },
  resolve: Record<string, string>,
  o: Conflict = {},
) {
  const repo = await repoWith(true);
  for (const [p, text] of Object.entries(o.seed ?? {})) await Bun.write(join(repo, p), text);
  if (o.seed) await $`git commit -qam seed && git push -q origin main`.cwd(repo).quiet();
  const t2 = gate();
  const f = fakeForge();
  const h = harness(
    repo,
    {
      hold: { T2: t2.p },
      work: async ({ task, prompt, cwd }) => {
        const edits = prompt.includes("Orbit is rebasing")
          ? resolve
          : prompt.includes("Orbit rebased")
            ? (o.fix ?? {})
            : files[task === "T1" ? "t1" : "t2"];
        for (const [p, text] of Object.entries(edits)) await Bun.write(join(cwd, p), text);
        if (prompt.includes("Orbit is rebasing")) await o.during?.(cwd);
      },
    },
    {
      forge: f.forge,
      workflow: {
        done: { checks: o.checks ?? [], criteria: [], docsToKeepCurrent: [] },
        ...(o.worker ? { implement: o.worker } : {}),
      },
    },
  );
  await h.engine.createTask({ title: "One", brief: "a", owned: [...Object.keys(files.t1)] });
  await h.engine.createTask({ title: "Two", brief: "b", owned: o.owned ?? [...Object.keys(files.t2)] });
  // Both own GLOSSARY.md, and both build at once.
  await until(() => h.status("T1") === "working" && h.status("T2") === "working");
  await until(() => h.cards.some((c) => c.id.startsWith("T1-merge-"))).catch((e) => {
    throw new Error(
      `${e.message}: ${JSON.stringify([...h.tasks.values()].map((t) => [t.id, t.stage, t.status, t.note]))}`,
    );
  });
  const t1 = (await h.store.load("T1"))!;
  await $`git merge -q --squash ${t1.branch} && git commit -qm "feat: one"`.cwd(repo).quiet();
  // Someone else's change lands on main too.
  for (const [p, text] of Object.entries(o.onMain ?? {})) await Bun.write(join(repo, p), text);
  if (o.onMain) await $`git commit -qam "fix: elsewhere"`.cwd(repo).quiet();
  await o.land?.(repo);
  await $`git push -q origin main`.cwd(repo).quiet();
  t2.open();
  await until(() => h.cards.some((c) => c.id.startsWith("T2-")));
  return { repo, h, f };
}

test("a rebase that conflicts only in GLOSSARY.md goes to the worker, and the PR opens", async () => {
  const { repo, h, f } = await docsConflict(
    { t1: { "GLOSSARY.md": "spec\none\n", "a.txt": "a\n" }, t2: { "GLOSSARY.md": "spec\ntwo\n", "b.txt": "b\n" } },
    { "GLOSSARY.md": "spec\none\ntwo\n" },
  );
  const t2 = (await h.store.load("T2"))!;
  expect(t2.status).not.toBe("blocked");
  expect(f.opened.find((o) => o.branch === t2.branch)?.base).toBe("main");
  expect(await $`git show ${t2.branch}:GLOSSARY.md`.cwd(repo).text()).toBe("spec\none\ntwo\n");
  const worker = h.seen.find((s) => s.role === "worker" && s.task === "T2")!;
  expect(worker.prompts.at(-1)).toContain("conflict markers: GLOSSARY.md");
});

const code = { t1: { "a.txt": "a\n" }, t2: { "README.md": "two\n" } };
const onMain = { "README.md": "main\n" };
const markers = "<<<<<<< HEAD\nmain\n=======\ntwo\n>>>>>>> two\n";
const workerPrompts = (h: ReturnType<typeof harness>) =>
  h.seen.filter((s) => s.role === "worker" && s.task === "T2").flatMap((s) => s.prompts);

test("a rebase that conflicts in code goes to the worker, and the PR opens with the resolved file", async () => {
  const { repo, h, f } = await docsConflict(code, { "README.md": "main\ntwo\n" }, { onMain });
  const t2 = (await h.store.load("T2"))!;
  expect(t2.status).not.toBe("blocked");
  expect(t2.sentBack ?? 0).toBe(0);
  expect(f.opened.find((o) => o.branch === t2.branch)?.base).toBe("main");
  expect(await $`git show ${t2.branch}:README.md`.cwd(repo).text()).toBe("main\ntwo\n");
  const prompt = workerPrompts(h).at(-1)!;
  expect(prompt).toContain("rebasing your branch onto origin/main");
  expect(prompt).toContain("conflict markers: README.md");
  expect(prompt).toContain("keep the intent of both sides");
  expect(prompt).toContain("Edit the files only");
  expect(prompt).toContain("Never run `git rebase`, `git merge`, `git reset` or `git checkout`");
  expect(prompt).toContain("submit_build");
});

test("checks that fail after the rebase get a worker fix turn, then the PR opens", async () => {
  const { repo, h, f } = await docsConflict(
    code,
    { "README.md": "broken\n" },
    { onMain, fix: { "README.md": "fixed\n" }, checks: ["! grep broken README.md"] },
  );
  const t2 = (await h.store.load("T2"))!;
  expect(workerPrompts(h).at(-1)).toContain("`! grep broken README.md` failed");
  expect(f.opened.some((o) => o.branch === t2.branch)).toBe(true);
  expect(await $`git show ${t2.branch}:README.md`.cwd(repo).text()).toBe("fixed\n");
  expect(t2.sentBack ?? 0).toBe(0);
  expect(t2.rounds ?? 0).toBe(0);
});

test("checks still failing after the fix rounds block the task at merge, and a retry runs them again", async () => {
  const { h, f } = await docsConflict(
    code,
    { "README.md": "broken\n" },
    { onMain, checks: ["! grep broken README.md"] },
  );
  const t2 = (await h.store.load("T2"))!;
  expect(t2).toMatchObject({ stage: "merge", status: "blocked" });
  expect(t2.note).toContain("`! grep broken README.md` failed");
  expect(workerPrompts(h).filter((p) => p.includes("its checks now fail")).length).toBe(2);
  const cards = () => h.cards.filter((c) => c.id.startsWith("T2-blocked-"));
  await h.engine.decide(cards()[0]!.id, "approve");
  await until(
    () =>
      workerPrompts(h).filter((p) => p.includes("its checks now fail")).length === 4 && h.status("T2") === "blocked",
  );
  expect(cards().length).toBeGreaterThan(0);
  expect(f.opened.some((o) => o.branch === t2.branch)).toBe(false);
  expect((await h.store.load("T2"))!.sentBack ?? 0).toBe(0);
});

test("leftover markers block the task with the branch as it was, and a send-back's note reaches the worker", async () => {
  const resolve = { "README.md": markers };
  const { repo, h, f } = await docsConflict(code, resolve, { onMain });
  const t2 = (await h.store.load("T2"))!;
  expect(t2.status).toBe("blocked");
  expect(t2.note).toContain("conflict markers in README.md");
  expect(await $`git status --porcelain`.cwd(t2.worktree!).text()).toBe("");
  expect(await $`git show ${t2.branch}:README.md`.cwd(repo).text()).toBe("two\n");
  resolve["README.md"] = "both\n";
  await h.engine.sendBack("T2", "Keep both lines.");
  await until(() => f.opened.some((o) => o.branch === t2.branch));
  expect(workerPrompts(h).some((p) => p.includes("## From the orchestrator\nKeep both lines."))).toBe(true);
  expect((await h.store.load("T2"))!.sentBack).toBe(1);
});

for (const agent of ["claude", "codex"] as const) {
  test(`a ${agent} worker that ends the rebase blocks the task with a plain note`, async () => {
    const { h, f } = await docsConflict(
      code,
      { "README.md": "main\ntwo\n" },
      {
        onMain,
        worker: { agent },
        during: async (cwd) => {
          await $`git rebase --abort`.cwd(cwd).quiet();
        },
      },
    );
    const t2 = (await h.store.load("T2"))!;
    expect(t2).toMatchObject({ stage: "merge", status: "blocked" });
    expect(t2.note).toContain("The worker ended the rebase");
    expect(t2.note).not.toContain("no rebase in progress");
    expect(await $`git status --porcelain`.cwd(t2.worktree!).text()).toBe("");
    expect(f.opened.some((o) => o.branch === t2.branch)).toBe(false);
  });
}

test("an aborted rebase leaves none of the worker's new files behind", async () => {
  const resolve: Record<string, string> = { "README.md": markers, "extra.txt": "left over\n" };
  const { repo, h, f } = await docsConflict(code, resolve, { onMain, owned: ["README.md", "extra.txt"] });
  const t2 = (await h.store.load("T2"))!;
  expect(t2.status).toBe("blocked");
  expect(await Bun.file(join(t2.worktree!, "extra.txt")).exists()).toBe(false);
  delete resolve["extra.txt"];
  resolve["README.md"] = "both\n";
  await h.engine.sendBack("T2", "Again.");
  await until(() => f.opened.some((o) => o.branch === t2.branch));
  expect((await $`git ls-tree --name-only ${t2.branch}`.cwd(repo).text()).split("\n")).not.toContain("extra.txt");
});

test("a conflicted file outside the owned paths isn't reverted", async () => {
  // Main renames the file T2 changed and edits the same line, so the conflict lands on a path T2 doesn't own.
  const lines = (first: string) => [first, "b", "c", "d", "e", "f", "g", "h", ""].join("\n");
  const { repo, h, f } = await docsConflict(
    { t1: code.t1, t2: { "README.md": lines("two") } },
    { "GUIDE.md": lines("main two") },
    {
      seed: { "README.md": lines("a") },
      land: async (repo) => {
        await $`git mv README.md GUIDE.md`.cwd(repo).quiet();
        await Bun.write(join(repo, "GUIDE.md"), lines("main"));
        await $`git commit -qam "refactor: rename"`.cwd(repo).quiet();
      },
    },
  );
  const t2 = (await h.store.load("T2"))!;
  expect(workerPrompts(h).at(-1)).toContain("conflict markers: GUIDE.md");
  expect(workerPrompts(h).at(-1)).toContain("you may also edit: GUIDE.md");
  expect(f.opened.some((o) => o.branch === t2.branch)).toBe(true);
  expect(await $`git show ${t2.branch}:GUIDE.md`.cwd(repo).text()).toBe(lines("main two"));
});

// review.maxReviews caps the reviews. Past the last one, the worker fixes once and the PR waits for you.

for (const changes of [true, false]) {
  test(`with maxReviews 1, one fix round that ${changes ? "changes a file" : "changes nothing"}, then the PR opens for you`, async () => {
    const repo = await repoWith(true);
    const fixing = (prompt: string) => prompt.includes("The reviewers asked for changes");
    const h = harness(
      repo,
      {
        verdict: () => "changes",
        work: async ({ task, prompt, cwd }) => {
          await Bun.write(join(cwd, `${task}.txt`), changes && fixing(prompt) ? "y\n" : "x\n");
        },
        summary: (prompt) => (fixing(prompt) ? "The finding is wrong, because reasons." : "Built it."),
      },
      { workflow: { maxReviews: 1 } },
    );
    const t = await h.engine.createTask({ title: "Add a", brief: "a", owned: ["T1.txt"] });
    await until(() => h.cards.some((c) => c.id.startsWith("T1-merge-")));
    const reviewers = h.seen.filter((s) => s.role === "reviewer");
    expect(reviewers.length).toBe(2);
    for (const r of reviewers) expect(r.prompts.length).toBe(1);
    expect(h.seen.filter((s) => s.role === "worker").flatMap((s) => s.prompts).length).toBe(2);
    const saved = (await h.store.load(t.id))!;
    expect(saved.reviews).toBe(1);
    expect(saved.overruled).toBeUndefined();
    expect(saved.reviewsRanOut).toEqual([{ reviews: 1, lastPassed: false, changedAfter: changes }]);
    const { summary } = h.cards.find((c) => c.id.startsWith("T1-merge-"))!;
    expect(summary).toContain(
      changes
        ? "The worker then changed the code, and nobody has reviewed those changes"
        : "and the worker didn't change the code after it",
    );
    expect(summary).toContain("stages.review.maxReviews");
    expect(summary).not.toContain("fixed");
    // The worker's summary is in the thread, so the reason doesn't quote it.
    expect(summary).not.toContain("It said:");
    expect(summary).not.toContain("The finding is wrong, because reasons.");
    expect(saved.note).toContain("the task has had 1 review, the most it can have");
    expect(saved.note).not.toContain("a reviewer was overruled");
  });
}

// A merge updates the local base branch, and reloads Orbit when that changed its own source.

for (const [file, reloads] of [
  ["src/a.ts", true],
  ["docs/a.md", false],
] as const) {
  test(`a merge that changes ${file} updates local main and ${reloads ? "reloads" : "doesn't reload"}`, async () => {
    const repo = await repoWith(true);
    await $`mkdir src`.cwd(repo).quiet();
    const origin = (await $`git remote get-url origin`.cwd(repo).text()).trim();
    const f = fakeForge();
    // The gate needs a required check that passed.
    f.forge.view = async () => ({ state: "OPEN", sha: "abc", base: "main", checks: [{ name: "ci", state: "pass" }] });
    f.forge.required = async () => ["ci"];
    // The fake merge lands the file on origin's main, as GitHub's squash merge would.
    f.forge.merge = async () => {
      const other = await tmp();
      await $`git clone -q ${origin} ${other}`.quiet();
      await Bun.write(join(other, file), "x\n");
      await $`git config user.email t@t && git config user.name t && git add . && git commit -qm landed && git push -q origin main`
        .cwd(other)
        .quiet();
      return undefined;
    };
    const store = new TaskStore(repo);
    const seen: Seen[] = [];
    const second = gate();
    const notices: string[] = [];
    const tasks = new Map<string, Task>();
    let reloaded = 0;
    const workflow: Workflow = {
      ...defaultWorkflow,
      spec: { ...defaultWorkflow.spec, advance: "auto" },
      merge: { ...defaultMerge, maxRisk: "low" },
    };
    const engine: Engine = new Engine(
      repo,
      withStages(workflow),
      store,
      agentsFor({ hold: { T1: second.p } }, seen),
      {
        task: (t) => tasks.set(t.id, t),
        card: () => {},
        feed: () => {},
        notice: (n) => notices.push(n),
        reload: () => {
          reloaded++;
          void engine.drain();
        },
      },
      { worker: "You are a worker", reviewer: "You are a reviewer", spec: "You are a spec agent" },
      { workers: 1, checkWait: { total: 0, every: 1 } },
      f.forge,
      join(repo, "src"),
    );
    servers.push(serveMcp(engine, store));
    const t = await engine.createTask({ title: "Add a", brief: "a", owned: ["T1.txt"] });
    // T2 waits for T1, so only T1's cleanup can let it start.
    await engine.createTask({ title: "Add b", brief: "b", owned: ["T2.txt"], after: [t.id] });
    await until(() => tasks.get("T2")?.status === "queued");
    second.open();
    await until(() => tasks.get(t.id)?.status === "done" && !tasks.get(t.id)?.worktree);
    // With a reload, T2 is left for the new Orbit. Without one, it starts.
    if (reloads) await engine.drain();
    else await until(() => seen.some((s) => s.task === "T2"));
    expect(seen.some((s) => s.task === "T2")).toBe(!reloads);
    expect(notices).toContain("Updated local main to origin.");
    expect(await $`git rev-parse HEAD`.cwd(repo).text()).toBe(
      await $`git rev-parse refs/heads/main`.cwd(origin).text(),
    );
    expect(reloaded).toBe(reloads ? 1 : 0);
  });
}

// /reload: drain, park, and the next Orbit carries the task on.

test("a reload during the last review doesn't claim a fix round that never ran", async () => {
  const repo = await repoWith(true);
  let drained: Promise<void> | undefined;
  let verdicts = 0;
  // The reload starts once both reviewers are judging, so the round finishes and counts.
  const h: ReturnType<typeof harness> = harness(
    repo,
    {
      verdict: () => {
        if (++verdicts === 2) drained = h.engine.drain();
        return "changes";
      },
    },
    { workflow: { maxReviews: 1 } },
  );
  await h.engine.createTask({ title: "Add a", brief: "a", owned: ["T1.txt"] });
  await until(() => !!drained);
  await drained;
  await h.engine.park();
  h.engine.closeAll();

  const next = harness(repo, {}, { workflow: { maxReviews: 1 } });
  await next.engine.resume();
  await until(() => next.cards.some((c) => c.id.startsWith("T1-merge-")));
  const saved = (await next.store.load("T1"))!;
  expect(saved.reviewsRanOut).toEqual([{ reviews: 1, lastPassed: false }]);
  const { summary } = next.cards.find((c) => c.id.startsWith("T1-merge-"))!;
  expect(summary).toContain("Orbit has no record of what the worker did after it");
  expect(summary).not.toContain("changed the code");
  expect(summary).not.toContain("Done.");
  expect(saved.reviews).toBe(1);
});

for (const verdict of ["approve", "changes"] as const) {
  test(`a review queued before any verdict still runs with maxReviews 1, and its '${verdict}' decides`, async () => {
    const repo = await repoWith(true);
    const held = gate();
    const h = harness(repo, { hold: { T1: held.p } }, { workflow: { maxReviews: 1 } });
    await h.engine.createTask({ title: "Add a", brief: "a", owned: ["T1.txt"] });
    await until(() => h.seen.some((s) => s.role === "worker" && s.prompts.length === 1));
    // The task enters review while draining, so no reviewer starts.
    const drained = h.engine.drain();
    held.open();
    await drained;
    await h.engine.park();
    h.engine.closeAll();
    expect(h.seen.some((s) => s.role === "reviewer")).toBe(false);
    const parked = (await h.store.load("T1"))!;
    expect(parked).toMatchObject({ stage: "review", step: "review" });
    expect(parked.reviews ?? 0).toBe(0);

    const next = harness(repo, { verdict: () => verdict }, { workflow: { maxReviews: 1 } });
    await next.engine.resume();
    await until(() => next.cards.some((c) => c.id.startsWith("T1-merge-")));
    expect(next.seen.some((s) => s.role === "reviewer")).toBe(true);
    const saved = (await next.store.load("T1"))!;
    expect(saved.reviews).toBe(1);
    if (verdict === "approve") expect(saved.reviewsRanOut).toBeUndefined();
    else expect(saved.reviewsRanOut).toEqual([{ reviews: 1, lastPassed: false, changedAfter: expect.any(Boolean) }]);
  });
}

test("a reload waits for the running turn, starts nothing new, and the next Orbit carries the task on", async () => {
  const repo = await repoWith(true);
  const held = gate();
  const h = harness(repo, { hold: { T1: held.p } }, { workers: 1 });
  await h.engine.createTask({ title: "Add a", brief: "a", owned: ["T1.txt"] });
  // Its turn runs once it has a prompt. A drain between the session and the prompt would stop T1 before its turn.
  await until(() => h.seen.some((s) => s.task === "T1" && s.role === "worker" && s.prompts.length === 1));
  await h.engine.createTask({ title: "Add b", brief: "b", owned: ["T2.txt"] });
  await until(() => h.status("T2") === "queued");
  let drained = false;
  const d = h.engine.drain().then(() => (drained = true));
  // Drain is on and waiting: Orbit is draining, and T1's held turn is still open.
  await until(() => h.engine.reload.draining && h.status("T1") === "working");
  expect(drained).toBe(false);
  held.open();
  await d;
  // T1's build turn finished. Its review never started, and T2 never started.
  expect(h.seen.some((s) => s.role === "reviewer")).toBe(false);
  expect(h.seen.some((s) => s.task === "T2")).toBe(false);
  await h.engine.park();
  h.engine.closeAll();
  const t1 = (await h.store.load("T1"))!;
  expect(t1).toMatchObject({ status: "working", parked: true, step: "review" });
  expect((await h.store.load("T2"))!.status).toBe("queued");

  // The new Orbit: T1 goes on to review and its PR, with no retry from you, and T2 runs too.
  const next = harness(repo, {});
  await next.engine.resume();
  await until(
    () => next.cards.some((c) => c.id.startsWith("T1-merge-")) && next.cards.some((c) => c.id.startsWith("T2-merge-")),
  );
  expect(next.seen.some((s) => s.role === "reviewer" && s.task === "T1")).toBe(true);
  // T1's build isn't done again.
  expect(next.seen.some((s) => s.role === "worker" && s.task === "T1")).toBe(false);
  expect((await next.store.load("T1"))!.parked).toBeUndefined();
});
