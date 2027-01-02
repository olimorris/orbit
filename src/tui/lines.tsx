// How the chat and a thread draw messages, code blocks, tool lines and the spinner.
import {
  For,
  Index,
  Match,
  Show,
  Switch,
  createContext,
  createEffect,
  createMemo,
  createSignal,
  onCleanup,
  useContext,
  type Accessor,
  type JSX,
} from "solid-js";
import { SyntaxStyle, TextAttributes, type MouseEvent, type Renderable, type TextRenderable } from "@opentui/core";
import { useRenderer } from "@opentui/solid";
import { openInBrowser } from "./browser.ts";
import { codeInks, codeSyntax, type Ink } from "./diff.tsx";
import { onStep } from "./thread/dock.ts";
import { icons, iconWidth, padIcon, widest } from "./icons.ts";
import { keyOf } from "./keys.ts";
import { noticeShape, type Answer, type ChatItem, type Model, type Task, type ToolSummary } from "./model.ts";
import { fitIds } from "./rail.tsx";
import { colour, stageColour } from "./theme.ts";
import {
  clip,
  codeRows,
  collapsedSummary,
  diffKind,
  drawnCode,
  earlierText,
  foldSpans,
  markLinks,
  mdParts,
  namedLine,
  prLinks,
  prParts,
  toolLine,
  toolState,
  typedBlocks,
  type Part,
  type ToolRef,
} from "./tools.ts";

/** How long ago, short: now, 4m, 2h, 3d. */
export function ago(at: number, now = Date.now()): string {
  const m = Math.floor((now - at) / 60_000);
  return m < 1 ? "now" : m < 60 ? m + "m" : m < 1440 ? Math.floor(m / 60) + "h" : Math.floor(m / 1440) + "d";
}

export const answerMark = (k: Answer["kind"]) =>
  k === "yes" ? icons.done : k === "no" ? icons.dropped : k === "reply" ? "↩" : "·";
export const answerColour = (k: Answer["kind"]) =>
  k === "yes" ? stageColour.merge : k === "no" ? colour.blocked : k === "reply" ? stageColour.spec : colour.dim;

/** Runs of one line cut to `width` with `…`, each piece keeping its colour. */
export function clipRuns<T extends { text: string }>(runs: T[], width: number): T[] {
  if (runs.reduce((n, r) => n + Bun.stringWidth(r.text), 0) <= width) return runs;
  const out: T[] = [];
  let room = width;
  for (const r of runs) {
    const size = Bun.stringWidth(r.text);
    // The run that takes the last column is cut, since more follows it.
    if (size >= room) return [...out, { ...r, text: clip(r.text + " ", room) }];
    out.push(r);
    room -= size;
  }
  return out;
}

/** Key hints: the key in the terminal's text colour, its label dimmed. With `dim`, both are dim, so they never read as text above them. */
export function Keys(props: { keys: [string, string][]; dim?: boolean }) {
  return (
    <text fg={props.dim ? colour.dim : colour.text} wrapMode="none">
      <For each={props.keys}>
        {([k, label], i) => (
          <>
            <span style={{ fg: props.dim ? colour.dim : colour.text, attributes: TextAttributes.BOLD }}>{k}</span>
            <span style={{ fg: colour.dim }}>{" " + label + (i() < props.keys.length - 1 ? "   " : "")}</span>
          </>
        )}
      </For>
    </text>
  );
}

/** The app's one Markdown style, shared by every message. */
const MarkdownStyle = createContext<Accessor<SyntaxStyle>>();

/** Gives what it holds the app's Markdown style. `Md` needs one above it. */
export function MarkdownStyles(props: { children: JSX.Element }) {
  const style = createMarkdownStyle();
  return <MarkdownStyle.Provider value={style}>{props.children}</MarkdownStyle.Provider>;
}

