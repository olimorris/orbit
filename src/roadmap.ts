import type { Task } from "./tasks/store.ts";

/** What the sync needs from a finished task. */
export type FinishedTask = Pick<Task, "id" | "title" | "status" | "pr" | "branch" | "note">;

const DONE = /^##\s+Done\s*$/i;
const HEADING = /^#{1,2}\s/;

function isItem(line: string) {
  return line.startsWith("- ");
}

/** True when a top-level list item is the task's: its text starts with the ID, then " - ", perhaps inside `**`. */
function isTaskItem(line: string, id: string) {
  return isItem(line) && (line.startsWith(`- ${id} - `) || line.startsWith(`- **${id} - `));
}

/** How many lines the item at `i` runs: its first line and the indented lines after it. */
function itemLength(lines: string[], i: number) {
  let n = 1;
  for (;;) {
    let j = i + n;
    while (j < lines.length && lines[j]!.trim() === "") j++;
    if (j < lines.length && /^\s+\S/.test(lines[j]!)) n = j - i + 1;
    else return n;
  }
}

const strip = (s: string) => s.trim().replace(/\.+$/, "");

/** The status line for a done or dropped task. */
export function statusLine(t: FinishedTask): string {
  const n = t.pr?.match(/(\d+)\/?$/)?.[1];
  const pr = n ? ` PR #${n}.` : "";
  const head = `- **${t.id} - ${strip(t.title)}.**`;
  if (t.status === "dropped") return `${head} Dropped${t.note?.trim() ? `: ${strip(t.note)}` : ""}.${pr}`;
  if (n) return `${head}${pr}`;
  return t.branch ? `${head} On branch ${t.branch}.` : head;
}

function doneRange(lines: string[]): [number, number] | undefined {
  const start = lines.findIndex((l) => DONE.test(l));
  if (start < 0) return undefined;
  let end = lines.length;
  for (let i = start + 1; i < lines.length; i++)
    if (HEADING.test(lines[i]!)) {
      end = i;
      break;
    }
  return [start, end];
}

/** Moves each done or dropped task's item out of the plan into `## Done` as one status line. Pure, and the same result on a second run. */
export function syncRoadmap(markdown: string, tasks: FinishedTask[]): string {
  let lines = markdown.replace(/\n+$/, "").split("\n");
  for (const t of tasks) {
    if (t.status !== "done" && t.status !== "dropped") continue;
    const line = statusLine(t);
    let replaced = false;
    const out: string[] = [];
    const done = doneRange(lines);
    for (let i = 0; i < lines.length; ) {
      if (!isTaskItem(lines[i]!, t.id)) {
        out.push(lines[i]!);
        i++;
        continue;
      }
      const len = itemLength(lines, i);
      const inDone = !!done && i > done[0] && i < done[1];
      if (inDone && !replaced) {
        out.push(line);
        replaced = true;
      } else if (
        out.length &&
        out[out.length - 1]!.trim() === "" &&
        (i + len >= lines.length || lines[i + len]!.trim() === "")
      )
        out.pop();
      i += len;
    }
    lines = out;
    if (replaced) continue;
    const range = doneRange(lines);
    if (!range) {
      while (lines.length && lines[lines.length - 1]!.trim() === "") lines.pop();
      lines.push("", "## Done", "", line);
    } else {
      let at = range[1];
      while (at > range[0] + 1 && lines[at - 1]!.trim() === "") at--;
      const empty = at === range[0] + 1;
      lines.splice(at, 0, ...(empty ? ["", line] : [line]));
    }
  }
  return lines.join("\n") + "\n";
}

const SECTION = /^##\s+(.*?)\s*$/;
const oneLine = (s: string) => s.replace(/\s+/g, " ").trim();
const sentence = (s: string) => `${strip(oneLine(s))}.`;

/** A task's item in the plan: `- **T3 - Title.** Summary.` */
export function taskLine(id: string, title: string, summary?: string): string {
  const head = `- **${id} - ${sentence(title)}**`;
  return summary?.trim() ? `${head} ${sentence(summary)}` : head;
}

/**
 * Adds a line after the last item of `## <section>`, and changes no other line. A missing section is made before
 * `## Done`, or at the end. No section, or Done, means `## Tasks`. No markdown means there's no file yet.
 */
