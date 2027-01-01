// A walkthrough's diff lines: line number, sign, a green or red background, syntax colours and the changed words.
// Orbit draws them itself, one row a line, so the walkthrough and the line picker draw a line the same way.
// The syntax colours are shared with the chat's code blocks, which CodeBlock in app.tsx draws.
import {
  getTreeSitterClient,
  infoStringToFiletype,
  pathToFiletype,
  TextAttributes,
  type SimpleHighlight,
  type TextRenderable,
} from "@opentui/core";
import { createMemo, createSignal, For, Index, type Accessor } from "solid-js";
import { log } from "../log.ts";
import type { WalkthroughBlock } from "../tasks/results/walkthrough.ts";
import type { Highlighter, Parsers } from "./parsers.ts";
import { colour, mix, readable, stageColour, syntaxColour } from "./theme.ts";
import { clip, drawnCode, trimmedCode } from "./tools.ts";

/** The languages OpenTUI brings a parser for. */
const BUILT_IN = new Set(["typescript", "typescriptreact", "javascript", "javascriptreact", "markdown", "zig"]);

/** The parsers Orbit downloads. Undefined while tui.downloadParsers is off. */
let downloaded: Parsers | undefined;
export function setParsers(parsers: Parsers | undefined) {
  downloaded = parsers;
}

/** What highlights a filetype, once its parser is ready. Undefined for one with no parser. */
const highlighterFor = async (filetype: string): Promise<Highlighter | undefined> =>
  BUILT_IN.has(filetype) ? getTreeSitterClient() : downloaded?.(filetype);

/** A line's code as it's drawn, without its sign. */
const codeOf = (line: string) => drawnCode(line.slice(1));

/** A part of a line, from and to in its code. */
export type Range = [from: number, to: number];

/** Words, runs of space and single other characters. */
const tokens = (s: string) => s.match(/[\p{L}\p{N}_]+|\s+|./gu) ?? [];
const inked = (s: string) => s.replace(/\s/g, "").length;

/** The words two lines don't share, as ranges in each. Undefined when they share too little for one to replace the other. */
function wordDiff(a: string, b: string): [Range[], Range[]] | undefined {
  const x = tokens(a),
    y = tokens(b);
  if (x.length * y.length > 250_000) return undefined;
  // The longest common run of tokens, filled from the end.
  const best = Array.from({ length: x.length + 1 }, () => new Uint16Array(y.length + 1));
  for (let i = x.length - 1; i >= 0; i--)
    for (let j = y.length - 1; j >= 0; j--)
      best[i]![j] = x[i] === y[j] ? best[i + 1]![j + 1]! + 1 : Math.max(best[i + 1]![j]!, best[i]![j + 1]!);
  const keptX = new Set<number>(),
    keptY = new Set<number>();
  let same = 0;
  for (let i = 0, j = 0; i < x.length && j < y.length; ) {
    if (x[i] === y[j]) {
      same += inked(x[i]!);
      keptX.add(i++);
      keptY.add(j++);
    } else if (best[i + 1]![j]! >= best[i]![j + 1]!) i++;
    else j++;
  }
  if ((2 * same) / (inked(a) + inked(b) || 1) < 0.4) return undefined;
  const ranges = (list: string[], kept: Set<number>) => {
    const out: Range[] = [];
    let at = 0;
    list.forEach((t, i) => {
      if (!kept.has(i)) {
        const last = out.at(-1);
        if (last?.[1] === at) last[1] += t.length;
        else out.push([at, at + t.length]);
      }
      at += t.length;
    });
    return out;
  };
  return [ranges(x, keptX), ranges(y, keptY)];
}

/**
 * The changed words of each line that was replaced, by the line's index. In each change, a removed line is paired with
 * the first added line, past the last one paired, that shares enough with it.
 */
export function changedWords(lines: string[]): Map<number, Range[]> {
  const out = new Map<number, Range[]>();
  for (let i = 0; i < lines.length; ) {
    if (!lines[i]!.startsWith("-")) {
      i++;
      continue;
    }
    let added = i;
    while (lines[added]?.startsWith("-")) added++;
    let end = added;
    while (lines[end]?.startsWith("+")) end++;
    for (let from = added; i < added; i++) {
      for (let j = from; j < end; j++) {
        const words = wordDiff(codeOf(lines[i]!), codeOf(lines[j]!));
        if (!words) continue;
        out.set(i, words[0]);
        out.set(j, words[1]);
        from = j + 1;
        break;
      }
    }
    i = end;
  }
  return out;
}

/** A highlighted part of a line, with its tree-sitter group. */
export type Mark = [from: number, to: number, group: string];

