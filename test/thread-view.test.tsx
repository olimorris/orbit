// The thread view on its own, with no rail, header, dock or input: where its actions scroll the thread and the
// walkthrough to, and which line it finds in view. The keys that call them are in tui-thread, tui-comment and
// tui-walkthrough.test.tsx.
import type { Renderable, ScrollBoxRenderable } from "@opentui/core";
import { expect, test } from "bun:test";
import { Show, createSignal } from "solid-js";
import type { WalkthroughStep } from "../src/tasks/results/walkthrough.ts";
import { setOpen } from "../src/tui/thread/fold.ts";
import { MarkdownStyles } from "../src/tui/lines.tsx";
import { createModel } from "../src/tui/model.ts";
import { NEW_MARKER_ID, itemId, stopsOf, threadItemsOf } from "../src/tui/thread/thread.tsx";
import { ThreadView, type ThreadActions } from "../src/tui/thread/thread-view.tsx";
import { closeRenders, settle, testRender } from "./fixtures/tui.tsx";

closeRenders();

const WIDTH = 60,
  HEIGHT = 20;
type TestModel = ReturnType<typeof createModel>;

/** Your messages in T1, one row each and a number on each, at these times. */
function say(model: TestModel, from: number, to: number) {
  for (let i = from; i < to; i++) model.addThread("T1", { kind: "say", from: "you", text: `line ${i}.`, at: 1000 + i });
}

const criteria = (n: number) => Array.from({ length: n }, (_, i) => `${i + 1}. Criterion ${i + 1}.`).join("\n");
function addSpec(model: TestModel, prose = "A thing.") {
  const text = `## What to build\n${prose}\n\n## Acceptance criteria\n${criteria(30)}`;
  model.addThread("T1", { kind: "result", stage: "spec", role: "spec", text, checks: [], at: 1500 });
}

/** A held PR's walkthrough: two files of 30 added lines each. */
const added = (name: string) => Array.from({ length: 30 }, (_, i) => `+${name} ${i}`);
const STEPS: WalkthroughStep[] = [
  { title: "First", why: "Why one.", blocks: [{ path: "a.txt", lines: added("a") }] },
  { title: "Second", why: "Why two.", blocks: [{ path: "b.txt", lines: added("b") }] },
];

function threadModel(walkthrough?: WalkthroughStep[]) {
  const model = createModel({ quiet: false });
  model.setTasks([{ id: "T1", title: "a", stage: "merge", status: "needs-you", owned: [], walkthrough }]);
  return model;
}

/** Draws the open thread, scrolled to its end as a thread starts. */
async function view(model: TestModel) {
  model.openThread("T1");
  let thread: ThreadActions | undefined;
  const [drawn, setDrawn] = createSignal(true);
  const s = model.state;
  const t = await testRender(
    () => (
      <MarkdownStyles>
        <box flexDirection="column" width="100%" height="100%">
          <Show when={drawn()}>
            <ThreadView
              ref={(actions) => (thread = actions)}
              model={model}
              task={s.tasks[0]!}
              live={false}
              width={WIDTH}
              threadShown={!s.walkOpen && !s.breakdown}
              onPress={() => {}}
              onReviews={() => {}}
            />
          </Show>
        </box>
      </MarkdownStyles>
    ),
    { width: WIDTH, height: HEIGHT },
  );
  const boxes = (n: Renderable): ScrollBoxRenderable[] =>
    n.constructor.name.startsWith("ScrollBoxRenderable")
      ? [n as ScrollBoxRenderable]
      : n.getChildren().flatMap((child) => boxes(child as Renderable));
  const settled = async () => {
    for (let i = 0; i < 3; i++) await settle(t);
  };
  const go = async (act: (thread: ThreadActions) => void) => {
    act(thread!);
    await settled();
  };
  /** How far an action scrolls a box. */
  const moved = async (box: ScrollBoxRenderable, act: (thread: ThreadActions) => void) => {
    const from = box.scrollTop;
    await go(act);
    return box.scrollTop - from;
  };
  const openWalkthrough = async () => {
    model.toggleWalkthrough();
    await settled();
    return boxes(t.renderer.root)[1]!;
  };
  /** The row of the thread's view an element starts on: 0 is its first. */
  const rowInView = (id: string) => box.content.findDescendantById(id)!.y - box.viewport.y;
  await settled();
  const box = boxes(t.renderer.root)[0]!;
  const atEnd = () => box.scrollTop + box.viewport.height >= box.scrollHeight;
  return { ...t, box, settled, go, moved, openWalkthrough, rowInView, atEnd, setDrawn, actions: () => thread };
}

