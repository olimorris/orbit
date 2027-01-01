// What Orbit saves about each move is data, and the thread's view reads that. The sentences come from real moves, never typed here.
import { afterEach, expect, test } from "bun:test";
import { $ } from "bun";
import { join } from "node:path";
import { startRuntime, type Runtime } from "../src/runtime.ts";
import type { StageSessionOptions, StartAgent } from "../src/tasks/engine.ts";
import { TaskStore, type Task } from "../src/tasks/store.ts";
import type { Message, ThreadEvent } from "../src/tasks/thread.ts";
import { threadItems, type ThreadItem } from "../src/tui/thread/thread.tsx";
import { agent } from "./fixtures/orchestrator.ts";
import { skipOriginCheck } from "./fixtures/origin.ts";
import { callTool, ownedFrom, specMarkdown, verdictArgs } from "./fixtures/stage.ts";
import { initRepo } from "./repo.ts";
import { tempDir } from "./temp.ts";

skipOriginCheck();

const running: Runtime[] = [];
afterEach(() => {
  for (const r of running.splice(0)) r.stop();
});

const until = async (what: string, f: () => unknown) => {
  const end = Date.now() + 25_000;
  while (!(await f())) {
    if (Date.now() > end) throw new Error("timed out waiting for " + what);
    await Bun.sleep(20);
  }
};

const lifecycle = (when: string) => ({
  when,
  stages: [
    { kind: "spec", advance: "approve" },
    { kind: "build" },
    { kind: "review", reviewers: [{ agent: "claude", model: "opus" }], maxReviews: 20 },
    { kind: "merge", maxRisk: "low" },
  ],
});

/** Runs two tasks through every sort of move, and returns what Orbit saved of them. */
async function saved() {
  const dir = tempDir("orbit-ev-");
  await initRepo(dir);
  const level = (autonomy: string) => Bun.write(join(dir, ".orbit/config.json"), JSON.stringify({ autonomy }));
  await level("balanced");
  await Bun.write(
    join(dir, ".orbit/workflow.yaml"),
    JSON.stringify({
      defaultLifecycle: "feature",
      lifecycles: { feature: lifecycle("New"), bugfix: lifecycle("Broken") },
    }),
  );
  let builds = 0;
  let verdict: "approve" | "changes" = "changes";
  const start: StartAgent = async (o: StageSessionOptions) => ({
    async prompt(text: string) {
      if (o.meta!.role === "spec") await callTool(o, "submit_spec", { markdown: specMarkdown(ownedFrom(text)) });
      else if (o.meta!.role === "review") await callTool(o, "submit_verdict", verdictArgs(verdict));
      else {
        await Bun.write(join(o.cwd, "a.txt"), `${++builds}\n`);
        await callTool(o, "submit_build", { summary: "Built." });
      }
      o.onEvent({ kind: "done", stopReason: "end_turn" });
    },
    async cancel() {},
    close() {},
  });
  const r = await startRuntime({
    cwd: dir,
    demo: false,
    home: dir,
    agents: { start, orchestrator: async () => agent().session },
  });
  running.push(r);
  await r.ready;
  const { engine, model } = r;
  const store = new TaskStore(dir);
  /** Waits for the task to stop at review with a card of its own. */
  const stopped = (id: string) =>
    until(`${id} to stop at review`, async () => {
      const t = await store.load(id);
      return t?.stage === "review" && t.status === "needs-you" && card(id)?.stage === "review";
    });
  const ended = (id: string, status: string) =>
    until(`${id} to end`, async () => (await store.load(id))?.status === status);
  const card = (id: string) => model.waiting().find((m) => m.taskId === id);
  const make = (title: string) => engine.createTask({ title, brief: "Make a", owned: ["a.txt"] });

  await make("One");
  await until("the first spec", () => card("T1"));
  const first = card("T1")!.id;
  await engine.switchLifecycle("T1", "bugfix");
  await until("the second spec", () => card("T1") && card("T1")!.id !== first);
  await engine.decide(card("T1")!.id, "approve");

  // The reviewer always wants changes, so the task stops at review once its fix rounds are spent.
  await stopped("T1");
  await engine.waive("T1", "1. It works.", "Not worth it");
  const seats = await engine.openAgents("T1");
  if ("why" in seats) throw new Error(seats.why);
  await engine.changeModel("T1", seats.agents[0]!.key, { agent: "claude", model: "haiku" });
  // The orchestrator's reply to your message takes the place of its send-back's line.
  model.addThread("T1", { kind: "say", from: "you", text: "Fix it" });
  await engine.sendBack("T1", "Use tabs.\nThen run the tests.");
  model.addThread("T1", { kind: "say", from: "orchestrator", text: "Going back" });

  await stopped("T1");
  await level("hands-off");
  await engine.waive("T1", "1. It works.", "Still not worth it");
  await engine.sendBack("T1", "Use spaces.\nThen run the tests.");
  await level("balanced");

  await stopped("T1");
  verdict = "approve";
  await engine["sendBackForChecks"]((await store.load("T1"))!, ["ci"], "FAILING OUTPUT");
  await ended("T1", "done");

  await make("Two");
  await until("the second task's spec", () => card("T2"));
  await engine.dropTask("T2", "Not needed");
  await ended("T2", "dropped");

  // What's on disk, once every write has landed.
  const onDisk = () => store.threads();
  await until("the saves", async () => {
    const saved = await onDisk();
    return ["T1", "T2"].every((id) => saved[id]?.length === model.state.threads[id]!.length);
  });
  return {
    events: await onDisk(),
    messages: JSON.parse(JSON.stringify(model.state.messages)) as Message[],
    tasks: { T1: (await store.load("T1"))!, T2: (await store.load("T2"))! },
  };
}

