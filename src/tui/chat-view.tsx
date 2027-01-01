/**
 * The chat as drawn: its sections, which of them are mounted, and where it's scrolled to. `App` says what size it is and
 * whether it's on screen, and asks for the rest through `ChatActions`. Nothing else touches its scrollbox.
 *
 * The timing is what keeps your line in place, so keep to these:
 * - The size and scroll hooks only note what they saw. `settleChat` applies it once, in a microtask after the frame.
 * - The place is read as the chat hides, before the layout, and put back after the second layout once it shows again.
 * - At a new width, the place is noted before the window is worked out from the new heights.
 */
import {
  batch,
  For,
  Index,
  Match,
  Show,
  Switch,
  createComputed,
  createEffect,
  createMemo,
  createSignal,
  on,
  onCleanup,
  onMount,
  untrack,
} from "solid-js";
import { TextAttributes, fonts, type MouseEvent, type Renderable, type ScrollBoxRenderable } from "@opentui/core";
import { timed } from "../log.ts";
import {
  ActivityLine,
  AgentLine,
  HELPER_TRACK,
  HelperTrack,
  Md,
  WarningLine,
  YouLine,
  helperTime,
  shellTail,
  spinnerFrames,
} from "./lines.tsx";
import { shortTokens } from "./thread/dock.ts";
import { icons, iconWidth } from "./icons.ts";
import { keyOf } from "./keys.ts";
import type { ChatScroll } from "./handover.ts";
import type { ChatItem, Model, State } from "./model.ts";
import { QuestionPicker, askedOf, startRow, type PickView } from "./question.tsx";
import { colour, rainbow, stageColour } from "./theme.ts";
import { SectionLine } from "./thread/thread.tsx";
import { TOOLS_SHOWN, clip, helperText, type ToolRef } from "./tools.ts";

/** What `App` can ask of the chat. Each scrolls it. */
export type ChatActions = {
  toTop(): void;
  /** To the newest line. */
  toEnd(): void;
  /** Up (-1) or down (1) a few lines. */
  scrollLines(dir: 1 | -1): void;
  scrollHalfPage(dir: 1 | -1): void;
  /** A page is one row less while a plan question is open, since its pin can cover the top one. */
  scrollPage(dir: 1 | -1): void;
  /** Where it's scrolled to, for the next Orbit on a reload. */
  place(): ChatScroll;
};

export type ChatViewProps = {
  ref: (chat: ChatActions) => void;
  /** Its items, and what the chat shows of the rest: the plan question and whether the orchestrator is busy. */
  model: Model;
  /** The running helpers it draws at its end: none while the rail shows them. */
  helpers: State["helpers"];
  /** The width its lines are drawn at. */
  width: number;
  /** The terminal's height. */
  height: number;
  /** The chat is on screen. False under another tab or the too-small screen. */
  shown: boolean;
  /** The chat has its box. Also true when Orbit was opened over the chat, since App hides the box around both. */
  visible: boolean;
  /** The rows under the chat that come and go: queued messages, the input's lines and the / list. An open plan question stays in view as they change. */
  rowsUnder: number;
  /** The ID of the open plan question with options, while you're on the Chat tab. */
  asking?: string;
  /** The question picker as it stands. */
  pick?: PickView;
  /** What openCode opens: the item it's in (OPEN_QUESTION for the open plan question), and which of its blocks. Only that one names the key. */
  fold?: { at: number; block?: number };
  /** Where the last Orbit had it, after a reload. */
  startAt?: ChatScroll;
  /** The chat wants you in the input: a plan question is new, or you clicked its pin. */
  onTyping: () => void;
};

// Which sections to mount (T160). OpenTUI lays out every live renderable on each frame, so a chat of thousands of items
// stalls even when you only see a screenful.

/** Where each section starts, from the heights (margin included) of all of them, and the total. */
function layoutOf(heights: number[]): { tops: number[]; total: number } {
  const tops: number[] = new Array(heights.length);
  let at = 0;
  for (let i = 0; i < heights.length; i++) {
    tops[i] = at;
    at += heights[i]!;
  }
  return { tops, total: at };
}

/**
 * The sections to mount: those that touch the rows `top - overscan` to `top + view + overscan`. A `top` past the end
 * (Infinity, when following the bottom) means the last rows. Always at least the last section, so the end is real.
 */
function visibleRange(
  layout: { tops: number[]; total: number },
  heights: number[],
  top: number,
  view: number,
  overscan: number,
): { from: number; to: number } {
  const n = heights.length;
  if (!n) return { from: 0, to: 0 };
  const start = Math.max(0, Math.min(top, layout.total - view)) - overscan;
  const end = Math.min(top, Math.max(0, layout.total - view)) + view + overscan;
  // First section whose end is below the window's start.
  let lo = 0,
    hi = n - 1;
  while (lo < hi) {
    const mid = (lo + hi) >> 1;
    if (layout.tops[mid]! + heights[mid]! > start) hi = mid;
    else lo = mid + 1;
  }
  const from = lo;
  // First section that starts at or past the window's end.
  lo = from;
  hi = n;
  while (lo < hi) {
    const mid = (lo + hi) >> 1;
    if (layout.tops[mid]! >= end) hi = mid;
    else lo = mid + 1;
  }
  return { from, to: Math.max(lo, from + 1) };
}

