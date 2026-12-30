import { afterEach, expect, test } from "bun:test";
import { testRender } from "@opentui/solid";
import { App } from "../src/tui/app.tsx";
import { chatEntries, chatSections, reuseSections } from "../src/tui/chat-view.tsx";
import { createModel } from "../src/tui/model.ts";
import { renderUntil } from "./poll.ts";

// A long chat must not make each new line cost the length of the chat (T155).
const open: { renderer: { destroy(): void } }[] = [];
afterEach(() => {
  for (const t of open.splice(0)) t.renderer.destroy();
});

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
  expect(
    after[before.length - 1]!.entries.slice(0, before[before.length - 1]!.entries.length).every(
      (e, i) => e === before[before.length - 1]!.entries[i],
    ),
  ).toBe(true);
});

test("reuseSections hands back the old list when nothing changed", () => {
  const model = longChat(5);
  const a = chatSections(chatEntries([...model.state.items], false));
  expect(reuseSections(a, chatSections(chatEntries([...model.state.items], false)))).toBe(a);
});

/** The model with every read of a chat item counted, so a test can measure the work a change makes. */
function countReads(model: ReturnType<typeof createModel>) {
  let reads = 0;
  const items = new Proxy(model.state.items, {
    get: (on, key) => {
      if (typeof key === "string" && /^\d+$/.test(key)) reads++;
      return Reflect.get(on, key);
    },
  });
  const state = new Proxy(model.state, { get: (on, key) => (key === "items" ? items : Reflect.get(on, key)) });
  return {
    model: { ...model, state },
    during: (change: () => void) => {
      reads = 0;
      change();
      return reads;
    },
  };
}

test("a new notice in a long chat is not slow, and the folded tool lines still show", async () => {
  const { model, during } = countReads(longChat(400));
  const t = await testRender(
    () => <App model={model} onSubmit={() => {}} onQuit={() => {}} onDecide={() => {}} onReply={() => {}} />,
    { width: 120, height: 60 },
  );
  open.push(t);
  await renderUntil(t, (f) => f.includes("T399 passed review"));
  const perItem: number[] = [];
  for (let i = 0; i < 5; i++) {
    perItem.push(during(() => model.notice("Update number " + i)) / model.state.items.length);
    await t.renderOnce();
  }
  // Each notice reads the whole chat about 6 times. When every folded line scanned the chat for its turn's tool calls, it
  // was about 42 here and took 0.5s, so this counts reads. A busy machine changes the time a read takes, not the count.
  expect(Math.max(...perItem)).toBeLessThan(15);
  await renderUntil(t, (f) => f.includes("Update number 4"));
  expect(t.captureCharFrame()).toContain("2 tool calls");
});

// The chat mounts only the sections near the viewport (T160).
type Node = { getChildren(): Node[]; isDestroyed?: boolean };
const countNodes = (n: Node): number => 1 + n.getChildren().reduce((a, c) => a + countNodes(c), 0);
type Mounted = Awaited<ReturnType<typeof testRender>>;
const app = async (model: ReturnType<typeof createModel>, height = 30) => {
  const t = await testRender(
    () => <App model={model} onSubmit={() => {}} onQuit={() => {}} onDecide={() => {}} onReply={() => {}} />,
    { width: 120, height, kittyKeyboard: true },
  );
  open.push(t);
  await t.renderOnce();
  await t.renderOnce();
  return t;
};
// The render is last: after a sleep the renderer may be writing a frame of its own, when the screen can't be read (OutputBusy).
const settle = async (t: Mounted, n = 6) => {
  for (let i = 0; i < n; i++) {
    await Bun.sleep(5);
    await t.renderOnce();
  }
};
const scroller = (t: Mounted) => {
  const find = (n: Node): Node | undefined =>
    n.constructor.name.startsWith("ScrollBoxRenderable") ? n : n.getChildren().map(find).find(Boolean);
  return find(t.renderer.root as unknown as Node) as unknown as {
    scrollTop: number;
    scrollHeight: number;
    height: number;
    scrollTo(n: number): void;
  };
};

test("a chat of 2000+ items mounts a small part of it and shows the last lines at the bottom", async () => {
  const model = longChat(500);
  expect(model.state.items.length).toBeGreaterThanOrEqual(2000);
  const small = longChat(5);
  const t = await app(model);
  const base = await app(small);
  await renderUntil(base, (f) => f.includes("T4 passed review"));
  await renderUntil(t, (f) => f.includes("T499 passed review"));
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
