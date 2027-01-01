// The unsent message's own rules, on a real textarea with no App around it.
import { join } from "node:path";
import { afterEach, expect, test } from "bun:test";
import { TextareaRenderable } from "@opentui/core";
import { createTestRenderer } from "@opentui/core/testing";
import type { Image } from "../src/acp/session.ts";
import { createInputDraft, saveDraft, takeDraft } from "../src/tui/input/draft.ts";
import { filePrompts, memoryPrompts, type Prompts } from "../src/tui/input/past-prompts.ts";
import { tempDir } from "./temp.ts";

const renderers: { destroy(): void }[] = [];
afterEach(() => {
  for (const renderer of renderers.splice(0)) renderer.destroy();
});

const image = (n: number): Image => ({ data: `ZGF0YQ${n}`, mimeType: "image/png" });
const longText = (word: string) => Array.from({ length: 12 }, (_, i) => `${word} ${i}`).join("\n");

type Setup = {
  prompts?: Prompts;
  /** One image for each paste with no text. */
  clipboard?: Image[];
  readImage?: () => Promise<Image | undefined>;
  width?: number;
};

/** A draft on a focused textarea, and what you do in it. */
async function setup({ prompts = memoryPrompts(), clipboard = [], readImage, width = 100 }: Setup = {}) {
  const t = await createTestRenderer({ width, height: 24 });
  renderers.push(t.renderer);
  let imageCount = 0;
  const draft = createInputDraft({
    prompts,
    nextImage: () => ++imageCount,
    reachImage: (n) => {
      imageCount = Math.max(imageCount, n);
    },
    readImage: readImage ?? (async () => clipboard.shift()),
  });
  const input = new TextareaRenderable(t.renderer, {
    width,
    height: 6,
    onPaste: (event) => draft.onPaste(event),
    onContentChange: () => draft.onEdit(),
  });
  t.renderer.root.add(input);
  draft.attach(input);
  input.focus();
  const settle = async () => {
    await Bun.sleep(5);
    await t.renderOnce();
  };
  await settle();

  const sent: { text: string; images: Image[] }[] = [];
  return {
    draft,
    input,
    sent,
    settle,
    text: () => input.plainText,
    last: () => sent.at(-1)?.text,
    async type(text: string) {
      await t.mockInput.typeText(text);
      await settle();
    },
    async paste(text: string) {
      await t.mockInput.pasteBracketedText(text);
      await settle();
    },
    async erase(text: string) {
      for (const _ of text) t.mockInput.pressBackspace();
      await settle();
    },
    async left(times: number) {
      for (let i = 0; i < times; i++) t.mockInput.pressArrow("left");
      await settle();
    },
    /** Up or down, which move the cursor when they don't recall. */
    async press(key: "up" | "down", times = 1) {
      for (let i = 0; i < times; i++) {
        if (!draft.recall(key === "up" ? -1 : 1)) t.mockInput.pressArrow(key);
        await settle();
      }
    },
    /** What App does with a plain message. */
    async send() {
      const typed = draft.textToSend().trim();
      draft.recordPrompt(typed);
      sent.push(draft.messageFor(typed));
      draft.clear();
      await settle();
    },
  };
}

// Long pastes

test("a long paste goes in as a placeholder and sends its text, and ten lines or fewer go in as they are", async () => {
  const c = await setup();
  await c.type("see ");
  await c.paste(longText("a"));
  await c.type(" and ");
  await c.paste(longText("b"));
  expect(c.text()).toBe("see [Pasted Text #1] and [Pasted Text #2]");
  await c.send();
  expect(c.last()).toBe(`see ${longText("a")} and ${longText("b")}`);
  expect(c.text()).toBe("");
  const short = Array.from({ length: 10 }, (_, i) => `short ${i}`).join("\n");
  await c.paste(short);
  expect(c.text()).toBe(short);
});

test("the same long text pasted again takes its placeholder's place, and is then ordinary text", async () => {
  const c = await setup();
  const long = longText("line");
  // Wide characters before it, as the input counts places in cells.
  await c.type("日本 see  end");
  await c.left(" end".length);
  await c.paste(long);
  expect(c.text()).toBe("日本 see [Pasted Text #1] end");
  await c.paste(long);
  expect(c.text()).toBe(`日本 see ${long} end`);
  await c.erase("1");
  await c.type("X");
  await c.send();
  expect(c.last()).toBe(`日本 see ${long.slice(0, -1)}X end`);
});