/** The rows a text takes at a width, before it's drawn: each line wraps at the width, and an empty line is a row. */
function wrappedRows(text: string, width: number): number {
  const w = Math.max(1, width);
  let rows = 0;
  for (const line of text.split("\n")) rows += Math.max(1, Math.ceil(line.length / w));
  return rows;
}

/** How many rows `scrollLines` moves. */
const CHAT_STEP = 3;

function Spinner(props: { label: string; marginTop?: number }) {
  const [i, setI] = createSignal(0);
  const timer = setInterval(() => setI((n) => (n + 1) % spinnerFrames.length), 80);
  onCleanup(() => clearInterval(timer));
  return (
    <text fg={stageColour.plan} marginTop={props.marginTop ?? 1}>
      {spinnerFrames[i()] + " "}
      <span style={{ fg: colour.dim }}>{props.label}</span>
    </text>
  );
}

/** Blends between colours: t from 0 to 1 runs from the first to the last. */
export function blend(colours: string[], t: number): string {
  const rgb = (h: string) => [1, 3, 5].map((i) => parseInt(h.slice(i, i + 2), 16));
  const at = Math.min(colours.length - 1.0001, Math.max(0, t * (colours.length - 1)));
  const i = Math.floor(at),
    f = at - i;
  const a = rgb(colours[i]!),
    b = rgb(colours[i + 1]!);
  return (
    "#" +
    a
      .map((v, k) =>
        Math.round(v + (b[k]! - v) * f)
          .toString(16)
          .padStart(2, "0"),
      )
      .join("")
  );
}

/** A glyph's cells, with the font's shadow cells marked. Glyphs carry <c1> for the letter and <c2> for its shadow. */
type Cell = { ch: string; shadow: boolean };

/** The rows of a word in an ASCII font as cells, so the logo can colour each one. */
function logoRows(word: string, font: "tiny" | "block"): Cell[][] {
  const f = fonts[font] as { lines: number; chars: Record<string, string[]>; letterspace_size: number };
  const rows: Cell[][] = Array.from({ length: f.lines }, () => []);
  for (const letter of word.toUpperCase()) {
    (f.chars[letter] ?? []).forEach((line, y) => {
      let shadow = false;
      for (const part of line.split(/(<\/?c\d>)/)) {
        if (/^<c\d>$/.test(part)) shadow = part === "<c2>";
        else if (!part.startsWith("</")) for (const ch of part) rows[y]!.push({ ch, shadow });
      }
    });
    for (const row of rows) for (let i = 0; i < f.letterspace_size; i++) row.push({ ch: " ", shadow: false });
  }
  return rows;
}

/**
 * The logo when Orbit opens: ORBIT in a diagonal gradient, like lolcat, through the terminal's own red, yellow,
 * green, cyan, blue and magenta, with no shadow. A cell is about twice as tall as wide, so a row counts double.
 * It goes once the conversation starts.
 */
function Welcome(props: { width: number; setupHint?: boolean }) {
  const rows = () => logoRows("orbit", props.width >= 66 ? "block" : "tiny");
  const reach = () => Math.max(1, Math.max(...rows().map((r) => r.length)) + 2 * rows().length);
  return (
    <box flexDirection="column" alignItems="center" marginTop={2}>
      <box flexDirection="column">
        <For each={rows()}>
          {(row, y) => (
            <text selectable={false}>
              <For each={row}>
                {(c, x) => (
                  <span style={{ fg: blend(rainbow, (x() + 2 * y()) / reach()) }}>{c.shadow ? " " : c.ch}</span>
                )}
              </For>
            </text>
          )}
        </For>
      </box>
      <text fg={colour.dim} marginTop={1}>
        Plan with the orchestrator. Orbit builds, reviews and opens the PRs.
      </text>
      <Show when={props.setupHint}>
        <text fg={colour.dim}>/setup plans this repo's config with you.</text>
      </Show>
    </box>
  );
}

/** One thing the chat draws: an item, by its index, or a turn's folded tool calls. */
export type ChatEntry = { kind: ChatItem["kind"]; at: number; folded?: number; turn?: number; earlier?: number };

/**
 * The chat as drawn. Folded, each turn's tool calls are one entry, where its first call was. Shown, each turn lists its
 * last 12 calls, under an `↑ N earlier` entry when there are more.
 */
export function chatEntries(items: ChatItem[], showTools: boolean): ChatEntry[] {
  const out: ChatEntry[] = [];
  const folds = new Map<number | undefined, ChatEntry>();
  const total = new Map<number | undefined, number>();
  for (const item of items) if (item.kind === "tool") total.set(item.turn, (total.get(item.turn) ?? 0) + 1);
  const seen = new Map<number | undefined, number>();
  items.forEach((item, at) => {
    if (item.kind !== "tool") {
      out.push({ kind: item.kind, at });
      return;
    }
    if (showTools) {
      const n = seen.get(item.turn) ?? 0;
      seen.set(item.turn, n + 1);
      const hidden = Math.max(0, total.get(item.turn)! - TOOLS_SHOWN);
      if (n < hidden) return;
      if (hidden && n === hidden) out.push({ kind: "tool", at, earlier: hidden });
      out.push({ kind: "tool", at });
      return;
    }
    const fold = folds.get(item.turn);
    if (fold) {
      fold.folded!++;
      return;
    }
    const first: ChatEntry = { kind: "tool", at, folded: 1, turn: item.turn };
    folds.set(item.turn, first);
    out.push(first);
  });
  return out;
}

