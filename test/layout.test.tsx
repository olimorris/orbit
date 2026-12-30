// Parts of a heavy run at the sizes that press them: the rule, the whole rail, the narrow list, a walkthrough and picking a line.
import { expect, onTestFinished, test } from "bun:test";
import { App } from "../src/tui/app.tsx";
import { fitIds } from "../src/tui/panel.tsx";
import { colour, setColour } from "../src/tui/theme.ts";
import { BRIEF, closeRenders, testRender } from "./fixtures/tui.tsx";
import { heavy, wrapped, type Node } from "./fixtures/layout.tsx";

closeRenders();

test("the done footer shows what fits, then +N", () => {
  const ids = Array.from({ length: 12 }, (_, i) => "T" + (i + 1));
  const f = fitIds(ids, 27);
  expect(f.shown.join(" ").length + 1 + String(f.more).length + 1).toBeLessThanOrEqual(27);
  expect(f.shown.length + f.more).toBe(12);
  expect(fitIds(["T1", "T2"], 27)).toEqual({ shown: ["T1", "T2"], more: 0 });
});

for (const width of [60, 80, 89, 100, 130, 170]) {
  test(`the rule with a context part and a reply label fits at ${width} columns`, async () => {
    const model = heavy();
    model.setContext(100);
    model.openThread("T2");
    const t = await testRender(
      () => <App model={model} agent="claude (opus)" onSubmit={() => {}} onQuit={() => {}} />,
      { width, height: 40 },
    );
    await t.renderOnce();
    expect(wrapped(t.renderer.root as unknown as Node)).toEqual([]);
    expect(t.captureCharFrame()).toMatch(/─ reply to T2 ─.*1\.2M tokens( \(100%\))? ─/);
  });
}

// A tall terminal, so the whole rail shows: every group, Running in full, Queued filling the height, and the second lines.
for (const width of [126, 130, 170]) {
  test(`the whole rail at ${width} columns has its groups, height-filled rows and second lines`, async () => {
    const model = heavy();
    const t = await testRender(() => <App model={model} onSubmit={() => {}} onQuit={() => {}} />, {
      width,
      height: 90,
    });
    await t.renderOnce();
    await Bun.sleep(10);
    await t.renderOnce();
    expect(wrapped(t.renderer.root as unknown as Node)).toEqual([]);
    const f = t.captureCharFrame();
    const rail = f
      .split("\n")
      .map((l) => l.slice(width - 35))
      .join("\n");
    expect(rail).toMatch(/◆ Needs you {2}8/);
    // Each running row has its stage under it.
    const between = (from: RegExp, to: RegExp) => rail.split(from)[1]!.split(to)[0]!;
    const rows = (s: string) => s.split("\n").filter((l) => /^ ?\S T\d+/.test(l)).length;
    // Running has room for every row. Queued fills what is left of the height, then folds.
    expect(rail).not.toMatch(/\+ \d+ more T30/);
    expect(rows(between(/Running {2}7.*\n/, /Queued {2}36/))).toBe(7);
    expect(rail).toMatch(/Queued {2}36/);
    const queuedRows = rows(between(/Queued {2}36.*\n/, /\+ \d+ more T\d+/));
    expect(queuedRows).toBeGreaterThan(2);
    expect(rail).toMatch(new RegExp(`\\+ ${36 - queuedRows} more T`));
    // Every row has its title on line 2. T8's prefix is on its ID line.
    expect(rail).toMatch(/T8 +Lifecycles 5 +\S+\s*\n\s*Rework the/);
    expect(rail).toMatch(/Done {2}13 · ctrl\+g to show/);
    expect(rail).toContain("waits on T16");
  });
}

// Narrow terminals: no task list under the header, and the full-width list at the two widths either side of the cut-over, on both tabs.
for (const width of [60, 89, 110, 125]) {
  for (const tab of ["chat", "tasks"] as const) {
    test(`the narrow list and no task row at ${width} columns on the ${tab} tab`, async () => {
      const model = heavy();
      if (tab === "tasks") model.toggleScreen(true);
      const t = await testRender(() => <App model={model} onSubmit={() => {}} onQuit={() => {}} />, {
        width,
        height: 90,
      });
      await t.renderOnce();
      await Bun.sleep(10);
      await t.renderOnce();
      expect(wrapped(t.renderer.root as unknown as Node)).toEqual([]);
      const lines = t.captureCharFrame().split("\n");
      // No row under the header lists tasks as mark and ID.
      expect(lines.slice(1).some((l) => /[◆▸■✓·]T\d+ [◆▸■✓·]T\d+/.test(l))).toBe(false);
      // The header: tabs and ? keys, on the one line.
      expect(lines[0]).toMatch(/^ {2}Chat {2}Tasks ◆ 8 .*\? keys $/);
      if (tab === "tasks") {
        const f = lines.join("\n");
        // The list at full width: every group, the caps, and titles cut with …. No thread.
        expect(f).toMatch(/◆ Needs you {2}8/);
        expect(f).toMatch(/Running {2}7/);
        expect(f).not.toMatch(/\+ \d+ more T30/);
        expect(f).toMatch(/\+ \d+ more T\d+/);
        if (width < 100) expect(f).toMatch(/Rework the[^\n]*…/);
        expect(f).toMatch(/T16 +━━━━━◆○○/);
        expect(f).toMatch(/T8 +Lifecycles 5 +[━○◆▸■◌✓✗]{4}\s*\n\s*Rework the/);
        expect(f).toMatch(/\n[^\n]*\n? {2}review ready/);
        expect(f).not.toMatch(BRIEF);
      }
    });
  }
}

