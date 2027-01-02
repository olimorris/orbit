import { $ } from "bun";
import { createHash, randomUUID } from "node:crypto";
import {
  chmodSync,
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readlinkSync,
  realpathSync,
  renameSync,
  rmSync,
  symlinkSync,
  unlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { readdir, rm } from "node:fs/promises";
import { buildNote } from "../sandbox/refusals.ts";
import { decideSandbox, type SandboxDecision } from "../sandbox/decide.ts";
import { sandboxedCheck, type Build, type Sandboxed } from "../sandbox/sandbox.ts";
import { sandboxSystem } from "../sandbox/systems.ts";
import { localIn, taskTmpOf } from "../guard/scratch.ts";
import { log } from "../log.ts";
import { HOLD_MS, type Machine, type Short } from "../machine.ts";
import { parseNumstat, type Change } from "../merge/gate.ts";
import type { Places } from "./places.ts";
import type { CheckSet } from "./reload.ts";

/** Awaits a git or gh command and logs it with its exit code. A command that throws is logged, then still throws. */
async function logged<T extends { exitCode: number; stderr?: unknown }>(
  cwd: string,
  cmd: string,
  p: PromiseLike<T>,
): Promise<T> {
  try {
    const r = await p;
    log("git", "cmd", { cmd, cwd, exit: r.exitCode });
    return r;
  } catch (e) {
    const stderr = String((e as { stderr?: unknown }).stderr ?? e);
    log("git", "cmd", { cmd, cwd, exit: (e as { exitCode?: number }).exitCode ?? -1, error: stderr.slice(-500) });
    throw new Error(`${cmd.split(" ").slice(0, 3).join(" ")} failed: ${reason(stderr)}`, { cause: e });
  }
}

/** The line of git or gh output that says what went wrong, without the hints. */
export function reason(output: string): string {
  const lines = output
    .split("\n")
    .map((l) => l.trim())
    .filter((l) => l && !l.startsWith("hint:"));
  return lines.find((l) => l.startsWith("! ") || /^(error|fatal):/.test(l)) ?? lines.at(-1) ?? "no output";
}

/** A folder's git folders: its own, and the one all the repo's worktrees share. */
type GitDirs = { own: string; shared: string };
const gitDirsOf = new Map<string, GitDirs>();

/**
 * Where git keeps a checkout's data. That stays put while the checkout is there, so git is asked once for each folder,
 * and again once either has gone. Throws outside a repo.
 */
async function gitDirs(cwd: string): Promise<GitDirs> {
  const had = gitDirsOf.get(cwd);
  if (had && existsSync(join(cwd, ".git")) && existsSync(join(had.own, "HEAD"))) return had;
  const [own, shared] = (await $`git rev-parse --git-dir --git-common-dir`.cwd(cwd).quiet().text()).split("\n");
  const found = { own: resolve(cwd, own!), shared: realpathSync(resolve(cwd, shared!)) };
  gitDirsOf.set(cwd, found);
  return found;
}

const queues = new Map<string, Promise<unknown>>();

/**
 * Runs commands that write or list .git/worktrees one at a time per repo, within this process. Git dies on a
 * worktree another command is half-way through adding. cwd may be the repo or any of its worktrees.
 */
async function oneAtATime<T>(cwd: string, run: () => PromiseLike<T>): Promise<T> {
  const key = await gitDirs(cwd).then(
    (d) => d.shared,
    () => cwd,
  );
  const next = (queues.get(key) ?? Promise.resolve()).then(run, run);
  queues.set(key, next);
  return next;
}

export async function headSha(repo: string): Promise<string | undefined> {
  const r = await logged(repo, "git rev-parse HEAD", $`git rev-parse HEAD`.cwd(repo).quiet().nothrow());
  return r.exitCode === 0 ? r.text().trim() : undefined;
}

export function slug(s: string) {
  return s
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-|-$/g, "")
    .slice(0, 40);
}

/** Keeps .orbit/state/, .orbit/config.json and .orbit/memory.md out of git through .git/info/exclude, each line once, without touching a committed file. Returns false when the folder isn't a git repo. */
export async function ignoreOrbitFiles(repo: string): Promise<boolean> {
  const dirs = await gitDirs(repo).catch(() => undefined);
  if (!dirs) return false;
  const path = join(dirs.shared, "info/exclude");
  const f = Bun.file(path);
  let text = (await f.exists()) ? await f.text() : "";
  const have = text.split("\n");
  const add = [".orbit/state/", ".orbit/config.json", ".orbit/memory.md"].filter((l) => !have.includes(l));
  if (!add.length) return true;
  mkdirSync(dirname(path), { recursive: true });
  await Bun.write(path, text + (text && !text.endsWith("\n") ? "\n" : "") + add.join("\n") + "\n");
  return true;
}

/** Which of these names git can resolve to an object, asked in one call. None outside a repo. */
async function known(cwd: string, names: string[]): Promise<string[]> {
  const r = await $`git cat-file --batch-check < ${Buffer.from(names.join("\n") + "\n")}`.cwd(cwd).quiet().nothrow();
  // One line for each name, in order: "<sha> <type> <size>", or "<name> missing".
  const lines = r.stdout.toString().split("\n");
  return names.filter((_, i) => /^[0-9a-f]+ \w+ \d+$/.test(lines[i] ?? ""));
}

/** True when git has a branch of that name here or on origin. */
async function branchTaken(repo: string, name: string, remote: boolean): Promise<boolean> {
  if ((await known(repo, [`refs/heads/${name}`, `refs/remotes/origin/${name}`])).length) return true;
  if (!remote) return false;
  const r = await logged(
    repo,
    `git ls-remote --heads origin ${name}`,
    $`git ls-remote --heads origin ${name}`.cwd(repo).quiet().nothrow(),
  );
  return r.exitCode === 0 && r.stdout.toString().trim() !== "";
}

/**
 * The branch name, or the first free one with -2, -3 and so on. Task IDs start again at T1 in a fresh state folder,
 * so an old run's branch can still be on GitHub with other commits, and pushing to it is rejected. remote: whether the
 * repo has one to ask.
 */
export async function freeBranch(repo: string, name: string, remote: boolean): Promise<string> {
  for (let n = 1; ; n++) {
    const candidate = n === 1 ? name : `${name}-${n}`;
    if (!(await branchTaken(repo, candidate, remote))) return candidate;
  }
}

/**
 * The commit a new task starts from: the base branch, just fetched from origin, since the local one trails it after
 * every merge. Local HEAD when there's no remote or the fetch fails. The local branch never moves.
 * missed is set when the fetch failed: the base branch, if known, and the local branch (or commit) used instead.
 */
async function freshBase(
  repo: string,
  remote: boolean,
): Promise<{ start: string; missed?: { base?: string; from: string } }> {
  let branch: string | undefined;
  if (remote) {
    branch = await defaultBranch(repo).catch(() => undefined);
    // A commit, not origin/<branch>, so git doesn't make the base branch the task branch's upstream.
    if (branch && (await fetchBranch(repo, branch)))
      return { start: await revParse(repo, `refs/remotes/origin/${branch}`) };
  }
  log("git", "base_fallback", { repo, branch, why: remote ? "fetch failed" : "no remote" });
  const start = (await headSha(repo))!;
  return {
    start,
    missed: remote ? { base: branch, from: (await currentBranch(repo)) || start.slice(0, 7) } : undefined,
  };
}

/**
 * Creates the task's worktree and branch. It starts from the base branch as origin has it (freshBase), or from the
 * branches of the tasks it builds on: the first one, with the rest merged in. base is where the task's own work starts.
 * missed is freshBase's.
 */
export async function addWorktree(repo: string, id: string, title: string, from: string[] = []) {
  if (!(await headSha(repo))) throw new Error("The repo has no commits yet. Commit once, then try again.");
  await ignoreOrbitFiles(repo);
  const remote = await hasRemote(repo);
  const branch = await freeBranch(repo, `orbit/${id.toLowerCase()}-${slug(title)}`, remote);
  const path = join(repo, ".orbit/state/worktrees", id);
  const { start, missed } = from[0] ? { start: from[0], missed: undefined } : await freshBase(repo, remote);
  await logged(
    repo,
    `git worktree add -b ${branch} ${path} ${start}`,
    oneAtATime(repo, () => $`git worktree add -b ${branch} ${path} ${start}`.cwd(repo).quiet()),
  );
  for (const other of from.slice(1)) {
    const m = await logged(
      path,
      `git merge --no-edit ${other}`,
      $`git merge --no-edit ${other}`.cwd(path).quiet().nothrow(),
    );
    if (m.exitCode !== 0) {
      await $`git merge --abort`.cwd(path).quiet().nothrow();
      throw new Error(`The branches this task builds on conflict: ${from[0]} and ${other}. Resolve that, then retry.`);
    }
  }
  return { branch, path, base: (await headSha(path))!, missed };
}

