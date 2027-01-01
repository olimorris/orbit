// The merge stage on its own: a task already at merge, a fake forge, a temp repo with an origin, and a fake engine and rebase.
import { afterAll } from "bun:test";
import { $ } from "bun";
import { existsSync, readFileSync } from "node:fs";
import { rm } from "node:fs/promises";
import { join } from "node:path";
import { defaultWorkflow, type Workflow } from "../../src/config/workflow.ts";
import type { Card, Listener } from "../../src/tasks/engine.ts";
import { Flakes, type FlakeRecord } from "../../src/tasks/results/flakes.ts";
import { Moves } from "../../src/tasks/moves.ts";
import { TaskStore, type Task } from "../../src/tasks/store.ts";
import type { Forge, PrView } from "../../src/merge/forge.ts";
import { type MergeConfig } from "../../src/merge/gate.ts";
import { MergeStage, type MergeDeps, type MergeWork } from "../../src/merge/stage.ts";
import { Reload } from "../../src/tasks/reload.ts";
import { saveShots } from "../../src/tasks/results/shots.ts";
import { fromSeed, initWithOrigin } from "../repo.ts";
import { tempDir } from "../temp.ts";

const dirs: string[] = [];
const tmp = async (name: string) => {
  const d = tempDir(name);
  dirs.push(d);
  return d;
};

export const PR = "https://example.test/pr/1";

/** A repo on the task's branch, one commit ahead of main, both pushed to a local bare origin that passes for GitHub. */
async function repoAtMerge() {
  const repo = await tmp("orbit-stage-");
  const bare = await tmp("orbit-stage-origin-");
  await fromSeed("at merge", [repo, bare], async (seed, origin) => {
    await initWithOrigin(seed!, origin!);
    await $`git checkout -qb orbit/t1 && echo a > a.txt && git add . && git commit -qm "feat: add a" && git push -q -u origin orbit/t1`
      .cwd(seed!)
      .quiet();
  });
  const base = (await $`git rev-parse main`.cwd(repo).text()).trim();
  return { repo, base };
}

export type Setup = {
  merge?: Partial<MergeConfig>;
  /** Named lifecycles, each by its merge policy over the one above, and the one T1 saved. */
  lifecycles?: Record<string, Partial<MergeConfig>>;
  lifecycleName?: string;
  /** ci's state on the PR, given the reruns so far. */
  ci?: (reruns: number) => "pass" | "fail";
  /** ci's state on main. Unset, the forge can't read main's checks. */
  main?: () => "pass" | "fail";
  view?: (pr: string) => Partial<PrView>;
  unconflict?: (task: Task) => Promise<string | undefined>;
  /** Whether origin's branch has nothing the task's lacks. Unset, it hasn't. */
  originKept?: () => Promise<boolean>;
  /** The engine's update and cleanup after a merge. Unset, it works. */
  tidy?: () => Promise<void>;
  /** What marking the PR ready for review does. Unset, it works. */
  ready?: () => Promise<string | undefined>;
  /** How long the gate waits for checks. Unset, not at all. */
  checkWait?: { total: number; every: number };
  /** The PR's body as the forge reads it, edited since it opened. */
  prBody?: string;
  /** The named lifecycles lose their review stage, as when the workflow was edited after T1 started. */
  dropReview?: boolean;
};

/** The workflow as loaded, built by hand. */
function workflowFor(o: Setup): Workflow {
  const merge: MergeConfig = { ...defaultWorkflow.merge, maxRisk: "high", checkRetries: 1, ...o.merge };
  if (!o.lifecycles) return { ...defaultWorkflow, merge };
  const stages = (policy: MergeConfig) =>
    defaultWorkflow.lifecycle
      .filter((s) => !(o.dropReview && s.kind === "review"))
      .map((s) => (s.kind === "merge" ? { ...s, policy } : s));
  const lifecycles = Object.fromEntries(
    Object.entries(o.lifecycles).map(([name, own]) => [name, { when: name, stages: stages({ ...merge, ...own }) }]),
  );
  // The repo-wide policy lets everything through, so a test fails if the gate reads it.
  return { ...defaultWorkflow, merge, lifecycles, defaultLifecycle: Object.keys(lifecycles)[0] };
}

