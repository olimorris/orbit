import { homedir } from "node:os";
import { midCut } from "./dock.ts";
import { icons, iconWidth, widest } from "./icons.ts";
import { keyOf } from "./keys.ts";
import { nameParts } from "../tasks/name.ts";

/** Shortens s to n columns with an ellipsis. */
const graphemes = new Intl.Segmenter();
export const clip = (s: string, n: number) => {
  if (n <= 0) return "";
  if (Bun.stringWidth(s) <= n) return s;
  let out = "",
    w = 0;
  for (const { segment: ch } of graphemes.segment(s)) {
    const cw = Bun.stringWidth(ch);
    if (w + cw > n - 1) break;
    out += ch;
    w += cw;
  }
  return out + "…";
};

/** The time of day, 24 hours: 15:42. */
export const clock = (at: number) => new Date(at).toLocaleTimeString("en-GB", { hour: "2-digit", minute: "2-digit" });

/** What a tool call is, for the lines that show it. */
export type ToolRef = { title: string; status?: string; at?: number };

/** A tool call's title as its verb (the first word) and target (the rest). */
export function splitTool(title: string): { verb: string; target: string } {
  const t = title.trim();
  const at = t.search(/\s/);
  return at === -1 ? { verb: t, target: "" } : { verb: t.slice(0, at), target: t.slice(at).trim() };
}

const oneLine = (s: string) => s.replace(/\s+/g, " ").trim();

/**
 * A shell command as one line: a leading `cd <dir> &&` goes, and newlines and runs of spaces become one space. A
 * heredoc keeps its first line, and `more` counts the lines after it.
 */
