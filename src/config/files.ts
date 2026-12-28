import { lstatSync, readdirSync, readFileSync, readlinkSync, realpathSync, statSync } from "node:fs";
import { homedir } from "node:os";
import { basename, dirname, join, resolve } from "node:path";
import { changeProblem, fenced, isYes, newContent, NO, replaceFile, savePending, settleChange, unifiedDiff, utf8, YES } from "./change.ts";
import { editableFolders } from "./workflow.ts";

/**
 * Files outside the repo that the user said yes to (ADR 0041). The orchestrator proposes them, one plan question shows
 * every diff, and only a yes makes Orbit's code write them. They must sit in a folder the user listed in
 * orchestrator.editableFolders.
 * Everything is judged by real path, both when it's proposed and again just before it's written.
 */

/** One proposed file. path is as asked for, in full. real is where it's written. before is what the diff was made from, or null for a new file. */
export type ProposedFile = { path: string; real: string; before: string | null; content: string };
export type PendingFiles = { files: ProposedFile[]; question: string };

const pendingFile = (repo: string) => join(repo, ".orbit/state/file-change.json");
const SETTING = "orchestrator.editableFolders in ~/.config/orbit/config.json";

export const savePendingFiles = (repo: string, pending: PendingFiles | undefined) => savePending(pendingFile(repo), pending);

/** The saved files, or undefined for none or a file that can't be read. */
export function pendingFiles(repo: string): PendingFiles | undefined {
  try {
    const p = JSON.parse(readFileSync(pendingFile(repo), "utf8"));
    const ok = (f: any) => typeof f?.path === "string" && typeof f.real === "string" && typeof f.content === "string" && (f.before === null || typeof f.before === "string");
    return typeof p?.question === "string" && Array.isArray(p.files) && p.files.length && p.files.every(ok) ? p : undefined;
  } catch { return undefined; }
}

const codeOf = (e: unknown) => (e as { code?: string }).code;
const messageOf = (e: unknown) => (e instanceof Error ? e.message : String(e));
const inFull = (path: string, home: string) => resolve(path.startsWith("~/") ? join(home, path.slice(2)) : path);

/** Where a path leads once every link is followed, for a file or folder that may not exist yet. Throws on a link loop. */
function realPath(path: string, links = 0): string {
  try { return realpathSync.native(path); }
  catch (e) { if (codeOf(e) !== "ENOENT") throw e; }
  if (dirname(path) === path) return path;
  const parent = realPath(dirname(path), links);
  let to: string | undefined;
  try { to = readlinkSync(path); } catch { /* not a link: it doesn't exist */ }
  if (to === undefined) return join(parent, basename(path));
  if (links > 40) throw new Error(`too many links at ${path}`);
  return realPath(resolve(parent, to), links + 1);
}

const idOf = (path: string) => { try { const s = statSync(path, { bigint: true }); return `${s.dev}:${s.ino}`; } catch { return undefined; } };
const folded = (path: string) => path.normalize("NFC").toLowerCase();

/**
 * Whether two real paths are the same place. Ones that exist are compared by what's on the disk, so letter case counts
 * only where the disk says so. loose is for refusals: a path that doesn't exist yet then matches in any letter case.
 */
function same(a: string, b: string, loose: boolean): boolean {
  if (a === b) return true;
  const [x, y] = [idOf(a), idOf(b)];
  return x !== undefined && y !== undefined ? x === y : loose && folded(a) === folded(b);
}

/** Whether a real path is the folder or anything in it. */
function within(path: string, folder: string, loose: boolean): boolean {
  for (let at = path; ; at = dirname(at)) {
    if (same(at, folder, loose)) return true;
    if (dirname(at) === at) return false;
  }
}

const isLink = (path: string) => { try { return lstatSync(path).isSymbolicLink(); } catch { return false; } };

/** Where the links among a folder's entries lead. deep looks in its subfolders too. A link that loops leads nowhere. */
function linkedFrom(folder: string, deep: boolean): string[] {
  let entries;
  try { entries = readdirSync(folder, { withFileTypes: true }); }
  catch (e) { if (codeOf(e) === "ENOENT") return []; throw e; }
  return entries.flatMap((entry) => {
    const path = join(folder, entry.name);
    if (entry.isSymbolicLink()) {
      try { return [realPath(path)]; } catch (e) { if (codeOf(e) === "ELOOP") return []; throw e; }
    }
    return deep && entry.isDirectory() ? linkedFrom(path, true) : [];
  });
}

