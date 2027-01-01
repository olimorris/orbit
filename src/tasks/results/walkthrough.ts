// The walkthrough of a held PR: the worker's numbered steps (submit_build), with each step's lines taken from git.
import { $ } from "bun";
import { log, logError } from "../../log.ts";
import * as git from "../git.ts";
import type { Task, TaskStore } from "../store.ts";

/** A step as the worker hands it in. A ref is "src/a.ts:10-24", "src/a.ts:10", or a deleted file's path alone. */
export type HandedStep = { title: string; why: string; refs: string[] };
/**
 * One ref's diff lines, each starting with "+", "-" or a space. numbers has each line's number: in the old file for a
 * removed line, else in the new one. A walkthrough saved before it had them has none.
 */
export type WalkthroughBlock = { path: string; lines: string[]; numbers?: number[] };
export type WalkthroughStep = { title: string; why: string; blocks: WalkthroughBlock[] };

/** The task's files: what was handed in and waits for its commit, and what was made from the commit. */
export const PENDING = "walkthrough-pending.json";
export const SAVED = "walkthrough.json";

/** tree: the worktree's files at the hand-in, which the refs' line numbers are from. */
type Pending = { steps: HandedStep[]; tree: string };
/** change: the fingerprint of the change the steps were made from. */
type Saved = { change: string; steps: WalkthroughStep[] };

const filled = (v: unknown): v is string => typeof v === "string" && !!v.trim();

/** The steps of a walkthrough argument, or undefined when it isn't a list of them. */
export function parseSteps(raw: unknown): HandedStep[] | undefined {
  if (!Array.isArray(raw) || !raw.length) return undefined;
  const ok = raw.every(
    (s) =>
      !!s &&
      typeof s === "object" &&
      filled(s.title) &&
      filled(s.why) &&
      Array.isArray(s.refs) &&
      s.refs.every((r: unknown) => typeof r === "string"),
  );
  return ok
    ? raw.map((s) => ({ title: s.title.trim().replace(/\s+/g, " "), why: s.why.trim(), refs: s.refs }))
    : undefined;
}

async function load<T>(store: TaskStore, id: string, name: string): Promise<T | undefined> {
  const text = await store.read(id, name);
  return text ? (JSON.parse(text) as T) : undefined;
}

/**
 * Takes the walkthrough off a build hand-in and keeps it until the work is committed. A hand-in without one drops a
 * waiting one once the files have changed, as its line numbers no longer fit. It never throws.
 */
export async function takeWalkthrough(store: TaskStore, task: Task, value: Record<string, any>): Promise<void> {
  const raw: unknown = value.walkthrough;
  delete value.walkthrough;
  try {
    const steps = parseSteps(raw);
    if (raw !== undefined && !steps)
      log(
        "engine",
        "walkthrough_ignored",
        { why: "it isn't a list of steps, each with a title, why and refs" },
        task.id,
      );
    if (!task.worktree) return;
    if (steps)
      return await store.write(
        task.id,
        PENDING,
        JSON.stringify({ steps, tree: await git.worktreeTree(task.worktree) } satisfies Pending),
      );
    const waiting = await load<Pending>(store, task.id, PENDING);
    if (waiting && waiting.tree !== (await git.worktreeTree(task.worktree))) await store.remove(task.id, PENDING);
  } catch (e) {
    logError("engine", "walkthrough", e, task.id);
  }
}

/** "src/a.ts:10-24" as its path and range. A path alone has no range. */
export function parseRef(ref: string): { path: string; from?: number; to?: number } | undefined {
  const [, path, a, b] = ref.trim().match(/^(.+?)(?::(\d+)(?:-(\d+))?)?$/) ?? [];
  if (!path) return undefined;
  if (a === undefined) return { path };
  const from = Number(a),
    to = Number(b ?? a);
  return from >= 1 && to >= from ? { path, from, to } : undefined;
}

/**
 * The lines of one file's diff, made with the whole file as context, that a ref names: those numbered from..to in the
 * new file, with the removed lines next to them. With no range, every line of a deleted file. Each line comes with its
 * number, the old file's for a removed one. Undefined when that holds no changed line.
 */
export function pickLines(
  diff: string,
  from?: number,
  to?: number,
): { lines: string[]; numbers: number[] } | undefined {
  const lines = diff.replace(/\n$/, "").split("\n");
  const start = lines.findIndex((l) => l.startsWith("@@"));
  if (start < 0) return undefined;
  let old = Number(lines[start]!.match(/-(\d+)/)?.[1] ?? 1);
  if (from === undefined || to === undefined) {
    if (!/^deleted file mode /m.test(diff)) return undefined;
    const gone = lines.slice(start + 1).filter((l) => l.startsWith("-"));
    return { lines: gone, numbers: gone.map((_, i) => old + i) };
  }
  let at = Number(lines[start]!.match(/\+(\d+)/)?.[1] ?? 1);
  const out: string[] = [],
    numbers: number[] = [];
  let changed = false;
  for (let i = start + 1; i < lines.length; ) {
    const line = lines[i]!;
    if (line.startsWith(" ")) {
      if (at >= from && at <= to) {
        out.push(line);
        numbers.push(at);
      }
      old++;
      at++;
      i++;
      continue;
    }
    if (!line.startsWith("-") && !line.startsWith("+")) {
      i++;
      continue;
    }
    // One change: the lines it removes and the lines it adds in their place.
    const removed: string[] = [],
      added: string[] = [];
    for (; i < lines.length && /^[-+\\]/.test(lines[i]!); i++) {
      if (lines[i]!.startsWith("-")) removed.push(lines[i]!);
      else if (lines[i]!.startsWith("+")) added.push(lines[i]!);
    }
    // A pure removal sits just before line `at`, so it's next to a range that ends there or starts there.
    const touches = added.length ? from <= at + added.length - 1 && to >= at : from <= at && at <= to + 1;
    if (touches) {
      removed.forEach((l, n) => {
        out.push(l);
        numbers.push(old + n);
      });
      added.forEach((l, n) => {
        if (at + n >= from && at + n <= to) {
          out.push(l);
          numbers.push(at + n);
        }
      });
      changed = true;
    }
    old += removed.length;
    at += added.length;
  }
  return changed ? { lines: out, numbers } : undefined;
}

