import { batch, For, Index, Match, Show, Switch, createComputed, createContext, createEffect, createMemo, createSignal, on, onCleanup, onMount, untrack, useContext, type Accessor } from "solid-js";
import { CliRenderEvents, SyntaxStyle, type Renderable, type ScrollBoxRenderable, type TextareaRenderable, type TextRenderable, type KeyBinding, type MouseEvent } from "@opentui/core";
import { createDefaultOpenTuiKeymap } from "@opentui/keymap/opentui";
import { useRenderer, useSelectionHandler, useTerminalDimensions } from "@opentui/solid";
import { TextAttributes } from "@opentui/core";
import { runShell } from "./shell.ts";
import { log, timed } from "../log.ts";
import type { Image } from "../acp/session.ts";
import type { Draft } from "./draft.ts";
import { mayBeImage, pastedImage } from "./clipboard.ts";
import { fonts } from "@opentui/core";
import { overlayId, type OverlayId } from "./overlays.ts";
import { applyColours, colour, rainbow, stageColour, type ColourStore, type TerminalColours } from "./theme.ts";
import { layoutOf, visibleRange, wrappedRows } from "./chat-window.ts";
import { type ChatItem, type Message, type Model, SLASH_COMMANDS as BASE_COMMANDS, TASK_COMMANDS, agentCommand, noticeShape, questionOptions, NEVER_ANSWER, type SlashCommand, type TaskCommand } from "./model.ts";
import { memoryPrompts, type Prompts } from "./prompts.ts";
import type { Task, ToolSummary } from "./model.ts";
import { openInBrowser } from "./browser.ts";
import { Rail, askOf, fitIds, railSize, railWidth, RAIL_MIN_COLUMNS } from "./panel.tsx";
import type { RailChoice, RailStore } from "./rail.ts";
import { icons, iconWidth, padIcon, widest } from "./icons.ts";
import { type ActionName, isLetterPress, joinKeys, jumpKey, keyOf, keyText, keys } from "./keys.ts";
import { dockOf, foldLead, onStep, shortTokens, movedAt } from "./dock.ts";
import { PICKS, lifecycleView } from "./stages.ts";
import { RunState, headerRun, headerWidth } from "./header.tsx";
import type { Autonomy } from "../config/autonomy.ts";
import { recipientOf, ruleLabel } from "./recipient.ts";
import type { Place } from "./editor.ts";
import { CRITERION_ID, commentLabel, commentText, diffId, pickId, placeOf, quoted, regrown, rowId, specRows, walkRows } from "./comment.ts";
import { isQuestion, type Choice } from "../tasks/thread.ts";
import { blockRows, blockText, collapsedBlocks, collapsedSummary, type CollapsedBlock, type ViewRow, clip, earlierText, foldSpans, foldedCode, helperText, drawnCode, markLinks, mdParts, typedBlocks, namedLine, prLinks, prParts, type Part, codeRows, diffKind, toolLine, toolState, TOOLS_SHOWN, type ToolRef } from "./tools.ts";
import { codeInks, codeSyntax, type Ink, type Mark } from "./diff.tsx";
import { OrbitView, nearestSpot, type OrbitSpot } from "./orbit.tsx";
import { Picker } from "./picker.tsx";
import { ResumePicker } from "./resume.tsx";
import type { Pick } from "./picker.ts";
import { QuestionPicker, askedOf, ownLetter, startRow, type Asked, type PickView } from "./question.tsx";
import { FOLD_LINES, isOpen, setOpen } from "./fold.ts";
import { AnswerKeys, Breakdown, Dock, WalkthroughView, walkthroughOf, latestSpecOf, threadItemsOf, fullItemsOf, stopsOf, itemId, bodyId, type Stop, clipRuns, LifecyclePicker, NEW_MARKER_ID, ThreadHeader, ThreadScroll, SectionLine, answerColour, answerMark } from "./thread.tsx";
export { clip };

/** The rail is one width, 36. By default it shows when the chat keeps 90 columns beside it (from 126). ctrl+r shows or hides it from 96. */
export { RAIL_WIDTH, CHAT_MIN_COLUMNS, RAIL_MIN_COLUMNS, railWidth } from "./panel.tsx";

export type AppProps = {
  model: Model;
  /** A message in the chat. images are the ones pasted into it, in the order their [Image N] placeholders appear in text. */
  /** A chat message. picked: it came from the plan question's picker, so it answers the question. */
  onSubmit: (text: string, images?: Image[], picked?: boolean) => void;
  /** You picked Dismiss question: the open plan question closes with no answer. */
  onDismissQuestion?: () => void;
  /** Reads the image a paste stands for, from the file it names or the system clipboard. Tests replace it. */
  pasteImage?: (pasted: string) => Promise<Image | undefined>;
  onQuit: () => void;
  /** A decision you made on a message with a, r or e. The handler records it (recordDecision) before it returns, then acts on it. */
  onDecide?: (messageId: string, choice: Choice) => void;
  /** The autonomy level now, so a thread can say a reply goes to the worker at hands-on. Without it, replies read as at any other level. */
  autonomy?: () => Autonomy | undefined;
  /** A written reply in a task's thread. The handler records it (recordReply) before it returns. It goes to the spec agent in spec, and to the orchestrator otherwise. */
  onReply?: (taskId: string, text: string, images?: Image[]) => void;
  /** You picked another lifecycle for a task at spec. */
  onLifecycle?: (taskId: string, name: string) => void;
  /** /model in a task's thread: opens the picker on its workers and reviewers. */
  onChangeModel?: (taskId: string) => void;
  /** The key that opens a task's changed files in your editor. With at, only that file, at its line. */
  onOpenEditor?: (task: Task, at?: Place) => void;
  /** The agent and model on a task now, like "claude (opus)", for its thread's header. */
  agentFor?: (task: Task) => string | undefined;
  /** Runs a command for !, in the repo root. Without it, Orbit runs it in the current directory. */
  onShell?: (command: string) => Promise<{ output: string; code: number }>;
  /** The orchestrator's adapter and model, like "claude (opus)", shown beside the tokens. */
  agent?: string;
  /** enter in the /model picker: the pick to apply. The picker is closed already. */
  onPick?: (pick: Pick) => void;
  /** enter in the /resume picker: the agent session ID of the conversation to switch to. The picker is closed already. */
  onResume?: (acp: string) => void;
  /** Copies selected text. Without it, Orbit copies through the terminal (OSC 52). */
  onCopy?: (text: string) => void;
  /** Opens a PR clicked in the rail. The browser, unless a test replaces it. */
  onOpenUrl?: (url: string) => void;
  /** A slash command typed in the chat, by name: reload, restart, new, halt, summary, resume, mcp or quit. keys is handled here. Only mcp and `restart cancel` take args. */
  onCommand?: (name: string, args?: string) => void;
  /** The prompts sent before, for up and down in the chat's input. Without it, they're kept in memory only. */
  prompts?: Prompts;
  /** The terminal's colours from before a reload, for when it's slow to say them again. */
  colours?: ColourStore;
  /** Whether you chose to show the rail, kept across restarts. Without it, the choice lasts only while Orbit runs. */
  rail?: RailStore;
  /** The draft the last Orbit left in the input, put back when this one starts. */
  draft?: Draft;
  /** Gets a reader for the draft now, once the input exists. */
  onDraftReader?: (read: () => Draft | undefined) => void;
  /** The input changed: sent, cleared or edited. */
  onDraftChange?: () => void;
};

/** How long a hint stays on the input's rule. */
const HINT_MS = 5000;

/** Orbit's commands as / offers them: the model's, with /mcp ahead of keys. */
const keysAt = BASE_COMMANDS.findIndex((c) => c.name === "keys");
export const SLASH_COMMANDS: SlashCommand[] = BASE_COMMANDS.toSpliced(keysAt, 0, { name: "mcp", desc: "list or add the orchestrator's MCP servers, agent on|off" });

type SlashMatch = SlashCommand & { agent?: boolean };

/**
 * The commands a line starting with / could mean, Orbit's first, then the agent's. While the line is one word, any
 * that start with it. With more words, only the agent command it names exactly. Anything else is a message.
 */
export function slashMatches(text: string, commands: SlashCommand[] = [], cursor = text.length): SlashMatch[] {
  const mid = text.trimStart().startsWith("!") ? undefined : slashWord(text, cursor);
  if (mid) return commands.filter((c) => c.name.startsWith(mid.word)).map((c) => ({ ...c, agent: true }));
  if (!text.startsWith("/")) return [];
  const agent = commands.map((c) => ({ ...c, agent: true }));
  if (/\s/.test(text.trim())) { const named = agentCommand(text, agent); return named ? [named] : []; }
  const word = text.trim().slice(1);
  return [...SLASH_COMMANDS, ...agent].filter((c) => c.name.startsWith(word));
}

/**
 * The /word under or just before the cursor, when it isn't the line's first word: where it sits and what follows the /.
 * Orbit's commands only run as a whole line, so a word like this only completes the agent's.
 */
export function slashWord(text: string, cursor = text.length): { start: number; end: number; word: string } | undefined {
  if (text.trimStart().startsWith("!")) return undefined;
  const at = Math.min(Math.max(0, cursor), text.length);
  let start = at;
  while (start > 0 && !/\s/.test(text[start - 1]!)) start--;
  let end = at;
  while (end < text.length && !/\s/.test(text[end]!)) end++;
  if (start === 0 || text[start] !== "/") return undefined;
  return { start, end, word: text.slice(start + 1, end) };
}

/** The task commands a reply could mean: any that start with its one word, after a /. Any other reply is only text. */
export function taskMatches(text: string): TaskCommand[] {
  const word = /^\/(\S*)\s*$/.exec(text)?.[1];
  return word === undefined ? [] : TASK_COMMANDS.filter((c) => c.name.startsWith(word));
}

/** The match highlighted until you move: the one typed in full, or the first. */
const picked = (text: string, matches: SlashMatch[]) => Math.max(0, matches.findIndex((c) => "/" + c.name === text.trim()));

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

/**
 * Markdown styles drawn from the theme, so headings, code and emphasis follow your terminal's colours. The style is
 * native and Orbit owns it, so it's made again whenever the colours change (the palette arrives, or the terminal
 * switches light or dark). The old one is destroyed once the markdown has moved to the new one, the last with the app.
 */
function createMarkdownStyle() {
  const renderer = useRenderer();
  const made: SyntaxStyle[] = [];
  onCleanup(() => { for (const s of made.splice(0)) s.destroy(); });
  return createMemo(() => {
    const old = made.splice(0);
    if (old.length) renderer.requestAnimationFrame(() => { for (const o of old) o.destroy(); });
    const s = SyntaxStyle.fromStyles({
    default: { fg: colour.text },
    "markup.heading": { fg: stageColour.plan, bold: true },
    // The markdown grammar tags a heading with its level, and the style doesn't fall back to "markup.heading".
    ...Object.fromEntries([1, 2, 3, 4, 5, 6].map((n) => ["markup.heading." + n, { fg: stageColour.plan, bold: true }])),
    "markup.strong": { fg: colour.text, bold: true },
    "markup.italic": { fg: colour.text, italic: true },
    "markup.raw": { fg: stageColour.build },
    "markup.list": { fg: colour.dim },
    "markup.quote": { fg: colour.dim, italic: true },
    "markup.link": { fg: stageColour.spec, underline: true },
    "markup.link.url": { fg: colour.dim, underline: true },
    "markup.strikethrough": { fg: colour.dim, strikethrough: true },
    conceal: { fg: colour.dim },
  }, renderer.nativeScene); made.push(s); return s; });
}

const diffFg = (line: string) => { const k = diffKind(line); return k === "add" ? stageColour.merge : k === "del" ? colour.blocked : colour.dim; };

/**
 * A code block's rows: dim, a diff's each in its line's colour, or in the syntax colours `ink` gives a row. It's one text
 * whichever it is, so when syntax colours arrive only the colours change.
 */
function CodeText(props: { rows: string[]; diff?: boolean; ink?: (row: string, i: number) => Ink[] | undefined; wrap: "word" | "char" }) {
  const inks = createMemo((): Ink[] => {
    const { rows, diff, ink } = props;
    if (!diff && !ink) return [{ text: rows.join("\n"), fg: colour.dim }];
    return rows.flatMap((r, i) => [...(i ? [{ text: "\n" }] : []), ...(ink?.(r, i) ?? [{ text: r, fg: diff ? diffFg(r) : colour.dim }])]);
  });
  return (
    <text id="code-text" fg={colour.dim} wrapMode={props.wrap}>
      <For each={inks()}>{(k) => <span style={{ fg: k.fg }}>{k.text}</span>}</For>
    </text>
  );
}

/** Every code block a spec or walkthrough draws, by its box, so what `n` replaces can be measured. */
const codeBlocks = new WeakSet<Renderable>();

/**
 * A fenced code block: dim, behind a `│` gutter that runs down every row. Long lines wrap and copy unbroken. Past 8 lines
 * it shows 6 and counts the rest, unless it's `whole`, as a picked line of a spec's is. Two kinds never fold and wrap at
 * words: a `command` block, one you have to run, and a block with `wrap`, as a plan question's are, since you approve
 * what it shows.
 * With `syntax`, one that folds and names a language takes the walkthrough's syntax colours once they're ready.
 */
export function CodeBlock(props: { lines: string[]; width: number; marginTop?: number; hint?: boolean; lang?: string; /** Every line, with no fold. */ whole?: boolean; /** Every line, wrapped at words, with no syntax colours. */ wrap?: boolean; syntax?: boolean; /** More of it may still stream in, so it's not highlighted yet. */ growing?: boolean }) {
  const shown = createMemo(() => (props.whole ? { rows: props.lines.map(drawnCode), more: 0 } : codeRows(props.lines)));
  const rows = createMemo(() => {
    const { rows, more } = shown();
    return more ? [...rows, clip("… " + more + " more lines" + (props.hint ? ` · ${keyOf("openCode")} open` : ""), props.width - 2)] : rows;
  });
  const ink = createMemo(() => {
    const marks = props.syntax ? codeSyntax(props.lang, props.lines, props.growing) : undefined;
    if (!marks) return undefined;
    // The row that counts the rest isn't code.
    const code = shown().rows.length;
    return (row: string, i: number) => (i < code ? codeInks(row, marks[i] ?? [], false) : undefined);
  });
  if (props.wrap && props.lang !== "command") return (
    <box border={["left"]} borderColor={colour.dim} paddingLeft={1} marginTop={props.marginTop}>
      <CodeText rows={props.lines.map(drawnCode)} diff={props.lang === "diff"} wrap="word" />
    </box>
  );
  if (props.lang === "command") return (
    <box ref={(el: Renderable) => { if (rows().length) codeBlocks.add(el); }} border={["left"]} borderColor={colour.dim} paddingLeft={1} marginTop={props.marginTop}>
      <text fg={colour.dim} wrapMode="word">{props.lines.join("\n")}</text>
    </box>
  );
  // A border isn't copied, but a drag can't start on one until the box says so. The code is one text, since a copy skips
  // an empty one, which would lose the blank lines. It wraps at the last column, not at words, so mdRows can count it.
  return (
    <Show when={rows().length}>
      <box ref={(el: Renderable) => { codeBlocks.add(el); el.selectable = true; el.shouldStartSelection = () => true; }} border={["left"]} borderColor={colour.dim} paddingLeft={1} marginTop={props.marginTop}>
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
export function Md(props: { text: string; width: number; streaming?: boolean; marginTop?: number; hint?: number; wrap?: boolean; collapse?: string; syntax?: boolean; growing?: boolean }) {
  const style = useContext(MarkdownStyle);
  if (!style) throw new Error("Md needs the App's MarkdownStyle");
  const parts = createMemo(() => mdParts(props.text), undefined, { equals: (a, b) => JSON.stringify(a) === JSON.stringify(b) });
  return (
    <box flexDirection="column" marginTop={props.marginTop} flexShrink={0}>
      <Index each={parts().blocks}>
        {(b, i) => (
          <Show when={b().kind === "code" ? (b() as { lines: string[]; lang?: string }) : undefined} fallback={
            <markdown content={markLinks((b() as { text: string }).text)} syntaxStyle={style()} conceal streaming={props.streaming ?? false} fg={colour.text} marginTop={i ? 1 : 0} />
          }>
            {(c) => {
              const summary = () => (props.collapse === undefined ? undefined : collapsedSummary(c().lines, c().lang));
              return (
                <Show when={summary()} fallback={<CodeBlock lines={c().lines} width={props.width} marginTop={i ? 1 : 0} hint={props.hint === i} lang={c().lang} wrap={props.wrap} syntax={props.syntax} growing={props.growing && parts().open && i === parts().blocks.length - 1} />}>
                  {(line) => <text fg={colour.dim} wrapMode="none" marginTop={i ? 1 : 0}>{clip("│ " + line() + props.collapse, props.width)}</text>}
                </Show>
              );
            }}
          </Show>
        )}
      </Index>
    </box>
  );
}


/** Enter sends. Shift+Enter, Alt+Enter or Ctrl+J starts a new line. */
const inputKeys: KeyBinding[] = [
  { name: "return", action: "submit" },
  { name: "kpenter", action: "submit" },
  { name: "return", shift: true, action: "newline" },
  { name: "return", meta: true, action: "newline" },
  { name: "linefeed", action: "newline" },
  { name: "j", ctrl: true, action: "newline" },
];
/** The input's own keys, for the key list. */
const INPUT_HELP: [string, string][] = [["enter", "send"], ["shift+enter", "new line"], ["!", "run a shell command"]];
/** The message box grows with what you type, up to this many lines. */
const MAX_INPUT_LINES = 6;
/** How far one j or k scrolls the chat, with its input left. */
const CHAT_STEP = 3;
/** A text paste over this many lines goes in as [Pasted Text #N]. */
const PASTE_LINES = 10;
const pastePlaceholder = (n: number) => `[Pasted Text #${n}]`;
const PASTE_PLACEHOLDERS = /\[Pasted Text #([1-9]\d*)\]/g;

/** Under these the screen only says to make the terminal bigger. */
export const MIN_COLUMNS = 60;
export const MIN_ROWS = 16;

/** The most lines of your queued messages that show above the input. Past them, one more line counts the rest. */
const QUEUED_LINES = 3;
/** Your queued messages as they're drawn: the last lines at this width, and how many are hidden above them. */
export function queuedView(texts: string[], width: number): { lines: string[]; hidden: number } {
  const lines = texts.join("\n\n").split("\n").flatMap((l) => Bun.wrapAnsi(l.replace(/\t/g, "  "), Math.max(1, width), { hard: true, trim: false }).split("\n").map((x) => x.trimEnd()));
  return { lines: lines.slice(-QUEUED_LINES), hidden: Math.max(0, lines.length - QUEUED_LINES) };
}

const spinnerFrames = ["⠋", "⠙", "⠹", "⠸", "⠼", "⠴", "⠦", "⠧", "⠇", "⠏"];

function Spinner(props: { label: string; marginTop?: number }) {
  const [i, setI] = createSignal(0);
  const timer = setInterval(() => setI((n) => (n + 1) % spinnerFrames.length), 80);
  onCleanup(() => clearInterval(timer));
  return <text fg={stageColour.plan} marginTop={props.marginTop ?? 1}>{spinnerFrames[i()] + " "}<span style={{ fg: colour.dim }}>{props.label}</span></text>;
}

/** Blends between colours: t from 0 to 1 runs from the first to the last. */
export function blend(colours: string[], t: number): string {
  const rgb = (h: string) => [1, 3, 5].map((i) => parseInt(h.slice(i, i + 2), 16));
  const at = Math.min(colours.length - 1.0001, Math.max(0, t * (colours.length - 1)));
  const i = Math.floor(at), f = at - i;
  const a = rgb(colours[i]!), b = rgb(colours[i + 1]!);
  return "#" + a.map((v, k) => Math.round(v + (b[k]! - v) * f).toString(16).padStart(2, "0")).join("");
}

/** A glyph's cells, with the font's shadow cells marked. Glyphs carry <c1> for the letter and <c2> for its shadow. */
type Cell = { ch: string; shadow: boolean };

/** The rows of a word in an ASCII font as cells, so the logo can colour each one. */
export function logoRows(word: string, font: "tiny" | "block"): Cell[][] {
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
                {(c, x) => <span style={{ fg: blend(rainbow, (x() + 2 * y()) / reach()) }}>{c.shadow ? " " : c.ch}</span>}
              </For>
            </text>
          )}
        </For>
      </box>
      <text fg={colour.dim} marginTop={1}>Plan with the orchestrator. Orbit builds, reviews and opens the PRs.</text>
      <Show when={props.setupHint}><text fg={colour.dim}>/setup plans this repo's config with you.</text></Show>
    </box>
  );
}

