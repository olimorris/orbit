import { join } from "node:path";

/** One benchmark task: a merged PR in this repo, reset to its parent and given as one line. */
export type Task = {
  id: string;
  pr: number;
  /** The commit the run starts from: the PR's first parent on main. */
  parent: string;
  /** The squash-merge commit. Its test files are the hidden check. */
  merge: string;
  /** The one line both arms are given. */
  prompt: string;
  /** The PR's test files. Hidden during the run, copied in from `merge` at scoring. */
  tests: string[];
  /** Why this PR is a fair task. */
  why: string;
};

const SHA = /^[0-9a-f]{40}$/;

/** Throws on a task list that can't be run. Pure, so tests call it. */
export function validateTasks(list: unknown, expected = 10): Task[] {
  if (!Array.isArray(list)) throw new Error("tasks.json must be a list.");
  if (list.length !== expected) throw new Error(`tasks.json has ${list.length} tasks, not ${expected}.`);
  const ids = new Set<string>();
  for (const t of list as Task[]) {
    const where = `task ${t?.id ?? "?"}`;
    if (!t || typeof t.id !== "string" || !/^[a-z0-9-]+$/.test(t.id)) throw new Error(`${where}: id must be a short slug.`);
    if (ids.has(t.id)) throw new Error(`${where}: duplicate id.`);
    ids.add(t.id);
    if (!Number.isInteger(t.pr)) throw new Error(`${where}: pr must be a number.`);
    if (!SHA.test(t.parent) || !SHA.test(t.merge)) throw new Error(`${where}: parent and merge must be full shas.`);
    if (typeof t.prompt !== "string" || !t.prompt.trim() || t.prompt.includes("\n")) throw new Error(`${where}: prompt must be one line.`);
    if (!Array.isArray(t.tests) || !t.tests.length || t.tests.some((p) => typeof p !== "string" || !p.startsWith("test/"))) throw new Error(`${where}: tests must list paths under test/.`);
    if (typeof t.why !== "string" || !t.why.trim()) throw new Error(`${where}: why is empty.`);
  }
  return list as Task[];
}

export async function loadTasks(file = join(import.meta.dir, "tasks.json")): Promise<Task[]> {
  return validateTasks(await Bun.file(file).json());
}

export function findTask(tasks: Task[], id: string): Task {
  const t = tasks.find((x) => x.id === id);
  if (!t) throw new Error(`No task "${id}". Tasks: ${tasks.map((x) => x.id).join(", ")}.`);
  return t;
}
