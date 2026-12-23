import { lstatSync, mkdirSync, readFileSync, readlinkSync, realpathSync, renameSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { logError } from "./log.ts";

/**
 * What the user asked the orchestrator to remember (ADR 0038): one markdown file shared by every repo, with a `- `
 * bullet per preference. The user can edit it by hand, so a change keeps every other line as it was.
 */

export const memoryPath = (home = homedir()) => join(home, ".config/orbit/memory.md");

const missing = (e: unknown) => (e as { code?: string }).code === "ENOENT";

function read(path: string): string {
  try { return readFileSync(path, "utf8"); }
  catch (e) { if (missing(e)) return ""; throw e; }
}

/** The file's text, trimmed. Empty with no file, and when it can't be read: the orchestrator still starts. */
export function readMemory(home = homedir()): string {
  try { return read(memoryPath(home)).trim(); }
  catch (e) { logError("engine", "read_memory", e); return ""; }
}

/** The part of a new session's instructions that holds the memory. */
export const memoryInstructions = (memory: string) =>
  "## Memory\n\n" + (memory ? `What the user asked you to remember, from ~/.config/orbit/memory.md. Follow it.\n\n${memory}` : "Nothing is remembered.");

/** What goes in front of a live session's prompt when it needs the memory again. */
export const memoryUpdate = (memory: string) =>
  "[Orbit memory]\n" + (memory ? `What the user asked you to remember, as it is now. It replaces any memory you were given before. Follow it.\n\n${memory}` : "Nothing is remembered now. Any memory you were given before no longer applies.");

/** A preference as the text of one bullet: one line, with no marker. */
const oneBullet = (text = "") => text.replace(/\s*[\r\n]+\s*/g, " ").trim().replace(/^-\s+/, "");

const bulletText = (line: string) => (line.startsWith("- ") ? line.slice(2).trim() : undefined);

/** The file a path stands for, so writing it leaves a symlink in place, even one whose file doesn't exist yet. */
function target(path: string): string {
  try { return realpathSync(path); }
  catch (e) { if (!missing(e)) throw e; }
  try { return lstatSync(path).isSymbolicLink() ? target(resolve(dirname(path), readlinkSync(path))) : path; }
  catch (e) { if (missing(e)) return path; throw e; }
}

function write(path: string, content: string) {
  const to = target(path);
  mkdirSync(dirname(to), { recursive: true });
  const tmp = `${to}.${process.pid}.tmp`;
  writeFileSync(tmp, content);
  renameSync(tmp, to);
}

/**
 * Adds a preference, removes one, or with both replaces one. Throws, having written nothing, when there's nothing to do
 * or `remove` matches no bullet. line is what the chat shows, and is left out when the file already holds the preference.
 */
export function changeMemory(change: { add?: string; remove?: string }, home = homedir()): { line?: string; result: string } {
  const add = oneBullet(change.add), remove = oneBullet(change.remove);
  if (!add && !remove) throw new Error("Nothing to do: send add to save a preference, remove to delete one, or both to change one. Nothing was written.");
  const path = memoryPath(home);
  const before = read(path);
  // Split on "\n" alone, so a "\r" stays on its line.
  const lines = before.split("\n");
  if (before === "" || before.endsWith("\n")) lines.pop();
  const eol = before.includes("\r\n") ? "\r" : "";
  const saved = lines.map(bulletText);
  const at = remove ? saved.indexOf(remove) : -1;
  if (remove && at < 0) {
    const list = saved.filter((s) => s !== undefined).map((s) => `- ${s}`);
    throw new Error(`No saved preference reads "${remove}", so nothing was written. ${list.length ? `The saved preferences:\n${list.join("\n")}` : "Nothing is saved."}`);
  }
  const has = !!add && saved.includes(add);
  if (has && (!remove || add === remove)) return { result: `"${add}" is already saved, so nothing was written.` };
  if (!remove) lines.push(`- ${add}${eol}`);
  // Changing one into another that's already saved only drops the old one.
  else if (add && !has) lines[at] = `- ${add}${lines[at]!.endsWith("\r") ? "\r" : ""}`;
  else lines.splice(at, 1);
  // A file that didn't end in a newline keeps it that way, unless a line was added after its last.
  const end = !remove || before.endsWith("\n") ? "\n" : "";
  write(path, lines.length ? lines.join("\n") + end : "");
  const line = !remove ? `Remembered: ${add}` : !add ? `Forgot: ${remove}` : `Changed what's remembered: "${remove}" is now "${add}"`;
  return { line, result: `${line}\nThe chat shows the user this line, so don't repeat it.` };
}
