// An engine picking up stage sessions that outlived a reload (ADR 0019), with a fake supervisor holding them.
import { afterAll, expect, setDefaultTimeout, test } from "bun:test";
import { $ } from "bun";
import { mkdtemp } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Engine, type Card, type LiveEvent, type LiveSession, type StageSessionOptions, type StartAgent } from "../src/tasks/engine.ts";
import { TaskStore, type Task } from "../src/tasks/store.ts";
import { defaultWorkflow, type Workflow } from "../src/config/workflow.ts";
import { serveMcp } from "../src/mcp/server.ts";
import type { Forge } from "../src/merge/forge.ts";
import type { SessionMeta } from "../src/supervisor/wire.ts";
import { callTool, ownedFrom, specMarkdown, verdictArgs } from "./fixtures/stage.ts";
import { skipOriginCheck } from "./fixtures/origin.ts";
import { withStages } from "./fixtures/lifecycle.ts";

setDefaultTimeout(30_000);

// These tests' repos have no GitHub origin, so nothing can reach GitHub.
skipOriginCheck();
const until = async (f: () => boolean, ms = 10_000) => { const end = Date.now() + ms; while (!f() && Date.now() < end) await Bun.sleep(25); expect(f()).toBe(true); };
const servers: { stop(): void }[] = [];
afterAll(() => { for (const s of servers) s.stop(); });

const offline = async (): Promise<never> => { throw new Error("offline"); };
const forge: Forge = { open: offline, view: offline, required: offline, merge: offline, close: offline };

type Held = {
  o: StageSessionOptions;
  meta: SessionMeta;
  prompts: string[];
  closed: boolean;
  onEvent: (e: LiveEvent) => void;
  running?: PromiseWithResolvers<void>;
};

/**
 * Holds sessions across engines, as the supervisor does. A prompt stays running until the test ends it, unless auto
 * takes it.
 */
function supervisor(auto: (h: Held, text: string) => Promise<boolean>) {
  const held: Held[] = [];
  const start: StartAgent = async (o: StageSessionOptions) => {
    const h: Held = { o, meta: o.meta!, prompts: [], closed: false, onEvent: o.onEvent };
    held.push(h);
    return session(h);
  };
  const session = (h: Held) => ({
    async prompt(text: string) {
      h.prompts.push(text);
      const turn = (h.running = Promise.withResolvers<void>());
      void auto(h, text).then((done) => { if (done) { h.running = undefined; turn.resolve(); } });
      return turn.promise;
    },
    async cancel() {},
    close() { h.closed = true; },
    setMeta(meta: SessionMeta) { h.meta = meta; },
  });
  const of = (label: string) => held.find((h) => h.meta.label === label && !h.closed)!;
  /** What welcome would list. The grants' links move to the new engine's server, as the supervisor's own never would. */
  const live = (engine: Engine): LiveSession[] => held.filter((h) => !h.closed).map((h) => ({
    meta: h.meta,
    attach(onEvent) {
      h.onEvent = onEvent;
      h.o = { ...h.o, mcp: [{ name: "ratchet", url: engine.stages.urlFor(h.meta.grant!.token) }] };
      return { session: session(h), turn: h.running?.promise };
    },
  }));
  const end = (h: Held, error?: string) => {
    const turn = h.running!;
    h.running = undefined;
    if (error) turn.reject(new Error(error));
    else turn.resolve();
  };
  return { held, start, of, live, end };
}

const GITHUB = "https://github.com/o/r.git";

async function tempRepo() {
  const dir = await mkdtemp(join(tmpdir(), "ratchet-"));
  await $`git init -q -b main && git config user.email t@t && git config user.name t && echo hi > README.md && git add . && git commit -qm init`.cwd(dir);
  // Tasks need an origin on GitHub. git rewrites this one to a local folder, so nothing leaves the machine.
  await $`git remote add origin ${GITHUB} && git config url.${join(dir, ".git")}.insteadOf ${GITHUB}`.cwd(dir);
  return dir;
}