/**
 * Markdown styles drawn from the theme, so headings, code and emphasis follow your terminal's colours. The style is
 * native and Orbit owns it, so it's made again whenever the colours change (the palette arrives, or the terminal
 * switches light or dark). The old one is destroyed once the markdown has moved to the new one, the last with the app.
 */
function createMarkdownStyle() {
  const renderer = useRenderer();
  const made: SyntaxStyle[] = [];
  onCleanup(() => {
    for (const s of made.splice(0)) s.destroy();
  });
  return createMemo(() => {
    const old = made.splice(0);
    if (old.length)
      renderer.requestAnimationFrame(() => {
        for (const o of old) o.destroy();
      });
    const s = SyntaxStyle.fromStyles(
      {
        default: { fg: colour.text },
        "markup.heading": { fg: stageColour.plan, bold: true },
        // The markdown grammar tags a heading with its level, and the style doesn't fall back to "markup.heading".
        ...Object.fromEntries(
          [1, 2, 3, 4, 5, 6].map((n) => ["markup.heading." + n, { fg: stageColour.plan, bold: true }]),
        ),
        "markup.strong": { fg: colour.text, bold: true },
        "markup.italic": { fg: colour.text, italic: true },
        "markup.raw": { fg: stageColour.build },
        "markup.list": { fg: colour.dim },
        "markup.quote": { fg: colour.dim, italic: true },
        "markup.link": { fg: stageColour.spec, underline: true },
        "markup.link.url": { fg: colour.dim, underline: true },
        "markup.strikethrough": { fg: colour.dim, strikethrough: true },
        conceal: { fg: colour.dim },
      },
      renderer.nativeScene,
    );
    made.push(s);
    return s;
  });
}

const diffFg = (line: string) => {
  const k = diffKind(line);
  return k === "add" ? stageColour.merge : k === "del" ? colour.blocked : colour.dim;
};

/**
 * A code block's rows: dim, a diff's each in its line's colour, or in the syntax colours `ink` gives a row. It's one text
 * whichever it is, so when syntax colours arrive only the colours change.
 */
function CodeText(props: {
  rows: string[];
  diff?: boolean;
  ink?: (row: string, i: number) => Ink[] | undefined;
  wrap: "word" | "char";
}) {
  const inks = createMemo((): Ink[] => {
    const { rows, diff, ink } = props;
    if (!diff && !ink) return [{ text: rows.join("\n"), fg: colour.dim }];
    return rows.flatMap((r, i) => [
      ...(i ? [{ text: "\n" }] : []),
      ...(ink?.(r, i) ?? [{ text: r, fg: diff ? diffFg(r) : colour.dim }]),
    ]);
  });
  return (
    <text id="code-text" fg={colour.dim} wrapMode={props.wrap}>
      <For each={inks()}>{(k) => <span style={{ fg: k.fg }}>{k.text}</span>}</For>
    </text>
  );
}

/** Every code block a spec or walkthrough draws, by its box, so what `n` replaces can be measured. */
export const codeBlocks = new WeakSet<Renderable>();

/**
 * A fenced code block: dim, behind a `│` gutter that runs down every row. Long lines wrap and copy unbroken. Past 8 lines
 * it shows 6 and counts the rest, unless it's `whole`, as a picked line of a spec's is. Two kinds never fold and wrap at
 * words: a `command` block, one you have to run, and a block with `wrap`, as a plan question's are, since you approve
 * what it shows.
 * With `syntax`, one that folds and names a language takes the walkthrough's syntax colours once they're ready.
 */
