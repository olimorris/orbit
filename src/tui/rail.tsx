import { For, Show, createEffect, createMemo, createSignal, on } from "solid-js";
import { TextAttributes, type MouseEvent, type ScrollBoxRenderable } from "@opentui/core";
import { colour, stageColour } from "./theme.ts";
import { currentKind, stageAt, stagesOf } from "./stages.ts";
import type { Message, State, Task, TaskStatus } from "./model.ts";
import { HELPER_TRACK, HelperTrack, helperTime } from "./lines.tsx";
import { clip } from "./tools.ts";
import { openInBrowser } from "./browser.ts";
import { icons, padIcon, stateWidth } from "./icons.ts";
import type { RailChoice, RailSize } from "./rail-choice.ts";
import { keyOf } from "./keys.ts";
import { nameParts, taskName } from "../tasks/name.ts";
import { waitedFor } from "../machine.ts";

/** Each status's icon, read when it's drawn. */
export const mark: Readonly<Record<TaskStatus, string>> = {
  get queued() {
    return icons.queued;
  },
  get working() {
    return icons.working;
  },
  get "needs-you"() {
    return icons.needsYou;
  },
  get blocked() {
    return icons.blocked;
  },
  get done() {
    return icons.done;
  },
  get dropped() {
    return icons.dropped;
  },
};
export const markColour = (t: Task) =>
  t.halted && t.status === "blocked"
    ? colour.dim
    : t.status === "needs-you"
      ? colour.needsYou
      : t.status === "blocked" || t.status === "dropped"
        ? colour.blocked
        : t.status === "done"
          ? stageColour.merge
          : t.status === "queued"
            ? colour.dim
            : stageColour[currentKind(t)];

/** A task's mark: its status, except a task the halt stopped, which waits like a queued one. */
export const statusMark = (t: Task) => (t.halted && t.status === "blocked" ? mark.queued : mark[t.status]);

/** A task waiting on you shows the needs-you icon, or the blocked one when blocked, whatever it's doing: the ask is what you need to see. */
export const askMark = (t: Task) => (t.status === "blocked" ? mark.blocked : mark["needs-you"]);
export const askColour = (t: Task) => (t.status === "blocked" ? colour.blocked : colour.needsYou);

/** The IDs that fit in room columns, one space apart, and how many are left over for "+N". */
export function fitIds(ids: string[], room: number): { shown: string[]; more: number } {
  const width = (n: number) => ids.slice(0, n).join(" ").length;
  let n = ids.length;
  // Showing "+N" takes room too, so it counts once anything is left out.
  while (n > 0 && width(n) + (n < ids.length ? 1 + String(ids.length - n).length + 1 : 0) > room) n--;
  return { shown: ids.slice(0, n), more: ids.length - n };
}

/**
 * A working task's stage line: `stage · step`. After reviewers ask for changes the task is back in
 * `build` with the review stage's name still as its step: that reads `build · review fixes`. While its check waits for
 * the machine, the line is the name of the stage it's on and what it waits for: `build · waiting for CPU`.
 */
export function stageLine(t: Task): string {
  const what = waitedFor(t.note);
  if (what) return `${stagesOf(t)[stageAt(t)]?.name ?? t.stage} · waiting for ${what}`;
  if (!t.step || t.step === t.stage) return t.stage;
  const fixing = t.stage === "build" && stagesOf(t).some((s) => s.name === t.step && s.kind === "review");
  return t.stage + " · " + (fixing ? "review fixes" : t.step);
}

/** How the checks on a merging task's PR are going: the icon once they've passed or one has failed, else passed out of total. */
export function checksMark(t: Task): { text: string; fg: string } | undefined {
  const c = t.prChecks;
  if (!c?.total || t.stage !== "merge" || t.halted || !["working", "needs-you", "blocked"].includes(t.status))
    return undefined;
  if (c.failed) return { text: icons.dropped, fg: colour.blocked };
  if (c.passed === c.total) return { text: icons.done, fg: stageColour.merge };
  return { text: `${c.passed}/${c.total}`, fg: colour.dim };
}

/** A worker is on it now. Spec work is the orchestrator's, so it doesn't count. */
export const beingWorked = (t: Task) => t.status === "working" && t.stage !== "spec";