/** Every file the branch changed since base, committed or not. */
export async function changedFiles(worktree: string, base: string): Promise<string[]> {
  const committed = await committedFiles(worktree, base);
  // -uall lists each new file, not just its new directory, so a new file in a new folder is checked against owned paths by name.
  const dirty = await dirtyFiles(worktree);
  return [...new Set([...committed, ...dirty].map((f) => f.trim()).filter(Boolean))];
}

/** Every file the branch's commits changed since base. */
export async function committedFiles(worktree: string, base: string): Promise<string[]> {
  return (await $`git diff --name-only ${base}...HEAD`.cwd(worktree).quiet().text())
    .split("\n")
    .map((f) => f.trim())
    .filter(Boolean);
}

/**
 * The git tree of the worktree's files as they are now: untracked ones count, ignored ones don't, and committing them
 * changes nothing. Built in an index of its own, so the worktree's index is left alone.
 */
export async function worktreeTree(worktree: string): Promise<string> {
  const dir = mkdtempSync(join(tmpdir(), "orbit-index-"));
  const env = { ...process.env, GIT_INDEX_FILE: join(dir, "index") };
  try {
    // From HEAD, so a tracked file that an ignore rule matches still counts.
    await logged(worktree, "git read-tree HEAD", $`git read-tree HEAD`.cwd(worktree).env(env).quiet());
    await logged(worktree, "git add -A", $`git add -A`.cwd(worktree).env(env).quiet());
    const leave = sandboxSystem().leftovers(worktree, await untracked(worktree));
    if (leave.length) await $`git rm -q --cached --ignore-unmatch -- ${leave}`.cwd(worktree).env(env).quiet();
    return (await logged(worktree, "git write-tree", $`git write-tree`.cwd(worktree).env(env).quiet())).text().trim();
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

/** What each path holds: "-" for nothing, "d" for a folder, a symlink's target, or a file's mode and blob. */
export type Contents = Record<string, string>;

/** Records what the paths hold now. Files are written to git's object store, so restoreContents can put them back. */
export async function readContents(worktree: string, paths: string[]): Promise<Contents> {
  const held: Contents = {};
  const files: { path: string; mode: string }[] = [];
  for (const path of paths) {
    let stat;
    try {
      stat = lstatSync(join(worktree, path));
    } catch {
      held[path] = "-";
      continue;
    }
    if (stat.isSymbolicLink()) held[path] = "l " + readlinkSync(join(worktree, path));
    else if (stat.isFile()) files.push({ path, mode: stat.mode & 0o111 ? "755" : "644" });
    else held[path] = "d";
  }
  for (let i = 0; i < files.length; i += 500) {
    const some = files.slice(i, i + 500);
    const oids = (
      await $`git hash-object -w --no-filters -- ${some.map((f) => f.path)}`.cwd(worktree).quiet().text()
    ).split("\n");
    some.forEach((f, n) => (held[f.path] = `${f.mode} ${oids[n]}`));
  }
  return held;
}

/** Puts paths back as readContents found them, and unstages them. A folder is left as it is. */
export async function restoreContents(worktree: string, held: Contents): Promise<void> {
  for (const [path, was] of Object.entries(held)) {
    await $`git reset -q -- ${path}`.cwd(worktree).quiet().nothrow();
    if (was === "d") continue;
    const full = join(worktree, path);
    rmSync(full, { recursive: true, force: true });
    if (was === "-") continue;
    mkdirSync(dirname(full), { recursive: true });
    const [kind, ...rest] = was.split(" ");
    if (kind === "l") {
      symlinkSync(rest.join(" "), full);
      continue;
    }
    writeFileSync(full, (await $`git cat-file blob ${rest[0]!}`.cwd(worktree).quiet()).stdout);
    chmodSync(full, parseInt(kind!, 8));
  }
}

/** Every untracked file, but for ignored ones. */
const untracked = async (worktree: string) =>
  (await $`git ls-files --others --exclude-standard -z`.cwd(worktree).quiet().text()).split("\0").filter(Boolean);

/** Removes the untracked files that the sandbox made and nothing has written, because git stops at a file it doesn't know. */
async function removeLeftovers(worktree: string): Promise<void> {
  for (const file of sandboxSystem().leftovers(worktree, await untracked(worktree))) {
    try {
      unlinkSync(join(worktree, file));
    } catch {
      /* it's gone already */
    }
  }
}

/** Every file with changes not yet committed, untracked ones too. A rename lists both paths. */
export async function dirtyFiles(worktree: string): Promise<string[]> {
  const out = (await $`git status --porcelain -z -uall`.cwd(worktree).quiet().text()).split("\0");
  const files: string[] = [];
  const untrackedFiles = out.filter((entry) => entry.startsWith("??")).map((entry) => entry.slice(3));
  const leftovers = new Set(sandboxSystem().leftovers(worktree, untrackedFiles));
  for (let i = 0; i < out.length; i++) {
    const entry = out[i]!;
    if (entry.length < 4 || (entry.startsWith("??") && leftovers.has(entry.slice(3)))) continue;
    files.push(entry.slice(3));
    // A rename or copy is followed by the path it came from.
    if (/[RC]/.test(entry.slice(0, 2)) && out[i + 1]) files.push(out[++i]!);
  }
  return files;
}

/**
 * headSha and dirtyFiles in one git call, for a caller that needs both at the same moment. head is undefined in a repo
 * with no commits.
 */
export async function headAndDirty(worktree: string): Promise<{ head?: string; dirty: string[] }> {
  // --no-ahead-behind saves git from counting the commits between the branch and its upstream, which nothing reads.
  const out = (
    await $`git status --porcelain=v2 --branch --no-ahead-behind -z -uall`.cwd(worktree).quiet().text()
  ).split("\0");
  // How many fields come before the path: 1 is a changed file, 2 a rename or copy, u a conflict and ? an untracked file.
  const before: Record<string, number> = { "1": 8, "2": 9, u: 10, "?": 1 };
  let head: string | undefined;
  const dirty: string[] = [];
  const untrackedFiles = out.filter((entry) => entry.startsWith("? ")).map((entry) => entry.slice(2));
  const leftovers = new Set(sandboxSystem().leftovers(worktree, untrackedFiles));
  for (let i = 0; i < out.length; i++) {
    const fields = out[i]!.split(" ");
    // "(initial)" in a repo with no commits.
    if (fields[0] === "#" && fields[1] === "branch.oid" && fields[2] !== "(initial)") head = fields[2];
    const skip = before[fields[0]!];
    if (!skip || (fields[0] === "?" && leftovers.has(fields.slice(1).join(" ")))) continue;
    dirty.push(fields.slice(skip).join(" "));
    // A rename or copy is followed by the path it came from.
    if (fields[0] === "2") dirty.push(out[++i]!);
  }
  return { head, dirty };
}

/** Files changed in the worktree but not staged, untracked ones too. */
export async function unstagedFiles(worktree: string): Promise<string[]> {
  const changed = await $`git diff --name-only -z`.cwd(worktree).quiet().text();
  const others = await untracked(worktree);
  const leftovers = new Set(sandboxSystem().leftovers(worktree, others));
  return [...new Set([...changed.split("\0").filter(Boolean), ...others.filter((file) => !leftovers.has(file))])];
}

/**
 * Puts exactly these paths back as the last commit left them: tracked files are restored, files the commit doesn't
 * have are unstaged and deleted. Nothing else in the worktree is touched.
 */
export async function revertPaths(worktree: string, files: string[]): Promise<void> {
  if (!files.length) return;
  const inHead = new Set(
    (await $`git ls-tree -r --name-only -z HEAD -- ${files}`.cwd(worktree).quiet().nothrow().text())
      .split("\0")
      .filter(Boolean),
  );
  const restore = files.filter((f) => inHead.has(f));
  const remove = files.filter((f) => !inHead.has(f));
  if (restore.length)
    await logged(worktree, "git checkout HEAD --", $`git checkout HEAD -- ${restore}`.cwd(worktree).quiet().nothrow());
  if (remove.length) {
    await $`git reset -q -- ${remove}`.cwd(worktree).quiet().nothrow();
    await logged(worktree, "git clean", $`git clean -fdq -- ${remove}`.cwd(worktree).quiet().nothrow());
  }
}

/** Where the branch is on origin: its commit, "" when it isn't there, or undefined when there's no remote or git can't reach it. */
export async function remoteHead(worktree: string, branch: string): Promise<string | undefined> {
  // With no remote this fails, so there's no need to ask for the remotes first.
  const r = await logged(
    worktree,
    `git ls-remote --heads origin ${branch}`,
    $`git ls-remote --heads origin ${branch}`.cwd(worktree).quiet().nothrow(),
  );
  return r.exitCode === 0 ? (r.stdout.toString().trim().split(/\s+/)[0] ?? "") : undefined;
}

/** Stages the given files and commits them, and nothing else. Returns whether a commit was made. */
/** A listed path covers itself and everything under it: `bench` covers `bench/a.ts`, not `benchmark.ts`. */
function covers(listed: string, file: string): boolean {
  const dir = listed.replace(/\/+$/, "");
  return file === dir || file.startsWith(`${dir}/`);
}

export async function commitFiles(worktree: string, files: string[], message: string): Promise<boolean> {
  if (!files.length) return false;
  // A path gone from disk can't go through `git add`: it errors when the index lacks it too. Stage its deletion instead.
  const onDisk = files.filter((f) => lstatSync(join(worktree, f), { throwIfNoEntry: false }));
  const gone = files.filter((f) => !onDisk.includes(f));
  // An ignored path can't go through `git add` either. Its staged deletions are committed as they are.
  const ignored = new Set<string>();
  for (const f of onDisk)
    if ((await $`git check-ignore -q -- ${f}`.cwd(worktree).quiet().nothrow()).exitCode === 0) ignored.add(f);
  const here = onDisk.filter((f) => !ignored.has(f));
  if (here.length) await logged(worktree, "git add", $`git add -- ${here}`.cwd(worktree).quiet());
  if (gone.length)
    await logged(worktree, "git rm", $`git rm -q -r --cached --ignore-unmatch -- ${gone}`.cwd(worktree).quiet());
  const index = async () =>
    (await $`git diff --cached --name-only --no-renames -z`.cwd(worktree).quiet().text()).split("\0").filter(Boolean);
  // Something else may have staged more, such as a setup command or the worker's `git add -A`.
  let staged = await index();
  const others = staged.filter((f) => !files.some((g) => covers(g, f)));
  if (others.length) {
    await logged(worktree, "git reset", $`git reset -q -- ${others}`.cwd(worktree).quiet().nothrow());
    staged = await index();
  }
  if (!staged.length) return false;
  await logged(worktree, `git commit -m ${message}`, $`git commit -q -m ${message}`.cwd(worktree).quiet());
  return true;
}

const KINDS = /^(feat|fix|chore|docs|refactor|test|perf|build|ci|style)(\([^)]*\))?!?:/i;

/** How commit messages and PR titles are written: the format, and the types and scopes a task may use. Empty scopes allow any. */
export type CommitFormat = { format: string; types: string[]; scopes: string[] };
export const STANDARD_TYPES = ["feat", "fix", "chore", "docs", "refactor", "test", "perf", "build", "ci", "style"];
export const CONVENTIONAL_FORMAT = "{type}({scope}): {subject}";
export const conventional: CommitFormat = { format: CONVENTIONAL_FORMAT, types: STANDARD_TYPES, scopes: [] };
export const plain: CommitFormat = { format: "{title}", types: STANDARD_TYPES, scopes: [] };
export const PLACEHOLDERS = ["type", "scope", "subject", "id", "title"];

/** The type today's word rules give a title. */
export function inferType(title: string): string {
  const t = title.trim();
  return /^(fix|repair|resolve|correct|patch)\b/i.test(t)
    ? "fix"
    : /^(refactor|rename|move|extract|clean|simplify|restructure)\b/i.test(t)
      ? "refactor"
      : /^(test|cover)\b/i.test(t)
        ? "test"
        : /^(doc|document|readme)/i.test(t)
          ? "docs"
          : "feat";
}

/** The title without a leading series prefix like "Lifecycles 5: ", with its first letter lowercased unless the first word has another capital. */
function subjectOf(title: string): string {
  const t = title.trim().replace(/^[\p{L}][\p{L}\p{N}-]*(?:\s+[\p{L}][\p{L}\p{N}-]*)*\s+\d+:\s+/u, "");
  const [first = ""] = t.split(/\s/);
  return /\p{Lu}/u.test(first.slice(1)) ? t : `${t.charAt(0).toLowerCase()}${t.slice(1)}`;
}

/**
 * Fills a format in. An empty placeholder drops with its brackets and the spacing around it: `feat(): x` becomes `feat: x`.
 * A title already in conventional form is used as it is with the conventional format.
 */
export function commitMessage(
  title: string,
  commits: CommitFormat = conventional,
  parts: { type?: string; scope?: string; id?: string } = {},
): string {
  const t = title.trim();
  if (commits.format === CONVENTIONAL_FORMAT && KINDS.test(t)) return t;
  const values: Record<string, string> = {
    type: parts.type ?? inferType(t),
    scope: parts.scope ?? "",
    subject: subjectOf(t),
    id: parts.id ?? "",
    title: t,
  };
  const text = commits.format.replace(
    /(\s*)(?:([(\[<])\{(\w+)\}([)\]>])|\{(\w+)\})(\s*)/g,
    (
      _m,
      before: string,
      open: string | undefined,
      name: string | undefined,
      close: string | undefined,
      bare: string | undefined,
      after: string,
    ) => {
      const v = values[name ?? bare ?? ""] ?? "";
      if (v) return before + (open ?? "") + v + (close ?? "") + after;
      return before && after ? " " : "";
    },
  );
  return text.trim();
}

/** The message for a task: its saved type and scope, else the word rules' type and no scope. A type the format doesn't list gives way to its first one. */
export function taskMessage(
  task: { id: string; title: string; type?: string; scope?: string },
  commits: CommitFormat = conventional,
): string {
  return commitMessage(task.title, commits, { type: taskType(task, commits), scope: task.scope, id: task.id });
}

/** The commit type of a task: its saved one, else the word rules' guess when the format lists it, else the format's first. */
export function taskType(task: { title: string; type?: string }, commits: CommitFormat = conventional): string {
  const guess = inferType(task.title);
  return task.type ?? (commits.types.includes(guess) ? guess : (commits.types[0] ?? guess));
}

/** The reason a type or scope isn't allowed, naming what is. Nothing when it's fine. */
export function commitPartProblem(commits: CommitFormat, input: { type?: string; scope?: string }): string | undefined {
  if (input.type !== undefined && !commits.types.includes(input.type))
    return `type "${input.type}" isn't allowed in this repo. Allowed types: ${commits.types.join(", ")}.`;
  if (input.scope !== undefined && input.scope !== "" && commits.scopes.length && !commits.scopes.includes(input.scope))
    return `scope "${input.scope}" isn't allowed in this repo. Allowed scopes: ${commits.scopes.join(", ")}.`;
  return undefined;
}

export async function diff(worktree: string, base: string): Promise<string> {
  return $`git diff ${base}...HEAD`.cwd(worktree).quiet().text();
}

/** The process groups of the checks running now, so a quit or a reload can stop them. */
const runningChecks = new Set<number>();

/** The default number of check slots. `checks.concurrency` in config.json changes it. */
export const CHECK_SLOTS = 1;

/**
 * Check slots: one pool for every task, so checks can't swamp the machine. Waiting checks start in the order they asked.
 * With workers.maxAcrossRepos set, `shared` holds the slots and the line instead, for every open Orbit (ADR 0060).
 */
let slots = CHECK_SLOTS;
let shared: Places | undefined;
/** Set with holdNewWorkWhenMachineBusy on: a check that has its slot waits while this is short of memory or CPU (ADR 0061). */
let machine: Machine | undefined;
let taken = 0;
const waiting: (() => void)[] = [];

export function setCheckSlots(n: number, places?: Places, on?: Machine) {
  slots = n;
  shared = places;
  machine = on;
  fillSlots();
}

function fillSlots() {
  while (taken < slots && waiting.length) {
    taken++;
    waiting.shift()!();
  }
}

/** Resolves once the check has a slot, with what gives it back. A check stopped while it waits leaves the line, and rejects with the reason. */
function takeSlot(cwd: string, command: string, task?: string, stop?: AbortSignal): Promise<() => void> {
  if (shared) return takeShared(shared, cwd, command, task, stop);
  if (taken < slots && !waiting.length) {
    taken++;
    return Promise.resolve(freeSlot);
  }
  log("check", "wait", { command, cwd, slots, ahead: waiting.length }, task);
  return new Promise((resolve, reject) => {
    const leave = () => {
      const i = waiting.indexOf(go);
      if (i >= 0) waiting.splice(i, 1);
      reject(stop!.reason);
    };
    const go = () => {
      stop?.removeEventListener("abort", leave);
      resolve(freeSlot);
    };
    waiting.push(go);
    stop?.addEventListener("abort", leave, { once: true });
  });
}

function freeSlot() {
  taken--;
  fillSlots();
}

/** How often a check in the shared line looks for a free slot. Another Orbit gives one back without telling this one. */
const SHARED_LOOK_MS = 500;
/** Wakes this Orbit's checks in the shared line, as one of its own gives its slot back. */
const looks = new Set<() => void>();

function nextLook(stop?: AbortSignal): Promise<void> {
  return new Promise((resolve) => {
    const go = () => {
      clearTimeout(timer);
      looks.delete(go);
      stop?.removeEventListener("abort", go);
      resolve();
    };
    const timer = setTimeout(go, SHARED_LOOK_MS);
    looks.add(go);
    stop?.addEventListener("abort", go, { once: true });
  });
}

async function takeShared(
  places: Places,
  cwd: string,
  command: string,
  task?: string,
  stop?: AbortSignal,
): Promise<() => void> {
  const id = randomUUID();
  const give = () => {
    places.giveCheck(id);
    for (const look of [...looks]) look();
  };
  try {
    // It asks before it finds the Orbits that are gone, so its spot in line is from when it asked.
    for (let tries = 0; ; tries++) {
      if (places.takeCheck(id, slots)) return give;
      if (tries === 1) log("check", "wait", { command, cwd, slots, shared: true }, task);
      if (tries) await nextLook(stop);
      stop?.throwIfAborted();
      // Orbit is quitting: the check never starts, and its call never resolves.
      if (places.closed) return await new Promise<never>(() => {});
      await places.refresh();
      stop?.throwIfAborted();
    }
  } catch (e) {
    give();
    throw e;
  }
}

/** Told what a check with a slot waits for, then undefined once it starts or is stopped. The check waits for it to settle. */
export type OnWait = (what: Short | undefined) => Promise<void>;

/** Resolves once the machine has room, or after HOLD_MS. A check stopped while it waits rejects with the reason. */
async function machineRoom(
  on: Machine,
  cwd: string,
  command: string,
  task?: string,
  stop?: AbortSignal,
  onWait?: OnWait,
): Promise<void> {
  const short = (): Short | undefined => (on.isShort("memory") ? "memory" : on.isShort("CPU") ? "CPU" : undefined);
  let what = short();
  if (!what) return;
  const since = on.now();
  log("check", "machine_wait", { command, cwd, what }, task);
  try {
    for (; what; what = short()) {
      if (on.now() - since >= HOLD_MS) {
        log("check", "forced_start", { command, cwd, what }, task);
        return;
      }
      await onWait?.(what);
      await on.nextReading(stop);
      stop?.throwIfAborted();
    }
  } finally {
    await onWait?.(undefined);
  }
}

/** How many times stopChecks() has run, so a check that was waiting for the machine then knows never to start. */
let quits = 0;

/**
 * Stops every running check and all it started. Orbit calls it when it quits. A check still waiting for a slot or for the
 * machine never starts, and its call never resolves, so nothing acts on a result it doesn't have. A reload stops checks
 * through runCheck's `stop` instead, which rejects them.
 */
export function stopChecks() {
  quits++;
  waiting.length = 0;
  for (const pid of runningChecks) stopGroup(pid);
}

function stopGroup(pid: number) {
  try {
    process.kill(-pid, "SIGKILL");
  } catch {
    /* already gone */
  }
}

/** refused: set when it failed inside the sandbox and that may be why. It says what was refused, and the setting that helps. */
export type CheckRun = { ok: boolean; output: string; refused?: string };
/** Set for a check on a task's code: what its worker may write, and whether the user turned the sandbox off for this repo's workers. */
export type CheckBuild = Build & { off: boolean };

/** The default time a check gets before Orbit stops it. `checks.timeoutMinutes` in config.json changes it. */
export const CHECK_MINUTES = 15;

/**
 * Runs a check, once a slot is free (ADR 0023). It runs at low CPU priority, in a session of its own, with no terminal,
 * so nothing it starts can be paused by Orbit's terminal, and its process group can be stopped whole. With its slot, it
 * waits while the machine is short of memory or CPU, if holdNewWorkWhenMachineBusy is on (ADR 0061). `minutes` counts from when it
 * starts. Past that it's stopped and fails.
 *
 * Aborting `stop` kills a running check's process group and drops a waiting one, and no check given it starts after.
 * Each call rejects with the signal's reason, so a stopped check is never read as a result.
 *
 * `set` is the set of checks it's part of. While that's held, a check that hasn't started leaves the line, gives back any
 * slot it has, and asks again once it's let go.
 *
 * With `build`, it runs inside the sandbox where that works, and as it always has where it doesn't (ADR 0075). One that
 * fails inside is never run again outside.
 */
export async function runCheck(
  cwd: string,
  command: string,
  task?: string,
  minutes = CHECK_MINUTES,
  stop?: AbortSignal,
  onWait?: OnWait,
  build?: CheckBuild,
  set?: CheckSet,
): Promise<CheckRun> {
  for (;;) {
    await set?.open(stop);
    const held = set?.held;
    const wait = stop && held ? AbortSignal.any([stop, held]) : (stop ?? held);
    try {
      return await inSlot(cwd, command, task, minutes, stop, wait, onWait, build, set);
    } catch (e) {
      // A held check asks again. If the reload has stopped it by then too, open() rejects with that reason, never with this one.
      if (!held?.aborted || e !== held.reason) throw e;
    }
  }
}

/** Takes a slot and runs the check. Aborting `wait` drops it while it waits. Aborting `stop` also kills it once it runs. */
async function inSlot(
  cwd: string,
  command: string,
  task: string | undefined,
  minutes: number,
  stop?: AbortSignal,
  wait?: AbortSignal,
  onWait?: OnWait,
  build?: CheckBuild,
  set?: CheckSet,
): Promise<CheckRun> {
  wait?.throwIfAborted();
  const give = await takeSlot(cwd, command, task, wait);
  try {
    // It can be stopped between getting its slot and getting here.
    wait?.throwIfAborted();
    const before = quits;
    if (machine) await machineRoom(machine, cwd, command, task, wait, onWait);
    const sandbox =
      quits === before && build
        ? await decideSandbox({ kind: "check", withoutSandbox: build.off }, process.env)
        : undefined;
    if (quits !== before) {
      give();
      return await new Promise<never>(() => {});
    }
    wait?.throwIfAborted();
    set?.start();
    return await spawnCheck(cwd, command, task, minutes, stop, build, sandbox);
  } finally {
    give();
  }
}

async function spawnCheck(
  cwd: string,
  command: string,
  task: string | undefined,
  minutes: number,
  stop?: AbortSignal,
  build?: CheckBuild,
  sandbox?: SandboxDecision,
): Promise<CheckRun> {
  if (build?.tmp && sandbox?.works) mkdirSync(build.tmp, { recursive: true, mode: 0o700 });
  const box = build && sandbox?.works ? sandboxedCheck(command, cwd, build, process.env) : undefined;
  try {
    return await spawnIn(
      box,
      cwd,
      command,
      task,
      minutes,
      stop,
      sandbox && (sandbox.works ? { on: true } : { on: false, why: sandbox.why }),
    );
  } finally {
    box?.remove();
  }
}

async function spawnIn(
  box: Sandboxed | undefined,
  cwd: string,
  command: string,
  task: string | undefined,
  minutes: number,
  stop: AbortSignal | undefined,
  sandbox: object | undefined,
): Promise<CheckRun> {
  const p = Bun.spawn(["nice", "-n", "10", ...(box?.command ?? ["sh", "-c", command])], {
    cwd,
    env: { ...process.env, ...box?.env },
    stdin: "ignore",
    stdout: "pipe",
    stderr: "pipe",
    detached: true,
  });
  runningChecks.add(p.pid);
  const kill = () => stopGroup(p.pid);
  stop?.addEventListener("abort", kill, { once: true });
  let timedOut = false;
  const timer = setTimeout(() => {
    timedOut = true;
    stopGroup(p.pid);
  }, minutes * 60_000);
  try {
    const reads = Promise.all([new Response(p.stdout).text(), new Response(p.stderr).text()]);
    const code = await p.exited;
    // Anything the check left running goes too. It could hold the output open, and a check has no business outliving itself.
    stopGroup(p.pid);
    const [out, said] = await reads;
    // The sandbox says on stderr which sites it refused, among the check's own lines.
    const err = box?.refusals
      ? said
          .split("\n")
          .filter((l) => !box.refusals!.line(l))
          .join("\n")
      : said;
    if (stop?.aborted) {
      log("check", "stopped", { command, cwd }, task);
      throw stop.reason;
    }
    const note = timedOut
      ? `\nTimed out after ${minutes} minute${minutes === 1 ? "" : "s"}, so Orbit stopped it.\n`
      : "";
    const output = (out + err + note).slice(-4000);
    const exit = timedOut ? "timeout" : code;
    const ok = !timedOut && code === 0;
    const refused = !ok && box ? buildNote((await box.refusals?.settled("")) ?? "", out + err) : "";
    log(
      "check",
      "run",
      {
        command,
        cwd,
        exit,
        ...(sandbox ? { sandbox } : {}),
        ...(refused ? { refused } : {}),
        tail: output.trim().split("\n").slice(-10).join("\n"),
      },
      task,
    );
    return { ok, output, ...(refused ? { refused } : {}) };
  } finally {
    clearTimeout(timer);
    stop?.removeEventListener("abort", kill);
    runningChecks.delete(p.pid);
  }
}

/**
 * Removes a finished task's worktree. The branch stays, since it holds the work. Only a merged task's goes, through deleteBranch.
 * Without --force, so a worktree with uncommitted changes is left alone rather than lost.
 * aside: outside oneAtATime's queue, so a task that's starting never waits for a big folder to go. Git can add a worktree
 * while another is half removed. The other way round the removal can fail, so aside is for one that's tried again later.
 */
export async function removeWorktree(repo: string, path: string, { aside = false } = {}): Promise<boolean> {
  // Git keeps one with a file it doesn't know, and a session that was killed can leave an empty one.
  if (existsSync(path)) await removeLeftovers(path).catch(() => {});
  const remove = async () => $`git worktree remove ${path}`.cwd(repo).quiet().nothrow();
  const r = await logged(repo, `git worktree remove ${path}`, aside ? remove() : oneAtATime(repo, remove));
  return r.exitCode === 0;
}

/**
 * A hash of a worktree's uncommitted changes: each changed path with what it holds, untracked ones too. Undefined with
 * none.
 */
export async function uncommitted(worktree: string): Promise<string | undefined> {
  const paths = (await dirtyFiles(worktree)).sort();
  if (!paths.length) return undefined;
  const held = await readContents(worktree, paths);
  return new Bun.CryptoHasher("sha256").update(JSON.stringify(paths.map((p) => [p, held[p]]))).digest("hex");
}

/** True while the local branch exists. */
export async function branchExists(repo: string, branch: string): Promise<boolean> {
  return (await $`git rev-parse --verify --quiet ${"refs/heads/" + branch}`.cwd(repo).quiet().nothrow()).exitCode === 0;
}

/** Force-deletes a local branch. False when git refuses, such as while a worktree still has it checked out. */
export async function deleteBranch(repo: string, branch: string): Promise<{ ok: boolean; why?: string }> {
  const r = await logged(
    repo,
    `git branch -D ${branch}`,
    oneAtATime(repo, () => $`git branch -D ${branch}`.cwd(repo).quiet().nothrow()),
  );
  return r.exitCode === 0 ? { ok: true } : { ok: false, why: r.stderr.toString().trim() };
}

/** Removes origin/<branch>, the local record of a branch on origin, and no other ref. One that's already gone is fine. */
export async function deleteTrackingRef(repo: string, branch: string): Promise<{ ok: boolean; why?: string }> {
  const ref = `refs/remotes/origin/${branch}`;
  const r = await logged(repo, `git update-ref -d ${ref}`, $`git update-ref -d ${ref}`.cwd(repo).quiet().nothrow());
  return r.exitCode === 0 ? { ok: true } : { ok: false, why: r.stderr.toString().trim() };
}

/** Runs in a throwaway checkout of a commit at path, with no branch. The checkout is removed afterwards, whatever happens. */
export async function withCheckout<T>(repo: string, path: string, commit: string, run: () => Promise<T>): Promise<T> {
  const remove = async () => {
    await logged(
      repo,
      `git worktree remove --force ${path}`,
      oneAtATime(repo, () => $`git worktree remove --force ${path}`.cwd(repo).quiet().nothrow()),
    );
    // Git refuses some, such as one it only half made.
    rmSync(path, { recursive: true, force: true });
    await oneAtATime(repo, () => $`git worktree prune`.cwd(repo).quiet().nothrow());
  };
  // An Orbit that closed part way leaves its checkout behind.
  if (existsSync(path)) await remove();
  try {
    await logged(
      repo,
      `git worktree add --detach ${path} ${commit}`,
      oneAtATime(repo, () => $`git worktree add --detach ${path} ${commit}`.cwd(repo).quiet()),
    );
    return await run();
  } finally {
    await remove();
  }
}

export async function hasRemote(cwd: string) {
  return (await $`git remote`.cwd(cwd).quiet().text()).trim() !== "";
}

const ON_GITHUB =
  /^(?:(?:https?|ssh|git):\/\/(?:[^/@]+@)?(?:ssh\.|www\.)?github\.com(?::\d+)?\/|(?:[^/@:]+@)?github\.com:)/i;

/** True for a scratch repo: it lies in a task temp folder and its origin is a local path in that same folder (live tests). */
export async function scratchOrigin(repo: string): Promise<boolean> {
  const tmp = taskTmpOf(repo);
  if (!tmp) return false;
  const used = (await $`git remote get-url origin`.cwd(repo).quiet().nothrow()).stdout.toString().trim();
  return !!used && localIn(tmp, used);
}

/**
 * Why Orbit can't push and open PRs here, and how to fix it, or undefined when origin is on GitHub. The URL counts
 * as written in git's config or as git rewrites it with url.<base>.insteadOf, so a shorthand like gh:o/r passes.
 */
export async function originProblem(repo: string): Promise<{ problem: string; fix: string } | undefined> {
  const url = (await $`git config --get remote.origin.url`.cwd(repo).quiet().nothrow()).stdout.toString().trim();
  if (!url)
    return {
      problem: "This repo has no remote named origin.",
      fix: "Add one with `git remote add origin https://github.com/<owner>/<repo>.git`.",
    };
  if (ON_GITHUB.test(url)) return undefined;
  const used = (await $`git remote get-url origin`.cwd(repo).quiet().nothrow()).stdout.toString().trim();
  if (ON_GITHUB.test(used)) return undefined;
  if (await scratchOrigin(repo)) return undefined;
  return {
    problem: "The remote origin isn't on GitHub.",
    fix: "Point it at GitHub with `git remote set-url origin https://github.com/<owner>/<repo>.git`.",
  };
}

/**
 * Every file the branch changes against its base, with lines added plus removed. A moved file is listed under both its
 * paths, and only the lines edited in it count. Undefined when git can't say.
 */
export async function prChanges(repo: string, base: string, branch: string): Promise<Change[] | undefined> {
  const r = await logged(
    repo,
    `git diff --numstat --find-renames ${base}...${branch}`,
    $`git diff -z --numstat --find-renames --no-ext-diff --no-textconv ${base}...${branch}`.cwd(repo).quiet().nothrow(),
  );
  return r.exitCode === 0 ? parseNumstat(r.stdout.toString()) : undefined;
}

/** Pushes the task's branch. It's Orbit's own and may have been rebased since an earlier push, which this replaces. */
export async function push(worktree: string, branch: string): Promise<void> {
  await logged(
    worktree,
    `git push --force-with-lease -u origin ${branch}`,
    $`git push --force-with-lease -u origin ${branch}`.cwd(worktree).quiet(),
  );
}

/** Pushes the branch and opens a draft PR with gh. Orbit's code merges it once the gate allows. */
export async function openPr(
  worktree: string,
  branch: string,
  title: string,
  body: string,
  baseBranch?: string,
): Promise<string> {
  await push(worktree, branch);
  const base = baseBranch ? ["--base", baseBranch] : [];
  // Squash-merge makes the PR title the commit subject, so the caller passes the finished commit message.
  const prTitle = title;
  const create = async (draft: string[]) => {
    const r = await logged(
      worktree,
      `gh pr create ${draft.join(" ")} --head ${branch} ${base.join(" ")} --title ${prTitle}`,
      $`gh pr create ${draft} --head ${branch} ${base} --title ${prTitle} --body ${body}`.cwd(worktree).quiet(),
    );
    return r.text().trim();
  };
  try {
    return await create(["--draft"]);
  } catch (e) {
    // Some plans don't allow drafts on private repos. This wording hasn't been checked against live GitHub.
    const stderr = String((e as { cause?: { stderr?: unknown } }).cause?.stderr ?? "");
    if (!/draft pull requests are not supported/i.test(stderr)) throw e;
    return create([]);
  }
}

/**
 * The branch origin's HEAD points at, like "main". Origin is asked first: the local origin/HEAD is set at clone time and
 * can name a branch deleted long ago. Falls back to the local one, then asks gh. Throws when none of them knows.
 */
export async function defaultBranch(cwd: string): Promise<string> {
  const r = await logged(
    cwd,
    "git ls-remote --symref origin HEAD",
    $`git ls-remote --symref origin HEAD`.cwd(cwd).quiet().nothrow(),
  );
  const remote = r.stdout.toString().match(/ref: refs\/heads\/(\S+)\s+HEAD/)?.[1];
  if (remote) return remote;
  const local = await $`git symbolic-ref --short refs/remotes/origin/HEAD`.cwd(cwd).quiet().nothrow();
  if (local.exitCode === 0 && local.text().trim())
    return local
      .text()
      .trim()
      .replace(/^origin\//, "");
  const gh = await logged(
    cwd,
    "gh repo view --json defaultBranchRef",
    $`gh repo view --json defaultBranchRef -q .defaultBranchRef.name`.cwd(cwd).quiet().nothrow(),
  );
  const named = gh.exitCode === 0 ? gh.stdout.toString().trim() : "";
  if (named) return named;
  throw new Error(
    "Can't find the repo's default branch. Check that origin can be reached, or run `git remote set-head origin --auto`.",
  );
}

/**
 * The commits on a task's PR that came after the reviewed one, as "<short sha> <subject>", oldest first. It leaves out
 * merges, the base's own commits and rebased copies whose patch didn't change. Undefined when git can't tell.
 */
export async function commitsSince(
  worktree: string,
  reviewed: string,
  branch: string,
  bases: string[],
): Promise<string[] | undefined> {
  let tip = branch;
  // The PR can be ahead on origin, say after a push of your own. The empty refmap leaves origin/<branch>, which push's lease trusts, as it was.
  const pushed = await remoteHead(worktree, branch);
  if (pushed) {
    await logged(
      worktree,
      `git fetch --refmap= origin ${branch}`,
      oneAtATime(worktree, () => $`git fetch -q --refmap= origin ${branch}`.cwd(worktree).quiet().nothrow()),
    );
    if ((await $`git merge-base --is-ancestor ${branch} ${pushed}`.cwd(worktree).quiet().nothrow()).exitCode === 0)
      tip = pushed;
  }
  const not = (
    await known(
      worktree,
      bases.map((b) => b + "^{commit}"),
    )
  ).map((b) => "^" + b);
  const range = `${reviewed}...${tip}`;
  const r = await logged(
    worktree,
    `git log --cherry-pick --right-only ${range}`,
    $`git log --no-merges --cherry-pick --right-only --topo-order --reverse --format=${"%h %s"} ${range} ${not} --`
      .cwd(worktree)
      .quiet()
      .nothrow(),
  );
  return r.exitCode === 0 ? r.text().split("\n").filter(Boolean) : undefined;
}

/** Fetches one branch from origin, so origin/<branch> is current. Returns false when origin hasn't got it or can't be reached. */
export async function fetchBranch(cwd: string, branch: string): Promise<boolean> {
  const r = await logged(
    cwd,
    `git fetch origin ${branch}`,
    oneAtATime(cwd, () =>
      $`git fetch -q origin +refs/heads/${branch}:refs/remotes/origin/${branch}`.cwd(cwd).quiet().nothrow(),
    ),
  );
  return r.exitCode === 0;
}

export async function revParse(cwd: string, ref: string): Promise<string> {
  return (await $`git rev-parse ${ref}`.cwd(cwd).quiet().text()).trim();
}

/** Whether two refs are at one commit. Throws when either isn't there. */
export async function sameCommit(cwd: string, a: string, b: string): Promise<boolean> {
  const [atA, atB] = (await $`git rev-parse ${a} ${b}`.cwd(cwd).quiet().text()).trim().split("\n");
  return atA === atB;
}

/** The checked-out branch, or undefined when HEAD is detached. */
export async function currentBranch(cwd: string): Promise<string | undefined> {
  const r = await $`git symbolic-ref --quiet --short HEAD`.cwd(cwd).quiet().nothrow();
  return r.exitCode === 0 ? r.text().trim() : undefined;
}

/** Staged and unstaged changes to tracked files. Untracked files don't count. */
export async function trackedChanges(cwd: string): Promise<string> {
  return (await $`git status --porcelain --untracked-files=no`.cwd(cwd).quiet().text()).trim();
}

/** A file git saw moved between two commits. */
export type Rename = { from: string; to: string };

export type FastForward =
  | { from: string; to: string; files: string[]; renames: Rename[] }
  | { skipped: "diverged" | "merge failed"; error?: string };

/**
 * Moves the checked-out branch up to the fetched origin/<base>, only as a pure fast-forward. Git refuses rather than overwrite an
 * untracked or ignored file, and nothing changes then. files are what differs between the old and new commit.
 */
export async function fastForward(cwd: string, base: string): Promise<FastForward> {
  const onto = `refs/remotes/origin/${base}`;
  const ancestor = await logged(
    cwd,
    `git merge-base --is-ancestor HEAD origin/${base}`,
    $`git merge-base --is-ancestor HEAD ${onto}`.cwd(cwd).quiet().nothrow(),
  );
  if (ancestor.exitCode !== 0) return { skipped: "diverged" };
  const from = await revParse(cwd, "HEAD");
  const r = await logged(
    cwd,
    `git merge --ff-only origin/${base}`,
    $`git merge -q --ff-only --no-autostash --no-overwrite-ignore ${onto}`.cwd(cwd).quiet().nothrow(),
  );
  if (r.exitCode !== 0) return { skipped: "merge failed", error: reason(r.stderr.toString() + r.stdout.toString()) };
  const to = await revParse(cwd, "HEAD");
  if (to === from) return { from, to, files: [], renames: [] };
  const files = (await $`git diff --name-only --no-renames -z ${from} ${to}`.cwd(cwd).quiet().text())
    .split("\0")
    .filter(Boolean);
  const raw = (await $`git diff --name-status -M --diff-filter=R -z ${from} ${to}`.cwd(cwd).quiet().nothrow().text())
    .split("\0")
    .filter(Boolean);
  const renames: Rename[] = [];
  // With -z, each rename is three fields: R<score>, old path, new path.
  for (let i = 0; i + 2 < raw.length; i += 3) renames.push({ from: raw[i + 1]!, to: raw[i + 2]! });
  return { from, to, files, renames };
}

/** Whether a merge, cherry-pick or revert is waiting to be finished. A stash would forget it. */
export async function midOperation(cwd: string): Promise<boolean> {
  for (const ref of ["MERGE_HEAD", "CHERRY_PICK_HEAD", "REVERT_HEAD"]) {
    const r = await logged(
      cwd,
      `git rev-parse --verify --quiet ${ref}`,
      $`git rev-parse --verify --quiet ${ref}`.cwd(cwd).quiet().nothrow(),
    );
    if (r.exitCode === 0) return true;
  }
  return false;
}

/** The stash list as it is now. Every worktree shares it, so an entry's stash@{n} moves as others come and go. */
async function stashes(cwd: string): Promise<{ sha: string; ref: string; subject: string }[]> {
  const r = await logged(cwd, "git stash list", $`git stash list --format=%H%x09%gd%x09%gs`.cwd(cwd).quiet().nothrow());
  return r.stdout
    .toString()
    .split("\n")
    .filter(Boolean)
    .map((line) => {
      const [sha, ref, ...subject] = line.split("\t");
      return { sha: sha!, ref: ref!, subject: subject.join("\t") };
    });
}

/**
 * Stashes the changes to tracked files, never untracked ones. message must be unique: it's how the entry is found.
 * Returns the entry's sha, none when git found nothing to stash, or why it couldn't.
 */
export async function stashTracked(cwd: string, message: string): Promise<{ sha?: string; error?: string }> {
  const r = await logged(
    cwd,
    `git stash push -m ${message}`,
    $`git stash push -q -m ${message}`.cwd(cwd).quiet().nothrow(),
  );
  if (r.exitCode !== 0) return { error: reason(r.stderr.toString() + r.stdout.toString()) };
  return { sha: (await stashes(cwd)).find((s) => s.subject.endsWith(message))?.sha };
}

/**
 * Puts a stash back, staged changes still staged, and drops it. When some files clash, the others still come back and
 * each clashing file is left as the branch has it, so no conflict markers reach a config file or Orbit's own source.
 * They stay in the stash: its current stash@{n} and the held files are returned. The roadmap is the exception: it
 * keeps conflict markers, so both versions are in the file, and nothing is held back for it (it's returned as marked).
 * A file the branch deleted isn't held either: the stashed version goes back on disk, unstaged.
 */
export async function restoreStash(
  cwd: string,
  sha: string,
  roadmap?: string,
): Promise<{ kept?: string; files?: string[]; marked?: string[] }> {
  const apply = (flags: string[]) =>
    logged(
      cwd,
      `git stash apply ${[...flags, sha].join(" ")}`,
      $`git stash apply -q ${flags} ${sha}`.cwd(cwd).quiet().nothrow(),
    );
  const ref = async () => (await stashes(cwd)).find((s) => s.sha === sha)?.ref;
  const drop = async () => {
    const now = await ref();
    if (now) await logged(cwd, `git stash drop ${now}`, $`git stash drop -q ${now}`.cwd(cwd).quiet().nothrow());
  };
  const reset = () => logged(cwd, "git reset --merge", $`git reset -q --merge`.cwd(cwd).quiet().nothrow());
  let r = await apply(["--index"]);
  let unmerged = await conflicted(cwd);
  // --index gives up, changing nothing, when the staged patch no longer fits. The files can still merge.
  const refit = r.exitCode !== 0 && !unmerged.length;
  if (refit) {
    r = await apply([]);
    unmerged = await conflicted(cwd);
  }
  if (r.exitCode === 0) {
    if (refit) await stageAgain(cwd, sha);
    await drop();
    return {};
  }
  if (unmerged.length) await reset();

  // Some files clash: put back the ones that don't, file by file.
  const merge = await logged(
    cwd,
    `git merge-tree --write-tree --name-only --merge-base=${sha}^1 HEAD ${sha}`,
    $`git merge-tree --write-tree --name-only ${`--merge-base=${sha}^1`} HEAD ${sha}`.cwd(cwd).quiet().nothrow(),
  );
  const [tree = "", ...rest] = merge.stdout.toString().split("\n");
  const clash = new Set(rest.slice(0, Math.max(0, rest.indexOf(""))));
  const changed = (await $`git diff --name-only --no-renames ${`${sha}^1`} ${sha}`.cwd(cwd).quiet().nothrow().text())
    .split("\n")
    .filter(Boolean);
  const staged = new Set(
    (await $`git diff --name-only --no-renames ${`${sha}^1`} ${`${sha}^2`}`.cwd(cwd).quiet().nothrow().text())
      .split("\n")
      .filter(Boolean),
  );
  const road = roadmap?.replace(/^\.\//, "");
  // With -z, each rename is three fields: R<score>, old path, new path.
  const moves = (
    await $`git diff --name-status -M --diff-filter=R -z ${`${sha}^1`} HEAD`.cwd(cwd).quiet().nothrow().text()
  )
    .split("\0")
    .filter(Boolean);
  const renamed = new Map<string, string>();
  for (let i = 0; i + 2 < moves.length; i += 3) renamed.set(moves[i + 1]!, moves[i + 2]!);
  const held: string[] = [];
  const marked: string[] = [];
  if (!tree || (merge.exitCode !== 0 && merge.exitCode !== 1)) return { kept: (await ref()) ?? sha, files: changed };
  for (const f of changed) {
    if (clash.has(f)) {
      if (await keepDeleted(cwd, sha, f)) continue;
      if (f === road) {
        const blob = await $`git show ${`${tree}:${f}`}`.cwd(cwd).quiet().nothrow();
        if (blob.exitCode === 0) {
          await Bun.write(join(cwd, f), blob.stdout);
          marked.push(f);
          continue;
        }
      }
      held.push(f);
      continue;
    }
    const there = await $`git cat-file -e ${`${tree}:${f}`}`.cwd(cwd).quiet().nothrow();
    if (there.exitCode !== 0 && (await $`git cat-file -e ${`${sha}:${f}`}`.cwd(cwd).quiet().nothrow()).exitCode === 0) {
      // The stash has it and the merge put it elsewhere: the branch renamed it. Write the merged file there, or hold it.
      const to = renamed.get(f);
      if (!to || clash.has(to) || !(await takeMerged(cwd, tree, to))) held.push(f);
      continue;
    }
    if (there.exitCode === 0)
      await logged(cwd, `git checkout ${tree} -- ${f}`, $`git checkout ${tree} -- ${f}`.cwd(cwd).quiet().nothrow());
    else await logged(cwd, `git rm -f ${f}`, $`git rm -q -f --ignore-unmatch -- ${f}`.cwd(cwd).quiet().nothrow());
    if (!staged.has(f)) await $`git reset -q -- ${f}`.cwd(cwd).quiet().nothrow();
  }
  if (!held.length) {
    await drop();
    return marked.length ? { marked } : {};
  }
  return { kept: (await ref()) ?? sha, files: held, ...(marked.length ? { marked } : {}) };
}

/**
 * Writes the stashed version of a file HEAD no longer has back to the working tree, mode kept, leaving the index alone.
 * False when HEAD has the path, the stash doesn't, or something on disk is in the way.
 */
async function keepDeleted(cwd: string, sha: string, f: string): Promise<boolean> {
  const has = async (rev: string) =>
    (await $`git cat-file -e ${`${rev}:${f}`}`.cwd(cwd).quiet().nothrow()).exitCode === 0;
  if ((await has("HEAD")) || !(await has(sha))) return false;
  // Never write over a file that's there now, or swap a file for one of the folders the path needs.
  const parts = f.split("/");
  for (let i = 1; i <= parts.length; i++) {
    const at = lstatSync(join(cwd, ...parts.slice(0, i)), { throwIfNoEntry: false });
    if (at && (i === parts.length || at.isFile())) return false;
  }
  const r = await logged(
    cwd,
    `git restore --source=${sha} --worktree -- ${f}`,
    $`git restore ${`--source=${sha}`} --worktree -- ${f}`.cwd(cwd).quiet().nothrow(),
  );
  return r.exitCode === 0;
}

/** Writes the merged tree's version of a file HEAD has to the working tree, unstaged. False when it brings no change. */
async function takeMerged(cwd: string, tree: string, f: string): Promise<boolean> {
  if ((await $`git diff --quiet HEAD ${tree} -- ${f}`.cwd(cwd).quiet().nothrow()).exitCode !== 1) return false;
  const r = await logged(
    cwd,
    `git restore --source=${tree} --worktree -- ${f}`,
    $`git restore ${`--source=${tree}`} --worktree -- ${f}`.cwd(cwd).quiet().nothrow(),
  );
  return r.exitCode === 0;
}

/** Rebuilds the index from what the stash had staged, merged with HEAD. Left unstaged when that conflicts. */
async function stageAgain(cwd: string, sha: string): Promise<void> {
  const merge = `git merge-tree --write-tree --merge-base=${sha}^1 HEAD ${sha}^2`;
  const r = await logged(
    cwd,
    merge,
    $`git merge-tree --write-tree --merge-base=${`${sha}^1`} HEAD ${`${sha}^2`}`.cwd(cwd).quiet().nothrow(),
  );
  if (r.exitCode !== 0) return;
  const tree = r.stdout.toString().trim();
  await logged(cwd, `git read-tree ${tree}`, $`git read-tree ${tree}`.cwd(cwd).quiet().nothrow());
}

/** Files with unresolved conflicts in a rebase or merge. */
async function conflicted(cwd: string): Promise<string[]> {
  return (await $`git diff --name-only --diff-filter=U`.cwd(cwd).quiet().nothrow().text())
    .split("\n")
    .map((f) => f.trim())
    .filter(Boolean);
}

/** Whether a rebase is stopped part way, such as after Orbit closed during one. */
export async function rebasing(cwd: string): Promise<boolean> {
  const { own } = await gitDirs(cwd);
  return (
    (await Bun.file(join(own, "rebase-merge/head-name")).exists()) ||
    (await Bun.file(join(own, "rebase-apply/head-name")).exists())
  );
}

export async function rebaseAbort(cwd: string): Promise<void> {
  if (await rebasing(cwd)) await logged(cwd, "git rebase --abort", $`git rebase --abort`.cwd(cwd).quiet().nothrow());
}

/**
 * Whether the branch already sits on `onto` with no merge since. Then git would replay nothing: it calls such a branch up
 * to date.
 */
export async function sitsOn(cwd: string, onto: string): Promise<boolean> {
  // One line for each commit only one side has: < for one the branch lacks, > for its own, then the parents.
  const r = await $`git rev-list --left-right --parents ${onto}...HEAD`.cwd(cwd).quiet().nothrow();
  return (
    r.exitCode === 0 &&
    r.stdout
      .toString()
      .split("\n")
      .filter(Boolean)
      .every((l) => l.startsWith(">") && l.split(" ").length === 2)
  );
}

/**
 * Replays the commits after `from` onto `onto`, like `git rebase --onto onto from`. Returns the files that conflict,
 * or none when it finished. A rebase left stopped by an earlier run is dropped first.
 */
export async function rebaseOnto(cwd: string, onto: string, from: string): Promise<{ conflicts: string[] }> {
  await rebaseAbort(cwd);
  // Git won't write over a file it doesn't know. A session that had one open starts again (session.ts).
  await removeLeftovers(cwd);
  const r = await logged(
    cwd,
    `git rebase --onto ${onto} ${from}`,
    $`git -c core.editor=true rebase --autostash --onto ${onto} ${from}`.cwd(cwd).quiet().nothrow(),
  );
  if (r.exitCode === 0) return rebased(cwd);
  const conflicts = await conflicted(cwd);
  if (!conflicts.length) {
    await rebaseAbort(cwd);
    throw new Error(`git rebase failed: ${reason(r.stderr.toString() + r.stdout.toString())}`);
  }
  return { conflicts };
}

/**
 * A finished rebase puts the uncommitted changes it set aside back. One that no longer fits, such as a lockfile a
 * setup command rewrote, is left as the branch has it. Git keeps it in the stash list.
 */
async function rebased(cwd: string): Promise<{ conflicts: string[] }> {
  await revertPaths(cwd, await conflicted(cwd));
  return { conflicts: [] };
}

/** Stages the resolved files and carries the rebase on. Returns the next commit's conflicts, or none once it finished. */
export async function rebaseContinue(cwd: string, files: string[]): Promise<{ conflicts: string[] }> {
  await logged(cwd, "git add", $`git add -- ${files}`.cwd(cwd).quiet());
  const r = await logged(
    cwd,
    "git rebase --continue",
    $`git -c core.editor=true rebase --continue`
      .cwd(cwd)
      .env({ ...process.env, GIT_EDITOR: "true" })
      .quiet()
      .nothrow(),
  );
  if (r.exitCode === 0) return rebased(cwd);
  const conflicts = await conflicted(cwd);
  if (!conflicts.length) {
    await rebaseAbort(cwd);
    throw new Error(`git rebase --continue failed: ${reason(r.stderr.toString() + r.stdout.toString())}`);
  }
  return { conflicts };
}

/**
 * Throws when a worker's turn moved the branch or pushed it. Orbit makes every commit and push, so a session that did
 * is out of bounds, and the task blocks. Returns the uncommitted files, for the owned-paths check that comes next: origin
 * is asked first, since it can be slow, so they're as they are now.
 */
export async function unmoved(
  worktree: string,
  branch: string,
  before: { head?: string; pushed?: string },
  task?: string,
): Promise<string[]> {
  const pushed = await remoteHead(worktree, branch);
  const { head, dirty } = await headAndDirty(worktree);
  if (before.head && head && head !== before.head) {
    log("engine", "head_moved", { from: before.head, to: head }, task);
    throw new Error(
      `The worker moved the branch ${branch} from ${before.head.slice(0, 7)} to ${head.slice(0, 7)}. Only Orbit commits. Look at the branch in ${worktree}, then retry.`,
    );
  }
  if (before.pushed !== undefined && pushed !== undefined && pushed !== before.pushed) {
    log("engine", "pushed_by_agent", { from: before.pushed, to: pushed }, task);
    throw new Error(
      `The worker pushed ${branch} to the remote. Only Orbit pushes. Check the remote branch, then retry.`,
    );
  }
  return dirty;
}

/** Files that still hold conflict markers. */
export async function withMarkers(cwd: string, files: string[]): Promise<string[]> {
  const out: string[] = [];
  for (const f of files) {
    const text = await Bun.file(join(cwd, f))
      .text()
      .catch(() => "");
    if (/^(<{7}|>{7})( |$)|^={7}$/m.test(text)) out.push(f);
  }
  return out;
}

/**
 * A task's scratch folder, outside its worktree. Agents get it as TMPDIR.
 * It's directly under /tmp because a unix socket path under it has little room.
 * The hash keeps two repos' tasks apart.
 */
export function taskTmp(repo: string, id: string): string {
  return `/tmp/orbit-${createHash("sha256").update(resolve(repo)).digest("hex").slice(0, 8)}-${id}`;
}

/** Creates the task's scratch folder, for this user only since /tmp is shared, and returns its path. */
export function makeTaskTmp(repo: string, id: string): string {
  const dir = taskTmp(repo, id);
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  return dir;
}

/** The renamed folders being deleted now. Two deletes of one folder at once can fail, so a later call waits for the first. */
const deleting = new Map<string, Promise<void>>();

/**
 * Deletes the task's scratch folder, if there is one, without blocking: a big one takes many seconds. It's renamed
 * before this returns, so a folder made at the same path afterwards is left alone. It also deletes renamed folders
 * that an earlier delete didn't finish, say because Orbit quit. It tries every one, then rejects with the first error.
 */
export async function removeTaskTmp(repo: string, id: string): Promise<void> {
  const dir = taskTmp(repo, id);
  const old = `${dir}.old-`;
  try {
    renameSync(dir, old + randomUUID());
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code !== "ENOENT") throw e;
  }
  const errors: unknown[] = [];
  for (const name of await readdir(dirname(dir))) {
    const path = join(dirname(dir), name);
    if (!path.startsWith(old)) continue;
    let going = deleting.get(path);
    if (!going)
      deleting.set(path, (going = rm(path, { recursive: true, force: true }).finally(() => deleting.delete(path))));
    try {
      await going;
    } catch (e) {
      errors.push(e);
    }
  }
  if (errors.length) throw errors[0];
}