export function CodeBlock(props: {
  lines: string[];
  width: number;
  marginTop?: number;
  hint?: boolean;
  lang?: string /** Every line, with no fold. */;
  whole?: boolean /** Every line, wrapped at words, with no syntax colours. */;
  wrap?: boolean;
  syntax?: boolean /** More of it may still stream in, so it's not highlighted yet. */;
  growing?: boolean;
}) {
  const shown = createMemo(() => (props.whole ? { rows: props.lines.map(drawnCode), more: 0 } : codeRows(props.lines)));
  const rows = createMemo(() => {
    const { rows, more } = shown();
    return more
      ? [
          ...rows,
          clip("… " + more + " more lines" + (props.hint ? ` · ${keyOf("openCode")} open` : ""), props.width - 2),
        ]
      : rows;
  });
  const ink = createMemo(() => {
    const marks = props.syntax ? codeSyntax(props.lang, props.lines, props.growing) : undefined;
    if (!marks) return undefined;
    // The row that counts the rest isn't code.
    const code = shown().rows.length;
    return (row: string, i: number) => (i < code ? codeInks(row, marks[i] ?? [], false) : undefined);
  });
  if (props.wrap && props.lang !== "command")
    return (
      <box border={["left"]} borderColor={colour.dim} paddingLeft={1} marginTop={props.marginTop}>
        <CodeText rows={props.lines.map(drawnCode)} diff={props.lang === "diff"} wrap="word" />
      </box>
    );
  if (props.lang === "command")
    return (
      <box
        ref={(el: Renderable) => {
          if (rows().length) codeBlocks.add(el);
        }}
        border={["left"]}
        borderColor={colour.dim}
        paddingLeft={1}
        marginTop={props.marginTop}
      >
        <text fg={colour.dim} wrapMode="word">
          {props.lines.join("\n")}
        </text>
      </box>
    );
  // A border isn't copied, but a drag can't start on one until the box says so. The code is one text, since a copy skips
  // an empty one, which would lose the blank lines. It wraps at the last column, not at words, so mdRows can count it.
  return (
    <Show when={rows().length}>
      <box
        ref={(el: Renderable) => {
          codeBlocks.add(el);
          el.selectable = true;
          el.shouldStartSelection = () => true;
        }}
        border={["left"]}
        borderColor={colour.dim}
        paddingLeft={1}
        marginTop={props.marginTop}
      >
        <CodeText rows={rows()} diff={props.lang === "diff"} ink={ink()} wrap="char" />
      </box>
    </Show>
  );
}

/**
 * Markdown. Prose wraps in `width`. A fenced code block is drawn by CodeBlock, which `wrap` shows every line of.
 * With `collapse`, as a plan question has, a long block is one line instead, ending with `collapse`.
 * With `syntax`, as an agent's words have, code has syntax colours. `growing` says more words may still join these, so a
 * block whose fence hasn't closed waits for them.
 */
export function Md(props: {
  text: string;
  width: number;
  streaming?: boolean;
  marginTop?: number;
  hint?: number;
  wrap?: boolean;
  collapse?: string;
  syntax?: boolean;
  growing?: boolean;
}) {
  const style = useContext(MarkdownStyle);
  if (!style) throw new Error("Md needs MarkdownStyles above it");
  const parts = createMemo(() => mdParts(props.text), undefined, {
    equals: (a, b) => JSON.stringify(a) === JSON.stringify(b),
  });
  return (
    <box flexDirection="column" marginTop={props.marginTop} flexShrink={0}>
      <Index each={parts().blocks}>
        {(b, i) => (
          <Show
            when={b().kind === "code" ? (b() as { lines: string[]; lang?: string }) : undefined}
            fallback={
              <markdown
                content={markLinks((b() as { text: string }).text)}
                syntaxStyle={style()}
                conceal
                streaming={props.streaming ?? false}
                fg={colour.text}
                marginTop={i ? 1 : 0}
              />
            }
          >
            {(c) => {
              const summary = () => (props.collapse === undefined ? undefined : collapsedSummary(c().lines, c().lang));
              return (
                <Show
                  when={summary()}
                  fallback={
                    <CodeBlock
                      lines={c().lines}
                      width={props.width}
                      marginTop={i ? 1 : 0}
                      hint={props.hint === i}
                      lang={c().lang}
                      wrap={props.wrap}
                      syntax={props.syntax}
                      growing={props.growing && parts().open && i === parts().blocks.length - 1}
                    />
                  }
                >
                  {(line) => (
                    <text fg={colour.dim} wrapMode="none" marginTop={i ? 1 : 0}>
                      {clip("│ " + line() + props.collapse, props.width)}
                    </text>
                  )}
                </Show>
              );
            }}
          </Show>
        )}
      </Index>
    </box>
  );
}

