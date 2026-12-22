import { expect, test } from "bun:test";
import { layoutOf, visibleRange, wrappedRows } from "../src/tui/chat-window.ts";

const even = (n: number, h = 5) => Array.from({ length: n }, () => h);

test("layoutOf gives each section's top and the total", () => {
  expect(layoutOf([3, 4, 5])).toEqual({ tops: [0, 3, 7], total: 12 });
  expect(layoutOf([])).toEqual({ tops: [], total: 0 });
});

test("the range at the top starts at the first section", () => {
  const h = even(100);
  const r = visibleRange(layoutOf(h), h, 0, 20, 10);
  expect(r.from).toBe(0);
  // Rows 0 to 30 are sections 0 to 5.
  expect(r.to).toBe(6);
});

test("the range in the middle holds the viewport and the overscan", () => {
  const h = even(100);
  const r = visibleRange(layoutOf(h), h, 250, 20, 10);
  expect(r).toEqual({ from: 48, to: 56 });
});

test("a top past the end means the tail, and the last section is in it", () => {
  const h = even(100);
  const r = visibleRange(layoutOf(h), h, Infinity, 20, 10);
  expect(r.to).toBe(100);
  expect(r.from).toBe(94);
});

test("a chat shorter than the view mounts everything", () => {
  const h = even(3);
  expect(visibleRange(layoutOf(h), h, Infinity, 40, 10)).toEqual({ from: 0, to: 3 });
  expect(visibleRange(layoutOf([]), [], 0, 40, 10)).toEqual({ from: 0, to: 0 });
});

test("wrappedRows counts wrapped and empty lines", () => {
  expect(wrappedRows("abc", 10)).toBe(1);
  expect(wrappedRows("a".repeat(25), 10)).toBe(3);
  expect(wrappedRows("a\n\nb", 10)).toBe(3);
});