/** What Orbit may write now: the listed folders, and what's off limits even inside one, all as real paths. */
function rules(repo: string, home: string) {
  const mine = realPath(join(home, ".config/orbit"));
  return {
    folders: editableFolders(home).map((f) => realPath(inFull(f, home))),
    repo: realPath(repo),
    // A config or memory file is often a link into a dotfiles folder, so where each one leads is off limits as well.
    orbit: [mine, ...linkedFrom(mine, true), ...linkedFrom(join(repo, ".orbit"), false)],
  };
}

/** Whether a path goes through a folder or file with this name, as asked for, as resolved, or by a link of that name beside or above it. */
function inNamed(name: string, path: string, real: string): boolean {
  if ([path, real].some((p) => p.split("/").some((part) => folded(part) === name))) return true;
  for (let at = dirname(real); ; at = dirname(at)) {
    const link = join(at, name);
    if (isLink(link)) {
      try { if (within(real, realPath(link), true)) return true; } catch (e) { if (codeOf(e) !== "ELOOP") throw e; }
    }
    if (dirname(at) === at) return false;
  }
}

/** Why Orbit won't write this file, or undefined when it may. */
function refusal(path: string, real: string, r: ReturnType<typeof rules>): string | undefined {
  if (within(real, r.repo, true)) return "it's in this repo. Use a task for it (create_task)";
  if (r.orbit.some((o) => within(real, o, true)) || inNamed(".orbit", path, real)) return "it's one of Orbit's own config or memory files, or in a folder of them. write_files never changes those";
  if (inNamed(".git", path, real)) return "it's a .git folder or in one";
  if (!r.folders.some((f) => real !== f && within(real, f, false))) return `it isn't inside a folder listed in ${SETTING}`;
}

/** A file's text now, or null when there's none. Throws on anything a diff can't show. */
function textOf(real: string): string | null {
  const s = statSync(real, { throwIfNoEntry: false });
  if (!s) return null;
  if (!s.isFile()) throw new Error("it isn't a file");
  return utf8(readFileSync(real));
}

type Found = { path: string; real: string; before: string | null };

/** Checks every path against the rules as they are now, and reads each file. problems is one plain line each. */
function inspect(repo: string, paths: string[], home: string): { found: Found[]; problems: string[] } {
  const found: Found[] = [], problems: string[] = [];
  let r: ReturnType<typeof rules>;
  try { r = rules(repo, home); } catch (e) { return { found, problems: [`Orbit couldn't work out which folders it may write in: ${messageOf(e)}.`] }; }
  if (!r.folders.length) return { found, problems: [`No folder is listed in ${SETTING}, so Orbit writes no file outside this repo. The user can list one there. A file in this repo needs a task.`] };
  for (const path of paths) {
    try {
      const real = realPath(path);
      const why = refusal(path, real, r) ?? (unprintable(real) ? "its real path holds a control or invisible character" : undefined);
      if (why) problems.push(`${path}${real === path ? "" : ` (really ${real})`}: ${why}.`);
      else found.push({ path, real, before: textOf(real) });
    } catch (e) { problems.push(`${path}: ${messageOf(e)}.`); }
  }
  return { found, problems };
}

/** Characters that could make a path read as something else in the question. */
const unprintable = (path: string) => /[\p{Cc}\p{Cf}\p{Zl}\p{Zp}]/u.test(path);

