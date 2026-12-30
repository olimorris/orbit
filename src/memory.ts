import { lstatSync, mkdirSync, readFileSync, readlinkSync, realpathSync, renameSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { logError } from "./log.ts";

/**
 * What the user asked the orchestrator to remember (ADR 0038, ADR 0048): a markdown file for this project and one for
 * every repo, with a `- ` bullet per preference. The user can edit them by hand, so a change keeps every other line as it was.
 */

export type Level = "project" | "global";

export const memoryPath = (home = homedir()) => join(home, ".config/orbit/memory.md");
/** repo is the main repo, never a task's worktree. */
export const projectMemoryPath = (repo: string) => join(repo, ".orbit/memory.md");

/** How a level reads after "Remembered", "Forgot" and the like. */
const FOR: Record<Level, string> = { project: "for this project", global: "for every repo" };

const missing = (e: unknown) => (e as { code?: string }).code === "ENOENT";

function read(path: string): string {
  try {
    return readFileSync(path, "utf8");
  } catch (e) {
    if (missing(e)) return "";
    throw e;
  }
}

/** Stands in for the text of a file that can't be read, so the orchestrator doesn't take its preferences for gone. */
const UNREADABLE = "This file couldn't be read. Anything you were given from it before still holds.";

/** A file's text, trimmed. Empty with no file. One that can't be read gives a note instead: the orchestrator still starts. */
function readTrimmed(path: string): string {
  try {
    return read(path).trim();
  } catch (e) {
    logError("engine", "read_memory", e);
    return UNREADABLE;
  }
}

/** Both levels, each under its label. A level with nothing saved is left out, so it's empty when neither has anything. */
export function readMemory(repo: string, home = homedir()): string {
  const levels = [
    ["For this project (.orbit/memory.md)", readTrimmed(projectMemoryPath(repo))],
    ["For every repo (~/.config/orbit/memory.md)", readTrimmed(memoryPath(home))],
  ];
  return levels
    .filter(([, text]) => text)
    .map(([label, text]) => `${label}:\n\n${text}`)
    .join("\n\n");
}

const WINS = "Where the two levels disagree, this project's wins.";

/** The part of a new session's instructions that holds the memory. */
export const memoryInstructions = (memory: string) =>
  "## Memory\n\n" +
  (memory ? `What the user asked you to remember. Follow it. ${WINS}\n\n${memory}` : "Nothing is remembered.");

/** What goes in front of a live session's prompt when it needs the memory again. */
export const memoryUpdate = (memory: string) =>
  "[Orbit memory]\n" +
  (memory
    ? `What the user asked you to remember, as it is now. It replaces any memory you were given before, except from a file that couldn't be read. Follow it. ${WINS}\n\n${memory}`
    : "Nothing is remembered now. Any memory you were given before no longer applies.");

/** A preference as the text of one bullet: one line, with no marker. */
const oneBullet = (text = "") =>
  text
    .replace(/\s*[\r\n]+\s*/g, " ")
    .trim()
    .replace(/^-\s+/, "");

/** A line that carries on the bullet above it: indented, not blank, and not a list item of its own. */
const wrapped = (line: string) => /^[ \t]+\S/.test(line) && !/^[ \t]+([-*+]|\d+[.)])(\s|$)/.test(line);

/** Each preference in the file: its first line's index, how many lines it takes up, and its text as one line. */
function preferences(lines: string[]): { at: number; count: number; text: string }[] {
  return lines.flatMap((line, at) => {
    if (!line.startsWith("- ")) return [];
    let end = at + 1;
    while (end < lines.length && wrapped(lines[end]!)) end++;
    const text = [line.slice(2), ...lines.slice(at + 1, end)]
      .map((l) => l.trim())
      .filter(Boolean)
      .join(" ");
    return [{ at, count: end - at, text }];
  });
}

/** The file a path stands for, so writing it leaves a symlink in place, even one whose file doesn't exist yet. */
function target(path: string): string {
  try {
    return realpathSync(path);
  } catch (e) {
    if (!missing(e)) throw e;
  }
  try {
    return lstatSync(path).isSymbolicLink() ? target(resolve(dirname(path), readlinkSync(path))) : path;
  } catch (e) {
    if (missing(e)) return path;
    throw e;
  }
}

function write(path: string, content: string) {
  const to = target(path);
  mkdirSync(dirname(to), { recursive: true });
  const tmp = `${to}.${process.pid}.tmp`;
  writeFileSync(tmp, content);
  renameSync(tmp, to);
}

/**
 * Adds a preference, removes one, or with both replaces one, in that level's file alone. Throws, having written nothing, when there's nothing to do
 * or `remove` matches no bullet. line is what the chat shows, and is left out when the file already holds the preference.
 */
export function changeMemory(
  change: { add?: string; remove?: string; level?: string },
  repo: string,
  home = homedir(),
): { line?: string; result: string } {
  const level = change.level ?? "project";
  if (level !== "project" && level !== "global")
    throw new Error(`level is "project" or "global", not "${level}". Nothing was written.`);
  const add = oneBullet(change.add),
    remove = oneBullet(change.remove);
  if (!add && !remove)
    throw new Error(
      "Nothing to do: send add to save a preference, remove to delete one, or both to change one. Nothing was written.",
    );
  const path = level === "global" ? memoryPath(home) : projectMemoryPath(repo);
  const before = read(path);
  // Split on "\n" alone, so a "\r" stays on its line.
  const lines = before.split("\n");
  if (before === "" || before.endsWith("\n")) lines.pop();
  const eol = before.includes("\r\n") ? "\r" : "";
  const saved = preferences(lines);
  const old = remove ? saved.find((p) => p.text === remove) : undefined;
  if (remove && !old) {
    const list = saved.map((p) => `- ${p.text}`);
    throw new Error(
      `No preference saved ${FOR[level]} reads "${remove}", so nothing was written. ${list.length ? `The saved preferences:\n${list.join("\n")}` : "Nothing is saved."}`,
    );
  }
  const has = !!add && saved.some((p) => p.text === add);
  if (has && (!remove || add === remove))
    return { result: `"${add}" is already saved ${FOR[level]}, so nothing was written.` };
  if (!old) lines.push(`- ${add}${eol}`);
  else {
    // The new bullet ends its line as the old one's last line did. Changing one into another that's already saved only drops the old one.
    const cr = lines[old.at + old.count - 1]!.endsWith("\r") ? "\r" : "";
    lines.splice(old.at, old.count, ...(add && !has ? [`- ${add}${cr}`] : []));
  }
  // A file that didn't end in a newline keeps it that way, unless a line was added after its last.
  const end = !remove || before.endsWith("\n") ? "\n" : "";
  write(path, lines.length ? lines.join("\n") + end : "");
  const where = FOR[level];
  const line = !remove
    ? `Remembered ${where}: ${add}`
    : !add
      ? `Forgot ${where}: ${remove}`
      : `Changed what's remembered ${where}: "${remove}" is now "${add}"`;
  return { line, result: `${line}\nThe chat shows the user this line, so don't repeat it.` };
}
