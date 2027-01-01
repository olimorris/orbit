// The hand-in module on its own: a temp repo as the task's worktree, real checks and files. No engine, agents or prompts.
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { $ } from "bun";
import { defaultWorkflow, type Workflow } from "../../src/config/workflow.ts";
import { CheckRuns } from "../../src/tasks/results/checks.ts";
import { Flakes, type FlakeRecord } from "../../src/tasks/results/flakes.ts";
import { HandIns } from "../../src/tasks/results/hand-in.ts";
import type { TurnRecord } from "../../src/tasks/live.ts";
import { Reload } from "../../src/tasks/reload.ts";
import { TaskStore, type Task } from "../../src/tasks/store.ts";
import { initRepo } from "../repo.ts";
import { tempDir } from "../temp.ts";

/** The turn that goes back when a handover stops the checks on the worker's hand-in. */
export const TURN: TurnRecord = {
  attempt: 0,
  flow: { then: "build" },
  kept: { kind: "submitted", tool: "submit_build", value: { summary: "Done." } },
};

type Setup = Partial<Pick<Workflow, "proof">> & {
  /** The done checks, given a file for them to log their runs in. */
  checks?: (runs: string) => string[];
  /** Whether another flow took over from this one. */
  stoodDown?: boolean;
};

/** T1's worker has written src/a.ts, which isn't committed yet, and handed in. */
export async function handedIn({ checks, proof, stoodDown = false }: Setup = {}) {
  const repo = tempDir();
  await initRepo(repo);
  const runsFile = join(tempDir("orbit-runs-"), "runs");
  const store = new TaskStore(repo);
  const reload = new Reload();
  const head = async () => (await $`git rev-parse HEAD`.cwd(repo).text()).trim();
  const base = await head();
  const task: Task = {
    id: "T1",
    title: "Add a",
    stage: "build",
    status: "working",
    owned: ["src"],
    worktree: repo,
    base,
  };
  await store.save(task);
  const thread: string[] = [];
  const news: string[] = [];
  /** The checks each main-fix task was asked for. */
  const fixes: string[] = [];
  /** News that wakes the orchestrator about flakes. */
  const flakeNews: string[] = [];
  const world = { sandboxed: false };
  const handIns = new HandIns({
    repo,
    workflow: { ...defaultWorkflow, done: { ...defaultWorkflow.done, checks: checks?.(runsFile) ?? [] }, proof },
    store,
    reload,
    checkRuns: new CheckRuns(),
    rebased: { unchecked: async () => [], resolvedOutside: async () => [] },
    owned: (t) => t.owned,
    base: () => base,
    sandboxPaths: async () =>
      world.sandboxed ? { owned: task.owned, tmp: tempDir("orbit-check-"), off: false } : undefined,
    onWait: async () => {},
    stoodDown: () => stoodDown,
    change: async (t, fields) => Object.assign(t, fields),
    fixMain: async (_task, _branch, _base, cmd) => {
      fixes.push(cmd);
      return { id: "T2" };
    },
    say: (_task, text) => thread.push(text),
    update: (text) => news.push(text),
    flakes: new Flakes({ repo, taskDir: (id) => store.dir(id), wake: (text) => flakeNews.push(text) }),
  });
  const write = (file: string, text: string) => Bun.write(join(repo, file), text);
  await write("src/a.ts", "export const a = 1;\n");
  store.patchState("T1", (s) => {
    s.seats = { worker: { agent: "claude" } };
  });
  handIns.keep("T1", { seat: "worker", turn: TURN });
  return {
    repo,
    base,
    task,
    handIns,
    reload,
    thread,
    news,
    fixes,
    flakeNews,
    /** What's in flakes.json, or undefined when there's no file. */
    flakes: (): FlakeRecord | undefined => {
      const file = join(repo, ".orbit/state/flakes.json");
      return existsSync(file) ? JSON.parse(readFileSync(file, "utf8")) : undefined;
    },
    world,
    head,
    write,
    /** The lines the checks logged, one for each run. */
    runs: () => (existsSync(runsFile) ? readFileSync(runsFile, "utf8").trim().split("\n") : []),
    /** A task file's contents, or undefined when there's none. */
    saved: async (file: string) => {
      const text = await store.read("T1", file);
      return text ? JSON.parse(text) : undefined;
    },
    /** The turn record the next Orbit would carry on from. */
    turn: () => store.state("T1").seats?.worker?.turn,
  };
}