type Saved = Awaited<ReturnType<typeof saved>>;
type Move = Extract<ThreadEvent, { kind: "move" }>;
const isMove = (e: ThreadEvent): e is Move => e.kind === "move";

/** Changes each of Orbit's own lines: a move, or an answer that dealt with a message. */
const rewrite = (events: ThreadEvent[], f: <T extends { text: string }>(line: T, n: number) => T): ThreadEvent[] =>
  events.map((e, n) =>
    e.kind === "move"
      ? f(e, n)
      : e.kind === "answer" && e.answer.kind === "handled"
        ? { ...e, answer: f(e.answer, n) }
        : e,
  );
const reworded = (events: ThreadEvent[]) => rewrite(events, (line, n) => ({ ...line, text: `Other words ${n}` }));
const withoutData = (events: ThreadEvent[]) =>
  rewrite(events, (line) => {
    const { what, note, outcome, ...rest } = line as typeof line & { what?: string; note?: string; outcome?: string };
    return rest as typeof line;
  });

const show = (s: Saved, id: "T1" | "T2", events: ThreadEvent[], quiet: boolean) =>
  threadItems(
    events,
    s.messages.filter((m) => m.taskId === id),
    [],
    undefined,
    true,
    quiet,
    s.tasks[id] as Task,
  );
/** An item without its sentence. An outcome keeps its words: they're saved apart. */
const shape = (i: ThreadItem) => (i.kind === "answered" || i.kind === "progress" ? { ...i, text: "" } : i);
const pathOf = (items: ThreadItem[]) => items.flatMap((i) => (i.kind === "outcome" && i.path ? [i.path] : []));

test("each move is saved with what happened, and the thread's view reads that and not the sentence", async () => {
  const s = await saved();
  const moves = [...s.events.T1!, ...s.events.T2!].filter(isMove);
  const of = (what: Move["what"]) => moves.filter((e) => e.what === what);

  // Every sort of move happened, and none was saved without its data.
  expect(of(undefined)).toEqual([]);
  expect([...new Set(moves.map((e) => e.what))].sort()).toEqual([
    "decided",
    "ended",
    "lifecycle",
    "model",
    "note",
    "sent-back",
    "stage",
  ]);
  expect(of("ended")).toMatchObject([
    { outcome: "done", note: s.tasks.T1.note },
    { outcome: "dropped", note: s.tasks.T2.note },
  ]);
  // One decided for you, then one of Orbit's own.
  // No matcher inside toMatchObject here: Bun writes it into the event it checks.
  const [forYou, orbits, ...rest] = of("sent-back").map((e) => (e.what === "sent-back" ? e.note : undefined));
  expect([forYou, rest]).toEqual(["Use spaces.", []]);
  expect(orbits).toContain("ci");
  // The orchestrator's own says why. The one decided for you leaves that to its line.
  const answers = s.events.T1!.flatMap((e) => (e.kind === "answer" && e.answer.what ? [e.answer] : []));
  expect(answers.map((a) => [a.kind, a.what, a.note])).toEqual([
    ["handled", "sent-back", "Use tabs."],
    ["handled", "sent-back", undefined],
  ]);

  for (const id of ["T1", "T2"] as const)
    for (const quiet of [false, true]) {
      const items = show(s, id, s.events[id]!, quiet);
      // The wording is free to change.
      expect(show(s, id, reworded(s.events[id]!), quiet).map(shape)).toEqual(items.map(shape));
      // Threads saved before the data look the same.
      expect(show(s, id, withoutData(s.events[id]!), quiet)).toEqual(items);
    }
  const items = show(s, "T1", s.events.T1!, false);
  const reasons = pathOf(items)[0]!.reasons.map((x) => x.text);
  // The review's own fix rounds come first: they have no send-back, so they give the finding.
  const [finding] = verdictArgs("changes").findings;
  expect(reasons.slice(0, -3).every((x) => x === finding!.replace(" ", ": "))).toBe(true);
  expect(reasons.slice(-3)).toEqual(["Use tabs.", "Use spaces.", orbits!]);
  expect(pathOf(show(s, "T1", reworded(s.events.T1!), false))[0]!.reasons.map((x) => x.text)).toEqual(reasons);
  expect(items.filter((i) => i.kind === "answered" && i.model)).toHaveLength(1);
  expect(items.filter((i) => i.kind === "answered" && i.keep)).toHaveLength(2);
});