/** Lines of code highlighted as one text, by the line's index. Undefined when the filetype has no parser, or it can't be loaded. */
async function highlightCode(code: string[], filetype: string): Promise<Mark[][] | undefined> {
  const client = await highlighterFor(filetype);
  if (!client) return undefined;
  const r = await client.highlightOnce(code.join("\n"), filetype);
  // A parser that can't be loaded comes back as a warning.
  const error = r.error ?? r.warning;
  if (error) log("tui", "highlight_failed", { filetype, error });
  if (!r.highlights) return undefined;
  // The widest first, so a narrower part inside it wins. Parts as wide keep the query's order, where the later wins.
  const found: SimpleHighlight[] = [...r.highlights].sort((a, b) => b[1] - b[0] - (a[1] - a[0]));
  const starts: number[] = [];
  let at = 0;
  for (const line of code) {
    starts.push(at);
    at += line.length + 1;
  }
  const out: Mark[][] = code.map(() => []);
  for (const [from, to, group] of found) {
    // The last line that starts at or before the part.
    let lo = 0,
      hi = starts.length - 1;
    while (lo < hi) {
      const mid = (lo + hi + 1) >> 1;
      if (starts[mid]! <= from) lo = mid;
      else hi = mid - 1;
    }
    for (let i = lo; i < starts.length && starts[i]! < to; i++) {
      const start = Math.max(0, from - starts[i]!),
        end = Math.min(code[i]!.length, to - starts[i]!);
      if (start < end) out[i]!.push([start, end, group]);
    }
  }
  return out;
}

/**
 * Each diff line's syntax, by the line's index. The old side and the new side are each highlighted whole, since a line such as
 * one inside a multi-line string can't be coloured from its own text.
 */
async function highlight(lines: string[], filetype: string): Promise<Mark[][]> {
  const out: Mark[][] = lines.map(() => []);
  // Context lines are on both sides, and take the new side's colours.
  for (const sign of ["-", "+"]) {
    const side = lines.flatMap((l, i) => (l.startsWith(sign) || l.startsWith(" ") ? [i] : []));
    const marks = await highlightCode(
      side.map((i) => codeOf(lines[i]!)),
      filetype,
    );
    if (!marks) continue;
    side.forEach((i, k) => {
      if (sign === "+" || lines[i]!.startsWith("-")) out[i] = marks[k]!;
    });
  }
  return out;
}

/** The syntax of each code block drawn so far, the one drawn last at the end, so drawing one again doesn't highlight it again. */
const codeSeen = new Map<string, Accessor<Mark[][] | undefined>>();
const CODE_SEEN = 500;

/**
 * The syntax of a fenced code block, by the line's index. It reads a signal: undefined at first, and for good when the
 * language has no parser. A block that's still `growing` isn't highlighted, since the next chunk would do it again.
 */
export function codeSyntax(lang: string | undefined, lines: string[], growing = false): Mark[][] | undefined {
  const filetype = lang && infoStringToFiletype(lang);
  const code = trimmedCode(lines).map(drawnCode);
  if (!filetype || !code.length) return undefined;
  const key = JSON.stringify([filetype, code]);
  let syntax = codeSeen.get(key);
  if (!syntax) {
    if (growing) return undefined;
    const [marks, setMarks] = createSignal<Mark[][]>();
    syntax = marks;
    highlightCode(code, filetype).then(setMarks, (e) => log("tui", "highlight_failed", { filetype, error: String(e) }));
  }
  codeSeen.delete(key);
  codeSeen.set(key, syntax);
  if (codeSeen.size > CODE_SEEN) codeSeen.delete(codeSeen.keys().next().value!);
  return syntax();
}

type Block = { words: Map<number, Range[]>; syntax: Accessor<Mark[][] | undefined>; digits: number };

/** What each block drawn so far needs from all its lines, so picking a line draws it at once, as the view did. */
const seen = new Map<string, Block>();

function analyse(block: WalkthroughBlock): Block {
  const filetype = pathToFiletype(block.path);
  const key = JSON.stringify([filetype, block.lines, block.numbers]);
  const known = seen.get(key);
  if (known) return known;
  const [syntax, setSyntax] = createSignal<Mark[][]>();
  const made = {
    words: changedWords(block.lines),
    syntax,
    digits: block.numbers?.length ? String(Math.max(...block.numbers)).length : 0,
  };
  if (seen.size > 500) seen.clear();
  seen.set(key, made);
  if (filetype)
    highlight(block.lines, filetype).then(setSyntax, (e) =>
      log("tui", "highlight_failed", { filetype, error: String(e) }),
    );
  return made;
}

/** The colour of a tree-sitter group, or of the nearest group it's part of. */
function groupColour(group: string): string | undefined {
  for (let name = group; name; name = name.slice(0, name.lastIndexOf(".") + 1).slice(0, -1)) {
    const found = syntaxColour[name];
    if (found) return found;
  }
  return undefined;
}

