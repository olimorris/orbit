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
