// Colours that follow the terminal's palette.
import { mkdtemp } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { RGBA } from "@opentui/core";
import { expect, test } from "bun:test";
import { App } from "../src/tui/app.tsx";
import { createModel } from "../src/tui/model.ts";
import { closeRenders, testRender, setup, settle } from "./fixtures/tui.tsx";

closeRenders();

test("bands step from the terminal's background toward its text, on light and dark themes", async () => {
  const { useBase, mix, colour } = await import("../src/tui/theme.ts");
  const lum = (h: string) => parseInt(h.slice(1, 3), 16);
  // One Dark Pro Light: a light background with dark text. The bands go darker than the background, not lighter.
  useBase("#fafafa", "#383a42");
  expect(colour.background).toBe("#fafafa");
  expect(lum(colour.you!)).toBeLessThan(lum("#fafafa"));
  expect(lum(colour.band!)).toBeLessThan(lum(colour.you!));
  expect(lum(colour.band!)).toBeGreaterThan(lum("#383a42"));
  useBase("#22252f", "#abb2bf");
  expect(lum(colour.you!)).toBeGreaterThan(lum("#22252f"));
  expect(lum(colour.band!)).toBeGreaterThan(lum(colour.you!));
  expect(mix("#000000", "#ffffff", 0.5)).toBe("#808080");
});

test("a light palette sets the key list's background and the bands from the terminal, not dark fallbacks", async () => {
  const { usePalette, useMode, colour } = await import("../src/tui/theme.ts");
  usePalette(Array.from({ length: 16 }, () => null), "#383a42", "#fafafa");
  expect(colour.background).toBe("#fafafa");
  expect(colour.text).toBe("#383a42");
  expect(colour.you).not.toBe("#fafafa");
  useMode("light");
  expect(colour.background).toBe("#fafafa");
  expect(parseInt(colour.you!.slice(1, 3), 16)).toBeLessThan(250);
});

test("colours follow the terminal palette", async () => {
  const { usePalette, stageColour, colour } = await import("../src/tui/theme.ts");
  const p = Array.from({ length: 16 }, (_, i) => "#0000" + i.toString(16).padStart(2, "0"));
  usePalette(p);
  expect(stageColour.plan).toBe(p[5]!);
  expect(stageColour.review).toBe(p[13]!);
  expect(colour.needsYou).toBe(p[3]!);
});

test("colours follow the terminal when it switches light or dark", async () => {
  const { colour, stageColour } = await import("../src/tui/theme.ts");
  const t = await setup(100);
  const palette = (c: string) => Array.from({ length: 16 }, () => c);
  const switchTo = async (mode: "light" | "dark", bg: string, fg: string, c: string) => {
    (t.renderer as any).getPalette = async () => ({ palette: palette(c), defaultForeground: fg, defaultBackground: bg });
    t.renderer.emit("theme_mode", mode);
    await settle(t);
  };
  await switchTo("dark", "#1e1e1e", "#abb2bf", "#112233");
  const dark = { band: colour.band, you: colour.you, plan: stageColour.plan };
  await switchTo("light", "#fafafa", "#383a42", "#445566");
  expect(colour.band).not.toBe(dark.band);
  expect(colour.you).not.toBe(dark.you);
  expect(stageColour.plan).toBe("#445566");
  expect(colour.background).toBe("#fafafa");
  // A terminal that won't give its palette falls back on the mode.
  (t.renderer as any).getPalette = async () => { throw new Error("no palette"); };
  t.renderer.emit("theme_mode", "dark");
  await settle(t);
  expect(colour.background).toBe("#1e1e1e");
});

test("the input's cursor is the colour of the text, in light and dark", async () => {
  const t = await setup(100);
  const switchTo = async (mode: "light" | "dark", bg: string, fg: string) => {
    (t.renderer as any).getPalette = async () => ({ palette: Array.from({ length: 16 }, () => "#445566"), defaultForeground: fg, defaultBackground: bg });
    t.renderer.emit("theme_mode", mode);
    await settle(t);
  };
  const cursor = () => (t.renderer.currentFocusedRenderable as unknown as { cursorColor: RGBA }).cursorColor.toInts();
  await switchTo("light", "#fafafa", "#383a42");
  expect(cursor()).toEqual([0x38, 0x3a, 0x42, 255]);
  await switchTo("dark", "#1e1e1e", "#abb2bf");
  expect(cursor()).toEqual([0xab, 0xb2, 0xbf, 255]);
});

test("a reload with no palette reply keeps the colours the terminal gave before", async () => {
  const { colour, setColour, stageColour, setStageColour, rainbow, setRainbow, fileColours } = await import("../src/tui/theme.ts");
  const dir = await mkdtemp(join(tmpdir(), "orbit-"));
  const builtIn = () => {
    setColour({ dim: "#6b7280", faint: "#9ca3af", text: undefined, background: undefined, you: undefined, band: undefined });
    setStageColour("plan", "#8b5cf6");
    setRainbow(0, "#ef4444");
  };
  const seen = () => ({ ...colour, plan: stageColour.plan, rainbow: [...rainbow] });
  const run = async (reloaded: boolean, reply?: object) => {
    builtIn();
    const t = await testRender(() => <App model={createModel({ planning: false })} colours={fileColours(dir, reloaded)} onSubmit={() => {}} onQuit={() => {}} />, { width: 100, height: 16 });
    (t.renderer as any).getPalette = async () => { if (!reply) throw new Error("timed out"); return reply; };
    // The launch's own query has no terminal to answer it. A mode report asks again.
    await settle(t);
    t.renderer.emit("theme_mode", "dark");
    await settle(t);
    return t;
  };
  const palette = Array.from({ length: 16 }, (_, i) => "#4455" + i.toString(16).padStart(2, "0"));
  await run(false, { palette, defaultForeground: "#c0caf5", defaultBackground: "#222435" });
  const before = seen();
  expect(before.faint).toBe(palette[8]!);

  const t = await run(true);
  expect(seen()).toEqual(before);
  const spans = t.captureSpans().lines.flatMap((l) => l.spans);
  const fg = (text: string) => spans.find((x) => x.text.includes(text))!.fg.toInts();
  const saved = RGBA.fromHex(palette[8]!).toInts();
  expect(fg("────")).toEqual(saved);
  expect(fg("0 tokens")).toEqual(saved);

  // A reply that has the background but not the ANSI colours takes the rest from before.
  await run(true, { palette: [], defaultForeground: "#c0caf5", defaultBackground: "#222435" });
  expect(seen()).toEqual(before);

  // A start that isn't a reload may be in another terminal, so it falls back as a first launch does.
  await run(false);
  expect(colour.faint).toBe("#9ca3af");
  expect(colour.background).toBe("#1e1e1e");
});
