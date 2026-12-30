// Colours that follow the terminal's palette.
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { RGBA } from "@opentui/core";
import { afterEach, expect, test } from "bun:test";
import { flushLog, initLog, stopLog } from "../src/log.ts";
import { App } from "../src/tui/app.tsx";
import { createModel } from "../src/tui/model.ts";
import { closeRenders, testRender, setup, settle } from "./fixtures/tui.tsx";
import { tempDir } from "./temp.ts";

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
  usePalette(
    Array.from({ length: 16 }, () => null),
    "#383a42",
    "#fafafa",
  );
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
    (t.renderer as any).getPalette = async () => ({
      palette: palette(c),
      defaultForeground: fg,
      defaultBackground: bg,
    });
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
  (t.renderer as any).getPalette = async () => {
    throw new Error("no palette");
  };
  t.renderer.emit("theme_mode", "dark");
  await settle(t);
  expect(colour.background).toBe("#1e1e1e");
});

test("the input's cursor is the colour of the text, in light and dark", async () => {
  const t = await setup(100);
  const switchTo = async (mode: "light" | "dark", bg: string, fg: string) => {
    (t.renderer as any).getPalette = async () => ({
      palette: Array.from({ length: 16 }, () => "#445566"),
      defaultForeground: fg,
      defaultBackground: bg,
    });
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
  const { colour, setColour, stageColour, setStageColour, rainbow, setRainbow, fileColours } = await import(
    "../src/tui/theme.ts"
  );
  const dir = tempDir();
  const builtIn = () => {
    setColour({
      dim: "#6b7280",
      faint: "#9ca3af",
      text: undefined,
      background: undefined,
      you: undefined,
      band: undefined,
    });
    setStageColour("plan", "#8b5cf6");
    setRainbow(0, "#ef4444");
  };
  const seen = () => ({ ...colour, plan: stageColour.plan, rainbow: [...rainbow] });
  let last: Awaited<ReturnType<typeof testRender>> | undefined;
  const run = async (reloaded: boolean, reply?: object) => {
    // The app before it is still asking for its colours, and a late answer would replace this one's.
    last?.renderer.destroy();
    builtIn();
    const t = (last = await testRender(
      () => (
        <App
          model={createModel({ planning: false })}
          colours={fileColours(dir, reloaded)}
          onSubmit={() => {}}
          onQuit={() => {}}
        />
      ),
      { width: 100, height: 16 },
    ));
    (t.renderer as any).getPalette = async () => {
      if (!reply) throw new Error("timed out");
      return reply;
    };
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

// The launch's own query always misses here: the test renderer has no terminal to answer it.
const ansi = (c: string) => Array.from({ length: 16 }, (_, i) => c + i.toString(16).padStart(2, "0"));
const night = { palette: ansi("#4455"), defaultForeground: "#c0caf5", defaultBackground: "#222435" };
const day = { palette: ansi("#6677"), defaultForeground: "#383a42", defaultBackground: "#fafafa" };
const until = async (f: () => unknown, ms = 10_000) => {
  const end = Date.now() + ms;
  while (!f() && Date.now() < end) await Bun.sleep(20);
  expect(!!f()).toBe(true);
};

/** Starts the app with a terminal that answers each later query with reply(). saved: the colours the run before kept. */
async function start(o: { saved?: typeof night; reply: () => unknown }) {
  const { fileColours, setColour, setStageColour } = await import("../src/tui/theme.ts");
  setColour({
    dim: "#6b7280",
    faint: "#9ca3af",
    text: undefined,
    background: undefined,
    you: undefined,
    band: undefined,
  });
  setStageColour("plan", "#8b5cf6");
  const dir = tempDir();
  const file = join(dir, ".orbit/state/palette.json");
  if (o.saved)
    fileColours(dir, true).save({
      palette: o.saved.palette,
      foreground: o.saved.defaultForeground,
      background: o.saved.defaultBackground,
    });
  initLog(dir, {});
  const asked = { count: 0 };
  const t = await testRender(
    () => (
      <App
        model={createModel({ planning: false })}
        colours={fileColours(dir, !!o.saved)}
        onSubmit={() => {}}
        onQuit={() => {}}
      />
    ),
    { width: 100, height: 16 },
  );
  (t.renderer as any).getPalette = async () => {
    asked.count++;
    const r = await o.reply();
    if (!r) throw new Error("timed out");
    return r;
  };
  await settle(t);
  const themes = () => {
    flushLog();
    const log = join(dir, ".orbit/state/log.jsonl");
    if (!existsSync(log)) return [];
    // The log is appended in the background, so the last line may be only part written.
    return readFileSync(log, "utf8")
      .split("\n")
      .slice(0, -1)
      .map((l) => JSON.parse(l))
      .filter((l) => l.event === "theme")
      .map((l) => l.palette as string);
  };
  /** themes(), once n of them have reached the file. */
  const logged = async (n: number) => {
    await until(() => themes().length >= n);
    return themes();
  };
  // The launch's own query can outlast settle() on a busy machine, and nothing is logged until it's handled.
  await logged(1);
  return { t, asked, logged, saved: () => (existsSync(file) ? JSON.parse(readFileSync(file, "utf8")) : undefined) };
}
afterEach(() => stopLog());

for (const [name, saved, first] of [
  ["saved", day, "saved"],
  ["built-in", undefined, "fallback"],
] as const) {
  test(`a late answer replaces the ${name} colours by itself, is saved, and ends the asking`, async () => {
    const { colour, stageColour } = await import("../src/tui/theme.ts");
    let reply: unknown;
    const a = await start({ saved, reply: () => reply });
    expect(await a.logged(1)).toEqual([first]);
    if (saved) expect(colour.background).toBe(day.defaultBackground);
    await until(() => a.asked.count === 1);
    reply = night;
    await until(() => colour.background === night.defaultBackground);
    expect(stageColour.plan).toBe(night.palette[5]!);
    expect(a.saved()).toEqual({
      palette: night.palette,
      foreground: night.defaultForeground,
      background: night.defaultBackground,
    });
    expect(await a.logged(2)).toEqual([first, "terminal"]);
    await Bun.sleep(1200);
    expect(a.asked.count).toBe(2);
  });
}

test("a partial answer is used at once, and the asking goes on for the rest", async () => {
  const { colour, stageColour } = await import("../src/tui/theme.ts");
  let reply: unknown = { ...night, palette: [] };
  const a = await start({ reply: () => reply });
  await until(() => colour.background === night.defaultBackground);
  expect(stageColour.plan).toBe("#8b5cf6");
  reply = night;
  await until(() => stageColour.plan === night.palette[5]);
});

test("a terminal that never answers is asked a fixed number of times, and the first colours stay", async () => {
  const { colour, COLOUR_TRIES } = await import("../src/tui/theme.ts");
  const a = await start({ saved: night, reply: () => undefined });
  await until(() => a.asked.count === COLOUR_TRIES - 1);
  await Bun.sleep(1200);
  expect(a.asked.count).toBe(COLOUR_TRIES - 1);
  expect(colour.background).toBe(night.defaultBackground);
  expect(await a.logged(1)).toEqual(["saved"]);
});

test("closing the app ends the asking, and drops an answer on its way", async () => {
  const { colour } = await import("../src/tui/theme.ts");
  const late = Promise.withResolvers<unknown>();
  const a = await start({ saved: night, reply: () => late.promise });
  await until(() => a.asked.count === 1);
  a.t.renderer.destroy();
  late.resolve(day);
  await Bun.sleep(1200);
  expect(a.asked.count).toBe(1);
  expect(colour.background).toBe(night.defaultBackground);
});

test("a light or dark switch while Orbit is asking drops the older query's answer, and the asking goes on", async () => {
  const { colour } = await import("../src/tui/theme.ts");
  const older = Promise.withResolvers<unknown>();
  let reply: () => unknown = () => older.promise;
  const a = await start({ saved: night, reply: () => reply() });
  await until(() => a.asked.count === 1);
  // The switch's own query misses too, so the light mode stands in.
  reply = () => undefined;
  a.t.renderer.emit("theme_mode", "light");
  await until(() => colour.background === "#fafafa");
  older.resolve(night);
  await settle(a.t);
  expect(colour.background).toBe("#fafafa");
  expect(colour.text).toBe("#383a42");
  const light = { ...day, defaultBackground: "#eeeeee" };
  reply = () => light;
  await until(() => colour.background === "#eeeeee");
  expect(await a.logged(3)).toEqual(["saved", "fallback", "terminal"]);
  expect(a.saved().background).toBe("#eeeeee");
});