export const spinnerFrames = ["⠋", "⠙", "⠹", "⠸", "⠼", "⠴", "⠦", "⠧", "⠇", "⠏"];

/** Orbit's and the orchestrator's background steps: tool calls, notices and records of your answers. */
const background = (k: string) =>
  k === "tool" || k === "fold" || k === "earlier" || k === "notice" || k === "record" || k === "shell";

/**
 * Splits the chat into what you read and what went on in the background. Consecutive background steps share one
 * quiet block on a rail, so the orchestrator's words and yours stand apart from them.
 */
export function groupItems(kinds: string[]): { activity: boolean; items: number[] }[] {
  const groups: { activity: boolean; items: number[] }[] = [];
  kinds.forEach((k, i) => {
    const last = groups[groups.length - 1];
    if (background(k) && last?.activity) last.items.push(i);
    else groups.push({ activity: background(k), items: [i] });
  });
  return groups;
}

/** Your words in a section: plain wrapped text as you typed it, no band, with fenced code as a code block. The chat and a thread draw them the same. */
export function YouLine(props: { text: string; width: number; marginTop: number; id?: string; hint?: number }) {
  const blocks = createMemo(() => typedBlocks(props.text));
  return (
    <box flexDirection="column" marginTop={props.marginTop} flexShrink={0}>
      <Index each={blocks()}>
        {(b, i) => (
          <Show
            when={b().kind === "code" ? (b() as { lines: string[]; lang?: string }) : undefined}
            fallback={
              <text id={props.id && props.id + "-" + i} fg={colour.text} marginTop={i ? 1 : 0}>
                {(b() as { text: string }).text}
              </text>
            }
          >
            {(c) => (
              <CodeBlock
                lines={c().lines}
                width={props.width}
                marginTop={i ? 1 : 0}
                hint={props.hint === i}
                lang={c().lang}
                syntax
              />
            )}
          </Show>
        )}
      </Index>
    </box>
  );
}

/** An agent's words in a section, as Markdown. The chat and a thread draw them the same. growing: more words may still join them. */
export function AgentLine(props: {
  text: string;
  width: number;
  marginTop: number;
  streaming?: boolean;
  growing?: boolean;
  hint?: number;
}) {
  return (
    <Md
      text={props.text}
      width={props.width}
      marginTop={props.marginTop}
      streaming={props.streaming}
      hint={props.hint}
      syntax
      growing={props.growing}
    />
  );
}

/** The last lines of a command's output, which is all the chat shows. */
export const shellTail = (output: string, n = 20) => output.replace(/\n+$/, "").split("\n").slice(-n).join("\n");

// One timer turns every running tool line. It runs only while a row holds it.
const [toolTick, setToolTick] = createSignal(0);
export { toolTick };
let toolHolds = 0;
let toolTimer: ReturnType<typeof setInterval> | undefined;
/** Starts the shared tick if it isn't running. Returns what a row calls when it finishes or goes away. */
export function holdToolTick(): () => void {
  toolHolds++;
  toolTimer ??= setInterval(() => setToolTick((n) => (n + 1) % spinnerFrames.length), 80);
  let held = true;
  return () => {
    if (!held) return;
    held = false;
    if (--toolHolds <= 0) {
      toolHolds = 0;
      clearInterval(toolTimer);
      toolTimer = undefined;
    }
  };
}
/** Whether the shared tool-line tick is running. For tests. */
export const toolTickRunning = () => toolTimer !== undefined;