/** Tokens, short: 950, 45k, 1.2M, 1.2B, 1.2T. One function, shared with the dock. */
export { shortTokens };

/**
 * What sits on the input's rule: the orchestrator's adapter and model, the tokens in its context now, with how full that
 * context is in brackets: `claude (opus) · 45k tokens (38%)`. When the rule is short, the adapter and model go first,
 * then the percentage. Tokens stay.
 */
export function ruleStatus(room: number, tokens: number, agent = "", context?: number): string {
  const parts = (withAgent: boolean, withContext: boolean) =>
    [withAgent ? agent : "", shortTokens(tokens) + " tokens" + (withContext && context !== undefined ? ` (${context}%)` : "")].filter(Boolean).join(" · ");
  const fits = [parts(true, true), parts(false, true), parts(false, false)].find((p) => p.length + 2 <= room);
  return fits ?? parts(false, false);
}

/** Orbit's and the orchestrator's background steps: tool calls, notices and records of your answers. */
const background = (k: string) => k === "tool" || k === "fold" || k === "earlier" || k === "notice" || k === "record" || k === "shell";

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
    if (item.kind !== "tool") { out.push({ kind: item.kind, at }); return; }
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
    if (fold) { fold.folded!++; return; }
    const first: ChatEntry = { kind: "tool", at, folded: 1, turn: item.turn };
    folds.set(item.turn, first);
    out.push(first);
  });
  return out;
}

/** Who says a chat item: you (your messages and ! commands), the orchestrator (its words and tool calls) or Orbit (its notices, warnings and the records of your answers). */
export type Speaker = "you" | "orchestrator" | "orbit";
const speakerOf = (kind: string): Speaker => (kind === "you" || kind === "shell" ? "you" : kind === "orchestrator" || kind === "question" || kind === "tool" ? "orchestrator" : "orbit");
const speakerName: Record<Speaker, string> = { you: "YOU", orchestrator: "ORCHESTRATOR", orbit: "ORBIT" };
const speakerColour = (who: Speaker) => (who === "you" ? stageColour.spec : who === "orchestrator" ? stageColour.review : colour.dim);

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

const sameEntry = (a: ChatEntry, b: ChatEntry) => a.kind === b.kind && a.at === b.at && a.folded === b.folded && a.turn === b.turn && a.earlier === b.earlier;

/**
 * The new sections, where each one that matches the old at the same place is the old object, and so is each entry. A
 * list that reads these (an `Index`) then redraws only what changed. Returns `prev` itself when nothing did.
 */
export function reuseSections(prev: ChatSection[], next: ChatSection[]): ChatSection[] {
  let same = prev.length === next.length;
  const out = next.map((sec, i) => {
    const old = prev[i];
    if (!old || old.who !== sec.who) { same = false; return sec; }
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

/** The plan question on one line: its words up to its first code block, without its options or Markdown's marks. */
function planLine(text: string): string {
  const words = (askedOf(text)?.body ?? text).split(/^\s*```/m)[0]!.replace(/\*\*|`/g, "").replace(/\s+/g, " ").trim();
  return words || "Plan question";
}

/** The orchestrator's question about the plan, on a rail. While it waits on you the rail and its icon are the Needs you colour. */
function PlanQuestionBlock(props: { text: string; open: boolean; width: number; marginTop: number; pick?: PickView; /** openCode opens this question's long blocks, so their lines name it. */ hint: boolean }) {
  // While it waits, its options are the picker's rows. Answered, it's its whole text.
  const asked = () => (props.open ? askedOf(props.text) : undefined);
  const collapse = () => (props.hint ? ` · ${keyOf("openCode")} open` : "");
  return (
    <box id={props.open ? PLAN_QUESTION_ID : undefined} flexDirection="column" marginTop={props.marginTop} border={["left"]} borderColor={props.open ? colour.needsYou : colour.faint} paddingLeft={1}>
      <text fg={props.open ? colour.needsYou : colour.dim} attributes={TextAttributes.BOLD} wrapMode="none">{props.open ? icons.needsYou + " Plan question" : "Plan question"}</text>
      <Show when={asked()} fallback={<Md text={props.text} width={props.width - 2} wrap collapse={collapse()} />}>
        {(a) => (
          <>
            <Show when={a().body}><Md text={a().body} width={props.width - 2} wrap collapse={collapse()} /></Show>
            <QuestionPicker asked={a()} view={props.pick ?? { at: startRow(a()), own: "", live: false }} width={props.width - 2} dismiss />
          </>
        )}
      </Show>
    </box>
  );
}

/** Your words in a section: plain wrapped text as you typed it, no band, with fenced code as a code block. The chat and a thread draw them the same. */
export function YouLine(props: { text: string; width: number; marginTop: number; id?: string; hint?: number }) {
  const blocks = createMemo(() => typedBlocks(props.text));
  return (
    <box flexDirection="column" marginTop={props.marginTop} flexShrink={0}>
      <Index each={blocks()}>
        {(b, i) => (
          <Show when={b().kind === "code" ? (b() as { lines: string[]; lang?: string }) : undefined} fallback={
            <text id={props.id && props.id + "-" + i} fg={colour.text} marginTop={i ? 1 : 0}>{(b() as { text: string }).text}</text>
          }>
            {(c) => <CodeBlock lines={c().lines} width={props.width} marginTop={i ? 1 : 0} hint={props.hint === i} lang={c().lang} syntax />}
          </Show>
        )}
      </Index>
    </box>
  );
}

/** An agent's words in a section, as Markdown. The chat and a thread draw them the same. growing: more words may still join them. */
export function AgentLine(props: { text: string; width: number; marginTop: number; streaming?: boolean; growing?: boolean; hint?: number }) {
  return <Md text={props.text} width={props.width} marginTop={props.marginTop} streaming={props.streaming} hint={props.hint} syntax growing={props.growing} />;
}

/** One thing said in a chat section. */
function ChatLine(props: { entry: ChatEntry; prev?: ChatEntry; model: Model; tools: (turn: number | undefined) => ToolRef[]; width: number; pick?: PickView; hint?: number; questionHint?: boolean }) {
  const s = props.model.state;
  const item = () => s.items[props.entry.at]!;
  const open = () => s.busy && props.entry.at === props.model.openReply();
  const gap = () => (props.prev && !(lineKind(props.prev.kind) && lineKind(props.entry.kind)) ? 1 : 0);
  return (
    <Switch>
      <Match when={props.entry.folded || props.entry.earlier}>
        <box marginTop={gap()}>
          <ActivityLine item={props.entry.folded ? { kind: "fold", tools: props.tools(props.entry.turn) } : { kind: "earlier", n: props.entry.earlier! }} width={props.width} />
        </box>
      </Match>
      <Match when={item().kind === "you" && (item() as { text: string })}>
        {(it) => <YouLine id={"said-" + props.entry.at} text={it().text} width={props.width} marginTop={gap()} hint={props.hint} />}
      </Match>
      <Match when={item().kind === "shell" && (item() as Extract<ChatItem, { kind: "shell" }>)}>
        {(it) => (
          <box flexDirection="column" marginTop={gap()}>
            <text fg={colour.needsYou}>{"! " + it().command}</text>
            <Show when={it().output}><text fg={colour.dim} paddingLeft={2}>{shellTail(it().output)}</text></Show>
          </box>
        )}
      </Match>
      <Match when={item().kind === "orchestrator" && (item() as { text: string })}>
        {(it) => <AgentLine text={it().text} width={props.width} marginTop={gap()} streaming={open()} growing={open()} hint={props.hint} />}
      </Match>
      <Match when={item().kind === "question" && (item() as Extract<ChatItem, { kind: "question" }>)}>
        {(it) => <PlanQuestionBlock text={it().text} open={s.plan?.id === it().id} width={props.width} marginTop={gap()} pick={props.pick} hint={!!props.questionHint} />}
      </Match>
      <Match when={item().kind === "warning" && (item() as { text: string })}>
        {(it) => <WarningLine text={it().text} tasks={s.tasks} marginTop={gap()} />}
      </Match>
      <Match when={true}>
        <box marginTop={gap()}><ActivityLine item={item()} width={oneLiner(item()) ? props.width : undefined} tasks={s.tasks} /></box>
      </Match>
    </Switch>
  );
}

/** The last lines of a command's output, which is all the chat shows. */
export const shellTail = (output: string, n = 20) => output.replace(/\n+$/, "").split("\n").slice(-n).join("\n");

/** A tab: its label on a band when it's the one you're on. A click switches to it. count, when there is one, shows after the needs-you icon. */
export function Tab(props: { label: string; active: boolean; count?: number; onClick: () => void }) {
  const bg = () => (props.active ? (colour.band ?? colour.faint) : undefined);
  return (
    <text fg={props.active ? colour.text : colour.dim} bg={bg()} attributes={props.active ? TextAttributes.BOLD : 0} wrapMode="none" onMouseDown={props.onClick}>
      {" " + props.label}
      <Show when={props.count}>{(n) => <span style={{ fg: colour.needsYou, bg: bg() }}>{" " + icons.needsYou + " " + n()}</span>}</Show>
      {" "}
    </text>
  );
}

// One timer turns every running tool line. It runs only while a row holds it.
const [toolTick, setToolTick] = createSignal(0);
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
    if (--toolHolds <= 0) { toolHolds = 0; clearInterval(toolTimer); toolTimer = undefined; }
  };
}
/** Whether the shared tool-line tick is running. For tests. */
export const toolTickRunning = () => toolTimer !== undefined;

/** One tool call, one line: time, status (a spinner while it runs), then the tool. */
function ToolLine(props: { item: ToolRef; width: number; task?: string }) {
  const l = () => toolLine(props.item, props.width, { task: props.task });
  // A running row reads the shared tick, so it subscribes, and a finished row doesn't.
  const mark = () => padIcon(l().state === "ok" ? icons.done : l().state === "fail" ? icons.dropped : spinnerFrames[toolTick()]!, widest("done", "dropped"));
  createEffect(() => { if (l().state === "run") { const stop = holdToolTick(); onCleanup(stop); } });
  return (
    <text fg={colour.dim} wrapMode="none">
      {l().time}
      <span style={{ fg: l().state === "ok" ? answerColour("yes") : l().state === "fail" ? colour.blocked : colour.dim }}>{mark()}</span>
      {" " + l().text}
    </text>
  );
}

/** A turn's folded tool calls, on one line. It holds the shared tick only while a call runs. */
function FoldLine(props: { tools: ToolRef[]; width: number; task?: string }) {
  const running = createMemo(() => props.tools.some((t) => toolState(t.status) === "run"));
  createEffect(() => { if (running()) { const stop = holdToolTick(); onCleanup(stop); } });
  const spans = () => foldSpans(props.tools, props.width, { task: props.task, spin: running() ? spinnerFrames[toolTick()] : undefined });
  return (
    <text fg={colour.dim} wrapMode="none">
      <For each={spans()}>{(s) => <span style={{ fg: s.tone === "fail" ? colour.blocked : s.tone === "ok" ? answerColour("yes") : colour.dim }}>{s.text}</span>}</For>
    </text>
  );
}

/** A running helper, on one dim line: the shared spinner, then helperText. */
function HelperLine(props: { helper: { title: string; at: number; step?: string }; width: number }) {
  onCleanup(holdToolTick());
  const line = () => {
    const mark = spinnerFrames[toolTick()]! + " ";
    return mark + helperText(props.helper.title, onStep(Date.now() - props.helper.at), props.helper.step, props.width - mark.length);
  };
  return <text fg={colour.dim} wrapMode="none" flexShrink={0}>{line()}</text>;
}

/** What opens a PR clicked in the chat. Without one, the browser does. */
const OpenUrl = createContext<(url: string) => void>();

/** A line of Orbit's, or the dock's PR row, with its PR links: only "#N" is underlined, and a click on it opens the PR. */
export function LinkedText(props: { parts: Part[]; lead?: { text: string; fg: string }; fg: string; wrapMode: "none" | "word"; marginTop?: number; flexGrow?: number; flexShrink?: number }) {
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
    <text ref={(r: TextRenderable) => (el = r)} fg={props.fg} wrapMode={props.wrapMode} marginTop={props.marginTop} flexGrow={props.flexGrow} flexShrink={props.flexShrink} onMouseDown={click}>
      <Show when={props.lead}>{(l) => <span style={{ fg: l().fg }}>{l().text}</span>}</Show>
      <For each={props.parts}>{(p) => <span style={{ fg: props.fg, underline: !!p.url }}>{p.text}</span>}</For>
    </text>
  );
}

/** A warning in the chat. */
function WarningLine(props: { text: string; tasks: Task[]; marginTop: number }) {
  return <LinkedText lead={{ text: "⚠ ", fg: colour.needsYou }} parts={namedLine(props.text, props.tasks)} fg={colour.needsYou} wrapMode="word" marginTop={props.marginTop} />;
}

/** A chat item that keeps to one line: a tool call, or a run of the same notice. A lone notice wraps like prose. */
const oneLiner = (x: ChatItem) => x.kind === "tool" || (x.kind === "notice" && (x.ids?.length ?? 0) > 1);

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
              <text flexShrink={0} wrapMode="none" fg={answerColour(it().answer)}>{mark()}</text>
              <LinkedText flexGrow={1} flexShrink={1} parts={partsAfter(mark(), it().text)} fg={colour.dim} wrapMode={wrap()} />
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
        {(it) => <text fg={colour.dim} wrapMode="none">{clip(earlierText((it() as { n: number }).n), props.width ?? 80)}</text>}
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
              <text flexShrink={0} wrapMode="none" fg={it().tone === "good" ? answerColour("yes") : it().tone === "bad" ? answerColour("no") : colour.dim}>{lead()}</text>
              <LinkedText flexGrow={1} flexShrink={1} parts={parts()} fg={colour.dim} wrapMode={wrap()} />
            </box>
          );
        }}
      </Match>
      <Match when={props.item.kind === "shell" && props.item}>
        {(it) => (
          <box flexDirection="column">
            <text fg={colour.needsYou}>{"! " + it().command}</text>
            <Show when={it().output}><text fg={colour.dim}>{shellTail(it().output)}</text></Show>
          </box>
        )}
      </Match>
    </Switch>
  );
}

export type KeyGroupTitle = "Anywhere" | "Chat" | "Orbit";
/** A key binding. One with a desc shows in the key list, under its group. */
export type Bind = { key: string; cmd: () => void | false; desc?: string; group?: KeyGroupTitle };
/** A keymap layer: its bindings work while enabled says so. */
export type KeyLayer = { enabled: () => boolean; bindings: Bind[] };
/** A group in the key list. With `right` on any group, those are the right column and no group is cut in two. */
type HelpGroup = { title: string; keys: [string, string][]; right?: boolean };

/**
 * The Chat and Orbit key lists, built from the same bindings the keymap runs, so they can't drift from them. Bindings
 * that share a group and a desc share a row, like j/k. Only the groups in `titles` show, in that order, and a key and label that
 * an earlier group already shows is left out of a later one.
 */
export function keyList(layers: KeyLayer[], extra: Partial<Record<KeyGroupTitle, [string, string][]>> = {}, titles: KeyGroupTitle[] = ["Anywhere", "Chat", "Orbit"]): HelpGroup[] {
  const names: Record<string, string> = { return: "enter", escape: "esc", left: "←", right: "→", up: "↑", down: "↓" };
  const seen = new Set<string>();
  return titles.map((title) => {
    const rows = new Map<string, string[]>();
    for (const [k, desc] of extra[title] ?? []) rows.set(desc, [k]);
    for (const b of layers.flatMap((l) => l.bindings)) {
      if (b.group !== title || !b.desc) continue;
      const keys = rows.get(b.desc) ?? [];
      const shown = names[b.key] ?? keyText(b.key);
      if (!keys.includes(shown)) keys.push(shown);
      rows.set(b.desc, keys);
    }
    const out: [string, string][] = [];
    for (const [desc, keys] of rows) {
      const fresh = keys.filter((k) => !seen.has(k + "\0" + desc));
      for (const k of fresh) seen.add(k + "\0" + desc);
      // Short enough that it widens neither column: ctrl+u/d, and (shift+)tab for both ways round the tabs.
      if (fresh.length) out.push([joinKeys(fresh), desc]);
    }
    return { title, keys: out };
  });
}

/** A row of the Tasks key list: the actions whose keys it shows, or a fixed key as text, then its label. */
type TaskKeyRow = [ActionName[] | string, string];

/**
 * The Tasks key list, by what you're doing. The left column is what you do to a task, the right is getting around.
 * Each column is 18 lines with every row in, which is all that fits 24 rows (design-system.md, Key list).
 */