/** git diff as Orbit reads it, whatever the user's diff settings are. */
async function gitDiff(cwd: string, args: string[]): Promise<Buffer | undefined> {
  const r =
    await $`git -c core.quotePath=false -c diff.suppressBlankEmpty=false diff --no-color --no-renames --no-ext-diff --no-textconv --src-prefix=a/ --dst-prefix=b/ ${args}`
      .cwd(cwd)
      .quiet()
      .nothrow();
  return r.exitCode === 0 ? r.stdout : undefined;
}

/**
 * The change from..to makes, as one hash. Line numbers and blob ids are left out, so a clean rebase keeps it. Every
 * changed and context line counts, whitespace included. Undefined when git can't say.
 */
export async function changeOf(cwd: string, from: string, to: string): Promise<string | undefined> {
  const out = await gitDiff(cwd, ["-U3", "--full-index", `${from}...${to}`]);
  if (out === undefined) return undefined;
  const same = out
    .toString("latin1")
    .split(/^(?=diff --git )/m)
    .map((file) => {
      // A binary file's blob ids are all that says what's in it.
      const kept = /^Binary files /m.test(file) ? file : file.replace(/^index .*\n/m, "");
      return kept.replace(/^@@ .*$/gm, "@@");
    })
    .join("");
  return new Bun.CryptoHasher("sha256").update(same, "latin1").digest("hex");
}

/**
 * After a commit: takes each waiting ref's lines from the task's diff and saves the steps in place of any saved before.
 * A ref that names no changed line, or a file that isn't as it was handed in, is left out, and its step keeps its words.
 * It never throws.
 */
export async function buildWalkthrough(store: TaskStore, task: Task): Promise<void> {
  try {
    const waiting = await load<Pending>(store, task.id, PENDING);
    const { worktree: wt, base } = task;
    if (!waiting || !wt || !base) return;
    const names = await gitDiff(wt, ["-z", "--name-only", `${base}...HEAD`]);
    const change = await changeOf(wt, base, "HEAD");
    if (names === undefined || change === undefined) return;
    const files = new Set(names.toString().split("\0").filter(Boolean));
    const block = async (ref: string): Promise<WalkthroughBlock | undefined> => {
      const at = parseRef(ref);
      const path = at?.path.replace(wt + "/", "").replace(/^\.\//, "");
      if (!at || !path || !files.has(path)) return undefined;
      // The numbers are from the file as handed in. A later commit, such as one a rebase replays, moves them.
      if (
        (await $`git diff --quiet ${waiting.tree} HEAD -- ${`:(literal)${path}`}`.cwd(wt).quiet().nothrow())
          .exitCode !== 0
      )
        return undefined;
      const diff = await gitDiff(wt, ["-U1000000", `${base}...HEAD`, "--", `:(literal)${path}`]);
      const picked = diff && pickLines(diff.toString(), at.from, at.to);
      return picked?.lines.length ? { path, ...picked } : undefined;
    };
    const steps: WalkthroughStep[] = [];
    for (const s of waiting.steps) {
      const blocks: WalkthroughBlock[] = [];
      for (const ref of s.refs) {
        const found = await block(ref);
        if (found) blocks.push(found);
        else log("engine", "walkthrough_ref_left_out", { ref }, task.id);
      }
      steps.push({ title: s.title, why: s.why, blocks });
    }
    await store.write(task.id, SAVED, JSON.stringify({ change, steps } satisfies Saved));
    await store.remove(task.id, PENDING);
  } catch (e) {
    logError("engine", "walkthrough", e, task.id);
  }
}

/**
 * The saved steps, if the PR's change at its head on GitHub is still the one they were made from. head is asked only
 * when there are steps. Undefined when the change differs or Orbit can't tell. It never throws.
 */
export async function currentWalkthrough(
  store: TaskStore,
  task: Task,
  head: () => Promise<string | undefined>,
): Promise<WalkthroughStep[] | undefined> {
  try {
    // A worker's turn in a rebase hands in too, and the rebase commits it.
    await buildWalkthrough(store, task);
    const saved = await load<Saved>(store, task.id, SAVED);
    const { worktree: wt, branch } = task;
    if (!saved || !wt || !branch) return undefined;
    const sha = await head();
    if (!sha) return undefined;
    // Someone else's commits, such as GitHub's Update branch, may not be here yet. origin/<branch> is left as it was.
    if ((await $`git cat-file -e ${sha + "^{commit}"}`.cwd(wt).quiet().nothrow()).exitCode !== 0)
      await $`git fetch -q --refmap= origin ${branch}`.cwd(wt).quiet().nothrow();
    const base = task.prBase ?? (await git.defaultBranch(wt));
    await git.fetchBranch(wt, base);
    // Against the PR's base as it is now, and against the commit the task started from, which a stacked PR needs.
    for (const from of [`refs/remotes/origin/${base}`, ...(task.base ? [task.base] : [])]) {
      if ((await changeOf(wt, from, sha)) === saved.change) return saved.steps;
    }
    log("engine", "walkthrough_stale", { head: sha.slice(0, 7) }, task.id);
  } catch (e) {
    logError("engine", "walkthrough", e, task.id);
  }
  return undefined;
}
