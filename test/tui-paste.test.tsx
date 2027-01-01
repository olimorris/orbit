// Pasting images and long text.
import { expect, test } from "bun:test";
import { App } from "../src/tui/app.tsx";
import { createModel } from "../src/tui/model.ts";
import { filePrompts, memoryPrompts, type Prompts } from "../src/tui/input/past-prompts.ts";
import { closeRenders, darkTerminal, testRender, settle, pasting, img } from "./fixtures/tui.tsx";
import { tempDir } from "./temp.ts";

closeRenders();
darkTerminal();

test("pasting an image puts [Image N] in the input, numbered across the session, and sending hands the images over", async () => {
  const t = await pasting([img(1), img(2), img(3)]);
  await t.mockInput.typeText("see ");
  await t.mockInput.pasteBracketedText("");
  await settle(t);
  await t.mockInput.typeText(" and ");
  await t.mockInput.pasteBracketedText("");
  await settle(t);
  expect(t.captureCharFrame()).toContain("see [Image 1] and [Image 2]");
  t.mockInput.pressEnter();
  await settle(t);
  expect(t.sent).toEqual([{ text: "see [Image 1] and [Image 2]", images: [img(1), img(2)] }]);
  // The next message carries on from 3.
  await t.mockInput.pasteBracketedText("");
  await settle(t);
  expect(t.captureCharFrame()).toContain("[Image 3]");
  t.mockInput.pressEnter();
  await settle(t);
  expect(t.sent[1]).toEqual({ text: "[Image 3]", images: [img(3)] });
});

test("ctrl+v reads the clipboard for an image, and a message with no image sends none", async () => {
  const t = await pasting([img(1)]);
  t.mockInput.pressKey("v", { ctrl: true });
  await settle(t);
  expect(t.captureCharFrame()).toContain("[Image 1]");
  t.mockInput.pressEnter();
  await settle(t);
  await t.mockInput.typeText("plain");
  t.mockInput.pressEnter();
  await settle(t);
  expect(t.sent).toEqual([
    { text: "[Image 1]", images: [img(1)] },
    { text: "plain", images: undefined },
  ]);
});

test("a paste that holds text goes in as text, with no clipboard read", async () => {
  const queue = [img(1)];
  const t = await pasting(queue);
  await t.mockInput.pasteBracketedText("some words");
  await settle(t);
  expect(t.captureCharFrame()).toContain("some words");
  expect(t.captureCharFrame()).not.toContain("[Image");
  expect(queue.length).toBe(1);
});

test("thread replies and the chat share one image count", async () => {
  const t = await pasting([img(1), img(2), img(3), img(4)]);
  await t.mockInput.pasteBracketedText("");
  await settle(t);
  await t.mockInput.pasteBracketedText("");
  await settle(t);
  t.mockInput.pressEnter();
  await settle(t);
  t.model.setTasks([{ id: "T1", title: "x", stage: "build", status: "working", owned: [], risk: "low" } as never]);
  t.model.openThread("T1");
  await settle(t);
  t.mockInput.pressKey("i");
  await settle(t);
  await t.mockInput.pasteBracketedText("");
  await settle(t);
  t.mockInput.pressEnter();
  await settle(t);
  expect(t.replies).toEqual([{ text: "[Image 3]", images: [img(3)] }]);
  expect(t.model.nextImage()).toBe(4);
});

test("pasting an image in a thread reply sends it with the reply", async () => {
  const t = await pasting([img(1)]);
  t.model.setTasks([{ id: "T1", title: "x", stage: "build", status: "working", owned: [], risk: "low" } as never]);
  t.model.openThread("T1");
  await settle(t);
  t.mockInput.pressKey("i");
  await settle(t);
  await t.mockInput.pasteBracketedText("");
  await settle(t);
  t.mockInput.pressEnter();
  await settle(t);
  expect(t.replies).toEqual([{ text: "[Image 1]", images: [img(1)] }]);
});

