/**
 * Which part of a long chat to mount (T160). OpenTUI lays out every live renderable on each frame, so a chat of
 * thousands of items stalls even when you only see a screenful. The chat mounts the sections near the viewport and
 * stands a blank box of the right height in for each of the rest. These helpers are pure so they can be tested alone.
 */

/** Where each section starts, from the heights (margin included) of all of them, and the total. */
export function layoutOf(heights: number[]): { tops: number[]; total: number } {
  const tops: number[] = new Array(heights.length);
  let at = 0;
  for (let i = 0; i < heights.length; i++) { tops[i] = at; at += heights[i]!; }
  return { tops, total: at };
}

/**
 * The sections to mount: those that touch the rows `top - overscan` to `top + view + overscan`. A `top` past the end
 * (Infinity, when following the bottom) means the last rows. Always at least the last section, so the end is real.
 */
export function visibleRange(layout: { tops: number[]; total: number }, heights: number[], top: number, view: number, overscan: number): { from: number; to: number } {
  const n = heights.length;
  if (!n) return { from: 0, to: 0 };
  const start = Math.max(0, Math.min(top, layout.total - view)) - overscan;
  const end = Math.min(top, Math.max(0, layout.total - view)) + view + overscan;
  // First section whose end is below the window's start.
  let lo = 0, hi = n - 1;
  while (lo < hi) { const mid = (lo + hi) >> 1; if (layout.tops[mid]! + heights[mid]! > start) hi = mid; else lo = mid + 1; }
  const from = lo;
  // First section that starts at or past the window's end.
  lo = from; hi = n;
  while (lo < hi) { const mid = (lo + hi) >> 1; if (layout.tops[mid]! >= end) hi = mid; else lo = mid + 1; }
  return { from, to: Math.max(lo, from + 1) };
}

/** The rows a text takes at a width, before it's drawn: each line wraps at the width, and an empty line is a row. */
export function wrappedRows(text: string, width: number): number {
  const w = Math.max(1, width);
  let rows = 0;
  for (const line of text.split("\n")) rows += Math.max(1, Math.ceil(line.length / w));
  return rows;
}