test("other long text, or the same text away from its placeholder, adds a new placeholder", async () => {
  const c = await setup();
  const [a, b] = [longText("a"), longText("b")];
  await c.paste(a);
  await c.paste(b);
  await c.paste(a);
  await c.type(" ");
  await c.paste(a);
  expect(c.text()).toBe("[Pasted Text #1][Pasted Text #2][Pasted Text #3] [Pasted Text #4]");
  // Only the placeholder at the cursor is swapped. The rest still send their own text.
  await c.paste(a);
  await c.send();
  expect(c.last()).toBe(`${a}${b}${a} ${a}`);
});

test("expanded text that mentions placeholders is sent as pasted, beside real ones with the same numbers", async () => {
  const c = await setup();
  const [a, b, other] = [longText("a"), longText("b"), longText("c")];
  const log = `${longText("log")}\n[Pasted Text #1] [Pasted Text #2] [Pasted Text #3] [Pasted Text #4]`;
  await c.paste(a);
  await c.type(" ");
  await c.paste(log);
  await c.type(" ");
  await c.paste(b);
  await c.left(" [Pasted Text #3]".length);
  await c.paste(log);
  // A paste after it takes a number the text doesn't mention.
  await c.paste(other);
  await c.send();
  expect(c.last()).toBe(`${a} ${log}${other} ${b}`);
});

test("emptying the input starts the long paste numbers again, and an unknown number sends as typed", async () => {
  const c = await setup();
  await c.paste(longText("a"));
  await c.erase("[Pasted Text #1]");
  expect(c.text()).toBe("");
  await c.paste(longText("b"));
  await c.type(" [Pasted Text #7]");
  expect(c.text()).toBe("[Pasted Text #1] [Pasted Text #7]");
  await c.send();
  expect(c.last()).toBe(`${longText("b")} [Pasted Text #7]`);
});

test("a long paste deleted before sending isn't saved", async () => {
  const repo = tempDir("prompts-");
  const file = () => Bun.file(join(repo, ".orbit/state/prompts.jsonl")).text();
  const c = await setup({ prompts: filePrompts(repo) });
  await c.type("hi");
  await c.paste(longText("secret"));
  await c.erase("[Pasted Text #1]");
  await c.send();
  expect(await file()).toBe('"hi"\n');
  await c.type("hi ");
  await c.paste(longText("secret"));
  await c.erase("[Pasted Text #1]");
  await c.paste(longText("kept"));
  await c.send();
  expect(await file()).not.toContain("secret");
  await c.press("up");
  await c.send();
  expect(c.last()).toBe(`hi ${longText("kept")}`);
});

