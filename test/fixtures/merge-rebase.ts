// What the held PR tests share: two tasks held at merge, where merging one makes the other conflict.
import { afterAll, setDefaultTimeout } from "bun:test";
import { $ } from "bun";
import { join } from "node:path";
import { Engine, type Card, type StartAgent } from "../../src/tasks/engine.ts";
import { UsageLimitError } from "../../src/acp/limits.ts";
import { TaskStore, type Task } from "../../src/tasks/store.ts";
import { defaultWorkflow, type Workflow } from "../../src/config/workflow.ts";
import type { Forge, PrView } from "../../src/merge/forge.ts";
import { push } from "../../src/tasks/git.ts";
import { serveMcp } from "../../src/mcp/server.ts";
import { callTool, ownedFrom, specMarkdown, verdictArgs } from "./stage.ts";
import { withStages } from "./lifecycle.ts";
import { initWithOrigin } from "../repo.ts";
import { tempDir } from "../temp.ts";

const servers: { stop(): void }[] = [];
export const tmp = () => tempDir("orbit-mr-");
export const until = async (f: () => boolean, ms = 45_000) => {
  const end = Date.now() + ms;
  while (!f()) {
    if (Date.now() > end) throw new Error("timed out waiting");
    await Bun.sleep(20);
  }
};
export const remote = async (repo: string, branch: string) =>
  (await $`git ls-remote --heads origin ${branch}`.cwd(repo).text()).split("\t")[0]!;

/**
 * T1 and T2 both held at merge. Approving T1 merges it on a fake forge, which moves main and says what T2's PR is.
 * limits: what the worker says instead of resolving a rebase's conflict, one message a try.
 */
export async function two(mergeable: string[], heldEvery?: number, limits: string[] = []) {
  const repo = await tmp();
  const origin = await tmp();
  await initWithOrigin(repo, origin, { track: true });

  const branches = new Map<string, { cwd: string; branch: string }>();
  let moved = false;
  const pr2 = "https://example.test/pr/2";
  let merged = "";
  const asked: string[] = [];
  const rebased: { sha?: string } = {};
  const merges: string[] = [];
  const views: string[] = [];
  /** main moves on origin, and from then on T2's PR reads the answers in `mergeable`. */
  const moveMain = async (subject: string) => {
    await Bun.write(join(repo, "README.md"), "main\n");
    await $`git add . && git commit -qm ${subject}`.cwd(repo).quiet();
    await push(repo, "main");
    moved = true;
  };
  const forge: Forge = {
    // Numbered by task, not by the order they open: T2 can finish first, and the tests count on /1 being T1.
    async open(cwd, branch) {
      await push(cwd, branch);
      const url = `https://example.test/pr/${branch.match(/\/t(\d+)/)![1]}`;
      branches.set(url, { cwd, branch });
      return url;
    },
    async view(_cwd, pr): Promise<PrView> {
      views.push(pr);
      const b = branches.get(pr)!;
      const sha = await remote(b.cwd, b.branch);
      if (pr.endsWith("/2") && moved) {
        rebased.sha ??= sha;
        asked.push(sha);
      }
      // After T1's merge, T2's PR reads each answer in turn, then the last one for good.
      // Once T2's branch has been rebased, it merges cleanly.
      const m =
        pr.endsWith("/2") && moved && sha === rebased.sha
          ? mergeable[Math.min(asked.length - 1, mergeable.length - 1)]
          : "MERGEABLE";
      return {
        state: pr === merged ? "MERGED" : "OPEN",
        sha,
        base: "main",
        mergeable: m,
        checks: [{ name: "ci", state: "pass" }],
      };
    },
    async required() {
      return ["ci"];
    },
    async merge(_cwd, pr, sha) {
      merges.push(pr + "@" + sha);
      if (pr.endsWith("/1")) await moveMain("moved");
      return undefined;
    },
    async close() {
      return undefined;
    },
  };
  const prompts: string[] = [];
  const cards: Card[] = [];
  const thread: string[] = [];
  const answered: string[] = [];
  const notices: string[] = [];
  const tasks = new Map<string, Task>();
  const store = new TaskStore(repo);
  const agents: StartAgent = async (a) => ({
    async prompt(text: string) {
      if (a.instructions?.includes("You are a spec agent"))
        await callTool(a, "submit_spec", { markdown: specMarkdown(ownedFrom(text)) });
      else if (a.instructions?.includes("You are a reviewer"))
        await callTool(a, "submit_verdict", verdictArgs("approve"));
      else {
        prompts.push(text);
        if (text.includes("Orbit is rebasing") && limits.length) throw new UsageLimitError("claude", limits.shift()!);
        await Bun.write(join(a.cwd, "README.md"), text.includes("Orbit is rebasing") ? "both\n" : "task\n");
        await callTool(a, "submit_build", { summary: "Done." });
      }
      a.onEvent({ kind: "done", stopReason: "end_turn" });
    },
    async cancel() {},
    close() {},
  });
  const workflow: Workflow = {
    ...defaultWorkflow,
    spec: { ...defaultWorkflow.spec, advance: "auto" },
    done: { checks: [], criteria: [], docsToKeepCurrent: [] },
  };
  /** An Orbit on this repo. A second one is what a restart starts. */
  const start = () =>
    new Engine(
      repo,
      withStages(workflow),
      store,
      agents,
      {
        task: (t) => tasks.set(t.id, t),
        card: (c) => cards.push(c),
        feed: () => {},
        notice: (n) => notices.push(n),
        thread: (id, text) => thread.push(id + ": " + text),
        answered: (id, text) => answered.push(id + ": " + text),
      },
      { worker: "You are a worker", reviewer: "You are a reviewer", spec: "You are a spec agent" },
      { workers: 2, checkWait: { total: 3, every: 1 }, heldEvery, limitGap: 0 },
      forge,
    );
  const engine = start();
  servers.push(serveMcp(engine, store));
  const again = async () => {
    const next = start();
    servers.push(serveMcp(next, store));
    await next.resume();
    return { engine: next, store };
  };
  /** T2's PR was merged on GitHub. */
  const close = (sha: string) => {
    forge.states = async (_cwd, prs) =>
      new Map(prs.map((pr) => [pr, { state: pr.endsWith("/2") ? "MERGED" : "OPEN", sha }]));
    merged = pr2;
  };
  await engine.createTask({ title: "Add a", brief: "a", owned: ["README.md"] });
  await engine.createTask({ title: "Add b", brief: "b", owned: ["README.md"] });
  await until(() => cards.some((c) => c.id.startsWith("T1-merge-")) && cards.some((c) => c.id.startsWith("T2-merge-")));
  const t2 = (await store.load("T2"))!;
  const before = await remote(repo, t2.branch!);
  const mergeT1 = async () => {
    await engine.decide(cards.find((c) => c.id.startsWith("T1-merge-"))!.id, "approve");
    await until(() => tasks.get("T1")?.status === "done");
  };
  return {
    engine,
    answered,
    notices,
    repo,
    store,
    cards,
    tasks,
    thread,
    prompts,
    merges,
    asked,
    t2,
    before,
    mergeT1,
    workflow,
    views,
    moveMain,
    again,
    close,
  };
}

/** Call it once at the top of a file. */
export function setUpHeld() {
  // Generous: with many tasks running at once, one rebase can take well over 15 seconds.
  setDefaultTimeout(120_000);
  afterAll(() => {
    for (const s of servers.splice(0)) s.stop();
  });
}
