// One build stage's worker: what it runs, and whether a turn keeps its open session. The turns themselves are the engine's.
import { expect, test } from "bun:test";
import type { OfferedOption } from "../src/acp/session.ts";
import { PickWait, switchSession } from "../src/tasks/worker-seat.ts";
import { CODEX, HAIKU, OPUS, SONNET, workerSeatOn } from "./fixtures/worker-seat.ts";

const effortOf = (current: string) =>
  [{ id: "effort", category: "thought_level", current, values: [] }] as unknown as OfferedOption[];

// What it runs

test("the next session runs the stage's agent, escalate for a fix round, and your pick before either", () => {
  const s = workerSeatOn();
  expect(s.seat().next()).toMatchObject(SONNET);
  expect(s.seat().next({ fixing: true })).toEqual(OPUS);
  s.pick(HAIKU);
  expect(s.seat().next()).toEqual(HAIKU);
  expect(s.seat().next({ fixing: true })).toEqual(HAIKU);
  expect(s.seat(s.polish).next()).toMatchObject(SONNET);
});

test("a fix round with no escalate runs the stage's agent", () => {
  expect(workerSeatOn({ escalate: null }).seat().next({ fixing: true })).toMatchObject(SONNET);
});

test("runs is what this stage's session ran last, and before one, what its first will run", async () => {
  const s = workerSeatOn();
  s.pick(HAIKU, "polish");
  await s.seat().toBuild(s.task);
  s.pick(OPUS);
  expect(s.seat().runs()).toMatchObject(SONNET);
  expect(s.seat().waiting()).toEqual(OPUS);
  // The other stage has run nothing, so its pick doesn't wait for a next session.
  expect(s.seat(s.polish).runs()).toEqual(HAIKU);
  expect(s.seat(s.polish).waiting()).toBeUndefined();
});

// Builds

test("a build keeps its own stage's worker and replaces another stage's", async () => {
  const s = workerSeatOn();
  await s.seat().toBuild(s.task);
  await s.seat().toBuild(s.task);
  expect(s.world.happened).toEqual(["start build claude/sonnet"]);
  await s.seat(s.polish).toBuild(s.task);
  expect(s.world.happened.slice(1)).toEqual(["close build claude/sonnet", "start polish claude/sonnet"]);
  expect(s.seat().session()).toBeUndefined();
  expect(s.seat(s.polish).session()).toBeDefined();
  expect(s.seats.open()).toEqual(["T1"]);
  s.seats.close("T1");
  expect(s.seats.open()).toEqual([]);
});

// Fix rounds

test("the first fix round escalates and says so, and later ones keep that worker", async () => {
  const s = workerSeatOn();
  await s.seat().toBuild(s.task);
  expect(await s.seat().toFix(s.task)).toBe(true);
  expect(await s.seat().toFix(s.task, { startIfNone: true })).toBe(false);
  expect(s.world.happened).toEqual([
    "start build claude/sonnet",
    "close build claude/sonnet",
    "start build claude/opus",
  ]);
  expect(s.world.thread).toEqual(["Escalated to claude/opus"]);
  expect(s.escalated()).toEqual(["build"]);
  expect(s.seat().next()).toEqual(OPUS);
});

test("a retried fix round gets a new worker, and escalates only once", async () => {
  const s = workerSeatOn();
  await s.seat().toFix(s.task, { afresh: true });
  expect(await s.seat().toFix(s.task, { afresh: true })).toBe(true);
  expect(s.world.happened).toEqual(["start build claude/opus", "close build claude/opus", "start build claude/opus"]);
  expect(s.world.thread).toHaveLength(1);
});

test("a fix round with nothing to escalate to starts a worker only when it's asked to", async () => {
  const s = workerSeatOn({ escalate: null });
  expect(await s.seat().toFix(s.task)).toBe(false);
  expect(s.seat().session()).toBeUndefined();
  expect(await s.seat().toFix(s.task, { startIfNone: true })).toBe(true);
  expect(s.world.happened).toEqual(["start build claude/sonnet"]);
  expect(s.escalated()).toBeUndefined();
});

test("a pick beats escalate before the stage escalates, and its round doesn't mark the stage", async () => {
  const s = workerSeatOn();
  s.pick(HAIKU);
  await s.seat().toBuild(s.task);
  expect(await s.seat().toFix(s.task)).toBe(false);
  expect(await s.seat().toFix(s.task, { afresh: true })).toBe(true);
  expect(s.world.happened.at(-1)).toBe("start build claude/haiku");
  expect(s.escalated()).toBeUndefined();
  expect(s.world.thread).toEqual([]);
});

test("a pick beats escalate after the stage has escalated", async () => {
  const s = workerSeatOn();
  await s.seat().toFix(s.task, { startIfNone: true });
  s.pick(HAIKU);
  expect(s.seat().next()).toEqual(HAIKU);
  expect(await s.seat().toPick(s.task, [])).toBe(true);
  expect(s.world.happened.at(-1)).toBe("start build claude/haiku");
  expect(s.escalated()).toEqual(["build"]);
});