test("a deleted long paste stays deleted when you type its placeholder yourself, when first sent and when recalled", async () => {
  const repo = tempDir("prompts-");
  const [a, b] = [longText("a"), longText("b")];
  const words = "[Pasted Text #1]";
  const c = await setup({ prompts: filePrompts(repo) });
  const sends = async (text: string) => {
    await c.send();
    expect(c.last()).toBe(text);
    for (const chat of [c, await setup({ prompts: filePrompts(repo) })]) {
      await chat.press("up");
      await chat.send();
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

test("a placeholder you type yourself is sent as words, alone or beside a real paste, when first sent and when recalled", async () => {
  const a = longText("a");
  const words = "[Pasted Text #1]";
  const c = await setup();
  const sends = async (text: string) => {
    await c.send();
    expect(c.last()).toBe(text);
    await c.press("up");
    await c.send();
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
  await c.left(words.length);
  await c.type(words + "!");
  await sends(`${words}!${a}`);
  // Typed into a recalled prompt.
  await c.paste(a);
  await c.send();
  await c.press("up");
  await c.type(words);
  await sends(a + words);
});

test("a placeholder typed just before a send stays words, though the edit's own event hasn't come", async () => {
  const c = await setup();
  await c.paste(longText("a"));
  c.input.insertText(" [Pasted Text #1]");
  // No wait in between, so only the send can take the edit in.
  const typed = c.draft.textToSend();
  expect(typed).toBe("[Pasted Text #2] [Pasted Text #1]");
  expect(c.draft.messageFor(typed).text).toBe(`${longText("a")} [Pasted Text #1]`);
  // The late event changes nothing more.
  await c.settle();
  expect(c.text()).toBe(typed);
});

// Images

test("images are numbered across messages and sent in the order they appear", async () => {
  const c = await setup({ clipboard: [image(1), image(2), image(3)] });
  await c.paste("");
  await c.type(" ");
  await c.left("[Image 1] ".length);
  await c.paste("");
  expect(c.text()).toBe("[Image 2][Image 1] ");
  await c.send();
  expect(c.sent[0]).toEqual({ text: "[Image 2][Image 1]", images: [image(2), image(1)] });
  c.draft.pasteClipboardImage();
  await c.settle();
  await c.send();
  expect(c.sent[1]).toEqual({ text: "[Image 3]", images: [image(3)] });
});

test("an image whose placeholder was deleted isn't sent, and its number isn't used again", async () => {
  const c = await setup({ clipboard: [image(1), image(2)] });
  await c.type("a ");
  await c.paste("");
  await c.erase("[Image 1]");
  await c.paste("");
  await c.send();
  expect(c.sent).toEqual([{ text: "a [Image 2]", images: [image(2)] }]);
});

/** A draft whose clipboard read finishes only when the test says so. */
async function slowClipboard(prompts?: Prompts) {
  const read = Promise.withResolvers<Image>();
  const c = await setup({ prompts, readImage: () => read.promise });
  const finishRead = async () => {
    read.resolve(image(1));
    await c.settle();
  };
  return { ...c, finishRead };
}

test("a slow image lands where the cursor was, and typing carries on after it", async () => {
  const c = await slowClipboard();
  await c.type("a ");
  await c.paste("");
  await c.type(" b");
  await c.finishRead();
  await c.type("c");
  await c.send();
  expect(c.sent).toEqual([{ text: "a [Image 1] bc", images: [image(1)] }]);
});

test("an image read that finishes after its draft has gone is dropped", async () => {
  type Chat = Awaited<ReturnType<typeof slowClipboard>>;
  const endings: Record<string, (c: Chat) => unknown> = {
    cleared: (c) => c.draft.clear(),
    emptied: (c) => c.erase("first"),
    "set aside": (c) => c.draft.setAside(),
    recalled: (c) => c.press("up"),
    cancelled: (c) => c.draft.cancelImageRead(),
  };
  for (const [ending, end] of Object.entries(endings)) {
    const c = await slowClipboard(memoryPrompts(["older"]));
    await c.type("first");
    await c.paste("");
    await end(c);
    await c.finishRead();
    await c.type(" second");
    expect({ ending, text: c.text() }).toEqual({ ending, text: expect.not.stringContaining("[Image") });
    await c.send();
    expect(c.sent[0]!.images).toEqual([]);
  }
});

// Recall

test("up and down step through past prompts, and down past the newest puts back the draft with its pastes and images", async () => {
  const old = { text: "[Pasted Text #1]", longPastes: [longText("old")] };
  const c = await setup({ prompts: memoryPrompts(["oldest", old]), clipboard: [image(1)] });
  await c.paste(longText("draft"));
  await c.type(" ");
  await c.paste("");
  expect(c.draft.isRecalled()).toBe(false);
  await c.press("up");
  expect(c.text()).toBe("[Pasted Text #1]");
  expect(c.draft.isRecalled()).toBe(true);
  expect(c.draft.messageFor(c.text())).toEqual({ text: longText("old"), images: [] });
  // The oldest is the end of the line.
  await c.press("up", 2);
  expect(c.text()).toBe("oldest");
  await c.press("down");
  expect(c.text()).toBe("[Pasted Text #1]");
  await c.press("down");
  expect(c.text()).toBe("[Pasted Text #1] [Image 1]");
  expect(c.draft.isRecalled()).toBe(false);
  await c.send();
  expect(c.sent).toEqual([{ text: `${longText("draft")} [Image 1]`, images: [image(1)] }]);
});

test("a draft's long paste comes back after a look at past prompts, though its placeholder was out of the input", async () => {
  const c = await setup({ prompts: memoryPrompts(["older"]) });
  await c.type("see ");
  await c.paste(longText("draft"));
  await c.press("up");
  expect(c.text()).toBe("older");
  await c.press("down");
  await c.send();
  expect(c.last()).toBe(`see ${longText("draft")}`);
});

test("an edited prompt becomes the draft", async () => {
  const c = await setup({ prompts: memoryPrompts(["one", "two"]) });
  await c.type("lost");
  await c.press("up", 2);
  await c.type(" more");
  expect(c.draft.isRecalled()).toBe(false);
  await c.press("up");
  expect(c.text()).toBe("two");
  await c.press("down");
  expect(c.text()).toBe("one more");
});

test("editing a recalled prompt or pasting into it leaves the saved one alone", async () => {
  const [a, b] = [longText("a"), longText("b")];
  // Expanding this one marks #1 as words in the list of pastes.
  const mentions = `${longText("log")}\n[Pasted Text #1]`;
  const prompts = memoryPrompts();
  const c = await setup({ prompts });
  await c.paste(a);
  await c.type(" ");
  await c.paste(mentions);
  await c.send();
  const saved = structuredClone(prompts.all());
  await c.press("up");
  await c.paste(mentions);
  await c.paste(b);
  expect(prompts.all()).toEqual(saved);
  await c.send();
  expect(c.last()).toBe(`${a} ${mentions}${b}`);
  expect(prompts.all()[0]).toEqual(saved[0]!);
});

test("two different long pastes in a row are two past prompts", async () => {
  const c = await setup();
  await c.paste(longText("a"));
  await c.send();
  await c.paste(longText("b"));
  await c.send();
  await c.press("up", 2);
  await c.send();
  expect(c.last()).toBe(longText("a"));
  await c.press("up", 2);
  await c.send();
  expect(c.last()).toBe(longText("b"));
});

test("an old prompt whose paste was never saved sends its placeholder as words", async () => {
  const c = await setup({ prompts: memoryPrompts(["see [Pasted Text #1]"]) });
  await c.press("up");
  await c.send();
  expect(c.last()).toBe("see [Pasted Text #1]");
});

test("recall leaves the key to the input until the cursor is on the first or last row, wrapped rows included", async () => {
  const c = await setup({ prompts: memoryPrompts(["older"]), width: 20 });
  const wrapped = "word ".repeat(7).trim();
  await c.type(wrapped);
  expect(c.input.editorView.getTotalVirtualLineCount()).toBe(2);
  expect(c.draft.recall(-1)).toBe(false);
  await c.press("up");
  expect(c.text()).toBe(wrapped);
  await c.press("up");
  expect(c.text()).toBe("older");
  await c.press("down");
  expect(c.text()).toBe(wrapped);
  // Down with no prompt recalled is the input's own.
  expect(c.draft.recall(1)).toBe(false);
});

// A line comment's note

test("a draft set aside for a note comes back with its pastes and images", async () => {
  const c = await setup({ clipboard: [image(1), image(2)] });
  await c.paste(longText("draft"));
  await c.type(" ");
  await c.paste("");
  c.draft.setAside();
  await c.settle();
  expect(c.text()).toBe("");
  // The note has pastes of its own.
  await c.paste(longText("note"));
  await c.paste("");
  expect(c.text()).toBe("[Pasted Text #1][Image 2]");
  expect(c.draft.messageFor(c.text())).toEqual({ text: `${longText("note")}[Image 2]`, images: [image(2)] });
  c.draft.putBack();
  await c.settle();
  expect(c.text()).toBe("[Pasted Text #1] [Image 1]");
  expect(c.input.cursorOffset).toBe(c.text().length);
  await c.send();
  expect(c.sent).toEqual([{ text: `${longText("draft")} [Image 1]`, images: [image(1)] }]);
});

// Saving and restoring

test("a draft saved and restored keeps its cursor, pastes and image numbers", async () => {
  const repo = tempDir("draft-");
  const before = await setup({ clipboard: [image(1), image(2), image(3)] });
  await before.paste("");
  await before.send();
  // Wide characters, as the cursor counts cells.
  await before.type("日本 ");
  await before.paste("");
  await before.paste(longText("a"));
  await before.left(3);
  const cursor = before.input.cursorOffset;
  saveDraft(repo, before.draft.toSave());

  const after = await setup({ clipboard: [image(3)] });
  after.draft.restore(takeDraft(repo)!, false);
  await after.settle();
  expect(after.text()).toBe("日本 [Image 2][Pasted Text #1]");
  expect(after.input.cursorOffset).toBe(cursor);
  after.input.gotoBufferEnd();
  await after.paste("");
  await after.send();
  expect(after.sent).toEqual([{ text: `日本 [Image 2]${longText("a")}[Image 3]`, images: [image(2), image(3)] }]);
});

test("a note is saved with the draft it set aside, and an empty note saves only that draft", async () => {
  const repo = tempDir("draft-");
  const before = await setup({ clipboard: [image(1)] });
  expect(before.draft.toSave()).toBeUndefined();
  await before.paste(longText("draft"));
  await before.paste("");
  const aside = before.draft.toSave()!;
  before.draft.setAside();
  await before.settle();
  expect(before.draft.toSave()).toEqual(aside);
  await before.type("a note");
  saveDraft(repo, before.draft.toSave());

  const saved = takeDraft(repo)!;
  expect(saved).toMatchObject({ text: "a note", beside: aside });
  const after = await setup();
  after.draft.restore(saved, true);
  await after.settle();
  expect(after.text()).toBe("a note");
  after.draft.putBack();
  await after.settle();
  await after.send();
  expect(after.sent).toEqual([{ text: `${longText("draft")}[Image 1]`, images: [image(1)] }]);

  // With the note closed, the draft it set aside is dropped.
  const closed = await setup();
  closed.draft.restore(saved, false);
  closed.draft.putBack();
  expect(closed.text()).toBe("");
});

test("a saved draft with no image numbers counts its images from 1", async () => {
  const c = await setup();
  c.draft.restore({ text: "[Image 2]", cursor: 0, images: [image(1), image(2)], longPastes: [] }, false);
  await c.send();
  expect(c.sent).toEqual([{ text: "[Image 2]", images: [image(2)] }]);
});