/** The question's part about one file: its path, whether it's new, and the diff. */
function section(f: ProposedFile, n: number): string {
  const diff = unifiedDiff(f.before ?? "", f.content, f.before === null ? "/dev/null" : f.real, f.real);
  const lines = [`${n}. ${f.real.includes("`") ? f.real : `\`${f.real}\``}${f.before === null ? " (new file)" : ""}`, ""];
  if (diff) lines.push(fenced(diff));
  else if (f.before === null) lines.push("The new file is empty.");
  // The diff leaves out the newline that ends a file, so a change to it is said in words.
  if (f.before && f.content && f.before.endsWith("\n") !== f.content.endsWith("\n"))
    lines.push(`The newline at the end of the file is ${f.content.endsWith("\n") ? "added" : "removed"}.`);
  return lines.join("\n");
}

/** The files to write and what Orbit asks the user about them. Throws with every reason when any file is refused. */
export function proposeFiles(repo: string, raw: unknown, home = homedir()): { files: ProposedFile[]; text: string; options: string[] } {
  const refuse = (problems: string[]) => new Error(`Refused. Nothing was asked and nothing was written.\n${problems.map((p) => `- ${p}`).join("\n")}\nOne refused file refuses them all.`);
  if (!Array.isArray(raw) || !raw.length) throw refuse(["files must be a list of at least one { path, content } or { path, replacements }."]);
  const shape = raw.flatMap((f: any, i) => {
    if (typeof f?.path !== "string") return [`files[${i}] must have a path, as text.`];
    const shown = JSON.stringify(f.path);
    if (!f.path.startsWith("/") && !f.path.startsWith("~/")) return [`${shown}: path must be absolute or start with ~/.`];
    if (unprintable(f.path)) return [`${shown}: path holds a control or invisible character.`];
    if (f.path.endsWith("/")) return [`${shown}: path names a folder, not a file.`];
    const wrong = changeProblem(f.content, f.replacements);
    return wrong ? [`${shown}: ${wrong}`] : [];
  });
  if (shape.length) throw refuse(shape);

  const wanted = raw as { path: string; content?: unknown; replacements?: unknown }[];
  const { found, problems } = inspect(repo, wanted.map((f) => inFull(f.path, home)), home);
  if (problems.length) throw refuse(problems);
  // Applied only now every path has passed, so a refused one says nothing about what's in it.
  const files = found.flatMap((f, i) => {
    try { return [{ ...f, content: newContent(f.real, f.before, wanted[i]!.content, wanted[i]!.replacements) }]; }
    catch (e) { problems.push(messageOf(e)); return []; }
  });
  if (problems.length) throw refuse(problems);
  files.forEach((f, i) => {
    if (f.before === f.content) problems.push(`${f.real}: it already holds that content. Leave it out.`);
    for (const g of files.slice(0, i)) {
      if (same(f.real, g.real, true)) problems.push(`${f.real}: it's in the list twice.`);
      else if (within(f.real, g.real, true) || within(g.real, f.real, true)) problems.push(`${f.real} and ${g.real}: one can't be a file and the other's folder.`);
    }
  });
  if (problems.length) throw refuse(problems);
  const ask = `Write ${files.length === 1 ? "this file" : `these ${files.length} files`} outside the repo?`;
  return { files, text: [ask, ...files.map((f, i) => section(f, i + 1))].join("\n\n"), options: [YES, NO] };
}

/** What stops the files being written now: a path no longer allowed, or a file that isn't as the diff showed it. */
function outOfDate(repo: string, files: ProposedFile[], home: string): string[] {
  const { found, problems } = inspect(repo, files.map((f) => f.path), home);
  if (problems.length) return problems;
  return files.flatMap((f, i) => {
    const now = found[i]!;
    if (now.real !== f.real) return [`${f.path} now leads to ${now.real}, not ${f.real}.`];
    if (now.before === f.before) return [];
    return [`${f.real} ${f.before === null ? "was new and now exists" : now.before === null ? "was deleted" : "changed"} after the diff was made.`];
  });
}

/**
 * The user answered the plan question `question`. A yes writes the files waiting on it, once every one is checked again.
 * Any other answer, or files left by an older question, writes nothing. They're cleared either way.
 * Returns the line for the chat and the orchestrator's turn, or undefined when no files were waiting on this question.
 */
export function settleFiles(repo: string, question: string, answer: string, home = homedir()): string | undefined {
  const pending = pendingFiles(repo);
  if (!pending) return undefined;
  savePendingFiles(repo, undefined);
  if (pending.question !== question) return undefined;
  const names = pending.files.map((f) => f.real);
  if (!isYes(answer)) return `Orbit wrote nothing outside the repo. These are as they were: ${names.join(", ")}.`;
  const stale = outOfDate(repo, pending.files, home);
  if (stale.length) return `Orbit wrote nothing outside the repo. ${stale.join(" ")} The orchestrator needs to read the files and propose them again with write_files.`;
  for (const [i, f] of pending.files.entries()) {
    try { replaceFile(f.real, f.content, f.before === null ? undefined : statSync(f.real).mode & 0o7777); }
    catch (e) {
      return `Orbit wrote ${i ? names.slice(0, i).join(", ") : "none of the files"}, then couldn't write ${f.real}: ${messageOf(e)}. Not written: ${names.slice(i).join(", ")}.`;
    }
  }
  return `Orbit wrote ${names.join(", ")}.`;
}

/** Settles whatever waits on the plan question: a config change or files outside the repo. Same answers and result as each. */
export function settlePending(repo: string, question: string, answer: string, home = homedir()): string | undefined {
  const said = [settleChange(repo, question, answer, home), settleFiles(repo, question, answer, home)].filter((s) => s !== undefined);
  return said.length ? said.join(" ") : undefined;
}