export function shellTarget(command: string): { text: string; more: number } {
  const bare = command.replace(/^\s*cd\s+(?:"[^"]*"|'[^']*'|[^\s&;|]+)\s*(?:&&|;)\s*/, "").replace(/\s+$/, "");
  const lines = bare.split("\n");
  if (lines.length > 1 && /<<-?\s*['"]?\w/.test(lines[0]!)) return { text: oneLine(lines[0]!), more: lines.length - 1 };
  return { text: oneLine(bare), more: 0 };
}

/** How a call went: done, failed or running. */
export type ToolState = "ok" | "fail" | "run";
export const toolState = (status?: string): ToolState =>
  status === "completed" ? "ok" : status === "failed" ? "fail" : "run";

/**
 * A path cut in the middle to fit n columns: as many of its leading folders as fit, then `…`, then the file. At the
 * least the first folder stays: `src/tui/…/render.tsx`. A path that fits is whole.
 */
export function pathCut(path: string, n: number): string {
  if (Bun.stringWidth(path) <= n) return path;
  const parts = path.split("/");
  const file = parts[parts.length - 1]!;
  // An absolute path starts with an empty part, so its first folder is the next one.
  const first = parts[0] === "" ? 2 : 1;
  for (let k = parts.length - 2; k >= first; k--) {
    const head = parts.slice(0, k).join("/") + "/…/";
    if (Bun.stringWidth(head + file) <= n) return head + file;
  }
  return midCut(path, n);
}

/** A word that is one path, so it's cut in the middle. */
const isPath = (t: string) => /^\S+$/.test(t) && t.includes("/") && !/^[a-z][a-z0-9+.-]*:\/\//i.test(t);

/** Where a tool's paths are shortened: `task` is the task whose worktree they're relative to, `home` the home folder. */
export type ToolOpts = { task?: string; home?: string };

const escape = (s: string) => s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");

/** Paths as shown: inside the task's worktree relative to it (the worktree itself is `.`), else under home with `~`. */
export function shortenPaths(text: string, opts: ToolOpts = {}): string {
  let out = text;
  if (opts.task) {
    const tree = `[^\\s"'=]*/\\.orbit/state/worktrees/${escape(opts.task)}`;
    out = out.replace(new RegExp(`${tree}/`, "g"), "").replace(new RegExp(`${tree}(?![\\w.-])`, "g"), ".");
  }
  const home = (opts.home ?? homedir()).replace(/\/+$/, "");
  if (home) out = out.replace(new RegExp(`(^|[\\s"'=:(])${escape(home)}(?=/|\\s|["']|$)`, "g"), "$1~");
  return out;
}

/** A tool call as text: its verb and target, with paths shortened. A shell call is only its command. A leading `cd` marks one too. */
export function toolText(title: string, opts: ToolOpts = {}): string {
  const { verb, target } = splitTool(title);
  // Some agents title a shell call with the bare command, so it has no `Run`.
  const command = verb === "Run" && target ? target : verb === "cd" ? title : undefined;
  if (command !== undefined) {
    const { text, more } = shellTarget(command);
    return shortenPaths(text, opts) + (more ? ` ⏎ +${more} line${more === 1 ? "" : "s"}` : "");
  }
  return shortenPaths(oneLine(title), opts);
}

/** Text cut in the middle to n columns, with one `…`. The end is kept the longer. */
export function textCut(s: string, n: number): string {
  if (Bun.stringWidth(s) <= n) return s;
  if (n <= 1) return n === 1 ? "…" : "";
  const seg = [...graphemes.segment(s)].map((x) => x.segment);
  const tail = Math.ceil((n - 1) / 2),
    head = n - 1 - tail;
  let left = "",
    w = 0;
  for (const g of seg) {
    const gw = Bun.stringWidth(g);
    if (w + gw > head) break;
    left += g;
    w += gw;
  }
  let right = "",
    rw = 0;
  for (let i = seg.length - 1; i >= 0; i--) {
    const gw = Bun.stringWidth(seg[i]!);
    if (rw + gw > tail) break;
    right = seg[i] + right;
    rw += gw;
  }
  return left + "…" + right;
}

/**
 * Text cut to n columns. The paths in it are cut first, the longest first, each in the middle. If it's still too long,
 * the text is cut in the middle. The end of a command is never cut.
 */
export function fitText(text: string, n: number): string {
  if (Bun.stringWidth(text) <= n) return text;
  const words = text.split(/(\s+)/);
  // A path that can't be cut to `first/…/file` is left to the text's cut.
  const spent = new Set<number>();
  for (;;) {
    const excess = Bun.stringWidth(words.join("")) - n;
    if (excess <= 0) return words.join("");
    let at = -1,
      most = 0;
    words.forEach((w, i) => {
      const x = Bun.stringWidth(w);
      if (!spent.has(i) && isPath(w) && x > most) {
        most = x;
        at = i;
      }
    });
    if (at < 0) break;
    const cut = pathCut(words[at]!, Math.max(1, most - excess));
    if (!cut.includes("/…/") || Bun.stringWidth(cut) >= most) {
      spent.add(at);
      continue;
    }
    words[at] = cut;
    spent.add(at);
  }
  return textCut(words.join(""), n);
}

export type ToolLine = { time: string; state: ToolState; text: string };

/** One tool call as one line of `width` columns: time, status mark, then the tool. Only the tool is cut. */
export function toolLine(item: ToolRef, width: number, opts: ToolOpts = {}): ToolLine {
  const time = item.at === undefined ? "" : clock(item.at) + " ";
  const state = toolState(item.status);
  // A running call's spinner is padded to the done and dropped icons, so rows line up.
  return {
    time,
    state,
    text: fitText(toolText(item.title, opts), width - time.length - widest("done", "dropped") - 1),
  };
}

/** The most columns a helper's step takes. */
const STEP_MAX = 40;
/** A step cut to fewer columns than this says nothing, so it's left out. */
const STEP_MIN = 8;

/**
 * A running helper's line after its spinner, in `width` columns: its title, its time and its latest tool call. The step
 * gives way first, then the title's end. The time is never cut.
 */
export function helperText(title: string, time: string, step: string | undefined, width: number): string {
  const sep = " · ";
  const head = clip(title, Math.max(1, width - Bun.stringWidth(sep + time))) + sep + time;
  const text = step ? toolText(step) : "";
  const room = Math.min(STEP_MAX, width - Bun.stringWidth(head + sep));
  return text && room >= Math.min(STEP_MIN, Bun.stringWidth(text)) ? head + sep + fitText(text, room) : head;
}

export type Span = { text: string; tone?: "ok" | "fail" };

/**
 * The fold line, which never wraps. While a call runs: the spinner frame `spin` and the latest running call. Then the done icon
 * and how many calls there were, or the dropped one and the latest call when that one failed. Each ends with toggleTools' key: ` · ctrl+t`.
 */
export function foldSpans(tools: ToolRef[], width: number, opts: ToolOpts & { spin?: string } = {}): Span[] {
  const hint: Span = { text: " · " + keyOf("toggleTools") };
  const running = tools.findLast((t) => toolState(t.status) === "run");
  const shown = running ?? tools[tools.length - 1];
  if (!shown) return [hint];
  const state = toolState(shown.status);
  const mark: Span =
    state === "ok"
      ? { text: icons.done, tone: "ok" }
      : state === "fail"
        ? { text: icons.dropped, tone: "fail" }
        : { text: opts.spin ?? "⠋" };
  const markWidth = iconWidth(mark.text);
  const body =
    state === "ok" ? `${tools.length} tool call${tools.length === 1 ? "" : "s"}` : toolText(shown.title, opts);
  const hintWidth = Bun.stringWidth(hint.text);
  if (width < hintWidth) return [{ text: clip(`${mark.text} ${body}${hint.text}`, width) }];
  // Too narrow for the text: the hint stays whole, and the text goes before the mark does.
  const room = width - hintWidth - markWidth - 1;
  if (room < 1) return width >= hintWidth + markWidth ? [mark, hint] : [hint];
  // A call is cut as its row is. The count, and a call with little room, are cut at the end.
  const text = state === "ok" || room < 4 ? clip(body, room) : fitText(body, room);
  return [mark, { text: " " + text }, hint];
}

/** The line above a turn's listed calls when older ones are left out. */
export const earlierText = (n: number) => `↑ ${n} earlier`;

/** How many tool calls ctrl+t lists in a turn or thread. */
export const TOOLS_SHOWN = 12;

/** A code block past this many lines folds. */
export const FOLD_AFTER = 8;

/** A line of code as it's drawn: tabs as two spaces, and nothing trailing. */
export const drawnCode = (line: string) => line.replace(/\t/g, "  ").replace(/\s+$/, "");

/** A code block's lines without its trailing blank lines, as the fold counts them. */
export function trimmedCode(lines: string[]): string[] {
  const all = [...lines];
  while (all.length && !all[all.length - 1]!.trim()) all.pop();
  return all;
}

/** The lines of a code block that folds, or undefined when it's short enough to show whole. One rule for the fold and the full view. */
export function foldedCode(lines: string[]): string[] | undefined {
  const all = trimmedCode(lines);
  return all.length > FOLD_AFTER ? all : undefined;
}

/** Where Markdown would read an icon that starts a line as a heading, a list or a quote: before its #, -, *, + or >, or after its number. */
const BLOCK_MARK = /(?<=^\s*)(?=(?:#{1,6}|[-*+])\s|>)|(?<=^\s*\d)(?=[.)]\s)/;

/** Puts the link icon and a space before each Markdown link, like the rail's PR link. It goes outside the link, so only the link's text is underlined. Inline code, images and a link already marked are left as they are. An icon that's also a Markdown mark is escaped, and OpenTUI hides the backslash. Fenced code never gets here. */
export function markLinks(text: string): string {
  const drawn = icons.link + " ";
  const mark = drawn.replace(BLOCK_MARK, "\\");
  const link = new RegExp(`(?<!!|${escape(mark)})\\[(?!${escape(mark)}|${escape(drawn)})(?=[^\\]\\n]+\\]\\()`, "g");
  return text
    .split(/(`+[^`]*?`+)/)
    .map((part, i) => (i % 2 ? part : part.replace(link, () => mark + "[")))
    .join("");
}

const PR_URL =
  /https:\/\/github\.com\/[\w.-]+\/[\w.-]+\/pull\/(\d+)(?![\w-])(?:[/?#](?:[^\s)\]>"']*[^\s)\]>"'.,:;!])?)?/g;

/** What comes before a PR's number as shown: the link icon and a no-break space, so they never wrap apart. */
const prMark = () => icons.link + "\u00a0";

/** A line with each GitHub PR URL drawn as the link icon and "#N", and the URLs in the order they appear. */
export function prLinks(text: string): { text: string; urls: string[] } {
  const urls: string[] = [];
  const out = text.replace(PR_URL, (url, n) => {
    urls.push(url);
    return prMark() + "#" + n;
  });
  return { text: out, urls };
}

/** A piece of a line. One with a URL is a link a click opens. */
export type Part = { text: string; url?: string };

/** Splits a line prLinks drew into plain pieces and numbers, each number with its URL. It may since have been cut at the end. */
export function prParts(shown: string, urls: string[]): Part[] {
  // The odd pieces are the numbers. One cut off with … keeps what's left of it.
  return shown
    .split(new RegExp(`(?<=${escape(prMark())})(#\\d*)`))
    .map((text, i) => (i % 2 ? { text, url: urls[(i - 1) / 2] } : { text }));
}

/** A task ID in a sentence. One inside a branch name, a path or a file's name isn't a mention. */
const MENTION = /(?<![\w/.-])T\d+(?![\w/-]|\.\w)/g;

/**
 * One of Orbit's chat lines as drawn. A line about one task with a PR has the PR's number after the ID's first mention,
 * and loses that PR's URL from its end. A line naming several tasks keeps bare IDs. Any other PR URL is drawn as prLinks does.
 */
export function namedLine(text: string, tasks: { id: string; pr?: string }[]): Part[] {
  const linked = (s: string) => {
    const l = prLinks(s);
    return prParts(l.text, l.urls);
  };
  const mentions = [...text.matchAll(MENTION)];
  const first = mentions[0];
  const task = first && mentions.every((x) => x[0] === first[0]) ? tasks.find((t) => t.id === first[0]) : undefined;
  const name = task ? nameParts(task) : [];
  if (!first || !task?.pr || name.length === 1) return linked(text);
  const body = text.trimEnd().endsWith(task.pr)
    ? text
        .trimEnd()
        .slice(0, -task.pr.length)
        .replace(/(:| -)?\s*$/, "")
    : text;
  return [...linked(body.slice(0, first.index)), ...name, ...linked(body.slice(first.index + task.id.length))];
}

/** A code block's lines as shown: all of them, or past 8 the first 6, then how many more. */
export function codeRows(lines: string[]): { rows: string[]; more: number } {
  const all = trimmedCode(lines);
  const shown = all.length > FOLD_AFTER ? all.slice(0, 6) : all;
  return { rows: shown.map(drawnCode), more: all.length - shown.length };
}

/** How a diff line is drawn: added, removed, a header, or context. */
export function diffKind(line: string): "add" | "del" | "head" | "ctx" {
  if (/^(\+\+\+|---|@@|diff |index )/.test(line)) return "head";
  if (line.startsWith("+")) return "add";
  if (line.startsWith("-")) return "del";
  return "ctx";
}

/** A plan question's code block past this many lines shows as one line. A shorter one shows whole, as you approve it. */
export const COLLAPSE_AFTER = 20;

/**
 * What each line of a diff is. A hunk's lines are told apart by their first character alone, so a removed "-- x" or an
 * added "++x" isn't taken for a file header.
 */
export function diffKinds(lines: string[]): ReturnType<typeof diffKind>[] {
  let hunk = false;
  return lines.map((l) => {
    if (l.startsWith("@@")) {
      hunk = true;
      return "head";
    }
    if (l.startsWith("diff ")) hunk = false;
    if (!hunk) return diffKind(l);
    return l.startsWith("+") ? "add" : l.startsWith("-") ? "del" : "ctx";
  });
}

/** The one line a plan question's long block shows as, or undefined when it's short enough to show whole. */
export function collapsedSummary(lines: string[], lang?: string): string | undefined {
  const all = trimmedCode(lines);
  if (all.length <= COLLAPSE_AFTER) return undefined;
  if (lang !== "diff") return `${all.length} lines`;
  const kinds = diffKinds(all);
  return `${kinds.filter((k) => k === "add").length} added, ${kinds.filter((k) => k === "del").length} removed`;
}

export type CollapsedBlock = { title: string; lines: string[]; lang?: string };

/** The blocks of a plan question that show as one line, each under the line of prose before it, such as a file's path. */
export function collapsedBlocks(text: string): CollapsedBlock[] {
  const out: CollapsedBlock[] = [];
  let title: string | undefined;
  for (const b of mdBlocks(text)) {
    if (b.kind === "prose") {
      title = b.text
        .split("\n")
        .findLast((l) => l.trim())
        ?.trim();
      continue;
    }
    // write_files puts a path in backticks, which the chat doesn't show.
    if (collapsedSummary(b.lines, b.lang))
      out.push({
        title: title?.replace(/^(\d+\. )`([^`]*)`/, "$1$2") ?? `Block ${out.length + 1}`,
        lines: trimmedCode(b.lines),
        lang: b.lang,
      });
    title = undefined;
  }
  return out;
}

export type ViewRow = { text: string; kind: "title" | "add" | "del" | "code" };

/** Collapsed blocks as the code view draws them: each under its title, long lines wrapped to `width`. */
export function blockRows(blocks: CollapsedBlock[], width: number): ViewRow[] {
  const wrap = (line: string, kind: ViewRow["kind"]): ViewRow[] =>
    Bun.wrapAnsi(drawnCode(line), Math.max(1, width), { hard: true, trim: false })
      .split("\n")
      .map((text) => ({ text: text || " ", kind }));
  return blocks.flatMap((b, i) => {
    const kinds = b.lang === "diff" ? diffKinds(b.lines) : [];
    return [
      ...(i ? [{ text: " ", kind: "code" as const }] : []),
      ...wrap(b.title, "title"),
      ...b.lines.flatMap((l, j) => wrap(l, kinds[j] === "add" ? "add" : kinds[j] === "del" ? "del" : "code")),
    ];
  });
}

/** What c copies from that view: the same titles and lines, with no line broken. */
export const blockText = (blocks: CollapsedBlock[]) => blocks.map((b) => [b.title, ...b.lines].join("\n")).join("\n\n");

export type MdBlock = { kind: "prose"; text: string } | { kind: "code"; lines: string[]; lang?: string };

/** A list item's first line: "- ", "* ", "+ " or "1. ". */
const LIST_ITEM = /^\s*([-*+]|\d+[.)])\s/;

/** Drops the blank lines between a list's items, so a loose list reads as tight as one written tight. */
export function tightLists(lines: string[]): string[] {
  return lines.filter((l, i) => {
    if (l.trim()) return true;
    const before = lines.slice(0, i).findLast((x) => x.trim());
    const after = lines.slice(i + 1).find((x) => x.trim());
    return !(
      before !== undefined &&
      after !== undefined &&
      LIST_ITEM.test(after) &&
      (LIST_ITEM.test(before) || /^\s+\S/.test(before))
    );
  });
}

/** A run of text or a fenced block. `raw` is the block with its fences, and `open` says it was never closed. */
type Piece =
  { kind: "prose"; lines: string[] } | { kind: "code"; lines: string[]; lang?: string; raw: string[]; open: boolean };

/** The line that opens a fence, with its marks and its language. */
const FENCE = /^ {0,3}(`{3,}|~{3,})\s*([^\s`]*)/;
/** The same in your message, where a line with more backticks after the first ones, such as ```npm test```, is only text. */
const TYPED_FENCE = /^ {0,3}(`{3,}(?=[^`]*$)|~{3,})\s*([^\s`]*)/;

/** Splits text at its fenced code blocks. A fence that never closes runs to the end, as a streaming reply's does. */
function pieces(text: string, fence: RegExp): Piece[] {
  const out: Piece[] = [];
  let code: Extract<Piece, { kind: "code" }> | undefined;
  let close = /$/;
  for (const line of text.split("\n")) {
    if (code) {
      code.raw.push(line);
      if (close.test(line)) {
        code.open = false;
        code = undefined;
      } else code.lines.push(line);
      continue;
    }
    const open = fence.exec(line);
    if (open) {
      code = { kind: "code", lines: [], ...(open[2] ? { lang: open[2] } : {}), raw: [line], open: true };
      close = new RegExp(`^ {0,3}${open[1]![0]}{${open[1]!.length},}\\s*$`);
      out.push(code);
      continue;
    }
    const last = out.at(-1);
    if (last?.kind === "prose") last.lines.push(line);
    else out.push({ kind: "prose", lines: [line] });
  }
  return out;
}

const codeBlock = (p: Extract<Piece, { kind: "code" }>): MdBlock => ({
  kind: "code",
  lines: p.lines,
  ...(p.lang ? { lang: p.lang } : {}),
});
const blank = (line: string) => !line.trim();

/** Markdown's prose and fenced code blocks. `open` says the last block's fence hasn't closed, so it may still grow. */
export function mdParts(text: string): { blocks: MdBlock[]; open: boolean } {
  const all = pieces(text, FENCE);
  const last = all.at(-1);
  return {
    blocks: all.flatMap((p): MdBlock[] =>
      p.kind === "code"
        ? [codeBlock(p)]
        : p.lines.every(blank)
          ? []
          : [{ kind: "prose", text: tightLists(p.lines).join("\n") }],
    ),
    open: last?.kind === "code" && last.open,
  };
}

/** Splits Markdown at its fenced code blocks. */
export const mdBlocks = (text: string): MdBlock[] => mdParts(text).blocks;

/**
 * Splits your message at its fenced code blocks. The text around them stays as typed, but for the blank lines next to a
 * block, which its margin stands in for. A block with no code in it is text too, so no message draws as nothing.
 */
export function typedBlocks(text: string): MdBlock[] {
  const out: MdBlock[] = [];
  let prose: string[] = [];
  /** Adds the text so far. What's before it is always a block, and so is what's after it unless it's the message's end. */
  const flush = (end: boolean) => {
    let from = 0,
      to = prose.length;
    if (out.length) while (from < to && blank(prose[from]!)) from++;
    if (!end) while (to > from && blank(prose[to - 1]!)) to--;
    if (to > from) out.push({ kind: "prose", text: prose.slice(from, to).join("\n") });
    prose = [];
  };
  for (const p of pieces(text, TYPED_FENCE)) {
    if (p.kind === "prose") prose.push(...p.lines);
    else if (p.lines.every(blank)) prose.push(...p.raw);
    else {
      flush(false);
      out.push(codeBlock(p));
    }
  }
  flush(true);
  return out;
}