function engineOn(repo: string, start: StartAgent, workflow: Partial<Workflow> = {}, prs: Forge = forge) {
  const cards: Card[] = [];
  const tasks = new Map<string, Task>();
  const feed: string[] = [];
  const store = new TaskStore(repo);
  const engine = new Engine(repo, withStages({ ...defaultWorkflow, spec: { ...defaultWorkflow.spec, advance: "auto" }, ...workflow }), store, start,
    { task: (t) => tasks.set(t.id, t), card: (c) => cards.push(c), feed: (_, i) => feed.push(i.kind === "text" ? i.text : i.title), notice: () => {} },
    { worker: "You are a worker", reviewer: "You are a reviewer", spec: "You are a spec agent" }, { workers: 3 }, prs);
  servers.push(serveMcp(engine, store));
  return { engine, store, cards, tasks, feed, status: (id: string) => tasks.get(id)?.status };
}

/** The old engine hands over, as a reload would, and a new one on the same repo takes the live sessions. */
async function reload(repo: string, old: ReturnType<typeof engineOn>, sup: ReturnType<typeof supervisor>, workflow: Partial<Workflow> = {}) {
  await old.engine.handOver();
  await old.engine.park();
  const next = engineOn(repo, sup.start, workflow);
  await next.engine.resume(sup.live(next.engine));
  return next;
}

const isSpec = (h: Held) => h.meta.role === "spec";
const submitSpec = (h: Held, text: string) => callTool(h.o, "submit_spec", { markdown: specMarkdown(ownedFrom(text)) });
const build = async (h: Held, file = "a.txt") => {
  await Bun.write(join(h.o.cwd, file), `${h.prompts.length}\n`);
  await callTool(h.o, "submit_build", { summary: "Done." });
};
/** Specs hand in at once. Everything else waits for the test. */
const specsOnly = async (h: Held, text: string) => {
  if (!isSpec(h)) return false;
  await submitSpec(h, text);
  return true;
};
const task = { title: "Add a", brief: "Make a", owned: ["a.txt"] };

test("a spec agent mid-turn gets no new prompt, and its hand-in posts the card", async () => {
  const repo = await tempRepo();
  const workflow = { spec: { ...defaultWorkflow.spec } };
  const sup = supervisor(async () => false);
  const old = engineOn(repo, sup.start, workflow);
  await old.engine.createTask(task);
  await until(() => !!sup.of("spec agent")?.running);
  const spec = sup.of("spec agent");
  const next = await reload(repo, old, sup, workflow);
  expect((await next.store.load("T1"))!.status).toBe("working");
  expect(spec.closed).toBe(false);
  await submitSpec(spec, spec.prompts[0]!);
  sup.end(spec);
  await until(() => next.cards.some((c) => c.id.includes("-spec-")));
  expect((await next.store.load("T1"))!.parked).toBeUndefined();
  expect(spec.prompts).toHaveLength(1);
  expect(sup.held).toHaveLength(1);

  // Idle at needs-you, it gets your next reply after another reload.
  const third = await reload(repo, next, sup, workflow);
  expect(await third.engine.replySpec("T1", "Shorter")).toBe(true);
  await until(() => spec.prompts.length === 2);
  expect(spec.prompts[1]).toContain("Shorter");
  expect(sup.held).toHaveLength(1);
});

test("a hand-in before the reload is kept, and a turn that ended while down is handled", async () => {
  const repo = await tempRepo();
  const sup = supervisor(specsOnly);
  const old = engineOn(repo, sup.start);
  await old.engine.createTask(task);
  await until(() => !!sup.of("worker")?.running);
  const worker = sup.of("worker");
  await build(worker);
  const turn = worker.running!.promise;
  await old.engine.handOver();
  await old.engine.park();
  worker.running!.resolve();
  worker.running = undefined;
  const next = engineOn(repo, sup.start);
  await next.engine.resume(sup.live(next.engine).map((l) => l.meta.label === "worker" ? { ...l, attach: (on) => ({ ...l.attach(on), turn }) } : l));
  await until(() => !!sup.of("claude/opus")?.running || sup.held.some((h) => h.meta.role === "review"));
  expect(worker.prompts).toHaveLength(1);
});