test("a failed start doesn't mark the stage, so the next try escalates and says so", async () => {
  const s = workerSeatOn();
  await s.seat().toBuild(s.task);
  s.world.starting = () => {
    throw new Error("no start");
  };
  await expect(s.seat().toFix(s.task)).rejects.toThrow("no start");
  expect(s.escalated()).toBeUndefined();
  expect(s.world.thread).toEqual([]);
  expect(s.seat().next()).toMatchObject(SONNET);
  expect(s.seat().session()).toBeUndefined();
  s.world.starting = () => {};
  expect(await s.seat().toFix(s.task)).toBe(true);
  expect(s.escalated()).toEqual(["build"]);
  expect(s.world.thread).toEqual(["Escalated to claude/opus"]);
});

// A pick that waits

test("a pick that waits replaces the worker before its next turn, once", async () => {
  const s = workerSeatOn();
  await s.seat().toBuild(s.task);
  expect(await s.seat().toPick(s.task, [])).toBe(false);
  s.pick(CODEX);
  expect(await s.seat().toPick(s.task, [])).toBe(true);
  expect(await s.seat().toPick(s.task, [])).toBe(false);
  expect(s.world.happened.slice(1)).toEqual(["close build claude/sonnet", "start build codex/gpt-5"]);
});

test("the pick's worker may edit what the old one could, and the turn's own files", async () => {
  const s = workerSeatOn();
  await s.seat().toRebase(s.task, ["a.ts"]);
  s.pick(HAIKU);
  await s.seat().toPick(s.task, ["a.ts", "b.ts"]);
  expect(s.world.extras.at(-1)).toEqual(["a.ts", "b.ts"]);
  expect(s.store.state("T1").seats!.worker!.extra).toEqual(["a.ts", "b.ts"]);
});

// Rebases

test("a rebase keeps the worker while its guard lets every file through, and otherwise starts one that may edit them", async () => {
  const s = workerSeatOn();
  await s.seat().toBuild(s.task);
  expect(await s.seat().toRebase(s.task, [])).toBe(false);
  expect(await s.seat().toRebase(s.task, ["a.ts"])).toBe(true);
  expect(await s.seat().toRebase(s.task, ["a.ts"])).toBe(false);
  expect(s.seats.current("T1")!.extra).toEqual(["a.ts"]);
  s.pick(HAIKU);
  expect(await s.seat().toRebase(s.task, ["a.ts"])).toBe(true);
  expect(s.world.happened.at(-1)).toBe("start build claude/haiku");
});

test("a fix round in a rebase keeps the rebase's files when it escalates", async () => {
  const s = workerSeatOn();
  await s.seat().toFix(s.task, { extra: ["a.ts"] });
  expect(s.world.extras).toEqual([["a.ts"]]);
  expect(s.store.state("T1").seats!.worker!.extra).toEqual(["a.ts"]);
});

test("what an earlier rebase resolved is saved with the worker, though the turn didn't ask for it", async () => {
  const s = workerSeatOn();
  s.world.resolvedOutside = ["old.ts"];
  await s.seat().toBuild(s.task);
  expect(s.store.state("T1").seats!.worker!.extra).toEqual(["old.ts"]);
  expect(await s.seat().toRebase(s.task, ["old.ts"])).toBe(false);
});

// While the user is asked about the worker's model

test("no session starts for a worker the user is asked about, and an open one of its stage stays", async () => {
  const s = workerSeatOn();
  await s.seat().toBuild(s.task);
  s.world.askedAbout = "build";
  await expect(s.seat().toFix(s.task)).rejects.toThrow("Waiting for your answer");
  s.pick(HAIKU);
  await expect(s.seat().toRebase(s.task, ["a.ts"])).rejects.toThrow(PickWait);
  // The open session takes its next turn.
  expect(await s.seat().toPick(s.task, [])).toBe(false);
  expect(await s.seat().toRebase(s.task, [])).toBe(false);
  expect(s.world.happened).toEqual(["start build claude/sonnet"]);
  s.seats.close("T1");
  await expect(s.seat().toBuild(s.task)).rejects.toThrow(PickWait);
  // Another stage's worker isn't the one asked about.
  await s.seat(s.polish).toBuild(s.task);
  expect(s.world.happened.at(-1)).toBe("start polish claude/sonnet");
});

// Reloads

test("no session closes to be replaced while a reload hands over", async () => {
  const s = workerSeatOn();
  await s.seat().toBuild(s.task);
  s.pick(HAIKU, "polish");
  s.reload.handOver();
  const paused = "Orbit is reloading";
  await expect(s.seat().toFix(s.task)).rejects.toThrow(paused);
  await expect(s.seat().toFix(s.task, { afresh: true })).rejects.toThrow(paused);
  await expect(s.seat().toRebase(s.task, ["a.ts"])).rejects.toThrow(paused);
  await expect(s.seat(s.polish).toBuild(s.task)).rejects.toThrow(paused);
  s.pick(HAIKU);
  expect(await s.seat().toPick(s.task, [])).toBe(false);
  expect(s.world.happened).toEqual(["start build claude/sonnet"]);
});