export function addTaskLine(
  markdown: string | undefined,
  line: string,
  section?: string,
): { markdown: string; section: string } {
  const asked = oneLine(section ?? "").replace(/^#+\s*/, "");
  const name = asked && !DONE.test(`## ${asked}`) ? asked : "Tasks";
  const lines = (markdown?.trim() ? markdown : "# Roadmap\n").split("\n");
  const start = lines.findIndex((l) => l.match(SECTION)?.[1]!.toLowerCase() === name.toLowerCase());

  if (start < 0) {
    const done = lines.findIndex((l) => DONE.test(l));
    if (done < 0) {
      while (lines.length && lines[lines.length - 1]!.trim() === "") lines.pop();
      lines.push("", `## ${name}`, "", line, "");
    } else {
      const gap = done > 0 && lines[done - 1]!.trim() !== "" ? [""] : [];
      lines.splice(done, 0, ...gap, `## ${name}`, "", line, "");
    }
    return { markdown: lines.join("\n"), section: name };
  }

  let end = start + 1;
  while (end < lines.length && !HEADING.test(lines[end]!)) end++;
  let last = end - 1;
  while (last > start && !isItem(lines[last]!)) last--;
  if (last > start) lines.splice(last + itemLength(lines, last), 0, line);
  else {
    let at = end;
    while (at > start + 1 && lines[at - 1]!.trim() === "") at--;
    const gap = at < lines.length && lines[at]!.trim() !== "" ? [""] : [];
    lines.splice(at, 0, "", line, ...gap);
  }
  const out = lines.join("\n");
  return { markdown: out.endsWith("\n") ? out : out + "\n", section: lines[start]!.match(SECTION)![1]! };
}

/** Where a task's item starts in the plan, `## Done` aside, or -1. */
function planItem(lines: string[], id: string) {
  const done = doneRange(lines);
  return lines.findIndex((l, i) => isTaskItem(l, id) && !(done && i > done[0] && i < done[1]));
}

const blank = (l: string | undefined) => l !== undefined && l.trim() === "";

/**
 * Puts `item`, which was at `at` in `old`, back where it was in `lines`: after the nearest line above it that's still
 * in its section, with the blank lines it had around it. False when its section is gone.
 */
function putBack(lines: string[], old: string[], at: number, item: string[]) {
  let head = at - 1;
  while (head >= 0 && !HEADING.test(old[head]!)) head--;
  const from = head < 0 ? 0 : lines.indexOf(old[head]!);
  if (from < 0) return false;
  let to = from + 1;
  while (to < lines.length && !HEADING.test(lines[to]!)) to++;

  let above = at - 1;
  let anchor = -1;
  for (; above >= 0 && above >= head; above--) {
    if (blank(old[above])) continue;
    anchor = lines.slice(from, to).indexOf(old[above]!);
    if (anchor >= 0) break;
  }
  anchor = anchor < 0 ? -1 : from + anchor;

  let first = at;
  while (blank(old[first - 1])) first--;
  let next = at + itemLength(old, at);
  const end = next;
  while (blank(old[next])) next++;
  let j = anchor + 1;
  while (blank(lines[j])) j++;
  const after = lines[j] === old[next] ? old.slice(end, next) : j < lines.length && isItem(lines[j]!) ? [] : [""];
  lines.splice(anchor + 1, j - anchor - 1, ...old.slice(first, at), ...item, ...after);
  return true;
}

/**
 * Hands a task's item in the plan to its copy: the same place and text, under the new ID. A summary replaces
 * everything after the bold title, and `retitled` puts the copy's title in it. `before` is the roadmap as it was while the item was still in the plan, since
 * dropping a task moves it to `## Done`. Undefined when neither has the item in the plan, or its section is gone.
 */
export function replaceTaskItem(
  markdown: string,
  id: string,
  copy: { id: string; title: string; retitled?: boolean; summary?: string },
  before = markdown,
): { markdown: string; section?: string } | undefined {
  const lines = markdown.split("\n");
  const here = planItem(lines, id);
  const old = here < 0 ? before.split("\n") : [...lines];
  const at = here < 0 ? planItem(old, id) : here;
  if (at < 0) return undefined;

  const length = itemLength(old, at);
  const swapped = old[at]!.replace(`${id} - `, `${copy.id} - `);
  let item = [swapped, ...old.slice(at + 1, at + length)];
  const bold = swapped.match(/^- \*\*.*?\*\*/)?.[0];
  const head = bold && copy.retitled ? taskLine(copy.id, copy.title) : bold;
  if (copy.summary?.trim())
    item = [head ? `${head} ${sentence(copy.summary)}` : taskLine(copy.id, copy.title, copy.summary)];
  else if (copy.retitled) item[0] = bold ? head + swapped.slice(bold.length) : taskLine(copy.id, copy.title);
  if (here >= 0) lines.splice(here, length, ...item);
  else if (!putBack(lines, old, at, item)) return undefined;

  const heading = old.slice(0, at).findLast((l) => HEADING.test(l));
  return { markdown: lines.join("\n"), section: heading?.match(SECTION)?.[1] };
}