test("a worker mid first build: replayed events aren't counted twice, and the put-back still happens", async () => {
  const repo = await tempRepo();
  const sup = supervisor(specsOnly);
  const old = engineOn(repo, sup.start);
  await old.engine.createTask(task);
  await until(() => !!sup.of("worker")?.running);
  const worker = sup.of("worker");
  const tokens = { kind: "tokens", input: 100, output: 10, cacheRead: 0, cacheWrite: 0 } as const;
  worker.onEvent(tokens);
  const next = await reload(repo, old, sup);
  worker.onEvent({ ...tokens, seen: true });
  worker.onEvent({ kind: "text", text: "half way", seen: true });
  worker.onEvent({ ...tokens, input: 1 });
  expect(next.feed).toContain("half way");
  await Bun.write(join(worker.o.cwd, "outside.txt"), "no\n");
  await build(worker);
  sup.end(worker);
  await until(() => worker.prompts.length === 2);
  expect(worker.prompts[1]).toContain("outside.txt");
  expect(await Bun.file(join(worker.o.cwd, "outside.txt")).exists()).toBe(false);
  await build(worker);
  sup.end(worker);
  await until(() => sup.held.some((h) => h.meta.role === "review"));
  const saved = (await next.store.load("T1"))!;
  expect(saved.parked).toBeUndefined();
  expect(saved.tokens!.build).toMatchObject({ input: 101, output: 20 });
  expect(await $`git show ${saved.branch}:a.txt`.cwd(repo).text()).toBe("2\n");
});

test("a turn that ended in error while down blocks the task, and its worker takes the send-back", async () => {
  const repo = await tempRepo();
  const sup = supervisor(specsOnly);
  const old = engineOn(repo, sup.start);
  await old.engine.createTask(task);
  await until(() => !!sup.of("worker")?.running);
  const worker = sup.of("worker");
  const next = await reload(repo, old, sup);
  sup.end(worker, "the agent crashed");
  await until(() => next.status("T1") === "blocked");
  expect((await next.store.load("T1"))!.note).toContain("the agent crashed");

  const third = await reload(repo, next, sup);
  await third.engine.sendBack("T1", "Try again");
  await until(() => worker.prompts.length === 2);
  expect(worker.prompts[1]).toContain("Try again");
  expect(sup.held.filter((h) => h.meta.role === "implement")).toHaveLength(1);
});

const reviewers: Partial<Workflow> = { reviewers: [{ agent: "claude", model: "one" }, { agent: "claude", model: "two" }] };