/** The rail's width. Unless you choose, it shows only when the chat keeps CHAT_MIN_COLUMNS beside it. */
export const RAIL_WIDTH = 36;
export const CHAT_MIN_COLUMNS = 90;
/** The narrowest terminal the rail shows in: beside it the chat keeps 60 columns, the narrowest Orbit draws. */
export const RAIL_MIN_COLUMNS = RAIL_WIDTH + 60;
export const railSize = (columns: number): RailSize => (columns - RAIL_WIDTH >= CHAT_MIN_COLUMNS ? "wide" : "small");
/** The rail's width at a terminal width, given your choice: 0 when it's hidden. */
export const railWidth = (columns: number, choice: RailChoice = {}) => {
  const size = railSize(columns);
  return columns >= RAIL_MIN_COLUMNS && (choice[size] ?? size === "wide") ? RAIL_WIDTH : 0;
};

export type Groups = { waiting: Task[]; running: Task[]; queued: Task[]; finished: Task[] };

/**
 * The first tasks that fit in `lines`, and the rest. Everything fits, or the "+ N more" line takes one line of the room.
 * The selected task always has a row: if it falls past the fold it takes the last place.
 */
function fill(tasks: Task[], lines: number, selected: string | null | undefined, heightOf: (t: Task) => number) {
  const total = tasks.reduce((n, t) => n + heightOf(t), 0);
  if (total <= lines) return { shown: tasks, more: [] as Task[] };
  const room = lines - 1;
  const sel = tasks.find((t) => t.id === selected);
  let left = room;
  const rest = sel ? tasks.filter((t) => t !== sel) : tasks;
  const first: Task[] = [];
  if (sel) left -= heightOf(sel);
  for (const t of rest) {
    if (heightOf(t) > left) break;
    left -= heightOf(t);
    first.push(t);
  }
  const shown = tasks.filter((t) => t === sel || first.includes(t));
  return { shown, more: tasks.filter((t) => !shown.includes(t)) };
}

/**
 * What the rail shows in `height` lines: each group's rows, and the tasks left out behind a "+ N more" line. Needs you shows
 * in full, and so do the `helpers` running, two lines each. Then Running fills, then Queued. The Done header always has its
 * line. Done has rows only when shown, after the budget.
 */
export function railLayout(
  groups: Groups,
  showDone: boolean,
  selected: string | null | undefined,
  height: number,
  heightOf: (t: Task) => number = () => 2,
  helpers = 0,
) {
  const sum = (ts: Task[]) => ts.reduce((n, t) => n + heightOf(t), 0);
  // A group's header is a line, and a blank line above it unless it's first.
  const headers = [
    groups.waiting.length,
    helpers,
    groups.running.length,
    groups.queued.length,
    groups.finished.length,
  ].filter(Boolean).length;
  const used = Math.max(0, headers * 2 - 1) + sum(groups.waiting) + helpers * 2;
  const avail = height - used;
  const runAll = sum(groups.running);
  let running: { shown: Task[]; more: Task[] };
  let queued: { shown: Task[]; more: Task[] };
  if (runAll + sum(groups.queued) <= avail) {
    running = { shown: groups.running, more: [] };
    queued = { shown: groups.queued, more: [] };
  } else if (!groups.queued.length || runAll + 1 <= avail) {
    // Queued folds first: Running keeps its rows while any room is left for Queued's "+ N more" line.
    running = fill(groups.running, avail, selected, heightOf);
    queued = fill(groups.queued, avail - sum(running.shown), selected, heightOf);
  } else {
    // Running folds only once Queued shows no rows.
    running = fill(groups.running, avail - 1, selected, heightOf);
    queued = fill(groups.queued, 1, selected, heightOf);
  }
  return { waiting: groups.waiting, running, queued, finished: showDone ? groups.finished : [] };
}

/** A cell per stage of the task's: ━ for the stages passed, the task's mark at its stage, ○ for the stages to come. */
export function trackCells(t: Task, markOf: string): string[] {
  const at = stageAt(t);
  return stagesOf(t).map((_, i) => (i < at ? "━" : i === at ? markOf : "○"));
}

export const track = (t: Task, markOf: string) => trackCells(t, markOf).join("");

/** What a message wants, short: its title without the "ID title - " in front. */
export function askOf(task: Task, message: Message): string {
  const prefix = `${task.id} ${task.title} - `;
  const what = message.title.startsWith(prefix)
    ? message.title.slice(prefix.length)
    : message.title.includes(" - ")
      ? message.title.slice(message.title.lastIndexOf(" - ") + 3)
      : message.title;
  return what.replace(/\s+/g, " ").trim();
}