/** The cells of a running helper's track. */
export const HELPER_TRACK = 4;
const HELPER_STEPS = HELPER_TRACK * 2;
// One timer moves every running helper's dot. It runs only while a track holds it.
const [helperTick, setHelperTick] = createSignal(0);
export { helperTick };
let helperTimer: ReturnType<typeof setInterval> | undefined;
/** Where each helper's dot starts, by its ID. The list and the chat can both draw a helper, so its holds are counted. */
const helperDots = new Map<string, { offset: number; holds: number }>();
/** Takes a start no other running helper has, so dots don't move as one, and starts the timer if it isn't running. */
function holdHelperTick(id: string): { offset: number; stop: () => void } {
  let dot = helperDots.get(id);
  if (!dot) {
    const taken = new Set([...helperDots.values()].map((d) => d.offset));
    const starts = Array.from({ length: HELPER_STEPS }, (_, i) => (i * 3) % HELPER_STEPS);
    dot = { offset: starts.find((n) => !taken.has(n)) ?? starts[helperDots.size % HELPER_STEPS]!, holds: 0 };
    helperDots.set(id, dot);
  }
  dot.holds++;
  helperTimer ??= setInterval(() => setHelperTick((n) => (n + 1) % HELPER_STEPS), 180);
  return {
    offset: dot.offset,
    stop: () => {
      if (--dot.holds <= 0) helperDots.delete(id);
      if (helperDots.size) return;
      clearInterval(helperTimer);
      helperTimer = undefined;
    },
  };
}
/** Whether the helpers' timer is running. For tests. */
export const helperTickRunning = () => helperTimer !== undefined;

/** A running helper's track, inside a line of text: a dot goes right in the plan colour, then comes back dim, as if behind. */
export function HelperTrack(props: { id: string }) {
  const { offset, stop } = holdHelperTick(props.id);
  onCleanup(stop);
  const step = () => (helperTick() + offset) % HELPER_STEPS;
  const back = () => step() >= HELPER_TRACK;
  const cell = () => (back() ? HELPER_STEPS - 1 - step() : step());
  return (
    <For each={Array.from({ length: HELPER_TRACK }, (_, i) => i)}>
      {(i) => (
        <span style={{ fg: i === cell() && !back() ? stageColour.plan : colour.dim }}>{i === cell() ? "●" : "─"}</span>
      )}
    </For>
  );
}

/** How long a helper has run in whole minutes, kept up to date by the timer its track holds. */
export function helperTime(helper: () => { at: number }): () => string {
  return createMemo(() => {
    helperTick();
    const ms = Date.now() - helper().at;
    const minutes = Math.floor(ms / 60_000);
    // Seconds that keep changing are a distraction. From an hour, onStep shows none.
    return minutes < 1 ? "<1m" : minutes < 60 ? minutes + "m" : onStep(ms);
  });
}

/** One tool call, one line: time, status (a spinner while it runs), then the tool. */
function ToolLine(props: { item: ToolRef; width: number; task?: string }) {
  const l = () => toolLine(props.item, props.width, { task: props.task });
  // A running row reads the shared tick, so it subscribes, and a finished row doesn't.
  const mark = () =>
    padIcon(
      l().state === "ok" ? icons.done : l().state === "fail" ? icons.dropped : spinnerFrames[toolTick()]!,
      widest("done", "dropped"),
    );
  createEffect(() => {
    if (l().state === "run") {
      const stop = holdToolTick();
      onCleanup(stop);
    }
  });
  return (
    <text fg={colour.dim} wrapMode="none">
      {l().time}
      <span
        style={{ fg: l().state === "ok" ? answerColour("yes") : l().state === "fail" ? colour.blocked : colour.dim }}
      >
        {mark()}
      </span>
      {" " + l().text}
    </text>
  );
}

