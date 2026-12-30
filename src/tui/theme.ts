import { mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { createStore } from "solid-js/store";
import type { StageKind } from "../config/lifecycle.ts";

/** Built-in colours, used until the terminal reports its own palette. */
const builtInStages = {
  plan: "#8b5cf6",
  spec: "#3b82f6",
  report: "#6366f1",
  build: "#14b8a6",
  review: "#d946ef",
  merge: "#22c55e",
};
/** What has a colour: each kind of stage, and plan for your chat with the orchestrator. */
export type Kind = StageKind | "plan";
/** A stage's name, as tasks, messages and moves hold it. A written lifecycle names its own. */
export type Stage = Kind | (string & {});
export const [stageColour, setStageColour] = createStore<Record<Kind, string>>({ ...builtInStages });

/** The logo's colours, left to right: the terminal's ANSI red, yellow, green, cyan, blue and magenta. Built-in until the palette arrives. */
export const [rainbow, setRainbow] = createStore<string[]>([
  "#ef4444",
  "#eab308",
  "#22c55e",
  "#06b6d4",
  "#3b82f6",
  "#d946ef",
]);
/** Palette indexes of the rainbow: red 1, yellow 3, green 2, cyan 6, blue 4, magenta 5. */
export const rainbowIndexes = [1, 3, 2, 6, 4, 5];

const rgbOf = (hex: string) => {
  const n = parseInt(hex.replace("#", "").slice(0, 6), 16);
  return [(n >> 16) & 255, (n >> 8) & 255, n & 255] as const;
};
const luminanceOf = (hex: string) => {
  const [r, g, b] = rgbOf(hex);
  return (0.2126 * r + 0.7152 * g + 0.0722 * b) / 255;
};

/** Moves a colour toward another by t (0 to 1). Bands are the terminal's background nudged toward its text colour. */
export function mix(from: string, to: string, t: number): string {
  const a = rgbOf(from),
    b = rgbOf(to);
  return (
    "#" +
    a
      .map((c, i) =>
        Math.round(c + (b[i]! - c) * t)
          .toString(16)
          .padStart(2, "0"),
      )
      .join("")
  );
}

/** WCAG contrast between two colours, 1 to 21. */
export function contrast(a: string, b: string): number {
  const light = (hex: string) => {
    const [r, g, b] = rgbOf(hex).map((c) =>
      c / 255 <= 0.04045 ? c / 255 / 12.92 : ((c / 255 + 0.055) / 1.055) ** 2.4,
    );
    return 0.2126 * r! + 0.7152 * g! + 0.0722 * b!;
  };
  const x = light(a),
    y = light(b);
  return (Math.max(x, y) + 0.05) / (Math.min(x, y) + 0.05);
}

/** A colour that reads on a background: itself, or the least step toward white or black that has a contrast of 4.5. */
export function readable(fg: string, bg: string): string {
  const end = contrast("#ffffff", bg) > contrast("#000000", bg) ? "#ffffff" : "#000000";
  for (let t = 0; t < 1; t += 0.1) {
    const c = mix(fg, end, t);
    if (contrast(c, bg) >= 4.5) return c;
  }
  return end;
}

/** What a terminal that won't say its colours is assumed to have, by its light or dark mode. */
const assumed = { light: { bg: "#fafafa", fg: "#383a42" }, dark: { bg: "#1e1e1e", fg: "#abb2bf" } };

/** Orbit draws on the terminal's own background and text colour, so it works on light and dark themes. */
export const [colour, setColour] = createStore<{
  needsYou: string;
  blocked: string;
  dim: string;
  faint: string;
  text?: string;
  background?: string;
  you?: string;
  band?: string;
}>({
  needsYou: "#d97706",
  blocked: "#dc2626",
  dim: "#6b7280",
  faint: "#9ca3af",
});

/** The ANSI colour of each kind of code in a diff: magenta, green, yellow, blue, cyan and dim. */
const syntaxIndexes: Record<string, number> = {
  keyword: 5,
  conditional: 5,
  repeat: 5,
  string: 2,
  character: 2,
  number: 3,
  boolean: 3,
  constant: 3,
  function: 4,
  method: 4,
  constructor: 4,
  type: 6,
  module: 6,
  tag: 4,
  attribute: 6,
  comment: 8,
  preproc: 8,
  label: 6,
  "markup.heading": 5,
  "markup.raw": 6,
  "markup.link": 4,
  "markup.list": 8,
  "markup.quote": 8,
};
/** Built-in, by ANSI index, until the terminal reports its own palette. */
const builtInSyntax: Record<number, string> = {
  2: "#16a34a",
  3: "#ca8a04",
  4: "#2563eb",
  5: "#c026d3",
  6: "#0891b2",
  8: "#6b7280",
};
/** The colours of code in a diff, by tree-sitter group. */
export const [syntaxColour, setSyntaxColour] = createStore<Record<string, string>>(
  Object.fromEntries(Object.entries(syntaxIndexes).map(([group, i]) => [group, builtInSyntax[i]!])),
);

/**
 * Sets the terminal's background and text colour, and the bands drawn from them: your messages' band and the
 * selected row's band. Both step from the background toward the text colour, so they show on light and dark.
 */
export function useBase(bg: string, fg: string) {
  setColour({ text: fg, background: bg, you: mix(bg, fg, 0.07), band: mix(bg, fg, 0.14) });
}

/** The same from the terminal's light or dark mode, when it won't report its colours. */
export function useMode(mode: "light" | "dark") {
  useBase(assumed[mode].bg, assumed[mode].fg);
}

/**
 * Takes Orbit's colours from the terminal's 16 ANSI colours, so it matches your terminal theme.
 * Plan magenta, spec blue, report bright blue, build cyan, review bright magenta, merge green, needs you yellow, blocked red.
 */
export function usePalette(palette: (string | null)[], foreground?: string | null, background?: string | null) {
  // Text uses the terminal's own foreground, which is softer than the white OpenTUI draws by default.
  // Overlays like the key list need a solid background, so they hide what's under them.
  if (background) {
    const mode = luminanceOf(background) < 0.5 ? "dark" : "light";
    useBase(background, foreground ?? assumed[mode].fg);
  } else if (foreground) setColour("text", foreground);
  const at = (i: number) => palette[i] ?? undefined;
  const pick = <T extends Record<string, string>>(cur: T, map: Record<keyof T, number>) =>
    Object.fromEntries(Object.entries(map).map(([k, i]) => [k, at(i) ?? cur[k]])) as T;
  setRainbow(rainbow.map((c, i) => at(rainbowIndexes[i]!) ?? c));
  setStageColour(pick(stageColour, { plan: 5, spec: 4, report: 12, build: 6, review: 13, merge: 2 }));
  setSyntaxColour(
    Object.fromEntries(Object.entries(syntaxIndexes).map(([group, i]) => [group, at(i) ?? syntaxColour[group]!])),
  );
  setColour({
    needsYou: at(3) ?? colour.needsYou,
    blocked: at(1) ?? colour.blocked,
    dim: at(8) ?? colour.dim,
    faint: at(8) ?? colour.faint,
  });
}

/** What a terminal said its colours are. */
export type TerminalColours = { palette: (string | null)[]; foreground?: string | null; background?: string | null };

/** How often Orbit asks the terminal for its colours at a start, the first time included, and the gap between, in ms. */
export const COLOUR_TRIES = 8;
export const COLOUR_GAP_MS = 500;

/** Whether a reply says anything, and whether it says everything: background, text and all 16 ANSI colours. */
export const answered = (r?: TerminalColours) => !!r && !!(r.background || r.foreground || r.palette.some(Boolean));
export const answeredInFull = (r?: TerminalColours) =>
  !!r?.background && !!r.foreground && Array.from({ length: 16 }, (_, i) => r.palette[i]).every(Boolean);

const modeOf = (bg: string) => (luminanceOf(bg) < 0.5 ? "dark" : "light");

/**
 * Colours the screen from the terminal's reply. What the reply leaves out, such as all of it when it's late, comes from
 * `last`, the colours the terminal gave before, unless it has since switched light or dark. With no background from
 * either, the light or dark mode stands in. Returns where the background came from, and the colours to keep for next time.
 */
export function applyColours(
  reply: TerminalColours | undefined,
  last: TerminalColours | undefined,
  mode?: "light" | "dark" | null,
) {
  const now = reply?.background ? modeOf(reply.background) : mode;
  const old = last && (!now || !last.background || modeOf(last.background) === now) ? last : undefined;
  const merged: TerminalColours = {
    palette: Array.from({ length: 16 }, (_, i) => reply?.palette[i] ?? old?.palette[i] ?? null),
    foreground: reply?.foreground ?? old?.foreground,
    background: reply?.background ?? old?.background,
  };
  usePalette(merged.palette, merged.foreground, merged.background);
  if (!merged.background && mode) useMode(mode);
  const source: "terminal" | "saved" | "fallback" = reply?.background
    ? "terminal"
    : old?.background
      ? "saved"
      : "fallback";
  return { source, keep: answered(merged) ? merged : last };
}

/** Where the terminal's colours are kept, so a reload or restart can use them when the terminal is slow to answer. */
export type ColourStore = { load(): TerminalColours | undefined; save(colours: TerminalColours): void };

/**
 * Keeps them in .orbit/state/palette.json. Only a start in the same terminal, after a reload or a restart that
 * bin/orbit relaunched, reads what the run before saved. Any other may be in another terminal, so it drops the file. A file that can't be read or written only costs the saved colours.
 */
export function fileColours(repo: string, sameTerminal: boolean): ColourStore {
  const file = join(repo, ".orbit/state/palette.json");
  if (!sameTerminal)
    try {
      rmSync(file, { force: true });
    } catch {}
  return {
    load() {
      try {
        const saved = JSON.parse(readFileSync(file, "utf8")) as TerminalColours;
        return Array.isArray(saved?.palette) ? saved : undefined;
      } catch {
        return undefined;
      }
    },
    save(colours) {
      try {
        mkdirSync(dirname(file), { recursive: true });
        writeFileSync(file, JSON.stringify(colours) + "\n");
      } catch {}
    },
  };
}
