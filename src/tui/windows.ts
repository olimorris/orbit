// The windows that take over the input. While one is open it gets every key but ctrl+c, a paste goes nowhere, and the
// draft behind it stays as it is.
import { createComputed, createSignal } from "solid-js";
import type { KeyEvent } from "@opentui/core";

export type WindowName = "codeView" | "modelPicker" | "resumePicker" | "keyList";

export type WindowEntry = {
  name: WindowName;
  isOpen(): boolean;
  /** The window's own keys. Never called with ctrl+c, or with a key that scrolled it. */
  onKey(key: KeyEvent): void;
  /** Only for a window that scrolls: the furthest it can go now, or 0 when all of it fits. */
  maxScroll?(): number;
};

const isCtrlC = (key: KeyEvent) => key.ctrl && key.name === "c";

/** How many rows a key scrolls: 1, -1, or 0 for a key that doesn't scroll. */
function scrollStep(key: KeyEvent) {
  if (key.ctrl || key.meta) return 0;
  if (key.name === "down" || key.name === "j") return 1;
  if (key.name === "up" || key.name === "k") return -1;
  return 0;
}

const keepWithin = (max: number, row: number) => Math.min(max, Math.max(0, row));

/** One window's scroll position. It goes back to the top each time the window opens. */
function createScroll(isOpen: () => boolean, maxScroll: () => number) {
  const [row, setRow] = createSignal(0);
  // Not an effect: those run after the window is drawn, so it would open at its old row first.
  createComputed(() => {
    if (isOpen()) setRow(0);
  });
  return {
    // The limit shrinks when the terminal grows, so it's applied on every read.
    row: () => keepWithin(maxScroll(), row()),
    /** True when the key scrolls. A window that fits has nothing to scroll, so its own keys get the key. */
    takeKey(key: KeyEvent) {
      const step = scrollStep(key);
      const max = maxScroll();
      if (!step || !max) return false;
      setRow((now) => keepWithin(max, now + step));
      return true;
    },
  };
}

/** Entries are in the order they get keys: with two windows open, the first one listed has the input. */
export function createWindows(entries: WindowEntry[]) {
  const scrolls = new Map<WindowName, ReturnType<typeof createScroll>>();
  for (const entry of entries) {
    if (entry.maxScroll) scrolls.set(entry.name, createScroll(entry.isOpen, entry.maxScroll));
  }
  const openEntry = () => entries.find((entry) => entry.isOpen());
  const isAnyOpen = () => openEntry() !== undefined;

  return {
    /** The open window that gets the input, if any. */
    current: (): WindowName | undefined => openEntry()?.name,
    /** True when a window took the key. False for ctrl+c, which still counts towards quitting, or with none open. */
    takeKey(key: KeyEvent) {
      const entry = openEntry();
      if (!entry || isCtrlC(key)) return false;
      if (!scrolls.get(entry.name)?.takeKey(key)) entry.onKey(key);
      return true;
    },
    /** True when a window is open, so the paste goes nowhere. */
    takePaste: isAnyOpen,
    /** True when ctrl+c must leave the draft alone. */
    keepsDraft: isAnyOpen,
    /** The row a scrolling window starts at. */
    scrollOf: (name: WindowName) => scrolls.get(name)?.row() ?? 0,
  };
}