/** A turn's folded tool calls, on one line. It holds the shared tick only while a call runs. */
function FoldLine(props: { tools: ToolRef[]; width: number; task?: string }) {
  const running = createMemo(() => props.tools.some((t) => toolState(t.status) === "run"));
  createEffect(() => {
    if (running()) {
      const stop = holdToolTick();
      onCleanup(stop);
    }
  });
  const spans = () =>
    foldSpans(props.tools, props.width, { task: props.task, spin: running() ? spinnerFrames[toolTick()] : undefined });
  return (
    <text fg={colour.dim} wrapMode="none">
      <For each={spans()}>
        {(s) => (
          <span style={{ fg: s.tone === "fail" ? colour.blocked : s.tone === "ok" ? answerColour("yes") : colour.dim }}>
            {s.text}
          </span>
        )}
      </For>
    </text>
  );
}

/** What opens a PR clicked in the chat. Without one, the browser does. */
export const OpenUrl = createContext<(url: string) => void>();

/** A line of Orbit's, or the dock's PR row, with its PR links: only "#N" is underlined, and a click on it opens the PR. */
export function LinkedText(props: {
  parts: Part[];
  lead?: { text: string; fg: string };
  fg: string;
  wrapMode: "none" | "word";
  marginTop?: number;
  flexGrow?: number;
  flexShrink?: number;
}) {
  const open = useContext(OpenUrl);
  let el: TextRenderable | undefined;
  const lead = () => props.lead?.text ?? "";
  // Where the click landed, as columns from the start of the whole text. The text's line starts count a newline as one.
  const click = (e: MouseEvent) => {
    if (e.button !== 0 || !el) return;
    const start = el.lineInfo.lineStartCols[e.y - el.y];
    if (start === undefined) return;
    const at = start + e.x - el.x;
    const column = (s: string) => Bun.stringWidth(s) + s.split("\n").length - 1;
    let before = lead();
    for (const p of props.parts) {
      if (p.url && at >= column(before) && at < column(before + p.text)) {
        e.preventDefault();
        e.stopPropagation();
        (open ?? openInBrowser)(p.url);
        return;
      }
      before += p.text;
    }
  };
  return (
    <text
      ref={(r: TextRenderable) => (el = r)}
      fg={props.fg}
      wrapMode={props.wrapMode}
      marginTop={props.marginTop}
      flexGrow={props.flexGrow}
      flexShrink={props.flexShrink}
      onMouseDown={click}
    >
      <Show when={props.lead}>{(l) => <span style={{ fg: l().fg }}>{l().text}</span>}</Show>
      <For each={props.parts}>{(p) => <span style={{ fg: props.fg, underline: !!p.url }}>{p.text}</span>}</For>
    </text>
  );
}

/** A warning in the chat. */
export function WarningLine(props: { text: string; tasks: Task[]; marginTop: number }) {
  return (
    <LinkedText
      lead={{ text: "⚠ ", fg: colour.needsYou }}
      parts={namedLine(props.text, props.tasks)}
      fg={colour.needsYou}
      wrapMode="word"
      marginTop={props.marginTop}
    />
  );
}

/** A run of the same notice in one line: the tasks first, as many as fit in a third of it, then what happened to each. */
export function mergedNotice(ids: string[], text: string, width: number): string {
  const { shown, more } = fitIds(ids, Math.max(8, Math.floor(width / 3)));
  const who = shown.join(" ") + (more ? ` +${more}` : "");
  return clip(`${who} · ${noticeShape(text)}`, width);
}