/** Who says a chat item: you (your messages and ! commands), the orchestrator (its words and tool calls) or Orbit (its notices, warnings and the records of your answers). */
type Speaker = "you" | "orchestrator" | "orbit";
const speakerOf = (kind: string): Speaker =>
  kind === "you" || kind === "shell"
    ? "you"
    : kind === "orchestrator" || kind === "question" || kind === "tool"
      ? "orchestrator"
      : "orbit";
const speakerName: Record<Speaker, string> = { you: "YOU", orchestrator: "ORCHESTRATOR", orbit: "ORBIT" };
const speakerColour = (who: Speaker) =>
  who === "you" ? stageColour.spec : who === "orchestrator" ? stageColour.review : colour.dim;

/** The chat as sections, one per turn: what one speaker said in a row sits under one heading. */
export function chatSections(entries: ChatEntry[]): ChatSection[] {
  const out: ChatSection[] = [];
  for (const e of entries) {
    const who = speakerOf(e.kind);
    const last = out[out.length - 1];
    if (last?.who === who) last.entries.push(e);
    else out.push({ who, entries: [e] });
  }
  return out;
}

export type ChatSection = { who: Speaker; entries: ChatEntry[] };

const sameEntry = (a: ChatEntry, b: ChatEntry) =>
  a.kind === b.kind && a.at === b.at && a.folded === b.folded && a.turn === b.turn && a.earlier === b.earlier;

/**
 * The new sections, where each one that matches the old at the same place is the old object, and so is each entry. A
 * list that reads these (an `Index`) then redraws only what changed. Returns `prev` itself when nothing did.
 */
export function reuseSections(prev: ChatSection[], next: ChatSection[]): ChatSection[] {
  let same = prev.length === next.length;
  const out = next.map((sec, i) => {
    const old = prev[i];
    if (!old || old.who !== sec.who) {
      same = false;
      return sec;
    }
    const entries = sec.entries.map((e, j) => (old.entries[j] && sameEntry(old.entries[j]!, e) ? old.entries[j]! : e));
    if (entries.length === old.entries.length && entries.every((e, j) => e === old.entries[j])) return old;
    same = false;
    return { who: sec.who, entries };
  });
  return same ? prev : out;
}

/** A line of its own in a section, with no gap between it and the one before when that's one too. */
const lineKind = (k: string) => k === "tool" || k === "notice" || k === "record" || k === "warning";

const PLAN_QUESTION_ID = "plan-question";
/** Stands for the open plan question where an item's index goes: its own index moves as items come in above it. */
export const OPEN_QUESTION = -1;

/** The plan question on one line: its words up to its first code block, without its options or Markdown's marks. */
function planLine(text: string): string {
  const words = (askedOf(text)?.body ?? text)
    .split(/^\s*```/m)[0]!
    .replace(/\*\*|`/g, "")
    .replace(/\s+/g, " ")
    .trim();
  return words || "Plan question";
}

/** The orchestrator's question about the plan, on a rail. While it waits on you the rail and its icon are the Needs you colour. */
function PlanQuestionBlock(props: {
  text: string;
  open: boolean;
  width: number;
  marginTop: number;
  pick?: PickView /** openCode opens this question's long blocks, so their lines name it. */;
  hint: boolean;
}) {
  // While it waits, its options are the picker's rows. Answered, it's its whole text.
  const asked = () => (props.open ? askedOf(props.text) : undefined);
  const collapse = () => (props.hint ? ` · ${keyOf("openCode")} open` : "");
  return (
    <box
      id={props.open ? PLAN_QUESTION_ID : undefined}
      flexDirection="column"
      marginTop={props.marginTop}
      border={["left"]}
      borderColor={props.open ? colour.needsYou : colour.faint}
      paddingLeft={1}
    >
      <text fg={props.open ? colour.needsYou : colour.dim} attributes={TextAttributes.BOLD} wrapMode="none">
        {props.open ? icons.needsYou + " Plan question" : "Plan question"}
      </text>
      <Show when={asked()} fallback={<Md text={props.text} width={props.width - 2} wrap collapse={collapse()} />}>
        {(a) => (
          <>
            <Show when={a().body}>
              <Md text={a().body} width={props.width - 2} wrap collapse={collapse()} />
            </Show>
            <QuestionPicker
              asked={a()}
              view={props.pick ?? { at: startRow(a()), own: "", live: false }}
              width={props.width - 2}
              dismiss
            />
          </>
        )}
      </Show>
    </box>
  );
}

/** A chat item that keeps to one line: a tool call, or a run of the same notice. A lone notice wraps like prose. */
const oneLiner = (x: ChatItem) => x.kind === "tool" || (x.kind === "notice" && (x.ids?.length ?? 0) > 1);

