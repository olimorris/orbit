// A usage limit through the engine: what's remembered, when a review goes to the fallback, and how a task waits and retries by itself. A worker's turn in a rebase is in merge-rebase.test.ts.
import { afterAll, afterEach, expect, setDefaultTimeout, test } from "bun:test";
import { $ } from "bun";
import { mkdtemp } from "node:fs/promises";
import { readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { UsageLimitError } from "../src/acp/limits.ts";
import type { AgentKind, Image } from "../src/acp/session.ts";
import type { AgentRef, Workflow } from "../src/config/workflow.ts";
import { defaultWorkflow } from "../src/config/workflow.ts";
import { halt, lift } from "../src/halt/state.ts";
import { serveMcp } from "../src/mcp/server.ts";
import type { Forge } from "../src/merge/forge.ts";
import { Engine, type Card, type StageSessionOptions, type StartAgent } from "../src/tasks/engine.ts";
import { limitedNote, runIsIdle } from "../src/tasks/moves.ts";
import { TaskStore, refName, reviewerKey, type Task } from "../src/tasks/store.ts";
import { skipOriginCheck } from "./fixtures/origin.ts";
import { withStages } from "./fixtures/lifecycle.ts";
import { callTool, ownedFrom, specMarkdown, verdictArgs } from "./fixtures/stage.ts";
import { quickGit } from "./repo.ts";

setDefaultTimeout(30_000);
skipOriginCheck();
quickGit();
const until = async (f: () => unknown, ms = 20_000) => { const end = Date.now() + ms; while (!f() && Date.now() < end) await Bun.sleep(10); expect(f()).toBeTruthy(); };
const offline = async (): Promise<never> => { throw new Error("offline"); };
const forge: Forge = { open: offline, view: offline, required: offline, merge: offline, close: offline };

const open: { stop(): void }[] = [], engines: Engine[] = [];
afterEach(() => { for (const e of engines.splice(0)) e.closeAll(); });
afterAll(() => { for (const s of open) s.stop(); });

const AGY: AgentRef = { agent: "antigravity" }, OPUS: AgentRef = { agent: "claude", model: "opus" }, CODEX: AgentRef = { agent: "codex" };
const resetsIn = (s: number) => `Individual quota reached. Resets in ${s}s.`;
const NO_TIME = "Quota exceeded. Check your plan and billing details.";
const LONG = "Individual quota reached. Resets in 3h.";

/** limits: what each agent and model says instead of reviewing, while it's set. A list gives one message a try, then the agent works. */
type World = { limits: Record<string, string | string[] | undefined>; verdicts: ("approve" | "changes")[]; reviews: { seat: string; ran: string; prompt: string; at: number; session: number }[]; built: string[]; work: Work };
const world = (limits: World["limits"] = {}, verdicts: World["verdicts"] = []): World => ({ limits, verdicts, reviews: [], built: [], work: { turns: [], hits: {} } });

/** The spec agent's and workers' turns. hits: what each says instead of working, by what it runs, one message a try. does: a worker's turn, in place of its own. */
type Work = {
  turns: { role: string; task: string; ran: string; prompt: string; images: number; at: number; session: number }[];
  hits: Record<string, string[] | undefined>;
  does?: (o: StageSessionOptions, prompt: string) => Promise<unknown>;
};

let sessions = 0;
function agents(w: World): StartAgent {
  return async (o: StageSessionOptions) => {
    const session = ++sessions;
    // A session's later prompts don't name the owned paths.
    let owned: string[] | undefined;
    return { images: true, async prompt(text: string, images?: Image[]) {
      owned ??= ownedFrom(text);
      if (o.role !== "review") {
        const ran = refName({ agent: o.agent as AgentKind, model: o.model });
        w.work.turns.push({ role: o.role!, task: o.task!, ran, prompt: text, images: images?.length ?? 0, at: Date.now(), session });
        const limit = w.work.hits[ran]?.shift();
        // What it had done by then stays uncommitted.
        if (limit && o.role === "implement") await $`echo half > ${o.task + ".txt"}`.cwd(o.cwd);
        if (limit) throw new UsageLimitError(o.agent!, limit);
        if (o.role === "implement" && w.work.does) { w.built.push(o.task!); return void (await w.work.does(o, text)); }
      }
      if (o.role === "spec") return void (await callTool(o, "submit_spec", { markdown: specMarkdown(owned!, "SPEC DRAFT") }));
      if (o.role === "implement") {
        w.built.push(o.task!);
        await $`echo x >> ${o.task + ".txt"}`.cwd(o.cwd);
        return void (await callTool(o, "submit_build", { summary: "Done." }));
      }
      const ran = refName({ agent: o.agent as AgentKind, model: o.model });
      w.reviews.push({ seat: o.meta!.label, ran, prompt: text, at: Date.now(), session });
      const said = w.limits[ran], limit = Array.isArray(said) ? said.shift() : said;
      if (limit) throw new UsageLimitError(o.agent!, limit);
      await callTool(o, "submit_verdict", verdictArgs(w.verdicts.shift()));
    }, async cancel() {}, close() {} };
  };
}

async function tempRepo() {
  const dir = await mkdtemp(join(tmpdir(), "orbit-"));
  await $`git init -q -b main && git config user.email t@t && git config user.name t && echo hi > README.md && git add . && git commit -qm init`.cwd(dir);
  return dir;
}

function engineOn(repo: string, w: World, review: { reviewers: AgentRef[]; reviewFallback?: AgentRef }, o: { gap?: number; workers?: number; flow?: Partial<Workflow> } = {}) {
  const tasks = new Map<string, Task>(), thread: string[] = [], cards: Card[] = [], answered: string[] = [], woke: string[] = [];
  let idle = 0;
  const store = new TaskStore(repo);
  const workflow: Workflow = withStages({ ...defaultWorkflow, spec: { ...defaultWorkflow.spec, advance: "auto" }, done: { checks: [], criteria: [], docs: [] }, implement: { agent: "claude", model: "sonnet" }, ...review, ...o.flow });
  const engine = new Engine(repo, workflow, store, agents(w), {
    task: (t) => tasks.set(t.id, structuredClone(t)), card: (c) => cards.push(c), feed: () => {}, notice: () => {}, thread: (id, text) => thread.push(`${id}: ${text}`),
    answered: (id, text) => answered.push(`${id}: ${text}`), update: (text, wake) => { if (wake) woke.push(text); }, idle: () => { idle++; },
  }, { worker: "You are a worker", reviewer: "You are a reviewer", spec: "You are a spec agent" }, { workers: o.workers ?? 3, limitGap: o.gap ?? 0 }, forge);
  engine.skillRules = () => []; engine.modelRules = () => []; engine.pluginRules = () => [];
  engines.push(engine);
  const server = serveMcp(engine, store);
  open.push(server);
  const make = (id = "T1", more: { owned?: string[]; after?: string[] } = {}) => engine.createTask({ title: `Add ${id}`, brief: "Make it", owned: [`${id}.txt`], ...more });
  /** The task's first state from now that waits for a limit, past `after` when given. */
  const waits = (id = "T1", after = 0) => engine.moves.next(id, (t) => !!t.limited && t.limited.until > after);
  /** With no origin, a task that passes review ends as done. */
  const done = (id = "T1") => engine.moves.next(id, (t) => t.status === "done");
  const verdicts = async (id = "T1") => JSON.parse((await store.read(id, "review.json")) ?? "[]").map((v: { reviewer: string; verdict: string }) => `${v.reviewer} ${v.verdict}`);
  return { engine, store, url: server.url, tasks, thread, cards, answered, woke, idle: () => idle, make, waits, done, verdicts };
}
const ran = (w: World) => w.reviews.map((r) => r.ran);
const HANDED = "Review by antigravity: usage limit, handed to codex";

test("while a limit stands, every task's review goes straight to the fallback, and the limit is in a plain file", async () => {
  const w = world({ antigravity: LONG }), repo = await tempRepo();
  const h = engineOn(repo, w, { reviewers: [AGY], reviewFallback: CODEX });
  const before = Date.now();
  await h.make(); await h.done();
  const saved = JSON.parse(readFileSync(join(repo, ".orbit/state/limits.json"), "utf8"));
  expect(Object.keys(saved)).toEqual(["antigravity"]);
  expect(Date.parse(saved.antigravity.until) - before).toBeWithin(3 * 3_600_000 - 1, 3 * 3_600_000 + 20_000);
  await h.make("T2"); await h.done("T2");
  expect(ran(w)).toEqual(["antigravity", "codex", "codex"]);
  expect(h.thread.filter((l) => l.includes("usage limit"))).toEqual([`T1: ${HANDED}`, `T2: ${HANDED}`]);
  expect(await h.verdicts("T2")).toEqual(["antigravity approve"]);
  expect(h.tasks.get("T2")).toMatchObject({ reviews: 1 });
});

test("another task's limit moves a reviewer's open session to the fallback at its next review", async () => {
  const w = world({}, ["changes"]);
  const h = engineOn(await tempRepo(), w, { reviewers: [AGY], reviewFallback: CODEX });
  const start = h.engine.moves.next("T1", (t) => (t.rounds ?? 0) === 1).then(() => h.store.saveLimit(AGY, Date.now() + 3_600_000));
  await h.make(); await start; await h.done();
  expect(ran(w)).toEqual(["antigravity", "codex"]);
  expect(w.reviews[1]!.prompt).toStartWith("# Task T1");
});

test("after the reset, a task that was on the fallback goes back to its reviewer in a new session with the full prompt", async () => {
  const w = world({ antigravity: [LONG] }, ["changes"]);
  const h = engineOn(await tempRepo(), w, { reviewers: [AGY], reviewFallback: CODEX });
  // The reset passes while the worker fixes what the fallback found.
  const reset = h.engine.moves.next("T1", (t) => (t.rounds ?? 0) === 1).then(() => h.store.saveLimit(AGY, Date.now() - 1));
  await h.make(); await reset; await h.done();
  expect(ran(w)).toEqual(["antigravity", "codex", "antigravity"]);
  expect(w.reviews[2]!.prompt).toStartWith("# Task T1");
  expect(new Set(w.reviews.map((r) => r.session)).size).toBe(3);
  await h.make("T2"); await h.done("T2");
  expect(ran(w).at(-1)).toBe("antigravity");
});

test("a fallback for a limit with no time keeps the task's later reviews", async () => {
  const w = world({ antigravity: [NO_TIME] }, ["changes"]);
  const h = engineOn(await tempRepo(), w, { reviewers: [AGY], reviewFallback: CODEX });
  await h.make(); await h.done();
  expect(ran(w)).toEqual(["antigravity", "codex", "codex"]);
  expect(h.store.limits()).toEqual({});
});

test("with no fallback the task waits, holds no worker, wakes nobody, and runs its review again by itself", async () => {
  const w = world({ antigravity: [resetsIn(3)] });
  const h = engineOn(await tempRepo(), w, { reviewers: [AGY] }, { workers: 1 });
  await h.make();
  const waiting = await h.waits();
  const note = limitedNote(waiting.limited!);
  expect(note).toMatch(/^Antigravity is out of quota until (\w+ \d+ \w+ )?\d\d:\d\d$/);
  expect(waiting).toMatchObject({ stage: "review", status: "queued", step: "review", note });
  expect(h.thread).toContain(`T1: ${note}`);
  expect(h.cards.at(-1)).toMatchObject({ taskId: "T1", actions: ["retry", "drop"], waits: true, summary: expect.stringContaining(note) });
  expect(JSON.stringify([h.cards, h.thread])).not.toContain("quota reached");
  expect((await callTool({ mcp: [{ name: "orbit", url: h.url }] } as StageSessionOptions, "list_tasks", {})).text).toContain(`review, queued - ${note}`);
  expect(runIsIdle(await h.store.list())).toBe(false);
  // The only worker is free for another task.
  await h.make("T2");
  await until(() => w.built.includes("T2"));
  const end = await h.done();
  expect(w.reviews.filter((r) => r.session && r.prompt.startsWith("# Task T1"))).toHaveLength(2);
  expect(w.reviews.find((r) => r.prompt.startsWith("# Task T1") && r !== w.reviews[0])!.at).toBeGreaterThanOrEqual(waiting.limited!.until);
  expect(end).toMatchObject({ reviews: 1 });
  expect([end.rounds ?? 0, end.sentBack ?? 0, end.limited]).toEqual([0, 0, undefined]);
  expect(h.answered.filter((l) => l.startsWith("T1"))).toEqual(["T1: Orbit is trying the review again"]);
  expect(h.woke).toEqual([]);
});

for (const [first, agy, codex] of [["Antigravity", resetsIn(1), LONG], ["Codex", LONG, resetsIn(1)], ["Codex", NO_TIME, resetsIn(1)], ["Antigravity", resetsIn(1), NO_TIME]] as const) {
  test(`with both limited (${agy} / ${codex}), the task waits for ${first}`, async () => {
    const w = world({ antigravity: [agy], codex: [codex] });
    const h = engineOn(await tempRepo(), w, { reviewers: [AGY], reviewFallback: CODEX });
    await h.make();
    expect((await h.waits()).note).toStartWith(`${first} is out of quota until `);
    expect((await h.done()).reviews).toBe(1);
    expect(await h.verdicts()).toEqual(["antigravity approve"]);
    expect(ran(w).slice(0, 3)).toEqual(["antigravity", "codex", first === "Codex" ? "codex" : "antigravity"]);
  });
}

test("a fallback that's also a reviewer runs in its own session, and both verdicts are saved", async () => {
  const w = world({ antigravity: LONG });
  const h = engineOn(await tempRepo(), w, { reviewers: [AGY, OPUS], reviewFallback: OPUS });
  await h.make(); await h.done();
  expect((await h.verdicts()).sort()).toEqual(["antigravity approve", "claude/opus approve"]);
  const opus = w.reviews.filter((r) => r.ran === "claude/opus");
  expect(opus.map((r) => r.seat).sort()).toEqual(["antigravity", "claude/opus"]);
  expect(new Set(opus.map((r) => r.session)).size).toBe(2);
});

test("with that fallback limited too, the task waits for the first that lets both reviewers judge", async () => {
  const w = world({ antigravity: LONG, "claude/opus": resetsIn(2) });
  const h = engineOn(await tempRepo(), w, { reviewers: [AGY, OPUS], reviewFallback: OPUS });
  await h.make();
  expect((await h.waits()).note).toStartWith("Claude is out of quota until ");
  w.limits["claude/opus"] = undefined;
  await h.done();
  expect((await h.verdicts()).sort()).toEqual(["antigravity approve", "claude/opus approve"]);
});

test("still limited when the time comes: the new time replaces the old, and no count changes", async () => {
  const w = world({ antigravity: [resetsIn(1), resetsIn(2)] });
  const h = engineOn(await tempRepo(), w, { reviewers: [AGY] });
  await h.make();
  const first = (await h.waits()).limited!.until;
  const second = await h.waits("T1", first);
  expect(h.store.limits().antigravity).toBe(second.limited!.until);
  expect(second).toMatchObject({ status: "queued" });
  expect([second.reviews ?? 0, second.rounds ?? 0, second.sentBack ?? 0]).toEqual([0, 0, 0]);
  expect((await h.done()).reviews).toBe(1);
  expect(ran(w)).toHaveLength(3);
});

test("tries are at least a minute apart, even when the message says now", async () => {
  const w = world({ antigravity: resetsIn(1) });
  const h = engineOn(await tempRepo(), w, { reviewers: [AGY] }, { gap: 60_000 });
  await h.make();
  const t = await h.waits();
  expect(t.limited!.until - w.reviews[0]!.at).toBeGreaterThanOrEqual(60_000);
});

for (const fallback of [true, false]) test(`still limited, now with no time: the task ${fallback ? "goes to the fallback once that's free" : "blocks"}`, async () => {
  const w = world({ antigravity: [resetsIn(1), NO_TIME], codex: [LONG] });
  const h = engineOn(await tempRepo(), w, { reviewers: [AGY], ...(fallback ? { reviewFallback: CODEX } : {}) });
  await h.make(); await h.waits();
  if (fallback) {
    h.store.saveLimit(CODEX, Date.now() - 1);
    await h.done();
    expect(ran(w)).toEqual(["antigravity", "codex", "antigravity", "codex"]);
  } else expect((await h.engine.moves.next("T1", (t) => t.status === "blocked")).note).toBe(`Antigravity usage limit: ${NO_TIME}`);
});

test("a limit doesn't use up the reviewer's second try", async () => {
  const w = world({ antigravity: [resetsIn(1)] });
  const h = engineOn(await tempRepo(), w, { reviewers: [AGY] });
  const base = agents(w);
  let failed = false;
  // The first try after the wait fails for a reason of its own.
  (h.engine as unknown as { startAgent: StartAgent }).startAgent = async (o) => { const s = await base(o); return { ...s, async prompt(text: string) { if (o.role === "review" && w.reviews.length === 1 && !failed) { failed = true; throw new Error("boom"); } return s.prompt(text); } }; };
  await h.make(); await h.done();
  expect(failed).toBe(true);
});

test("a restart keeps the limit, the wait, its note and its card, and a time that passed meanwhile retries at once", async () => {
  const repo = await tempRepo(), w = world({ antigravity: [LONG] });
  const old = engineOn(repo, w, { reviewers: [AGY] });
  await old.make();
  const { note } = await old.waits();
  await until(() => old.cards.length === 1);
  old.engine.closeAll();
  const next = engineOn(repo, w, { reviewers: [AGY] });
  await next.engine.resume();
  expect(next.cards).toMatchObject([{ taskId: "T1", waits: true, restored: true, actions: ["retry", "drop"], summary: expect.stringContaining(note!) }]);
  expect(await next.store.load("T1")).toMatchObject({ status: "queued", note });
  expect(ran(w)).toHaveLength(1);
  next.engine.closeAll();
  // The time passes while Orbit is closed.
  const task = (await next.store.load("T1"))!;
  await next.store.save({ ...task, limited: { ...task.limited!, until: Date.now() - 1 } });
  next.store.saveLimit(AGY, Date.now() - 1);
  const last = engineOn(repo, w, { reviewers: [AGY] });
  await last.engine.resume(); await last.done();
  expect(ran(w)).toEqual(["antigravity", "antigravity"]);
});

test("a reload keeps the wait, and it retries by itself in the new Orbit only", async () => {
  const repo = await tempRepo(), w = world({ antigravity: [resetsIn(2)] });
  const old = engineOn(repo, w, { reviewers: [AGY] });
  await old.make(); await old.waits();
  await old.engine.handOver(); await old.engine.park();
  const next = engineOn(repo, w, { reviewers: [AGY] });
  await next.engine.resume([]);
  expect(next.cards).toHaveLength(1);
  await next.done();
  expect(ran(w)).toHaveLength(2);
});

test("your retry tries the reviewer at once, though its limit is still on record, and ends the limit when it works", async () => {
  const w = world({ antigravity: [LONG, LONG] });
  const h = engineOn(await tempRepo(), w, { reviewers: [AGY] });
  await h.make();
  const first = (await h.waits()).limited!.until;
  await until(() => h.cards.length === 1);
  await h.engine.decide(h.cards.at(-1)!.id, "approve");
  await h.waits("T1", first);
  expect(ran(w)).toHaveLength(2);
  await until(() => h.cards.length === 2);
  await h.engine.decide(h.cards.at(-1)!.id, "approve");
  await h.done();
  expect(ran(w)).toHaveLength(3);
  expect(h.store.limits().antigravity).toBeLessThanOrEqual(Date.now());
});

test("changing the reviewer's model starts the review at once, unless the new one is limited too", async () => {
  const w = world({ antigravity: LONG });
  const h = engineOn(await tempRepo(), w, { reviewers: [AGY] });
  h.store.saveLimit({ agent: "claude", model: "haiku" }, Date.now() + 3_600_000);
  await h.make(); await h.waits();
  const key = reviewerKey("review", "antigravity");
  await h.engine.changeModel("T1", key, { agent: "claude", model: "haiku" });
  expect(await h.store.load("T1")).toMatchObject({ status: "queued", note: expect.stringContaining("Claude is out of quota until ") });
  expect(ran(w)).toEqual(["antigravity"]);
  await h.engine.changeModel("T1", key, { agent: "claude", model: "opus" });
  await h.done();
  expect(ran(w)).toEqual(["antigravity", "claude/opus"]);
  expect(h.answered).toEqual(["T1: Orbit is trying the review again"]);
});

test("a dropped task isn't retried", async () => {
  const w = world({ antigravity: resetsIn(1) });
  const h = engineOn(await tempRepo(), w, { reviewers: [AGY] });
  await h.make();
  const { limited } = await h.waits();
  await until(() => h.cards.length === 1);
  await h.engine.decide(h.cards.at(-1)!.id, "reject");
  await Bun.sleep(Math.max(0, limited!.until - Date.now()) + 300);
  expect(await h.store.load("T1")).toMatchObject({ status: "dropped" });
  expect(ran(w)).toHaveLength(1);
});

for (const passed of [true, false]) test(`under a halt nothing starts, and after it the task ${passed ? "starts at once, as its time has passed" : "waits on with its reason back"}`, async () => {
  const w = world({ antigravity: [passed ? resetsIn(1) : LONG] }), repo = await tempRepo();
  const h = engineOn(repo, w, { reviewers: [AGY] });
  await h.make();
  const { limited, note } = await h.waits();
  halt(repo); h.engine.halt();
  if (passed) await Bun.sleep(Math.max(0, limited!.until - Date.now()) + 300);
  await h.engine.pump();
  expect(await h.store.load("T1")).toMatchObject({ status: "queued", note: expect.stringContaining("orbit halt is on") });
  expect(ran(w)).toHaveLength(1);
  lift(repo); await h.engine.lifted();
  if (passed) await h.done();
  else expect(await h.store.load("T1")).toMatchObject({ status: "queued", note });
  expect(ran(w)).toHaveLength(passed ? 2 : 1);
});

const SOON = resetsIn(1), WORKER = "claude/sonnet", SPEC = refName(defaultWorkflow.spec as AgentRef);
const byWorker = (w: World, id = "T1") => w.work.turns.filter((t) => t.role === "implement" && t.task === id);
const bySpec = (w: World, id = "T1") => w.work.turns.filter((t) => t.role === "spec" && t.task === id);
const counts = (t: Task) => [t.rounds ?? 0, t.sentBack ?? 0, t.reviews ?? 0];
const PICKED_UP = "Its work is in this worktree, so carry on from it.";
const oneReviewer = { reviewers: [CODEX] };
/** Closes this Orbit and starts another on the same repo, as a restart does. */
async function restart(h: ReturnType<typeof engineOn>, repo: string, w: World, o: Parameters<typeof engineOn>[3] = {}) {
  h.engine.closeAll();
  const next = engineOn(repo, w, oneReviewer, o);
  await next.engine.resume();
  return next;
}

test("a worker's first build waits, holds no worker or paths, wakes nobody, and carries on from its edits by itself", async () => {
  const w = world(), repo = await tempRepo();
  w.work.hits[WORKER] = [resetsIn(4)];
  const h = engineOn(repo, w, oneReviewer, { workers: 1 });
  await h.make();
  const waiting = await h.waits();
  const note = limitedNote(waiting.limited!);
  expect(waiting).toMatchObject({ stage: "build", step: "build", status: "queued", note, limited: { agent: "claude" } });
  expect(h.store.limits()).toEqual({ [WORKER]: waiting.limited!.until });
  expect(await Bun.file(join(waiting.worktree!, "T1.txt")).text()).toBe("half\n");
  await until(() => h.cards.length === 1);
  expect(h.cards[0]).toMatchObject({ stage: "build", waits: true, actions: ["retry", "drop"], summary: expect.stringContaining(`${note}.\n\nOrbit then tries the build again`) });
  expect(runIsIdle(await h.store.list())).toBe(false);
  // Another task on the only worker, with the same path and an agent that isn't limited.
  h.engine.moves.next("T2", (t) => t.stage === "spec").then(() => h.store.patchModels("T2", (m) => { (m.picks ??= {}).build = OPUS; }));
  await h.make("T2", { owned: ["T1.txt", "T2.txt"] });
  await until(() => w.built.includes("T2"));
  expect(byWorker(w)).toHaveLength(1);
  const end = await h.done();
  const [first, again] = byWorker(w);
  expect(byWorker(w)).toHaveLength(2);
  expect(again!.at).toBeGreaterThanOrEqual(waiting.limited!.until);
  expect(again!.session).not.toBe(first!.session);
  expect(again!.prompt).toContain(PICKED_UP);
  expect(again!.prompt).toContain("# Task T1");
  expect(first!.prompt).not.toContain(PICKED_UP);
  expect(counts(end)).toEqual([0, 0, 1]);
  expect((await $`git show ${end.branch!}:T1.txt`.cwd(repo).text())).toBe("half\nx\n");
  expect(h.answered.filter((l) => l.startsWith("T1"))).toEqual(["T1: Orbit is trying the build again"]);
  expect(h.woke).toEqual([]);
});

for (const restarts of [false, true]) {
  const after = restarts ? ", also after a restart" : "";
  test(`a fix round for failed checks goes to the worker again with the same findings${after}`, async () => {
    const w = world(), repo = await tempRepo();
    const o = { flow: { done: { checks: ["! grep -q bad T1.txt"], criteria: [], docs: [] } } };
    w.work.does = async (a, text) => {
      if (byWorker(w).length === 1) { await $`echo bad > T1.txt`.cwd(a.cwd); w.work.hits[WORKER] = [SOON]; }
      else await $`echo good > T1.txt`.cwd(a.cwd);
      await callTool(a, "submit_build", { summary: text.slice(0, 5) });
    };
    let h = engineOn(repo, w, oneReviewer, o);
    await h.make();
    expect(counts(await h.waits())).toEqual([1, 0, 0]);
    if (restarts) h = await restart(h, repo, w, o);
    const end = await h.done();
    const turns = byWorker(w);
    expect(turns).toHaveLength(3);
    for (const t of turns.slice(1)) expect(t.prompt).toContain("Orbit's checks failed. Fix these.");
    expect(turns[2]!.prompt.slice(turns[2]!.prompt.indexOf("Orbit's checks failed"))).toBe(turns[1]!.prompt.slice(turns[1]!.prompt.indexOf("Orbit's checks failed")));
    expect(turns[2]!.prompt).toContain(PICKED_UP);
    expect(counts(end)).toEqual([1, 0, 1]);
  });

  test(`a fix round for a review goes to the worker, not back to review${after}`, async () => {
    const w = world({}, ["changes"]), repo = await tempRepo();
    let h = engineOn(repo, w, oneReviewer);
    h.engine.moves.next("T1", (t) => t.stage === "review").then(() => { w.work.hits[WORKER] = [SOON]; });
    await h.make();
    expect(await h.waits()).toMatchObject({ stage: "build", step: "review", status: "queued", rounds: 1, reviews: 1 });
    if (restarts) h = await restart(h, repo, w);
    const end = await h.done();
    expect(byWorker(w)).toHaveLength(3);
    expect(byWorker(w)[2]!.prompt).toContain("The reviewers asked for changes.");
    expect(byWorker(w)[2]!.prompt).toContain("src/a.ts:1 fix it");
    expect(w.reviews).toHaveLength(2);
    expect(w.reviews[1]!.at).toBeGreaterThanOrEqual(byWorker(w)[2]!.at);
    expect(counts(end)).toEqual([1, 0, 2]);
  });

  test(`a send-back's note reaches the worker again${after}`, async () => {
    const w = world(), repo = await tempRepo();
    w.work.does = async (a) => {
      if (byWorker(w).length === 1) return callTool(a, "report_blocked", { reason: "Which colour?" });
      await $`echo x >> T1.txt`.cwd(a.cwd);
      return callTool(a, "submit_build", { summary: "Done." });
    };
    let h = engineOn(repo, w, oneReviewer);
    await h.make();
    await h.engine.moves.next("T1", (t) => t.status === "blocked");
    w.work.hits[WORKER] = [SOON];
    await h.engine.sendBack("T1", "Make it blue.");
    expect(counts(await h.waits())).toEqual([0, 1, 0]);
    if (restarts) h = await restart(h, repo, w);
    const end = await h.done();
    expect(byWorker(w).map((t) => t.prompt.includes("## From the orchestrator\nMake it blue."))).toEqual([false, true, true]);
    expect(counts(end)).toEqual([0, 1, 1]);
  });

  for (const who of ["you", "the orchestrator"]) test(`a spec being revised for ${who} is revised with the same words${after}`, async () => {
    const w = world(), repo = await tempRepo();
    const o = { flow: { spec: { ...defaultWorkflow.spec, advance: who === "you" ? "approve" as const : "delegate" as const } } };
    let h = engineOn(repo, w, oneReviewer, o);
    await h.make();
    await until(() => h.cards.length === 1);
    w.work.hits[SPEC] = [SOON];
    const image: Image = { data: "aGk=", mimeType: "image/png" };
    const waits = h.waits();
    if (who === "you") await h.engine.replySpec("T1", "Use tabs.", [image]);
    else await until(async () => h.engine.reviseSpec("T1", "Use tabs.", "The user likes tabs.").then(() => true, () => false));
    expect(await waits).toMatchObject({ stage: "spec", status: "queued" });
    if (restarts) h = await restart(h, repo, w, o);
    await until(() => bySpec(w).length === 3);
    const last = bySpec(w)[2]!;
    expect(last.prompt).toContain(`${who === "you" ? "The user replied" : "The orchestrator wrote this note about the spec, not the user"}:\n\nUse tabs.`);
    expect(last.images).toBe(who === "you" ? 1 : 0);
    await until(() => h.cards.filter((c) => c.title.includes("approve the")).length === (restarts ? 1 : 2));
  });
}

test("a spec agent waits at spec, then drafts again with no free worker and its after task unfinished", async () => {
  const w = world(), repo = await tempRepo();
  let free = () => {};
  const busy = new Promise<void>((r) => { free = r; });
  w.work.does = async (a) => { if (a.task === "T1") await busy; await $`echo x >> ${a.task + ".txt"}`.cwd(a.cwd); await callTool(a, "submit_build", { summary: "Done." }); };
  const h = engineOn(repo, w, oneReviewer, { workers: 1 });
  await h.make();
  await until(() => w.built.includes("T1"));
  w.work.hits[SPEC] = [SOON];
  await h.make("T2", { after: ["T1"] });
  const t = await h.waits("T2");
  expect(t).toMatchObject({ stage: "spec", status: "queued", note: limitedNote(t.limited!) });
  expect(h.cards.at(-1)).toMatchObject({ taskId: "T2", stage: "spec", summary: expect.stringContaining("tries the spec again") });
  // Drafted, so now it waits for T1 as any task does.
  await h.engine.moves.next("T2", (x) => x.stage === "build" && !!x.note?.startsWith("Waiting for T1"));
  expect(bySpec(w, "T2")).toHaveLength(2);
  expect(bySpec(w, "T2")[1]!.at).toBeGreaterThanOrEqual(t.limited!.until);
  expect(h.answered).toContain("T2: Orbit is trying the spec again");
  free();
  await h.done("T2");
  expect(h.woke).toEqual([]);
});

test("a worker still limited waits again with the new time, at least a minute on, and no count changes", async () => {
  const w = world();
  w.work.hits[WORKER] = [resetsIn(1), resetsIn(2)];
  const h = engineOn(await tempRepo(), w, oneReviewer);
  await h.make();
  const first = await h.waits();
  const second = await h.waits("T1", first.limited!.until);
  expect(h.store.limits()[WORKER]).toBe(second.limited!.until);
  expect(counts(second)).toEqual([0, 0, 0]);
  await h.done();
  expect(byWorker(w)).toHaveLength(3);
  const slow = world();
  slow.work.hits[WORKER] = [resetsIn(1)];
  const s = engineOn(await tempRepo(), slow, oneReviewer, { gap: 60_000 });
  await s.make();
  expect((await s.waits()).limited!.until - byWorker(slow)[0]!.at).toBeGreaterThanOrEqual(60_000);
});

test("while a limit stands, a worker, a picked one, an escalated one and a spec agent on it wait with no failed try", async () => {
  const w = world({}, ["changes"]);
  const h = engineOn(await tempRepo(), w, oneReviewer, { flow: { implement: { agent: "claude", model: "sonnet", escalate: OPUS } } });
  const HAIKU: AgentRef = { agent: "claude", model: "haiku" };
  h.store.saveLimit(OPUS, Date.now() + 3_600_000);
  h.store.saveLimit(HAIKU, Date.now() + 3_600_000);
  // The fix round goes to escalate, which is limited.
  await h.make();
  expect(await h.waits()).toMatchObject({ stage: "build", step: "review", limited: { agent: "claude", until: h.store.limits()["claude/opus"] } });
  expect(byWorker(w).map((t) => t.ran)).toEqual([WORKER]);
  // A pick made while its spec is drafted.
  void h.engine.moves.next("T2", (t) => t.stage === "spec").then(() => h.store.patchModels("T2", (m) => { (m.picks ??= {}).build = HAIKU; }));
  await h.make("T2");
  expect((await h.waits("T2")).limited!.until).toBe(h.store.limits()["claude/haiku"]!);
  expect(byWorker(w, "T2")).toEqual([]);
  h.store.saveLimit(defaultWorkflow.spec as AgentRef, Date.now() + 3_600_000);
  await h.make("T3");
  expect(await h.waits("T3")).toMatchObject({ stage: "spec" });
  expect(bySpec(w, "T3")).toEqual([]);
});

test("a picked worker's limit is saved under what ran", async () => {
  const w = world();
  w.work.hits["claude/opus"] = [LONG];
  const h = engineOn(await tempRepo(), w, oneReviewer);
  void h.engine.moves.next("T1", (t) => t.stage === "spec").then(() => h.store.patchModels("T1", (m) => { (m.picks ??= {}).build = OPUS; }));
  await h.make(); await h.waits();
  expect(Object.keys(h.store.limits())).toEqual(["claude/opus"]);
});

test("your retry tries the worker at once, ends the limit when it works, and isn't taken by the next review", async () => {
  const w = world();
  w.work.hits[WORKER] = [LONG, LONG];
  const h = engineOn(await tempRepo(), w, { reviewers: [AGY], reviewFallback: CODEX });
  h.store.saveLimit(AGY, Date.now() + 3_600_000);
  await h.make();
  const first = (await h.waits()).limited!.until;
  await until(() => h.cards.length === 1);
  await h.engine.decide(h.cards.at(-1)!.id, "approve");
  await h.waits("T1", first);
  await until(() => h.cards.length === 2);
  await h.engine.decide(h.cards.at(-1)!.id, "approve");
  const end = await h.done();
  expect(byWorker(w)).toHaveLength(3);
  expect(h.store.limits()[WORKER]).toBeLessThanOrEqual(Date.now());
  // The reviewer's limit stands, so the fallback judges.
  expect(ran(w)).toEqual(["codex"]);
  expect(end.tryLimited).toBeUndefined();
});

test("your retry tries a waiting spec agent at once, though its limit is still on record", async () => {
  const w = world();
  w.work.hits[SPEC] = [LONG];
  const h = engineOn(await tempRepo(), w, oneReviewer);
  await h.make();
  await h.waits();
  await until(() => h.cards.length === 1);
  await h.engine.decide(h.cards[0]!.id, "approve");
  await h.done();
  expect(bySpec(w)).toHaveLength(2);
  expect(h.store.limits()[SPEC]).toBeLessThanOrEqual(Date.now());
});

test("changing a waiting worker's model starts it at once with the same job, unless the new one is limited too", async () => {
  const w = world({}, ["changes"]);
  const h = engineOn(await tempRepo(), w, oneReviewer);
  h.engine.moves.next("T1", (t) => t.stage === "review").then(() => { w.work.hits[WORKER] = [LONG]; });
  h.store.saveLimit({ agent: "claude", model: "haiku" }, Date.now() + 7_200_000);
  await h.make(); await h.waits();
  await h.engine.changeModel("T1", "build", { agent: "claude", model: "haiku" });
  expect(await h.store.load("T1")).toMatchObject({ stage: "build", status: "queued", limited: { until: h.store.limits()["claude/haiku"] } });
  expect(byWorker(w)).toHaveLength(2);
  await h.engine.changeModel("T1", "build", { agent: "claude", model: "opus" });
  await h.done();
  expect(byWorker(w).map((t) => t.ran)).toEqual([WORKER, WORKER, "claude/opus"]);
  expect(byWorker(w)[2]!.prompt).toContain("The reviewers asked for changes.");
  expect(h.answered).toEqual(["T1: Orbit is trying the build again"]);
});

test("with no time in the message, a worker or spec agent blocks the task as before", async () => {
  const w = world();
  w.work.hits[WORKER] = [NO_TIME];
  const h = engineOn(await tempRepo(), w, oneReviewer);
  await h.make();
  expect((await h.engine.moves.next("T1", (t) => t.status === "blocked")).note).toBe(`Claude usage limit: ${NO_TIME}`);
  w.work.hits[SPEC] = [NO_TIME];
  await h.make("T2");
  expect(await h.engine.moves.next("T2", (t) => t.status === "blocked")).toMatchObject({ stage: "spec", note: `Claude usage limit: ${NO_TIME}` });
  await until(() => h.cards.length === 2);
  expect(h.cards.map((c) => c.title.split(" - ")[1])).toEqual(["blocked", "blocked"]);
  expect(h.store.limits()).toEqual({});
});

test("a research agent's usage limit still blocks the task, though its message gives a time", async () => {
  const w = world(), h = engineOn(await tempRepo(), w, oneReviewer, { flow: { research: { agent: "claude", model: "haiku" } } as Partial<Workflow> });
  w.work.hits["claude/haiku"] = [LONG];
  await h.make();
  expect(await h.engine.moves.next("T1", (t) => t.status === "blocked")).toMatchObject({ step: "research", note: `Claude usage limit: ${LONG}` });
  expect(h.store.limits()).toEqual({});
});