/** A thread with a long spec in the middle: 30 lines, a long report, the spec, then 30 more lines. */
function withSpec(prose?: string) {
  const model = threadModel();
  say(model, 0, 30);
  const text = Array.from({ length: 12 }, (_, i) => `- finding ${i}`).join("\n");
  model.addThread("T1", { kind: "result", stage: "spec", role: "research", text, at: 1400 });
  addSpec(model, prose);
  say(model, 600, 630);
  return model;
}
const SPEC = "spec:1";
const stopOf = (model: TestModel, key: string) =>
  stopsOf(threadItemsOf(model, "T1")).find((stop) => stop.key.startsWith(key))!;
const specId = (model: TestModel) => itemId(stopOf(model, SPEC).index);

test("each action scrolls the thread its own distance", async () => {
  const model = threadModel();
  say(model, 0, 80);
  const t = await view(model);
  expect(t.atEnd()).toBe(true);
  await t.go((x) => x.toTop());
  expect(t.box.scrollTop).toBe(0);
  await t.go((x) => x.scrollPage(1));
  const page = t.box.height;
  expect(page).toBeGreaterThan(10);
  for (const dir of [1, -1] as const) {
    expect(await t.moved(t.box, (x) => x.scrollPage(dir))).toBe(dir * page);
    expect(await t.moved(t.box, (x) => x.scrollHalfPage(dir))).toBe(dir * Math.floor(page / 2));
  }
  await t.go((x) => x.toEnd());
  expect(t.atEnd()).toBe(true);
});

test("with the walkthrough open the same actions scroll it, and the thread stays where it was", async () => {
  const model = threadModel(STEPS);
  say(model, 0, 80);
  const t = await view(model);
  await t.go((x) => x.scrollPage(-1));
  const left = t.captureCharFrame();
  const walk = await t.openWalkthrough();
  expect(t.captureCharFrame()).toContain("1. First");
  const page = walk.height;
  expect(await t.moved(walk, (x) => x.scrollPage(1))).toBe(page);
  expect(await t.moved(walk, (x) => x.scrollHalfPage(1))).toBe(Math.floor(page / 2));
  expect(await t.moved(walk, (x) => x.scrollHalfPage(-1))).toBe(-Math.floor(page / 2));
  expect(await t.moved(walk, (x) => x.scrollPage(-1))).toBe(-page);
  await t.go((x) => x.toEnd());
  expect(walk.scrollTop + walk.viewport.height).toBe(walk.scrollHeight);
  await t.go((x) => x.toTop());
  expect(walk.scrollTop).toBe(0);
  model.toggleWalkthrough();
  await t.settled();
  expect(t.captureCharFrame()).toBe(left);
});

test("a thread opens with its new marker at the top", async () => {
  const model = threadModel();
  say(model, 0, 80);
  model.loadSeen({ T1: 1039 });
  const t = await view(model);
  await t.go((x) => x.toNew());
  expect(t.rowInView(NEW_MARKER_ID)).toBe(0);
  expect(t.captureCharFrame()).toContain("line 40.");
  expect(t.captureCharFrame()).not.toContain("line 39.");
});

test("a thread with nothing new opens at its end", async () => {
  const model = threadModel();
  say(model, 0, 80);
  const t = await view(model);
  await t.go((x) => x.toTop());
  await t.go((x) => x.toNew());
  expect(t.atEnd()).toBe(true);
  expect(t.captureCharFrame()).toContain("line 79.");
});

