/**
 * The open task's thread and its walkthrough, as drawn, and where each is scrolled to. `App` says which task it is, what
 * size it has and whether something covers the thread, and asks for the rest through `ThreadActions`. Nothing else
 * touches either scrollbox.
 *
 * An element has its place only after a layout, so keep to these:
 * - A change to the mark or a fold is scrolled to after the next layout, and again after the one that follows (`settled`).
 * - A landing is put right each time the thread's content resizes, for up to 1 second. You scrolling or moving the mark ends it.
 * - Picking a line redraws the rows at other heights. So the heights and the scroll position are read before
 *   `startComment`, and the scroll by what changed comes after the layout.
 * - A place from before a reload is put back after every layout, until the screen has settled.
 * - Covered, the thread is hidden and stays mounted, so it comes back where it was.
 */
import { Show, createMemo, onCleanup } from "solid-js";
import type { Renderable, ScrollBoxRenderable } from "@opentui/core";
import { useRenderer } from "@opentui/solid";
import {
  CRITERION_ID,
  diffId,
  pickId,
  regrown,
  rowId,
  specRows,
  walkRows,
  type Pickable,
  type Row,
} from "./comment.ts";
import { FOLD_LINES, isOpen, setOpen } from "./fold.ts";
import type { Place, Scroll } from "../handover.ts";
import { codeBlocks } from "../lines.tsx";
import type { Model, Task } from "../model.ts";
import {
  NEW_MARKER_ID,
  ThreadScroll,
  WalkthroughView,
  bodyId,
  itemId,
  latestSpecOf,
  stopsOf,
  threadItemsOf,
  walkthroughOf,
  type Stop,
} from "./thread.tsx";

/** Where the thread and the walkthrough are scrolled to. */
type ThreadPlace = Pick<Place, "thread" | "walkthrough">;

/** What `App` can ask of the open thread. The mark is the item in the model's `highlight`. */
export type ThreadActions = {
  // These four scroll the walkthrough when it's open, else the thread.
  toTop(): void;
  toEnd(): void;
  /** Up (-1) or down (1) half the view. */
  scrollHalfPage(dir: 1 | -1): void;
  scrollPage(dir: 1 | -1): void;

  /** The thread to its "new" marker, or to its end without one. For a thread that was just opened. */
  toNew(): void;
  /** The thread to its end, whether or not the walkthrough is open. */
  toThreadEnd(): void;
  /** The same, for when the walkthrough over the thread has only just closed. */
  toThreadEndOnceShown(): void;

  /** Where both are, for the next Orbit on a reload. A hidden one has no place to give. */
  place(): ThreadPlace;
  /** Puts both where the last Orbit had them, and holds them there until `placed`. */
  restore(place: ThreadPlace, placed: Promise<unknown>): void;

  /** Scrolls as little as shows the marked item. */
  showMark(): void;
  /** Keeps the marked item's first line in view as the thread around it changes, unless you've scrolled off it. */
  keepMarkInView(): void;
  /** Puts the marked item at the top. */
  landOnMark(): void;
  /** Opens or folds the marked item, with its first line kept in view. One with nothing folded away stays as it is. */
  toggleMark(): void;

  /** Whether an open spec is in view, for `startPicking` to pick from. */
  hasSpecInView(): boolean;
  /** Picks the first line in view, of the walkthrough or an open spec, to comment on. False when neither is in view. */
  startPicking(): boolean;
  /** To the next (1) or previous (-1) line you can comment on. */
  movePick(dir: 1 | -1): void;
  /** Scrolls the picked line into view, as after a resize. */
  showPick(): void;
  /** The line you're picking. */
  pickedLine(): Pickable | undefined;
  /** The walkthrough's diff line you're on: the picked one, else the first in view. With none there, the next one down, else the last. */
  walkthroughLine(): Pickable["diff"];
};

export type ThreadViewProps = {
  /** Gets the actions, and undefined once the view closes. */
  ref: (thread: ThreadActions | undefined) => void;
  model: Model;
  /** The open task. */
  task: Task;
  /** The thread ends with the live line. */
  live: boolean;
  /** The agent and model on the task, for the live line. */
  agent?: string;
  width: number;
  /** Nothing covers the thread: neither the walkthrough nor the cost view. */
  threadShown: boolean;
  onOpenUrl?: (url: string) => void;
  /** A click on an item, by its key. */
  onPress: (key: string) => void;
  /** A click on a review round in the thread. */
  onReviews: (round: number) => void;
};

