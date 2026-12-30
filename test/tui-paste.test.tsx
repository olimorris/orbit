// Pasting images and long text.
import { join } from "node:path";
import { expect, test } from "bun:test";
import { App } from "../src/tui/app.tsx";
import { createModel } from "../src/tui/model.ts";
import { filePrompts, memoryPrompts, type Prompts } from "../src/tui/prompts.ts";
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

test("an image whose placeholder was deleted isn't sent, and its number isn't used again", async () => {
  const t = await pasting([img(1), img(2)]);
  await t.mockInput.pasteBracketedText("");
  await settle(t);
  // Delete the first placeholder (9 characters), then paste another.
  for (let i = 0; i < 9; i++) t.mockInput.pressBackspace();
  await settle(t);
  await t.mockInput.pasteBracketedText("");
  await settle(t);
  t.mockInput.pressEnter();
  await settle(t);
  expect(t.sent).toEqual([{ text: "[Image 2]", images: [img(2)] }]);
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

test("a slow paste lands where the cursor was, and typing carries on after it", async () => {
  const t = await slowPaste();
  await t.mockInput.typeText("a ");
  await t.mockInput.pasteBracketedText("");
  await t.mockInput.typeText(" b");
  t.finish();
  await settle(t);
  await t.mockInput.typeText("c");
  t.mockInput.pressEnter();
  await settle(t);
  expect(t.sent).toEqual([{ text: "a [Image 1] bc", images: [img(1)] }]);
});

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

test("clearing the input starts the long paste numbers again, and an unknown number sends as typed", async () => {
  const t = await pasting([]);
  const long = Array.from({ length: 11 }, (_, i) => "c" + i).join("\n");
  await t.mockInput.pasteBracketedText(long);
  await settle(t);
  for (const _ of "[Pasted Text #1]") t.mockInput.pressBackspace();
  await settle(t);
  expect(t.captureCharFrame()).not.toContain("[Pasted");
  await t.mockInput.pasteBracketedText(long);
  await t.mockInput.typeText(" [Pasted Text #7]");
  await settle(t);
  expect(t.captureCharFrame()).toContain("[Pasted Text #1] [Pasted Text #7]");
  t.mockInput.pressEnter();
  await settle(t);
  expect(t.sent).toEqual([{ text: long + " [Pasted Text #7]", images: undefined }]);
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

test("other long text, or the same text away from its placeholder, adds a new placeholder", async () => {
  const t = await pasting([]);
  const a = longText("a");
  const b = longText("b");
  await t.mockInput.pasteBracketedText(a);
  await t.mockInput.pasteBracketedText(b);
  await t.mockInput.pasteBracketedText(a);
  await t.mockInput.typeText(" ");
  await t.mockInput.pasteBracketedText(a);
  await settle(t);
  expect(t.captureCharFrame()).toContain("[Pasted Text #1][Pasted Text #2][Pasted Text #3] [Pasted Text #4]");
  // Only the placeholder at the cursor is swapped. The rest still send their own text.
  await t.mockInput.pasteBracketedText(a);
  await settle(t);
  t.mockInput.pressEnter();
  await settle(t);
  expect(t.sent).toEqual([{ text: `${a}${b}${a} ${a}`, images: undefined }]);
});

test("expanded text that mentions placeholders is sent as pasted, beside real ones with the same numbers", async () => {
  const t = await pasting([]);
  const a = longText("a");
  const b = longText("b");
  const c = longText("c");
  const log = `${longText("log")}\n[Pasted Text #1] [Pasted Text #2] [Pasted Text #3] [Pasted Text #4]`;
  await t.mockInput.pasteBracketedText(a);
  await t.mockInput.typeText(" ");
  await t.mockInput.pasteBracketedText(log);
  await t.mockInput.typeText(" ");
  await t.mockInput.pasteBracketedText(b);
  for (const _ of " [Pasted Text #3]") t.mockInput.pressArrow("left");
  await t.mockInput.pasteBracketedText(log);
  // A paste after it takes a number the text doesn't mention.
  await t.mockInput.pasteBracketedText(c);
  await settle(t);
  t.mockInput.pressEnter();
  await settle(t);
  expect(t.sent).toEqual([{ text: `${a} ${log}${c} ${b}`, images: undefined }]);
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
  const press = async (key: "up" | "down" | "left", times = 1) => {
    for (let i = 0; i < times; i++) {
      t.mockInput.pressArrow(key);
      await settle(t);
    }
  };
  const erase = async (text: string) => {
    for (const _ of text) t.mockInput.pressBackspace();
    await settle(t);
  };
  const enter = async () => {
    t.mockInput.pressEnter();
    await settle(t);
  };
  return { sent, text: () => input().plainText, last: () => sent.at(-1)?.text, type, paste, press, erase, enter };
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

test("an old prompt whose paste was never saved sends its placeholder as words", async () => {
  const c = await recalling(memoryPrompts(["see [Pasted Text #1]"]));
  await c.press("up");
  await c.enter();
  expect(c.last()).toBe("see [Pasted Text #1]");
});

test("two different long pastes in a row are two past prompts", async () => {
  const c = await recalling();
  await c.paste(longText("a"));
  await c.enter();
  await c.paste(longText("b"));
  await c.enter();
  await c.press("up", 2);
  await c.enter();
  expect(c.last()).toBe(longText("a"));
  await c.press("up", 2);
  await c.enter();
  expect(c.last()).toBe(longText("b"));
});

test("a placeholder you type yourself is sent as words, alone or beside a real paste, when first sent and when recalled", async () => {
  const a = longText("a");
  const words = "[Pasted Text #1]";
  const c = await recalling();
  const sends = async (text: string) => {
    await c.enter();
    expect(c.last()).toBe(text);
    await c.press("up");
    await c.enter();
    expect(c.last()).toBe(text);
  };
  await c.type(words);
  await sends(words);
  // Typed before the paste.
  await c.type(words + " ");
  await c.paste(a);
  await sends(`${words} ${a}`);
  // Typed after it. Wide characters before it, as the input counts places in cells.
  await c.type("日本 ");
  await c.paste(a);
  await c.type(` ${words} end`);
  expect(c.text()).toBe("日本 [Pasted Text #2] [Pasted Text #1] end");
  await sends(`日本 ${a} ${words} end`);
  // Typed in front of it.
  await c.paste(a);
  await c.press("left", words.length);
  await c.type(words + "!");
  await sends(`${words}!${a}`);
  // Typed into a recalled prompt.
  await c.paste(a);
  await c.enter();
  await c.press("up");
  await c.type(words);
  await sends(a + words);
});

test("editing a recalled prompt or pasting into it leaves the saved one alone", async () => {
  const [a, b] = [longText("a"), longText("b")];
  // Expanding this one marks #1 as words in the list of pastes.
  const mentions = `${longText("log")}\n[Pasted Text #1]`;
  const prompts = memoryPrompts();
  const c = await recalling(prompts);
  await c.paste(a);
  await c.type(" ");
  await c.paste(mentions);
  await c.enter();
  const saved = structuredClone(prompts.all());
  await c.press("up");
  await c.paste(mentions);
  await c.paste(b);
  expect(prompts.all()).toEqual(saved);
  await c.enter();
  expect(c.last()).toBe(`${a} ${mentions}${b}`);
  expect(prompts.all()[0]).toEqual(saved[0]!);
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

test("a long paste deleted before sending isn't saved", async () => {
  const repo = tempDir("prompts-");
  const file = () => Bun.file(join(repo, ".orbit/state/prompts.jsonl")).text();
  const c = await recalling(filePrompts(repo));
  await c.type("hi");
  await c.paste(longText("secret"));
  await c.erase("[Pasted Text #1]");
  await c.enter();
  expect(await file()).toBe('"hi"\n');
  await c.type("hi ");
  await c.paste(longText("secret"));
  await c.erase("[Pasted Text #1]");
  await c.paste(longText("kept"));
  await c.enter();
  expect(await file()).not.toContain("secret");
  await c.press("up");
  await c.enter();
  expect(c.last()).toBe(`hi ${longText("kept")}`);
});

test("a deleted long paste stays deleted when you type its placeholder yourself, when first sent and when recalled", async () => {
  const repo = tempDir("prompts-");
  const [a, b] = [longText("a"), longText("b")];
  const words = "[Pasted Text #1]";
  const c = await recalling(filePrompts(repo));
  const sends = async (text: string) => {
    await c.enter();
    expect(c.last()).toBe(text);
    for (const chat of [c, await recalling(filePrompts(repo))]) {
      await chat.press("up");
      await chat.enter();
      expect(chat.last()).toBe(text);
    }
  };
  await c.type("see ");
  await c.paste(a);
  await c.erase(words);
  await c.type(words);
  expect(c.text()).toBe(`see ${words}`);
  await sends(`see ${words}`);
  // Only its last character deleted, beside a paste that stays.
  await c.paste(a);
  await c.erase("]");
  await c.type("] ");
  await c.paste(b);
  await sends(`${words} ${b}`);
});

test("a draft's long paste comes back after a look at past prompts, though its placeholder was out of the input", async () => {
  const c = await recalling(memoryPrompts(["older"]));
  await c.type("see ");
  await c.paste(longText("draft"));
  await c.press("up");
  expect(c.text()).toBe("older");
  await c.press("down");
  await c.enter();
  expect(c.last()).toBe(`see ${longText("draft")}`);
});
