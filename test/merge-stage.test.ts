import { afterAll, expect, setDefaultTimeout, test } from "bun:test";
import { $ } from "bun";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { defaultWorkflow, type Workflow } from "../src/config/workflow.ts";
import type { Card, Listener } from "../src/tasks/engine.ts";
import { Moves, cardKind } from "../src/tasks/moves.ts";
import { TaskStore, type Task } from "../src/tasks/store.ts";
import type { Forge, PrState, PrView } from "../src/merge/forge.ts";
import { reasonText, tryText, type Check, type MergeConfig } from "../src/merge/gate.ts";
import { MergeStage, type Joined, type MergeDeps, type MergeWork } from "../src/merge/stage.ts";
import { Reload } from "../src/tasks/reload.ts";
import { githubOrigin } from "./fixtures/origin.ts";
import { initLog, stopLog } from "../src/log.ts";
import { saveShots } from "../src/tasks/shots.ts";
import { runMerges } from "../src/merge/record.ts";
import { takePrDescription } from "../src/tasks/pr-template.ts";
import { takeWalkthrough } from "../src/tasks/walkthrough.ts";

// The merge stage on its own: a task already at merge, a fake forge, a temp repo with an origin, and a fake engine and rebase.
setDefaultTimeout(30_000);

const dirs: string[] = [];
afterAll(async () => { for (const d of dirs) await rm(d, { recursive: true, force: true }); });
const tmp = async (name: string) => { const d = await mkdtemp(join(tmpdir(), name)); dirs.push(d); return d; };

const PR = "https://example.test/pr/1";

/** A repo on the task's branch, one commit ahead of main, both pushed to a local bare origin that passes for GitHub. */
async function repoAtMerge() {
  const repo = await tmp("orbit-stage-");
  const bare = await tmp("orbit-stage-origin-");
  await $`git init -q --bare -b main`.cwd(bare).quiet();
  await $`git init -q -b main && git config user.email t@t && git config user.name t && echo hi > README.md && git add . && git commit -qm init`.cwd(repo).quiet();
  await githubOrigin(repo, bare);
  await $`git push -q origin main && git checkout -qb orbit/t1 && echo a > a.txt && git add . && git commit -qm "feat: add a" && git push -q -u origin orbit/t1`.cwd(repo).quiet();
  const base = (await $`git rev-parse main`.cwd(repo).text()).trim();
  return { repo, base };
}

type Setup = {
  merge?: Partial<MergeConfig>;
  /** Named lifecycles, each by its merge policy over the one above, and the one T1 saved. */
  lifecycles?: Record<string, Partial<MergeConfig>>;
  lifecycleName?: string;
  /** ci's state on the PR, given the reruns so far. */
  ci?: (reruns: number) => "pass" | "fail";
  /** ci's state on main. Unset, the forge can't read main's checks. */
  main?: () => "pass" | "fail";
  view?: (pr: string) => Partial<PrView>;
  unconflict?: (task: Task) => Promise<string | undefined>;
  /** Whether origin's branch has nothing the task's lacks. Unset, it hasn't. */
  originKept?: () => Promise<boolean>;
  /** The engine's update and cleanup after a merge. Unset, it works. */
  tidy?: () => Promise<void>;
  /** What marking the PR ready for review does. Unset, it works. */
  ready?: () => Promise<string | undefined>;
  /** How long the gate waits for checks. Unset, not at all. */
  checkWait?: { total: number; every: number };
  /** The PR's body as the forge reads it, edited since it opened. */
  prBody?: string;
  /** The named lifecycles lose their review stage, as when the workflow was edited after T1 started. */
  dropReview?: boolean;
};

/** The workflow as loaded, built by hand. */
function workflowFor(o: Setup): Workflow {
  const merge: MergeConfig = { ...defaultWorkflow.merge, maxRisk: "high", checkRetries: 1, ...o.merge };
  if (!o.lifecycles) return { ...defaultWorkflow, merge };
  const stages = (policy: MergeConfig) => defaultWorkflow.lifecycle.filter((s) => !(o.dropReview && s.kind === "review")).map((s) => (s.kind === "merge" ? { ...s, policy } : s));
  const lifecycles = Object.fromEntries(Object.entries(o.lifecycles).map(([name, own]) => [name, { when: name, stages: stages({ ...merge, ...own }) }]));
  // The repo-wide policy lets everything through, so a test fails if the gate reads it.
  return { ...defaultWorkflow, merge, lifecycles, defaultLifecycle: Object.keys(lifecycles)[0] };
}