/** How long a landing is put right for: a thread just opened counts its lines as it draws. */
const LANDING_MS = 1000;

/** The height of each table and code block drawn under node, top to bottom. A criterion's stay as they are while you pick, so they're left out. */
function blockHeights(node: Renderable): number[] {
  if (node.id === CRITERION_ID) return [];
  if (codeBlocks.has(node) || node.constructor.name === "TextTableRenderable") return [node.height];
  return node.getChildren().flatMap((child) => blockHeights(child as Renderable));
}

/** Where a scrollbox is. Hidden, it has no height to say. */
function scrollOf(box: ScrollBoxRenderable | undefined): Scroll | undefined {
  if (!box || box.isDestroyed || !box.viewport.height) return undefined;
  return box.scrollTop + box.viewport.height >= box.scrollHeight ? "end" : { top: box.scrollTop };
}

export function ThreadView(props: ThreadViewProps) {
  const m = props.model;
  const s = m.state;
  const renderer = useRenderer();
  let threadBox: ScrollBoxRenderable | undefined;
  let walkBox: ScrollBoxRenderable | undefined;
  let closed = false;
  /** A layout can come after the view has closed, when its task can't be read any more. */
  const isGone = (box: ScrollBoxRenderable) => closed || box.isDestroyed;
  /** The scrollbox the keys move: the walkthrough when it's open, else the thread. */
  const scroller = () => (s.walkOpen ? walkBox : threadBox);

  const scrollHalfPage = (dir: 1 | -1) => {
    const box = scroller();
    box?.scrollBy(dir * Math.max(1, Math.floor(box.height / 2)));
  };
  const scrollPage = (dir: 1 | -1) => {
    const box = scroller();
    box?.scrollBy(dir * Math.max(1, box.height));
  };
  const toNew = () => {
    const box = threadBox;
    if (!box || isGone(box)) return;
    box.scrollTo(Infinity);
    // The marker has a position only after layout.
    box.afterLayout(() => {
      if (!isGone(box)) box.scrollChildIntoView(NEW_MARKER_ID, { align: "start" });
    });
  };
  const toThreadEndOnceShown = () => {
    const box = threadBox;
    box?.afterLayout(() => {
      if (!isGone(box)) box.scrollTo(Infinity);
    });
  };

  const restore = (place: ThreadPlace, placed: Promise<unknown>) => {
    let placing = true;
    // From then on it's you who scrolls.
    void placed.then(() => {
      placing = false;
    });
    const hold = (box: ScrollBoxRenderable | undefined, at: Scroll | undefined) => {
      if (!box || !at || at === "end") return;
      const put = () => {
        if (!placing || isGone(box)) return;
        if (box.scrollTop !== at.top) box.scrollTo(at.top);
        box.afterLayout(put);
      };
      put();
    };
    hold(threadBox, place.thread);
    hold(walkBox, place.walkthrough);
  };

  /** The items of the thread that fold, as it shows them now. */
  const stops = (): Stop[] => stopsOf(threadItemsOf(m, props.task.id));
  /** An item's rows in the thread, from its first line. Undefined until it's drawn. */
  const rowsOfItem = (key: string) => {
    const stop = stops().find((x) => x.key === key),
      box = threadBox;
    const el = stop && box && !isGone(box) ? box.content.findDescendantById(itemId(stop.index)) : undefined;
    return el && { el, top: el.y - box!.content.y, height: el.height };
  };
  /** Runs after the next layout, and again after the one that follows it, as the `↓ N more lines` row can take a line between them. */
  const settled = (run: () => void) => {
    const box = threadBox;
    if (!box || isGone(box)) return;
    box.afterLayout(() => {
      if (isGone(box)) return;
      run();
      box.afterLayout(() => {
        if (!isGone(box)) run();
      });
    });
    renderer.requestRender();
  };
  /** Scrolls as little as shows the item, or its first `rows`, while it's still the marked one. One taller than the view starts at the top. */
  const reveal = (key: string, rows = Infinity) => {
    const box = threadBox,
      at = s.highlight === key ? rowsOfItem(key) : undefined;
    if (!box || !at) return;
    const view = box.viewport.height,
      end = at.top + Math.min(rows, at.height);
    if (at.top < box.scrollTop) box.scrollTo(at.top);
    else if (end > box.scrollTop + view) box.scrollTo(Math.min(at.top, end - view));
  };
  const showMark = () => {
    const key = s.highlight;
    if (key) settled(() => reveal(key));
  };
  const keepMarkInView = () => {
    const key = s.highlight,
      box = threadBox;
    const at = key ? rowsOfItem(key) : undefined;
    if (!key || !box || !at) return;
    const isInView = at.top >= box.scrollTop && at.top < box.scrollTop + box.viewport.height;
    if (isInView) settled(() => reveal(key, 1));
  };

  /** Where a landing put an item, while the thread around it may still be settling. */
  let landed: { key: string; at: number; until: number } | undefined;
  const land = (key: string) => {
    const box = threadBox,
      at = s.highlight === key ? rowsOfItem(key) : undefined;
    if (!box || !at) return;
    box.scrollTo(at.top);
    landed = { key, at: box.scrollTop, until: landed?.key === key ? landed.until : Date.now() + LANDING_MS };
  };
  const landAgain = () => {
    const box = threadBox;
    if (!landed || !box || isGone(box)) return;
    // You've scrolled since, or moved the mark.
    const moved = box.scrollTop !== landed.at && box.scrollTop + box.viewport.height < box.scrollHeight;
    if (moved || s.highlight !== landed.key || Date.now() > landed.until) landed = undefined;
    else land(landed.key);
  };
  const landOnMark = () => {
    const key = s.highlight;
    landed = undefined;
    if (key) settled(() => land(key));
  };
  const toggleMark = () => {
    const box = threadBox,
      stop = stops().find((x) => x.key === s.highlight);
    if (!box || isGone(box) || !stop) return;
    const bodyRows = box.content.findDescendantById(bodyId(stop.index))?.height ?? 0;
    if (bodyRows <= FOLD_LINES) return;
    landed = undefined;
    // Held where it is through the layout, as the thread's end would otherwise pull it up and away.
    const at = rowsOfItem(stop.key);
    const release = at && box.anchor(at.el);
    setOpen(m, props.task.id, stop.item, !isOpen(m, props.task.id, stop.item));
    box.afterLayout(() => release?.());
    settled(() => reveal(stop.key));
  };

  /** The steps the walkthrough draws: the task's, or the ones you're commenting on when the PR stops being held. */
  const walkSteps = () => walkthroughOf(props.task) ?? s.comment?.steps ?? [];
  /** The rows of the spec or walkthrough you're picking from, and its lines you can comment on. */
  const pickRows = createMemo((): Row[] => {
    const version = s.comment?.version;
    const spec = version === undefined ? undefined : latestSpecOf(m, props.task.id, version);
    if (spec) return specRows(spec);
    return s.walkOpen ? walkRows(walkSteps()) : [];
  });
  const picks = createMemo(() => pickRows().flatMap((r) => (r.pick ? [r.pick] : [])));
  /** The open spec to pick from: the marked one when it's in view, else the topmost in view. */
  const specInView = () => {
    const box = threadBox;
    if (!box || isGone(box) || !props.threadShown) return undefined;
    const shown = stops().filter((x) => {
      if (x.item.kind !== "spec" || !isOpen(m, props.task.id, x.item)) return false;
      const el = box.content.findDescendantById(bodyId(x.index));
      return !!el && el.y < box.viewport.y + box.viewport.height && el.y + el.height > box.viewport.y;
    });
    return shown.find((x) => x.key === s.highlight) ?? shown[0];
  };
  const showPick = () => {
    const box = scroller();
    if (!box || !s.comment || s.comment.at < 0) return;
    box.afterLayout(() => {
      if (s.comment && !isGone(box)) box.scrollChildIntoView(pickId(s.comment.at));
    });
  };
  const startPicking = () => {
    const spec = s.walkOpen ? undefined : specInView();
    const box = scroller();
    if (!box || (!s.walkOpen && !spec)) return false;
    /** What the rows are drawn in. A spec starts partway down its thread. */
    const body = () => {
      const index = spec && stops().find((x) => x.key === spec.key)?.index;
      const el = index === undefined ? undefined : box.content.findDescendantById(bodyId(index));
      return el ?? box.content;
    };
    const was = box.scrollTop,
      from = body().y - box.content.y;
    const heights = blockHeights(body() as unknown as Renderable);
    m.startComment(spec?.item.kind === "spec" ? { version: spec.item.version } : { steps: walkSteps() });
    // The rows are drawn first, so the first line in view is found after their layout.
    box.afterLayout(() => {
      if (!s.comment || isGone(box)) return;
      // Code blocks and tables can be other heights now, so scroll on by what that added above the view.
      const el = body();
      const shift = regrown(
        pickRows(),
        (i) => {
          const row = el.findDescendantById(rowId(pickRows()[i]!, i));
          return row && { top: row.y - el.y, height: row.height };
        },
        was - from,
        heights,
      );
      // Also from the thread's end, which it would follow down as the spec grows.
      if (box.scrollTop !== was + shift) box.scrollTo(was + shift);
      const top = box.viewport.y;
      const found = picks().find((p) => (el.findDescendantById(pickId(p.n))?.y ?? -Infinity) >= top);
      m.pickLine(found?.n ?? Math.max(0, picks().length - 1));
      showPick();
    });
    renderer.requestRender();
    return true;
  };
  const movePick = (dir: 1 | -1) => {
    if (!s.comment || s.comment.at < 0) return;
    const at = Math.max(0, Math.min(picks().length - 1, s.comment.at + dir));
    m.pickLine(at);
    scroller()?.scrollChildIntoView(pickId(at));
  };
  const walkthroughLine = (): Pickable["diff"] => {
    if (s.comment) {
      const all = picks(),
        at = Math.max(0, s.comment.at);
      return (all.slice(at).find((p) => p.diff) ?? all.slice(0, at).findLast((p) => p.diff))?.diff;
    }
    const box = walkBox;
    if (!box || isGone(box)) return undefined;
    const blocks = walkSteps().flatMap((step, n) =>
      step.blocks.flatMap((block, i) => (block.lines.length ? [{ block, id: diffId(n, i) }] : [])),
    );
    for (const { block, id } of blocks) {
      const el = box.content.findDescendantById(id);
      const above = el ? Math.max(0, box.viewport.y - el.y) : Infinity;
      if (above < block.lines.length) return { block, index: above };
    }
    const last = blocks.at(-1)?.block;
    return last && { block: last, index: last.lines.length - 1 };
  };

  props.ref({
    toTop: () => scroller()?.scrollTo(0),
    toEnd: () => scroller()?.scrollTo(Infinity),
    scrollHalfPage,
    scrollPage,
    toNew,
    toThreadEnd: () => threadBox?.scrollTo(Infinity),
    toThreadEndOnceShown,
    place: () => ({ thread: scrollOf(threadBox), walkthrough: s.walkOpen ? scrollOf(walkBox) : undefined }),
    restore,
    showMark,
    keepMarkInView,
    landOnMark,
    toggleMark,
    hasSpecInView: () => !!specInView(),
    startPicking,
    movePick,
    showPick,
    pickedLine: () => picks()[s.comment?.at ?? -1],
    walkthroughLine,
  });
  onCleanup(() => {
    closed = true;
    props.ref(undefined);
  });
  return (
    <>
      <ThreadScroll
        model={m}
        taskId={props.task.id}
        live={props.live ? props.task : undefined}
        agent={props.agent}
        width={props.width}
        visible={props.threadShown}
        onOpenUrl={props.onOpenUrl}
        onPress={props.onPress}
        onReviews={props.onReviews}
        ref={(el) => {
          threadBox = el;
          el.content.on("resize", landAgain);
        }}
      />
      <Show when={s.walkOpen}>
        <WalkthroughView steps={walkSteps()} width={props.width} at={s.comment?.at} ref={(el) => (walkBox = el)} />
      </Show>
    </>
  );
}