test("the thread goes to its end under the walkthrough, and once that has closed", async () => {
  const model = threadModel(STEPS);
  say(model, 0, 80);
  const t = await view(model);
  await t.go((x) => x.toTop());
  await t.openWalkthrough();
  model.toggleWalkthrough();
  await t.go((x) => x.toThreadEndOnceShown());
  expect(t.atEnd()).toBe(true);
  await t.go((x) => x.toTop());
  await t.go((x) => x.toThreadEnd());
  expect(t.atEnd()).toBe(true);
});

test("landing puts the marked item at the top, and puts it right as the thread around it settles", async () => {
  const model = withSpec();
  const t = await view(model);
  model.setHighlight(SPEC);
  await t.go((x) => x.landOnMark());
  expect(t.rowInView(specId(model))).toBe(0);
  setOpen(model, "T1", stopOf(model, "result:").item, true);
  await t.settled();
  // The view hears of a resize before the items have moved, so it makes up for one at the next.
  const pushedDown = t.rowInView(specId(model));
  expect(pushedDown).toBeGreaterThan(5);
  say(model, 630, 631);
  await t.settled();
  // Redrawn items get their "less" line a frame later, which can leave it a row out.
  expect(t.rowInView(specId(model))).toBeLessThanOrEqual(1);
});

test("a landing isn't put right once you've scrolled", async () => {
  const model = withSpec();
  const t = await view(model);
  model.setHighlight(SPEC);
  await t.go((x) => x.landOnMark());
  await t.go((x) => x.scrollHalfPage(-1));
  const scrolledTo = t.box.scrollTop;
  say(model, 630, 633);
  await t.settled();
  expect(t.box.scrollTop).toBe(scrolledTo);
});

test("a marked item off the view is scrolled to by as little as shows it", async () => {
  const model = withSpec();
  const t = await view(model);
  await t.go((x) => x.toTop());
  model.setHighlight(SPEC);
  await t.go((x) => x.showMark());
  const id = specId(model);
  const rows = t.box.content.findDescendantById(id)!.height;
  // From above, its last row is the view's last. From below, its first is the view's first.
  expect(t.rowInView(id) + rows).toBe(t.box.viewport.height);
  await t.go((x) => x.toEnd());
  await t.go((x) => x.showMark());
  expect(t.rowInView(id)).toBe(0);
});

test("the mark is kept in view only while it's there", async () => {
  const model = withSpec();
  const t = await view(model);
  await t.go((x) => x.toTop());
  model.setHighlight(SPEC);
  await t.go((x) => x.keepMarkInView());
  expect(t.box.scrollTop).toBe(0);
  await t.go((x) => x.showMark());
  // The view loses rows from its bottom, where the mark is.
  t.actions()!.keepMarkInView();
  t.resize(WIDTH, 12);
  await t.settled();
  const row = t.rowInView(specId(model));
  expect(row).toBeGreaterThanOrEqual(0);
  expect(row).toBeLessThan(t.box.viewport.height);
});

test("the marked item opens and folds with its first line in view", async () => {
  const model = withSpec();
  const t = await view(model);
  model.setHighlight(SPEC);
  await t.go((x) => x.showMark());
  const id = specId(model);
  const folded = t.box.content.findDescendantById(id)!.height;
  await t.go((x) => x.toggleMark());
  expect(t.box.content.findDescendantById(id)!.height).toBeGreaterThan(folded + 20);
  expect(t.rowInView(id)).toBe(0);
  await t.go((x) => x.toggleMark());
  expect(t.box.content.findDescendantById(id)!.height).toBe(folded);
  expect(t.rowInView(id)).toBeGreaterThanOrEqual(0);
  expect(t.rowInView(id)).toBeLessThan(t.box.viewport.height);
});