/** An app whose clipboard read finishes only when the test says so. */
async function slowPaste() {
  const model = createModel();
  const sent: { text: string; images?: unknown[] }[] = [];
  let finish = () => {};
  const t = await testRender(
    () => (
      <App
        model={model}
        onQuit={() => {}}
        onSubmit={(text, images) => sent.push({ text, images })}
        pasteImage={() =>
          new Promise((resolve) => {
            finish = () => resolve(img(1));
          })
        }
      />
    ),
    { width: 100, height: 24 },
  );
  await t.renderOnce();
  return { sent, finish: () => finish(), ...t };
}

test("a paste that finishes after its message was sent is dropped", async () => {
  const t = await slowPaste();
  await t.mockInput.typeText("first");
  await t.mockInput.pasteBracketedText("");
  t.mockInput.pressEnter();
  await settle(t);
  t.finish();
  await settle(t);
  await t.mockInput.typeText("second");
  t.mockInput.pressEnter();
  await settle(t);
  expect(t.sent).toEqual([
    { text: "first", images: undefined },
    { text: "second", images: undefined },
  ]);
});

test("pasting over 10 lines puts [Pasted Text #N] in the input, and sending hands the whole text over", async () => {
  const t = await pasting([]);
  const long = Array.from({ length: 12 }, (_, i) => "pasted line " + i).join("\n");
  await t.mockInput.typeText("see ");
  await t.mockInput.pasteBracketedText(long);
  await settle(t);
  const f = t.captureCharFrame();
  expect(f).toContain("see [Pasted Text #1]");
  expect(f).not.toContain("pasted line 3");
  await t.mockInput.typeText(" please");
  t.mockInput.pressEnter();
  await settle(t);
  expect(t.sent).toEqual([{ text: "see " + long + " please", images: undefined }]);
  // Ten lines or fewer go in as typed.
  const short = Array.from({ length: 10 }, (_, i) => "short " + i).join("\n");
  await t.mockInput.pasteBracketedText(short);
  await settle(t);
  expect(t.captureCharFrame()).toContain("short 9");
  expect(t.captureCharFrame()).not.toContain("[Pasted");
  t.mockInput.pressEnter();
  await settle(t);
  expect(t.sent.at(-1)).toEqual({ text: short, images: undefined });
});

test("two long pastes each come back where their placeholder is, and a reply in a thread gets the full text too", async () => {
  const t = await pasting([]);
  const a = Array.from({ length: 11 }, (_, i) => "a" + i).join("\n");
  const b = Array.from({ length: 13 }, (_, i) => "b" + i).join("\n");
  await t.mockInput.pasteBracketedText(a);
  await t.mockInput.typeText(" & ");
  await t.mockInput.pasteBracketedText(b);
  await settle(t);
  expect(t.captureCharFrame()).toContain("[Pasted Text #1] & [Pasted Text #2]");
  t.mockInput.pressEnter();
  await settle(t);
  expect(t.sent.at(-1)!.text).toBe(a + " & " + b);
  // In a thread, the reply carries it.
  t.model.setTasks([{ id: "T1", title: "One", stage: "build", status: "working", owned: [] }]);
  t.model.openThread("T1");
  t.mockInput.pressKey("i");
  await settle(t);
  await t.mockInput.pasteBracketedText(b);
  await settle(t);
  // Sending started the numbers again.
  expect(t.captureCharFrame()).toContain("[Pasted Text #1]");
  t.mockInput.pressEnter();
  await settle(t);
  expect(t.replies).toEqual([{ text: b, images: undefined }]);
});

const longText = (word: string) => Array.from({ length: 12 }, (_, i) => `${word} ${i}`).join("\n");