/** The tasks a queued task still waits on: its `after` tasks that aren't done. */
const waitsOn = (t: Task, all: Task[]) =>
  (t.after ?? []).filter((id) => all.some((x) => x.id === id && x.status !== "done"));

/** Pads to a number of terminal columns, not UTF-16 units, so wide characters don't overflow the row. */
const padWidth = (s: string, n: number) => s + " ".repeat(Math.max(0, n - Bun.stringWidth(s)));

/** A task's name inside a line of text. Only its PR's number is underlined. */
export function TaskName(props: { task: Task; fg?: string; bg?: string; bold?: boolean }) {
  return (
    <For each={nameParts(props.task)}>
      {(x) => <span style={{ fg: props.fg, bg: props.bg, bold: !!props.bold, underline: !!x.url }}>{x.text}</span>}
    </For>
  );
}

/** A click handler for a one-line text with a task's name `from` columns in: a left click on the PR's number opens it, and nothing else sees that click. */
export const onPrClick = (task: () => Task, from: () => number, open: (url: string) => void) => (e: MouseEvent) => {
  const [id, number] = nameParts(task());
  if (e.button !== 0 || !e.target || !number?.url) return;
  const column = e.x - e.target.x - from() - id!.text.length;
  if (column < 0 || column >= number.text.length) return;
  e.preventDefault();
  e.stopPropagation();
  open(number.url);
};

const rowId = (task: string) => "task-row-" + task;
const idColour = (t: Task) =>
  t.halted && t.status === "blocked"
    ? colour.dim
    : t.status === "needs-you"
      ? colour.needsYou
      : t.status === "blocked"
        ? colour.blocked
        : t.status === "queued" || t.status === "dropped"
          ? colour.dim
          : colour.text;

/**
 * The rail: every task in one list, the same beside the chat and beside a thread. Needs you, Running, Queued, then Done,
 * folded to its header until shown. The running helpers sit under Needs you, and can't be selected. Each task's row is up to three lines: the mark, name, the title's series prefix (no colon) and the track; the rest of the
 * title, in italic; then, on wide rails, what a task that needs you wants, or why a queued task waits.
 * `width` is the text width inside the rail.
 */