test("two reviewers, one done and one mid-turn, then a review fix across a reload and a re-review of only the diff", async () => {
  const repo = await tempRepo();
  let first = true;
  const sup = supervisor(async (h, text) => {
    if (await specsOnly(h, text)) return true;
    if (h.meta.role === "implement" && first) { first = false; await build(h); return true; }
    if (h.meta.label === "claude/one" && h.prompts.length === 1) { await callTool(h.o, "submit_verdict", verdictArgs()); return true; }
    return false;
  });
  const old = engineOn(repo, sup.start, reviewers);
  await old.engine.createTask(task);
  await until(() => !!sup.of("claude/two")?.running && !!old.store.state("T1").review?.done["claude/one"]);
  const [worker, one, two] = [sup.of("worker"), sup.of("claude/one"), sup.of("claude/two")];

  const next = await reload(repo, old, sup, reviewers);
  await callTool(two.o, "submit_verdict", verdictArgs("changes"));
  sup.end(two);
  await until(() => worker.prompts.length === 2);
  expect((await next.store.load("T1"))!.parked).toBeUndefined();
  expect(one.prompts).toHaveLength(1);
  expect(two.prompts).toHaveLength(1);

  const third = await reload(repo, next, sup, reviewers);
  await build(worker);
  sup.end(worker);
  await until(() => one.prompts.length === 2 && two.prompts.length === 2);
  expect(one.prompts[1]).toContain("What changed since your last review");
  expect(two.prompts[1]).toContain("What changed since your last review");
  expect(worker.prompts).toHaveLength(2);
  expect((await third.store.load("T1"))!.reviews).toBe(1);
  expect(sup.held).toHaveLength(4);

  // The second round counts once its verdicts are in.
  for (const h of [one, two]) {
    await callTool(h.o, "submit_verdict", verdictArgs());
    sup.end(h);
  }
  await until(() => third.tasks.get("T1")?.reviews === 2);
  await until(() => third.status("T1") !== "working");
  expect((await third.store.load("T1"))!.reviews).toBe(2);
});

test("a read-only turn is checked against the snapshot taken before it", async () => {
  const repo = await tempRepo();
  const workflow: Partial<Workflow> = { research: { agent: "claude", model: "haiku", checks: [] } };
  const sup = supervisor(specsOnly);
  const old = engineOn(repo, sup.start, workflow);
  await old.engine.createTask(task);
  await until(() => !!sup.of("research agent")?.running);
  const research = sup.of("research agent");
  const next = await reload(repo, old, sup, workflow);
  await Bun.write(join(research.o.cwd, "sneaky.txt"), "x\n");
  await callTool(research.o, "submit_report", { report: "NOTES" });
  sup.end(research);
  await until(() => next.status("T1") === "blocked");
  expect((await next.store.load("T1"))!.note).toContain("sneaky.txt");
});

test("sessions no step can use are closed, and a parked task without one carries on", async () => {
  const repo = await tempRepo();
  const sup = supervisor(specsOnly);
  const old = engineOn(repo, sup.start);
  await old.engine.createTask(task);
  await until(() => !!sup.of("worker")?.running);
  const worker = sup.of("worker");
  await old.engine.handOver();
  await old.engine.park();
  const next = engineOn(repo, sup.start);
  const stray = sup.live(next.engine).filter((l) => l.meta.role === "implement").map((l) => ({ ...l, meta: { ...l.meta, task: "T9" } }));
  await next.engine.resume(stray);
  expect(worker.closed).toBe(true);
  await until(() => sup.held.filter((h) => h.meta.role === "implement").length === 2);
});

test("handing over waits for checks, not turns, and starts nothing", async () => {
  const repo = await tempRepo();
  const workflow: Partial<Workflow> = { done: { checks: ["sleep 0.5; ! test -f a.txt"], criteria: [], docs: [] } };
  const sup = supervisor(specsOnly);
  const old = engineOn(repo, sup.start, workflow);
  await old.engine.createTask(task);
  await until(() => !!sup.of("worker")?.running);
  const worker = sup.of("worker");
  await build(worker);
  sup.end(worker);
  // The turn has ended, so the checks are running.
  await old.engine.reload.idle("turn");
  await old.engine.handOver();
  await old.engine.park();
  expect(worker.prompts).toHaveLength(1);
  expect(worker.closed).toBe(false);
  expect(old.store.state("T1").seats!.worker!.turn!.prompt).toContain("checks failed");

  // The prompt it held back goes out from the new engine.
  const next = engineOn(repo, sup.start, workflow);
  await next.engine.resume(sup.live(next.engine));
  await until(() => worker.prompts.length === 2);
  expect(worker.prompts[1]).toContain("checks failed");
  expect((await next.store.load("T1"))!.rounds).toBe(1);
});

