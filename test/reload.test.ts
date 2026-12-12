import { expect, test } from "bun:test";
import { Paused, Reload } from "../src/tasks/reload.ts";

/** Whether the promise has settled, a few ticks on. */
async function settled(p: Promise<unknown>): Promise<boolean> {
  let done = false;
  void p.then(() => (done = true), () => (done = true));
  for (let i = 0; i < 5; i++) await Promise.resolve();
  return done;
}

/** A turn the test ends by hand. */
function agentTurn() {
  const { promise, resolve, reject } = Promise.withResolvers<void>();
  return { run: () => promise, end: resolve, fail: reject };
}

test("drain waits for running turns and Ratchet's own work", async () => {
  const r = new Reload();
  const a = agentTurn();
  const turn = r.turn(a.run);
  const flow = r.begin("flow", "T1");
  const opening = r.begin("opening", "T2");
  const tidy = r.begin("tidy");
  const drained = r.drain();
  expect(r.draining).toBe(true);
  expect(r.handingOver).toBe(false);
  expect(r.waitingFor).toEqual(["T1", "T2"]);
  flow(); opening(); tidy();
  expect(await settled(drained)).toBe(false);
  a.end();
  await turn;
  expect(await settled(drained)).toBe(true);
});

test("drain leaves hooks to its caller", async () => {
  const r = new Reload();
  r.begin("hook", "T1");
  expect(await settled(r.drain())).toBe(true);
  expect(await settled(r.idle("hook"))).toBe(false);
});

test("handOver waits for Ratchet's own work, not turns, and cuts the turn's wait loose", async () => {
  const r = new Reload();
  const a = agentTurn();
  const turn = r.turn(a.run);
  const flow = r.begin("flow", "T1");
  const hook = r.begin("hook", "T1");
  const done = r.handOver();
  expect(r.handingOver).toBe(true);
  expect(r.draining).toBe(true);
  // The wait on the turn stops with Paused, and the turn itself runs on.
  const e = await turn.catch((x) => x);
  expect(e).toBeInstanceOf(Paused);
  expect(r.handedOver(e)).toBe(true);
  expect(r.count("turn")).toBe(0);
  flow();
  expect(await settled(done)).toBe(false);
  hook();
  expect(await settled(done)).toBe(true);
});

test("handOver resolves with a turn still running", async () => {
  const r = new Reload();
  r.begin("turn", "T1");
  expect(await settled(r.handOver())).toBe(true);
});

test("new work after a drain throws Paused", () => {
  const r = new Reload();
  expect(() => r.stopIfDraining()).not.toThrow();
  void r.drain();
  expect(() => r.stopIfDraining()).toThrow(Paused);
  // A plain drain lets a step go on that a handover would stop.
  expect(() => r.stopIfHandingOver()).not.toThrow();
  expect(r.noTurns(false)).toBe(true);
  expect(r.noTurns(true)).toBe(false);
  void r.handOver();
  expect(() => r.stopIfHandingOver()).toThrow(Paused);
  // A handover's turn pauses itself, so a rebase isn't told no worker can come.
  expect(r.noTurns(false)).toBe(false);
});

test("a turn that ends after close throws, so a partial reply isn't used", async () => {
  const r = new Reload();
  const a = agentTurn();
  const turn = r.turn(a.run);
  r.close();
  expect(r.closing).toBe(true);
  expect(r.noTurns(true)).toBe(true);
  a.end();
  await expect(turn).rejects.toThrow("Ratchet is closing");
  const b = agentTurn();
  const failed = r.turn(b.run);
  b.fail(new Error("ACP connection closed"));
  await expect(failed).rejects.toThrow("Ratchet is closing");
});

test("work is released when it throws", async () => {
  const r = new Reload();
  const a = agentTurn();
  const turn = r.turn(a.run);
  a.fail(new Error("agent crashed"));
  await expect(turn).rejects.toThrow("agent crashed");
  expect(r.count()).toBe(0);
  await expect(r.around("tidy", "T1", async () => { throw new Error("git failed"); })).rejects.toThrow("git failed");
  expect(r.count()).toBe(0);
  expect(await settled(r.drain())).toBe(true);
});

test("ending work twice ends it once", async () => {
  const r = new Reload();
  const first = r.begin("opening", "T1");
  const second = r.begin("opening", "T1");
  first(); first();
  expect(r.count("opening")).toBe(1);
  second();
  expect(r.count()).toBe(0);
});

test("one task can have two flows, and the drain waits for both", async () => {
  const r = new Reload();
  // A spec that advances starts the build before its own flow ends.
  const spec = r.begin("flow", "T1");
  const build = r.begin("flow", "T1");
  const drained = r.drain();
  expect(r.waitingFor).toEqual(["T1"]);
  spec();
  expect(await settled(drained)).toBe(false);
  build();
  expect(await settled(drained)).toBe(true);
});

test("reaching merge ends the task's flows, and only its", async () => {
  const r = new Reload();
  const build = r.begin("flow", "T1");
  r.begin("flow", "T2");
  const opening = r.begin("opening", "T1");
  r.atMerge("T1");
  expect(r.waitingFor).toEqual(["T2", "T1"]);
  opening();
  expect(r.waitingFor).toEqual(["T2"]);
  // The flow's own end, later, changes nothing.
  build();
  expect(r.count("flow")).toBe(1);
});

test("idle resolves at once with nothing of its kinds in flight", async () => {
  const r = new Reload();
  r.begin("turn");
  expect(await settled(r.idle("hook"))).toBe(true);
  expect(await settled(r.idle("turn"))).toBe(false);
});

test("resume ends a drain, so work starts again, and does nothing after a handover", async () => {
  const r = new Reload();
  void r.drain();
  expect(r.draining).toBe(true);
  expect(r.resume()).toBe(true);
  expect(r.draining).toBe(false);
  expect(r.resume()).toBe(false);
  void r.handOver();
  expect(r.resume()).toBe(false);
  expect(r.handingOver).toBe(true);
});