test("pasting the same long text again swaps its placeholder for the text, which is then ordinary input", async () => {
  const t = await pasting([]);
  const long = longText("line");
  // Wide characters before it, as the input counts places in cells.
  await t.mockInput.typeText("日本 see  end");
  for (const _ of " end") t.mockInput.pressArrow("left");
  await t.mockInput.pasteBracketedText(long);
  await settle(t);
  expect(t.captureCharFrame()).toContain("see [Pasted Text #1] end");
  await t.mockInput.pasteBracketedText(long);
  await settle(t);
  expect(t.captureCharFrame()).not.toContain("[Pasted");
  expect(t.captureCharFrame()).toContain("line 11 end");
  // The cursor is at the text's end, and the text can be edited.
  t.mockInput.pressBackspace();
  await t.mockInput.typeText("X");
  t.mockInput.pressEnter();
  await settle(t);
  expect(t.sent).toEqual([{ text: `日本 see ${long.slice(0, -1)}X end`, images: undefined }]);
});

test("a thread's reply swaps the placeholder for the text too", async () => {
  const t = await pasting([]);
  const long = longText("line");
  t.model.setTasks([{ id: "T1", title: "One", stage: "build", status: "working", owned: [] }]);
  t.model.openThread("T1");
  t.mockInput.pressKey("i");
  await settle(t);
  await t.mockInput.pasteBracketedText(long);
  await t.mockInput.pasteBracketedText(long);
  await settle(t);
  expect(t.captureCharFrame()).toContain("line 11");
  expect(t.captureCharFrame()).not.toContain("[Pasted");
  t.mockInput.pressEnter();
  await settle(t);
  expect(t.replies).toEqual([{ text: long, images: undefined }]);
});

/** A chat over the given past prompts, and what you do in it. */
async function recalling(prompts: Prompts = memoryPrompts(), queue: ReturnType<typeof img>[] = []) {
  const sent: { text: string; images?: unknown[] }[] = [];
  const t = await testRender(
    () => (
      <App
        model={createModel({ planning: false })}
        onQuit={() => {}}
        onSubmit={(text, images) => sent.push({ text, images })}
        prompts={prompts}
        pasteImage={async () => queue.shift()}
      />
    ),
    { width: 100, height: 24 },
  );
  await t.renderOnce();
  const input = () => t.renderer.currentFocusedEditor!;
  const type = async (text: string) => {
    await t.mockInput.typeText(text);
    await settle(t);
  };
  const paste = async (text: string) => {
    await t.mockInput.pasteBracketedText(text);
    await settle(t);
  };
  const press = async (key: "up" | "down", times = 1) => {
    for (let i = 0; i < times; i++) {
      t.mockInput.pressArrow(key);
      await settle(t);
    }
  };
  const enter = async () => {
    t.mockInput.pressEnter();
    await settle(t);
  };
  return { sent, text: () => input().plainText, last: () => sent.at(-1)?.text, type, paste, press, enter };
}

test("a recalled prompt brings back each long paste in its own place, in the same session and from disk", async () => {
  const repo = tempDir("prompts-");
  const [a, b] = [longText("a"), longText("b")];
  const c = await recalling(filePrompts(repo));
  await c.type("see ");
  await c.paste(a);
  await c.type(" and ");
  await c.paste(b);
  await c.type(" please");
  await c.enter();
  const full = `see ${a} and ${b} please`;
  expect(c.last()).toBe(full);
  for (const chat of [c, await recalling(filePrompts(repo))]) {
    await chat.press("up");
    expect(chat.text()).toBe("see [Pasted Text #1] and [Pasted Text #2] please");
    await chat.enter();
    expect(chat.last()).toBe(full);
  }
  // Sending the same prompt again recorded nothing.
  expect(filePrompts(repo).all().length).toBe(1);
});

test("down past the newest prompt puts back the draft with its own long pastes and images", async () => {
  const c = await recalling(memoryPrompts([{ text: "[Pasted Text #1]", longPastes: [longText("old")] }]), [img(1)]);
  await c.paste(longText("draft"));
  await c.type(" ");
  await c.paste("");
  await c.press("up");
  expect(c.text()).toBe("[Pasted Text #1]");
  await c.press("down");
  expect(c.text()).toBe("[Pasted Text #1] [Image 1]");
  await c.enter();
  expect(c.sent).toEqual([{ text: `${longText("draft")} [Image 1]`, images: [img(1)] }]);
});
