// The line in the chat when work is held because the machine is short of memory or CPU (src/tasks/hold-notice.ts).
import { expect, test } from "bun:test";
import { HoldNotice, holdText } from "../src/tasks/hold-notice.ts";
import { createModel } from "../src/tui/model.ts";
import { fakeMachine } from "./fixtures/machine.ts";

/** gone: tasks that can no longer start. */
function notices(m = fakeMachine()) {
  const said: string[] = [];
  const gone = new Set<string>();
  const hold = new HoldNotice(
    m.machine,
    (text) => said.push(text),
    (id) => !gone.has(id),
  );
  return { m, said, gone, hold };
}

test("the line names what waits, what's short, what to do and the setting", () => {
  const end = "(holdNewWorkWhenMachineBusy)";
  expect(holdText("memory", ["T1"], [])).toBe(
    `This machine is short of memory, so T1 is waiting to start. Free some up and it starts. ${end}`,
  );
  expect(holdText("CPU", [], ["T1"])).toBe(
    `This machine is short of CPU, so T1's check is waiting. Free some up and it starts. ${end}`,
  );
  expect(holdText("CPU", [], ["T1", "T2"])).toBe(
    `This machine is short of CPU, so the checks for T1 and T2 are waiting. Free some up and they start. ${end}`,
  );
  expect(holdText("memory", ["T1", "T2", "T3"], ["T4"])).toBe(
    `This machine is short of memory, so T1, T2 and T3 are waiting to start, and T4's check is waiting. Free some up and they start. ${end}`,
  );
});

test("two spells that differ only by their task still read well once the chat joins them", () => {
  const model = createModel();
  model.notice(holdText("memory", ["T1"], []));
  model.notice(holdText("memory", ["T2"], []));
  expect(model.state.items.map((i) => i.kind === "notice" && i.text)).toEqual([
    "T1, T2: This machine is short of memory, so it is waiting to start. Free some up and it starts. (holdNewWorkWhenMachineBusy)",
  ]);
});

test("a task held for a minute is said once, however long the spell and whatever is held later", async () => {
  const { m, said, hold } = notices();
  await m.lowMemory();
  hold.holdTasks(["T1"]);
  await m.pass(57_000);
  expect(said).toEqual([]);
  hold.holdTasks(["T1", "T2"]);
  hold.holdCheck("T3", true);
  await m.pass(3_000);
  expect(said).toEqual([holdText("memory", ["T1", "T2"], ["T3"])]);
  // Everything goes, then something else is held while memory is still low.
  hold.holdTasks([]);
  hold.holdCheck("T3", false);
  await m.pass(30_000);
  hold.holdTasks(["T4"]);
  await m.pass(10 * 60_000);
  expect(said).toHaveLength(1);
});

test("a later spell is said again", async () => {
  const { m, said, hold } = notices();
  for (const id of ["T1", "T2"]) {
    await m.lowMemory();
    hold.holdTasks([id]);
    await m.pass(60_000);
    await m.roomy();
    hold.holdTasks([]);
  }
  expect(said).toEqual([holdText("memory", ["T1"], []), holdText("memory", ["T2"], [])]);
});

test("from short of memory to short of CPU is one spell, and the line names what's short when it's written", async () => {
  const { m, said, hold } = notices();
  m.is.cpu = 1;
  await m.lowMemory();
  hold.holdCheck("T1", true);
  m.level(1);
  await m.pass(60_000);
  expect(m.machine.isShort("memory")).toBe(false);
  expect(said).toEqual([holdText("CPU", [], ["T1"])]);
  // Memory runs short again before the CPU has room.
  await m.lowMemory();
  await m.pass(2 * 60_000);
  expect(said).toHaveLength(1);
});

test("a hold that clears within the minute says nothing, and the next one counts from its own start", async () => {
  const { m, said, hold } = notices();
  await m.lowMemory();
  hold.holdTasks(["T1"]);
  await m.pass(57_000);
  hold.holdTasks([]);
  hold.holdCheck("T2", true);
  await m.pass(57_000);
  expect(said).toEqual([]);
  await m.pass(3_000);
  expect(said).toEqual([holdText("memory", [], ["T2"])]);
});

test("a machine that's short while nothing is held says nothing, nor does one with room", async () => {
  const { m, said, hold } = notices();
  await m.lowMemory();
  await m.pass(5 * 60_000);
  await m.roomy();
  hold.holdTasks(["T1"]);
  await m.pass(5 * 60_000);
  expect(said).toEqual([]);
});

test("a task that can no longer start isn't named", async () => {
  const { m, said, gone, hold } = notices();
  await m.lowMemory();
  hold.holdTasks(["T1", "T2"]);
  gone.add("T1");
  await m.pass(60_000);
  expect(said).toEqual([holdText("memory", ["T2"], [])]);
});