test("a worker resolving a rebase conflict: the merge picks up where the rebase stopped", async () => {
  const repo = await tempRepo();
  // A plain repo as origin, so the other change is just a commit there.
  const origin = await mkdtemp(join(tmpdir(), "ratchet-origin-"));
  await $`git clone -q ${repo} ${origin} && git config user.email t@t && git config user.name t`.cwd(origin);
  await $`git config --unset url.${join(repo, ".git")}.insteadOf && git config url.${origin}.insteadOf ${GITHUB}`.cwd(repo);
  const sup = supervisor(async (h, text) => {
    if (await specsOnly(h, text)) return true;
    if (h.meta.role === "review") { await callTool(h.o, "submit_verdict", verdictArgs()); return true; }
    if (h.prompts.length > 1) return false;
    // Someone else lands the same file while the worker builds.
    await $`echo theirs > a.txt && git add a.txt && git commit -qm theirs`.cwd(origin);
    await build(h);
    return true;
  });
  const old = engineOn(repo, sup.start);
  await old.engine.createTask(task);
  await until(() => (sup.of("worker")?.prompts.length ?? 0) === 2);
  const worker = sup.of("worker");
  expect(worker.prompts[1]).toContain("conflict markers");

  await old.engine.handOver();
  await old.engine.park();
  const opened: string[] = [];
  const next = engineOn(repo, sup.start, {}, { ...forge, open: async (_cwd, branch) => { opened.push(branch); return "https://example.test/pr/1"; } });
  await next.engine.resume(sup.live(next.engine));
  await Bun.write(join(worker.o.cwd, "a.txt"), "both\n");
  await callTool(worker.o, "submit_build", { summary: "Resolved." });
  sup.end(worker);
  await until(() => opened.length === 1);
  await until(() => next.status("T1") !== "working");
  expect((await next.store.load("T1"))!.parked).toBeUndefined();
  expect(worker.prompts).toHaveLength(2);
  const saved = (await next.store.load("T1"))!;
  expect(await $`git show ${saved.branch}:a.txt`.cwd(repo).text()).toBe("both\n");
  expect(await $`git log --format=%s ${saved.branch}`.cwd(repo).text()).toContain("theirs");
});

/** Two build stages with their own names, so a seat has a stage to belong to. */
const twoBuilds = (): Partial<Workflow> => {
  const runs = { agent: "claude" as const, checks: [], advance: "auto" as const };
  return { lifecycle: [
    { kind: "spec", name: "spec", ...runs },
    { kind: "build", name: "api", ...runs, model: "sonnet" },
    { kind: "build", name: "ui", ...runs, model: "haiku" },
    ...defaultWorkflow.lifecycle.slice(-2),
  ] };
};

for (const theirs of [true, false]) {
  test(`a worker mid turn in a named build stage is ${theirs ? "taken over at that stage" : "closed when its seat is another stage's"}`, async () => {
    const repo = await tempRepo();
    const workflow = twoBuilds();
    const sup = supervisor(specsOnly);
    const old = engineOn(repo, sup.start, workflow);
    await old.engine.createTask(task);
    await until(() => !!sup.of("worker")?.running);
    const api = sup.of("worker");
    await build(api);
    sup.end(api);
    await until(() => sup.of("worker") !== api && !!sup.of("worker")?.running);
    const ui = sup.of("worker");
    await old.engine.handOver();
    await old.engine.park();
    if (!theirs) old.store.patchState("T1", (s) => { s.seats!.worker!.stage = "api"; });
    const next = engineOn(repo, sup.start, workflow);
    await next.engine.resume(sup.live(next.engine));
    expect((await next.store.load("T1"))!.step).toBe("ui");
    expect(ui.closed).toBe(!theirs);
    if (!theirs) return;
    await build(ui);
    sup.end(ui);
    await until(() => sup.held.some((h) => h.meta.role === "review"));
    expect(ui.prompts).toHaveLength(1);
    expect(sup.held.filter((h) => h.meta.role === "implement")).toHaveLength(2);
  });
}
