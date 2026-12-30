// A start: the screen that draws before tasks are restored, what it says while it waits, and what you do meanwhile.
import { afterEach, describe, expect, jest, onTestFinished, spyOn, test } from "bun:test";
import { $ } from "bun";
import { mkdirSync, readFileSync, realpathSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { stopLog } from "../src/log.ts";
import { startRuntime, type Runtime } from "../src/runtime.ts";
import { LABEL_MS, showWhileSlow } from "../src/starting.ts";
import type { SupervisorClient } from "../src/supervisor/client.ts";
import { Engine } from "../src/tasks/engine.ts";
import { TaskStore, type Task } from "../src/tasks/store.ts";
import { App, startingStatus } from "../src/tui/app.tsx";
import { headerRun } from "../src/tui/header.tsx";
import { createModel } from "../src/tui/model.ts";
import { restarter } from "../src/tui/run.tsx";
import { stageColour } from "../src/tui/theme.ts";
import { orchestratorSession, supervisor, until } from "./fixtures/orchestrator.ts";
import { skipOriginCheck } from "./fixtures/origin.ts";
import { hasPty, runOrbit } from "./fixtures/reload-run.ts";
import { closeRenders, headerOf, settle, still, testRender } from "./fixtures/tui.tsx";
import { tempDir } from "./temp.ts";

skipOriginCheck();
closeRenders();

const running: Runtime[] = [];
afterEach(() => {
  for (const r of running.splice(0)) r.stop();
  stopLog();
});

describe("a label for a slow step", () => {
  const label = (step: Promise<unknown>) => {
    jest.useFakeTimers();
    onTestFinished(() => void jest.useRealTimers());
    const said: boolean[] = [];
    showWhileSlow(step, (on) => said.push(on));
    return said;
  };
  /** Lets a settled promise's callbacks run. */
  const tick = async () => {
    for (let i = 0; i < 5; i++) await Promise.resolve();
  };

  test("a step that ends within 500ms says nothing", async () => {
    const step = Promise.withResolvers<void>();
    const said = label(step.promise);
    jest.advanceTimersByTime(LABEL_MS - 1);
    step.resolve();
    await tick();
    jest.advanceTimersByTime(5000);
    expect(said).toEqual([]);
  });

  test("one that ends just after its label shows keeps it for 500ms", async () => {
    const step = Promise.withResolvers<void>();
    const said = label(step.promise);
    jest.advanceTimersByTime(LABEL_MS);
    expect(said).toEqual([true]);
    step.resolve();
    await tick();
    jest.advanceTimersByTime(LABEL_MS - 1);
    expect(said).toEqual([true]);
    jest.advanceTimersByTime(1);
    expect(said).toEqual([true, false]);
  });

  test("one that's slower loses its label as it ends, even by failing", async () => {
    const step = Promise.withResolvers<void>();
    const said = label(step.promise);
    jest.advanceTimersByTime(3000);
    expect(said).toEqual([true]);
    step.reject(new Error("no"));
    await tick();
    expect(said).toEqual([true, false]);
  });
});

describe("what the screen says", () => {
  const app = async (width = 130) => {
    const model = createModel();
    const t = await testRender(
      () => <App model={model} agent="claude (opus)" onSubmit={() => {}} onQuit={() => {}} />,
      { width, height: 30 },
    );
    await settle(t);
    return { model, frame: () => t.captureCharFrame(), ...t };
  };

  test("the rule says the orchestrator is starting, the chat does once you've sent something, and then it's thinking", async () => {
    const t = await app();
    expect(t.frame()).toContain("claude (opus) · 0 tokens");
    t.model.setStarting("claude");
    await settle(t);
    expect(still(t.frame())).toContain("⠋ starting claude ");
    expect(t.frame()).not.toContain("tokens (");
    expect(t.frame()).not.toContain("claude (opus)");
    t.model.say("hello");
    t.model.setBusy(true);
    await settle(t);
    expect(t.frame()).toContain("claude (opus) · 0 tokens");
    expect(t.frame()).not.toContain("starting claude");
    expect(still(t.frame())).toMatch(/⠋ starting *(│|$)/m);
    t.model.setStarting(undefined);
    await settle(t);
    expect(still(t.frame())).toContain("⠋ thinking");
    expect(t.frame()).not.toContain("starting");
  });

  test("both spinners turn with no task working", async () => {
    const t = await app();
    t.model.setStarting("claude");
    t.model.setRestoring(true);
    const seen = { rule: new Set<string>(), header: new Set<string>() };
    for (let i = 0; i < 100 && (seen.rule.size < 2 || seen.header.size < 2); i++) {
      await Bun.sleep(20);
      await t.renderOnce();
      seen.rule.add(/(\S) starting claude/.exec(t.frame())?.[1] ?? "");
      seen.header.add(/(\S) restoring tasks/.exec(headerOf(t.frame()))?.[1] ?? "");
    }
    expect(seen.rule.size).toBeGreaterThan(1);
    expect(seen.header.size).toBeGreaterThan(1);
  });

  test("starting keeps to the room the rule has", () => {
    expect(startingStatus(40, "⠋", "claude")).toBe("⠋ starting claude");
    expect(startingStatus(19, "⠋", "claude")).toBe("⠋ starting claude");
    expect(startingStatus(18, "⠋", "claude")).toBe("⠋ starting");
    expect(startingStatus(11, "⠋", "claude")).toBe("⠋");
    expect(startingStatus(2, "⠋", "claude")).toBe("");
  });

  test("restoring tasks comes after reloading and before halted, in reloading's colour", () => {
    const s = { tokens: 100, halted: true, reloading: false, restoring: true, outOfDate: true, spinner: "⠋" };
    expect(headerRun(80, s)[0]).toEqual({ text: "⠋ restoring tasks", fg: stageColour.plan });
    expect(headerRun(80, { ...s, reloading: true })[0]).toEqual({ text: "⠋ reloading", fg: stageColour.plan });
    expect(headerRun(80, { ...s, restoring: false })[0]?.text).toBe("■ halted");
  });
});

const question = "Which one?\na) red\nb) blue";
const task = (id: string, more: Partial<Task>): Task =>
  ({ id, title: `Task ${id}`, stage: "review", status: "needs-you", owned: ["a.txt"], ...more }) as Task;

/** An Orbit under a supervisor whose restore has put the asks back but doesn't end until open() or fail(). unposted: it hasn't put them back yet either. */
async function held(
  o: { reloaded?: boolean; slowOrchestrator?: boolean; olderSupervisor?: boolean; unposted?: boolean } = {},
) {
  const dir = realpathSync(tempDir("orbit-start-"));
  await $`git init -q -b main . && git config user.email a@b.c && git config user.name a`.cwd(dir).quiet();
  const store = new TaskStore(dir);
  await store.save(task("T1", {}));
  await store.save(task("T2", { question: { id: "T2-question-a", text: question } }));
  await store.thread("T1", { kind: "say", from: "you", text: "An old line", at: 1 } as never);
  store.savePlanQuestion({ id: "plan-question-a", text: "Ship it?\na) yes\nb) no", at: 1 });
  const gate = Promise.withResolvers<void>();
  const engine = Engine.prototype as unknown as { restore(live: unknown[]): Promise<void> };
  const real = engine.restore;
  const posted = Promise.withResolvers<void>();
  const spy = spyOn(engine, "restore").mockImplementation(async function (this: unknown, live) {
    if (!o.unposted) await real.call(this as never, live);
    posted.resolve();
    await gate.promise;
    if (o.unposted) await real.call(this as never, live);
  });
  onTestFinished(() => spy.mockRestore());
  const events: string[] = [];
  const sup = supervisor(
    o.reloaded ? [orchestratorSession] : [],
    [],
    undefined,
    o.olderSupervisor ? "older" : undefined,
  );
  const agentUp = Promise.withResolvers<void>();
  if (!o.slowOrchestrator) agentUp.resolve();
  const start = sup.client.start;
  const client = {
    ...sup.client,
    welcome: { ...sup.client.welcome, mcp: "http://127.0.0.1:1" },
    async start(options: Parameters<typeof start>[0]) {
      await agentUp.promise;
      return start(options);
    },
    onMcpCall() {},
    async openPath() {},
    async closePath() {},
    reloading() {},
    ready: () => void events.push("ready"),
  } as unknown as SupervisorClient;
  const rt = await startRuntime({ cwd: dir, demo: false, home: dir, supervisor: client });
  running.push(rt);
  await posted.promise;
  const did = (name: "decide" | "switchLifecycle" | "changeModel" | "questionAnswered" | "planAnswered") => {
    const s = spyOn(rt.engine, name as "decide");
    s.mockImplementation((async (...args: unknown[]) => {
      events.push([name, ...args.slice(0, 2)].join(" "));
      return {};
    }) as never);
  };
  for (const n of ["decide", "switchLifecycle", "changeModel", "questionAnswered", "planAnswered"] as const) did(n);
  const ask = (id: string) => rt.model.waiting().find((m) => m.taskId === id)!;
  const lines = (event: string) =>
    readFileSync(join(dir, ".orbit/state/log.jsonl"), "utf8")
      .trim()
      .split("\n")
      .map((l) => JSON.parse(l))
      .filter((l) => l.event === event);
  return {
    dir,
    rt,
    sup,
    events,
    ask,
    lines,
    agentUp: () => agentUp.resolve(),
    async open() {
      gate.resolve();
      await rt.restored;
      await Bun.sleep(0);
    },
    fail: (e: Error) => gate.reject(e),
  };
}

describe("while tasks are restored", () => {
  test("the chat, tasks and threads are on screen, and agents' calls aren't let in", async () => {
    const o = await held();
    o.rt.model.notice("A saved line");
    const t = await testRender(() => <App model={o.rt.model} onSubmit={() => {}} onQuit={() => {}} />, {
      width: 140,
      height: 36,
    });
    await settle(t);
    expect(t.captureCharFrame()).toContain("A saved line");
    expect(t.captureCharFrame()).toContain("Ship it?");
    expect(t.captureCharFrame()).toContain("Task T1");
    o.rt.model.openThread("T1");
    await settle(t);
    expect(t.captureCharFrame()).toContain("An old line");
    expect(o.events).toEqual([]);
    await o.open();
    expect(o.events).toEqual(["ready"]);
  });

  test("a decision pressed twice takes effect once, after the restore", async () => {
    const o = await held();
    const { id } = o.ask("T1");
    const both = [o.rt.userDecide(id, "approve"), o.rt.userDecide(id, "approve")];
    await Bun.sleep(20);
    expect(o.events).toEqual([]);
    expect(o.ask("T1").answer).toBeUndefined();
    await o.open();
    const [first, second] = await Promise.all(both);
    expect(first?.id).toBe(id);
    expect(second).toBeUndefined();
    expect(o.events).toEqual(["ready", `decide ${id} approve`]);
  });

  test("a reply is in the thread at once and sent once, after the restore", async () => {
    const o = await held();
    await o.rt.ready;
    void o.rt.userReply("T1", "Try it the other way");
    await Bun.sleep(20);
    const said = () =>
      o.rt.model.state.threads.T1!.filter((e) => e.kind === "say" && e.text === "Try it the other way");
    expect(said()).toHaveLength(1);
    expect(o.sup.prompts).toEqual([]);
    await o.open();
    await until(() => o.sup.prompts.length === 1);
    expect(o.sup.prompts[0]).toContain("Try it the other way");
    expect(said()).toHaveLength(1);
  });

  test("an answer to a task's question given twice goes once, after the restore", async () => {
    const o = await held();
    await o.rt.ready;
    void o.rt.userReply("T2", "a");
    void o.rt.userReply("T2", "a");
    await Bun.sleep(20);
    expect(o.events).toEqual([]);
    await o.open();
    await until(() => o.sup.prompts.length === 1);
    expect(o.events).toEqual(["ready", "questionAnswered T2"]);
    o.sup.end();
    await o.rt.idle();
    expect(o.sup.prompts).toHaveLength(1);
  });

  test("an answer given before the restore has posted the task's question again still closes it, once", async () => {
    const o = await held({ unposted: true });
    await o.rt.ready;
    expect(o.ask("T2")).toBeUndefined();
    void o.rt.userReply("T2", "a");
    void o.rt.userReply("T2", "a");
    await Bun.sleep(20);
    expect(o.events).toEqual([]);
    await o.open();
    await until(() => o.sup.prompts.length === 1);
    expect(o.events).toEqual(["ready", "questionAnswered T2"]);
    expect(o.ask("T2")).toBeUndefined();
    expect(o.rt.model.state.messages.find((m) => m.taskId === "T2")?.answer).toMatchObject({
      kind: "reply",
      text: "a",
    });
    o.sup.end();
    await o.rt.idle();
    expect(o.sup.prompts).toHaveLength(1);
  });

  test("an answer to the plan question goes once, after the restore, and another message doesn't wait", async () => {
    const o = await held();
    await o.rt.ready;
    void o.rt.say("a) yes", undefined, true);
    void o.rt.say("a) yes", undefined, true);
    void o.rt.say("b) no", undefined, true);
    void o.rt.say("Something else");
    await until(() => o.sup.prompts.length === 1);
    expect(o.sup.prompts[0]).toContain("Something else");
    expect(o.rt.model.state.plan?.id).toBe("plan-question-a");
    expect(o.events).toEqual([]);
    o.sup.end();
    await o.open();
    await until(() => o.sup.prompts.length === 2);
    expect(o.sup.prompts[1]).toContain("a) yes");
    expect(o.rt.model.state.plan).toBeUndefined();
    o.sup.end();
    await o.rt.idle();
    expect(o.events).toEqual(["ready", "planAnswered"]);
    expect(o.sup.prompts).toHaveLength(2);
  });

  test("a lifecycle switch and a model pick for a task go after the restore", async () => {
    const o = await held();
    void o.rt.switchLifecycle("T1", "chore");
    void o.rt.pickModel({ agent: "claude", model: "opus", seat: { task: "T1", key: "worker" } } as never);
    await Bun.sleep(20);
    expect(o.events).toEqual([]);
    await o.open();
    await until(() => o.events.length === 3);
    expect(o.events).toEqual(["ready", "switchLifecycle T1 chore", "changeModel T1 worker"]);
  });

  test("/reload waits for the restore, then reloads", async () => {
    const o = await held();
    let reloaded = false;
    const done = o.rt.reload().then(() => (reloaded = true));
    await Bun.sleep(20);
    expect(reloaded).toBe(false);
    expect(o.rt.model.state.reloading).toBe(false);
    await o.open();
    await done;
    expect(o.rt.model.state.reloading).toBe(true);
  });

  for (const cancel of [false, true])
    test(
      cancel ? "/restart cancel ends a wait for the restore" : "/restart waits for the restore, then restarts",
      async () => {
        const o = await held();
        const quits: number[] = [];
        const notices: string[] = [];
        const restart = restarter({
          demo: false,
          rt: o.rt,
          notice: (t) => notices.push(t),
          isReloading: () => false,
          saveDraft: () => {},
          quit: async (code) => void quits.push(code),
        });
        const asked = restart(false);
        await Bun.sleep(20);
        expect(o.rt.restarting).toBe(false);
        if (cancel) await restart(true);
        await o.open();
        await asked;
        expect(quits).toEqual(cancel ? [] : [76]);
        expect(notices).toEqual(cancel ? ["Restart cancelled. Work carries on."] : []);
      },
    );

  test("once Orbit has stopped, a restore that ends lets nothing in and clears nothing up", async () => {
    const o = await held();
    const sweep = spyOn(o.rt.engine, "sweep");
    void o.rt.userDecide(o.ask("T1").id, "approve");
    o.rt.stop();
    await o.open();
    await Bun.sleep(20);
    expect(o.events).toEqual([]);
    expect(sweep).not.toHaveBeenCalled();
  });

  test("a restore that fails says why, and what you did meanwhile never goes", async () => {
    const o = await held();
    void o.rt.userDecide(o.ask("T1").id, "approve");
    o.fail(new Error("the restore broke"));
    await expect(o.rt.restored).rejects.toThrow("the restore broke");
    await Bun.sleep(20);
    expect(o.events).toEqual([]);
  });
});

test("a message sent before the orchestrator is ready goes by itself once it is", async () => {
  const o = await held({ slowOrchestrator: true });
  void o.rt.say("hello");
  await Bun.sleep(20);
  expect(o.sup.prompts).toEqual([]);
  expect(o.rt.model.state.busy).toBe(true);
  o.agentUp();
  await until(() => o.sup.prompts.length === 1);
  expect(o.sup.prompts[0]).toContain("hello");
});

test("each step's time is in the log once, and the clear-up comes after agents' calls are let in", async () => {
  const o = await held();
  const sweep = spyOn(o.rt.engine, "sweep").mockImplementation(async () => {
    o.events.push("sweep");
    return { removed: 0, kept: 0 };
  });
  await o.rt.ready;
  expect(sweep).not.toHaveBeenCalled();
  await o.open();
  expect(o.events).toEqual(["ready", "sweep"]);
  // The sandbox checks run in the background.
  await Bun.sleep(100);
  stopLog();
  const steps = o.lines("start_step");
  expect(steps.every((s) => s.src === "engine" && typeof s.ms === "number")).toBe(true);
  expect(steps.map((s) => s.step).sort()).toEqual([
    "auto_prune",
    "check_sandbox",
    "clear_worktrees",
    "first_queue",
    "read_tasks",
    "restore",
    "start_orchestrator",
  ]);
  expect(steps.find((s) => s.step === "start_orchestrator").resumed).toBe(false);
});

test("the orchestrator's own sandbox check is timed under an older supervisor, which can't make it as the session starts", async () => {
  const o = await held({ olderSupervisor: true });
  await o.rt.ready;
  await o.open();
  stopLog();
  const steps = o.lines("start_step").map((s) => s.step);
  expect(steps.filter((s) => s === "check_orchestrator_sandbox")).toHaveLength(1);
});

const pty = hasPty() ? test : test.skip;
/** Orbit in a terminal, with these files in its repo from the start. */
const started = async (files: string[], first = "the first screen") => {
  const o = runOrbit(undefined, (repo) => {
    for (const f of files) writeFileSync(join(repo, f), "");
    mkdirSync(join(repo, ".orbit/state"), { recursive: true });
  });
  await o.until(first, () => o.screen.modes.has("2004") && o.screen.text().includes("Tell the orchestrator"));
  return o;
};

pty(
  "a slow restore says so on the screen that's already up, and you can quit straight away",
  async () => {
    await using o = await started(["hold"]);
    await o.until("the label", () => o.screen.text().includes("restoring tasks"));
    expect(o.logged("start_step").some((s) => s.step === "restore")).toBe(false);
    await o.command("/quit");
    await o.until("the exit", () => o.child.exitCode !== null);
    await Bun.sleep(100);
    expect(o.screen.text()).toContain("SUPERVISOR EXIT 0");
    expect(o.screen.text()).not.toContain("Orbit didn't start");
    expect(o.normal()).toBe(true);
  },
  60_000,
);

pty(
  "a slow orchestrator says it's starting, on the rule and then in the chat, and gets the message sent meanwhile",
  async () => {
    await using o = await started(["late"]);
    await o.until("the label on the rule", () => o.screen.text().includes("starting claude"));
    expect(o.screen.text()).not.toContain("restoring");
    o.type("hello");
    await o.until("the message typed", () => o.screen.text().includes("hello"));
    o.type("\r");
    await o.until("the label in the chat", () => /[⠋⠙⠹⠸⠼⠴⠦⠧⠇⠏] starting *(│|$)/m.test(o.screen.text()));
    expect(o.screen.text()).not.toContain("starting claude");
    o.noFile("late");
    await o.until("the reply", () => o.screen.text().includes("Reply 1 line 12."));
    await o.until("no label", () => !o.screen.text().includes("starting"));
  },
  60_000,
);

pty(
  "a signal during a slow restore quits too",
  async () => {
    await using o = await started(["hold"]);
    o.child.kill("SIGTERM");
    await o.child.exited;
    await Bun.sleep(100);
    expect(o.screen.text()).not.toContain("Orbit didn't start");
    expect(o.normal()).toBe(true);
  },
  60_000,
);

pty(
  "a quick start says neither, and logs its first draw",
  async () => {
    await using o = await started([]);
    await o.until("the first draw logged", () => o.logged("start_step").some((s) => s.step === "first_draw"));
    await Bun.sleep(LABEL_MS * 2);
    const all = o.writes.map((w) => w.bytes).join("");
    expect(all).not.toContain("restoring");
    expect(all).not.toContain("starting");
  },
  60_000,
);

pty(
  "a restore that fails leaves the screen, prints why and offers to try again",
  async () => {
    await using o = await started(["hold", "fail"]);
    o.noFile("hold");
    await o.until("the error", () => o.screen.text().includes("Press Enter to try again"));
    await Bun.sleep(300);
    expect(o.screen.text()).toContain("the restore broke");
    expect(o.screen.text()).toContain("Orbit didn't start (exit 1)");
    expect(o.normal()).toBe(true);
    o.noFile("fail");
    o.type("\r");
    await o.until("Orbit back", () => o.logged("supervisor_child").length === 2 && o.screen.onAlt);
  },
  60_000,
);

pty(
  "a reload keeps the old picture while tasks are restored, with no label over it",
  async () => {
    await using o = await started([]);
    await o.quiet();
    await o.say("hello", "Reply 1 line 12.");
    const from = o.writes.length;
    o.file("hold");
    await o.command("/reload");
    await o.until("the swap", () => o.logged("supervisor_child").length === 2);
    await Bun.sleep(LABEL_MS * 3);
    expect(o.screen.text()).toContain("Reply 1 line 12.");
    expect(o.logged("reload_drawn")).toEqual([]);
    o.noFile("hold");
    await o.until("the new Orbit drawn", () => o.logged("reload_drawn").length === 1);
    await o.quiet();
    const wrote = o.writes
      .slice(from)
      .map((w) => w.bytes)
      .join("");
    expect(wrote).not.toContain("restoring");
    expect(wrote).not.toContain("starting");
  },
  60_000,
);