async function setup(o: Setup = {}) {
  const { repo, base } = await repoAtMerge();
  const store = new TaskStore(repo);
  const cards: Card[] = [];
  const thread: string[] = [];
  const notices: string[] = [];
  const news: string[] = [];
  /** Every task sent to the screen, in order. */
  const shown: Task[] = [];
  const on: Listener = {
    task: (t) => { shown.push({ ...t }); }, card: (c) => cards.push(c), feed: () => {}, notice: (n) => notices.push(n),
    thread: (id, text) => thread.push(`${id}: ${text}`), update: (text) => news.push(text),
  };
  const calls = { reruns: 0, merged: [] as string[], ready: [] as string[], opened: 0, bodies: [] as string[], described: [] as string[] };
  const forge: Forge = {
    open: async (_c, _b, _t, body) => { calls.opened++; calls.bodies.push(body); return PR; },
    describe: async (_c, _pr, body) => { calls.described.push(body); return undefined; },
    body: async () => o.prBody ?? "",
    view: async (_c, pr) => ({ state: calls.merged.includes(pr) ? "MERGED" : "OPEN", sha: "abc123", base: "main", checks: [{ name: "ci", state: o.ci?.(calls.reruns) ?? "pass" }], ...o.view?.(pr) }),
    required: async () => ["ci"],
    ready: async (_c, pr) => { calls.ready.push(pr); return o.ready?.(); },
    merge: async (_c, pr) => { calls.merged.push(pr); return undefined; },
    close: async () => undefined,
    rerun: async () => { calls.reruns++; return undefined; },
    failures: async () => "FAILING OUTPUT",
    ...(o.main ? { branchChecks: async () => ({ sha: "mainsha", checks: [{ name: "ci", state: o.main!() }] }) } : {}),
  };
  const moves = new Moves({ repo, store, on, forge, cleanUp: async () => {} });
  /** What the merge stage asked of the engine, in order. */
  const asked: string[] = [];
  let made = 1;
  const rebase: MergeDeps["rebase"] = {
    commit: async (t) => { asked.push(`commit ${t.id}`); },
    onto: async () => true,
    checks: async () => {},
    update: async (t, b) => { asked.push(`unconflict ${t.id} ${b}`); return o.unconflict?.(t); },
    unchecked: async () => [],
    originKept: async () => o.originKept?.() ?? true,
  };
  const work: MergeWork = {
    sendBack: async (t, checks, output) => {
      asked.push(`sendBack ${t.id} ${checks.join(",")} ${output}`);
      await moves.update(t, { checkSentBack: true, gate: undefined });
    },
    sendBackForBot: async (t, head) => { asked.push(`sendBackForBot ${t.id} ${head}`); },
    block: async (t, note) => { asked.push(`block ${t.id}`); await moves.block(t, note); },
    waits: async () => false,
    release: (id) => { asked.push(`release ${id}`); },
    createTask: async (input, mark) => {
      const t: Task = { id: `T${++made}`, title: input.title, stage: "spec", status: "working", owned: input.owned, ...mark };
      await store.save(t);
      await store.write(t.id, "brief.md", input.brief);
      return t;
    },
    done: async (t) => { asked.push(`done ${t.id}`); },
    merged: async (t, b, sha) => { asked.push(`merged ${t.id} ${b} ${sha}`); await o.tidy?.(); },
  };
  /** The reload the merge stage registers with, and what it registered. Every opening ends. */
  const reload = new Reload();
  const registered = { begun: [] as string[], atMerge: [] as string[] };
  const begin = reload.begin.bind(reload);
  reload.begin = (kind, id) => { registered.begun.push(kind); return begin(kind, id); };
  const atMerge = reload.atMerge.bind(reload);
  reload.atMerge = (id) => { registered.atMerge.push(id); atMerge(id); };
  const stage = new MergeStage({
    repo, store, moves, forge, on, rebase, work, checkWait: o.checkWait ?? { total: 0, every: 1 },
    workflow: workflowFor(o),
    reload,
  });
  const task: Task = { id: "T1", title: "Add a", stage: "merge", status: "working", owned: ["a.txt"], worktree: repo, branch: "orbit/t1", base, pr: PR, prBase: "main", risk: "low", ...(o.lifecycleName ? { lifecycleName: o.lifecycleName } : {}) };
  await store.save(task);
  // The reviewers passed it: a PR with no verdict is held.
  await store.write(task.id, "review.json", JSON.stringify([{ verdict: "approve", risk: "low", summary: "ok", findings: [] }]));
  const load = async (id = "T1") => (await store.load(id))!;
  return { repo, store, stage, task, load, forge, calls, asked, reload, registered, cards, thread, notices, news, shown };
}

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
    "### Held because", '- merge.maxRisk is "none", so you merge every PR', "",
    "### Not re-reviewed", "None.", "",
    "### Messages to the worker", "None.", "",
    "### Commits since review", "None on record.", "",
    "### Checks", "None read by the gate.", "",
    "### Waivers", "None.", "",
    "### What to try", "- Read the PR, then merge it.",
  ].join("\n");
  expect(mergeCards(h.cards)[0]!.summary).toBe(`${PR}\n\n${message}\n\nApprove to merge it now, or leave it open to merge yourself.`);
  // The orchestrator hears only that it's held: no held text and no verdicts.
  expect(h.news).toEqual([`T1 passed review and its PR is open: ${PR}. Orbit's merge gate held it for the user. The task's thread shows them why. Say one line only about this PR: merge, or don't and why.`]);
  expect(h.calls.merged).toEqual([]);
  expect(h.calls.ready).toEqual([PR]);
  expect(h.asked).toContain("release T1");
});