/** One thing said in a chat section. */
function ChatLine(props: {
  entry: ChatEntry;
  prev?: ChatEntry;
  model: Model;
  tools: (turn: number | undefined) => ToolRef[];
  width: number;
  hint?: number;
  questionHint?: boolean;
}) {
  const s = props.model.state;
  const item = () => s.items[props.entry.at]!;
  const open = () => s.busy && props.entry.at === props.model.openReply();
  const gap = () => (props.prev && !(lineKind(props.prev.kind) && lineKind(props.entry.kind)) ? 1 : 0);
  return (
    <Switch>
      <Match when={props.entry.folded || props.entry.earlier}>
        <box marginTop={gap()}>
          <ActivityLine
            item={
              props.entry.folded
                ? { kind: "fold", tools: props.tools(props.entry.turn) }
                : { kind: "earlier", n: props.entry.earlier! }
            }
            width={props.width}
          />
        </box>
      </Match>
      <Match when={item().kind === "you" && (item() as { text: string })}>
        {(it) => (
          <YouLine
            id={"said-" + props.entry.at}
            text={it().text}
            width={props.width}
            marginTop={gap()}
            hint={props.hint}
          />
        )}
      </Match>
      <Match when={item().kind === "shell" && (item() as Extract<ChatItem, { kind: "shell" }>)}>
        {(it) => (
          <box flexDirection="column" marginTop={gap()}>
            <text fg={colour.needsYou}>{"! " + it().command}</text>
            <Show when={it().output}>
              <text fg={colour.dim} paddingLeft={2}>
                {shellTail(it().output)}
              </text>
            </Show>
          </box>
        )}
      </Match>
      <Match when={item().kind === "orchestrator" && (item() as { text: string })}>
        {(it) => (
          <AgentLine
            text={it().text}
            width={props.width}
            marginTop={gap()}
            streaming={open()}
            growing={open()}
            hint={props.hint}
          />
        )}
      </Match>
      <Match when={item().kind === "question" && (item() as Extract<ChatItem, { kind: "question" }>)}>
        {(it) => (
          <PlanQuestionBlock
            text={it().text}
            open={false}
            width={props.width}
            marginTop={gap()}
            hint={!!props.questionHint}
          />
        )}
      </Match>
      <Match when={item().kind === "warning" && (item() as { text: string })}>
        {(it) => <WarningLine text={it().text} tasks={s.tasks} marginTop={gap()} />}
      </Match>
      <Match when={true}>
        <box marginTop={gap()}>
          <ActivityLine item={item()} width={oneLiner(item()) ? props.width : undefined} tasks={s.tasks} />
        </box>
      </Match>
    </Switch>
  );
}

/** A running helper, on one dim line: its track, then helperText. */
function HelperLine(props: { helper: State["helpers"][number]; width: number }) {
  const time = helperTime(() => props.helper);
  return (
    <text fg={colour.dim} wrapMode="none" flexShrink={0}>
      <HelperTrack id={props.helper.id} />
      {" " + helperText(props.helper.title, time(), props.width - HELPER_TRACK - 1)}
    </text>
  );
}

/**
 * The line at the top of the chat's view: its section, how far into it the view starts, and the boxes the line is in,
 * innermost first, each with its height and how many of its rows are above the view. A place from before a reload has
 * none, and says from for what's drawn under the sections: the rows from the chat's end.
 */
type ChatPlace = {
  section: number;
  into: number;
  from?: number;
  boxes: { el: Renderable; above: number; height: number }[];
};
const startPlace = (at?: ChatScroll): ChatPlace | "end" | undefined =>
  !at || at === "end"
    ? at
    : "from" in at
      ? { section: Infinity, into: 0, from: at.from, boxes: [] }
      : { ...at, boxes: [] };

