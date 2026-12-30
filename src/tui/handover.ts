// Keeps the screen up across a reload (ADR 0078). The old Orbit saves where you are and its last picture, and stops with
// its screen still up. The new one starts on the same screen, and holds that picture until its own has settled.
import { OptimizedBuffer, RGBA, type CliRenderer } from "@opentui/core";
import { mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { log, logError } from "../log.ts";
import { LEAVE_SCREEN, setTty, writeTerminal } from "../supervisor/screen.ts";
import type { SavedState } from "./model.ts";

/** How far a scrollbox is scrolled. A box at its end follows what comes in, so that's kept as such. */
export type Scroll = "end" | { top: number };

/**
 * The chat's place: the section at the top of its view, by index, and how many of its rows are above the view. from is the rows from the
 * chat's end instead, for what's drawn under the sections. Never a message ID: an open ask gets a new one on a reload.
 */
export type ChatScroll = "end" | { section: number; into: number } | { from: number };

/** Where you are, less what the model holds. */
export type Place = {
  chat?: ChatScroll;
  thread?: Scroll;
  walkthrough?: Scroll;
  /** The open question's picker: the highlighted row, and what you've written on its own row. */
  pick?: { at: number; own: string };
  /** You're on a line comment's note with nothing typed. */
  noteEmpty?: true;
};

/** A drawn frame: each row as runs of [text, foreground, background, attributes, columns]. */
type Run = [string, number[], number[], number, number];
export type Picture = { width: number; height: number; rows: Run[][] };

/** What the reload saves, in .orbit/state/view.json. */
export type View = { state: SavedState; place: Place; picture?: Picture };

const viewFile = (repo: string) => join(repo, ".orbit/state/view.json");

/** Saves where you are, just before Orbit reloads. A file that can't be written never stops the reload. */
export function saveView(repo: string, view: View): void {
  const path = viewFile(repo);
  try {
    mkdirSync(dirname(path), { recursive: true });
    writeFileSync(path, JSON.stringify(view));
  } catch (e) {
    log("tui", "view_unsaved", { error: String(e) });
  }
}

/** Reads what the last Orbit saved, and removes it, so no later start picks it up. */
export function takeView(repo: string): View | undefined {
  const path = viewFile(repo);
  let raw: string;
  try {
    raw = readFileSync(path, "utf8");
  } catch {
    return undefined;
  }
  try {
    rmSync(path, { force: true });
  } catch {}
  try {
    const v = JSON.parse(raw) as Partial<View> | null;
    if (!v?.state || typeof v.state !== "object" || !v.place || typeof v.place !== "object") return undefined;
    return { state: v.state, place: v.place, picture: v.picture };
  } catch (e) {
    log("tui", "view_unread", { error: String(e) });
    return undefined;
  }
}

/** Reads a frame as it's drawn. Only from inside a post-process function. */
export function pictureOf(buffer: OptimizedBuffer): Picture {
  return {
    width: buffer.width,
    height: buffer.height,
    rows: buffer
      .getSpanLines()
      .map((l) => l.spans.map((s): Run => [s.text, [...s.fg.buffer], [...s.bg.buffer], s.attributes, s.width])),
  };
}

const colourFrom = (v: number[]) => new RGBA(new Uint16Array(v));
const CLEAR = RGBA.fromValues(0, 0, 0, 0);

function draw(buffer: OptimizedBuffer, picture: Picture) {
  buffer.clear(CLEAR);
  picture.rows.forEach((runs, y) => {
    let x = 0;
    for (const [text, fg, bg, attributes, columns] of runs) {
      buffer.drawText(text, x, y, colourFrom(fg), colourFrom(bg), attributes);
      x += columns;
    }
  });
}

/** How many rows of two pictures differ. A spinner's turn doesn't count. */
function rowsApart(a: Picture, b: Picture): number {
  const row = (runs: Run[] = []) => JSON.stringify(runs).replace(/[⠋⠙⠹⠸⠼⠴⠦⠧⠇⠏]/g, "⠋");
  return a.rows.filter((runs, y) => row(runs) !== row(b.rows[y])).length;
}

/** The new screen has settled once it gets no nearer the old picture for this long and this many frames. */
const SETTLED_MS = 120;
const SETTLED_FRAMES = 3;
/** The longest the old picture is held over a screen that never settles. */
const HELD_MS = 2000;

/**
 * Holds the old picture over the new screen while that loads its colours, lays itself out and scrolls to your place, so
 * none of it is seen. Resolves once it's lifted. A picture of another size is no use, as the terminal was resized meanwhile:
 * then it draws nothing, and only gives the screen a moment to settle.
 */
export function holdPicture(
  renderer: Pick<CliRenderer, "addPostProcessFn" | "removePostProcessFn" | "requestRender" | "width" | "height">,
  picture: Picture | undefined,
): Promise<{ ms: number; apart: number }> {
  const start = performance.now();
  if (!picture || picture.width !== renderer.width || picture.height !== renderer.height)
    return Bun.sleep(300).then(() => ({ ms: 0, apart: -1 }));
  const { promise, resolve } = Promise.withResolvers<{ ms: number; apart: number }>();
  let best = Infinity,
    since = start,
    frames = 0;
  const lift = () => {
    clearInterval(timer);
    renderer.removePostProcessFn(cover);
    renderer.requestRender();
    resolve({ ms: Math.round(performance.now() - start), apart: best });
  };
  const cover = (buffer: OptimizedBuffer) => {
    try {
      const now = performance.now();
      const apart = rowsApart(pictureOf(buffer), picture);
      frames++;
      if (apart < best) {
        best = apart;
        since = now;
        frames = 0;
      }
      const settled = frames >= SETTLED_FRAMES && now - since >= SETTLED_MS;
      // This frame is the new screen's own.
      if (settled || now - start >= HELD_MS || renderer.width !== picture.width || renderer.height !== picture.height)
        return lift();
      draw(buffer, picture);
    } catch (e) {
      logError("tui", "hold_picture", e);
      lift();
    }
  };
  renderer.addPostProcessFn(cover);
  const timer = setInterval(() => renderer.requestRender(), 30);
  renderer.requestRender();
  return promise;
}

/** The screen a new Orbit takes over. OpenTUI is told it's on the main screen, since entering the alternate one again would clear it. So Orbit leaves it. */
export function keptScreen(tty: string | undefined) {
  let up = true;
  const leave = () => {
    if (up) {
      up = false;
      writeTerminal(LEAVE_SCREEN);
    }
  };
  // OpenTUI starts by moving the cursor down a screen's height, which scrolls it unless it starts at the top.
  writeTerminal("\x1b[?25l\x1b[H");
  return {
    /** For after OpenTUI has closed. Safe to call twice. */
    leave,
    /** An editor takes the terminal over, once OpenTUI is suspended. It needs the settings from before Orbit. */
    lend() {
      leave();
      if (tty) setTty(tty);
    },
    /** It's Orbit's again, before OpenTUI resumes. */
    takeBack() {
      up = true;
      writeTerminal("\x1b[?1049h\x1b[H");
    },
  };
}