const TASK_KEYS: { title: string; right?: boolean; rows: TaskKeyRow[] }[] = [
  { title: "Answer", rows: [
    [["approve", "reject"], "approve or reject"],
    ["a, b, c…", "answer a question"],
    [["reply"], "reply"],
    [["commentOnLine"], "comment on a line"],
  ] },
  { title: "Open", rows: [
    [["openWalkthrough"], "walkthrough"],
    [["openCost"], "tokens and models"],
    [["openEditor"], "files in your editor"],
    [["openMarked"], "the marked item"],
  ] },
  { title: "Change", rows: [
    ["/", "commands, such as /model"],
    [["runChecksAgain"], "run checks again"],
    [["switchLifecycle"], "switch lifecycle"],
  ] },
  { title: "Move", right: true, rows: [
    [["nextTask", "previousTask"], "next or previous task"],
    [["halfPageUp", "halfPageDown"], "half a page"],
    [["pageUp", "pageDown"], "a page"],
    [["scrollToTop", "scrollToBottom"], "top or bottom"],
    [["openOrbit"], "Orbit"],
    ["esc", "back to the chat"],
  ] },
  { title: "Show or hide", right: true, rows: [
    [["toggleQuiet"], "quiet or full thread"],
    [["expandDock"], "full dock text"],
    [["toggleDone"], "done tasks"],
    [["toggleTaskList"], "task panel"],
    [["toggleTools"], "tool calls"],
  ] },
  { title: "Anywhere", right: true, rows: [
    [["nextTab", "previousTab"], "switch screen"],
    ["ctrl+c", "clear, or quit x2"],
  ] },
];

/** The Tasks key list with the keys in use. `s` is a key only in a repo with `lifecycles:`. */
function taskKeyList(lifecycles: boolean): HelpGroup[] {
  const shown = (names: ActionName[]) => {
    const own = names.map(keyOf);
    return own.every((k) => k.length === 1) ? own.join(" / ") : joinKeys(own);
  };
  return TASK_KEYS.map(({ title, right, rows }) => ({ title, right, keys: rows
    .filter(([key]) => lifecycles || !key.includes("switchLifecycle"))
    .map(([key, label]): [string, string] => [typeof key === "string" ? key : shown(key), label]) }));
}

const HELP_WIDTH = 84;
/** The keys column with the default keys: `cmd+up/down` and a space. */
const DEFAULT_PAD = 12;

type HelpLine = { kind: "head"; title: string } | { kind: "row"; key: string; label: string } | { kind: "gap" };

function HelpColumn(props: { lines: HelpLine[]; width: number; pad: number; clip?: boolean }) {
  return (
    <box flexDirection="column" width={props.width}>
      <For each={props.lines}>
        {(l) => l.kind === "head" ? <text fg={colour.text} attributes={TextAttributes.BOLD}>{l.title}</text>
          : l.kind === "gap" ? <text>{" "}</text>
          : <text fg={colour.dim} wrapMode={props.clip ? "none" : "word"}><span style={{ fg: colour.text, attributes: TextAttributes.BOLD }}>{" " + l.key.padEnd(props.pad)}</span>{l.label}</text>}
      </For>
    </box>
  );
}

/** How the one-column key list fits: `visible` lines show when it's `tall`, the rest scroll. Two rows are kept for the above and below lines. */
export function helpFit(groups: HelpGroup[], width: number, height: number) {
  // The keys column is as wide as the longest key and a space, the same in both columns.
  const pad = Math.max(1, ...groups.flatMap((g) => g.keys.map(([k]) => k.length))) + 1;
  // Under 72 columns two columns don't fit the longest row, so it's one. So is a list with changed keys wider than the
  // defaults whose rows would wrap in two, since a wrapped row makes the box taller than it was counted. The Tasks list
  // has no row to spare, so it never wraps.
  const column = Math.floor((Math.min(HELP_WIDTH, width) - 4) / 2);
  const widest = Math.max(0, ...groups.flatMap((g) => g.keys.map(([, label]) => 1 + pad + label.length)));
  const oneColumn = width < 72 || ((pad > DEFAULT_PAD || groups.some((g) => g.right)) && widest > column);
  const total = groups.reduce((n, g) => n + 1 + g.keys.length, 0) + Math.max(0, groups.length - 1);
  const room = Math.max(3, height - 3 - 2 - 2);
  const tall = oneColumn && total > room;
  const visible = tall ? Math.max(1, room - 2) : total;
  return { pad, oneColumn, total, tall, visible, max: tall ? total - visible : 0 };
}

/**
 * The key list: this screen's groups in two columns. Tasks sets which groups go right, so each stays whole. The others
 * flow, split where the columns come out most even, and a group can run over into the next column. Either way the box
 * fits 24 rows (design-system.md, Key list).
 */
function Help(props: { groups: HelpGroup[]; width: number; height: number; id: OverlayId; scroll: number }) {
  const lines = (): HelpLine[] => props.groups.flatMap((g, i): HelpLine[] => [
    ...(i ? [{ kind: "gap" } as const] : []), { kind: "head", title: g.title },
    ...g.keys.map(([key, label]): HelpLine => ({ kind: "row", key, label })),
  ]);
  const right = () => props.groups.findIndex((g) => g.right);
  const split = () => {
    const all = lines();
    // The gap before the first right group, which col2 drops.
    if (right() > 0) return props.groups.slice(0, right()).reduce((n, g) => n + 1 + g.keys.length, right() - 1);
    let best = 0, cost = Infinity;
    for (let i = 1; i < all.length; i++) {
      // A gap at the top of the second column is dropped, and a cut inside a group costs a little more.
      const first = all.slice(0, i).length, second = all.slice(i).filter((l, j) => j || l.kind !== "gap").length;
      const c = Math.max(first, second) + (all[i]!.kind === "row" ? 0.5 : 0);
      if (c < cost) { cost = c; best = i; }
    }
    return best;
  };
  const boxWidth = () => Math.min(HELP_WIDTH, props.width);
  const colWidth = () => Math.floor((boxWidth() - 4) / 2);
  // The box ends above the last row: top 3, two borders, the gap and the footer leave the rest for lines. A list
  // that's taller than that scrolls, with dim lines saying how many lines are above and below.
  const fit = () => helpFit(props.groups, props.width, props.height);
  const tall = () => fit().tall;
  const oneColumn = () => fit().oneColumn;
  const pad = () => fit().pad;
  const top = () => Math.min(Math.max(0, props.scroll), fit().max);
  const below = () => fit().total - top() - fit().visible;
  const col2 = () => { const rest = oneColumn() ? [] : lines().slice(split()); return rest[0]?.kind === "gap" ? rest.slice(1) : rest; };
  return (
    <box id={overlayId(props.id)} position="absolute" top={3} left={Math.max(0, Math.floor((props.width - HELP_WIDTH) / 2))} width={boxWidth()}
      border borderColor={colour.faint} backgroundColor={colour.background} title=" keys " paddingLeft={1} paddingRight={1} flexDirection="column" zIndex={10}>
      <Show when={tall()}><text fg={colour.dim} wrapMode="none">{top() ? `↑ ${top()} more line${top() === 1 ? "" : "s"}` : " "}</text></Show>
      <box flexDirection="row">
        <HelpColumn lines={oneColumn() ? lines().slice(top(), tall() ? top() + fit().visible : undefined) : lines().slice(0, split())} width={oneColumn() ? boxWidth() - 4 : colWidth()} pad={pad()} clip={oneColumn()} />
        <Show when={!oneColumn()}><HelpColumn lines={col2()} width={colWidth()} pad={pad()} /></Show>
      </box>
      <Show when={tall()}><text fg={colour.dim} wrapMode="none">{below() > 0 ? `↓ ${below()} more line${below() === 1 ? "" : "s"}` : " "}</text></Show>
      {/* The Tasks columns need the footer's blank line to fit 24 rows. */}
      <text fg={colour.faint} marginTop={right() > 0 && !oneColumn() ? 0 : 1}>any key closes this</text>
    </box>
  );
}

/** A fenced block that folds: past 8 lines, with the trailing blank lines left off as the fold counts them. */
const foldedLines = foldedCode;

/** How the code view fits: the box ends above the last row. Heading and footer stay, and a block taller than the rest scrolls between two dim lines. */
export function codeFit(total: number, height: number) {
  const room = Math.max(1, height - 3 - 2 - 2);
  const tall = total > room;
  const visible = tall ? Math.max(1, room - 2) : total;
  return { tall, visible, max: Math.max(0, total - visible) };
}

/** What the code view shows: a folded block of the Chat, or a plan question's collapsed blocks. */
type CodeShown = { lines: string[]; lang?: string; growing?: boolean } | { blocks: CollapsedBlock[] };

/** The code view's text width. */
const codeInner = (width: number) => Math.min(HELP_WIDTH, width) - 4;

/** A row of the code view. marks: its syntax, once that's ready. */
type CodeViewRow = ViewRow & { marks?: Mark[] };

/** The view's rows. A long line wraps, so all of it can be read. */
function viewRows(shown: CodeShown, width: number): CodeViewRow[] {
  if ("blocks" in shown) return blockRows(shown.blocks, codeInner(width));
  const syntax = codeSyntax(shown.lang, shown.lines, shown.growing);
  return shown.lines.flatMap((l, i) => {
    const code = drawnCode(l);
    const diff = shown.lang === "diff" ? diffKind(code) : "ctx";
    const kind = diff === "add" || diff === "del" ? diff : "code";
    // The pieces join back to the line, so each one's marks start where the one before it ended.
    let from = 0;
    return Bun.wrapAnsi(code, Math.max(1, codeInner(width)), { hard: true, trim: false }).split("\n").map((piece): CodeViewRow => {
      const start = from, end = (from += piece.length);
      const marks = syntax?.[i]?.filter(([a, b]) => b > start && a < end).map(([a, b, group]): Mark => [Math.max(0, a - start), b - start, group]);
      return { text: piece || " ", kind, marks };
    });
  });
}

const rowFg = (kind: ViewRow["kind"]) => (kind === "title" ? colour.text : kind === "add" ? stageColour.merge : kind === "del" ? colour.blocked : colour.dim);

/** A folded or collapsed block, in full. c copies it, esc closes it, and a tall one scrolls. */
function CodeView(props: { rows: CodeViewRow[]; heading: string; width: number; height: number; scroll: number }) {
  const fit = () => codeFit(props.rows.length, props.height);
  const top = () => Math.min(Math.max(0, props.scroll), fit().max);
  const below = () => props.rows.length - top() - fit().visible;
  const shown = () => props.rows.slice(top(), top() + fit().visible);
  const inks = createMemo(() => shown().flatMap((r, i): (Ink & { attributes?: number })[] => [
    ...(i ? [{ text: "\n" }] : []),
    ...(r.marks ? codeInks(r.text, r.marks, false) : [{ text: r.text, fg: rowFg(r.kind), attributes: r.kind === "title" ? TextAttributes.BOLD : 0 }]),
  ]));
  const boxWidth = () => Math.min(HELP_WIDTH, props.width);
  const inner = () => codeInner(props.width);
  const more = (n: number) => `${n} more line${n === 1 ? "" : "s"}`;
  return (
    <box id={overlayId("code")} position="absolute" top={3} left={Math.max(0, Math.floor((props.width - boxWidth()) / 2))} width={boxWidth()}
      border borderColor={colour.faint} backgroundColor={colour.background} title=" code " paddingLeft={1} paddingRight={1} flexDirection="column" zIndex={10}>
      <text fg={colour.text} attributes={TextAttributes.BOLD} wrapMode="none">{clip(props.heading, inner())}</text>
      <Show when={fit().tall}><text fg={colour.dim} wrapMode="none">{top() ? `↑ ${more(top())}` : " "}</text></Show>
      <text fg={colour.dim} wrapMode="none">
        <For each={inks()}>{(k) => <span style={{ fg: k.fg, attributes: k.attributes ?? 0 }}>{k.text}</span>}</For>
      </text>
      <Show when={fit().tall}><text fg={colour.dim} wrapMode="none">{below() > 0 ? `↓ ${more(below())}` : " "}</text></Show>
      <text fg={colour.faint} wrapMode="none">{clip(fit().tall ? "c copy · ↑/↓ scroll · esc close" : "c copy · esc close", inner())}</text>
    </box>
  );
}

