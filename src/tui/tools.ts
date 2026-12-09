import { midCut } from "./dock.ts";

/** Shortens s to n columns with an ellipsis. */
const graphemes = new Intl.Segmenter();
export const clip = (s: string, n: number) => {
  if (n <= 0) return "";
  if (Bun.stringWidth(s) <= n) return s;
  let out = "", w = 0;
  for (const { segment: ch } of graphemes.segment(s)) {
    const cw = Bun.stringWidth(ch);
    if (w + cw > n - 1) break;
    out += ch; w += cw;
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
  const bare = command.replace(/^\s*cd\s+(?:"[^"]*"|'[^']*'|[^\s&;|]+)\s*&&\s*/, "").replace(/\s+$/, "");
  const lines = bare.split("\n");
  if (lines.length > 1 && /<<-?\s*['"]?\w/.test(lines[0]!)) return { text: oneLine(lines[0]!), more: lines.length - 1 };
  return { text: oneLine(bare), more: 0 };
}

/** A call's result is its status: done, failed or running. */
export function toolResult(status?: string): { text: string; failed: boolean } {
  if (status === "completed") return { text: "✓", failed: false };
  if (status === "failed") return { text: "✗ failed", failed: true };
  return { text: "· running", failed: false };
}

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

/** A target that is one path, so it's cut in the middle. */
const isPath = (t: string) => /^\S+$/.test(t) && t.includes("/") && !/^[a-z][a-z0-9+.-]*:\/\//i.test(t);

export type ToolLine = { time: string; verb: string; target: string; gap: string; result: string; failed: boolean };

/**
 * One tool call as one line of `width` columns: time, verb, target, then the result at the right end. The target is
 * cut to fit, at the end, or in the middle for a path. The time, verb and result are never cut.
 */
export function toolLine(item: ToolRef, width: number): ToolLine {
  const { verb: word, target: raw } = splitTool(item.title);
  const verb = word;
  const time = item.at === undefined ? "" : clock(item.at) + " ";
  const { text: result, failed } = toolResult(item.status);
  // A space after the verb and one before the result, at least.
  const room = width - time.length - verb.length - 1 - result.length - 1;
  let target = "";
  if (raw && room > 0) {
    if (word === "Run") {
      const { text, more } = shellTarget(raw);
      const tail = more ? ` ⏎ +${more} line${more === 1 ? "" : "s"}` : "";
      target = Bun.stringWidth(tail) < room ? clip(text, room - Bun.stringWidth(tail)) + tail : clip(text + tail, room);
    } else target = isPath(raw) ? pathCut(raw, room) : clip(oneLine(raw), room);
  }
  const used = time.length + verb.length + (target ? 1 + Bun.stringWidth(target) : 0) + result.length;
  return { time, verb, target: target ? " " + target : "", gap: " ".repeat(Math.max(1, width - used)), result, failed };
}

/** A fold's counts by verb, in the order each verb first appears, and how many calls failed. */
export function foldCounts(tools: ToolRef[]): { verbs: [string, number][]; failed: number } {
  const verbs = new Map<string, number>();
  let failed = 0;
  for (const t of tools) {
    const v = splitTool(t.title).verb.toLowerCase();
    verbs.set(v, (verbs.get(v) ?? 0) + 1);
    if (t.status === "failed") failed++;
  }
  return { verbs: [...verbs], failed };
}

export type Span = { text: string; fail?: boolean };

/** Cuts spans to n columns, ending in `…` where one is cut. */
function cutSpans(spans: Span[], n: number): Span[] {
  const out: Span[] = [];
  let left = n;
  for (const s of spans) {
    const w = Bun.stringWidth(s.text);
    if (w <= left) { out.push(s); left -= w; continue; }
    if (left > 0) out.push({ ...s, text: clip(s.text, left) });
    break;
  }
  return out;
}

/** The fold line: `read 14 · edit 3 · run 5 · 1 failed · ctrl+t`, failures marked. It never wraps. The hint stays whole while the counts are cut. */
export function foldSpans(tools: ToolRef[], width: number): Span[] {
  const { verbs, failed } = foldCounts(tools);
  const counts: Span[] = [{ text: verbs.map(([v, n]) => `${v} ${n}`).join(" · ") }];
  if (failed) counts.push({ text: " · " }, { text: `${failed} failed`, fail: true });
  const hint = " · ctrl+t";
  const room = width - hint.length;
  return room >= 4 ? [...cutSpans(counts, room), { text: hint }] : cutSpans([...counts, { text: hint }], width);
}

/** The line above a turn's listed calls when older ones are left out. */
export const earlierText = (n: number) => `↑ ${n} earlier`;

/** How many tool calls ctrl+t lists in a turn or thread. */
export const TOOLS_SHOWN = 12;

/** A code block's rows as shown: each line cut to `width`, and past 8 lines the first 6, then how many more. */
export function codeRows(lines: string[], width: number): { rows: string[]; more: number } {
  const all = [...lines];
  while (all.length && !all[all.length - 1]!.trim()) all.pop();
  const shown = all.length > 8 ? all.slice(0, 6) : all;
  return { rows: shown.map((l) => clip(l.replace(/\t/g, "  ").replace(/\s+$/, ""), width)), more: all.length - shown.length };
}

export type MdBlock = { kind: "prose"; text: string } | { kind: "code"; lines: string[] };

/** Splits Markdown at its fenced code blocks. A fence that never closes runs to the end, as a streaming reply's does. */
/** A list item's first line: "- ", "* ", "+ " or "1. ". */
const LIST_ITEM = /^\s*([-*+]|\d+[.)])\s/;

/** Drops the blank lines between a list's items, so a loose list reads as tight as one written tight. */
export function tightLists(lines: string[]): string[] {
  return lines.filter((l, i) => {
    if (l.trim()) return true;
    const before = lines.slice(0, i).findLast((x) => x.trim());
    const after = lines.slice(i + 1).find((x) => x.trim());
    return !(before !== undefined && after !== undefined && LIST_ITEM.test(after) && (LIST_ITEM.test(before) || /^\s+\S/.test(before)));
  });
}

export function mdBlocks(text: string): MdBlock[] {
  const out: MdBlock[] = [];
  let prose: string[] = [];
  let code: string[] | undefined;
  let fence = "";
  const flush = () => { if (prose.some((l) => l.trim())) out.push({ kind: "prose", text: tightLists(prose).join("\n") }); prose = []; };
  for (const line of text.split("\n")) {
    if (!code) {
      const open = /^ {0,3}(`{3,}|~{3,})/.exec(line);
      if (open) { flush(); code = []; fence = open[1]!; } else prose.push(line);
    } else if (new RegExp(`^ {0,3}${fence[0] === "`" ? "`" : "~"}{${fence.length},}\\s*$`).test(line)) { out.push({ kind: "code", lines: code }); code = undefined; }
    else code.push(line);
  }
  if (code) out.push({ kind: "code", lines: code }); else flush();
  return out;
}
