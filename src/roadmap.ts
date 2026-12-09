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
  for (let i = start + 1; i < lines.length; i++) if (HEADING.test(lines[i]!)) { end = i; break; }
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
      if (!isTaskItem(lines[i]!, t.id)) { out.push(lines[i]!); i++; continue; }
      const len = itemLength(lines, i);
      const inDone = !!done && i > done[0] && i < done[1];
      if (inDone && !replaced) { out.push(line); replaced = true; }
      else if (out.length && out[out.length - 1]!.trim() === "" && (i + len >= lines.length || lines[i + len]!.trim() === "")) out.pop();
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
