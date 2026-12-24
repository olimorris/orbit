// The repo's pull request template: found in the worktree, filled in by the worker (submit_build), used as the PR's description.
import { readdirSync, readFileSync, statSync } from "node:fs";
import { join } from "node:path";
import { log, logError } from "../log.ts";
import type { Task, TaskStore } from "./store.ts";

/** The task's file: the filled template as the worker last handed it in. */
export const FILLED = "pr-description.md";

/** The task's file: the PR's body as Orbit last wrote the whole of it. */
export const WRITTEN = "pr-body.md";

/** Whether two PR bodies differ only in line endings and trailing space, which GitHub can change. */
export function sameBody(a: string, b: string): boolean {
  const plain = (s: string) => s.replace(/\r\n?/g, "\n").replace(/[ \t]+$/gm, "").trimEnd();
  return plain(a) === plain(b);
}

/** Where a default template can be, in the order Orbit looks. */
const FOLDERS = [".github", "", "docs"];
/** The default template's file names, in any letter case. */
const NAMES = ["pull_request_template.md", "pull_request_template.txt"];

/** The default template's path from the worktree's root, or undefined when there's none. .md wins over .txt. */
export function findTemplate(worktree: string): string | undefined {
  for (const folder of FOLDERS) {
    let files: string[];
    try { files = readdirSync(join(worktree, folder)).sort(); } catch { continue; }
    for (const name of NAMES) {
      for (const file of files.filter((f) => f.toLowerCase() === name)) {
        const path = join(folder, file);
        try { if (statSync(join(worktree, path)).isFile()) return path; } catch { /* a broken link */ }
      }
    }
  }
  return undefined;
}

/** What the worker's prompt says about the template, or "" when the repo has none. rework: the worker is sent back to its work. */
export function templateLine(worktree: string | undefined, rework = false): string {
  const path = worktree && findTemplate(worktree);
  if (!path) return "";
  const ask = rework
    ? "Send an updated prDescription with submit_build: the whole template, filled in for your change as it now stands."
    : "Fill it in for your change and send the whole text as submit_build's prDescription.";
  return `\n\nThis repo has a pull request template: ${path}. ${ask} Keep its headings and their order. Tick a checkbox only when it's true and you did that thing. Leave anything only a person can confirm unticked.`;
}

/**
 * Takes the filled template off a worker's hand-in and keeps it for the PR. A later one replaces it. A hand-in without
 * one leaves it. It never throws.
 */
export async function takePrDescription(store: TaskStore, task: Task, value: Record<string, any>): Promise<void> {
  const raw: unknown = value.prDescription;
  delete value.prDescription;
  if (raw === undefined) return;
  if (typeof raw !== "string") return log("engine", "pr_description_ignored", { why: "it isn't a string" }, task.id);
  try {
    await store.write(task.id, FILLED, raw.replace(/\r\n/g, "\n").trim());
  } catch (e) {
    logError("engine", "pr_description", e, task.id);
  }
}