test("after a reload the stages that escalated still have, and the open session is the worker again", async () => {
  const s = workerSeatOn();
  await s.seat().toFix(s.task, { startIfNone: true });
  s.anew();
  expect(s.seat().next()).toMatchObject(SONNET);
  s.seats.restore("T1", "polish");
  const worker = s.worker("build", OPUS, ["a.ts"]);
  s.seats.rejoin("T1", worker);
  expect(s.seat().next()).toEqual(OPUS);
  expect(s.seats.current("T1")).toBe(worker);
  expect(await s.seat().toFix(s.task)).toBe(false);
  expect(await s.seat().toRebase(s.task, ["a.ts"])).toBe(false);
  expect(s.world.thread).toHaveLength(1);
});

test("an older Orbit's escalated: true means the build stage the task is on", () => {
  const s = workerSeatOn();
  s.store.patchState("T1", (x) => {
    x.escalated = true;
  });
  s.seats.restore("T1", "polish");
  expect(s.seat().next()).toMatchObject(SONNET);
  s.anew();
  s.seats.restore("T1", "build");
  expect(s.seat().next()).toEqual(OPUS);
});

// Taking a pick

test("a pick for the same agent switches the open session, and nothing waits", async () => {
  const set: string[] = [];
  const s = workerSeatOn({ setOption: (what, value) => void set.push(`${what} ${value}`) });
  await s.seat().toBuild(s.task);
  const pick = { ...OPUS, effort: "high" };
  expect(await s.seat().take(pick, SONNET)).toEqual({ pick, live: true });
  expect(set).toEqual(["model opus", "effort high"]);
  expect(s.models().picks).toEqual({ build: pick });
  expect(s.models().running!.worker).toEqual({ stage: "build", ...pick });
  expect(s.seat().waiting()).toBeUndefined();
  expect(await s.seat().toPick(s.task, [])).toBe(false);
});

test("a pick waits for the next session when nothing is open, or when it's another agent's", async () => {
  const s = workerSeatOn({ setOption: () => {} });
  expect(await s.seat().take(OPUS, SONNET)).toEqual({ pick: OPUS, live: false });
  expect(s.models().running?.worker).toBeUndefined();
  await s.seat().toBuild(s.task);
  expect(s.world.happened).toEqual(["start build claude/opus"]);
  expect(await s.seat().take(CODEX, OPUS)).toEqual({ pick: CODEX, live: false });
  expect(s.seat().runs()).toMatchObject(OPUS);
  expect(s.seat().waiting()).toEqual(CODEX);
});

test("a pick waits when the session can't switch or refuses the model", async () => {
  const refuses = () => {
    throw new Error("no such model");
  };
  for (const setOption of [undefined, refuses]) {
    const s = workerSeatOn({ setOption });
    await s.seat().toBuild(s.task);
    expect(await s.seat().take(OPUS, SONNET)).toEqual({ pick: OPUS, live: false });
    expect(s.seat().runs()).toMatchObject(SONNET);
    expect(s.seat().waiting()).toEqual(OPUS);
  }
});

test("a session that changes during a live switch leaves the pick for the next one", async () => {
  const s = workerSeatOn({ setOption: () => s.seats.rejoin("T1", s.worker("build", SONNET)) });
  await s.seat().toBuild(s.task);
  expect(await s.seat().take(OPUS, SONNET)).toEqual({ pick: OPUS, live: false });
  expect(s.seat().runs()).toMatchObject(SONNET);
  expect(s.seat().waiting()).toEqual(OPUS);
});

test("a switch that fails half way is undone, and one that can't be records what really runs", async () => {
  for (const undoes of [true, false]) {
    const s = workerSeatOn({
      setOption: (what, value) => {
        if (what === "effort" || (value === "sonnet" && !undoes)) throw new Error("no");
      },
      options: effortOf("low"),
    });
    await s.seat().toBuild(s.task);
    const pick = { ...OPUS, effort: "high" };
    expect(await s.seat().take(pick, SONNET)).toEqual({ pick, live: false });
    expect(s.seat().runs().model).toBe(undoes ? "sonnet" : "opus");
    expect(s.seat().waiting()).toEqual(pick);
  }
});

test("an effort the new model has no option for is left out of the pick", async () => {
  const s = workerSeatOn({
    setOption: () => {},
    options: [{ id: "model", category: "model", current: "opus", values: [] }] as unknown as OfferedOption[],
  });
  await s.seat().toBuild(s.task);
  expect(await s.seat().take({ ...OPUS, effort: "high" }, SONNET)).toEqual({ pick: OPUS, live: true });
  expect(s.models().picks).toEqual({ build: OPUS });
});

test("switchSession leaves a seat with no session as it was", async () => {
  expect(await switchSession("T1", "review", () => undefined, SONNET, OPUS)).toEqual({ pick: OPUS });
});
