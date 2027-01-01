// Answering a task's question by its letters.
import { expect, test } from "bun:test";
import { renderUntil } from "./poll.ts";
import { App } from "../src/tui/app.tsx";
import { createModel } from "../src/tui/model.ts";
import type { Message } from "../src/tui/model.ts";
import { answerKeys } from "../src/tui/thread/thread.tsx";
import { closeRenders, darkTerminal, testRender, settle, base, openQuestion } from "./fixtures/tui.tsx";

closeRenders();
darkTerminal();

test("an option's letter answers a question as a typed reply does", async () => {
  const t = await openQuestion(["keep it", "warn", "remove it"]);
  await t.press("b");
  expect(t.replies).toEqual(["T1: b"]);
  expect(t.model.waiting()).toEqual([]);
  expect(t.model.state.threads.T1!.at(-1)).toMatchObject({
    kind: "answer",
    id: "T1-question-a",
    answer: { kind: "reply", text: "b" },
  });
  expect(t.model.state.replying).toBe(false);
  t.renderer.destroy();
});

test("c and d answer a question that has them, instead of their usual jobs", async () => {
  for (const key of ["c", "d"]) {
    const t = await openQuestion(["one", "two", "three", "four"]);
    await t.press(key);
    expect(t.replies).toEqual(["T1: " + key]);
    expect(t.model.state.breakdown).toBe(false);
    expect(t.model.state.showDone).toBe(false);
    t.renderer.destroy();
  }
});

test("the letter after a question's options moves to the row you write on, in place of its job", async () => {
  const t = await openQuestion(["keep it", "warn"]);
  await t.press("c");
  expect(t.model.state.breakdown).toBe(false);
  expect(t.captureCharFrame()).toContain("› c) ▏");
  expect(t.replies).toEqual([]);
  t.renderer.destroy();
});

test("a letter past a question's rows answers nothing and keeps its job", async () => {
  // b is the row you write on, so c and d are past it.
  const t = await openQuestion(["keep it"]);
  await t.press("e");
  await t.press("r");
  await t.press("d");
  const quiet = t.model.state.quiet;
  await t.press("f");
  expect(t.model.state.quiet).toBe(!quiet);
  await t.press("c");
  expect(t.model.state.breakdown).toBe(true);
  expect(t.replies).toEqual([]);
  expect(t.model.waiting().length).toBe(1);
  t.renderer.destroy();
});

test("i, j, k and q never answer a question: j and k move, i writes, and enter picks the row", async () => {
  const t = await openQuestion("abcdefghijklmnopq".split("").map((x) => "option " + x));
  for (const key of ["j", "k", "j"]) await t.press(key);
  expect(t.replies).toEqual([]);
  expect(t.captureCharFrame()).toMatch(/› b\) option b/);
  await t.press("i");
  expect(t.model.state.replying).toBe(false);
  expect(t.captureCharFrame()).toMatch(/› .*▏/);
  for (const key of ["q", "j", "i"]) await t.press(key);
  expect(t.captureCharFrame()).toContain("qji▏");
  expect(t.replies).toEqual([]);
  t.mockInput.pressEscape();
  await renderUntil(t, (f) => !f.includes("qji▏"));
  // Esc left the row for the last option, whose letter may not answer by itself. Enter picks it.
  t.mockInput.pressEnter();
  await settle(t);
  expect(t.replies).toEqual(["T1: q) option q"]);
  t.renderer.destroy();
});

test("a question's key row shows the picker's keys, and shortens to fit", async () => {
  const row = async (options: string[], width: number) => {
    const t = await openQuestion(options, width);
    const line = t
      .captureCharFrame()
      .split("\n")
      .find((l) => /↑\/↓ move/.test(l))!
      .trim();
    t.renderer.destroy();
    return line;
  };
  expect(await row(["keep it", "warn", "remove it"], 130)).toStartWith(
    "↑/↓ move   enter pick   a/b/c answer   i write your own",
  );
  expect(await row(["keep it", "warn", "remove it", "rename it", "drop it"], 130)).toStartWith(
    "↑/↓ move   enter pick   a-e answer   i write your own",
  );
  expect(await row(["keep it", "warn", "remove it"], 60)).toStartWith("↑/↓ move   enter pick   a/b/c answer   i write");
  // Short of room, the forms drop their words and then the move key.
  const message = {
    id: "T1-question-a",
    taskId: "T1",
    stage: "build",
    from: "x",
    title: "x",
    summary: "Which?\na) one\nb) two",
  } as Message;
  expect(answerKeys({ message }, 44).map(([k]) => k)).toEqual(["↑/↓", "enter", "a/b", "i"]);
  expect(answerKeys({ message }, 40).map(([k]) => k)).toEqual(["enter", "a/b", "i"]);
  expect(answerKeys({ message, writing: true }, 80)).toEqual([
    ["enter", "send"],
    ["esc", "back"],
    ["↑/↓", "move"],
  ]);
});

test("a question has no a and r choices, and the dock shows it in full", async () => {
  const summary =
    "The old flag is still read.\nTwo scripts pass it.\nWhat should happen?\na) keep it\nb) warn\nc) remove it\nd) rename it";
  const model = createModel();
  model.upsertTask({ ...base });
  model.message({
    id: "T1-question-a",
    taskId: "T1",
    stage: "review",
    from: "Orchestrator",
    title: "T1 Add a - question",
    summary,
  });
  model.openThread("T1");
  const decided: string[] = [];
  const t = await testRender(
    () => (
      <App
        model={model}
        onSubmit={() => {}}
        onQuit={() => {}}
        onDecide={(id, choice) => decided.push(id + " " + choice)}
      />
    ),
    { width: 130, height: 40 },
  );
  await settle(t);
  const frame = t.captureCharFrame();
  for (const line of summary.split("\n")) expect(frame).toContain(line);
  expect(frame).toContain("i write your own");
  expect(frame).not.toContain("a approve");
  expect(frame).not.toContain("r reject");
  t.mockInput.pressKey("a");
  t.mockInput.pressKey("r");
  await settle(t);
  expect(decided).toEqual([]);
  expect(model.waiting().length).toBe(1);
  t.renderer.destroy();
});
