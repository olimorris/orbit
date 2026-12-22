import { afterEach, expect, test } from "bun:test";
import { testRender } from "@opentui/solid";
import { App, chatEntries, chatSections, reuseSections } from "../src/tui/app.tsx";
import { createModel } from "../src/tui/model.ts";

// A long chat must not make each new line cost the length of the chat (T155).
const open: { renderer: { destroy(): void } }[] = [];
afterEach(() => { for (const t of open.splice(0)) t.renderer.destroy(); });

function longChat(turns: number) {
  const model = createModel({ quiet: false });
  for (let i = 0; i < turns; i++) {
    model.say("message " + i);
    model.setBusy(true);
    model.tool("a" + i, "Read src/a" + i + ".ts", "completed");
    model.tool("b" + i, "Edit src/b" + i + ".ts", "completed");
    model.stream("Answer " + i + "\n\n```ts\nconst x = " + i + ";\n```\n");
    model.setBusy(false);
    model.notice("T" + i + " passed review");
  }
  return model;
}

test("a new chat line keeps the items array and the old sections", () => {
  const model = longChat(40);
  const items = model.state.items;
  const before = chatSections(chatEntries([...items], false));
  model.notice("T999 merged");
  // A new array would tell every line of the chat its item changed.
  expect(model.state.items).toBe(items);
  const after = reuseSections(before, chatSections(chatEntries([...model.state.items], false)));
  expect(after.slice(0, before.length - 1).every((s, i) => s === before[i])).toBe(true);
  expect(after[before.length - 1]!.entries.slice(0, before[before.length - 1]!.entries.length).every((e, i) => e === before[before.length - 1]!.entries[i])).toBe(true);
});

test("reuseSections hands back the old list when nothing changed", () => {
  const model = longChat(5);
  const a = chatSections(chatEntries([...model.state.items], false));
  expect(reuseSections(a, chatSections(chatEntries([...model.state.items], false)))).toBe(a);
});

test("a new notice in a long chat is not slow, and the folded tool lines still show", async () => {
  const model = longChat(400);
  const t = await testRender(() => <App model={model} onSubmit={() => {}} onQuit={() => {}} onDecide={() => {}} onReply={() => {}} />, { width: 120, height: 30 });
  open.push(t);
  await t.renderOnce();
  const worst: number[] = [];
  for (let i = 0; i < 5; i++) {
    const at = performance.now();
    model.notice("Update number " + i);
    worst.push(performance.now() - at);
    await t.renderOnce();
  }
  // Before the fix this took about 0.5s with 1200 items, as every folded line scanned the whole chat. Now it's ms.
  expect(Math.max(...worst)).toBeLessThan(150);
  expect(t.captureCharFrame()).toContain("Update number 4");
});

// The chat mounts only the sections near the viewport (T160).
type Node = { getChildren(): Node[]; isDestroyed?: boolean };
const countNodes = (n: Node): number => 1 + n.getChildren().reduce((a, c) => a + countNodes(c), 0);
type Mounted = Awaited<ReturnType<typeof testRender>>;
const app = async (model: ReturnType<typeof createModel>, height = 30) => {
  const t = await testRender(() => <App model={model} onSubmit={() => {}} onQuit={() => {}} onDecide={() => {}} onReply={() => {}} />, { width: 120, height, kittyKeyboard: true });
  open.push(t);
  await t.renderOnce();
  await t.renderOnce();
  return t;
};
const settle = async (t: Mounted, n = 6) => { for (let i = 0; i < n; i++) { await t.renderOnce(); await Bun.sleep(5); } };
const scroller = (t: Mounted) => {
  const find = (n: Node): Node | undefined => (n.constructor.name.startsWith("ScrollBoxRenderable") ? n : n.getChildren().map(find).find(Boolean));
  return find(t.renderer.root as unknown as Node) as unknown as { scrollTop: number; scrollHeight: number; height: number; scrollTo(n: number): void };
};

test("a chat of 2000+ items mounts a small part of it and shows the last lines at the bottom", async () => {
  const model = longChat(500);
  expect(model.state.items.length).toBeGreaterThanOrEqual(2000);
  const small = longChat(5);
  const t = await app(model);
  const base = await app(small);
  await settle(t);
  const all = countNodes(t.renderer.root as unknown as Node);
  const few = countNodes(base.renderer.root as unknown as Node);
  // Without windowing each item is several renderables: 2000 items would be ~10000. Now it is a screen or three of them.
  expect(all).toBeLessThan(few + 800);
  expect(all).toBeLessThan(model.state.items.length / 2);
  expect(t.captureCharFrame()).toContain("T499 passed review");
});

test("reading back: top shows the first section, and scrolling up stays put while items arrive", async () => {
  const model = longChat(300);
  const t = await app(model);
  await settle(t);
  const box = scroller(t);
  box.scrollTo(0);
  await settle(t, 10);
  expect(t.captureCharFrame()).toContain("message 0");
  expect(box.scrollTop).toBe(0);
  // Mid-way, then more items: the view does not move.
  box.scrollTo(Math.floor(box.scrollHeight / 2));
  await settle(t, 10);
  const frame = t.captureCharFrame();
  const at = box.scrollTop;
  expect(frame).not.toContain("passed review\n".repeat(0) + "T299 passed review");
  for (let i = 0; i < 5; i++) model.notice("late " + i);
  await settle(t, 10);
  expect(Math.abs(box.scrollTop - at)).toBeLessThanOrEqual(1);
  expect(t.captureCharFrame()).not.toContain("late 4");
});

test("sending a message and End go back to the bottom, and following resumes", async () => {
  const model = longChat(300);
  const t = await app(model);
  await settle(t);
  const box = scroller(t);
  box.scrollTo(0);
  await settle(t, 10);
  model.say("sent now");
  await settle(t, 10);
  expect(t.captureCharFrame()).toContain("sent now");
  model.notice("after send");
  await settle(t, 6);
  expect(t.captureCharFrame()).toContain("after send");
  box.scrollTo(0);
  await settle(t, 10);
  expect(t.captureCharFrame()).toContain("message 0");
  t.mockInput.pressKey("END");
  await settle(t, 10);
  expect(t.captureCharFrame()).toContain("after send");
  model.notice("followed");
  await settle(t, 6);
  expect(t.captureCharFrame()).toContain("followed");
});

test("a plan question scrolls into view in a long chat", async () => {
  const model = longChat(300);
  const t = await app(model);
  await settle(t);
  scroller(t).scrollTo(0);
  await settle(t, 10);
  model.setPlan({ id: "plan-question-x", text: "Which way?\nI recommend b.\na) first\nb) second", at: Date.now() });
  await settle(t, 12);
  expect(t.captureCharFrame()).toContain("Which way?");
});
