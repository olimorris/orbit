import { createStore } from "solid-js/store";

/** Built-in colours, used until the terminal reports its own palette. */
const builtInStages = {
  plan: "#8b5cf6",
  spec: "#3b82f6",
  build: "#14b8a6",
  review: "#d946ef",
  merge: "#22c55e",
};
export type Stage = keyof typeof builtInStages;
export const stages = Object.keys(builtInStages) as Stage[];
export const [stageColour, setStageColour] = createStore<Record<Stage, string>>({ ...builtInStages });

/** The logo's colours, left to right: the terminal's ANSI red, yellow, green, cyan, blue and magenta. Built-in until the palette arrives. */
export const [rainbow, setRainbow] = createStore<string[]>(["#ef4444", "#eab308", "#22c55e", "#06b6d4", "#3b82f6", "#d946ef"]);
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
  const a = rgbOf(from), b = rgbOf(to);
  return "#" + a.map((c, i) => Math.round(c + (b[i]! - c) * t).toString(16).padStart(2, "0")).join("");
}

/** What a terminal that won't say its colours is assumed to have, by its light or dark mode. */
const assumed = { light: { bg: "#fafafa", fg: "#383a42" }, dark: { bg: "#1e1e1e", fg: "#abb2bf" } };

/** Ratchet draws on the terminal's own background and text colour, so it works on light and dark themes. */
export const [colour, setColour] = createStore<{ needsYou: string; blocked: string; dim: string; faint: string; text?: string; background?: string; you?: string; band?: string }>({
  needsYou: "#d97706",
  blocked: "#dc2626",
  dim: "#6b7280",
  faint: "#9ca3af",
});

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
 * Takes Ratchet's colours from the terminal's 16 ANSI colours, so it matches your terminal theme.
 * Plan magenta, spec blue, build cyan, review bright magenta, merge green, needs you yellow, blocked red.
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
  setStageColour(pick(stageColour, { plan: 5, spec: 4, build: 6, review: 13, merge: 2 }));
  setColour({ needsYou: at(3) ?? colour.needsYou, blocked: at(1) ?? colour.blocked, dim: at(8) ?? colour.dim, faint: at(8) ?? colour.faint });
}
