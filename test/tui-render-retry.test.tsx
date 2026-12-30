// A frame that fails is drawn again.
import { join } from "node:path";
import { CliRenderEvents } from "@opentui/core";
import type { JSX } from "solid-js";
import { expect, onTestFinished, test } from "bun:test";
import { handleRenderErrors } from "../src/tui/run.tsx";
import { flushLog, initLog, stopLog } from "../src/log.ts";
import { createSignal } from "solid-js";
import { closeRenders, darkTerminal, testRender } from "./fixtures/tui.tsx";
import { tempDir } from "./temp.ts";

closeRenders();
darkTerminal();

/** A renderer with run.tsx's render error handler, logging to a file of its own. lines reads the render errors logged so far. */
async function withRenderErrors(view: () => JSX.Element) {
  const dir = tempDir("orbit-render-");
  initLog(dir, {});
  onTestFinished(stopLog);
  const t = await testRender(view, { width: 40, height: 6 });
  handleRenderErrors(t.renderer);
  const lines = async () => {
    flushLog();
    const all = (await Bun.file(join(dir, ".orbit/state/log.jsonl")).text())
      .trim()
      .split("\n")
      .map((l) => JSON.parse(l));
    return all.filter((l) => l.src === "tui" && l.event === "error");
  };
  return { ...t, lines };
}

test("a frame that fails once is logged and drawn again with no key press, and OpenTUI's console stays shut", async () => {
  const [grow, setGrow] = createSignal(false);
  const [height, setHeight] = createSignal(1);
  // More size changes in one frame than OpenTUI's 8 layout rounds, then none: a real LayoutLimit, once.
  let left = 12;
  const t = await withRenderErrors(() => (
    <box flexDirection="column">
      <text>{grow() ? "after" : "before"}</text>
      <box
        flexShrink={0}
        height={grow() ? height() + 1 : 1}
        onSizeChange={() => {
          if (grow() && left-- > 0) setHeight((h) => (h % 2) + 1);
        }}
      />
    </box>
  ));
  let failed = 0;
  t.renderer.on(CliRenderEvents.RENDER_ERROR, () => failed++);
  await t.renderOnce();
  expect(t.captureCharFrame()).toContain("before");
  setGrow(true);
  // Nothing here asks for a frame: the renderer's own schedule and the handler do it all.
  const until = Date.now() + 5000;
  // The screen can't be read while the renderer is writing a frame (OutputBusy), so read it again.
  const read = () => {
    try {
      return t.captureCharFrame();
    } catch (e) {
      if (String(e).includes("OutputBusy")) return "";
      throw e;
    }
  };
  let frame = read();
  while (!frame.includes("after") && Date.now() < until) {
    await Bun.sleep(20);
    frame = read();
  }
  expect(failed).toBeGreaterThan(0);
  expect(frame).toContain("after");
  expect(t.renderer.console.visible).toBe(false);
  const [line] = await t.lines();
  expect(line).toMatchObject({ src: "tui", event: "error", where: "render" });
  expect(line.message).toContain("LayoutLimit");
  expect(line.stack).toContain("LayoutLimit");
  expect(line.stack).toContain("\n    at ");
});

test("a frame that fails every time is tried again ever more slowly", async () => {
  let failed = 0;
  const t = await withRenderErrors(() => (
    <box
      width={4}
      height={1}
      renderBefore={() => {
        failed++;
        throw new Error("can't draw");
      }}
    />
  ));
  failed = 0;
  t.renderer.requestRender();
  await Bun.sleep(1000);
  // It waits 100, 200, then 400ms: a tight loop would fail dozens of times.
  expect(failed).toBeGreaterThanOrEqual(2);
  expect(failed).toBeLessThanOrEqual(6);
  expect(t.renderer.console.visible).toBe(false);
  const lines = await t.lines();
  expect(lines.length).toBeGreaterThanOrEqual(2);
  expect(lines.length).toBeLessThanOrEqual(failed + 1);
  expect(lines[0].message).toBe("can't draw");
});