export async function setup(o: Setup = {}) {
  const { repo, base } = await repoAtMerge();
  const store = new TaskStore(repo);
  const cards: Card[] = [];
  const thread: string[] = [];
  const notices: string[] = [];
  const news: string[] = [];
  /** Every task sent to the screen, in order. */
  const shown: Task[] = [];
  const on: Listener = {
    task: (t) => {
      shown.push({ ...t });
    },
    card: (c) => cards.push(c),
    feed: () => {},
    notice: (n) => notices.push(n),
    thread: (id, text) => thread.push(`${id}: ${text}`),
    update: (text) => news.push(text),
  };
  const calls = {
    reruns: 0,
    merged: [] as string[],
    ready: [] as string[],
    opened: 0,
    bodies: [] as string[],
    described: [] as string[],
  };
  const forge: Forge = {
    open: async (_c, _b, _t, body) => {
      calls.opened++;
      calls.bodies.push(body);
      return PR;
    },
    describe: async (_c, _pr, body) => {
      calls.described.push(body);
      return undefined;
    },
    body: async () => o.prBody ?? "",
    view: async (_c, pr) => ({
      state: calls.merged.includes(pr) ? "MERGED" : "OPEN",
      sha: "abc123",
      base: "main",
      checks: [{ name: "ci", state: o.ci?.(calls.reruns) ?? "pass" }],
      ...o.view?.(pr),
    }),
    required: async () => ["ci"],
    ready: async (_c, pr) => {
      calls.ready.push(pr);
      return o.ready?.();
    },
    merge: async (_c, pr) => {
      calls.merged.push(pr);
      return undefined;
    },
    close: async () => undefined,
    rerun: async () => {
      calls.reruns++;
      return undefined;
    },
    failures: async () => "FAILING OUTPUT",
    ...(o.main ? { branchChecks: async () => ({ sha: "mainsha", checks: [{ name: "ci", state: o.main!() }] }) } : {}),
  };
  const moves = new Moves({ repo, store, on, forge, cleanUp: async () => {} });
  /** What the merge stage asked of the engine, in order. */
  const asked: string[] = [];
  let made = 1;
  const rebase: MergeDeps["rebase"] = {
    commit: async (t) => {
      asked.push(`commit ${t.id}`);
    },
    onto: async () => true,
    checks: async () => {},
    update: async (t, b) => {
      asked.push(`unconflict ${t.id} ${b}`);
      return o.unconflict?.(t);
    },
    unchecked: async () => [],
    originKept: async () => o.originKept?.() ?? true,
  };
  const work: MergeWork = {
    sendBack: async (t, checks, output) => {
      asked.push(`sendBack ${t.id} ${checks.join(",")} ${output}`);
      await moves.change(t, { checkSentBack: true, gate: undefined });
    },
    sendBackForBot: async (t, head) => {
      asked.push(`sendBackForBot ${t.id} ${head}`);
    },
    block: async (t, note) => {
      asked.push(`block ${t.id}`);
      await moves.block(t, note);
    },
    waits: async () => false,
    release: (id) => {
      asked.push(`release ${id}`);
    },
    createTask: async (input, mark) => {
      const t: Task = {
        id: `T${++made}`,
        title: input.title,
        stage: "spec",
        status: "working",
        owned: input.owned,
        ...mark,
      };
      await store.save(t);
      await store.write(t.id, "brief.md", input.brief);
      return t;
    },
    done: async (t) => {
      asked.push(`done ${t.id}`);
    },
    merged: async (t, b, sha) => {
      asked.push(`merged ${t.id} ${b} ${sha}`);
      await o.tidy?.();
    },
  };
  /** The reload the merge stage registers with, and what it registered. Every opening ends. */
  const reload = new Reload();
  const registered = { begun: [] as string[], atMerge: [] as string[] };
  const begin = reload.begin.bind(reload);
  reload.begin = (kind, id) => {
    registered.begun.push(kind);
    return begin(kind, id);
  };
  const atMerge = reload.atMerge.bind(reload);
  reload.atMerge = (id) => {
    registered.atMerge.push(id);
    atMerge(id);
  };
  /** News that wakes the orchestrator about flakes. */
  const flakeNews: string[] = [];
  /** A merge stage as the next Orbit would make it, with only the files to go on. */
  const newStage = () =>
    new MergeStage({
      repo,
      store,
      moves,
      forge,
      on,
      rebase,
      work,
      checkWait: o.checkWait ?? { total: 0, every: 1 },
      workflow: workflowFor(o),
      reload,
      flakes: new Flakes({ repo, taskDir: (id) => store.dir(id), wake: (text) => flakeNews.push(text) }),
    });
  const stage = newStage();
  const task: Task = {
    id: "T1",
    title: "Add a",
    stage: "merge",
    status: "working",
    owned: ["a.txt"],
    worktree: repo,
    branch: "orbit/t1",
    base,
    pr: PR,
    prBase: "main",
    risk: "low",
    ...(o.lifecycleName ? { lifecycleName: o.lifecycleName } : {}),
  };
  await store.save(task);
  // The reviewers passed it: a PR with no verdict is held.
  await store.write(
    task.id,
    "review.json",
    JSON.stringify([{ verdict: "approve", risk: "low", summary: "ok", findings: [] }]),
  );
  const load = async (id = "T1") => (await store.load(id))!;
  return {
    repo,
    store,
    stage,
    newStage,
    flakeNews,
    /** What's in flakes.json, or undefined when there's no file. */
    flakes: (): FlakeRecord | undefined => {
      const file = join(repo, ".orbit/state/flakes.json");
      return existsSync(file) ? JSON.parse(readFileSync(file, "utf8")) : undefined;
    },
    task,
    load,
    forge,
    calls,
    asked,
    reload,
    registered,
    cards,
    thread,
    notices,
    news,
    shown,
  };
}

/** Puts a PNG with a sidecar in the task's shots folder, as the engine does at a build's hand-in. */
export async function handedShots(h: Awaited<ReturnType<typeof setup>>) {
  const from = tempDir("orbit-png-");
  dirs.push(from);
  await Bun.write(join(from, "a.png"), "png");
  await Bun.write(join(from, "a.png.json"), JSON.stringify({ name: "thread folded", size: "130x36" }));
  saveShots(join(h.store.dir("T1"), "shots"), [join(from, "a.png")]);
}

/** Call it once at the top of a file. */
export function setUpMergeStage() {
  afterAll(async () => {
    for (const d of dirs.splice(0)) await rm(d, { recursive: true, force: true });
  });
}