for (const [width, height] of [
  [80, 24],
  [130, 36],
] as const) {
  test(`the walkthrough scrolls to its last line at ${width}x${height}, with cut lines ending in …`, async () => {
    const model = heavy();
    model.openThread("T17");
    const t = await testRender(() => <App model={model} onSubmit={() => {}} onQuit={() => {}} />, { width, height });
    const draw = async () => {
      for (let i = 0; i < 3; i++) {
        await Bun.sleep(60);
        await t.renderOnce();
      }
    };
    await draw();
    t.mockInput.pressKey("w");
    await draw();
    expect(t.captureCharFrame()).toContain("1. Step 1:");
    expect(t.captureCharFrame()).toMatch(/lines 1–\d+ of \d+/);
    expect(t.captureCharFrame()).toMatch(/↓ \d+ more lines/);
    t.mockInput.pressKey("END");
    await draw();
    const end = t.captureCharFrame();
    expect(end).not.toMatch(/↓ \d+ more line/);
    // Every diff line is longer than the screen, so each one drawn is cut, the last step's last among them.
    expect(end).toContain("const line11 = ");
    const code = end
      .split("\n")
      .filter((l) => l.includes("const line"))
      .map((l) => l.slice(l.indexOf("const line")).split(" │")[0]!.trimEnd());
    expect(code.length).toBeGreaterThan(0);
    for (const line of code) expect(line).toEndWith("…");
  });
}

test("the Tasks key list still fits 24 rows with the walkthrough's key", async () => {
  const model = heavy();
  model.openThread("T17");
  // With the terminal's colours the list's box is solid, so nothing under it shows through.
  const before = { ...colour };
  setColour({ text: "#ffffff", background: "#000000" });
  onTestFinished(() => setColour({ text: before.text, background: before.background }));
  const t = await testRender(() => <App model={model} onSubmit={() => {}} onQuit={() => {}} />, {
    width: 80,
    height: 24,
  });
  await t.renderOnce();
  t.mockInput.pressKey("?");
  await Bun.sleep(20);
  await t.renderOnce();
  const f = t.captureCharFrame();
  expect(f).toMatch(/w +walkthrough/);
  expect(f).toContain("any key closes this");
});

for (const [width, height] of [
  [80, 24],
  [130, 36],
] as const) {
  for (const [name, id, key] of [
    ["spec", "T7", undefined],
    ["walkthrough", "T17", "w"],
  ] as const) {
    test(`picking a line in the ${name} works at ${width}x${height}: the band moves, stays in view and takes a note`, async () => {
      const model = heavy();
      model.openThread(id);
      const before = { ...colour };
      setColour({ text: "#ffffff", background: "#000000", band: "#333355" });
      onTestFinished(() => setColour({ text: before.text, background: before.background, band: before.band }));
      const replies: string[] = [];
      const t = await testRender(
        () => <App model={model} onSubmit={() => {}} onQuit={() => {}} onReply={(_, text) => replies.push(text)} />,
        { width, height },
      );
      const draw = async () => {
        for (let i = 0; i < 3; i++) {
          await Bun.sleep(30);
          await t.renderOnce();
        }
      };
      /** The text on the band, in the main pane. */
      const band = () =>
        t.captureSpans().lines.flatMap((l) => {
          const on = l.spans
            .filter((s) => String(s.bg.toInts()) === "51,51,85,255")
            .map((s) => s.text)
            .join("")
            .trim();
          return on && !on.startsWith("Tasks") && !on.includes("T" + id.slice(1)) ? [on] : [];
        });
      const press = async (k: string, times = 1) => {
        for (let i = 0; i < times; i++) t.mockInput.pressKey(k);
        await draw();
      };
      await draw();
      if (key) await press(key);
      await press("n");
      const first = band();
      expect(first.length).toBeGreaterThan(0);
      await press("j", 25);
      expect(band().length).toBeGreaterThan(0);
      expect(band()).not.toEqual(first);
      await press("RETURN");
      expect(band().length).toBeGreaterThan(0);
      // A note of several lines shrinks the view, and the picked line stays in it.
      await t.mockInput.typeText("a long note ".repeat(40));
      await draw();
      expect(band().length).toBeGreaterThan(0);
      expect(t.captureCharFrame()).toContain("comment on " + id);
      await press("RETURN");
      expect(replies).toHaveLength(1);
      expect(replies[0]).toContain("a long note");
    });
  }
}
