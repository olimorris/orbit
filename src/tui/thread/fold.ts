// Folding the long items of a task's thread: what each is called, whether it's open, and how much of it shows.
import type { Renderable, Selection } from "@opentui/core";
import type { Model } from "../model.ts";
import type { ThreadItem } from "./thread.tsx";

/** The drawn lines of its body a folded item shows. */
export const FOLD_LINES = 3;

/** The line under a body too long to show folded. */
export const foldLine = (hidden: number, open: boolean) =>
  open ? "▾ less" : `▸ ${hidden} more line${hidden === 1 ? "" : "s"}`;

/** Which item this is among its thread's, whatever quiet hides around it. Undefined for one that doesn't fold. */
export function foldKey(item: ThreadItem): string | undefined {
  switch (item.kind) {
    case "brief":
      return "brief:" + item.at;
    case "spec":
      return "spec:" + item.version;
    case "result":
      return `result:${item.at}:${item.label}`;
    default:
      return undefined;
  }
}

/** What the row above the thread calls an item that folds. */
export function foldName(item: ThreadItem): string | undefined {
  switch (item.kind) {
    case "brief":
      return "Brief";
    case "spec":
      return "Spec v" + item.version;
    case "result":
      return item.review ? "Review" : item.label === "Build summary" ? "Build" : item.label;
    default:
      return undefined;
  }
}

/** Where the model keeps whether an item is open. A waiting spec has a place of its own, so it folds once it's answered. */
const openId = (taskId: string, item: ThreadItem) =>
  `${taskId}/${foldKey(item)}${item.kind === "spec" && item.waiting ? "/waiting" : ""}`;

/** Whether an item shows whole: you opened it, it's a spec waiting for you that you haven't closed, or you're commenting on it. */
export function isOpen(model: Model, taskId: string, item: ThreadItem): boolean {
  const said = model.state.opened[openId(taskId, item)];
  if (item.kind !== "spec") return said ?? false;
  return model.state.comment?.version === item.version || (said ?? !!item.waiting);
}

export const setOpen = (model: Model, taskId: string, item: ThreadItem, open: boolean) =>
  model.setOpen(openId(taskId, item), open);

type Point = { x: number; y: number };

/** A selection's ends kept to the rows `top` to `bottom` (not included). Undefined when it's all outside them. */
export function clampSelection(
  ends: { anchor: Point; focus: Point },
  top: number,
  bottom: number,
): { anchor: Point; focus: Point } | undefined {
  const { anchor, focus } = ends;
  if (Math.max(anchor.y, focus.y) < top || Math.min(anchor.y, focus.y) >= bottom) return undefined;
  const keep = (p: Point): Point => (p.y < top ? { x: -1, y: top } : p.y >= bottom ? { x: 100_000, y: bottom - 1 } : p);
  return { anchor: keep(anchor), focus: keep(focus) };
}

/**
 * Keeps a drag from copying lines `clip` hides. OpenTUI selects by where text is laid out, and a folded body's hidden
 * lines are laid out over the items below it.
 */
export function selectShown(clip: Renderable, folded: () => boolean) {
  const seen = new WeakSet<Renderable>();
  const guard = (el: Renderable) => {
    if (el.selectable && !seen.has(el)) {
      seen.add(el);
      const select = el.onSelectionChanged.bind(el);
      el.onSelectionChanged = (selection: Selection | null) => {
        if (!selection || !folded()) return select(selection);
        const ends = clampSelection(selection, clip.y, clip.y + clip.height);
        return select(
          ends
            ? (Object.create(selection, { anchor: { value: ends.anchor }, focus: { value: ends.focus } }) as Selection)
            : null,
        );
      };
    }
    for (const child of el.getChildren()) guard(child as Renderable);
  };
  // The walk that selects asks for these first. Markdown makes its text as it goes, so it's guarded then.
  const own = clip.getChildrenSortedByPrimaryAxis.bind(clip);
  clip.getChildrenSortedByPrimaryAxis = () => {
    for (const child of clip.getChildren()) guard(child as Renderable);
    return own();
  };
}