export function Item(props: { item: ChatItem; model: Model; last: boolean; width: number }) {
  return (
    <Switch>
      <Match when={props.item.kind === "orchestrator" && props.item}>
        {(it) => <Md text={it().text} width={props.width} marginTop={1} streaming={props.last && props.model.state.busy} />}
      </Match>
      <Match when={props.item.kind === "warning" && props.item}>
        {(it) => <WarningLine text={it().text} tasks={props.model.state.tasks} marginTop={1} />}
      </Match>
      <Match when={props.item.kind === "notice" && props.item}>
        {(it) => <text fg={colour.dim} marginTop={1}>{it().text}</text>}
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

export function App(props: AppProps) {
  const m = props.model;
  const s = m.state;
  // Worked out once per change: the rail reads it for every row, so reading the model's on each made a thread switch
  // cost the square of the task count. The model can't hold the memo: without the TUI, Solid's server build never updates one.
  const groups = createMemo(() => m.taskGroups());
  const dims = useTerminalDimensions();
  let input: TextareaRenderable | undefined;
  const [inputLines, setInputLines] = createSignal(1);
  /** The line starts with !, so it's a shell command and the rule says so. */
  const [bang, setBang] = createSignal(false);
  /** The input's text, for the slash commands it could mean, shown above it. */
  const [line, setLine] = createSignal("");
  const prompts = props.prompts ?? memoryPrompts();
  /** The past prompt up or down put in the input, and the draft it replaced. Any edit makes it the draft. */
  const [recalled, setRecalled] = createSignal<{ at: number; text: string; draft: { text: string; pasted: Map<number, Image>; longPastes: string[] } }>();
  // A memo, so a new list from the agent shows while you're typing. A recalled / command doesn't open the list, so
  // up and down carry on through past prompts.
  const [cursor, setCursor] = createSignal(0);
  /** esc closed the / list. Any edit opens it again. */
  const [dismissed, setDismissed] = createSignal(false);
  /** The task whose thread you're writing a reply in. Not while you write a line comment's note, where / is plain text. */
  const replyingTo = () => (s.screen === "tasks" && s.replying && !s.comment ? openedTask() : undefined);
  /** The task commands a reply could mean, less any that can't run on the open task now. */
  const runnable = (text: string) => taskMatches(text).filter((c) => taskCommands[c.name].can());
  const slash = createMemo((): SlashMatch[] => {
    if (dismissed() || !line()) return [];
    if (s.screen !== "tasks") return recalled() ? [] : slashMatches(line(), s.commands, cursor());
    return replyingTo() ? runnable(line()) : [];
  });
  /** How far up / down have moved the highlight. Any edit puts it back. */
  const [moved, setMoved] = createSignal(0);
  /** The highlighted row of the / list, which tab completes and Enter runs. It wraps at both ends. */
  const highlighted = () => {
    const n = slash().length;
    return n ? (((picked(line(), slash()) + moved()) % n) + n) % n : 0;
  };
  // Images pasted into the message in hand, by the N in their [Image N] placeholder. Cleared when the message is sent or the input empties.
  let pasted = new Map<number, Image>();
  // Counts drafts, so a clipboard read that finishes after the message was sent, cleared or moved to another thread is dropped.
  let draft = 0;
  // Text pastes over PASTE_LINES lines, by the N in their [Pasted Text #N] placeholder. Cleared like the images.
  // A number whose placeholder is only words in the message stands for itself, so it's sent as it reads, after a reload too.
  let longPastes: string[] = [];
  const clearInput = () => { draft++; setRecalled(undefined); input?.setText(""); pasted = new Map(); longPastes = []; props.onDraftChange?.(); };
  /** The text pastes whose placeholders are still in the text, put back. A number with no paste stays as typed. */
  const pastesIn = (text: string) => text.replace(PASTE_PLACEHOLDERS, (all, n) => longPastes[Number(n) - 1] ?? all);
  /** Keeps a long paste and returns its placeholder, with a number that `around` doesn't already mention. */
  const keepPaste = (text: string, around: string) => {
    while (around.includes(pastePlaceholder(longPastes.length + 1))) longPastes.push(pastePlaceholder(longPastes.length + 1));
    return pastePlaceholder(longPastes.push(text));
  };
  /**
   * The same long text pasted again right after its placeholder: selects the placeholder, so the paste replaces it with
   * the text. False when it's any other paste.
   */
  const selectPasted = (text: string) => {
    if (!input || input.hasSelection()) return false;
    let end = input.cursorOffset;
    const own = /\[Pasted Text #([1-9]\d*)\]$/.exec(input.getTextRange(Math.max(0, end - 40), end));
    if (!own || longPastes[Number(own[1]) - 1] !== text) return false;
    const start = end - own[0].length;
    // The text may hold words like [Pasted Text #2]. They must stay words, so a real #2 beside it takes a new number first.
    // Last to first, so the places still to come don't move.
    const words = new Set([...text.matchAll(PASTE_PLACEHOLDERS)].map(([, n]) => Number(n)));
    const before = input.plainText;
    const renamed = new Map<number, string>();
    for (const found of [...before.matchAll(PASTE_PLACEHOLDERS)].reverse()) {
      const n = Number(found[1]);
      const held = longPastes[n - 1];
      const at = input.editBuffer.stringIndexToCellOffset(found.index);
      if (at === start || !words.has(n) || held === undefined || held === found[0]) continue;
      const name = renamed.get(n) ?? keepPaste(held, before + text);
      renamed.set(n, name);
      input.setSelection(at, at + found[0].length);
      input.insertText(name);
      if (at < start) end += name.length - found[0].length;
    }
    for (const n of words) if (n <= longPastes.length) longPastes[n - 1] = pastePlaceholder(n);
    input.setSelection(end - own[0].length, end);
    return true;
  };
  /** The images whose placeholders are still in the text, in the order they appear. The numbers stay as the user saw them. A deleted placeholder drops its image. */
  const imagesIn = (text: string) => {
    const used = new Set<number>();
    const images: Image[] = [];
    for (const [, n] of text.matchAll(/\[Image (\d+)\]/g)) {
      const image = pasted.get(Number(n));
      if (image && !used.has(Number(n))) { used.add(Number(n)); images.push(image); }
    }
    return { text, images };
  };
  /** A paste, or ctrl+v (no text): an image from the file it names or the clipboard goes in as [Image N]. Otherwise the text goes in as typed. */
  const pasteInto = async (text: string) => {
    const mine = draft;
    const at = input?.cursorOffset ?? 0;
    /** Puts it where the cursor was when you pasted, and leaves a cursor you've since moved with the text it was beside. */
    const insert = (s: string) => {
      const now = input!.cursorOffset;
      input!.cursorOffset = at;
      input!.insertText(s);
      if (now !== at) input!.cursorOffset = now > at ? now + s.length : now;
    };
    const image = await (props.pasteImage ?? pastedImage)(text).catch(() => undefined);
    if (!input || input.isDestroyed || mine !== draft) return;
    if (!image) { if (text) insert(text); return; }
    const n = m.nextImage();
    pasted.set(n, image);
    log("tui", "paste_image", { n, mimeType: image.mimeType, bytes: image.data.length });
    insert(`[Image ${n}]`);
  };
  const onPaste = (e: { bytes: Uint8Array; preventDefault(): void }) => {
    const text = new TextDecoder().decode(e.bytes);
    // A long text goes in as a placeholder. The agent gets the whole text when the message is sent.
    const lines = text.replace(/\r\n?/g, "\n").replace(/\n+$/, "").split("\n").length;
    if (lines > PASTE_LINES) {
      // Pasted again, the text takes its placeholder's place as an ordinary paste.
      const expanded = selectPasted(text);
      log("tui", "paste_text", { lines, chars: text.length, ...(expanded ? { expanded } : {}) });
      if (expanded) return;
      e.preventDefault();
      input?.insertText(keepPaste(text, input.plainText));
      return;
    }
    // Text that isn't an image's path pastes as usual.
    if (!mayBeImage(text)) return;
    e.preventDefault();
    void pasteInto(text);
  };
  /** What was in the input before a comment's note took it, put back after. */
  let beside: { text: string; pasted: Map<number, Image>; longPastes: string[] } | undefined;
  // A memo, as this must run only when you start or stop typing a note, and not on every change to the comment.
  const typingNote = createMemo(() => !!s.comment?.typing);
  createEffect(on(typingNote, (typing) => {
    if (!input) return;
    if (typing) beside = { text: input.plainText, pasted, longPastes };
    const kept = typing ? undefined : beside;
    if (!typing) beside = undefined;
    clearInput();
    if (kept) { input.setText(kept.text); pasted = kept.pasted; longPastes = kept.longPastes; input.gotoBufferEnd(); }
    measureInput();
  }, { defer: true }));
  const send = () => {
    // A /word mid-line completes to the highlighted agent command first, in the input's own text, where the cursor offset
    // is right. The line then goes as a message. A ! shell line is left alone, and so is a word whose list esc closed.
    let raw = input?.plainText ?? "";
    const mid = talking() && !/^\s*\/(mcp\s|restart\s+cancel\s*$)/.test(raw) ? slashWord(raw, input?.cursorOffset) : undefined;
    const pick = mid && !dismissed() ? slashMatches(raw, s.commands, input?.cursorOffset)[slash().length ? highlighted() : 0] : undefined;
    if (mid && pick) raw = raw.slice(0, mid.start) + "/" + pick.name + raw.slice(mid.end);
    const typed = raw.trim();
    if (!typed) return;
    if (replyingTo() && runTyped(raw)) return;
    // As typed, placeholders and all. A ! on its own sends nothing.
    if (talking() && typed !== "!") prompts.add(typed);
    const { text: shown, images } = imagesIn(typed);
    const text = pastesIn(shown);
    // /mcp is the one command of Orbit's that takes arguments. Its line is never a message.
    const mcpArgs = talking() ? /^\/mcp\s+([\s\S]*)$/.exec(text)?.[1] : undefined;
    // /restart cancel is the other: it ends a restart that waits.
    const restartCancel = talking() && /^\/restart\s+cancel$/.test(text);
    // Read from the line's start, so a /word further along never runs in place of the message. With the list closed by
    // esc, only a command typed in full runs.
    const whole = talking() && mcpArgs === undefined && !restartCancel && !mid ? slashMatches(text, s.commands, 0) : [];
    const matches = dismissed() ? whole.filter((c) => agentCommand(text, [c])) : whole;
    const cmd = mcpArgs !== undefined ? { name: "mcp", desc: "", agent: false } : restartCancel ? { name: "restart", desc: "", agent: false } : matches[slash().length ? highlighted() : picked(text, matches)];
    if (cmd?.agent) {
      // The line as typed, or the whole name when you typed only the start of it.
      const sent = agentCommand(text, [cmd]) ? text : "/" + cmd.name;
      log("tui", "send", { text: sent, command: cmd.name, ...(images.length ? { images: images.length } : {}) });
      props.onSubmit(sent, images.length ? images : undefined);
      clearInput();
      setInputLines(1);
      setLine("");
      return;
    }
    if (cmd) {
      clearInput();
      setInputLines(1);
      setLine("");
      log("tui", "slash", { name: cmd.name });
      if (cmd.name === "keys") setHelp(true);
      else if (mcpArgs !== undefined) props.onCommand?.(cmd.name, mcpArgs);
      else if (restartCancel) props.onCommand?.(cmd.name, "cancel");
      else props.onCommand?.(cmd.name);
      return;
    }
    if (talking() && text.startsWith("!")) {
      const command = text.slice(1).trim();
      if (!command) return;
      clearInput();
      setInputLines(1);
      setBang(false);
      log("tui", "shell", { command });
      void (props.onShell ?? runShell)(command).then((r) => { log("tui", "shell_result", { command, code: r.code, tail: shellTail(r.output) }); m.shell(command, r.output, r.code); });
      return;
    }
    const about = s.comment?.typing;
    if (s.screen === "tasks" && about) {
      const id = s.thread;
      if (!id) return;
      const sent = commentText(about, text);
      clearInput();
      setInputLines(1);
      // The walkthrough closes first, so the thread is there to scroll to its end.
      m.closeComment();
      sendReply(id, sent, images.length ? images : undefined);
      threadScroll?.afterLayout(() => threadScroll?.scrollTo(Infinity));
      return;
    }
    if (s.screen === "tasks") {
      // A reply goes to the spec agent or the orchestrator. The view stays on the thread.
      const id = s.thread;
      if (!id) return;
      sendReply(id, text, images.length ? images : undefined);
    } else { log("tui", "send", { text, ...(images.length ? { images: images.length } : {}) }); props.onSubmit(text, images.length ? images : undefined); }
    clearInput();
    setInputLines(1);
  };
  /** Runs the task command a reply is, or says it can't run now. False when the reply is only text. */
  const runTyped = (raw: string) => {
    // Only the open list completes a name. Without it, a command is its whole name.
    const listed = dismissed() ? [] : runnable(raw);
    const cmd = listed.length ? listed[slash().length ? highlighted() : picked(raw, listed)] : TASK_COMMANDS.find((c) => "/" + c.name === raw.trim());
    if (!cmd) return false;
    const id = s.thread!;
    if (!taskCommands[cmd.name].can()) { m.setHint(`/${cmd.name} can't run on ${id} now`); return true; }
    clearInput();
    setInputLines(1);
    setLine("");
    // Starting the reply closed any open view, so a command that toggles one opens it.
    m.setReplying(false);
    log("tui", "slash", { name: cmd.name }, id);
    taskCommands[cmd.name].run();
    return true;
  };
  // Wrapped lines count too, so a long line grows the box instead of scrolling out of sight.
  // The wrapped count is known only after layout, so measure again once the frame has drawn.
  const lines = () => Math.max(1, input?.editorView.getTotalVirtualLineCount() ?? 1);
  let threadScroll: ScrollBoxRenderable | undefined;
  let walkScroll: ScrollBoxRenderable | undefined;
  /** The scrollbox the keys move: the walkthrough when it's open, else the thread. */
  const scroller = () => (s.walkOpen ? walkScroll : threadScroll);
  /** An input you emptied is a new draft. */
  const onEdit = () => {
    if (!input?.plainText) { pasted = new Map(); longPastes = []; draft++; }
    if (input?.plainText !== recalled()?.text) setRecalled(undefined);
    props.onDraftChange?.();
    setMoved(0);
    setDismissed(false);
    measureInput();
  };
  const measureInput = () => {
    setBang(talking() && !!input?.plainText.startsWith("!"));
    setLine(input?.plainText ?? "");
    setCursor(input?.cursorOffset ?? 0);
    setInputLines(lines());
    renderer.requestAnimationFrame(() => setInputLines(lines()));
  };
  /**
   * Up (-1) or down (1) through past prompts, from the input's first or last line. False leaves the key to the input,
   * to move its cursor.
   */
  const recall = (dir: 1 | -1) => {
    if (!input) return false;
    // The row on screen, so a wrapped line counts as several.
    const row = input.scrollY + input.visualCursor.visualRow;
    if (row !== (dir === -1 ? 0 : lines() - 1)) return false;
    const was = recalled()?.text === input.plainText ? recalled() : undefined;
    const all = prompts.all();
    if (!was && (dir === 1 || !all.length)) return false;
    const at = (was?.at ?? all.length) + dir;
    if (at < 0) return;
    const kept = was?.draft ?? { text: input.plainText, pasted, longPastes };
    const text = all[at];
    // A clipboard read still on its way belongs to what was there before.
    draft++;
    setRecalled(text === undefined ? undefined : { at, text, draft: kept });
    input.setText(text ?? kept.text);
    // A past prompt's placeholders are only text, so the draft's pastes wait with the draft.
    pasted = text === undefined ? kept.pasted : new Map();
    longPastes = text === undefined ? kept.longPastes : [];
    input.gotoBufferEnd();
    setMoved(0);
    measureInput();
  };
  const [copied, setCopied] = createSignal(false);
  /** The newest folded code block in the Chat: the message it's in, yours or the orchestrator's, the block's place in it and its lines. */
  // Each message's fold is kept by its text, so a streamed chunk parses the open message only, not every one above it (T155).
  const blockCache = new Map<number, { text: string; blocks: CollapsedBlock[] }>();
  type Fold = { block: number; lines: string[]; lang?: string; /** Its fence hasn't closed. */ open: boolean };
  const foldCache = new Map<number, { text: string; yours: boolean; fold: Fold | undefined }>();
  const foldOf = (i: number, text: string, yours: boolean) => {
    const hit = foldCache.get(i);
    if (hit?.text === text && hit.yours === yours) return hit.fold;
    const { blocks: bs, open } = yours ? { blocks: typedBlocks(text), open: false } : mdParts(text);
    let fold: Fold | undefined;
    for (let j = bs.length - 1; j >= 0 && !fold; j--) {
      const b = bs[j]!;
      const lines = b.kind === "code" ? foldedLines(b.lines) : undefined;
      if (lines) fold = { block: j, lines, lang: (b as { lang?: string }).lang, open: open && j === bs.length - 1 };
    }
    foldCache.set(i, { text, yours, fold });
    return fold;
  };
  const questionBlocks = (i: number, text: string) => {
    const hit = blockCache.get(i);
    if (hit?.text === text) return hit.blocks;
    const blocks = collapsedBlocks(text);
    blockCache.set(i, { text, blocks });
    return blocks;
  };
  /**
   * What openCode opens, and where it is in the chat: the open plan question's collapsed blocks, else the newest folded
   * block of yours or the orchestrator's, or an answered question's collapsed ones. Only that one names the key.
   */
  const newestFold = createMemo((): { at: number; block?: number; shown: CodeShown } | undefined => timed("chat fold", () => {
    if (s.plan) {
      const blocks = collapsedBlocks(s.plan.text);
      if (blocks.length) return { at: s.items.findIndex((it) => it.kind === "question" && it.id === s.plan!.id), shown: { blocks } };
    }
    for (let i = s.items.length - 1; i >= 0; i--) {
      const it = s.items[i]!;
      if (it.kind === "question" && it.id !== s.plan?.id) {
        const blocks = questionBlocks(i, it.text);
        if (blocks.length) return { at: i, shown: { blocks } };
      }
      if (it.kind !== "orchestrator" && it.kind !== "you") continue;
      const f = foldOf(i, it.text, it.kind === "you");
      if (f) return { at: i, block: f.block, shown: { lines: f.lines, lang: f.lang, ...(f.open && s.busy && i === m.openReply() ? { growing: true } : {}) } };
    }
    return undefined;
  }), undefined, { equals: (a, b) => JSON.stringify(a) === JSON.stringify(b) });
  /** The code view's content while it's open. */
  const [code, setCode] = createSignal<CodeShown>();
  const [codeScroll, setCodeScroll] = createSignal(0);
  const codeRowsShown = createMemo(() => (code() ? viewRows(code()!, dims().width) : []));
  const codeHeading = () => {
    const c = code();
    if (!c) return "";
    if (!("blocks" in c)) return `${c.lines.length} lines`;
    const lines = c.blocks.reduce((n, b) => n + b.lines.length, 0);
    return `${c.blocks.length} block${c.blocks.length === 1 ? "" : "s"} · ${lines} lines`;
  };
  const openCode = () => {
    const f = newestFold();
    if (!f) return false;
    setCodeScroll(0);
    setCode(f.shown);
  };
  const copyOut = (text: string) => {
    if (props.onCopy) props.onCopy(text);
    else renderer.copyToClipboardOSC52(text);
    setCopied(true);
    setTimeout(() => setCopied(false), 1500);
  };
  /** Set for a moment after you ask for the rail in a terminal too narrow for it. */
  const [tooNarrow, setTooNarrow] = createSignal(false);
  let tooNarrowTimer: ReturnType<typeof setTimeout> | undefined;
  onCleanup(() => clearTimeout(tooNarrowTimer));
  const [help, setHelpOpen] = createSignal(false);
  const [helpScroll, setHelpScroll] = createSignal(0);
  const setHelp = (v: boolean) => { setHelpScroll(0); setHelpOpen(v); };
  const renderer = useRenderer();
  // Your messages sit on a band drawn from the terminal's own background and text colour (colour.you).
  onMount(() => {
    // While a comment's note is typed, an empty one leaves the draft it put aside.
    props.onDraftReader?.(() => (beside?.text && !input?.plainText ? { text: beside.text, cursor: beside.text.length, images: [...beside.pasted.values()], imageNumbers: [...beside.pasted.keys()], longPastes: [...beside.longPastes] } : input?.plainText ? { text: input.plainText, cursor: input.cursorOffset, images: [...pasted.values()], imageNumbers: [...pasted.keys()], longPastes: [...longPastes] } : undefined));
    const d = props.draft;
    if (d && input) {
      input.setText(d.text);
      const nums = d.imageNumbers && d.imageNumbers.length === d.images.length ? d.imageNumbers : d.images.map((_, i) => i + 1);
      pasted = new Map(d.images.map((img, i) => [nums[i]!, img]));
      m.reachImage(Math.max(0, ...nums));
      longPastes = [...d.longPastes];
      input.cursorOffset = Math.min(d.cursor, d.text.length);
      measureInput();
    }
    // Read at launch, and again when the terminal switches light or dark. A switch needs a fresh query, so drop the cache.
    // The reply can be late or missing, so the last colours the terminal gave stand in.
    let last = props.colours?.load();
    const read = (reason: string, mode?: "light" | "dark" | null) => {
      const apply = (reply?: TerminalColours) => {
        const m = mode ?? renderer.themeMode;
        const { source, keep } = applyColours(reply, last, m);
        if (keep && keep !== last) props.colours?.save((last = keep));
        log("tui", "theme", { reason, mode: m, palette: source, background: colour.background, foreground: colour.text, band: colour.band });
      };
      renderer.clearPaletteCache();
      renderer.getPalette({ timeout: 300 })
        .then((p) => apply({ palette: p.palette, foreground: p.defaultForeground, background: p.defaultBackground }), () => apply());
    };
    read("launch");
    const onMode = (mode: "light" | "dark") => read("theme_mode", mode);
    renderer.on(CliRenderEvents.THEME_MODE, onMode);
    onCleanup(() => renderer.off(CliRenderEvents.THEME_MODE, onMode));
  });

  // Orbit takes the mouse, so the terminal can't select. Drag to select and it copies when you let go.
  useSelectionHandler((sel) => {
    if (sel.isDragging) return;
    const text = sel.getSelectedText();
    if (!text) return;
    copyOut(text);
  });
  // Only the kinds and fold counts decide the sections, so streamed text doesn't rebuild them. While the orchestrator
  // thinks, the last section is its own, so the spinner sits under ORCHESTRATOR. A section and entry that didn't change
  // keep their object (reuseSections), so a new item redraws only what it touched, not the whole chat (T155).
  const sections = createMemo((prev: ChatSection[] | undefined) => timed("chat sections", () => {
    const out = chatSections(chatEntries(s.items, s.showTools));
    return reuseSections(prev ?? [], s.busy && out[out.length - 1]?.who !== "orchestrator" ? [...out, { who: "orchestrator" as Speaker, entries: [] }] : out);
  }));
  /**
   * Each turn's tool calls, worked out once for every folded line. A line that scanned the chat itself cost the folds
   * times the items on each change, which froze a long chat (T155).
   */
  const toolsByTurn = createMemo(() => timed("chat tools", () => {
    const out = new Map<number | undefined, ToolRef[]>();
    for (const x of s.items) if (x.kind === "tool") { const l = out.get(x.turn); const r = { title: x.title, status: x.status }; if (l) l.push(r); else out.set(x.turn, [r]); }
    return out;
  }), undefined, { equals: false });
  const toolsOf = (turn: number | undefined) => toolsByTurn().get(turn) ?? [];
  /** When a section started: its first item's time. */
  const sectionAt = (entries: ChatEntry[]) => entries.map((e) => (s.items[e.at] as { at?: number } | undefined)?.at).find(Boolean);
  /** The turn each section's tokens show under: the orchestrator's last turn in it, when no later section carries on with it. Worked out once for all sections. */
  const partsTurn = createMemo(() => {
    const all = sections();
    const later = new Set<number>();
    const out: (number | undefined)[] = [];
    for (let i = all.length - 1; i >= 0; i--) {
      const turn = all[i]!.entries.map((e) => (s.items[e.at] as { turn?: number } | undefined)?.turn).findLast((t) => t !== undefined);
      out[i] = all[i]!.who === "orchestrator" && turn !== undefined && !later.has(turn) ? turn : undefined;
      if (turn !== undefined) later.add(turn);
    }
    return out;
  }, undefined, { equals: (a, b) => a.length === b.length && a.every((x, i) => x === b[i]) });
  const sectionParts = (i: number) => {
    const turn = partsTurn()[i];
    const n = turn === undefined ? 0 : s.replies[turn];
    return n ? [shortTokens(n) + " tokens"] : [];
  };
  const [railChoice, setRailChoice] = createSignal<RailChoice>(props.rail?.load() ?? {});
  const rail = () => railWidth(dims().width, railChoice());
  /** When the rail is hidden, Tasks opens on a full-width list. */
  const narrow = () => rail() === 0;
  /** The input talks to the orchestrator: on Chat and on Orbit. On Tasks it replies in a thread. */
  const talking = () => s.screen !== "tasks";
  /** The tab whose content sits under the Orbit tab, kept mounted so it is as you left it. */
  const under = () => (s.screen === "orbit" ? s.orbitFrom : s.screen);
  /** Under 60 columns or 16 rows nothing fits, so the screen says so. The app keeps running under it. */
  const tooSmall = () => dims().width < MIN_COLUMNS || dims().height < MIN_ROWS;
  /** The chat is on screen, not under another tab or the too-small screen. */
  const chatShown = createMemo(() => s.screen === "chat" && !tooSmall());
  // Every task is done and Done is folded: nothing in the list to pick.
  const allDone = () => !s.showDone && s.tasks.length > 0 && !groups().waiting.length && !groups().running.length && !groups().queued.length;
  /** The Tasks tab shows the full-width list, not a thread. */
  const listing = () => s.screen === "tasks" && narrow() && s.listed;
  // Grown past narrow, the thread the list was hiding shows again.
  createEffect(() => { if (!narrow() && s.listed) m.unlist(); });
  const showPanel = () => rail() > 0 && s.screen !== "orbit";
  const chatWidth = () => dims().width - (showPanel() ? rail() : 0) - 2;
  /** The width the chat's lines are drawn at. Orbit has no rail and covers the chat, so the chat keeps the width it has beside the rail: a visit there rewraps nothing. */
  const linesWidth = () => dims().width - rail() - 2;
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
      untrack(() => { for (const e of sec.entries) { const it = s.items[e.at] as { text?: string; output?: string } | undefined; rows += e.folded || e.earlier ? 1 : wrappedRows((it?.text ?? "") + (it?.output ? "\n" + shellTail(it.output) : ""), width) + (e.kind === "orchestrator" ? 1 : 0); } });
      estimates.set(sec, { width, rows });
    }
    return rows;
  };
  /** Each section's height as the scroll length counts it: measured, else estimated. */
  const heights = createMemo(() => {
    measureTick();
    const all = sections();
    const width = linesWidth() - 2;
    const key = width + ":" + s.showTools;
    // At a new width the rows above your line change, so it's noted here, before the window is worked out from them.
    if (measuredWidth && width !== measuredWidth) untrack(holdPlace);
    measuredWidth = width;
    if (key !== measuredFor) { measuredFor = key; measured = []; }
    return all.map((sec, i) => measured[i] ?? estimate(sec, width));
  });
  const chatLayout = createMemo(() => layoutOf(heights()));
  const [scrolled, setScrolled] = createSignal({ top: Infinity, view: 40 });
  /** Where the chat was when it was hidden or its width changed, until it's back there. Only sections near the view are mounted, so this keeps the ones around that line mounted, whatever the heights do meanwhile. */
  const [place, setPlace] = createSignal<ChatPlace | "end">();
  const windowTop = () => {
    const p = place();
    if (!p) return scrolled().top;
    return p === "end" ? Infinity : (chatLayout().tops[p.section] ?? 0) + Math.min(p.into, heights()[p.section] ?? 0);
  };
  const mounted = createMemo(() => visibleRange(chatLayout(), heights(), windowTop(), Math.max(scrolled().view, dims().height), Math.max(scrolled().view, dims().height)), undefined, { equals: (a, b) => a.from === b.from && a.to === b.to });
  /** The sections drawn, by index. The ones before and after are two blank boxes of their height, not a box each. */
  const mountedIndexes = createMemo(() => { const { from, to } = mounted(); return Array.from({ length: to - from }, (_, k) => from + k); });
  const rowsAbove = createMemo(() => chatLayout().tops[mounted().from] ?? 0);
  const rowsBelow = createMemo(() => { const { to } = mounted(); const l = chatLayout(); return to >= l.tops.length ? 0 : l.total - l.tops[to]!; });
  // OpenTUI calls the size and scroll hooks while it draws, and lays the frame out again after each layout change they
  // make, 8 times at most (LayoutLimit). A mounted section could move the scroll position, which unmounted it before its
  // height was read, which moved it back, until the frame failed (T201). So the hooks only note what they saw, and
  // settleChat applies it once, after the frame. Every mounted section is then measured, so the next frame agrees.
  const drawn = new Map<number, number>();
  /** Each drawn section's index, by its box. */
  const sectionOf = new WeakMap<Renderable, number>();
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
    if (!box || box.isDestroyed || !untrack(chatShown)) return;
    const view = box.height || untrack(dims).height;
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
      if (!back || returned) { setScrolled((was) => (was.top === top && was.view === view ? was : { top, view })); setPlace(undefined); }
      returned = false;
      if (changed) setMeasureTick((n) => n + 1);
    });
    if (shift) box.scrollTo(box.scrollTop + shift);
  };
  // Whether no row of the open plan question is on screen. Read after each frame of the chat, never while it draws.
  const [planAway, setPlanAway] = createSignal(false);
  const findPlan = () => {
    const box = chat;
    if (!box || box.isDestroyed || !s.plan) return void setPlanAway(false);
    const block = box.findDescendantById(PLAN_QUESTION_ID);
    // Just mounted, it has no place until the next frame.
    if (block && !block.height) return;
    const { y, height } = box.viewport;
    setPlanAway(!block || block.y + block.height <= y || block.y >= y + height);
  };
  /** Page up and page down keep a line while a plan question is open, since its pin can cover the top one. */
  const chatPage = () => Math.max(1, (chat?.height ?? 0) - (s.plan ? 1 : 0));
  /** Your queued messages, between the chat and the input. Only the Chat tab shows them. */
  const queued = createMemo(() => (s.screen === "chat" && s.queued.length ? queuedView(s.queued, linesWidth() - 2) : undefined));
  const queuedRows = () => { const q = queued(); return q ? q.lines.length + (q.hidden ? 1 : 0) : 0; };
  /** The rows of the / list that fit, always with the highlighted one, and how many are left out. */
  const slashShown = () => {
    const all = slash();
    const fits = Math.max(6, Math.min(13, dims().height - 14 - queuedRows()));
    const from = Math.max(0, highlighted() - fits + 1);
    const shown = all.slice(from, from + fits);
    // Names line up in one column, which takes at most half the chat.
    const column = Math.min(Math.max(10, ...shown.map((c) => c.name.length + 3)), Math.max(10, Math.floor(chatWidth() / 2)));
    const rows = shown.map((c, i) => ({
      on: from + i === highlighted(),
      name: clip("/" + c.name, column - 1).padEnd(column),
      desc: clip(c.desc.replace(/\s+/g, " ").trim(), Math.max(0, chatWidth() - column - 1)),
    }));
    return { rows, more: all.length - shown.length };
  };
  /** The task with the selection. It starts on the first task in the list. */
  const current = () => { const order = m.taskOrder(); return s.selectedTask && order.some((t) => t.id === s.selectedTask) ? s.selectedTask : order[0]?.id; };
  /** What each task that needs you wants: its oldest open message, short. */
  const asks = () => {
    const out: Record<string, string> = {};
    for (const x of m.waiting()) { const t = s.tasks.find((t) => t.id === x.taskId); if (t && !(t.id in out)) out[t.id] = askOf(t, x); }
    return out;
  };
  /** The rail's selection: the open thread's task in Tasks. */
  const railSelected = () => (s.screen === "tasks" ? s.thread : undefined);
  /** A click on a task opens it. */
  const openTask = (id: string) => { log("tui", "open_task", {}, id); m.selectTask(id); m.openThread(id); };
  const openedTask = () => (listing() ? undefined : s.tasks.find((t) => t.id === s.thread));
  // A folded task has no row in the list, so it has no position.
  const position = () => { const order = m.taskOrder(); const at = order.findIndex((t) => t.id === s.thread); return at !== -1 && order.length > 1 ? `${at + 1}/${order.length}` : undefined; };
  /** The open task's lifecycle, in a repo with lifecycles:. */
  const lifecycle = () => { const t = openedTask(); return t && lifecycleView(t, s.lifecycles); };
  /** The picker is open on this thread, and its task can still switch. */
  const picking = () => s.screen === "tasks" && !!s.picking && s.picking === openedTask()?.id && !!lifecycle()?.others.length;
  const tint = () => (s.planning ? stageColour.plan : colour.faint);

  // Orbit owns shutdown: onQuit stops its agents and server, then closes the renderer.
  const quit = () => { log("tui", "quit"); props.onQuit(); };
  // Ctrl+C twice within two seconds quits, so one stray press doesn't.
  const [armed, setArmed] = createSignal(false);
  let disarm: ReturnType<typeof setTimeout> | undefined;
  const ctrlC = () => {
    // Text in the input is cleared first, and that press doesn't count toward quitting. Not while the key list or the
    // too-small screen hides the input.
    if (input?.plainText && !help() && !tooSmall()) {
      clearTimeout(disarm);
      setArmed(false);
      clearInput();
      setMoved(0);
      measureInput();
      return;
    }
    if (armed()) return quit();
    setArmed(true);
    clearTimeout(disarm);
    disarm = setTimeout(() => setArmed(false), 2000);
  };

  // The chat follows new messages while you're at the bottom (sticky scroll). Scroll up and it stays where you put
  // it, until you send something.
  let chat: ScrollBoxRenderable | undefined;
  // The count is a memo: `on` alone reruns on every new item, whether or not the count moved.
  const sentCount = createMemo(() => s.items.filter((x) => x.kind === "you").length);
  // The open plan question you've sent a message past. The chat follows output again, so the reply shows.
  let followed: string | undefined;
  createEffect(on(sentCount, () => {
    if (!chat) return;
    if (place()) setPlace("end");
    if (s.plan) { followed = s.plan.id; chat.stickyScroll = true; }
    chat.scrollTo(Infinity);
  }, { defer: true }));
  /**
   * The line at the top of the chat's view: its section, how far into it the view starts, and the boxes the line is in,
   * innermost first, each with its height and how many of its rows are above the view.
   */
  type ChatPlace = { section: number; into: number; boxes: { el: Renderable; above: number; height: number }[] };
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
    return undefined;
  };
  /** Notes the chat's place from the last layout, when you've scrolled up. One already held still stands: the chat isn't back there yet. */
  function holdPlace() {
    if (!chat || chat.isDestroyed || place() || !chat.viewport.height || atBottom(chat)) return;
    setPlace(chatPlace(chat));
  }
  /** Scrolls the chat back to a place, after a layout. A line that wraps to another height is cut at the same share of it, so it's still the one at the top. */
  const scrollToPlace = (box: ScrollBoxRenderable, p: ChatPlace) => {
    // A redraw at a new width can replace the inner boxes, so the first one still there says where the line is.
    const at = p.boxes.find((x) => !x.el.isDestroyed && x.el.height > 0);
    if (!at) return;
    const { el, height } = at;
    const above = at.above <= 0 || el.height === height ? at.above : Math.min(el.height - 1, Math.round((at.above * el.height) / height));
    const by = el.y + above - box.viewport.y;
    if (by) box.scrollTo(box.scrollTop + by);
  };
  // A resize, or the rail showing or hiding, rewraps the chat, so the same scrollTop would show other lines. Read back, the line at the top of the view is
  // anchored through the resize and released after its layout. At the bottom, sticky scroll already follows. A chat that's
  // hidden, or only just shown again, is put back further down.
  let shows = 0;
  let showing = false;
  createEffect(on(() => [linesWidth(), dims().height], () => {
    const box = chat;
    if (!box || box.isDestroyed || !chatShown() || showing) return;
    holdPlace();
    const p = place();
    if (!p || p === "end") return;
    returned = false;
    const show = shows;
    const line = p.boxes.find((x) => !x.el.isDestroyed);
    const release = line && box.anchor(line.el);
    box.afterLayout(() => {
      release?.();
      if (place() !== p || show !== shows) return;
      scrollToPlace(box, p);
      returned = true;
      settleLater();
    });
  }, { defer: true }));

  // A thread opens with its "new" marker at the top, or at the bottom when it has none. Tab back to the same thread
  // opens it too, so the screen is watched as well. The marker has a position only after layout.
  createEffect(on(() => [s.screen, s.thread], () => {
    const box = threadScroll;
    if (s.screen !== "tasks" || !box || box.isDestroyed) return;
    box.scrollTo(Infinity);
    box.afterLayout(() => box.scrollChildIntoView(NEW_MARKER_ID, { align: "start" }));
  }, { defer: true }));
  createEffect(on(() => [s.screen, s.thread], () => { draft++; }, { defer: true }));

  // Every key but typing goes through the keymap. Layers turn on by where you are.
  const reading = () => s.screen === "tasks" && !s.replying && !listing() && !picking() && !s.comment;
  // The open question's picker: a task's question in its thread, or the plan question in the chat. at is the highlighted
  // row. After the options comes the one you write on, and a plan question ends with the one that dismisses it.
  type Open = { key: string; where: "thread" | "chat"; taskId?: string; asked: Asked };
  const asked = createMemo((): Open | undefined => {
    if (s.screen === "tasks") {
      const msg = m.current();
      if (!openedTask() || !msg || msg.answer || !isQuestion(msg) || s.replying || picking()) return undefined;
      const a = askedOf(msg.summary);
      return a && { key: msg.id, where: "thread", taskId: msg.taskId, asked: a };
    }
    const a = s.screen === "chat" && s.plan ? askedOf(s.plan.text) : undefined;
    return a && { key: s.plan!.id, where: "chat", asked: a };
  }, undefined, { equals: (a, b) => a?.key === b?.key && a?.asked.body === b?.asked.body });
  // Hiding the chat (another tab, or a terminal too small) shrinks its box to nothing, which clamps its scroll to the top.
  // So its place is read as it hides, before the layout, and put back when it shows again. The place is a line, not a
  // row number: the width can change in between.
  createComputed(on(chatShown, (shown) => {
    const box = chat;
    if (!box || box.isDestroyed) return;
    const show = ++shows;
    showing = shown;
    returned = false;
    if (!shown) { if (!place() && atBottom(box)) setPlace("end"); else holdPlace(); return; }
    // The first layout after showing still has the old range, which undoes a scroll made in it, so wait for the second.
    box.afterLayout(() => box.afterLayout(() => {
      if (show !== shows) return;
      showing = false;
      const p = place();
      if (!p) return;
      if (p === "end") box.scrollTo(Infinity);
      else scrollToPlace(box, p);
      returned = true;
      settleLater();
    }));
  }, { defer: true }));
  // A new plan question scrolls into view and takes focus. Until you send something, the chat stops following, so later
  // output can't push it off screen. Closed, the chat sticks to the bottom again.
  // One already open at launch, as after a restart, counts as seen.
  let openPlan = untrack(() => (asked()?.where === "chat" ? asked()!.key : undefined));
  createEffect(on(() => (asked()?.where === "chat" ? asked()!.key : undefined), (key) => {
    const box = chat;
    if (!box || box.isDestroyed) return;
    // Leaving the chat with the question open, or coming back to it, isn't a new question: the view stays where it was.
    const again = key !== undefined && key === openPlan;
    const answered = !key && s.screen === "chat";
    if (key) openPlan = key;
    else if (answered) openPlan = undefined;
    if (!key) { box.stickyScroll = true; if (answered) box.scrollTo(Infinity); return; }
    box.stickyScroll = key === followed;
    if (again) return;
    setPlace(undefined);
    box.scrollTo(Infinity);
    box.afterLayout(() => box.scrollChildIntoView(PLAN_QUESTION_ID, { align: "start" }));
    if (s.focus !== "input") m.setFocus("input");
  }, { defer: true }));
  // The queued messages take their rows from the chat's bottom, and so does what you type under them. An open plan question
  // that was in view stays there: its end if that showed, since the options are there, else its first line.
  let keeping = false;
  createEffect(on(() => [queuedRows(), Math.min(inputLines(), MAX_INPUT_LINES), slash().length ? slashShown().rows.length : 0], () => {
    const box = chat;
    const block = s.queued.length && s.plan && chatShown() && box && !box.isDestroyed ? box.findDescendantById(PLAN_QUESTION_ID) : undefined;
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
  }, { defer: true }));
  /** A click on the pin: scrolls to the open plan question and focuses the input. */
  const toPlan = () => {
    const box = chat;
    const at = sections().findIndex((sec) => sec.entries.some((e) => { const it = s.items[e.at]; return it?.kind === "question" && it.id === s.plan?.id; }));
    if (!box || box.isDestroyed || at < 0) return;
    // As when it was new, output doesn't push it off screen until you send something.
    if (asked()) { followed = undefined; box.stickyScroll = false; }
    m.setFocus("input");
    // Far away, its section isn't mounted. Moving the window there mounts it, and the next layout gives it a place.
    const top = chatLayout().tops[at]!;
    setPlace(undefined);
    setScrolled((was) => ({ ...was, top }));
    box.scrollTo(top);
    box.afterLayout(() => {
      const block = box.findDescendantById(PLAN_QUESTION_ID);
      // The options end the block, so one taller than the chat shows its end.
      if (block) box.scrollChildIntoView(block, { align: block.height > box.viewport.height ? "end" : "start" });
    });
  };
  const [pickAt, setPickAt] = createSignal(0);
  const [own, setOwn] = createSignal("");
  createEffect(on(() => asked()?.key, () => { const a = asked(); setPickAt(a ? startRow(a.asked) : 0); setOwn(""); }));
  /** The picker takes keys: not while a view covers the dock or you pick a spec's line, and in the chat only with the input empty and focused. */
  const pickLive = () => {
    const a = asked();
    if (!a || help()) return false;
    // A marked item has the move and open keys until esc.
    return a.where === "thread" ? !viewing() && !s.highlight && !s.comment : s.focus === "input" && !line();
  };
  const pickView = (): PickView | undefined => (asked() ? { at: pickAt(), own: own(), live: pickLive() } : undefined);
  const canSwitch = () => !!lifecycle()?.others.length;
  const openPicker = () => { const t = openedTask(); if (!t || !canSwitch()) return false; m.openPicker(t.id); };
  const pick = (n: number) => {
    const to = lifecycle()?.others[n];
    const id = s.picking;
    if (!to || !id) return;
    m.closePicker();
    log("tui", "switch_lifecycle", { to: to.name }, id);
    props.onLifecycle?.(id, to.name);
  };
  const toggleCost = () => { if (openedTask()) m.toggleBreakdown(); };
  const hasSpec = () => { const id = openedTask()?.id; return !!id && !!latestSpecOf(m, id); };
  const toggleWalkthrough = () => { if (s.walkOpen || walkthroughOf(openedTask())) m.toggleWalkthrough(); };
  /** The steps the walkthrough view draws: the task's, or the ones you're commenting on when the PR stops being held. */
  const walkSteps = () => walkthroughOf(openedTask()) ?? s.comment?.steps ?? [];
  /** The rows of the spec or walkthrough you're picking from, and its lines you can comment on. */
  const pickRows = createMemo(() => {
    const id = openedTask()?.id;
    const spec = id && s.comment?.version !== undefined ? latestSpecOf(m, id, s.comment.version) : undefined;
    return spec ? specRows(spec) : s.walkOpen ? walkRows(walkSteps()) : [];
  });
  const picks = createMemo(() => pickRows().flatMap((r) => (r.pick ? [r.pick] : [])));
  /** Keeps the picked line on screen, once the layout has settled. */
  const showPick = () => {
    const box = scroller();
    if (!box || !s.comment || s.comment.at < 0) return;
    box.afterLayout(() => { if (s.comment && !box.isDestroyed) box.scrollChildIntoView(pickId(s.comment.at)); });
  };
  /** The height of each table and code block drawn under node, top to bottom. A criterion's stay as they are while you pick, so they're left out. */
  const blockHeights = (node: Renderable): number[] => {
    if (node.id === CRITERION_ID) return [];
    if (codeBlocks.has(node) || node.constructor.name === "TextTableRenderable") return [node.height];
    return node.getChildren().flatMap((c) => blockHeights(c as Renderable));
  };
  /** The open spec `n` comments on: the marked one when it's in view, else the topmost in view. */
  const specInView = () => {
    const box = threadScroll, id = openedTask()?.id;
    if (!box || box.isDestroyed || !id || viewing()) return undefined;
    const shown = stops().filter((x) => {
      const el = x.item.kind === "spec" && isOpen(m, id, x.item) ? box.content.findDescendantById(bodyId(x.index)) : undefined;
      return !!el && el.y < box.viewport.y + box.viewport.height && el.y + el.height > box.viewport.y;
    });
    return shown.find((x) => x.key === s.highlight) ?? shown[0];
  };
  /** n: the first line in view gets the band. Its rows are drawn first, so it's found after their layout. */
  const startPicking = () => {
    const spec = s.walkOpen ? undefined : specInView();
    const box = scroller();
    if (!box || (!s.walkOpen && !spec)) return false;
    /** What the rows are drawn in. A spec starts partway down its thread. */
    const body = () => (spec ? box.content.findDescendantById(bodyId(stops().find((x) => x.key === spec.key)?.index ?? -1)) : undefined) ?? box.content;
    const was = box.scrollTop, from = body().y - box.content.y;
    const heights = blockHeights(body() as unknown as Renderable);
    m.startComment(spec?.item.kind === "spec" ? { version: spec.item.version } : { steps: walkSteps() });
    box.afterLayout(() => {
      if (!s.comment || box.isDestroyed) return;
      // Code blocks and tables can be other heights now, so scroll on by what that added above the view.
      const el = body();
      const shift = regrown(pickRows(), (i) => {
        const row = el.findDescendantById(rowId(pickRows()[i]!, i));
        return row && { top: row.y - el.y, height: row.height };
      }, was - from, heights);
      // Also from the thread's end, which it would follow down as the spec grows.
      if (box.scrollTop !== was + shift) box.scrollTo(was + shift);
      const top = box.viewport.y;
      const found = picks().find((p) => (el.findDescendantById(pickId(p.n))?.y ?? -Infinity) >= top);
      m.pickLine(found?.n ?? Math.max(0, picks().length - 1));
      showPick();
    });
    renderer.requestRender();
  };
  const movePick = (dir: 1 | -1) => {
    if (!s.comment || s.comment.at < 0) return;
    const at = Math.max(0, Math.min(picks().length - 1, s.comment.at + dir));
    m.pickLine(at);
    scroller()?.scrollChildIntoView(pickId(at));
  };
  const writeNote = () => {
    const task = openedTask(), line = picks()[s.comment?.at ?? -1];
    if (!task || !line) return;
    log("tui", "comment", { source: line.source }, task.id);
    m.typeComment(quoted(line, task));
  };
  /** The walkthrough's diff line you're on: the picked one, else the first in view. With none there, the next one down, else the last. */
  const walkLine = () => {
    if (s.comment) {
      const all = picks(), at = Math.max(0, s.comment.at);
      return (all.slice(at).find((p) => p.diff) ?? all.slice(0, at).findLast((p) => p.diff))?.diff;
    }
    const box = walkScroll;
    const blocks = walkSteps().flatMap((step, n) => step.blocks.flatMap((block, i) => (block.lines.length ? [{ block, id: diffId(n, i) }] : [])));
    if (!box || box.isDestroyed) return undefined;
    for (const { block, id } of blocks) {
      const el = box.content.findDescendantById(id);
      const above = el ? Math.max(0, box.viewport.y - el.y) : Infinity;
      if (above < block.lines.length) return { block, index: above };
    }
    const last = blocks.at(-1)?.block;
    return last && { block: last, index: last.lines.length - 1 };
  };
  /** E: the task's changed files in your editor, or from a walkthrough only the file you're on. */
  const openEditor = () => {
    const task = openedTask();
    if (!task) return false;
    if (!s.walkOpen) return props.onOpenEditor?.(task);
    const on = walkLine();
    if (!on) return m.setHint("This walkthrough has no file to open");
    props.onOpenEditor?.(task, placeOf(on, task));
  };
  // A note that grows, or a resize, shrinks the view: the picked line stays on it.
  createEffect(on(() => [typingNote(), inputLines(), chatWidth(), dims().height], () => showPick(), { defer: true }));
  // Anything else that ends your typing (a click on the task in the rail) goes back to picking.
  createEffect(() => { if (s.comment?.typing && !s.replying) m.stopTyping(); });
  // The PR stopped being held while its walkthrough was open, so the thread comes back.
  createEffect(() => { if (s.walkOpen && !s.comment?.typing && !walkthroughOf(openedTask())) m.toggleWalkthrough(); });
  // Quiet can hide the spec you're picking in, when an ask lands. The note you're typing keeps its line.
  createEffect(() => { const c = s.comment; if (c?.version !== undefined && !c.typing && !stops().some((x) => x.key === "spec:" + c.version)) m.stopComment(); });
  /** Something is in the thread's place: the dock hides and the thread isn't drawn. */
  const viewing = () => s.breakdown || s.walkOpen;
  /** The thread ends with the live line. A view over the thread hides it but doesn't take it out, so the thread comes back where you left it. */
  const live = (t: Task) => t.status === "working" && !picking() && !(m.current() && !m.current()!.answer);
  const hasReview = () => { const id = openedTask()?.id; return !!id && !!s.threads[id]?.some((e) => e.kind === "result" && e.role === "review"); };
  /** The tasks the orbit draws and j/k walk: the rail's order, without done ones, which have left, and queued ones, which aren't drawn. */
  const orbitOrder = () => m.taskOrder().filter((t) => t.status !== "done" && t.status !== "dropped" && t.status !== "queued");
  const orbitSelected = () => { const order = orbitOrder(); return s.selectedTask && order.some((t) => t.id === s.selectedTask) ? s.selectedTask : order[0]?.id; };
  /** l: the orbit opens on the task you have open, or the one the rail has selected. */
  const openOrbit = () => {
    if (s.screen === "tasks" && s.thread && !listing()) m.selectTask(s.thread);
    m.openOrbit();
  };
  /** c and o on the Orbit tab open the selected task's thread first, then its cost view or its reviews. */
  const orbitThen = (f: () => void) => { const id = orbitSelected(); if (!id) return; openTask(id); f(); };
  // Where the orbit last drew each task. h/j/k/l move by it.
  let orbitSpots: OrbitSpot[] = [];
  /** h, j, k, l: the nearest task in that direction on screen. Nothing there, nothing moves. */
  const moveOrbit = (dir: "left" | "right" | "up" | "down") => {
    const from = orbitSpots.find((p) => p.id === orbitSelected());
    if (!from) { const first = orbitSpots[0]; if (first) m.selectTask(first.id); return; }
    const to = nearestSpot(orbitSpots, from, dir);
    if (to) m.selectTask(to.id);
  };
  const openOrbitTask = () => { const id = orbitSelected(); if (id) openTask(id); };
  // When each task finished while you watched, so the orbit can drift it out. A task already done on first sight has stepAt.
  const finishedAt = new Map<string, number>();
  let knownFinished: Set<string> | undefined;
  createEffect(() => {
    const ids = new Set(groups().finished.map((t) => t.id));
    if (knownFinished) for (const id of ids) if (!knownFinished.has(id) && !finishedAt.has(id)) finishedAt.set(id, Date.now());
    knownFinished = ids;
  });
  const doneAt = (t: Task) => finishedAt.get(t.id) ?? t.stepAt;
  /** The open message, when it offers this choice. */
  const offering = (choice: Choice) => {
    const msg = m.current();
    if (!msg || msg.answer || isQuestion(msg)) return undefined;
    if ((choice === "again" && !msg.actions?.[2]) || (choice === "reject" && msg.actions && !msg.actions[1])) return undefined;
    return msg;
  };
  const decide = (choice: Choice) => {
    const msg = offering(choice);
    if (!msg) return;
    const before = m.waitingTasks();
    // onDecide records the answer in the thread and the chat before it returns, so the view can move on.
    props.onDecide?.(msg.id, choice);
    m.advance(msg.taskId, before);
  };
  /** x: a lead longer than 3 lines shows whole, and folds again. A short lead and a question have nothing to fold. */
  const toggleLead = () => {
    const t = openedTask(), msg = m.current();
    // Once the ask has moved into the thread, its lead is whole there.
    if (!t || !msg || viewing() || picking() || movedAt(s.threads[t.id], msg) !== undefined) return false;
    const d = dockOf(t, msg, s.threads[t.id], lifecycle());
    if (!d?.lead || !foldLead(d.lead, chatWidth() - 2, d.foldable !== false).hidden) return false;
    m.toggleLead(msg.id);
  };
  /** The items of the open thread that fold, as it shows them now. */
  const stops = (): Stop[] => { const id = openedTask()?.id; return id ? stopsOf(threadItemsOf(m, id)) : []; };
  /** A stop's rows in the thread, from its first line. Undefined until it's drawn. */
  const placeOfStop = (key: string | undefined) => {
    const stop = stops().find((x) => x.key === key), box = threadScroll;
    const el = stop && box && !box.isDestroyed ? box.content.findDescendantById(itemId(stop.index)) : undefined;
    return el && { el, top: el.y - box!.content.y, height: el.height };
  };
  /** Runs after the next layout, and again after the one that follows it, as the `↓ N more lines` row can take a line between them. */
  const settled = (run: () => void) => {
    const box = threadScroll;
    if (!box || box.isDestroyed) return;
    box.afterLayout(() => { run(); if (!box.isDestroyed) box.afterLayout(run); });
    renderer.requestRender();
  };
  /** Scrolls as little as shows the item, or its first `rows`. One taller than the view starts at the top. */
  const reveal = (key: string, rows = Infinity) => {
    const box = threadScroll, at = s.highlight === key ? placeOfStop(key) : undefined;
    if (!box || !at) return;
    const view = box.viewport.height, end = at.top + Math.min(rows, at.height);
    if (at.top < box.scrollTop) box.scrollTo(at.top);
    else if (end > box.scrollTop + view) box.scrollTo(Math.min(at.top, end - view));
  };
  /** Where a landing put an item, while the thread around it may still be settling: a thread just opened counts its lines as it draws. */
  let landed: { key: string; at: number; until: number } | undefined;
  const land = (key: string) => {
    const box = threadScroll, at = s.highlight === key ? placeOfStop(key) : undefined;
    if (!box || !at) return;
    box.scrollTo(at.top);
    landed = { key, at: box.scrollTop, until: landed?.key === key ? landed.until : Date.now() + 1000 };
  };
  const landAgain = () => {
    const box = threadScroll;
    if (!landed || !box || box.isDestroyed) return;
    // You've scrolled since, or moved the mark.
    const moved = box.scrollTop !== landed.at && box.scrollTop + box.viewport.height < box.scrollHeight;
    if (moved || s.highlight !== landed.key || Date.now() > landed.until) landed = undefined;
    else land(landed.key);
  };
  /** The mark takes the keys, so a reply or the lifecycle picker closes for it. The reply's draft waits. */
  const giveKeysToMark = () => { m.setReplying(false); m.closePicker(); };
  /** Opens items of the thread, marks the first and puts it at the top. The thread goes to full when quiet hides one. */
  const landOn = (wanted: (x: Stop) => boolean) => {
    const id = openedTask()?.id;
    if (!id) return;
    const all = stopsOf(fullItemsOf(m, id)).filter(wanted);
    if (!all.length) return;
    m.closeViews();
    giveKeysToMark();
    if (!all.every((x) => stops().some((y) => y.key === x.key))) m.setQuiet(false);
    for (const x of all) setOpen(m, id, x.item, true);
    const key = all[0]!.key;
    landed = undefined;
    m.setHighlight(key);
    settled(() => land(key));
  };
  const toSpec = () => { const id = openedTask()?.id, spec = id ? latestSpecOf(m, id) : undefined; if (spec) landOn((x) => x.item === spec || x.key === "spec:" + spec.version); };
  const roundOf = (x: Stop) => (x.item.kind === "result" ? x.item.review?.round : undefined);
  /** The reviews of one round, the newest unless `round` says. */
  const toReviews = (round?: number) => {
    const id = openedTask()?.id;
    const to = round ?? (id ? Math.max(0, ...stopsOf(fullItemsOf(m, id)).map((x) => roundOf(x) ?? 0)) : 0);
    landOn((x) => roundOf(x) === to);
  };
  /** Opens or folds the marked item, with its first line kept in view. One with nothing folded away has nothing to do. */
  const toggleItem = (stop: Stop) => {
    const box = threadScroll, id = openedTask()?.id;
    if (!box || box.isDestroyed || !id || (box.content.findDescendantById(bodyId(stop.index))?.height ?? 0) <= FOLD_LINES) return;
    landed = undefined;
    // Held where it is through the layout, as the thread's end would otherwise pull it up and away.
    const at = placeOfStop(stop.key);
    const release = at && box.anchor(at.el);
    setOpen(m, id, stop.item, !isOpen(m, id, stop.item));
    box.afterLayout(() => release?.());
    settled(() => reveal(stop.key));
  };
  /** space: marks the newest item, then opens or folds the marked one. */
  const pickOrOpen = () => {
    if (viewing()) return;
    const all = stops();
    const on = all.find((x) => x.key === s.highlight);
    if (on) toggleItem(on);
    else m.setHighlight(all.at(-1)?.key);
  };
  /** A click on an item: marks it, and opens or folds it. Not while you're picking a line. */
  const pressItem = (key: string) => {
    if (s.comment) return;
    giveKeysToMark();
    m.setHighlight(key);
    const on = stops().find((x) => x.key === key);
    if (on) toggleItem(on);
  };
  /** j/k: the next or previous item while one is marked, else the next or previous task. */
  const moveDown = (dir: 1 | -1) => {
    if (!s.highlight) return moveThread(dir);
    if (viewing()) return;
    const all = stops();
    const at = all.findIndex((x) => x.key === s.highlight);
    m.setHighlight((at < 0 ? all.at(-1) : all[Math.max(0, Math.min(all.length - 1, at + dir))])?.key);
  };
  // The mark stays on screen as it moves, and as the thread around it changes, unless you've scrolled off it to read on.
  // When the thread stops showing it (quiet), it goes to the newest one shown.
  createEffect(on(() => [s.highlight, viewing(), s.quiet, s.showTools, s.thread ? s.threads[s.thread]?.length : 0, m.current()?.id, chatWidth(), dims().height] as const, (now, was) => {
    const box = threadScroll, key = s.highlight;
    if (!key || viewing() || !box || box.isDestroyed) return;
    const all = stops();
    if (!all.some((x) => x.key === key)) return m.setHighlight(all.at(-1)?.key);
    const same = was && now.slice(0, 4).every((x, i) => x === was[i]);
    if (!same) return settled(() => reveal(key));
    const at = placeOfStop(key);
    if (at && at.top >= box.scrollTop && at.top < box.scrollTop + box.viewport.height) settled(() => reveal(key, 1));
  }, { defer: true }));
  const reply = () => { if (!s.thread || listing() || s.comment?.typing) return false; m.setReplying(true); };
  /** /: opens the reply with the task's commands listed. An unsent draft stays as it is. */
  const replyCommand = () => {
    if (!openedTask() || reply() === false) return false;
    if (input && !input.plainText) { input.setText("/"); input.gotoBufferEnd(); }
    setDismissed(false);
    setMoved(0);
    measureInput();
  };
  /** When each of the open task's commands can run, and what it does: the same code as its key. */
  const taskCommands: Record<TaskCommand["name"], { can: () => boolean; run: () => void }> = {
    // The engine keeps a worker open until then, so there's always one to change.
    model: { can: () => { const t = openedTask(); return !!t && t.status !== "done" && t.status !== "dropped" && t.stage !== "merge"; }, run: () => props.onChangeModel?.(openedTask()!.id) },
    spec: { can: hasSpec, run: toSpec },
    walkthrough: { can: () => !!walkthroughOf(openedTask()), run: toggleWalkthrough },
    review: { can: hasReview, run: toReviews },
    cost: { can: () => !!openedTask(), run: toggleCost },
    lifecycle: { can: canSwitch, run: openPicker },
    checks: { can: () => !!offering("again"), run: () => decide("again") },
  };
  /** Sends your reply in the open thread. onReply records it there before it returns, so scrolling to the end shows it. */
  const sendReply = (id: string, text: string, images?: Image[]) => {
    props.onReply?.(id, text, images);
    m.setHighlight(undefined);
    m.setReplying(false);
    threadScroll?.scrollTo(Infinity);
  };
  /** A letter of the open question's options is your reply, and the next one moves to the row you write on. False leaves any other key to its usual job. */
  const answerQuestion = (letter: string) => {
    const msg = m.current();
    // With a walkthrough or an open spec in view, n picks a line, while n is still its key.
    if (letter === "n" && keys.commentOnLine === "n" && (s.walkOpen || specInView())) return false;
    const a = asked();
    // A mark holds the picker's keys, so it goes and you can type. A view hides the row.
    if (a?.where === "thread" && !viewing() && letter === ownLetter(a.asked)) { m.setHighlight(undefined); setPickAt(a.asked.rows.length); return; }
    if (!msg || !questionOptions(msg).some(([k]) => k === letter)) return false;
    sendReply(msg.taskId, letter);
  };
  /** Sends an answer picked or written in the picker, by the path a typed one takes. */
  const answerAsked = (text: string) => {
    const a = asked();
    if (!a) return;
    if (a.where === "thread") sendReply(a.taskId!, text);
    else { log("tui", "send", { text }); props.onSubmit(text, undefined, true); }
  };
  /** A key at the picker. True when it was the picker's, so no one else gets it. */
  const pickerKey = (e: { name: string; sequence?: string; ctrl?: boolean; meta?: boolean; shift?: boolean; super?: boolean; option?: boolean }) => {
    const a = asked();
    if (!a || !pickLive() || e.ctrl || e.meta || e.super || e.option) return false;
    if (a.where === "chat" && input?.plainText) return false;
    const ownAt = a.asked.rows.length;
    const last = a.where === "chat" ? ownAt + 1 : ownAt;
    const at = pickAt();
    const name = e.name;
    if (name === "up") { setPickAt(Math.max(0, at - 1)); return true; }
    if (name === "down") { setPickAt(Math.min(last, at + 1)); return true; }
    if (at === ownAt) {
      if (name === "escape") { setOwn(""); setPickAt(ownAt - 1); }
      else if (name === "return" || name === "enter") { const w = own().trim(); if (w) answerAsked(w); }
      else if (name === "backspace") setOwn([...own()].slice(0, -1).join(""));
      else if (name === "space") setOwn(own() + " ");
      else if (e.sequence && [...e.sequence].length === 1 && e.sequence >= " ") setOwn(own() + e.sequence);
      else return false;
      return true;
    }
    if (at > ownAt) {
      if (name !== "return" && name !== "enter") return false;
      log("tui", "plan_dismiss");
      props.onDismissQuestion?.();
      return true;
    }
    if (name === "return" || name === "enter") { answerAsked(`${a.asked.rows[at]![0]}) ${a.asked.rows[at]![1]}`); return true; }
    // In the chat every letter types into the input, so a message can start with any of them.
    if (a.where === "chat") return false;
    if (name === "j") { setPickAt(Math.min(last, at + 1)); return true; }
    if (name === "k") { setPickAt(Math.max(0, at - 1)); return true; }
    if (name === "i") { setPickAt(ownAt); return true; }
    if (!/^[a-z]$/.test(name) || e.shift || NEVER_ANSWER.includes(name)) return false;
    if (name === ownLetter(a.asked)) { setPickAt(ownAt); return true; }
    if (a.asked.rows.some(([k]) => k === name)) { answerAsked(name); return true; }
    return false;
  };
  const openCurrent = () => { const id = current(); if (id) openTask(id); };
  const moveThread = (dir: 1 | -1) => { m.moveTask(dir); log("tui", "move_task", {}, s.thread ?? undefined); };
  /** Moves the rail's selection down or up the list. */
  const moveTask = (dir: 1 | -1) => {
    const order = m.taskOrder();
    if (!order.length) return;
    const at = order.findIndex((t) => t.id === current());
    const next = order[Math.max(0, Math.min(order.length - 1, at + dir))];
    if (next) m.selectTask(next.id);
  };
  /** ctrl+r and the header's icon: show or hide the rail, at this terminal's size. */
  const toggleRail = () => {
    const columns = dims().width;
    if (columns < RAIL_MIN_COLUMNS) {
      clearTimeout(tooNarrowTimer);
      setTooNarrow(true);
      tooNarrowTimer = setTimeout(() => setTooNarrow(false), 2500);
      return;
    }
    const next = { ...railChoice(), [railSize(columns)]: rail() === 0 };
    setRailChoice(next);
    props.rail?.save(next);
    log("tui", "rail", { ...next });
  };
  /** On Chat the cursor stays in the input: OpenTUI blurs it on a click elsewhere, so a mouse down gives it back. */
  const keepInput = () => {
    if (s.screen !== "chat" || s.focus !== "input") return;
    setTimeout(() => { if (s.screen === "chat" && s.focus === "input" && input && !input.focused) input.focus(); }, 0);
  };
  /** A draft keeps the keys that also move the cursor, while the input is typed into. */
  const drafting = () => m.typing() && !!input?.plainText;
  /** The chat's input is left: j and k scroll, and no letter types. */
  const chatLeft = () => s.screen === "chat" && !m.typing();
  // A doubled jumpToTop (gg) is counted here: a "gg" binding would make the keymap swallow whatever key follows a single g.
  const jump = jumpKey();
  let gPending = false;
  const jumpToTop = () => {
    if (!jump.twice) { chat?.scrollTo(0); return; }
    if (gPending) chat?.scrollTo(0);
    gPending = !gPending;
  };
  /** tab completes the highlighted / command while the list shows, whatever nextTab is. */
  const complete = () => {
    const top = slash()[highlighted()];
    if (!top) return false;
    // With arguments typed, the name is already complete, and completing would drop them.
    const mid = slashWord(line(), cursor());
    if (mid) { input?.setText(line().slice(0, mid.start) + "/" + top.name + line().slice(mid.end)); if (input) input.cursorOffset = mid.start + 1 + top.name.length; measureInput(); }
    else if (!/\s/.test(line().trim())) { input?.setText("/" + top.name); input?.gotoBufferEnd(); measureInput(); }
  };
  const layers: KeyLayer[] = [
    { enabled: () => true, bindings: [
      { key: keys.nextTab, cmd: () => { m.toggleScreen(narrow()); log("tui", "tab", { screen: s.screen }); }, desc: "switch screen", group: "Anywhere" },
      { key: keys.previousTab, cmd: () => { m.toggleScreen(narrow(), true); log("tui", "shift+tab", { screen: s.screen }); }, desc: "switch screen", group: "Anywhere" },
      { key: keys.toggleTools, cmd: () => m.toggleTools(), desc: "fold tool calls", group: "Anywhere" },
      { key: "ctrl+c", cmd: () => ctrlC(), desc: "clear, or quit x2", group: "Anywhere" },
    ] },
    // Orbit has no rail.
    { enabled: () => s.screen !== "orbit", bindings: [{ key: keys.toggleTaskList, cmd: toggleRail, desc: "show or hide tasks", group: "Chat" }] },
    // While / lists commands, up and down move its highlight, not the input's cursor.
    // openCode (ctrl+o) opens the newest folded code block, typing or not. The input has no binding for it.
    { enabled: () => s.screen === "chat", bindings: [
      { key: keys.openCode, cmd: openCode, desc: "open folded code", group: "Chat" },
    ] },
    { enabled: () => m.typing() && slash().length > 0, bindings: [
      { key: "up", cmd: () => { setMoved((n) => n - 1); }, desc: "pick a / command", group: "Chat" },
      { key: "down", cmd: () => { setMoved((n) => n + 1); }, desc: "pick a / command", group: "Chat" },
    ] },
    // Otherwise, from the input's first or last line, they go through past prompts.
    { enabled: () => talking() && m.typing() && !slash().length, bindings: [
      { key: "up", cmd: () => recall(-1), desc: "past prompts", group: "Chat" },
      { key: "down", cmd: () => recall(1), desc: "past prompts", group: "Chat" },
    ] },
    // Terminals send no image bytes in a paste, so ctrl+v reads the clipboard for one.
    { enabled: () => m.typing(), bindings: [
      { key: keys.pasteImage, cmd: () => { void pasteInto(""); }, desc: "paste an image", group: "Anywhere" },
    ] },
    // In the chat's input, ? shows the keys only while the input is empty. Otherwise it types.
    { enabled: () => talking() && s.focus === "input", bindings: [
      { key: keys.showKeys, cmd: () => { if (input?.plainText) return false; setHelp(true); }, desc: "this list", group: "Anywhere" },
    ] },
    // The chat's scrolling keys, with its input focused or left, and the Orbit tab's input.
    { enabled: () => s.screen === "chat" || (talking() && m.typing()), bindings: [
      { key: keys.halfPageUp, cmd: () => { if (drafting() || !chat) return false; chat.scrollBy(-Math.max(1, Math.floor(chat.height / 2))); } },
      { key: keys.halfPageDown, cmd: () => { if (drafting() || !chat) return false; chat.scrollBy(Math.max(1, Math.floor(chat.height / 2))); } },
      { key: keys.pageUp, cmd: () => { if (!chat) return false; chat.scrollBy(-chatPage()); } },
      { key: keys.pageDown, cmd: () => { if (!chat) return false; chat.scrollBy(chatPage()); } },
      { key: keys.scrollToBottom, cmd: () => { if (drafting() || !chat) return false; chat.scrollTo(Infinity); } },
      { key: keys.scrollToTop, cmd: () => { if (drafting() || !chat) return false; chat.scrollTo(0); } },
      // Cmd+arrows don't type, so they scroll with text in the input too. They arrive as super only from a terminal that passes cmd through.
      { key: "super+up", cmd: () => { if (!chat) return false; chat.scrollTo(0); } },
      { key: "super+down", cmd: () => { if (!chat) return false; chat.scrollTo(Infinity); } },
    ] },
    // esc closes the / list first, then leaves the input. A picker or view that's open takes esc before this.
    { enabled: () => s.screen === "chat" && m.typing(), bindings: [
      { key: "escape", cmd: () => (slash().length ? void setDismissed(true) : m.setFocus("rail")), desc: "leave the input", group: "Chat" },
    ] },
    { enabled: chatLeft, bindings: [
      { key: keys.scrollDown, cmd: () => chat?.scrollBy(CHAT_STEP), desc: "scroll a few lines", group: "Chat" },
      { key: keys.scrollUp, cmd: () => chat?.scrollBy(-CHAT_STEP), desc: "scroll a few lines", group: "Chat" },
      { key: keys.startTyping, cmd: () => m.setFocus("input"), desc: "back to typing", group: "Chat" },
      { key: "return", cmd: () => m.setFocus("input"), desc: "back to typing", group: "Chat" },
      { key: jump.key, cmd: jumpToTop },
      { key: keys.jumpToLatest, cmd: () => chat?.scrollTo(Infinity) },
    ] },
    { enabled: () => !m.typing(), bindings: [
      { key: keys.showKeys, cmd: () => setHelp(true) },
    ] },
    // The key list names the Tasks keys from TASK_KEYS.
    { enabled: reading, bindings: [
      { key: keys.nextTask, cmd: () => moveDown(1) },
      { key: keys.previousTask, cmd: () => moveDown(-1) },
      { key: "down", cmd: () => moveDown(1) },
      { key: "up", cmd: () => moveDown(-1) },
      { key: keys.openMarked, cmd: pickOrOpen },
      { key: keys.halfPageDown, cmd: () => scroller()?.scrollBy(Math.max(1, Math.floor(scroller()!.height / 2))) },
      { key: keys.halfPageUp, cmd: () => scroller()?.scrollBy(-Math.max(1, Math.floor(scroller()!.height / 2))) },
      { key: keys.pageUp, cmd: () => scroller()?.scrollBy(-Math.max(1, scroller()!.height)) },
      { key: keys.pageDown, cmd: () => scroller()?.scrollBy(Math.max(1, scroller()!.height)) },
      { key: keys.scrollToTop, cmd: () => scroller()?.scrollTo(0) },
      { key: keys.scrollToBottom, cmd: () => scroller()?.scrollTo(Infinity) },
      { key: "super+up", cmd: () => scroller()?.scrollTo(0) },
      { key: "super+down", cmd: () => scroller()?.scrollTo(Infinity) },
      { key: keys.toggleDone, cmd: () => m.toggleDone() },
      { key: keys.toggleQuiet, cmd: () => m.toggleQuiet() },
      { key: keys.openWalkthrough, cmd: toggleWalkthrough },
      { key: keys.commentOnLine, cmd: startPicking },
      { key: keys.openCost, cmd: toggleCost },
      { key: keys.openOrbit, cmd: openOrbit },
      { key: keys.expandDock, cmd: toggleLead },
      { key: keys.approve, cmd: () => decide("approve") },
      { key: keys.reject, cmd: () => decide("reject") },
      { key: keys.runChecksAgain, cmd: () => decide("again") },
      // Only a repo with lifecycles: has the key.
      ...(s.lifecycles ? [{ key: keys.switchLifecycle, cmd: openPicker }] : []),
      { key: keys.reply, cmd: reply },
      { key: "return", cmd: reply },
      { key: keys.openEditor, cmd: openEditor },
      { key: "/", cmd: replyCommand },
      { key: "escape", cmd: () => (s.breakdown ? m.toggleBreakdown() : s.walkOpen ? m.toggleWalkthrough() : s.highlight ? m.setHighlight(undefined) : narrow() ? m.list() : m.openTab("chat")) },
    ] },
    { enabled: picking, bindings: [
      ...Array.from({ length: PICKS }, (_, i) => ({ key: String(i + 1), cmd: () => pick(i) })),
      { key: "escape", cmd: () => m.closePicker() },
    ] },
    // On a question its option letters answer it. This layer is after the reading one, so it gets those keys first.
    { enabled: reading, bindings: [..."abcdefghijklmnopqrstuvwxyz"].filter((k) => !NEVER_ANSWER.includes(k)).map((key) => ({ key, cmd: () => answerQuestion(key) })) },
    // The narrow Tasks tab is the list at full width: the rail's keys, with esc back to the chat.
    { enabled: listing, bindings: [
      { key: "up", cmd: () => moveTask(-1) },
      { key: "down", cmd: () => moveTask(1) },
      { key: keys.previousTask, cmd: () => moveTask(-1) },
      { key: keys.nextTask, cmd: () => moveTask(1) },
      { key: "return", cmd: openCurrent },
      { key: "space", cmd: openCurrent },
      { key: keys.toggleDone, cmd: () => m.toggleDone() },
      { key: keys.openOrbit, cmd: openOrbit },
      { key: "escape", cmd: () => m.openTab("chat") },
    ] },
    { enabled: () => s.screen === "tasks" && s.replying, bindings: [
      { key: "escape", cmd: () => (s.comment ? m.stopTyping() : slash().length ? void setDismissed(true) : m.setReplying(false)) },
    ] },
    // Before the picking keys, which win if yours is one of them.
    { enabled: () => s.screen === "tasks" && s.walkOpen && !!s.comment && !s.replying, bindings: [{ key: keys.openEditor, cmd: openEditor }] },
    // Picking a line to comment on takes the thread's keys, or the walkthrough's.
    { enabled: () => s.screen === "tasks" && !!s.comment && !s.replying, bindings: [
      { key: "j", cmd: () => movePick(1) },
      { key: "k", cmd: () => movePick(-1) },
      { key: "down", cmd: () => movePick(1) },
      { key: "up", cmd: () => movePick(-1) },
      { key: "return", cmd: writeNote },
      { key: "escape", cmd: () => m.stopComment() },
    ] },
    // The Orbit tab's own keys, while the input isn't focused.
    { enabled: () => s.screen === "orbit" && !m.typing(), bindings: [
      { key: keys.orbitLeft, cmd: () => moveOrbit("left"), desc: "task to the left", group: "Orbit" },
      { key: keys.orbitDown, cmd: () => moveOrbit("down"), desc: "task below", group: "Orbit" },
      { key: keys.orbitUp, cmd: () => moveOrbit("up"), desc: "task above", group: "Orbit" },
      { key: keys.orbitRight, cmd: () => moveOrbit("right"), desc: "task to the right", group: "Orbit" },
      { key: "up", cmd: () => moveOrbit("up") },
      { key: "down", cmd: () => moveOrbit("down") },
      { key: "return", cmd: openOrbitTask, desc: "open a task's thread", group: "Orbit" },
      { key: "space", cmd: openOrbitTask },
      { key: keys.openCost, cmd: () => orbitThen(toggleCost), desc: "tokens and models by stage", group: "Orbit" },
      { key: keys.openReview, cmd: () => orbitThen(toReviews), desc: "open the newest reviews", group: "Orbit" },
      { key: keys.startTyping, cmd: () => m.setFocus("input"), desc: "type to the orchestrator", group: "Orbit" },
      { key: "escape", cmd: () => m.openTab("chat"), desc: "back to the chat", group: "Orbit" },
    ] },
    { enabled: () => s.screen === "orbit" && m.typing(), bindings: [
      { key: "escape", cmd: () => m.setFocus("rail") },
    ] },
    // Last, so it takes tab before an action that has it.
    { enabled: () => m.typing() && slash().length > 0, bindings: [{ key: "tab", cmd: complete }] },
  ];
  // The current screen's own keys, then Anywhere. Tasks has a layout of its own.
  const helpGroups = () => s.screen === "tasks" ? taskKeyList(!!s.lifecycles) : keyList(layers, {
    Chat: [...INPUT_HELP, [joinKeys([keyOf("halfPageUp"), keyOf("halfPageDown")]), "scroll half a page"], [joinKeys([keyOf("pageUp"), keyOf("pageDown")]), "scroll a page"], ["cmd+up/down", "top or latest"], [joinKeys([keyOf("scrollToTop"), keyOf("jumpToTop")]), "scroll to top"], [joinKeys([keyOf("scrollToBottom"), keyOf("jumpToLatest")]), "scroll to latest"]],
  }, [s.screen === "orbit" ? "Orbit" : "Chat", "Anywhere"]);
  const keymap = createDefaultOpenTuiKeymap(renderer);
  const disposers = [
    // Any key but its letter ends a doubled jumpToTop, even one a picker or view takes.
    keymap.intercept("key", ({ event: e }) => { if (!isLetterPress(e, jump.key)) gPending = false; }, { priority: 130 }),
    // Any key closes the key list, and does nothing else. Ctrl+C still counts toward quitting.
    // The /model and /agents picker, a task's too, takes every key while it's open: the arrows, tab, digits and enter act, esc closes it, the rest do nothing.
    keymap.intercept("key", (ctx) => {
      if (!m.state.modelPicker || (ctx.event.ctrl && ctx.event.name === "c")) return;
      const name = ctx.event.name;
      if (name === "up") m.moveModelPicker(-1);
      else if (name === "down") m.moveModelPicker(1);
      else if (name === "left") m.closePickerModels();
      else if (name === "right") m.openPickerModels();
      else if (name === "tab") m.cycleModelEffort(ctx.event.shift ? -1 : 1);
      else if (/^[1-9]$/.test(name)) m.jumpModelPicker(Number(name));
      else if (name === "escape") m.closeModelPicker();
      else if (name === "return" || name === "enter") {
        if (m.state.modelPicker.view !== "models") m.openPickerModels();
        else {
          const pick = m.enterPickerRow();
          if (pick) { m.closeModelPicker(); props.onPick?.(pick); }
        }
      }
      ctx.consume();
    }, { priority: 110 }),
    // The /resume picker takes every key too: ↑/↓ move, enter resumes, esc closes.
    keymap.intercept("key", (ctx) => {
      const p = m.state.resumePicker;
      if (!p || (ctx.event.ctrl && ctx.event.name === "c")) return;
      const name = ctx.event.name;
      if (name === "up") m.moveResumePicker(-1);
      else if (name === "down") m.moveResumePicker(1);
      else if (name === "escape") m.closeResumePicker();
      else if (name === "return" || name === "enter") {
        const pick = p.chats[p.row];
        if (pick) { m.closeResumePicker(); props.onResume?.(pick.acp); }
      }
      ctx.consume();
    }, { priority: 110 }),
    // The code view takes every key: c copies, esc closes, and a tall block scrolls.
    keymap.intercept("key", (ctx) => {
      const shown = code();
      if (!shown || (ctx.event.ctrl && ctx.event.name === "c")) return;
      const e = ctx.event, name = e.name;
      if (name === "escape") setCode(undefined);
      else if (name === "c" && !e.ctrl && !e.meta) copyOut("blocks" in shown ? blockText(shown.blocks) : shown.lines.join("\n"));
      else {
        const step = name === "down" || name === "j" ? 1 : name === "up" || name === "k" ? -1 : 0;
        if (step && !e.ctrl && !e.meta) setCodeScroll((n) => Math.min(codeFit(codeRowsShown().length, dims().height).max, Math.max(0, n + step)));
      }
      ctx.consume();
    }, { priority: 120 }),
    // An open question's picker takes its keys before the rest: the arrows, enter, and every key on the row you write on. In a thread, j and k and the option letters too.
    keymap.intercept("key", (ctx) => { if (pickerKey(ctx.event)) ctx.consume(); }, { priority: 90 }),
    keymap.intercept("key", (ctx) => {
      if (!help() || (ctx.event.ctrl && ctx.event.name === "c")) return;
      const fit = helpFit(helpGroups(), dims().width, dims().height);
      const step = ctx.event.name === "down" || ctx.event.name === "j" ? 1 : ctx.event.name === "up" || ctx.event.name === "k" ? -1 : 0;
      if (fit.tall && step && !ctx.event.ctrl && !ctx.event.meta) {
        setHelpScroll((n) => Math.min(fit.max, Math.max(0, n + step)));
        ctx.consume();
        return;
      }
      setHelp(false);
      ctx.consume();
    }, { priority: 100 }),
    ...layers.map((l) => keymap.registerLayer({ enabled: l.enabled, bindings: l.bindings.map(({ key, cmd, desc, group }) => (desc && group ? { key, cmd, desc, group } : { key, cmd })) })),
  ];
  onCleanup(() => { for (const d of disposers) d(); });

  const mdStyle = createMarkdownStyle();
  // The counts change only when a task does, so they're memos: the spinner's tick reads them without walking the tasks.
  const counts = createMemo(() => ({ running: s.tasks.filter((t) => t.status === "working").length, queued: s.tasks.filter((t) => t.status === "queued").length }));
  // One timer turns the spinner in the header while tasks are working.
  const [spin, setSpin] = createSignal(0);
  const spinTimer = setInterval(() => { if (counts().running || s.reloading || s.screen === "orbit") setSpin((n) => (n + 1) % spinnerFrames.length); }, 80);
  onCleanup(() => clearInterval(spinTimer));
  // The rule's left end says where a reply goes: a thread's, or on the chat the open plan question. The status shrinks to leave it room.
  const replyLabel = () => (s.comment?.typing && openedTask() ? commentLabel(openedTask()!.id) : talking() ? (s.plan && !bang() ? " plan question open " : "") : openedTask() ? ruleLabel(openedTask()!.id, recipientOf(openedTask()!, props.autonomy?.(), !!m.current() && isQuestion(m.current()!))) : "");
  // Past one line, the rule says how many lines the input has.
  const status = () => ruleStatus(chatWidth() - 4 - (replyLabel() ? replyLabel().length + 4 : 0), s.tokens, s.agent ?? props.agent, s.context);
  /** The header's right end: the run state, the run's tokens, and ? keys. It takes what room the tabs leave. */
  const tabsWidth = () => Bun.stringWidth(" Chat ") + Bun.stringWidth(" Tasks" + (groups().waiting.length ? " " + icons.needsYou + " " + groups().waiting.length : "") + " ") + Bun.stringWidth(" Orbit ");
  /** The header's tap target for the rail, so a phone needs no ctrl+r: on small screens that can show it. */
  const railIcon = () => s.screen !== "orbit" && dims().width >= RAIL_MIN_COLUMNS && railSize(dims().width) === "small";
  // The icon, a space either side of it to click, and one more before what follows.
  const railIconWidth = () => (railIcon() ? 4 : 0);
  const runState = createMemo(() => headerRun(dims().width - 2 - tabsWidth() - railIconWidth() - Bun.stringWidth(keyOf("showKeys") + " keys") - 2, {
    tokens: s.run.tokens, budget: s.run.budget, halted: s.halted, reloading: s.reloading, outOfDate: s.outOfDate, spinner: spinnerFrames[spin()]!,
  }));
  const ruleColour = () => (!m.typing() ? colour.faint : s.screen === "tasks" || bang() ? colour.needsYou : tint());
  // Short notices about what you just did sit on the input's rule, where you're looking.
  // A notice about what you just did takes the rule's place for a moment.
  // Too narrow for the rail says so in full, or short where the reply label leaves less room.
  const narrowNotice = () => {
    const long = "the terminal needs 96 columns to show tasks";
    const room = chatWidth() - 4 - (replyLabel() ? replyLabel().length + 4 : 0);
    return long.length <= room ? long : "tasks need 96 columns";
  };
  const notice = () => (armed() ? "ctrl+c again to quit" : copied() ? "copied" : tooNarrow() ? narrowNotice() : s.hint ? clip(s.hint, chatWidth() - 4 - (replyLabel() ? replyLabel().length + 4 : 0)) : undefined);
  createEffect(on(() => s.hint, (hint) => {
    if (!hint) return;
    const timer = setTimeout(() => m.setHint(undefined), HINT_MS);
    onCleanup(() => clearTimeout(timer));
  }));

  return (
    <MarkdownStyle.Provider value={mdStyle}>
    <OpenUrl.Provider value={props.onOpenUrl}>
    <box flexDirection="column" width="100%" height="100%" onMouseDown={keepInput}>
      <Show when={tooSmall()}>
        <box flexGrow={1} alignItems="center" justifyContent="center">
          <text fg={colour.dim} wrapMode="none">{clip(`Make the terminal at least ${MIN_COLUMNS} × ${MIN_ROWS}`, dims().width)}</text>
        </box>
      </Show>
      {/* Hidden, not unmounted, so what you typed and where you scrolled is there when the terminal grows. */}
      <box flexDirection="column" flexGrow={1} visible={!tooSmall()}>
      <box flexDirection="row" height={1} flexShrink={0} paddingLeft={1} paddingRight={1}>
        <Tab label="Chat" active={s.screen === "chat"} onClick={() => m.openTab("chat")} />
        {/* Everything waiting needs a decision from you, so the count is red. */}
        <Tab label="Tasks" count={groups().waiting.length} active={s.screen === "tasks"} onClick={() => m.openTab("tasks", narrow())} />
        <Tab label="Orbit" active={s.screen === "orbit"} onClick={() => m.openTab("orbit")} />
        <box flexGrow={1} />
        <Show when={railIcon()}>
          {/* preventDefault: a click here takes the focus from nothing, so a reply being typed stays typed into. */}
          <box flexShrink={0} paddingLeft={1} paddingRight={1} marginRight={1} onMouseDown={(e: MouseEvent) => { if (e.button !== 0) return; e.preventDefault(); toggleRail(); }}>
            <text fg={colour.dim} wrapMode="none">◧</text>
          </box>
        </Show>
        <RunState parts={runState()} />
        <Show when={runState().length}><text>{"  "}</text></Show>
        <Keys keys={[[keyOf("showKeys"), "keys"]]} />
      </box>

      <box flexDirection="row" flexGrow={1}>
        <box flexDirection="column" flexGrow={1} paddingLeft={1} paddingRight={1}>
          <Show when={s.screen === "orbit"}>
            <OrbitView groups={groups()} selected={orbitSelected()} asks={asks()} lifecycles={s.lifecycles} tick={spin()} spin={spinnerFrames[spin()]} width={chatWidth()} height={Math.max(4, dims().height - 4 - Math.min(inputLines(), MAX_INPUT_LINES) - 1)} doneAt={doneAt} onSpots={(p) => { orbitSpots = p; }} />
          </Show>
          {/* Hidden, not unmounted, so the chat and the open thread are where you left them. */}
          <box flexDirection="column" flexGrow={1} flexShrink={1} minHeight={0} visible={s.screen !== "orbit"}>
          <Show when={under() !== "chat"}>
            <Show when={!listing()} fallback={
              <Rail groups={groups()} tasks={s.tasks} asks={asks()} selected={current()} showDone={s.showDone} width={dims().width - 2} wide={true} spinner={spinnerFrames[spin()]} onOpen={openTask} onOpenUrl={props.onOpenUrl} />
            }>
              <box flexGrow={1} flexShrink={1} minHeight={0} flexDirection="column">
                <Show when={openedTask()} fallback={<text fg={colour.dim} marginTop={1}>{s.tasks.length ? (allDone() ? `Every task is done. ${keyOf("toggleDone")} shows the done tasks.` : `Pick a task. ${keyOf("nextTask")}/${keyOf("previousTask")} moves between them.`) : `No tasks yet. Plan with the orchestrator. ${keyOf("nextTab")} goes back to the chat.`}</text>}>
                  {(t) => (
                    <>
                      <ThreadHeader task={t()} message={m.current()} agent={(live(t()) && !viewing()) || t().status === "done" || t().status === "dropped" ? undefined : props.agentFor?.(t())} width={chatWidth()} position={showPanel() ? undefined : position()} lifecycle={lifecycle()?.name} onOpenUrl={props.onOpenUrl} />
                      <ThreadScroll model={m} taskId={t().id} live={live(t()) ? t() : undefined} agent={props.agentFor?.(t())} width={chatWidth()} visible={!viewing()} onOpenUrl={props.onOpenUrl} onPress={pressItem} onReviews={toReviews} ref={(el) => { threadScroll = el; el.content.on("resize", landAgain); }} />
                      {/* The thread stays mounted under it, so it comes back where you left it. */}
                      <Show when={s.breakdown}><Breakdown task={t()} width={chatWidth()} /></Show>
                      <Show when={s.walkOpen}><WalkthroughView steps={walkSteps()} width={chatWidth()} at={s.comment?.at} ref={(el) => (walkScroll = el)} /></Show>
                    </>
                  )}
                </Show>
              </box>
              <Show when={openedTask()}>
                {(t) => (
                  <Show when={!viewing()}>
                    <Show when={!picking()} fallback={<LifecyclePicker view={lifecycle()!} width={chatWidth()} />}>
                      <Dock task={t()} message={m.current()} events={s.threads[t().id]} width={chatWidth()} lifecycle={lifecycle()} autonomy={props.autonomy?.()} expanded={!!m.current() && s.leadOpen === m.current()!.id} folded={s.replying} pick={pickView()} />
                    </Show>
                  </Show>
                )}
              </Show>
              <Show when={!picking()} fallback={
                <box flexShrink={0} marginTop={1}><Keys dim keys={[[lifecycle()!.others.length > 1 ? "1-" + Math.min(PICKS, lifecycle()!.others.length) : "1", "pick"], ["esc", "cancel"]]} /></box>
              }>
                <AnswerKeys highlighted={!!s.highlight && !viewing()} comment={s.comment} message={m.current()} task={openedTask()} autonomy={props.autonomy?.()} width={chatWidth()} lifecycle={lifecycle()} writing={!!asked() && pickAt() === asked()!.asked.rows.length} />
              </Show>
            </Show>
          </Show>
            <scrollbox ref={(el: ScrollBoxRenderable) => { chat = el; el.focusable = false; el.verticalScrollBar.on("change", settleLater); el.onSizeChange = settleLater; el.renderAfter = () => queueMicrotask(findPlan); }} flexGrow={1} flexShrink={1} minHeight={0} stickyScroll stickyStart="bottom" visible={under() === "chat"} verticalScrollbarOptions={{ visible: false }}>
              <Show when={s.items.length === 0}><Welcome width={linesWidth()} setupHint={s.setupHint} /></Show>
              <box flexShrink={0} height={rowsAbove()} />
              <For each={mountedIndexes()}>
                {(i) => {
                  const sec = createMemo(() => sections()[i]!);
                  return (
                    <box flexDirection="column" flexShrink={0} marginTop={1} ref={(el: Renderable) => { sectionOf.set(el, i); el.onSizeChange = () => measure(i, el); }}>
                      <SectionLine name={speakerName[sec().who]} fg={speakerColour(sec().who)} at={sectionAt(sec().entries)} parts={sectionParts(i)} width={linesWidth()} first />
                      <box paddingLeft={2} flexDirection="column">
                        <Index each={sec().entries}>{(e, j) => <ChatLine entry={e()} prev={sec().entries[j - 1]} model={m} tools={toolsOf} width={linesWidth() - 2} pick={pickView()} hint={newestFold()?.at === e().at ? newestFold()!.block : undefined} questionHint={newestFold()?.at === e().at} />}</Index>
                        <Show when={s.busy && i === sections().length - 1}><Spinner label="thinking" marginTop={sec().entries.length ? 1 : 0} /></Show>
                      </box>
                    </box>
                  );
                }}
              </For>
              <box flexShrink={0} height={rowsBelow()} />
              <Show when={s.helpers.length}>
                <box flexDirection="column" flexShrink={0} marginTop={1} paddingLeft={2}>
                  <For each={s.helpers}>{(h) => <HelperLine helper={h} width={linesWidth() - 2} />}</For>
                </box>
              </Show>
            </scrollbox>
            {/* Drawn over the chat's top row, so the lines you're reading don't move when it comes and goes. */}
            <Show when={s.screen === "chat" && planAway() && s.plan}>
              {(q) => (
                <box id="plan-pin" position="absolute" top={0} left={0} width={linesWidth()} height={1} zIndex={1} backgroundColor={colour.background}
                  onMouseDown={(e: MouseEvent) => { if (e.button !== 0) return; e.preventDefault(); toPlan(); }} onMouseScroll={(e: MouseEvent) => { chat?.processMouseEvent(e); e.stopPropagation(); }}>
                  <text fg={colour.text} wrapMode="none" selectable={false}>
                    <span style={{ fg: colour.needsYou }}>{icons.needsYou}</span>{" " + clip(planLine(q().text), linesWidth() - iconWidth(icons.needsYou) - 1)}
                  </text>
                </box>
              )}
            </Show>
          </box>
          <Show when={queued()}>
            {(q) => (
              <box id="queued-message" flexDirection="column" flexShrink={0} paddingLeft={2}>
                <Show when={q().hidden}><text fg={colour.dim} wrapMode="none">{`↑ ${q().hidden} more line${q().hidden === 1 ? "" : "s"}`}</text></Show>
                <Index each={q().lines}>{(l) => <text fg={colour.dim} wrapMode="none">{l() || " "}</text>}</Index>
              </box>
            )}
          </Show>
          <Show when={slash().length}>
            <box id={overlayId(s.screen === "tasks" ? "slash-task" : "slash")} flexDirection="column" flexShrink={0}>
              <Index each={slashShown().rows}>
                {(c) => (
                  <text wrapMode="none" fg={colour.text}>
                    <span style={{ fg: stageColour.plan }}>{c().on ? "›" : " "}</span>
                    <span style={{ fg: c().on ? stageColour.plan : colour.dim }}>{c().name}</span>
                    <span style={{ fg: c().on ? colour.text : colour.dim }}>{c().desc}</span>
                  </text>
                )}
              </Index>
              <Show when={slashShown().more}>
                <text wrapMode="none" fg={colour.dim}>{clip(` … ${slashShown().more} more, type to narrow`, chatWidth())}</text>
              </Show>
            </box>
          </Show>
          <box height={Math.min(inputLines(), MAX_INPUT_LINES) + 1} flexDirection="column" flexShrink={0}
            onMouseDown={() => { if (talking()) m.setFocus("input"); else void reply(); }}>
            {/* A box takes one top title, so the rule is two boxes side by side: the reply label, then the status. */}
            <box flexDirection="row" height={1} flexShrink={0}>
              <Show when={replyLabel()}>
                <box width={replyLabel().length + 4} flexShrink={0} border={["top"]} borderColor={ruleColour()} title={replyLabel()} titleColor={s.replying || talking() || bang() ? colour.needsYou : colour.dim} />
              </Show>
              <box flexGrow={1} border={["top"]} borderColor={ruleColour()} title={" " + (notice() ?? status()) + " "} titleAlignment="right" titleColor={armed() || bang() ? colour.needsYou : colour.dim} />
            </box>
            <textarea
              ref={(el: TextareaRenderable) => (input = el)}
              focused={m.typing()}
              textColor={m.typing() ? colour.text : colour.dim}
              focusedTextColor={colour.text}
              cursorColor={colour.text}
              placeholderColor={colour.dim}
              keyBindings={inputKeys}
              placeholder={!talking()
                ? ""
                : s.planning ? "Tell the orchestrator what to build" : "Message the orchestrator"}
              onPaste={onPaste}
              onContentChange={onEdit}
              onCursorChange={() => setCursor(input?.cursorOffset ?? 0)}
              onSizeChange={measureInput}
              onSubmit={send}
            />
          </box>
        </box>

        <Show when={showPanel()}>
          <box width={rail()} flexDirection="column" border={["left"]} borderColor={colour.faint} paddingLeft={1} paddingRight={1}>
            <Rail groups={groups()} tasks={s.tasks} asks={asks()} selected={railSelected()} showDone={s.showDone} width={rail() - 3} wide={true} spinner={spinnerFrames[spin()]} onOpen={openTask} onOpenUrl={props.onOpenUrl} />
          </box>
        </Show>
      </box>

      <Show when={s.modelPicker}>{(p) => <Picker picker={p()} width={dims().width} height={dims().height} />}</Show>
      <Show when={s.resumePicker}>{(p) => <ResumePicker picker={p()} width={dims().width} height={dims().height} />}</Show>
      <Show when={code()}><CodeView rows={codeRowsShown()} heading={codeHeading()} width={dims().width} height={dims().height} scroll={codeScroll()} /></Show>
      <Show when={help()}><Help scroll={helpScroll()} groups={helpGroups()} width={dims().width} height={dims().height} id={s.screen === "orbit" ? "keys-orbit" : s.screen === "tasks" ? "keys-tasks" : showPanel() ? "keys-chat-rail" : "keys-chat"} /></Show>
      </box>
    </box>
    </OpenUrl.Provider>
    </MarkdownStyle.Provider>
  );
}