for (const [how, ready] of [
  ["GitHub refuses", async () => "no permission"],
  ["the call throws", async () => { throw new Error("no permission"); }],
] as const) {
  test(`a held PR waits for you as usual when marking it ready fails: ${how}`, async () => {
    const fine = await setup({ merge: { maxRisk: "none" } });
    await fine.stage.run(fine.task);
    const h = await setup({ merge: { maxRisk: "none" }, ready });
    const file = join(h.repo, ".orbit/state/log.jsonl");
    initLog(h.repo, {}, file);
    try { await h.stage.run(h.task); } finally { stopLog(); }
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
const save = (message: string, file: string, text = file) => `echo ${text} > ${file} && git add ${file} && git commit -qm '${message}'`;

test("a held PR lists the commits after the reviewed one, leaving out the base's and unchanged rebased copies", async () => {
  const h = await setup({ merge: { maxRisk: "none" } });
  await h.store.save({ ...h.task, reviewedHead: (await sh(h.repo, "git rev-parse HEAD")).trim() });
  await h.stage.run(await h.load());
  expect(mergeCards(h.cards).at(-1)!.summary).toContain("### Commits since review\nNone.\n\n");

  // main moves, the branch is rebased onto it, gets two commits nobody reviewed, then merges a newer main.
  await sh(h.repo, `git checkout -q main && ${save("main: m", "m.txt")} && git push -q origin main`);
  await sh(h.repo, `git checkout -q orbit/t1 && git rebase -q main && ${save("feat: add b", "b.txt")} && ${save("fix: add c", "c.txt")}`);
  await sh(h.repo, `git checkout -q main && ${save("main: n", "n.txt")} && git push -q origin main`);
  await sh(h.repo, "git checkout -q orbit/t1 && git merge -q --no-edit main && git push -q -f origin orbit/t1");
  const [c, b] = (await sh(h.repo, "git log --no-merges --format=%h -2 orbit/t1 ^main")).trim().split("\n");
  await h.stage.run(await h.load());
  expect(mergeCards(h.cards).at(-1)!.summary).toContain(`### Commits since review\n- ${b} feat: add b\n- ${c} fix: add c\n\n`);
});

test("a held PR lists a commit that changed in a rebase, and one only on origin's branch", async () => {
  const h = await setup({ merge: { maxRisk: "none" } });
  await h.store.save({ ...h.task, reviewedHead: (await sh(h.repo, "git rev-parse HEAD")).trim() });
  // The reviewed commit's patch changes, and someone else pushes on top of it.
  await sh(h.repo, "echo resolved > a.txt && git commit -qa --amend -m 'feat: add a, resolved' && git push -q -f origin orbit/t1");
  await sh(h.repo, `git checkout -qb theirs && ${save("docs: theirs", "t.txt")} && git push -q origin theirs:orbit/t1 && git checkout -q orbit/t1`);
  await h.stage.run(await h.load());
  expect((await h.load()).gate?.commits?.map((x) => x.slice(x.indexOf(" ") + 1))).toEqual(["feat: add a, resolved", "docs: theirs"]);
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
  expect(await h.load()).toMatchObject({ status: "working", heldBy: "T2", note: "Waiting for T2, which fixes the broken main" });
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
    view: () => (looks++ === 0 ? {} : rebased ? { sha: "def456", mergeable: "MERGEABLE" } : { mergeable: "CONFLICTING" }),
    unconflict: async () => { rebased = true; return "def456"; },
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
  const h = await setup({ lifecycles: { bugfix: { checkRetries: 0 }, feature: { checkRetries: 2 } }, lifecycleName: "feature", ci: () => "fail" });
  await h.stage.run(h.task);
  expect(h.calls.reruns).toBe(2);
});

test("the cooldown counts the gate's merges from every lifecycle together", async () => {
  const h = await setup({ lifecycles: { bugfix: { cooldown: 60 }, feature: { cooldown: 60 } }, lifecycleName: "bugfix" });
  await h.stage.run(h.task);
  expect(h.calls.merged).toEqual([PR]);

  const other: Task = { ...h.task, id: "T2", stage: "merge", status: "working", pr: "https://example.test/pr/2", lifecycleName: "feature" };
  await h.store.save(other);
  await h.store.write("T2", "review.json", JSON.stringify([{ verdict: "approve", risk: "low", summary: "ok", findings: [] }]));
  await h.stage.run(other);
  expect(h.calls.merged).toEqual([PR]);
  expect((await h.load("T2")).gate?.reasons).toMatchObject([{ why: "cooldown", minutes: 60 }]);
});

/** Puts a PNG with a sidecar in the task's shots folder, as the engine does at a build's hand-in. */
async function handedShots(h: Awaited<ReturnType<typeof setup>>) {
  const from = await mkdtemp(join(tmpdir(), "orbit-png-"));
  dirs.push(from);
  await Bun.write(join(from, "a.png"), "png");
  await Bun.write(join(from, "a.png.json"), JSON.stringify({ name: "thread folded", size: "130x36" }));
  saveShots(join(h.store.dir("T1"), "shots"), [join(from, "a.png")]);
}

test("the PR opens with a Screenshots section linking the shots on orbit/shots, and no image reaches the task branch or main", async () => {
  const h = await setup();
  await handedShots(h);
  await h.store.save({ ...h.task, pr: undefined, prBase: undefined });
  await h.stage.run((await h.load()));
  const sha = (await $`git ls-remote origin refs/heads/orbit/shots`.cwd(h.repo).text()).split("\t")[0];
  expect(sha).toMatch(/^[0-9a-f]{40}$/);
  expect(h.calls.bodies[0]).toContain(`## Screenshots\n\n![thread folded · 130x36](https://github.com/o/r/blob/${sha}/T1/a.png?raw=true)`);
  expect((await $`git ls-tree -r --name-only ${sha}`.cwd(h.repo).text()).trim()).toBe("T1/a.png");
  expect((await $`git ls-tree -r --name-only orbit/t1`.cwd(h.repo).text()).trim()).toBe("README.md\na.txt");
  expect((await $`git ls-tree -r --name-only main`.cwd(h.repo).text()).trim()).toBe("README.md");
});

const TEMPLATE = "## What\n<!-- say what -->\n\n## Screenshots\n\n# Checks\n- [ ] Tested\n";
const FILLED_IN = "## What\nAdds a.\n\n## Screenshots\nSee below.\n\n# Checks\n- [x] Tested";

/** Opens T1's PR, with a template in the worktree and what the worker handed in. Returns its body and why a template went unused. */
async function openedBody(o: { template?: string; at?: string; filled?: string; shots?: boolean; after?: boolean }) {
  const h = await setup();
  if (o.template !== undefined) await Bun.write(join(h.repo, o.at ?? ".github/pull_request_template.md"), o.template);
  await h.store.write("T1", "spec.md", "THE SPEC");
  if (o.shots) await handedShots(h);
  if (o.after) await h.store.save({ ...h.task, id: "T9", status: "done", pr: "https://example.test/pr/9" });
  await takePrDescription(h.store, h.task, { prDescription: o.filled });
  await h.store.save({ ...h.task, pr: undefined, prBase: undefined, ...(o.after ? { after: ["T9"] } : {}) });
  initLog(h.repo, {});
  try { await h.stage.run(await h.load()); } finally { stopLog(); }
  const logged = (await Bun.file(join(h.repo, ".orbit/state/log.jsonl")).text()).split("\n").filter((l) => l.includes("pr_template_unused"));
  expect(h.calls.opened).toBe(1);
  return { body: h.calls.bodies[0]!, logged };
}
const shotSections = (body: string) => body.split("\n").filter((l) => l.startsWith("## Screenshots")).length;

test("with a template, the PR opens with the filled one, then what it builds on and the review in its first section, and no spec", async () => {
  for (const at of ["PULL_REQUEST_TEMPLATE.md", "docs/pull_request_template.txt", ".github/Pull_Request_Template.md"]) {
    const { body, logged } = await openedBody({ template: "## What\n", at, filled: "## What\nAdds a.", after: true });
    expect(body).toMatch(/^## What\nAdds a\.\n\nBuilds on T9 \(https:[^)]+\/pr\/9\)\.\n\n### Review\n\n- [^\n]+ok$/);
    expect(logged).toEqual([]);
  }
});

test("the shots go in the template's own Screenshots section, or last when it has none", async () => {
  const own = (await openedBody({ template: TEMPLATE, filled: FILLED_IN, shots: true })).body;
  expect(own).toMatch(/^## What\nAdds a\.\n\n### Review\n\n- [^\n]+ok\n\n## Screenshots\n\n!\[thread folded[^\n]+\n\n# Checks\n- \[x\] Tested$/);
  expect(shotSections(own)).toBe(1);
  const last = (await openedBody({ template: "## What\n", filled: "## What\nAdds a.", shots: true })).body;
  expect(last).toMatch(/^## What\nAdds a\.\n\n### Review\n\n[^\n]+\n\n## Screenshots\n\n!\[thread folded[^\n]+$/);
});

test("a template's commented-out Screenshots section stays whole, so the review and the shots show", async () => {
  const hidden = "<!--\n## Screenshots\nAdd if UI changed\n-->";
  const { body } = await openedBody({ template: `## What\n\n${hidden}\n`, filled: `## What\nAdds a.\n\n${hidden}`, shots: true });
  expect(body).toStartWith(`## What\nAdds a.\n\n${hidden}\n\n### Review\n\n`);
  expect(body).toMatch(/ok\n\n## Screenshots\n\n!\[thread folded[^\n]+$/);
});

test("the review goes at the end of the Summary section, under its subsections and before the next heading", async () => {
  const filled = "## Why\nx\n\n## Summary\nAdds a.\n\n### Detail\ny\n\n## Checklist\n- [x] Tested";
  const { body } = await openedBody({ template: "## Summary\n", filled, after: true });
  expect(body).toMatch(/^## Why\nx\n\n## Summary\nAdds a\.\n\n### Detail\ny\n\nBuilds on T9 [^\n]+\n\n### Review\n\n- [^\n]+ok\n\n## Checklist\n- \[x\] Tested$/);
});

test("a review in the template's Screenshots section survives the shots, when the PR opens and when it updates", async () => {
  for (const after of [true, false]) {
    const { body } = await openedBody({ template: "## Screenshots\n", filled: "## Screenshots\nNone.", shots: true, after });
    const builds = after ? "Builds on T9 [^\\n]+\\n\\n" : "";
    const whole = new RegExp(`^## Screenshots\\n\\n!\\[thread folded[^\\n]+\\n\\n${builds}### Review\\n\\n- [^\\n]+ok$`);
    expect(body).toMatch(whole);
    const h = await setup({ prBody: body });
    await handedShots(h);
    await h.stage.run(h.task);
    expect(h.calls.described[0]).toMatch(whole);
  }
});

test("with no template, or a filled one that isn't usable, the PR opens with the spec, and an unusable one is logged", async () => {
  const today = await openedBody({ shots: true });
  expect(today.body).toMatch(/^THE SPEC\n\n## Review\n\n[^\n]+\n\n## Screenshots\n\n!\[/);
  // Each repo's shots have their own commit.
  const same = (body: string) => expect(body.replace(/blob\/\w+/, "")).toBe(today.body.replace(/blob\/\w+/, ""));
  const none = await openedBody({ filled: FILLED_IN, shots: true });
  same(none.body);
  expect([...today.logged, ...none.logged]).toEqual([]);
  for (const [filled, why] of [
    [undefined, "didn't hand in"],
    ["  \n", "is empty"],
    ["## What\nAdds a.\n\n# Checks", "lacks the heading"],
    ["# Checks\n\n## What\nAdds a.\n\n## Screenshots", "is out of order"],
  ] as const) {
    const r = await openedBody({ template: TEMPLATE, filled, shots: true });
    same(r.body);
    expect(r.logged).toHaveLength(1);
    expect(r.logged[0]).toContain(why);
  }
});

test("an updated PR gets its body again, with the shots", async () => {
  const h = await setup();
  await handedShots(h);
  await h.stage.run(h.task);
  expect(h.calls.opened).toBe(0);
  expect(h.calls.described[0]).toContain("## Screenshots\n\n![thread folded · 130x36](https://github.com/o/r/blob/");
});

test("an updated PR replaces only its Screenshots section, so a hand-edited body survives", async () => {
  const edited = "My own summary, edited by hand.\n\n## Notes\nKeep this.\n\n## Screenshots\n\n![old](https://example.com/old.png)\n\n## Test plan\nAlso keep this.";
  const h = await setup({ prBody: edited });
  await handedShots(h);
  await h.stage.run(h.task);
  expect(h.calls.opened).toBe(0);
  const sent = h.calls.described[0]!;
  expect(sent).toStartWith("My own summary, edited by hand.\n\n## Notes\nKeep this.\n\n## Screenshots\n\n![thread folded · 130x36](https://github.com/o/r/blob/");
  expect(sent).toEndWith("\n\n## Test plan\nAlso keep this.");
  expect(sent).not.toContain("old.png");
});

test("an updated PR with no Screenshots section gets one added to the end of its edited body", async () => {
  const h = await setup({ prBody: "Edited by hand." });
  await handedShots(h);
  await h.stage.run(h.task);
  expect(h.calls.described[0]).toStartWith("Edited by hand.\n\n## Screenshots\n\n![thread folded");
});

const REVIEW = (summary: string) => JSON.stringify([{ verdict: "approve", risk: "low", summary, findings: [] }]);
const held: Setup = { merge: { maxRisk: "none" } };

/** T1's PR opened by Orbit, with a forge that keeps the body as GitHub would. rework hands in a new template and verdict. */
async function reworked(o: Setup & { shots?: boolean; template?: boolean } = {}) {
  const h = await setup(o);
  const pr = { body: "" };
  h.forge.open = async (_c, _b, _t, body) => { pr.body = body; return PR; };
  h.forge.body = async () => pr.body;
  h.forge.describe = async (_c, _pr, body) => { h.calls.described.push(body); pr.body = body; return undefined; };
  if (o.template !== false) await Bun.write(join(h.repo, ".github/pull_request_template.md"), "## What\n");
  await h.store.write("T1", "spec.md", "THE SPEC");
  if (o.shots) await handedShots(h);
  await takePrDescription(h.store, h.task, { prDescription: "## What\nAdds a." });
  await h.store.save({ ...h.task, pr: undefined, prBase: undefined });
  await h.stage.run(await h.load());
  const rework = async (text: string) => {
    await takePrDescription(h.store, h.task, { prDescription: `## What\n${text}` });
    await h.store.write("T1", "review.json", REVIEW(`reviewed ${text}`));
    await h.stage.run(await h.load());
  };
  return { ...h, onPr: pr, rework };
}

test("a reworked PR's description is rewritten with the latest template and verdicts, with or without shots, again and again", async () => {
  for (const shots of [false, true]) {
    const h = await reworked({ ...held, shots });
    for (const text of ["Second.", "Third."]) {
      // GitHub can hand back other line endings and trailing space.
      h.onPr.body = h.onPr.body.replace(/\n/g, "  \r\n") + "\r\n";
      await h.rework(text);
      expect(h.onPr.body).toStartWith(`## What\n${text}\n\n### Review\n\n`);
      expect(h.onPr.body).toContain(`reviewed ${text}`);
      expect(h.onPr.body).not.toContain("Adds a.");
      expect(h.onPr.body.includes("## Screenshots")).toBe(shots);
    }
    expect(h.calls.described).toHaveLength(2);
    expect(h.calls.opened).toBe(0);
  }
});

test("Orbit is linked in the AI usage section when the PR opens and each time its description is rewritten", async () => {
  const linked = "## AI usage\nClaude Code through [Orbit](https://github.com/olimorris/orbit). Orbit ran it.";
  const { body } = await openedBody({ template: "## What\n", filled: "## What\nFor Orbit.\n\n## AI usage\nClaude Code through Orbit. Orbit ran it." });
  expect(body).toStartWith("## What\nFor Orbit.\n\n### Review\n\n");
  expect(body).toEndWith(linked);
  const h = await reworked(held);
  for (const text of ["Second", "Third"]) {
    await h.rework(`${text} for Orbit.\n\n## AI usage\nClaude Code through Orbit. Orbit ran it.`);
    expect(h.onPr.body).toStartWith(`## What\n${text} for Orbit.\n\n### Review\n\n`);
    expect(h.onPr.body).toEndWith(linked);
  }
});

test("with no template, the rewrite has the spec and the latest verdicts", async () => {
  const h = await reworked({ ...held, template: false });
  await h.store.write("T1", "spec.md", "THE NEW SPEC");
  await h.rework("Second.");
  expect(h.onPr.body).toStartWith("THE NEW SPEC\n\n## Review\n\n");
  expect(h.onPr.body).toContain("reviewed Second.");
});

test("an edited description, or one with no record, keeps its text and gets only new Screenshots, on every rework", async () => {
  for (const shots of [false, true]) {
    for (const record of [true, false]) {
      const h = await reworked({ ...held, shots });
      if (record) h.onPr.body = h.onPr.body.replace("Adds a.", "Edited by hand.");
      else await rm(join(h.store.dir("T1"), "pr-body.md"));
      const theirs = h.onPr.body.split("\n\n## Screenshots")[0]!;
      for (const text of ["Second.", "Third."]) {
        await h.rework(text);
        expect(h.onPr.body.split("\n\n## Screenshots")[0]).toBe(theirs);
      }
      expect(h.calls.described).toHaveLength(shots ? 2 : 0);
    }
  }
});

test("the rewrite still happens when a reload came during the worker's turn in the rebase that updates the PR", async () => {
  const h = await reworked(held);
  await takePrDescription(h.store, h.task, { prDescription: "## What\nRebased." });
  const joined = { then: "rebaseCheck", merge: { path: "update", verdicts: [], branch: "main" } } as unknown as Joined;
  await h.stage.run(await h.load(), { why: "deliver", joined });
  expect(h.asked).toContain("unconflict T1 main");
  expect(h.onPr.body).toStartWith("## What\nRebased.");
});

test("a merged PR's description isn't changed, with or without shots, and its title never is", async () => {
  for (const shots of [false, true]) {
    let merged = false;
    const h = await reworked({ ...held, shots, view: () => (merged ? { state: "MERGED" } : {}) });
    merged = true;
    await h.rework("Second.");
    expect(h.calls.described).toEqual([]);
    expect(await h.load()).toMatchObject({ status: "done" });
  }
});

test("a description that can't be read or updated is logged, and the PR still goes through the gate", async () => {
  const breaks: ((forge: Forge) => void)[] = [
    (f) => { f.body = async () => undefined; },
    (f) => { f.body = async () => { throw new Error("no network"); }; },
    (f) => { f.describe = async () => "refused"; },
    (f) => { f.describe = async () => { throw new Error("no network"); }; },
  ];
  for (const broken of breaks) {
    const h = await reworked(held);
    broken(h.forge);
    await h.store.save({ ...(await h.load()), status: "working", gate: undefined });
    initLog(h.repo, {});
    try { await h.rework("Second."); } finally { stopLog(); }
    const logged = (await Bun.file(join(h.repo, ".orbit/state/log.jsonl")).text()).split("\n").filter((l) => l.includes("pr_describe_failed"));
    expect(logged).toHaveLength(1);
    expect(await h.load()).toMatchObject({ status: "needs-you", gate: expect.anything() });
    expect(h.asked).not.toContain("block T1");
  }
});

test("when the shots fail to push, the PR still opens and its body lists the names", async () => {
  const h = await setup();
  await handedShots(h);
  await h.store.save({ ...h.task, pr: undefined, prBase: undefined });
  // Origin can't take the push, but the PR opens on the forge's own word.
  await $`git remote set-url --push origin ${"/nonexistent/origin.git"}`.cwd(h.repo).quiet();
  await h.stage.run((await h.load()));
  expect(h.calls.opened).toBe(1);
  expect(h.calls.bodies[0]).toContain("## Screenshots\n\n- thread folded · 130x36");
  expect(h.calls.bodies[0]).not.toContain("![");
});

test("a task with no shots has no Screenshots section", async () => {
  const h = await setup();
  await h.store.save({ ...h.task, pr: undefined, prBase: undefined });
  await h.stage.run((await h.load()));
  expect(h.calls.bodies[0]).not.toContain("Screenshots");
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
  const h = await setup({ ci: () => (broken ? "fail" : "pass"), main: () => (broken ? "fail" : "pass"), view: () => (broken ? {} : { state: "MERGED" }) });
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
  const free = await setup({ lifecycles: { bugfix: { withoutReview: true } }, lifecycleName: "bugfix", dropReview: true });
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
  const rebaseHeld = (h.stage as unknown as { rebaseHeld(c: { moved: Map<string, string> }): Promise<void> }).rebaseHeld.bind(h.stage);
  const moved = new Map([["main", "abc"]]);
  await Promise.all([rebaseHeld({ moved }), rebaseHeld({ moved })]);
  expect(h.asked.filter((a) => a.startsWith("merged T1"))).toHaveLength(1);
  expect(h.notices.filter((n) => n.includes("merged outside Orbit"))).toHaveLength(1);
  expect(await h.load()).toMatchObject({ status: "done" });
});

test("an approval that lands while a held-PR check finishes a merged PR doesn't finish the task twice", async () => {
  const h = await setup({ view: () => ({ state: "MERGED" }) });
  await h.store.save({ ...h.task, status: "needs-you" });
  const inner = h.stage as unknown as { rebaseHeld(c: { moved: Map<string, string> }): Promise<void>; claimed: Set<string> };
  // Wait on the claim itself: a poll can miss a claim that's taken and released between two looks.
  const claim = new Promise<void>((resolve) => {
    const add = inner.claimed.add.bind(inner.claimed);
    inner.claimed.add = (id) => { resolve(); return add(id); };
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
  const kept = gate(), rebase = gate();
  let clean = false;
  const h = await setup({
    merge: { maxRisk: "none" },
    view: () => (clean ? { sha: "def456", mergeable: "MERGEABLE" } : { mergeable: "CONFLICTING" }),
    originKept: async () => { kept.reached.resolve(); await kept.go.promise; return o.kept ?? true; },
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

test("a state check that began before the rebase leaves it alone, so an approval still waits", async () => {
  const h = await conflictingHeld();
  await h.kept.reached.promise;
  // The state check lists T1 while it's held, and GitHub answers once the rebase is under way.
  const asked = Promise.withResolvers<void>(), answer = Promise.withResolvers<void>();
  h.forge.states = async () => { asked.resolve(); await answer.promise; return new Map([[PR, { state: "MERGED" }]]); };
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
    const h = await conflictingHeld({ rebase: () => { throw new Error("conflict markers in a.txt"); } });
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
  const push = async (script: string) => { head = (await sh(h.repo, `${script} && git push -qf origin orbit/t1 && git rev-parse HEAD`)).trim(); };
  await push("true");
  await takeWalkthrough(h.store, h.task, { walkthrough: [{ title: "Add a", why: "It was missing.", refs: ["a.txt:1"] }] });
  const shown = [{ title: "Add a", why: "It was missing.", blocks: [{ path: "a.txt", lines: ["+a"], numbers: [1] }] }];
  await h.stage.run(h.task);
  expect((await h.load()).walkthrough).toEqual(shown);

  // main moves, and the branch is rebased onto it: a new head, the same change.
  const before = head;
  await push(`git checkout -q main && ${save("other", "other.txt")} && git push -q origin main && git checkout -q orbit/t1 && git rebase -q main`);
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
  await takeWalkthrough(h.store, h.task, { walkthrough: [{ title: "Add a", why: "It was missing.", refs: ["a.txt:1"] }] });
  await h.stage.run(h.task);
  expect((await h.load()).status).toBe("needs-you");
  expect((await h.load()).walkthrough).toBeUndefined();
});

const prOf = (n: number) => `https://example.test/pr/${n}`;
const settle = async (f: () => boolean | Promise<boolean>) => { const end = Date.now() + 10_000; while (!(await f())) { if (Date.now() > end) throw new Error("timed out waiting"); await Bun.sleep(5); } };
type Held = { rebaseHeld(c: { merged: Task } | { moved: Map<string, string> }): Promise<void> };

/** A harness whose forge answers for the PRs' states: those in `merged` read MERGED. */
async function watched(merged: number[], o: Setup = {}) {
  const mergedUrls = new Set(merged.map(prOf));
  const h = await setup({ ...o, view: (pr) => (mergedUrls.has(pr) ? { state: "MERGED", mergeable: "UNKNOWN" } : { mergeable: "CONFLICTING" }) });
  const asks: string[][] = [];
  let down = false;
  h.forge.states = async (_c, prs) => {
    asks.push(prs);
    return down ? undefined : new Map(prs.map((pr) => [pr, { state: mergedUrls.has(pr) ? "MERGED" : "OPEN" }]));
  };
  /** A task waiting at merge. T1 is the harness's own. */
  const wait = async (n: number, status: Task["status"] = "needs-you", more: Partial<Task> = {}) => {
    const t: Task = n === 1 ? { ...h.task, status, ...more } : { id: `T${n}`, title: `Task ${n}`, stage: "merge", status, owned: [], pr: prOf(n), prBase: "main", ...more };
    await h.store.save(t);
  };
  /** Runs state checks every 5ms until `f` holds. */
  const check = async (f: () => boolean | Promise<boolean>, allowed = () => true) => {
    const stop = h.stage.watchStates(5, allowed);
    try { await settle(f); } finally { stop(); }
  };
  const done = async (id: string) => (await h.load(id)).status === "done";
  return { ...h, asks, wait, check, done, down: (d: boolean) => { down = d; } };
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
  h.forge.states = async (_c, prs) => { calls++; await answer.promise; return new Map(prs.map((pr) => [pr, { state: "OPEN" }])); };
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
  const stops = [none.stage.watchStates(5, () => true), halted.stage.watchStates(5, () => false), draining.stage.watchStates(5, () => true)];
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
    expect(h.asked.filter((a) => a.startsWith("merged") || a.startsWith("unconflict")).map((a) => a.split(" ").slice(0, 2).join(" ")))
      .toEqual(["merged T2", "merged T3", "unconflict T1"]);
  });
}

test("a state check, a base check and your approval that overlap finish a merged PR once", async () => {
  const h = await watched([1]);
  await h.wait(1);
  const stale = await h.load();
  const stop = h.stage.watchStates(5, () => true);
  await Promise.all([(h.stage as unknown as Held).rebaseHeld({ merged: { ...h.task, id: "T9" } }), h.stage.run(stale, { why: "approved" })]);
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
  const h = await watched([1], { tidy: async () => { if (fails-- > 0) throw new Error("disk full"); } });
  await h.wait(1);
  const finishes = () => h.asked.filter((a) => a.startsWith("merged T1")).length;
  await h.check(async () => finishes() === 2 && (await h.done("T1")));
  expect(h.asked).toContain("block T1");
});

test("a merged PR whose cleanup keeps failing stops being tried by the state check, and your retry finishes it", async () => {
  let broken = true;
  const h = await watched([1], { tidy: async () => { if (broken) throw new Error("disk full"); } });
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
const shownChecks = (shown: Task[]) => shown.map((t) => (t.prChecks ? `${t.prChecks.passed}/${t.prChecks.total}${t.prChecks.failed ? " failed" : ""}` : "none")).filter((c, i, all) => c !== all[i - 1]);

test("each reading while the gate waits for checks reaches the screen, and is saved", async () => {
  // The update before the gate reads the PR too, so the first answer comes more than once.
  const views = [ci("pending", "pending"), ci("pending", "pending"), ci("pending", "pending"), ci("pass", "pending"), ci("pass", "pass")];
  let n = 0;
  const h = await setup({ merge: { required: ["c0", "c1"] }, checkWait: { total: 1000, every: 1 }, view: () => ({ checks: views[Math.min(n++, views.length - 1)]! }) });
  await h.stage.run(h.task, { why: "deliver" });
  expect(await h.load()).toMatchObject({ status: "done", prChecks: { passed: 2, failed: 0, total: 2 } });
  expect(shownChecks(h.shown)).toEqual(["none", "0/2", "1/2", "2/2"]);
});

test("a reading that can't be saved or shown changes nothing about the merge", async () => {
  const h = await setup();
  h.store.patchPrChecks = () => { throw new Error("disk full"); };
  await h.stage.run(h.task);
  expect(await h.load()).toMatchObject({ status: "done" });
  expect(h.calls.merged).toEqual([PR]);
});

test("waiting PRs' checks come from the one state request, and a PR merged with unread checks is still finished", async () => {
  const h = await watched([]);
  await h.wait(1);
  await h.wait(2, "blocked");
  await h.wait(3);
  const answers: Record<number, PrState> = { 1: { state: "OPEN", sha: "a", checks: ci("pass", "fail", "pending") }, 2: { state: "OPEN", sha: "b", checks: ci("pass", "pending") }, 3: { state: "MERGED", sha: "c" } };
  let views = 0, asks = 0;
  const view = h.forge.view;
  h.forge.view = async (c, pr) => { views++; return pr === prOf(3) ? { state: "MERGED", sha: "c", base: "main", checks: [] } : view(c, pr); };
  h.forge.states = async (_c, prs) => { asks++; return new Map(prs.map((pr) => [pr, answers[[1, 2, 3].find((n) => prOf(n) === pr)!]!])); };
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
  h.forge.states = async () => { asks++; return answer && new Map([[PR, answer]]); };
  const again = () => { const from = asks; return h.check(() => asks >= from + 2); };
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
    let caughtUp = false, fresh = "";
    const h = await setup({ merge: { maxRisk: "none" }, view: () => ({ sha: caughtUp ? fresh : old, checks: caughtUp ? ci("pending") : ci("fail") }) });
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
    h.forge.states = async () => { asks++; return new Map([[PR, { state: "OPEN", ...(caughtUp ? { sha: fresh, checks: ci("pass") } : { sha: old, checks: ci("fail") }) }]]); };
    const until = async (f: () => boolean | Promise<boolean>) => { const stop = h.stage.watchStates(5, () => true); try { await settle(f); } finally { stop(); } };
    await until(() => asks >= 2);
    expect((await h.load()).prChecks).toBeUndefined();
    caughtUp = true;
    await until(async () => !!(await h.load()).prChecks);
    expect((await h.load()).prChecks).toEqual({ passed: 1, failed: 0, total: 1 });
  });
}