export function Rail(props: {
  groups: Groups;
  helpers: State["helpers"];
  tasks: Task[];
  asks: Record<string, string>;
  selected?: string | null;
  showDone: boolean;
  width: number;
  wide: boolean;
  spinner?: string;
  onOpen: (id: string) => void;
  onOpenUrl?: (url: string) => void;
  onToggleDone?: () => void;
}) {
  // Memos, worked out once per change: every row reads them.
  const askedIds = createMemo(() => new Set(props.groups.waiting.map((t) => t.id)));
  // The second line: what a task that needs you wants, why a queued task waits, or a working task's stage. Wide rails only.
  const secondOf = (t: Task) => {
    if (!props.wide) return undefined;
    if (t.halted && t.status === "blocked") return "stopped by the halt";
    if (t.status === "queued") {
      const ids = waitsOn(t, props.tasks),
        what = waitedFor(t.note);
      return ids.length ? "waits on " + ids.join(", ") : what && "waiting for " + what;
    }
    const asked = askedIds().has(t.id);
    if (!asked && t.status === "working") return stageLine(t);
    return asked ? props.asks[t.id] : undefined;
  };
  // The panel's height, so the groups fill it and only what doesn't fit folds. Unmeasured, every row shows.
  const [height, setHeight] = createSignal(Infinity);
  const layout = createMemo(() =>
    railLayout(
      props.groups,
      props.showDone,
      props.selected,
      height(),
      (t) => (secondOf(t) ? 3 : 2),
      props.helpers.length,
    ),
  );
  const rows = createMemo(() => {
    const l = layout();
    return [...l.waiting, ...l.running.shown, ...l.queued.shown, ...l.finished];
  });
  // A name is never cut, so its column is as wide as the longest and the title gives up the room.
  const idWidth = createMemo(() => Math.max(2, ...rows().map((t) => taskName(t).length)));

  const Row = (p: { t: Task }) => {
    const on = () => p.t.id === props.selected;
    const bg = () => (on() ? (colour.band ?? colour.faint) : undefined);
    const asked = () => askedIds().has(p.t.id);
    // A running row's leading mark is the shared spinner, in its stage's colour. The track cell keeps the still mark.
    const markOf = () => (asked() ? askMark(p.t) : statusMark(p.t));
    const leadOf = () => (!asked() && p.t.status === "working" && props.spinner ? props.spinner : markOf());
    const markFg = () => (asked() ? askColour(p.t) : markColour(p.t));
    // The lead is as wide as the widest state icon, so IDs line up across rows, a spinner's too.
    const lead = stateWidth();
    // The lines under the first one start under the ID.
    const indent = " ".repeat(lead + 1);
    const titleWidth = () => Math.max(0, props.width - 3 - lead - Bun.stringWidth(track(p.t, markOf())) - idWidth());
    const quiet = () => p.t.status === "queued" || p.t.status === "done" || p.t.status === "dropped";
    // "Lifecycles 5: turn on lifecycles" splits at the first ": " into "Lifecycles 5" and "Turn on lifecycles".
    const split = () => {
      const t = p.t.title;
      const at = t.indexOf(": ");
      const rest = at > 0 ? t.slice(at + 2).trim() : "";
      const body = rest || t.trim();
      return { prefix: rest ? t.slice(0, at) : "", rest: body.charAt(0).toUpperCase() + body.slice(1) };
    };
    const second = () => secondOf(p.t);
    // At merge the third line ends in the PR's checks. The text before them is cut first.
    const checks = () => checksMark(p.t);
    const before = () => {
      const tail = checks() ? " · " : "";
      return (
        indent +
        clip(second() ?? "", props.width - indent.length - Bun.stringWidth(tail + (checks()?.text ?? ""))) +
        tail
      );
    };
    const cells = () => trackCells(p.t, markOf());
    const cellColour = (i: number) => {
      const at = stageAt(p.t);
      return i < at ? stageColour[stagesOf(p.t)[i]!.kind] : i === at ? markFg() : colour.faint;
    };
    return (
      <box id={rowId(p.t.id)} flexDirection="column" onMouseDown={() => props.onOpen(p.t.id)}>
        <text
          wrapMode="none"
          onMouseDown={onPrClick(
            () => p.t,
            () => lead + 1,
            (url) => (props.onOpenUrl ?? openInBrowser)(url),
          )}
        >
          <span style={{ fg: markFg(), bg: bg() }}>{padIcon(leadOf(), lead) + " "}</span>
          <TaskName
            task={p.t}
            fg={on() ? colour.text : idColour(p.t)}
            bg={bg()}
            bold={on() || p.t.status === "needs-you"}
          />
          <span style={{ bg: bg() }}>{" ".repeat(idWidth() - taskName(p.t).length + 1)}</span>
          <span style={{ fg: on() || !quiet() ? colour.text : colour.dim, bg: bg() }}>
            {padWidth(clip(split().prefix, titleWidth()), titleWidth())}
          </span>
          <span style={{ bg: bg() }}>{cells().length ? " " : ""}</span>
          <For each={cells()}>{(c, i) => <span style={{ fg: cellColour(i()), bg: bg() }}>{c}</span>}</For>
        </text>
        <text
          fg={on() || !quiet() ? colour.text : colour.dim}
          bg={bg()}
          attributes={TextAttributes.ITALIC}
          wrapMode="none"
        >
          {padWidth(indent + clip(split().rest, props.width - indent.length), on() ? props.width : 0)}
        </text>
        <Show when={second()}>
          <text
            fg={!asked() && p.t.status === "working" ? stageColour[currentKind(p.t)] : colour.dim}
            bg={bg()}
            wrapMode="none"
          >
            {before()}
            <span style={{ fg: checks()?.fg }}>{checks()?.text ?? ""}</span>
            {padWidth("", on() ? props.width - Bun.stringWidth(before() + (checks()?.text ?? "")) : 0)}
          </text>
        </Show>
      </box>
    );
  };

  /** A running helper: its title and its track, then its time. It lines up with the tasks' rows. */
  const HelperRow = (p: { helper: State["helpers"][number] }) => {
    const time = helperTime(() => p.helper);
    const indent = " ".repeat(stateWidth() + 1);
    const titleWidth = () => Math.max(0, props.width - indent.length - 1 - HELPER_TRACK);
    return (
      <box flexDirection="column">
        <text fg={colour.text} wrapMode="none">
          {indent + padWidth(clip(p.helper.title, titleWidth()), titleWidth()) + " "}
          <HelperTrack id={p.helper.id} />
        </text>
        <text fg={colour.dim} wrapMode="none">
          {indent + time()}
        </text>
      </box>
    );
  };

  const Header = (p: {
    title: string;
    count?: number;
    colour: string;
    hint?: string;
    first: boolean;
    onClick?: () => void;
  }) => (
    <text
      fg={p.colour}
      attributes={TextAttributes.BOLD}
      wrapMode="none"
      marginTop={p.first ? 0 : 1}
      // preventDefault: the click takes the focus from nothing, so what you're typing stays typed into.
      onMouseDown={(e: MouseEvent) => {
        if (e.button !== 0 || !p.onClick) return;
        e.preventDefault();
        p.onClick();
      }}
    >
      {clip(p.title + (p.count === undefined ? "" : "  " + p.count) + (p.hint ? " · " + p.hint : ""), props.width)}
    </text>
  );
  /** "+ 3 more T8 T9 T10": the IDs that fit. */
  const More = (p: { tasks: Task[] }) => {
    const head = () => "+ " + p.tasks.length + " more";
    const ids = () =>
      fitIds(
        p.tasks.map((t) => t.id),
        props.width - head().length - 1,
      ).shown.join(" ");
    return (
      <text fg={colour.dim} wrapMode="none">
        {clip(head() + (ids() ? " " + ids() : ""), props.width)}
      </text>
    );
  };

  const g = () => props.groups;
  const l = layout;
  /** Nothing is above Running. */
  const top = () => g().waiting.length + props.helpers.length === 0;
  const none = () => top() && g().running.length + g().queued.length + g().finished.length === 0;
  let list: ScrollBoxRenderable | undefined;
  // Where the selected row sits, so the list follows it when it moves, and otherwise stays where you scrolled it.
  const place = () => rows().findIndex((t) => t.id === props.selected);
  createEffect(
    on([() => props.selected, place], ([id, at]) => {
      const box = list;
      if (!box || !id || at < 0) return;
      box.afterLayout(() => {
        // The first row scrolls to the top, so its group's header shows too, unless the helpers above it fill the list.
        if (at === 0) box.scrollTo(0);
        box.scrollChildIntoView(rowId(id));
      });
    }),
  );
  // A scrollbox, because a plain column that's too tall squeezes its one-line texts to nothing.
  return (
    <scrollbox
      ref={(el: ScrollBoxRenderable) => (list = el)}
      onSizeChange={() => {
        if (list) setHeight(list.height);
      }}
      focusable={false}
      flexGrow={1}
      flexShrink={1}
      minHeight={0}
      verticalScrollbarOptions={{ visible: false }}
    >
      <Show when={none()}>
        <text fg={colour.dim}>No tasks yet. Plan with the orchestrator.</text>
      </Show>
      <Show when={g().waiting.length}>
        <Header title={icons.needsYou + " Needs you"} count={g().waiting.length} colour={colour.needsYou} first />
        <For each={l().waiting}>{(t) => <Row t={t} />}</For>
      </Show>
      <Show when={props.helpers.length}>
        <Header title="Helpers" colour={colour.dim} first={g().waiting.length === 0} />
        <For each={props.helpers}>{(h) => <HelperRow helper={h} />}</For>
      </Show>
      <Show when={g().running.length}>
        <Header title="Running" count={g().running.length} colour={colour.dim} first={top()} />
        <For each={l().running.shown}>{(t) => <Row t={t} />}</For>
        <Show when={l().running.more.length}>
          <More tasks={l().running.more} />
        </Show>
      </Show>
      <Show when={g().queued.length}>
        <Header
          title="Queued"
          count={g().queued.length}
          colour={colour.dim}
          first={top() && g().running.length === 0}
        />
        <For each={l().queued.shown}>{(t) => <Row t={t} />}</For>
        <Show when={l().queued.more.length}>
          <More tasks={l().queued.more} />
        </Show>
      </Show>
      <Show when={g().finished.length}>
        <Header
          title="Done"
          count={g().finished.length}
          hint={keyOf("toggleDone") + (props.showDone ? " to hide" : " to show")}
          colour={colour.dim}
          first={top() && g().running.length + g().queued.length === 0}
          onClick={props.onToggleDone}
        />
        <For each={l().finished}>{(t) => <Row t={t} />}</For>
      </Show>
    </scrollbox>
  );
}
