// Commenting on one line of a spec or walkthrough: the rows each view draws while you pick, and the text that's sent.
import { log } from "../../log.ts";
import { fenceTracker } from "./spec.ts";
import { mdBlocks, trimmedCode } from "../tools.ts";
import type { WalkthroughBlock, WalkthroughStep } from "../../tasks/results/walkthrough.ts";
import type { SpecItem } from "./thread.tsx";

/** A line you can comment on. n counts the pickable lines from the top. */
export type Pickable = {
  n: number;
  /** Where the line is from: `Spec v2, Acceptance criteria`. */
  source: string;
  /** The whole line, however the view cuts or wraps it. */
  quote: string;
  /** A walkthrough's diff line: its file, and which line of the block it is. */
  diff?: { block: WalkthroughBlock; index: number };
};

export type Mark = "added" | "removed" | "none";

/** One row of a view while you pick. gap: a blank row above it. A row with no pick can't be commented on. */
/** block: a table's or code block's first row, and how many rows it has here. */
export type Row = { gap?: boolean; pick?: Pickable; block?: number } & (
  | { kind: "note" | "head" | "title" | "file" | "diff" | "code"; text: string }
  /** A line of prose, drawn as Markdown, indented as written. */
  | { kind: "prose"; text: string; indent: number }
  | { kind: "raw"; text: string }
  | { kind: "criterion"; label: string; text: string; labelWidth: number; mark: Mark }
  | { kind: "path" | "check"; text: string; mark: Mark }
);

type Draft = Row extends infer R ? (R extends Row ? Omit<R, "pick"> & { from?: Omit<Pickable, "n"> } : never) : never;

/** Numbers the pickable rows. */
function numbered(rows: Draft[]): Row[] {
  let n = 0;
  return rows.map(({ from, ...r }) => (from ? { ...r, pick: { ...from, n: n++ } } : r) as Row);
}