/** A code block to its closing fence or the end, an HTML comment, or inline code, which is matched so a `<!--` in it starts no comment. */
const HIDDEN = /^ {0,3}(`{3,}|~{3,})[^\n]*(?:\n[\s\S]*?(?:^ {0,3}\1[`~]*[ \t]*$|$(?![\s\S]))|$(?![\s\S]))|<!--[\s\S]*?-->|`[^`\n]+`/gm;

/** The text with its code blocks and HTML comments blanked out. Every other character keeps its place. */
const visible = (markdown: string) => markdown.replace(HIDDEN, (m) => (/^`[^`]/.test(m) ? m : m.replace(/[^\r\n]/g, " ")));

/** A markdown text's headings in order, with where each one's line starts. `markdown` has "\n" line ends. */
function sections(markdown: string): { level: number; title: string; at: number }[] {
  const out: { level: number; title: string; at: number }[] = [];
  const add = (level: number, title: string, at: number) => out.push({ level, title: title.trim().replace(/\s+/g, " "), at });
  const lines = visible(markdown).split("\n");
  let at = 0;
  let before = 0;
  lines.forEach((line, i) => {
    const atx = /^ {0,3}(#{1,6})(?:[ \t]+(.*?))?(?:[ \t]+#+)?[ \t]*$/.exec(line);
    // A title underlined with = or -. A rule under a list, quote or table isn't one.
    const under = /^ {0,3}(=+|-+)[ \t]*$/.exec(line);
    const above = lines[i - 1] ?? "";
    if (atx) add(atx[1]!.length, atx[2] ?? "", at);
    else if (under && /^ {0,3}[^\s#>|*+=-]/.test(above) && !/^ {0,3}\d+[.)][ \t]/.test(above)) add(under[1]![0] === "=" ? 1 : 2, above, before);
    before = at;
    at += line.length + 1;
  });
  return out;
}

/** A markdown text's headings in order, each as "## Title". Those in a code block or an HTML comment don't count. */
export function headings(markdown: string): string[] {
  return sections(markdown.replace(/\r\n?/g, "\n")).map((h) => `${"#".repeat(h.level)} ${h.title}`.trim());
}

/** Why a filled template can't be the PR's description, or undefined when it can. */
export function unusable(template: string, filled: string | undefined): string | undefined {
  if (filled === undefined) return "the worker didn't hand in a filled template";
  if (!filled.trim()) return "the filled template is empty";
  const has = headings(filled);
  let at = 0;
  for (const h of headings(template)) {
    const found = has.indexOf(h, at);
    if (found < 0) return has.includes(h) ? `its heading "${h}" is out of order` : `it lacks the heading "${h}"`;
    at = found + 1;
  }
  return undefined;
}

/**
 * The filled template to open the task's PR with. Undefined when the repo has no template, or when the filled one isn't
 * usable, which is logged. It never throws.
 */
export async function filledTemplate(store: TaskStore, task: Task): Promise<string | undefined> {
  const path = task.worktree && findTemplate(task.worktree);
  if (!path) return undefined;
  try {
    const filled = await store.read(task.id, FILLED);
    const why = unusable(readFileSync(join(task.worktree!, path), "utf8"), filled);
    if (!why) return filled;
    log("engine", "pr_template_unused", { template: path, why }, task.id);
  } catch (e) {
    logError("engine", "pr_template_unused", e, task.id);
  }
  return undefined;
}

/**
 * `body` with the "Builds on" line and the review at the end of its Summary section, or else of its first section. The
 * review's heading is one level below that section's. With no headings, both go at the end, under `## Review`.
 */
export function placeReview(body: string, builds: string, verdicts: string[]): string {
  const all = sections(body);
  const own = all.find((h) => h.title.toLowerCase() === "summary") ?? all[0];
  // A section runs to the next heading of its level or above.
  const end = (own && all.find((h) => h.at > own.at && h.level <= own.level)?.at) ?? body.length;
  const heading = "#".repeat(own ? Math.min(own.level + 1, 6) : 2) + " Review";
  return [body.slice(0, end).trimEnd(), builds, heading, ...verdicts, body.slice(end)].filter(Boolean).join("\n\n");
}

/**
 * `body` with its `## Screenshots` section replaced by `section`, or with it added at the end when there's none. The
 * section ends at the next heading of its level or above, or at the "Builds on" line or the `### Review` heading, which
 * `placeReview` can put inside it. A heading in a code block or an HTML comment neither starts nor ends it.
 */
export function placeShots(body: string, section: string): string {
  const shown = visible(body);
  const own = /^## Screenshots[ \t]*$/m.exec(shown);
  if (!own) return body.trimEnd() ? body.trimEnd() + "\n\n" + section : section;
  const from = own.index + own[0].length;
  const next = shown.slice(from).search(/^(?:##? |Builds on T\d|### Review[ \t]*$)/m);
  const end = next < 0 ? body.length : from + next;
  // The blank lines that closed the old section stay, so what follows keeps its gap.
  const gap = /\s*$/.exec(body.slice(own.index, end))![0];
  return body.slice(0, own.index) + section + gap + body.slice(end);
}
