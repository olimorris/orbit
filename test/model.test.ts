import { expect, test } from "bun:test";
import { createModel } from "../src/tui/model.ts";

test("images are numbered across the session, and the count is saved with the chat", () => {
  const m = createModel();
  expect([m.nextImage(), m.nextImage(), m.nextImage()]).toEqual([1, 2, 3]);
  expect(m.chat().images).toBe(3);
});

test("a loaded chat carries the count on, an old chat starts at 0, and an unloaded one resets", () => {
  const m = createModel();
  m.loadChat({ items: [{ kind: "notice", text: "hi" } as never], turn: 1, images: 9 });
  expect(m.nextImage()).toBe(10);
  m.unloadChat(1);
  expect(m.nextImage()).toBe(1);
  const old = createModel();
  old.loadChat({ items: [], turn: 0 });
  expect(old.nextImage()).toBe(1);
});

test("a restored draft's image number is reached, so the next image is numbered after it", () => {
  const m = createModel();
  m.reachImage(7);
  expect(m.nextImage()).toBe(8);
});

test("a fresh conversation and an unloaded chat reset the count, but not below a restored draft's images", () => {
  const m = createModel();
  m.nextImage();
  m.nextImage();
  m.resetImages();
  expect(m.nextImage()).toBe(1);
  const d = createModel();
  d.reachImage(7);
  d.loadChat({ items: [], turn: 0, images: 3 });
  d.unloadChat(0);
  expect(d.nextImage()).toBe(8);
  d.resetImages();
  expect(d.nextImage()).toBe(8);
});