/** The colour of each character in a line of code: its syntax's, else the text colour. */
function codeInk(length: number, marks: Mark[]): (string | undefined)[] {
  const fg: (string | undefined)[] = Array(length).fill(colour.text);
  for (const [from, to, group] of marks) {
    const c = groupColour(group);
    if (c) fg.fill(c, from, to);
  }
  return fg;
}

/** Text in one colour. */
export type Ink = { text: string; fg?: string };

/** A line of a code block as shown, in its syntax colours. `cut`: it ends with the `…` of a longer line, which is dim. */
export function codeInks(shown: string, marks: Mark[], cut: boolean): Ink[] {
  const fg = codeInk(shown.length, marks);
  if (cut) fg[shown.length - 1] = colour.dim;
  const out: Ink[] = [];
  for (let i = 0; i < shown.length; i++) {
    const last = out.at(-1);
    if (last && last.fg === fg[i]) last.text += shown[i]!;
    else out.push({ text: shown[i]!, fg: fg[i] });
  }
  return out;
}

type Part = { text: string; fg?: string; bg: string; attributes: number };

/**
 * One line of a block's diff. The gutter and the line number copy as nothing. A picked line is on the selection band
 * alone, with no diff background, so it can't pass for an added, removed or unchanged one.
 */
export function DiffLine(props: { block: WalkthroughBlock; index: number; width: number; picked?: boolean }) {
  const block = createMemo(() => analyse(props.block));
  const line = () => props.block.lines[props.index] ?? " ";
  const sign = () => line()[0];
  const tone = () => (sign() === "+" ? stageColour.merge : sign() === "-" ? colour.blocked : undefined);
  // With no background from the terminal there's nothing to tint, so the sign and number carry the colour alone.
  const tint = (t: number) => (tone() && colour.background ? mix(colour.background, tone()!, t) : "transparent");
  // A changed word is in the text colour: a syntax colour can be close to its strong tint, such as a green string on green.
  const strong = createMemo(() => {
    const bg = tint(0.45);
    return { bg, fg: bg === "transparent" || !colour.text ? colour.text : readable(colour.text, bg) };
  });
  const background = () => (props.picked ? (colour.band ?? colour.faint) : tint(0.18));
  const gutter = () => {
    const { digits } = block();
    return digits ? `│ ${String(props.block.numbers?.[props.index] ?? "").padStart(digits)} ` : "│ ";
  };
  const parts = createMemo(() => {
    const code = codeOf(line());
    const shown = clip(sign() + code, props.width - gutter().length);
    const marks = block().syntax()?.[props.index] ?? [];
    const fg = codeInk(code.length, marks);
    const word: boolean[] = Array(code.length).fill(false);
    if (!props.picked) for (const [from, to] of block().words.get(props.index) ?? []) word.fill(true, from, to);
    const out: Part[] = [];
    // The sign is the first character, so code starts at 1.
    for (let i = 0; i < shown.length; i++) {
      const cut = shown[i] === "…" && i === shown.length - 1 && shown !== sign() + code;
      const changed = i > 0 && !cut && word[i - 1];
      const next: Part = {
        text: shown[i]!,
        fg:
          i === 0 ? (tone() ?? colour.dim) : cut ? colour.dim : changed && colour.background ? strong().fg : fg[i - 1],
        bg: changed ? strong().bg : "transparent",
        attributes: changed && !colour.background ? TextAttributes.UNDERLINE : 0,
      };
      const last = out.at(-1);
      if (last && last.fg === next.fg && last.bg === next.bg && last.attributes === next.attributes)
        last.text += next.text;
      else out.push(next);
    }
    return out;
  });
  return (
    <box flexDirection="row" flexShrink={0} backgroundColor={background()}>
      <text
        ref={(el: TextRenderable) => {
          el.getSelectedText = () => "";
        }}
        fg={tone() ?? colour.dim}
        wrapMode="none"
        flexShrink={0}
      >
        {gutter()}
      </text>
      <text fg={colour.text} wrapMode="none" flexGrow={1}>
        <For each={parts()}>
          {(p) => <span style={{ fg: p.fg, bg: p.bg, attributes: p.attributes }}>{p.text}</span>}
        </For>
      </text>
    </box>
  );
}

/** A block's diff lines, every one, never wrapped. */
export function DiffBlock(props: { id?: string; block: WalkthroughBlock; width: number }) {
  return (
    <box id={props.id} flexDirection="column" flexShrink={0}>
      <Index each={props.block.lines}>{(_, i) => <DiffLine block={props.block} index={i} width={props.width} />}</Index>
    </box>
  );
}
