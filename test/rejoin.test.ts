// An engine picking up stage sessions that outlived a reload (ADR 0019), with a fake supervisor holding them.
import { afterAll, expect, onTestFinished, test } from "bun:test";
import { $ } from "bun";
import { existsSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import {
  Engine,
  type Card,
  type LiveEvent,
  type LiveSession,
  type StageSessionOptions,
  type StartAgent,
} from "../src/tasks/engine.ts";
import { TaskStore, type Task } from "../src/tasks/store.ts";
import { ConfigReload } from "../src/tasks/reload.ts";
import { defaultWorkflow, type Workflow } from "../src/config/workflow.ts";
import { GuardError } from "../src/acp/session.ts";
import { push, setCheckSlots } from "../src/tasks/git.ts";
import { Places } from "../src/tasks/places.ts";
import { serveMcp } from "../src/mcp/server.ts";
import { halt, lift } from "../src/halt/state.ts";
import type { Forge } from "../src/merge/forge.ts";
import type { SessionMeta } from "../src/supervisor/wire.ts";
import { callTool, ownedFrom, specMarkdown, verdictArgs } from "./fixtures/stage.ts";
import { fakeMachine } from "./fixtures/machine.ts";
import { skipOriginCheck } from "./fixtures/origin.ts";
import { withStages } from "./fixtures/lifecycle.ts";
import { initRepo } from "./repo.ts";
import { tempDir } from "./temp.ts";

// These tests' repos have no GitHub origin, so nothing can reach GitHub.
skipOriginCheck();
const until = async (f: () => boolean, ms = 10_000) => {
  const end = Date.now() + ms;
  while (!f() && Date.now() < end) await Bun.sleep(25);
  expect(f()).toBe(true);
};
const servers: { stop(): void }[] = [];
afterAll(() => {
  for (const s of servers) s.stop();
});

const offline = async (): Promise<never> => {
  throw new Error("offline");
};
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
      void auto(h, text).then((done) => {
        if (done) {
          h.running = undefined;
          turn.resolve();
        }
      });
      return turn.promise;
    },
    async cancel() {},
    close() {
      h.closed = true;
    },
    setMeta(meta: SessionMeta) {
      h.meta = meta;
    },
  });
  const of = (label: string) => held.find((h) => h.meta.label === label && !h.closed)!;
  /** What welcome would list. The grants' links move to the new engine's server, as the supervisor's own never would. */
  const live = (engine: Engine): LiveSession[] =>
    held
      .filter((h) => !h.closed)
      .map((h) => ({
        meta: h.meta,
        attach(onEvent) {
          h.onEvent = onEvent;
          h.o = { ...h.o, mcp: [{ name: "orbit", url: engine.stages.urlFor(h.meta.grant!.token) }] };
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
  const dir = tempDir();
  await initRepo(dir);
  // Tasks need an origin on GitHub. git rewrites this one to a local folder, so nothing leaves the machine.
  await $`git remote add origin ${GITHUB} && git config url.${join(dir, ".git")}.insteadOf ${GITHUB}`.cwd(dir);
  return dir;
}

type Limits = NonNullable<ConstructorParameters<typeof Engine>[6]>;

function engineOn(
  repo: string,
  start: StartAgent,
  workflow: Partial<Workflow> = {},
  prs: Forge = forge,
  limits: Limits = { workers: 3 },
) {
  const cards: Card[] = [];
  const tasks = new Map<string, Task>();
  const feed: string[] = [];
  const store = new TaskStore(repo);
  const engine = new Engine(
    repo,
    withStages({ ...defaultWorkflow, spec: { ...defaultWorkflow.spec, advance: "auto" }, ...workflow }),
    store,
    start,
    {
      task: (t) => tasks.set(t.id, t),
      card: (c) => cards.push(c),
      feed: (_, i) => feed.push(i.kind === "text" ? i.text : i.title),
      notice: () => {},
    },
    { worker: "You are a worker", reviewer: "You are a reviewer", spec: "You are a spec agent" },
    limits,
    prs,
  );
  servers.push(serveMcp(engine, store));
  return { engine, store, cards, tasks, feed, status: (id: string) => tasks.get(id)?.status };
}

/** The old engine hands over, as a reload would, and a new one on the same repo takes the live sessions. */
async function reload(
  repo: string,
  old: ReturnType<typeof engineOn>,
  sup: ReturnType<typeof supervisor>,
  workflow: Partial<Workflow> = {},
  limits?: { workers: number; startOverlappingTasks?: boolean },
) {
  await old.engine.handOver();
  await old.engine.park();
  const next = engineOn(repo, sup.start, workflow, forge, limits);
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
  await next.engine.resume(
    sup
      .live(next.engine)
      .map((l) => (l.meta.label === "worker" ? { ...l, attach: (on) => ({ ...l.attach(on), turn }) } : l)),
  );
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

const reviewers: Partial<Workflow> = {
  reviewers: [
    { agent: "claude", model: "one" },
    { agent: "claude", model: "two" },
  ],
};

test("two reviewers, one done and one mid-turn, then a review fix across a reload and a re-review of only the diff", async () => {
  const repo = await tempRepo();
  let first = true;
  const sup = supervisor(async (h, text) => {
    if (await specsOnly(h, text)) return true;
    if (h.meta.role === "implement" && first) {
      first = false;
      await build(h);
      return true;
    }
    if (h.meta.label === "claude/one" && h.prompts.length === 1) {
      await callTool(h.o, "submit_verdict", verdictArgs());
      return true;
    }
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

test("a fallback's turn that outlives a reload is still the fallback's: its failures block the task with both reasons", async () => {
  const repo = await tempRepo();
  const workflow: Partial<Workflow> = {
    reviewers: [{ agent: "claude", model: "one" }],
    reviewFallback: { agent: "codex" },
  };
  const sup = supervisor(async (h, text) => {
    if (await specsOnly(h, text)) return true;
    if (h.meta.role === "implement") {
      await build(h);
      return true;
    }
    return false;
  });
  const running = async (n: number) => {
    const all = () => sup.held.filter((h) => h.meta.role === "review");
    await until(() => all().length === n && !!all().at(-1)!.running);
    return all().at(-1)!;
  };
  const old = engineOn(repo, sup.start, workflow);
  await old.engine.createTask(task);
  sup.end(await running(1), "boom");
  sup.end(await running(2), "boom");
  const spare = await running(3);
  expect(spare.o.agent).toBe("codex");
  const next = await reload(repo, old, sup, workflow);
  expect(spare.closed).toBe(false);
  sup.end(spare, "fetch failed");
  const second = await running(4);
  expect(second.o.agent).toBe("codex");
  sup.end(second, "fetch failed");
  await until(() => next.status("T1") === "blocked");
  const note = (await next.store.load("T1"))!.note!;
  expect(note).toContain("- claude/one failed twice: boom\n- codex failed twice: fetch failed");
  expect(sup.held.filter((h) => h.meta.role === "review")).toHaveLength(4);
  // The block took the review off the fallback, on disk too.
  expect(await next.store.read("T1", "fallback.json")).toBe("{}");
});

for (const form of ["today's fallback.json", "an older Orbit's list"])
  test(`a review restores from saved files, with ${form}: one verdict in, one turn running and one reviewer on the fallback`, async () => {
    const repo = await tempRepo();
    const workflow: Partial<Workflow> = {
      reviewers: ["one", "two", "three"].map((model) => ({ agent: "claude" as const, model })),
      reviewFallback: { agent: "codex" },
    };
    const sup = supervisor(async (h, text) => {
      if (await specsOnly(h, text)) return true;
      if (h.meta.role === "implement") {
        await build(h);
        return true;
      }
      if (h.meta.label === "claude/one") {
        await callTool(h.o, "submit_verdict", verdictArgs());
        return true;
      }
      return false;
    });
    const start: StartAgent = async (o) => {
      if (o.role === "review" && o.model === "three") throw new GuardError("no proof");
      return sup.start(o);
    };
    const old = engineOn(repo, start, workflow);
    await old.engine.createTask(task);
    await until(
      () =>
        !!sup.of("claude/two")?.running &&
        !!sup.of("claude/three")?.running &&
        !!old.store.state("T1").review?.done["claude/one"],
    );
    await old.engine.handOver();
    await old.engine.park();
    const head = old.store.state("T1").review!.head;
    const tree = { before: { dirty: [], head } };
    const verdict = { reviewer: "claude/one", verdict: "approve", risk: "low", summary: "ok", findings: [] };
    // Written out by hand, so a change to a saved format fails here.
    const files = {
      "step.json": {
        review: { head, done: { "claude/one": verdict } },
        seats: {
          worker: { agent: "claude", stage: "build" },
          "claude/one": { agent: "claude", stage: "review", head },
          "claude/two": { agent: "claude", stage: "review", turn: { attempt: 0, flow: { attempt: 1 }, ...tree } },
          "claude/three": { agent: "codex", stage: "review", turn: { attempt: 0, flow: { attempt: 0 }, ...tree } },
        },
      },
      "fallback.json":
        form === "today's fallback.json" ? { "claude/three": { cause: "guard", error: "no proof" } } : ["claude/three"],
      "models.json": {
        running: {
          worker: { stage: "build", agent: "claude", model: "opus" },
          "claude/one": { stage: "review", agent: "claude", model: "one" },
          "claude/two": { stage: "review", agent: "claude", model: "two" },
          "claude/three": { stage: "review", agent: "codex" },
        },
      },
    };
    // What the old engine saved has the same shape. Only the try claude/two is on differs, and an older list.
    const saved = async (name: string) => JSON.parse((await old.store.read("T1", name))!);
    const state = await saved("step.json");
    expect(state.review).toEqual(files["step.json"].review);
    expect(state.seats["claude/three"]).toEqual(files["step.json"].seats["claude/three"]);
    expect(await saved("fallback.json")).toEqual({ "claude/three": { cause: "guard", error: "no proof" } });
    expect((await saved("models.json")).running).toMatchObject({
      "claude/two": { stage: "review", agent: "claude", model: "two" },
      "claude/three": { stage: "review", agent: "codex" },
    });
    for (const [name, value] of Object.entries(files)) await old.store.write("T1", name, JSON.stringify(value));

    const next = engineOn(repo, start, workflow);
    await next.engine.resume(sup.live(next.engine));
    const [one, two, three] = [sup.of("claude/one"), sup.of("claude/two"), sup.of("claude/three")];
    // It was the second try, so claude/two is handed over. The fallback has its own two.
    sup.end(two, "boom");
    sup.end(three, "bang");
    const again = (label: string, not: Held) => sup.held.find((h) => h.meta.label === label && h !== not && h.running);
    await until(() => !!again("claude/two", two) && !!again("claude/three", three));
    const last = [again("claude/two", two)!, again("claude/three", three)!];
    expect(last.map((h) => h.o.agent)).toEqual(["codex", "codex"]);
    expect(await next.store.read("T1", "fallback.json").then((f) => JSON.parse(f!))).toEqual({
      "claude/two": { cause: "failed", error: "boom" },
      "claude/three":
        form === "today's fallback.json" ? { cause: "guard", error: "no proof" } : { cause: "limit", error: "" },
    });
    for (const h of last) {
      await callTool(h.o, "submit_verdict", verdictArgs());
      sup.end(h);
    }
    await until(() => next.tasks.get("T1")?.reviews === 1 && next.status("T1") !== "working");
    expect(
      JSON.parse((await next.store.read("T1", "review.json"))!).map((v: { reviewer: string; verdict: string }) => [
        v.reviewer,
        v.verdict,
      ]),
    ).toEqual([
      ["claude/one", "approve"],
      ["claude/two", "approve"],
      ["claude/three", "approve"],
    ]);
    expect([one.prompts.length, two.prompts.length, three.prompts.length]).toEqual([1, 1, 1]);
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
  const stray = sup
    .live(next.engine)
    .filter((l) => l.meta.role === "implement")
    .map((l) => ({ ...l, meta: { ...l.meta, task: "T9" } }));
  await next.engine.resume(stray);
  expect(worker.closed).toBe(true);
  await until(() => sup.held.filter((h) => h.meta.role === "implement").length === 2);
});

/**
 * A check that runs until the test lets it, outside the worktree. Each run adds its process group to a file. It passes
 * unless \x60fail\x60 was written first.
 */
async function gated() {
  const dir = tempDir("orbit-gate-");
  const [started, go, fail] = [join(dir, "runs"), join(dir, "go"), join(dir, "fail")];
  const runs = () => (existsSync(started) ? readFileSync(started, "utf8").trim().split("\n").map(Number) : []);
  return {
    command: `echo $$ >> ${started}; while [ ! -f ${go} ]; do sleep 0.05; done; test ! -f ${fail}`,
    runs,
    release: () => writeFileSync(go, ""),
    hold: () => rmSync(go, { force: true }),
    fail: () => writeFileSync(fail, ""),
  };
}
/** Poll it: on Linux a killed group still shows until init reaps what the check's shell started. */
const groupAlive = (pid: number) => {
  try {
    process.kill(-pid, 0);
    return true;
  } catch {
    return false;
  }
};
const checksOf = (command: string): Partial<Workflow> => ({
  done: { checks: [command], criteria: [], docsToKeepCurrent: [] },
});

test("a handover stops a hand-in's check, and the next engine runs it again with no prompt to the worker", async () => {
  const repo = await tempRepo();
  const check = await gated();
  const workflow = checksOf(check.command);
  const sup = supervisor(specsOnly);
  const old = engineOn(repo, sup.start, workflow);
  await old.engine.createTask(task);
  await until(() => !!sup.of("worker")?.running);
  const worker = sup.of("worker");
  await build(worker);
  sup.end(worker);
  await until(() => check.runs().length === 1);
  await old.engine.handOver();
  await old.engine.park();
  await until(() => !groupAlive(check.runs()[0]!));
  const stopped = (await old.store.load("T1"))!;
  expect([stopped.status, stopped.rounds, stopped.failure]).toEqual(["working", undefined, undefined]);

  // A second reload part way through the checks keeps the hand-in too.
  const next = engineOn(repo, sup.start, workflow);
  await next.engine.resume(sup.live(next.engine));
  await until(() => check.runs().length === 2);
  const third = await reload(repo, next, sup, workflow);
  await until(() => check.runs().length === 3);
  expect(sup.held.filter((h) => h.meta.role === "review")).toHaveLength(0);
  check.release();
  await until(() => sup.held.some((h) => h.meta.role === "review"));
  expect(worker.prompts).toHaveLength(1);
  expect(worker.closed).toBe(false);
  expect((await third.store.load("T1"))!.rounds).toBeUndefined();
});

test("a handover stops a review fix's check, and the fix goes to review only once the check passes", async () => {
  const repo = await tempRepo();
  const check = await gated();
  check.release();
  const workflow: Partial<Workflow> = { ...checksOf(check.command), reviewers: [{ agent: "claude" }] };
  let verdicts = 0;
  const sup = supervisor(async (h, text) => {
    if (await specsOnly(h, text)) return true;
    if (h.meta.role === "implement") {
      if (h.prompts.length > 1) check.hold();
      await build(h);
      return true;
    }
    if (verdicts++) return false;
    await callTool(h.o, "submit_verdict", verdictArgs("changes"));
    return true;
  });
  const old = engineOn(repo, sup.start, workflow);
  await old.engine.createTask(task);
  await until(() => check.runs().length === 2);
  const worker = sup.of("worker");
  const reviewer = sup.held.find((h) => h.meta.role === "review")!;
  const next = await reload(repo, old, sup, workflow);
  await until(() => check.runs().length === 3);
  expect(reviewer.prompts).toHaveLength(1);
  check.release();
  await until(() => reviewer.prompts.length === 2);
  expect(worker.prompts).toHaveLength(2);
  expect(worker.closed).toBe(false);
  expect((await next.store.load("T1"))!.rounds).toBe(1);
});

test("a check stopped on the base commit leaves no trace", async () => {
  const repo = await tempRepo();
  const check = await gated();
  // Fails at once in the worktree, where the worker's a.txt is. On the base it waits.
  const workflow: Partial<Workflow> = {
    done: {
      checks: [`test ! -f a.txt && { ${check.command}; }`],
      criteria: [],
      docsToKeepCurrent: [],
      checkRetries: 0,
    },
  };
  const sup = supervisor(specsOnly);
  const old = engineOn(repo, sup.start, workflow);
  await old.engine.createTask(task);
  await until(() => !!sup.of("worker")?.running);
  const worker = sup.of("worker");
  await build(worker);
  sup.end(worker);
  await until(() => check.runs().length === 1);
  await old.engine.handOver();
  await old.engine.park();
  const saved = (await old.store.load("T1"))!;
  expect([saved.status, saved.rounds, saved.failure]).toEqual(["working", undefined, undefined]);
  expect(worker.prompts).toHaveLength(1);
  expect(await old.store.list()).toHaveLength(1);
  expect(existsSync(join(repo, ".orbit/state/worktrees/T1-base"))).toBe(false);

  // Run again, it passes on the base, so the failure is the task's.
  check.release();
  const next = engineOn(repo, sup.start, workflow);
  await next.engine.resume(sup.live(next.engine));
  await until(() => worker.prompts.length === 2);
  expect(worker.prompts[1]).toContain("checks failed");
  expect((await next.store.load("T1"))!.rounds).toBe(1);
});

test("a proof stopped by a handover writes no result, and the round keeps its record of the commit", async () => {
  const repo = await tempRepo();
  const check = await gated();
  const workflow: Partial<Workflow> = {
    proof: {
      command: `${check.command}; test -f b.txt || { echo "(fail) no b.txt"; exit 1; }`,
      testFiles: ["a.txt"],
      exemptCommitTypes: [],
    },
  };
  // The build stage waits for your approval, so no review clears the round's record.
  workflow.lifecycle = withStages({
    ...defaultWorkflow,
    spec: { ...defaultWorkflow.spec, advance: "auto" },
  }).lifecycle.map((s) => (s.kind === "build" ? { ...s, advance: "approve" as const } : s));
  const sup = supervisor(specsOnly);
  const old = engineOn(repo, sup.start, workflow);
  await old.engine.createTask({ ...task, owned: ["a.txt", "b.txt"] });
  await until(() => !!sup.of("worker")?.running);
  const worker = sup.of("worker");
  await Bun.write(join(worker.o.cwd, "b.txt"), "b\n");
  await build(worker);
  sup.end(worker);
  await until(() => check.runs().length === 1);
  await old.engine.handOver();
  await old.engine.park();
  expect(await old.store.read("T1", "proof.json")).toBeUndefined();
  check.release();
  const next = engineOn(repo, sup.start, workflow);
  await next.engine.resume(sup.live(next.engine));
  await until(() => next.status("T1") === "needs-you");
  expect(JSON.parse((await next.store.read("T1", "round.json"))!)).toEqual({ changed: true });
  expect(JSON.parse((await next.store.read("T1", "proof.json"))!).status).toBe("pass");
  expect(worker.prompts).toHaveLength(1);
});

test("a run_checks open at a handover is answered once the rest is done, and its run is stopped", async () => {
  const repo = await tempRepo();
  const check = await gated();
  const workflow = checksOf(check.command);
  const sup = supervisor(specsOnly);
  const old = engineOn(repo, sup.start, workflow);
  await old.engine.createTask(task);
  await until(() => !!sup.of("worker")?.running);
  const worker = sup.of("worker");
  await Bun.write(join(worker.o.cwd, "a.txt"), "a\n");
  const call = callTool(worker.o, "run_checks", {});
  await until(() => check.runs().length === 1);
  let handed = false;
  const work = old.engine.reload.begin("opening", "T9");
  const done = old.engine.handOver().then(() => {
    handed = true;
  });
  let answer: string | undefined;
  void call.then((r) => {
    answer = r.text;
  });
  await Bun.sleep(200);
  expect([handed, answer]).toEqual([false, undefined]);
  work();
  await done;
  expect((await call).text).toBe(
    "Orbit is reloading, so the checks were stopped and didn't finish. Call run_checks again.",
  );
  await until(() => !groupAlive(check.runs()[0]!));
});

for (const [real, then] of [
  [1, "reminded"],
  [4, "nudged"],
  [8, "stopped"],
] as const) {
  test(`after a reload, replayed run_checks don't count, and a worker with ${real} finished since is ${then}`, async () => {
    const repo = await tempRepo();
    const workflow = checksOf("true");
    const sup = supervisor(specsOnly);
    const old = engineOn(repo, sup.start, workflow);
    await old.engine.createTask(task);
    await until(() => !!sup.of("worker")?.running);
    const worker = sup.of("worker");
    const ended = (id: string, seen?: true) =>
      worker.onEvent({
        kind: "tool",
        id,
        title: "orbit: run_checks",
        input: {},
        status: "completed",
        ...(seen ? { seen } : {}),
      });
    await Bun.write(join(worker.o.cwd, "a.txt"), "a\n");
    await old.engine.handOver();
    // The old engine's own reload answer. The next engine hears of these calls only from the replay.
    for (let i = 0; i < 9; i++)
      expect((await callTool(worker.o, "run_checks", {})).text).toStartWith("Orbit is reloading");
    await old.engine.park();
    const next = engineOn(repo, sup.start, workflow);
    await next.engine.resume(sup.live(next.engine));
    for (let i = 0; i < 9; i++) ended(`before-${i}`, true);
    // Refused by the supervisor while no engine was there.
    for (let i = 0; i < 9; i++) ended(`refused-${i}`);
    for (let i = 0; i < real; i++) {
      expect((await callTool(worker.o, "run_checks", {})).text).toContain("passed");
      ended(`real-${i}`);
    }
    sup.end(worker);
    if (then === "stopped") {
      await until(() => next.status("T1") === "blocked");
      expect((await next.store.load("T1"))!.note).toContain(`ran "orbit: run_checks" 8 times with the same input`);
      return;
    }
    await until(() => worker.prompts.length === 2);
    expect(worker.prompts[1]).toContain(
      then === "nudged" ? "same tool call" : "You ended without calling submit_build.",
    );
  });
}

/** Two workers with their files written, one check slot, and a reload owed by a config change. ran: each command's runs, as "<worktree> <command>". */
async function owedReload(
  checks: (log: string, go: string) => string[],
  more: (repo: string) => Promise<Partial<Limits>> = async () => ({}),
) {
  const repo = await tempRepo();
  const dir = tempDir("orbit-sets-");
  const [ranFile, go] = [join(dir, "ran"), join(dir, "go")];
  const ran = () => (existsSync(ranFile) ? readFileSync(ranFile, "utf8").trim().split("\n") : []);
  const workflow: Partial<Workflow> = { done: { checks: checks(ranFile, go), criteria: [], docsToKeepCurrent: [] } };
  const sup = supervisor(specsOnly);
  const limits = { workers: 3, checkSlots: 1, ...(await more(repo)) };
  const old = engineOn(repo, sup.start, workflow, forge, limits);
  for (const f of ["a.txt", "b.txt"])
    await old.engine.createTask({ title: `Add ${f}`, brief: `Make ${f}`, owned: [f] });
  const worker = (id: string) => sup.held.find((h) => h.meta.role === "implement" && h.meta.task === id && !h.closed);
  await until(() => !!worker("T1")?.running && !!worker("T2")?.running);
  for (const [id, f] of [
    ["T1", "a.txt"],
    ["T2", "b.txt"],
  ] as const)
    await Bun.write(join(worker(id)!.o.cwd, f), "x\n");
  const handIn = async (id: string) => {
    await callTool(worker(id)!.o, "submit_build", { summary: "Done." });
    sup.end(worker(id)!);
  };
  const own = new ConfigReload(old.engine.reload, { quietMs: 0 });
  /** The old engine's handover, once the reload starts. */
  let handed: Promise<void> | undefined;
  /** user: how long the user holds the reload up. */
  const state = { user: 0 };
  own.attach({
    start: () => {
      own.end();
      handed = old.engine.handOver();
    },
    userWait: () => state.user,
  });
  const carryOn = async (config = workflow) => {
    await handed;
    await old.engine.park();
    const next = engineOn(repo, sup.start, config, forge, limits);
    await next.engine.resume(sup.live(next.engine));
    return next;
  };
  return {
    sup,
    old,
    worker,
    ranFile,
    ran,
    own,
    state,
    handIn,
    carryOn,
    started: () => !!handed,
    release: () => writeFileSync(go, ""),
  };
}
const lineOf = (log: string, name: string) => `echo "$(basename "$PWD") ${name}" >> ${log}`;
const twoChecks = (log: string, go: string) => [
  `${lineOf(log, "one")}; while [ ! -f ${go} ]; do sleep 0.05; done`,
  lineOf(log, "two"),
];

for (const how of ["a hand-in", "run_checks"] as const)
  test(`a config change's reload waits for the whole of ${how}'s set, and holds another task's set that's in line for the only slot`, async () => {
    const t = await owedReload(twoChecks);
    const call = how === "run_checks" ? callTool(t.worker("T1")!.o, "run_checks", {}) : void (await t.handIn("T1"));
    await until(() => t.ran().length === 1);
    await t.handIn("T2");
    await Bun.sleep(300);
    expect(t.own.request("it")).toBe("Orbit will reload by itself to apply it, once T1's checks finish.");
    // One that asks now is held too, with a place in no line.
    await Bun.sleep(300);
    expect([t.started(), t.ran()]).toEqual([false, ["T1 one"]]);
    t.release();
    await until(t.started);
    expect(t.ran()).toEqual(["T1 one", "T1 two"]);
    const next = await t.carryOn();
    if (call) expect((await call).text).toContain("passed");
    await until(() => t.ran().length === 4);
    await until(() => t.sup.held.some((h) => h.meta.role === "review" && h.meta.task === "T2"));
    expect(t.ran()).toEqual(["T1 one", "T1 two", "T2 one", "T2 two"]);
    // The held set was no failure, and neither worker was asked again.
    const held = (await next.store.load("T2"))!;
    expect([held.rounds, held.failure]).toEqual([undefined, undefined]);
    expect([t.worker("T1")!.prompts.length, t.worker("T2")!.prompts.length]).toEqual([1, 1]);
    if (!call) return;
    // The hand-in after it reuses the run the reload waited for.
    await t.handIn("T1");
    await until(() => t.sup.held.some((h) => h.meta.role === "review" && h.meta.task === "T1"));
    expect(t.ran()).toHaveLength(4);
  });

for (const what of ["the machine", "a slot another Orbit has"] as const)
  test(`a check waiting for ${what} is no failure when its set is held as the reload starts`, async () => {
    const m = fakeMachine();
    let free = async () => {
      await m.roomy();
    };
    const t = await owedReload(twoChecks, async (repo) => {
      if (what === "the machine") return { machine: m.machine };
      const home = tempDir("orbit-home-");
      const [other, places] = [
        await Places.open({ home, repo: "/other", max: 5 }),
        await Places.open({ home, repo, max: 5 }),
      ];
      onTestFinished(() => {
        other.close();
        places.close();
        setCheckSlots(1);
      });
      expect(other.takeCheck("theirs", 1)).toBe(true);
      free = async () => other.giveCheck("theirs");
      return { places };
    });
    onTestFinished(() => setCheckSlots(1));
    if (what === "the machine") await m.lowMemory();
    t.release();
    await t.handIn("T1");
    await Bun.sleep(500);
    // The user was typing, so nothing is held until the moment the reload starts.
    t.state.user = Infinity;
    t.own.request("it");
    t.own.userChanged();
    await Bun.sleep(100);
    expect([t.started(), t.ran()]).toEqual([false, []]);
    t.state.user = 0;
    t.own.userChanged();
    expect(t.started()).toBe(true);
    await free();
    const next = await t.carryOn();
    await until(() => t.sup.held.some((h) => h.meta.role === "review" && h.meta.task === "T1"));
    expect(t.ran()).toEqual(["T1 one", "T1 two"]);
    const task = (await next.store.load("T1"))!;
    expect([task.status, task.rounds, task.failure]).toEqual(["working", undefined, undefined]);
    expect(t.worker("T1")!.prompts).toHaveLength(1);
  });

for (const result of ["passed", "failed"] as const)
  test(`a run_checks that ${result} between two calls answers the next one after the reload, and isn't run again`, async () => {
    const t = await owedReload(
      (log, go) => [twoChecks(log, go)[0]!, `${lineOf(log, "two")}; ${result === "passed" ? "true" : "false"}`],
      async () => ({ runChecksWait: 100 }),
    );
    const call = async () => (await callTool(t.worker("T1")!.o, "run_checks", {})).text;
    expect(await call()).toContain("still running");
    await until(() => t.ran().length === 1);
    t.own.request("it");
    t.release();
    await until(t.started);
    await t.carryOn();
    expect(await call()).toContain(result);
    expect(t.ran()).toEqual(["T1 one", "T1 two"]);
    // It's answered once. The next call is a new run.
    await call();
    await until(() => t.ran().length === 4);
  });

test("a failed run_checks handed on to a call doesn't stand for the checks at a hand-in", async () => {
  const t = await owedReload(
    (log, go) => [twoChecks(log, go)[0]!, `${lineOf(log, "two")}; test -f ${log}.fixed`],
    async () => ({ runChecksWait: 100 }),
  );
  expect((await callTool(t.worker("T1")!.o, "run_checks", {})).text).toContain("still running");
  t.own.request("it");
  t.release();
  await until(t.started);
  await t.carryOn();
  writeFileSync(`${t.ranFile}.fixed`, "");
  await t.handIn("T1");
  await until(() => t.sup.held.some((h) => h.meta.role === "review" && h.meta.task === "T1"));
  expect(t.ran()).toHaveLength(4);
});

test("a run_checks that passed before a config change's reload doesn't stand for checks the change replaced", async () => {
  const t = await owedReload(twoChecks);
  t.release();
  expect((await callTool(t.worker("T1")!.o, "run_checks", {})).text).toContain("passed");
  t.own.request("it");
  await until(t.started);
  const log = join(tempDir("orbit-sets-"), "ran");
  await t.carryOn({ done: { checks: [lineOf(log, "new")], criteria: [], docsToKeepCurrent: [] } });
  await t.handIn("T1");
  await until(() => existsSync(log));
  expect(readFileSync(log, "utf8")).toBe("T1 new\n");
});

test("a failed check's rerun and its run on the base are part of the set, and its fix prompt goes out after the reload with no check run again", async () => {
  // It fails where a.txt is, so it passes on the base.
  const t = await owedReload((log, go) => [
    `${lineOf(log, "one")}; while [ ! -f ${go} ]; do sleep 0.05; done; test ! -f a.txt`,
  ]);
  await t.handIn("T1");
  await until(() => t.ran().length === 1);
  t.own.request("it");
  await t.handIn("T2");
  t.release();
  await until(t.started);
  expect(t.ran()).toEqual(["T1 one", "T1 one", "T1-base one"]);
  const next = await t.carryOn();
  await until(() => t.worker("T1")!.prompts.length === 2);
  expect(t.worker("T1")!.prompts[1]).toContain("Orbit's checks failed");
  await until(() => t.ran().length === 4);
  expect(t.ran()[3]).toBe("T2 one");
  expect((await next.store.load("T1"))!.rounds).toBe(1);
});

test("held checks run in the same Orbit once they're let go", async () => {
  const t = await owedReload(twoChecks);
  t.release();
  t.old.engine.reload.holdChecks(true);
  await t.handIn("T1");
  await Bun.sleep(300);
  expect(t.ran()).toEqual([]);
  t.old.engine.reload.holdChecks(false);
  await until(() => t.ran().length === 2);
});

test("a small task's brief check stopped by a handover is run again, with no spec agent", async () => {
  const repo = await tempRepo();
  const check = await gated();
  const workflow: Partial<Workflow> = { spec: { ...defaultWorkflow.spec, advance: "auto", checks: [check.command] } };
  const sup = supervisor(specsOnly);
  const old = engineOn(repo, sup.start, workflow);
  await old.engine.createTask({ ...task, brief: specMarkdown(["a.txt"]), small: true });
  await until(() => check.runs().length === 1);
  await old.engine.handOver();
  await old.engine.park();
  check.release();
  const next = engineOn(repo, sup.start, workflow);
  await next.engine.resume(sup.live(next.engine));
  await until(() => !!sup.of("worker")?.running);
  expect(sup.held.filter(isSpec)).toHaveLength(0);
});

test("a spec agent's stopped check runs again in its session, with no new prompt", async () => {
  const repo = await tempRepo();
  const check = await gated();
  const workflow: Partial<Workflow> = { spec: { ...defaultWorkflow.spec, advance: "auto", checks: [check.command] } };
  const sup = supervisor(specsOnly);
  const old = engineOn(repo, sup.start, workflow);
  await old.engine.createTask(task);
  await until(() => check.runs().length === 1);
  const spec = sup.of("spec agent");
  await old.engine.handOver();
  await old.engine.park();
  check.release();
  const next = engineOn(repo, sup.start, workflow);
  await next.engine.resume(sup.live(next.engine));
  await until(() => !!sup.of("worker")?.running);
  expect(spec.prompts).toHaveLength(1);
});

test("a worker resolving a rebase conflict: the merge picks up where the rebase stopped", async () => {
  const repo = await tempRepo();
  // A plain repo as origin, so the other change is just a commit there.
  const origin = tempDir("orbit-origin-");
  await $`git clone -q ${repo} ${origin} && git config user.email t@t && git config user.name t`.cwd(origin);
  await $`git config --unset url.${join(repo, ".git")}.insteadOf && git config url.${origin}.insteadOf ${GITHUB}`.cwd(
    repo,
  );
  const sup = supervisor(async (h, text) => {
    if (await specsOnly(h, text)) return true;
    if (h.meta.role === "review") {
      await callTool(h.o, "submit_verdict", verdictArgs());
      return true;
    }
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
  const next = engineOn(
    repo,
    sup.start,
    {},
    {
      ...forge,
      open: async (_cwd, branch) => {
        opened.push(branch);
        return "https://example.test/pr/1";
      },
    },
  );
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

test("a handover stops the checks after a rebase, and they run again before the branch is pushed", async () => {
  const repo = await tempRepo();
  const check = await gated();
  check.release();
  const workflow = checksOf(check.command);
  // A plain repo as origin, so the other change is just a commit there.
  const origin = tempDir("orbit-origin-");
  await $`git clone -q ${repo} ${origin} && git config user.email t@t && git config user.name t`.cwd(origin);
  await $`git config --unset url.${join(repo, ".git")}.insteadOf && git config url.${origin}.insteadOf ${GITHUB}`.cwd(
    repo,
  );
  const sup = supervisor(async (h, text) => {
    if (await specsOnly(h, text)) return true;
    if (h.meta.role === "review") {
      await callTool(h.o, "submit_verdict", verdictArgs());
      return true;
    }
    if (h.prompts.length > 1) {
      check.hold();
      await Bun.write(join(h.o.cwd, "a.txt"), "both\n");
      await callTool(h.o, "submit_build", { summary: "Resolved." });
      return true;
    }
    // Someone else lands the same file while the worker builds.
    await $`echo theirs > a.txt && git add a.txt && git commit -qm theirs`.cwd(origin);
    await build(h);
    return true;
  });
  const opened: string[] = [];
  const prs = {
    ...forge,
    open: async (_cwd: string, branch: string) => {
      opened.push(branch);
      return "https://example.test/pr/1";
    },
  };
  const old = engineOn(repo, sup.start, workflow, prs);
  await old.engine.createTask(task);
  // The build's check, then the one after the rebase.
  await until(() => check.runs().length === 2);
  const worker = sup.of("worker");
  await old.engine.handOver();
  await old.engine.park();
  expect(opened).toHaveLength(0);
  const next = engineOn(repo, sup.start, workflow, prs);
  await next.engine.resume(sup.live(next.engine));
  await until(() => check.runs().length === 3);
  expect(opened).toHaveLength(0);
  check.release();
  await until(() => opened.length === 1);
  await until(() => next.status("T1") !== "working");
  expect(worker.prompts).toHaveLength(2);
});

test("a send-back's rebase whose checks a handover stopped still updates the open PR's branch and is reviewed afresh", async () => {
  const repo = await tempRepo();
  const origin = tempDir("orbit-origin-");
  await $`git clone -q ${repo} ${origin} && git config user.email t@t && git config user.name t`.cwd(origin);
  await $`git config --unset url.${join(repo, ".git")}.insteadOf && git config url.${origin}.insteadOf ${GITHUB}`.cwd(
    repo,
  );
  const check = await gated();
  check.release();
  const workflow: Partial<Workflow> = { ...checksOf(check.command), reviewers: [{ agent: "claude" }] };
  const sup = supervisor(async (h, text) => {
    if (await specsOnly(h, text)) return true;
    if (h.meta.role === "review") {
      await callTool(h.o, "submit_verdict", verdictArgs());
      return true;
    }
    // The first send-back stops the task at build, with its PR open. Main hasn't moved yet, so its rebase changes nothing.
    if (h.prompts.length === 2) {
      await callTool(h.o, "report_blocked", { reason: "stuck" });
      return true;
    }
    if (text.includes("conflict markers")) {
      check.hold();
      await Bun.write(join(h.o.cwd, "a.txt"), "both\n");
      await callTool(h.o, "submit_build", { summary: "Resolved." });
      return true;
    }
    await build(h);
    return true;
  });
  const prs = {
    ...forge,
    open: async (cwd: string, branch: string) => {
      await push(cwd, branch);
      return "https://example.test/pr/1";
    },
  };
  const old = engineOn(repo, sup.start, workflow, prs);
  await old.engine.createTask(task);
  await until(() => !!old.tasks.get("T1")?.pr && old.status("T1") !== "working");
  const reviews = () => sup.held.filter((h) => h.meta.role === "review");
  const branch = (await old.store.load("T1"))!.branch!;
  const onOrigin = () => $`git rev-parse ${branch}`.cwd(origin).text();

  await old.engine.sendBack("T1", "Again");
  await until(() => old.status("T1") === "blocked");
  await $`echo theirs > a.txt && git add a.txt && git commit -qm theirs`.cwd(origin);
  const runs = check.runs().length;
  await old.engine.sendBack("T1", "Once more");
  await until(() => check.runs().length === runs + 1);
  await old.engine.handOver();
  await old.engine.park();
  const before = await onOrigin();
  const earlier = reviews().length;

  const next = engineOn(repo, sup.start, workflow, prs);
  await next.engine.resume(sup.live(next.engine));
  await until(() => check.runs().length === runs + 2);
  expect(await onOrigin()).toBe(before);
  check.release();
  await until(() => reviews().length === earlier + 1);
  expect(reviews()[0]!.closed).toBe(true);
  expect(await $`git log --format=%s ${branch}`.cwd(origin).text()).toContain("theirs");
});

test("a retried review fix whose rebase checks a handover stopped is judged by a new reviewer", async () => {
  const repo = await tempRepo();
  const origin = tempDir("orbit-origin-");
  await $`git clone -q ${repo} ${origin} && git config user.email t@t && git config user.name t`.cwd(origin);
  await $`git config --unset url.${join(repo, ".git")}.insteadOf && git config url.${origin}.insteadOf ${GITHUB}`.cwd(
    repo,
  );
  const check = await gated();
  check.release();
  const workflow: Partial<Workflow> = { ...checksOf(check.command), reviewers: [{ agent: "claude" }] };
  let verdicts = 0;
  const sup = supervisor(async (h, text) => {
    if (await specsOnly(h, text)) return true;
    if (h.meta.role === "review") {
      if (verdicts++) return false;
      await callTool(h.o, "submit_verdict", verdictArgs("changes"));
      return true;
    }
    // The review fix stops the task at build, with the reviewer's session still open.
    if (h.prompts.length === 2) {
      await callTool(h.o, "report_blocked", { reason: "stuck" });
      return true;
    }
    if (text.includes("conflict markers")) {
      check.hold();
      await Bun.write(join(h.o.cwd, "a.txt"), "both\n");
      await callTool(h.o, "submit_build", { summary: "Resolved." });
      return true;
    }
    await build(h);
    return true;
  });
  const old = engineOn(repo, sup.start, workflow);
  await old.engine.createTask(task);
  await until(() => old.status("T1") === "blocked");
  const reviews = () => sup.held.filter((h) => h.meta.role === "review");
  await $`echo theirs > a.txt && git add a.txt && git commit -qm theirs`.cwd(origin);
  const runs = check.runs().length;
  await old.engine.decide(old.cards.findLast((c) => c.taskId === "T1")!.id, "approve");
  await until(() => check.runs().length === runs + 1);
  await old.engine.handOver();
  await old.engine.park();

  const next = engineOn(repo, sup.start, workflow);
  await next.engine.resume(sup.live(next.engine));
  await until(() => check.runs().length === runs + 2);
  check.release();
  await until(() => reviews().length === 2);
  expect(reviews()[0]!.closed).toBe(true);
  expect(reviews()[0]!.prompts).toHaveLength(1);
});

/** Two build stages with their own names, so a seat has a stage to belong to. */
const twoBuilds = (): Partial<Workflow> => {
  const runs = { agent: "claude" as const, checks: [], advance: "auto" as const };
  return {
    lifecycle: [
      { kind: "spec", name: "spec", ...runs },
      { kind: "build", name: "api", ...runs, model: "sonnet" },
      { kind: "build", name: "ui", ...runs, model: "haiku" },
      ...defaultWorkflow.lifecycle.slice(-2),
    ],
  };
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
    if (!theirs)
      old.store.patchState("T1", (s) => {
        s.seats!.worker!.stage = "api";
      });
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

const LIMITED = "Claude usage limit: Individual quota reached. Resets in 3h.";

test("a fix round that outlived a reload and then hit a usage limit waits with its findings", async () => {
  const repo = await tempRepo();
  const sup = supervisor(async (h, text) => {
    if (await specsOnly(h, text)) return true;
    if (h.meta.role === "implement" && h.prompts.length === 1) {
      await build(h);
      return true;
    }
    if (h.meta.role === "review") {
      await callTool(h.o, "submit_verdict", verdictArgs("changes"));
      return true;
    }
    return false;
  });
  const old = engineOn(repo, sup.start);
  await old.engine.createTask(task);
  await until(() => sup.of("worker")?.prompts.length === 2);
  const worker = sup.of("worker");
  const next = await reload(repo, old, sup);
  sup.end(worker, LIMITED);
  const t = await next.engine.moves.next("T1", (x) => !!x.limited);
  expect(t).toMatchObject({ stage: "build", step: "review", status: "queued", rounds: 1 });
  await until(() => next.cards.length === 1);
  await next.engine.decide(next.cards[0]!.id, "approve");
  await until(() => sup.of("worker")?.prompts.length === 1);
  expect(sup.of("worker").prompts[0]).toContain("The reviewers asked for changes.");
});

test("a spec revision that outlived a reload and then hit a usage limit is given your words again", async () => {
  const repo = await tempRepo();
  const workflow = { spec: { ...defaultWorkflow.spec } };
  const sup = supervisor(async (h, text) => h.prompts.length === 1 && specsOnly(h, text));
  const old = engineOn(repo, sup.start, workflow);
  await old.engine.createTask(task);
  await until(() => old.cards.length === 1);
  await old.engine.replySpec("T1", "Shorter");
  const spec = sup.of("spec agent");
  await until(() => spec.prompts.length === 2);
  const next = await reload(repo, old, sup, workflow);
  sup.end(spec, LIMITED);
  expect(await next.engine.moves.next("T1", (x) => !!x.limited)).toMatchObject({ stage: "spec", status: "queued" });
  await until(() => next.cards.length === 1);
  await next.engine.decide(next.cards[0]!.id, "approve");
  await until(() => spec.prompts.length === 3);
  expect(spec.prompts[2]).toContain("The user replied:\n\nShorter");
});

/** A dropped task whose worktree is kept for its uncommitted changes. Cleaning it up starts the queue early in resume(). */
async function keptWorktree(repo: string, h: ReturnType<typeof engineOn>, sup: ReturnType<typeof supervisor>) {
  const { id } = await h.engine.createTask({ title: "Old", brief: "Old", owned: ["old.txt"] });
  await until(() => !!workerOf(sup, id)?.running);
  await Bun.write(join(workerOf(sup, id)!.o.cwd, "old.txt"), "unsaved\n");
  await h.engine.dropTask(id, "Not needed");
  await until(() => workerOf(sup, id) === undefined);
  await h.engine.pump();
  const kept = (await h.store.load(id))!;
  expect(kept.status).toBe("dropped");
  expect(existsSync(kept.worktree!)).toBe(true);
}
const workerOf = (sup: ReturnType<typeof supervisor>, id: string) =>
  sup.held.find((h) => h.meta.role === "implement" && h.meta.task === id && !h.closed);
const queuedWith = (h: ReturnType<typeof engineOn>, id: string, note: string) =>
  until(() => h.tasks.get(id)?.status === "queued" && !!h.tasks.get(id)?.note?.includes(note));

test("a reload with a kept worktree starts no queued task over workers.max until the rejoined one gives up its slot", async () => {
  const repo = await tempRepo();
  const sup = supervisor(specsOnly);
  const limits = { workers: 1 };
  const old = engineOn(repo, sup.start, {}, forge, limits);
  await keptWorktree(repo, old, sup);
  const a = await old.engine.createTask(task);
  await until(() => !!workerOf(sup, a.id)?.running);
  const b = await old.engine.createTask({ title: "Add b", brief: "Make b", owned: ["b.txt"] });
  await queuedWith(old, b.id, "free worker");

  const next = await reload(repo, old, sup, {}, limits);
  // Every pump asked for so far has run.
  await next.engine.pump();
  expect((await next.store.load(b.id))!.status).toBe("queued");
  expect(workerOf(sup, b.id)).toBeUndefined();
  expect(workerOf(sup, a.id)!.prompts).toHaveLength(1);

  await next.engine.dropTask(a.id, "Not needed");
  await until(() => !!workerOf(sup, b.id)?.running);
});

test("a reload with a kept worktree keeps a queued task off the paths of a rejoined one", async () => {
  const repo = await tempRepo();
  const sup = supervisor(specsOnly);
  const limits = { workers: 3, startOverlappingTasks: false };
  const old = engineOn(repo, sup.start, {}, forge, limits);
  await keptWorktree(repo, old, sup);
  const a = await old.engine.createTask(task);
  await until(() => !!workerOf(sup, a.id)?.running);
  const b = await old.engine.createTask({ ...task, title: "Change a" });
  await queuedWith(old, b.id, a.id);

  const next = await reload(repo, old, sup, {}, limits);
  await next.engine.pump();
  expect(await next.store.load(b.id)).toMatchObject({
    status: "queued",
    note: `Waiting for ${a.id}, which owns some of the same paths.`,
  });
  expect(workerOf(sup, b.id)).toBeUndefined();

  await next.engine.dropTask(a.id, "Not needed");
  await until(() => !!workerOf(sup, b.id)?.running);
});

for (const startOverlappingTasks of [false, true]) {
  test(`after a restart, tasks that were building start before one that was only queued${startOverlappingTasks ? ", even when they share paths" : ""}`, async () => {
    const repo = await tempRepo();
    const sup = supervisor(specsOnly);
    const limits = { workers: startOverlappingTasks ? 2 : 1, startOverlappingTasks };
    const old = engineOn(repo, sup.start, {}, forge, limits);
    // Holds every worker while the lower ID is queued.
    const holders = [];
    for (let i = 0; i < limits.workers; i++)
      holders.push(await old.engine.createTask({ title: `Hold ${i}`, brief: "Hold", owned: [`hold${i}.txt`] }));
    for (const h of holders) await until(() => !!workerOf(sup, h.id)?.running);
    const waiting = await old.engine.createTask({ title: "Add b", brief: "Make b", owned: ["b.txt"] });
    await queuedWith(old, waiting.id, "free worker");
    const building = [];
    for (let i = 0; i < limits.workers; i++) {
      const t = await old.engine.createTask({ ...task, title: `Add a ${i}` });
      await queuedWith(old, t.id, "free worker");
      building.push(t);
    }
    // Saved as an Orbit that was killed leaves them: the later tasks working, the lower ID queued.
    await old.engine.handOver();
    for (const h of holders) await old.store.save({ ...(await old.store.load(h.id))!, status: "dropped" });
    for (const t of building)
      await old.store.save({ ...(await old.store.load(t.id))!, status: "working", stage: "build", note: undefined });
    for (const h of sup.held) h.closed = true;

    const next = engineOn(repo, sup.start, {}, forge, limits);
    await next.engine.resume();
    for (const t of building) await until(() => !!workerOf(sup, t.id)?.running);
    await next.engine.pump();
    expect((await next.store.load(waiting.id))!.status).toBe("queued");
    expect(workerOf(sup, waiting.id)).toBeUndefined();

    for (const t of building) await next.engine.dropTask(t.id, "Not needed");
    await until(() => !!workerOf(sup, waiting.id)?.running);
  });
}

test("a reload that lifts a halt finishes, and what the halt stopped waits for the rejoined task", async () => {
  const repo = await tempRepo();
  const sup = supervisor(specsOnly);
  const limits = { workers: 1 };
  const old = engineOn(repo, sup.start, {}, forge, limits);
  const a = await old.engine.createTask(task);
  await until(() => !!workerOf(sup, a.id)?.running);
  const b = await old.engine.createTask({ title: "Add b", brief: "Make b", owned: ["b.txt"] });
  await queuedWith(old, b.id, "free worker");
  await old.engine.handOver();
  await old.engine.park();
  await old.store.save({ ...(await old.store.load(b.id))!, status: "blocked", halted: true });

  const next = engineOn(repo, sup.start, {}, forge, limits);
  await next.engine.resume(sup.live(next.engine));
  await next.engine.pump();
  expect((await next.store.load(b.id))!.status).toBe("queued");
  expect(workerOf(sup, b.id)).toBeUndefined();
  await next.engine.dropTask(a.id, "Not needed");
  await until(() => !!workerOf(sup, b.id)?.running);
});

test("the queue still starts when resume() fails", async () => {
  const repo = await tempRepo();
  const sup = supervisor(specsOnly);
  const { engine, store } = engineOn(repo, sup.start);
  const planQuestion = store.planQuestion;
  store.planQuestion = () => {
    throw new Error("unreadable");
  };
  await expect(engine.resume()).rejects.toThrow("unreadable");
  store.planQuestion = planQuestion;
  const { id } = await engine.createTask(task);
  await until(() => !!workerOf(sup, id)?.running);
});

/** One worker slot, so a task sent back while T2 holds it waits in the queue. */
const oneWorker = { workers: 1 };
const NOTE = "Use a tab, not a space";
const promptsWith = (sup: ReturnType<typeof supervisor>, note: string) =>
  sup.held
    .filter((h) => h.meta.role === "implement")
    .flatMap((h) => h.prompts)
    .filter((p) => p.includes(note));
/** Orbit quits, taking every session with it, and a new one starts on the same repo. */
async function restart(
  repo: string,
  old: ReturnType<typeof engineOn>,
  sup: ReturnType<typeof supervisor>,
  workflow: Partial<Workflow> = {},
) {
  old.engine.closeAll();
  for (const h of sup.held) h.closed = true;
  const next = engineOn(repo, sup.start, workflow, forge, oneWorker);
  await next.engine.resume();
  return next;
}
/** Restarts while T1's worker is mid-turn: its new session isn't given the note again. */
async function restartMidTurn(
  repo: string,
  old: ReturnType<typeof engineOn>,
  sup: ReturnType<typeof supervisor>,
  workflow: Partial<Workflow> = {},
) {
  const next = await restart(repo, old, sup, workflow);
  await until(() => !!workerOf(sup, "T1")?.running);
  expect(promptsWith(sup, NOTE)).toHaveLength(1);
  next.engine.closeAll();
}

for (const stop of ["build", "review"] as const)
  test(`a task sent back from ${stop} gets its note after a full restart in the queue, once`, async () => {
    const repo = await tempRepo();
    let stopping = true;
    const sup = supervisor(async (h, text) => {
      if (await specsOnly(h, text)) return true;
      if (!stopping || h.meta.task !== "T1") return false;
      if (h.meta.role === "implement" && stop === "review") await build(h);
      else await callTool(h.o, "report_blocked", { reason: "stuck" });
      return true;
    });
    const old = engineOn(repo, sup.start, {}, forge, oneWorker);
    await old.engine.createTask(task);
    await until(() => old.status("T1") === "blocked");
    expect((await old.store.load("T1"))!.stage).toBe(stop);
    stopping = false;
    await old.engine.createTask({ title: "Add b", brief: "Make b", owned: ["b.txt"] });
    await until(() => !!workerOf(sup, "T2")?.running);
    await old.engine.sendBack("T1", NOTE);
    await queuedWith(old, "T1", "free worker");
    const before = sup.held.length;

    const next = await restart(repo, old, sup);
    await until(() => !!workerOf(sup, "T2")?.running);
    expect((await next.store.load("T1"))!.status).toBe("queued");
    await next.engine.dropTask("T2", "Not needed");
    const first = () => sup.held.slice(before).find((h) => h.meta.task === "T1" && h.running);
    await until(() => !!first());
    expect(first()!.meta.role).toBe("implement");
    expect(first()!.prompts[0]).toContain(NOTE);
    expect(promptsWith(sup, NOTE)).toHaveLength(1);
    expect((await next.store.load("T1"))!.sentBack).toBe(1);
    await restartMidTurn(repo, next, sup);
  });

test("a note carried through a stage's approval reaches the worker after a reload in the queue, once", async () => {
  const repo = await tempRepo();
  const runs = { agent: "claude" as const, checks: [] };
  const workflow: Partial<Workflow> = {
    lifecycle: [
      { kind: "spec", name: "spec", ...runs, advance: "auto" },
      { kind: "report", name: "research", ...runs, advance: "approve" },
      { kind: "build", name: "build", ...runs, advance: "auto" },
      { kind: "review", name: "review", reviewers: [{ agent: "claude" }], maxReviews: 3, checks: [], advance: "auto" },
      { kind: "merge", name: "merge", policy: defaultWorkflow.merge },
    ],
  };
  const sup = supervisor(async (h, text) => {
    if (await specsOnly(h, text)) return true;
    // T2's report never ends, so it holds the slot.
    if (h.meta.task !== "T1" || h.meta.role !== "research") return false;
    await callTool(h.o, "submit_report", { report: "NOTES" });
    return true;
  });
  const asked = (h: ReturnType<typeof engineOn>) =>
    h.cards.filter((c) => c.taskId === "T1" && c.id.includes("-stage-"));
  const old = engineOn(repo, sup.start, workflow, forge, oneWorker);
  await old.engine.createTask(task);
  await until(() => asked(old).length === 1);
  await old.engine.sendBack("T1", NOTE);
  await until(() => asked(old).length === 2);
  await old.engine.createTask({ title: "Add b", brief: "Make b", owned: ["b.txt"] });
  await until(() => sup.held.some((h) => h.meta.task === "T2" && h.meta.role === "research" && !!h.running));
  await old.engine.decide(asked(old)[1]!.id, "approve");
  await queuedWith(old, "T1", "free worker");

  const next = await reload(repo, old, sup, workflow, oneWorker);
  await next.engine.pump();
  expect((await next.store.load("T1"))!.status).toBe("queued");
  expect(promptsWith(sup, NOTE)).toHaveLength(0);
  await next.engine.dropTask("T2", "Not needed");
  await until(() => !!workerOf(sup, "T1")?.running);
  expect(workerOf(sup, "T1")!.prompts[0]).toContain(NOTE);
  expect(promptsWith(sup, NOTE)).toHaveLength(1);
  await restartMidTurn(repo, next, sup, workflow);
});

/** T1 sent back from this stage with NOTE, in a rebase whose conflict its worker is resolving: main changed the same file while T1 was stopped. */
async function sentBackInConflict(from: "build" | "merge") {
  const repo = await tempRepo();
  const origin = tempDir("orbit-origin-");
  await $`git clone -q ${repo} ${origin} && git config user.email t@t && git config user.name t`.cwd(origin);
  await $`git config --unset url.${join(repo, ".git")}.insteadOf && git config url.${origin}.insteadOf ${GITHUB}`.cwd(
    repo,
  );
  let first = true;
  const sup = supervisor(async (h, text) => {
    if (await specsOnly(h, text)) return true;
    if (h.meta.role === "review") {
      await callTool(h.o, "submit_verdict", verdictArgs());
      return true;
    }
    if (h.meta.role !== "implement" || !first) return false;
    first = false;
    await Bun.write(join(h.o.cwd, "a.txt"), "ours\n");
    if (from === "merge") await callTool(h.o, "submit_build", { summary: "Done." });
    else await callTool(h.o, "report_blocked", { reason: "stuck" });
    return true;
  });
  const prs: Forge = {
    ...forge,
    open: async (cwd, branch) => {
      await push(cwd, branch);
      return "https://example.test/pr/1";
    },
  };
  const old = engineOn(repo, sup.start, {}, prs, oneWorker);
  await old.engine.createTask(task);
  // The forge can't read the PR, so a task at merge stops there too.
  await until(() => old.status("T1") === "blocked" || old.status("T1") === "needs-you");
  expect((await old.store.load("T1"))!.stage).toBe(from);
  await $`echo theirs > a.txt && git add a.txt && git commit -qm theirs`.cwd(origin);
  await old.engine.sendBack("T1", NOTE);
  const resolving = () => {
    const h = workerOf(sup, "T1");
    return h?.running && h.prompts.at(-1)!.includes("conflict markers") ? h : undefined;
  };
  await until(() => !!resolving());
  expect(promptsWith(sup, NOTE)).toHaveLength(0);
  const rebaseOwed = async () => !!(await old.store.read("T1", "rebase-due.json"));
  expect(await rebaseOwed()).toBe(true);
  return { repo, sup, old, resolving, rebaseOwed };
}

for (const from of ["build", "merge"] as const)
  for (const how of ["a reload", "a full restart"] as const)
    test(`a task sent back from ${from} gets its note in the turn after its rebase's conflict turn, once, with ${how} during the conflict turn`, async () => {
      const { repo, sup, old, resolving, rebaseOwed } = await sentBackInConflict(from);
      const next = how === "a reload" ? await reload(repo, old, sup, {}, oneWorker) : await restart(repo, old, sup);
      await until(() => !!resolving());
      const h = resolving()!;
      await Bun.write(join(h.o.cwd, "a.txt"), "both\n");
      await callTool(h.o, "submit_build", { summary: "Resolved." });
      sup.end(h);
      await until(() => promptsWith(sup, NOTE).length === 1);
      expect(sup.held.flatMap((x) => x.prompts).filter((p) => p.includes("conflict markers"))).toHaveLength(
        how === "a reload" ? 1 : 2,
      );
      expect(await rebaseOwed()).toBe(false);
      expect(next.store.nextJob("T1")).toBeUndefined();
      await restartMidTurn(repo, next, sup);
    });

for (const from of ["build", "merge"] as const)
  test(`a halt during the conflict turn of a task sent back from ${from} keeps the rebase and the note for when it's lifted`, async () => {
    const { repo, sup, old, resolving, rebaseOwed } = await sentBackInConflict(from);
    halt(repo);
    sup.end(resolving()!, "Stopped");
    await until(() => old.status("T1") === "blocked");
    expect(old.store.nextJob("T1")).toEqual({ job: { note: NOTE } });
    expect(await rebaseOwed()).toBe(true);
    lift(repo);
    await old.engine.lifted();
    await until(() => !!resolving());
    const h = resolving()!;
    await Bun.write(join(h.o.cwd, "a.txt"), "both\n");
    await callTool(h.o, "submit_build", { summary: "Resolved." });
    sup.end(h);
    await until(() => promptsWith(sup, NOTE).length === 1);
    old.engine.closeAll();
  });