/** A spec's prose at its headings, which Orbit draws itself. head is empty before the first one. A # line in fenced code is code. */
export function proseSections(text: string): { line: string; head: string; body: string }[] {
  const parts: string[][] = [[]];
  const fence = fenceTracker();
  for (const line of text.split(/\r?\n/)) {
    if (!fence(line) && /^#{1,6} /.test(line) && parts.at(-1)!.length) parts.push([]);
    parts.at(-1)!.push(line);
  }
  return parts.map((lines) => {
    const head = /^#{1,6} (.*)$/.exec(lines[0]!)?.[1];
    return head === undefined
      ? { line: "", head: "", body: lines.join("\n").trim() }
      : { line: lines[0]!.trimEnd(), head: head.trim(), body: lines.slice(1).join("\n").trim() };
  });
}

/** The line under a table's header. */
const DIVIDER = /^\s*\|[\s:|-]+\|\s*$/;

/**
 * Markdown as rows, a source line each, spaced as Markdown draws it. A code block's lines are code rows, all of them.
 */
function proseRows(text: string, source: string): Draft[] {
  const out: Draft[] = [];
  const pickable = (quote: string) => (quote ? { source, quote } : undefined);
  mdBlocks(text).forEach((block, i) => {
    let gap = i > 0;
    if (block.kind === "code") {
      const lines = trimmedCode(block.lines);
      lines.forEach((line, k) =>
        out.push({
          kind: "code",
          text: line,
          gap: k === 0 && gap,
          from: pickable(line.trimEnd()),
          ...(k === 0 ? { block: lines.length } : {}),
        }),
      );
      return;
    }
    // A fence indented under a list item isn't a block of its own, so it's handled here.
    let fenced = false,
      written = false;
    /** The first row of the table being read. Markdown ends one at a blank line. */
    let table: Draft | undefined;
    const lines = block.text.split("\n");
    for (const [k, line] of lines.entries()) {
      if (/^\s*(```|~~~)/.test(line)) {
        fenced = !fenced;
        table = undefined;
        continue;
      }
      const quote = line.trimEnd();
      if (!fenced && !quote) {
        gap ||= written;
        table = undefined;
        continue;
      }
      const head = fenced ? undefined : /^#{1,6} (.*)$/.exec(quote)?.[1]?.trim();
      const from = pickable(quote);
      if (head !== undefined) out.push({ kind: "head", text: head, gap, from });
      else if (fenced) out.push({ kind: "code", text: line, gap, from });
      // A table's divider says nothing, so it can't be picked.
      else if (DIVIDER.test(quote)) out.push({ kind: "raw", text: quote, gap });
      else
        out.push({
          kind: "prose",
          text: quote.trimStart(),
          indent: quote.length - quote.trimStart().length,
          gap,
          from,
        });
      if (table) table.block!++;
      else if (!fenced && head === undefined && DIVIDER.test(lines[k + 1]?.trimEnd() ?? ""))
        (table = out.at(-1)!).block = 1;
      gap = false;
      written = true;
    }
  });
  return out;
}

/** A spec version's body as rows, the latest or a replaced one. Its label line isn't one. Removed lines and the checks aren't part of the current spec, so they have no pick. */
export function specRows(item: SpecItem): Row[] {
  const spec = `Spec v${item.version}${!item.latest ? " (replaced)" : ""}`;
  let section = "";
  const source = () => (section ? `${spec}, ${section}` : spec);
  const added = new Set(item.diff?.added);
  const removed = item.diff?.removed ?? [];
  const labelWidth = Math.max(
    1,
    ...item.spec.criteria.map((c) => c.label.length),
    ...removed.map((c) => c.label.length),
  );
  const rows: Draft[] = [];
  let at = 0;
  for (const b of item.spec.blocks) {
    if (b.kind === "prose") {
      for (const p of proseSections(b.text)) {
        if (p.head) {
          section = p.head;
          rows.push({ kind: "head", text: p.head, from: { source: source(), quote: p.line } });
        }
        rows.push(...proseRows(p.body, source()));
      }
      continue;
    }
    for (const c of b.items) {
      rows.push({
        kind: "criterion",
        label: c.label,
        text: c.text,
        labelWidth,
        mark: added.has(at) ? "added" : "none",
        from: { source: source(), quote: `${c.label} ${c.text}` },
      });
      at++;
    }
    if (at === item.spec.criteria.length)
      for (const c of removed)
        rows.push({ kind: "criterion", label: c.label, text: c.text, labelWidth, mark: "removed" });
  }
  if (item.spec.paths.length || item.diff?.removedPaths.length) {
    section = "Owned paths";
    rows.push({ kind: "head", text: section, from: { source: source(), quote: "## Owned paths" } });
    for (const p of item.spec.paths)
      rows.push({
        kind: "path",
        text: p,
        mark: item.diff?.addedPaths.includes(p) ? "added" : "none",
        from: { source: source(), quote: p },
      });
    for (const p of item.diff?.removedPaths ?? []) rows.push({ kind: "path", text: p, mark: "removed" });
  }
  if (item.checks.length) {
    rows.push({ kind: "head", text: "Checks" });
    for (const c of item.checks) rows.push({ kind: "check", text: c, mark: "none" });
  } else rows.push({ kind: "note", text: "Checks: none", gap: true });
  return numbered(rows);
}

/** A walkthrough as rows: each step's title and why, then each block's path and diff lines. */
export function walkRows(steps: WalkthroughStep[]): Row[] {
  const rows: Draft[] = [];
  steps.forEach((step, i) => {
    const source = `the walkthrough, step ${i + 1}`;
    const title = `${i + 1}. ${step.title}`;
    rows.push({ kind: "title", text: title, gap: i > 0, from: { source, quote: title } });
    rows.push(...proseRows(step.why, source));
    for (const block of step.blocks) {
      rows.push({ kind: "file", text: block.path, gap: true, from: { source, quote: block.path } });
      block.lines.forEach((text, index) =>
        rows.push({ kind: "diff", text, from: { source, quote: text, diff: { block, index } } }),
      );
    }
  });
  return numbered(rows);
}

/** One line of a diff made with the whole file as context, and its number: in the new file, or the old one once deleted. */
type Line = { mark: string; text: string; at: number };

function diffLines(diff: string): Line[] {
  const lines = diff.replace(/\n$/, "").split("\n");
  const start = lines.findIndex((l) => l.startsWith("@@"));
  if (start < 0) return [];
  const deleted = /^deleted file mode /m.test(diff);
  let at = 1;
  const out: Line[] = [];
  for (const line of lines.slice(start + 1)) {
    if (!/^[ +-]/.test(line)) continue;
    out.push({ mark: line[0]!, text: line.slice(1), at });
    if (deleted || line[0] !== "-") at++;
  }
  return out;
}

/**
 * The file line number of a walkthrough block's line, found by matching the block against the file's diff. A removed
 * line has the number of the line now in its place. Undefined when the block isn't there, or is there more than once.
 */
export function lineNumber(block: string[], index: number, diff: string): number | undefined {
  const all = diffLines(diff);
  const own = block.map((l, i) => ({ mark: l[0]!, text: l.slice(1), i }));
  const kept = own.filter((l) => l.mark !== "-");
  // A deleted file, or lines only removed: the removed lines are all there is to match.
  const wanted = kept.length ? kept : own;
  const side = kept.length ? all.filter((l) => l.mark !== "-") : all;
  /** Where the change that adds this line starts to add. A ref can start partway through, so this may be above it. */
  const firstAdded = (line: Line) => {
    let i = all.indexOf(line);
    while (line.mark === "+" && all[i - 1]?.mark === "+") i--;
    return i;
  };
  /** The removed lines of the change this new line is in, or just above it. */
  const above = (line: Line) => {
    const out: string[] = [];
    for (let i = firstAdded(line) - 1; i >= 0 && all[i]!.mark === "-"; i--) out.push(all[i]!.text);
    return out;
  };
  const starts = (marks: boolean) =>
    side.flatMap((_, from) => {
      const ok = wanted.every((w, k) => {
        const l = side[from + k];
        if (!l || l.text !== w.text || (marks && l.mark !== w.mark)) return false;
        if (!kept.length) return true;
        // The block's removed lines right before this one are removed right before it in the diff too.
        const gone = above(l);
        for (let i = w.i - 1; i >= 0 && own[i]!.mark === "-"; i--) if (!gone.includes(own[i]!.text)) return false;
        return true;
      });
      return ok ? [from] : [];
    });
  // After a rebase a line the block has as context may read as added, so the marks are dropped if nothing matches.
  let found = starts(true);
  if (!found.length) found = starts(false);
  if (found.length !== 1) return undefined;
  const k = wanted.findIndex((w) => w.i >= index);
  if (k >= 0) {
    const line = side[found[0]! + k]!;
    return own[index]!.mark === "-" ? all[firstAdded(line)]!.at : line.at;
  }
  // A removed line at the block's end sits after its last new line.
  return side[found[0]! + wanted.length - 1]!.at + 1;
}

/** The file's diff against the task's base, with the whole file as context. Empty when git can't say. */
function fileDiff(worktree: string, base: string, path: string): string {
  try {
    const r = Bun.spawnSync(
      [
        "git",
        "-c",
        "core.quotePath=false",
        "-c",
        "diff.suppressBlankEmpty=false",
        "diff",
        "--no-color",
        "--no-renames",
        "--no-ext-diff",
        "--no-textconv",
        "-U1000000",
        `${base}...HEAD`,
        "--",
        `:(literal)${path}`,
      ],
      { cwd: worktree },
    );
    return r.success ? r.stdout.toString() : "";
  } catch (e) {
    log("tui", "comment_diff_failed", { path, error: String(e) });
    return "";
  }
}

/** The file a walkthrough's diff line is in, and its number there. No line when it can't be found. */
export function placeOf(
  at: { block: WalkthroughBlock; index: number },
  task: { worktree?: string; base?: string },
): { path: string; line?: number } {
  const { path, lines } = at.block;
  const diff = task.worktree && task.base ? fileDiff(task.worktree, task.base, path) : "";
  return { path, line: diff ? lineNumber(lines, at.index, diff) : undefined };
}

/** A picked line with where it's from: a diff line's source ends in its `file:line`, or the file alone when the line can't be found. */
export function quoted(pick: Pickable, task: { worktree?: string; base?: string }): { source: string; quote: string } {
  if (!pick.diff) return { source: pick.source, quote: pick.quote };
  const { path, line } = placeOf(pick.diff, task);
  return { source: `${pick.source}, ${path}${line === undefined ? "" : ":" + line}`, quote: pick.quote };
}

/** The reply a comment is sent as. */
export const commentText = (line: { source: string; quote: string }, note: string) =>
  `On ${line.source}:\n${line.quote
    .split("\n")
    .map((l) => "> " + l)
    .join("\n")}\n\n${note}`;

/** The input rule's label while you type a note. */
export const commentLabel = (id: string) => ` comment on ${id} `;

export const PICK_KEYS: [string, string][] = [
  ["↑/↓", "move"],
  ["enter", "comment"],
  ["esc", "back"],
];
export const NOTE_KEYS: [string, string][] = [
  ["enter", "send"],
  ["esc", "back"],
];

/** A pickable row's element, to scroll to. */
export const pickId = (n: number) => "pick-" + n;

/** The element of a walkthrough block's diff lines, while you aren't picking. */
export const diffId = (step: number, block: number) => `diff-${step}-${block}`;

/** A criterion's element, whether or not you're picking. */
export const CRITERION_ID = "criterion";

/** The element of a row. */
export const rowId = (row: Row, index: number) => (row.pick ? pickId(row.pick.n) : "row-" + index);

/**
 * How far to scroll on so the line at the top stays there once the rows replace what was drawn, where code blocks
 * and tables were other heights. top is the old scroll position, at is where each row is now, by index, and heights holds
 * the height each block had, in order. Only what ended above the view moves it.
 */
export function regrown(
  rows: Row[],
  at: (index: number) => { top: number; height: number } | undefined,
  top: number,
  heights: number[],
): number {
  let shift = 0,
    block = 0;
  rows.forEach((r, i) => {
    if (!r.block) return;
    const was = heights[block++],
      first = at(i),
      last = at(i + r.block - 1);
    if (was === undefined || !first || !last || first.top - shift + was > top) return;
    shift += last.top + last.height - first.top - was;
  });
  return shift;
}
