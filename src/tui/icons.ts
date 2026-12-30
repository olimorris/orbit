// The TUI's icons, which tui.icons in the personal config can swap. One may be one or two cells wide, so measure it.

export const DEFAULT_ICONS = {
  link: "↗",
  needsYou: "◆",
  blocked: "■",
  working: "▸",
  queued: "◌",
  done: "✓",
  dropped: "✗",
};
export type IconName = keyof typeof DEFAULT_ICONS;
export type Icons = Record<IconName, string>;

/** The icons in use. run.tsx sets them once at startup, so read them when drawing, never into a module's constant. */
export const icons: Icons = { ...DEFAULT_ICONS };

/** Uses these icons, and the default for every name left out. */
export const setIcons = (own: Partial<Icons> = {}) => void Object.assign(icons, DEFAULT_ICONS, own);

/** Text wide enough for a tui.icons entry: one or two cells, with no control characters. */
export const isIcon = (v: unknown): v is string =>
  typeof v === "string" && !/\p{Cc}/u.test(v) && [1, 2].includes(Bun.stringWidth(v));

export const iconWidth = (icon: string) => Bun.stringWidth(icon);

/** Pads an icon (or a spinner frame) with spaces, so what follows lines up with the other rows. */
export const padIcon = (icon: string, width: number) => icon + " ".repeat(Math.max(0, width - iconWidth(icon)));

/** The widest of these icons, and at least the spinner's one cell. */
export const widest = (...names: IconName[]) => Math.max(1, ...names.map((n) => iconWidth(icons[n])));

/** The widest mark a task can lead with. */
export const stateWidth = () => widest("needsYou", "blocked", "working", "queued", "done", "dropped");