test("picking in a spec starts at its first line in view, and moves with the pick", async () => {
  // Picking draws the whole code block, which shows folded until then, so the rows under it move down.
  const code = "```\n" + Array.from({ length: 20 }, (_, i) => `code ${i}`).join("\n") + "\n```";
  const model = withSpec(code);
  const t = await view(model);
  expect(t.actions()!.hasSpecInView()).toBe(false);
  expect(t.actions()!.startPicking()).toBe(false);
  expect(model.state.comment).toBeNull();
  model.setHighlight(SPEC);
  await t.go((x) => x.toggleMark());
  await t.go((x) => x.landOnMark());
  await t.go((x) => x.scrollPage(1));
  expect(t.actions()!.hasSpecInView()).toBe(true);
  const top = /Criterion \d+\./.exec(t.captureCharFrame())![0];
  await t.go((x) => expect(x.startPicking()).toBe(true));
  expect(/Criterion \d+\./.exec(t.captureCharFrame())![0]).toBe(top);
  const first = t.actions()!.pickedLine()!;
  expect(first.source).toBe("Spec v1, Acceptance criteria");
  expect(first.quote).toEndWith(top);
  for (let i = 0; i < 25; i++) t.actions()!.movePick(1);
  await t.settled();
  const last = t.actions()!.pickedLine()!;
  expect(last.n).toBeGreaterThan(first.n);
  expect(t.captureCharFrame()).toContain(last.quote.replace(/^\S+ /, ""));
  t.resize(WIDTH, 12);
  await t.go((x) => x.showPick());
  expect(t.captureCharFrame()).toContain(last.quote.replace(/^\S+ /, ""));
});

test("a walkthrough's line in view is the one picked, and the one your editor opens at", async () => {
  const model = threadModel(STEPS);
  say(model, 0, 80);
  const t = await view(model);
  await t.openWalkthrough();
  // The first diff line is the one, though the title is above it.
  expect(t.actions()!.walkthroughLine()).toEqual({ block: STEPS[0]!.blocks[0]!, index: 0 });
  await t.go((x) => x.scrollPage(1));
  const line = t.actions()!.walkthroughLine()!;
  expect(line.block.path).toBe("a.txt");
  expect(line.index).toBeGreaterThan(0);
  await t.go((x) => expect(x.startPicking()).toBe(true));
  expect(t.actions()!.pickedLine()!.quote).toBe(line.block.lines[line.index]!);
  await t.go((x) => x.movePick(1));
  expect(t.actions()!.walkthroughLine()).toEqual({ block: line.block, index: line.index + 1 });
});

test("the thread's place puts a new view back there, until the screen has settled", async () => {
  const model = threadModel();
  say(model, 0, 80);
  const last = await view(model);
  expect(last.actions()!.place()).toEqual({ thread: "end", walkthrough: undefined });
  await last.go((x) => x.scrollPage(-1));
  const place = last.actions()!.place();
  expect(place.thread).toEqual({ top: last.box.scrollTop });

  const next = await view(model);
  const placed = Promise.withResolvers<void>();
  await next.go((x) => x.restore(place, placed.promise));
  expect(next.actions()!.place()).toEqual(place);
  // Held there, whatever moves it, and then it's yours to scroll.
  await next.go((x) => x.toTop());
  expect(next.actions()!.place()).toEqual(place);
  placed.resolve();
  await next.settled();
  await next.go((x) => x.toTop());
  expect(next.actions()!.place().thread).toEqual({ top: 0 });
});

test("the walkthrough's place puts a new view back there", async () => {
  const model = threadModel(STEPS);
  say(model, 0, 80);
  const last = await view(model);
  const walk = await last.openWalkthrough();
  await last.go((x) => x.scrollHalfPage(1));
  const { walkthrough } = last.actions()!.place();
  expect(walkthrough).toEqual({ top: walk.scrollTop });
  expect(walk.scrollTop).toBeGreaterThan(0);

  // It starts with the walkthrough open.
  const next = await view(model);
  await next.go((x) => x.restore({ walkthrough }, Bun.sleep(300)));
  expect(next.actions()!.place().walkthrough).toEqual(walkthrough);
});

test("a closed view takes its actions back, and a scroll still waiting for a layout does nothing", async () => {
  const model = withSpec();
  const t = await view(model);
  model.setHighlight(SPEC);
  const actions = t.actions()!;
  actions.landOnMark();
  t.setDrawn(false);
  expect(t.actions()).toBeUndefined();
  await t.settled();
  expect(actions.place()).toEqual({ thread: undefined, walkthrough: undefined });
});