/** One background step. With a width, it stays on one line and is cut with …, like a list row. tasks: every task, so a line about one can show its PR. */
export function ActivityLine(props: { item: ChatItem | ToolSummary; width?: number; task?: string; tasks?: Task[] }) {
  const fit = (s: string) => (props.width ? clip(s, props.width) : s);
  const oneLine = (s: string) => s.replace(/\s+/g, " ").trim();
  const wrap = () => (props.width ? "none" : "word");
  /** A notice's icon and the space after it. */
  const lead = () => {
    const it = props.item as Extract<ChatItem, { kind: "notice" }>;
    return (it.tone === "good" ? icons.done : it.tone === "bad" ? icons.dropped : "·") + " ";
  };
  /** A line's pieces after its mark and a space, cut to the width when there is one. */
  const partsAfter = (mark: string, text: string) => {
    const parts = namedLine(text, props.tasks ?? []);
    return props.width ? clipRuns(parts, props.width - iconWidth(mark)) : parts;
  };
  return (
    <Switch>
      <Match when={props.item.kind === "record" && props.item}>
        {(it) => {
          const mark = () => answerMark(it().answer) + " ";
          // The mark is its own column, so a wrapped record's later lines sit under its text.
          return (
            <box flexDirection="row">
              <text flexShrink={0} wrapMode="none" fg={answerColour(it().answer)}>
                {mark()}
              </text>
              <LinkedText
                flexGrow={1}
                flexShrink={1}
                parts={partsAfter(mark(), it().text)}
                fg={colour.dim}
                wrapMode={wrap()}
              />
            </box>
          );
        }}
      </Match>
      <Match when={props.item.kind === "tool" && props.item}>
        {(it) => <ToolLine item={it()} width={props.width ?? 80} task={props.task} />}
      </Match>
      <Match when={props.item.kind === "fold" && props.item}>
        {(it) => <FoldLine tools={(it() as { tools: ToolRef[] }).tools} width={props.width ?? 80} task={props.task} />}
      </Match>
      <Match when={props.item.kind === "earlier" && props.item}>
        {(it) => (
          <text fg={colour.dim} wrapMode="none">
            {clip(earlierText((it() as { n: number }).n), props.width ?? 80)}
          </text>
        )}
      </Match>
      <Match when={props.item.kind === "notice" && props.item}>
        {(it) => {
          const parts = () => {
            if (!props.width || (it().ids?.length ?? 0) < 2) return partsAfter(lead(), it().text);
            const shown = prLinks(it().text);
            return prParts(mergedNotice(it().ids!, shown.text, props.width - iconWidth(lead())), shown.urls);
          };
          return (
            <box flexDirection="row">
              <text
                flexShrink={0}
                wrapMode="none"
                fg={it().tone === "good" ? answerColour("yes") : it().tone === "bad" ? answerColour("no") : colour.dim}
              >
                {lead()}
              </text>
              <LinkedText flexGrow={1} flexShrink={1} parts={parts()} fg={colour.dim} wrapMode={wrap()} />
            </box>
          );
        }}
      </Match>
      <Match when={props.item.kind === "shell" && props.item}>
        {(it) => (
          <box flexDirection="column">
            <text fg={colour.needsYou}>{"! " + it().command}</text>
            <Show when={it().output}>
              <text fg={colour.dim}>{shellTail(it().output)}</text>
            </Show>
          </box>
        )}
      </Match>
    </Switch>
  );
}

export function Item(props: { item: ChatItem; model: Model; last: boolean; width: number }) {
  return (
    <Switch>
      <Match when={props.item.kind === "orchestrator" && props.item}>
        {(it) => (
          <Md text={it().text} width={props.width} marginTop={1} streaming={props.last && props.model.state.busy} />
        )}
      </Match>
      <Match when={props.item.kind === "warning" && props.item}>
        {(it) => <WarningLine text={it().text} tasks={props.model.state.tasks} marginTop={1} />}
      </Match>
      <Match when={props.item.kind === "notice" && props.item}>
        {(it) => (
          <text fg={colour.dim} marginTop={1}>
            {it().text}
          </text>
        )}
      </Match>
      <Match when={props.item.kind === "record" && props.item}>
        {(it) => (
          <text fg={colour.dim} marginTop={1}>
            <span style={{ fg: answerColour(it().answer) }}>{answerMark(it().answer) + " "}</span>
            {it().text}
          </text>
        )}
      </Match>
    </Switch>
  );
}