export function ChatView(props: ChatViewProps) {
  const m = props.model;
  const s = m.state;
  // The chat follows new messages while you're at the bottom (sticky scroll). Scroll up and it stays where you put
  // it, until you send something.
  let chat: ScrollBoxRenderable | undefined;
  // Only the kinds and fold counts decide the sections, so streamed text doesn't rebuild them. While the orchestrator
  // thinks or asks, the last section is its own, so the spinner and the open plan question sit under ORCHESTRATOR. A section and entry that didn't change
  // keep their object (reuseSections), so a new item redraws only what it touched, not the whole chat (T155).
  const sections = createMemo((prev: ChatSection[] | undefined) =>
    timed("chat sections", () => {
      const entries = chatEntries(s.items, s.showTools);
      // The open plan question is drawn on its own, under the last section, so new items don't redraw it.
      const asking = m.openQuestionAt() !== -1;
      if (asking) entries.pop();
      const out = chatSections(entries);
      return reuseSections(
        prev ?? [],
        (s.busy || asking) && out[out.length - 1]?.who !== "orchestrator"
          ? [...out, { who: "orchestrator" as Speaker, entries: [] }]
          : out,
      );
    }),
  );
  /**
   * Each turn's tool calls, worked out once for every folded line. A line that scanned the chat itself cost the folds
   * times the items on each change, which froze a long chat (T155).
   */
  const toolsByTurn = createMemo(
    () =>
      timed("chat tools", () => {
        const out = new Map<number | undefined, ToolRef[]>();
        for (const x of s.items)
          if (x.kind === "tool") {
            const l = out.get(x.turn);
            const r = { title: x.title, status: x.status };
            if (l) l.push(r);
            else out.set(x.turn, [r]);
          }
        return out;
      }),
    undefined,
    { equals: false },
  );
  const toolsOf = (turn: number | undefined) => toolsByTurn().get(turn) ?? [];
  /** The open plan question asks under a heading with nothing else below it, so what's drawn first there needs no gap. */
  const bareHeading = () => m.openQuestionAt() !== -1 && !s.busy && !sections().at(-1)?.entries.length;
  /** When a section started: its first item's time. */
  const sectionAt = (entries: ChatEntry[]) =>
    entries.map((e) => (s.items[e.at] as { at?: number } | undefined)?.at).find(Boolean);
  /** The turn each section's tokens show under: the orchestrator's last turn in it, when no later section carries on with it. Worked out once for all sections. */
  const partsTurn = createMemo(
    () => {
      const all = sections();
      const later = new Set<number>();
      const out: (number | undefined)[] = [];
      for (let i = all.length - 1; i >= 0; i--) {
        const turn = all[i]!.entries.map((e) => (s.items[e.at] as { turn?: number } | undefined)?.turn).findLast(
          (t) => t !== undefined,
        );
        out[i] = all[i]!.who === "orchestrator" && turn !== undefined && !later.has(turn) ? turn : undefined;
        if (turn !== undefined) later.add(turn);
      }
      return out;
    },
    undefined,
    { equals: (a, b) => a.length === b.length && a.every((x, i) => x === b[i]) },
  );
  const sectionParts = (i: number) => {
    const turn = partsTurn()[i];
    const n = turn === undefined ? 0 : s.replies[turn];
    return n ? [shortTokens(n) + " tokens"] : [];
  };
  // Only the sections near the viewport are mounted (T160). Each one's height is measured when it is drawn and kept, and
  // a section that isn't drawn gets a blank box of that height, or of an estimate from its text, so the scroll length
  // and position hold. Heights are lines, and a section's include the blank line above it.
  let measured: (number | undefined)[] = [];
  let measuredFor = "";
  let measuredWidth = 0;
  const estimates = new WeakMap<ChatSection, { width: number; rows: number }>();
  const [measureTick, setMeasureTick] = createSignal(0);
  const estimate = (sec: ChatSection, width: number) => {
    const made = estimates.get(sec);
    let rows = made?.rows ?? 2;
    if (made?.width !== width) {
      rows = 2;
      untrack(() => {
        for (const e of sec.entries) {
          const it = s.items[e.at] as { text?: string; output?: string } | undefined;
          rows +=
            e.folded || e.earlier
              ? 1
              : wrappedRows((it?.text ?? "") + (it?.output ? "\n" + shellTail(it.output) : ""), width) +
                (e.kind === "orchestrator" ? 1 : 0);
        }
      });
      estimates.set(sec, { width, rows });
    }
    return rows;
  };
  /** Each section's height as the scroll length counts it: measured, else estimated. */
  const heights = createMemo(() => {
    measureTick();
    const all = sections();
    const width = props.width - 2;
    const key = width + ":" + s.showTools;
    // At a new width the rows above your line change, so it's noted here, before the window is worked out from them.
    if (measuredWidth && width !== measuredWidth) untrack(holdPlace);
    measuredWidth = width;
    if (key !== measuredFor) {
      measuredFor = key;
      measured = [];
    }
    return all.map((sec, i) => measured[i] ?? estimate(sec, width));
  });
  const chatLayout = createMemo(() => layoutOf(heights()));
  const [scrolled, setScrolled] = createSignal({ top: Infinity, view: 40 });
  /** Where the chat was when it was hidden or its width changed, until it's back there. Only sections near the view are mounted, so this keeps the ones around that line mounted, whatever the heights do meanwhile. */
  const [place, setPlace] = createSignal<ChatPlace | "end" | undefined>(untrack(() => startPlace(props.startAt)));
  const windowTop = () => {
    const p = place();
    if (!p) return scrolled().top;
    return p === "end"
      ? Infinity
      : (chatLayout().tops[p.section] ?? chatLayout().total) + Math.min(p.into, heights()[p.section] ?? 0);
  };
  const mounted = createMemo(
    () =>
      visibleRange(
        chatLayout(),
        heights(),
        windowTop(),
        Math.max(scrolled().view, props.height),
        Math.max(scrolled().view, props.height),
      ),
    undefined,
    { equals: (a, b) => a.from === b.from && a.to === b.to },
  );
  /** The sections drawn, by index. The ones before and after are two blank boxes of their height, not a box each. */
  const mountedIndexes = createMemo(() => {
    const { from, to } = mounted();
    return Array.from({ length: to - from }, (_, k) => from + k);
  });
  const rowsAbove = createMemo(() => chatLayout().tops[mounted().from] ?? 0);
  const rowsBelow = createMemo(() => {
    const { to } = mounted();
    const l = chatLayout();
    return to >= l.tops.length ? 0 : l.total - l.tops[to]!;
  });
  // OpenTUI calls the size and scroll hooks while it draws, and lays the frame out again after each layout change they
  // make, 8 times at most (LayoutLimit). A mounted section could move the scroll position, which unmounted it before its
  // height was read, which moved it back, until the frame failed (T201). So the hooks only note what they saw, and
  // settleChat applies it once, after the frame. Every mounted section is then measured, so the next frame agrees.
  const drawn = new Map<number, number>();
  /** Each drawn section's index, by its box. What's drawn under the sections is AFTER_SECTIONS. */
  const AFTER_SECTIONS = Infinity;
  const sectionOf = new WeakMap<Renderable, number>();
  /** The drawn section boxes, by index: a place from before a reload has no box of its own. */
  const boxOf = new Map<number, Renderable>();
  /** The chat was just scrolled back to its place, so the next settle lets go of it. */
  let returned = false;
  let settling = false;
  const settleLater = () => {
    if (settling) return;
    settling = true;
    queueMicrotask(settleChat);
  };
  const measure = (i: number, box: Renderable) => {
    if (box.isDestroyed) return;
    drawn.set(i, box.height + 1);
    settleLater();
  };
  /** Reads the chat's scroll position and takes in the heights just drawn. At the bottom, following, the top is Infinity: the window is the tail. */
  const settleChat = () => {
    settling = false;
    const found = [...drawn];
    drawn.clear();
    const box = chat;
    // Hidden, nothing has a height and the scroll position is the top's. The place holds both until it shows again.
    if (!box || box.isDestroyed || !untrack(() => props.shown)) return;
    holdPlan(box);
    const view = box.height || untrack(() => props.height);
    const atEnd = box.scrollTop + view >= box.scrollHeight - 1;
    const top = atEnd ? Infinity : box.scrollTop;
    const counted = untrack(heights);
    const { tops } = untrack(chatLayout);
    // A section above the viewport that comes out another height than counted moves everything below it: scroll by the
    // same, so what you read stays put. Above means above where the view was before the frame. A frame that moved the view
    // itself, to show a new plan question or hold your line through a resize, already put it in the right place.
    const back = untrack(place);
    const before = untrack(scrolled).top;
    const held = !back && before === top && top !== Infinity;
    let shift = 0;
    let changed = false;
    for (const [i, h] of found) {
      const was = counted[i];
      if (was === undefined || was === h) continue;
      if (held && tops[i]! + was <= top) shift += h - was;
      measured[i] = h;
      changed = true;
    }
    batch(() => {
      // On the way back to its place, the chat isn't where you left it yet.
      if (!back || returned) {
        setScrolled((was) => (was.top === top && was.view === view ? was : { top, view }));
        setPlace(undefined);
      }
      returned = false;
      if (changed) setMeasureTick((n) => n + 1);
    });
    if (shift) box.scrollTo(box.scrollTop + shift);
  };
  // Whether no row of the open plan question is on screen. Read after each frame of the chat, never while it draws.
  const [planAway, setPlanAway] = createSignal(false);
  /**
   * What comes in goes above the open question. Read back into a question taller than the chat, its lines would move down,
   * so the chat is anchored to it while its first row is off the top. release is set while it is.
   */
  let release: (() => void) | undefined;
  const letGo = () => {
    release?.();
    release = undefined;
  };
  const holdPlan = (box: ScrollBoxRenderable) => {
    const block =
      s.plan && box.scrollTop + box.viewport.height < box.scrollHeight
        ? box.findDescendantById(PLAN_QUESTION_ID)
        : undefined;
    if (!block?.height || block.y > box.viewport.y || block.y + block.height <= box.viewport.y) letGo();
    else release ??= box.anchor(block);
  };
  /** Goes to the bottom of the chat, which then follows what comes in. */
  const toBottom = (box: ScrollBoxRenderable) => {
    letGo();
    box.scrollTo(Infinity);
  };
  const findPlan = () => {
    const box = chat;
    if (box && !box.isDestroyed) holdPlan(box);
    if (!box || box.isDestroyed || !s.plan) return void setPlanAway(false);
    const block = box.findDescendantById(PLAN_QUESTION_ID);
    // Just mounted, it has no place until the next frame.
    if (block && !block.height) return;
    const { y, height } = box.viewport;
    setPlanAway(!block || block.y + block.height <= y || block.y >= y + height);
  };
  // The count is a memo: `on` alone reruns on every new item, whether or not the count moved.
  const sentCount = createMemo(() => s.items.filter((x) => x.kind === "you").length);
  createEffect(
    on(
      sentCount,
      () => {
        if (!chat) return;
        if (place()) setPlace("end");
        toBottom(chat);
      },
      { defer: true },
    ),
  );
  const atBottom = (box: ScrollBoxRenderable) => box.scrollTop + box.viewport.height >= box.scrollHeight - 1;
  const chatPlace = (box: ScrollBoxRenderable): ChatPlace | undefined => {
    const view = box.viewport.y;
    const topOf = (n: Renderable): Renderable => {
      const hit = n.getChildren().find((k) => k.height > 0 && k.y + k.height > view);
      return hit ? topOf(hit) : n;
    };
    const lines: ChatPlace["boxes"] = [];
    for (let el: Renderable | null = topOf(box); el && el !== box; el = el.parent) {
      lines.push({ el, above: view - el.y, height: el.height });
      const section = sectionOf.get(el);
      if (section !== undefined) return { section, into: Math.max(0, view - el.y), boxes: lines };
    }
    // The blank row above the first section, at the very top.
    const section = untrack(mounted).from,
      el = boxOf.get(section);
    return el && !el.isDestroyed
      ? { section, into: 0, boxes: [{ el, above: view - el.y, height: el.height }] }
      : undefined;
  };
  /** Notes the chat's place from the last layout, when you've scrolled up. One already held still stands: the chat isn't back there yet. */
  function holdPlace() {
    if (!chat || chat.isDestroyed || place() || !chat.viewport.height || atBottom(chat)) return;
    setPlace(chatPlace(chat));
  }
  /** Scrolls the chat back to a place, after a layout. A line that wraps to another height is cut at the same share of it, so it's still the one at the top. */
  const scrollToPlace = (box: ScrollBoxRenderable, p: ChatPlace) => {
    // A redraw at a new width can replace the inner boxes, so the first one still there says where the line is.
    if (p.from !== undefined) return box.scrollTo(box.scrollHeight - p.from);
    const kept = p.boxes.length ? undefined : boxOf.get(p.section);
    const at = kept
      ? { el: kept, above: p.into, height: kept.height }
      : p.boxes.find((x) => !x.el.isDestroyed && x.el.height > 0);
    if (!at) return;
    const { el, height } = at;
    const above =
      at.above <= 0 || el.height === height
        ? at.above
        : Math.min(el.height - 1, Math.round((at.above * el.height) / height));
    const by = el.y + above - box.viewport.y;
    // With nothing to scroll by, at the very top, it still has to be told. A new box follows its end until then.
    if (by || kept) box.scrollTo(box.scrollTop + by);
  };
  // A resize, or the rail showing or hiding, rewraps the chat, so the same scrollTop would show other lines. Read back, the line at the top of the view is
  // anchored through the resize and released after its layout. At the bottom, sticky scroll already follows. A chat that's
  // hidden, or only just shown again, is put back further down.
  let shows = 0;
  let showing = false;
  createEffect(
    on(
      () => [props.width, props.height],
      () => {
        const box = chat;
        if (!box || box.isDestroyed || !props.shown || showing) return;
        holdPlace();
        const p = place();
        if (!p || p === "end") return;
        returned = false;
        const show = shows;
        const line = p.boxes.find((x) => !x.el.isDestroyed);
        letGo();
        const unanchor = line && box.anchor(line.el);
        box.afterLayout(() => {
          unanchor?.();
          if (place() !== p || show !== shows) return;
          scrollToPlace(box, p);
          returned = true;
          settleLater();
        });
      },
      { defer: true },
    ),
  );
  // Hiding the chat (another tab, or a terminal too small) shrinks its box to nothing, which clamps its scroll to the top.
  // So its place is read as it hides, before the layout, and put back when it shows again. The place is a line, not a
  // row number: the width can change in between.
  createComputed(
    on(
      () => props.shown,
      (shown) => {
        const box = chat;
        if (!box || box.isDestroyed) return;
        const show = ++shows;
        showing = shown;
        returned = false;
        if (!shown) {
          if (!place() && atBottom(box)) setPlace("end");
          else holdPlace();
          return;
        }
        putBack(box, show);
      },
      { defer: true },
    ),
  );
  /** Scrolls a chat that's just been shown to its place. The first layout still has the old range, which undoes a scroll made in it, so it waits for the second. */
  const putBack = (box: ScrollBoxRenderable, show: number) =>
    box.afterLayout(() =>
      box.afterLayout(() => {
        if (show !== shows) return;
        showing = false;
        const p = place();
        if (!p) return;
        if (p === "end") box.scrollTo(Infinity);
        else scrollToPlace(box, p);
        returned = true;
        settleLater();
      }),
    );
  // After a reload it starts where the last Orbit had it. Hidden, the place waits until it shows.
  onMount(() => {
    if (!chat || !props.startAt || !props.shown) return;
    showing = true;
    putBack(chat, shows);
  });
  /** Where it is now, in terms the next Orbit can find again. */
  const whereNow = (): ChatScroll => {
    const box = chat;
    const held = place();
    if (!box || box.isDestroyed || held === "end" || (!held && atBottom(box))) return "end";
    const p = held ?? chatPlace(box);
    if (!p) return "end";
    if (p.section === Infinity) return { from: p.from ?? box.scrollHeight - box.scrollTop };
    return { section: p.section, into: p.boxes.at(-1)?.above ?? p.into };
  };
  // A new plan question is last in the chat: it takes you to the bottom and takes focus. Answered or closed, the chat is
  // at the bottom again.
  // One already open at launch, as after a restart, counts as seen.
  let openPlan = untrack(() => props.asking);
  createEffect(
    on(
      () => props.asking,
      (key) => {
        const box = chat;
        if (!box || box.isDestroyed) return;
        // Leaving the chat with the question open, or coming back to it, isn't a new question: the view stays where it was.
        const again = key !== undefined && key === openPlan;
        const answered = !key && s.screen === "chat";
        if (key) openPlan = key;
        else if (answered) openPlan = undefined;
        if (answered) toBottom(box);
        if (!key || again) return;
        setPlace(undefined);
        toBottom(box);
        if (s.focus !== "input") props.onTyping();
      },
      { defer: true },
    ),
  );
  // The queued messages take their rows from the chat's bottom, and so does what you type under them. An open plan question
  // that was in view stays there: its end if that showed, since the options are there, else its first line.
  let keeping = false;
  createEffect(
    on(
      () => props.rowsUnder,
      () => {
        const box = chat;
        const block =
          s.queued.length && s.plan && props.shown && box && !box.isDestroyed
            ? box.findDescendantById(PLAN_QUESTION_ID)
            : undefined;
        if (!box || !block?.height || keeping) return;
        const inView = (row: number) => row >= box.viewport.y && row < box.viewport.y + box.viewport.height;
        const keep = [block.height - 1, 0].find((row) => inView(block.y + row));
        if (keep === undefined) return;
        keeping = true;
        box.afterLayout(() => {
          keeping = false;
          if (block.isDestroyed) return;
          const by = block.y + keep - (box.viewport.y + box.viewport.height - 1);
          if (by > 0) box.scrollTo(box.scrollTop + by);
        });
      },
      { defer: true },
    ),
  );
  /** A click on the pin: goes to the open plan question, at the bottom of the chat, and focuses the input. */
  const toPlan = () => {
    const box = chat;
    if (!box || box.isDestroyed) return;
    props.onTyping();
    setPlace(undefined);
    toBottom(box);
  };
  props.ref({
    toTop: () => chat?.scrollTo(0),
    toEnd: () => {
      if (chat) toBottom(chat);
    },
    scrollLines: (dir) => chat?.scrollBy(dir * CHAT_STEP),
    scrollHalfPage: (dir) => chat?.scrollBy(dir * Math.max(1, Math.floor(chat.height / 2))),
    scrollPage: (dir) => chat?.scrollBy(dir * Math.max(1, chat.height - (s.plan ? 1 : 0))),
    place: whereNow,
  });
  return (
    <>
      <scrollbox
        ref={(el: ScrollBoxRenderable) => {
          chat = el;
          el.focusable = false;
          el.verticalScrollBar.on("change", settleLater);
          el.onSizeChange = settleLater;
          el.renderAfter = () => queueMicrotask(findPlan);
        }}
        flexGrow={1}
        flexShrink={1}
        minHeight={0}
        stickyScroll
        stickyStart="bottom"
        visible={props.visible}
        verticalScrollbarOptions={{ visible: false }}
      >
        <Show when={s.items.length === 0}>
          <Welcome width={props.width} setupHint={s.setupHint} />
        </Show>
        <box flexShrink={0} height={rowsAbove()} />
        <For each={mountedIndexes()}>
          {(i) => {
            const sec = createMemo(() => sections()[i]!);
            return (
              <box
                flexDirection="column"
                flexShrink={0}
                marginTop={1}
                ref={(el: Renderable) => {
                  sectionOf.set(el, i);
                  boxOf.set(i, el);
                  el.onSizeChange = () => measure(i, el);
                }}
              >
                <SectionLine
                  name={speakerName[sec().who]}
                  fg={speakerColour(sec().who)}
                  at={sectionAt(sec().entries) ?? (i === sections().length - 1 ? s.plan?.at : undefined)}
                  parts={sectionParts(i)}
                  width={props.width}
                  first
                />
                <box paddingLeft={2} flexDirection="column">
                  <Index each={sec().entries}>
                    {(e, j) => (
                      <ChatLine
                        entry={e()}
                        prev={sec().entries[j - 1]}
                        model={m}
                        tools={toolsOf}
                        width={props.width - 2}
                        hint={props.fold?.at === e().at ? props.fold!.block : undefined}
                        questionHint={props.fold?.at === e().at}
                      />
                    )}
                  </Index>
                  <Show when={s.busy && i === sections().length - 1}>
                    <Spinner label={s.starting ? "starting" : "thinking"} marginTop={sec().entries.length ? 1 : 0} />
                  </Show>
                </box>
              </box>
            );
          }}
        </For>
        <box flexShrink={0} height={rowsBelow()} />
        <Show when={props.helpers.length}>
          <box
            flexDirection="column"
            flexShrink={0}
            marginTop={bareHeading() ? 0 : 1}
            paddingLeft={2}
            ref={(el: Renderable) => sectionOf.set(el, AFTER_SECTIONS)}
          >
            <For each={props.helpers}>{(h) => <HelperLine helper={h} width={props.width - 2} />}</For>
          </box>
        </Show>
        <Show when={m.openQuestionAt() !== -1 && s.plan}>
          {(q) => (
            <box
              flexDirection="column"
              flexShrink={0}
              paddingLeft={2}
              ref={(el: Renderable) => sectionOf.set(el, AFTER_SECTIONS)}
            >
              <PlanQuestionBlock
                text={q().text}
                open
                width={props.width - 2}
                marginTop={bareHeading() && !props.helpers.length ? 0 : 1}
                pick={props.pick}
                hint={props.fold?.at === OPEN_QUESTION}
              />
            </box>
          )}
        </Show>
      </scrollbox>
      {/* Drawn over the chat's top row, so the lines you're reading don't move when it comes and goes. */}
      <Show when={s.screen === "chat" && planAway() && s.plan}>
        {(q) => (
          <box
            id="plan-pin"
            position="absolute"
            top={0}
            left={0}
            width={props.width}
            height={1}
            zIndex={1}
            backgroundColor={colour.background}
            onMouseDown={(e: MouseEvent) => {
              if (e.button !== 0) return;
              e.preventDefault();
              toPlan();
            }}
            onMouseScroll={(e: MouseEvent) => {
              chat?.processMouseEvent(e);
              e.stopPropagation();
            }}
          >
            <text fg={colour.text} wrapMode="none" selectable={false}>
              <span style={{ fg: colour.needsYou }}>{icons.needsYou}</span>
              {" " + clip(planLine(q().text), props.width - iconWidth(icons.needsYou) - 1)}
            </text>
          </box>
        )}
      </Show>
    </>
  );
}
