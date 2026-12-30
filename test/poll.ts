import { expect } from "bun:test";

/** Polls a sync or async predicate every few ms until it holds or the deadline passes, then expects it true. */
export async function pollUntil(done: () => boolean | Promise<boolean>, ms = 10_000, every = 5): Promise<void> {
  const end = Date.now() + ms;
  while (!(await done()) && Date.now() < end) await Bun.sleep(every);
  expect(await done()).toBe(true);
}

type Rendered = { renderOnce(): Promise<void>; captureCharFrame(): string };

/**
 * For TUI tests: renders until the predicate holds, then expects it true. It gets the current frame. The screen can't be
 * read while the renderer writes a frame of its own (OutputBusy), such as just after a click, so then it's read again.
 */
export async function renderUntil(
  t: Rendered,
  done: (frame: string) => boolean,
  ms = 10_000,
  every = 5,
): Promise<void> {
  const end = Date.now() + ms;
  const ok = () => {
    try {
      return done(t.captureCharFrame());
    } catch (e) {
      if (String(e).includes("OutputBusy")) return false;
      throw e;
    }
  };
  let held = ok();
  while (!held && Date.now() < end) {
    await Bun.sleep(every);
    await t.renderOnce();
    held = ok();
  }
  if (!held)
    try {
      console.error(`The last frame:\n${t.captureCharFrame()}`);
    } catch {
      /* it was still being written */
    }
  expect(held).toBe(true);
}
