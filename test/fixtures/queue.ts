// What the queue tests share: repos with an origin, scripted agents, a fake forge and an engine on them.
import { afterAll } from "bun:test";
import { $ } from "bun";
import { join } from "node:path";
import { Engine, type Card, type StartAgent } from "../../src/tasks/engine.ts";
import { TaskStore, type Task } from "../../src/tasks/store.ts";
import { defaultWorkflow, type Workflow } from "../../src/config/workflow.ts";
import type { Forge, PrView } from "../../src/merge/forge.ts";
import { serveMcp } from "../../src/mcp/server.ts";
import { callTool, ownedFrom, specMarkdown, verdictArgs } from "./stage.ts";
import { githubOrigin, skipOriginCheck } from "./origin.ts";
import { withStages } from "./lifecycle.ts";
import { fromSeed, initBare } from "../repo.ts";
import { tempDir } from "../temp.ts";

export const servers: { stop(): void }[] = [];

export const tmp = () => tempDir("orbit-queue-");

/** A repo with one commit. With remote, it has a bare origin with main pushed, so rebases have a base to fetch. */
export async function repoWith(remote = false) {
  const dir = await tmp();
  const make = (repo: string) =>
    $`git init -q -b main && git config user.email t@t && git config user.name t && echo hi > README.md && printf 'spec\n' > GLOSSARY.md && git add . && git commit -qm init`
      .cwd(repo)
      .quiet();
  if (!remote) await fromSeed("glossary", [dir], make);
  else
    await fromSeed("glossary with origin", [dir, await tmp()], async (repo, origin) => {
      await make(repo!);
      await initBare(origin!);
      await githubOrigin(repo!, origin!);
      await $`git push -q origin main`.cwd(repo!).quiet();
    });
  return dir;
}

/** Waits for a condition, polling, so a busy machine only makes it slower. */
export const until = async (f: () => boolean | Promise<boolean>, ms = 30_000) => {
  const end = Date.now() + ms;
  while (!(await f())) {
    if (Date.now() > end) throw new Error("timed out waiting");
    await Bun.sleep(20);
  }
};

export type Seen = { role: "worker" | "reviewer"; task?: string; prompts: string[] };
export type Plan = {
  /** What a worker does with a prompt: edits files in its worktree. Orbit commits them. */
  work?: (o: { task: string; prompt: string; cwd: string }) => Promise<void>;
  verdict?: (task: string, n: number) => "approve" | "changes";
  /** The summary a worker hands in with a prompt. */
  summary?: (prompt: string) => string;
  /** A worker's first turn waits on this, by task. */
  hold?: Record<string, Promise<void>>;
  /** Called when a spec agent is prompted. It hands in once this resolves. */
  drafting?: (task: string) => Promise<void> | undefined;
};

/** Fake agents that hand in over MCP and record every session and prompt. */
export function agentsFor(plan: Plan, seen: Seen[]): StartAgent {
  return async (o) => {
    const me: Seen = {
      role: o.instructions?.includes("You are a reviewer") ? "reviewer" : "worker",
      task: o.task,
      prompts: [],
    };
    const spec = o.instructions?.includes("You are a spec agent");
    if (!spec) seen.push(me);
    let n = 0;
    return {
      async prompt(text: string) {
        if (spec) {
          await plan.drafting?.(o.task!);
          await callTool(o, "submit_spec", { markdown: specMarkdown(ownedFrom(text)) });
          o.onEvent({ kind: "done", stopReason: "end_turn" });
          return;
        }
        me.prompts.push(text);
        const task = o.task!;
        if (me.role === "reviewer") {
          await callTool(o, "submit_verdict", verdictArgs(plan.verdict?.(task, n++) ?? "approve"));
        } else {
          if (me.prompts.length === 1) await plan.hold?.[task];
          await (
            plan.work ??
            (async ({ task, cwd }) => {
              await Bun.write(join(cwd, `${task}.txt`), "x\n");
            })
          )({ task, prompt: text, cwd: o.cwd });
          await callTool(o, "submit_build", { summary: plan.summary?.(text) ?? "Done." });
        }
        o.onEvent({ kind: "done", stopReason: "end_turn" });
      },
      async cancel() {},
      close() {},
    };
  };
}

/** Set when the file ends. A merge that waits on checks would go on asking for them, and saving its task. */
let over = false;
/** A forge that opens PRs by branch and says each PR is open, unless the test marked it merged. Checks can be pending. */
export function fakeForge(o: { pending?: boolean; view?: (pr: string) => Promise<Partial<PrView>> } = {}) {
  const opened: { branch: string; base?: string }[] = [];
  const merged = new Set<string>();
  const mergedByUs: string[] = [];
  const forge: Forge = {
    async open(_cwd, branch, _title, _body, base) {
      opened.push({ branch, base });
      return `https://example.test/pr/${branch}`;
    },
    async view(_cwd, pr): Promise<PrView> {
      if (over) return new Promise(() => {});
      return {
        state: merged.has(pr) ? "MERGED" : "OPEN",
        sha: "abc",
        base: "main",
        checks: o.pending ? [{ name: "ci", state: "pending" }] : [],
        ...(await o.view?.(pr)),
      };
    },
    async required() {
      return [];
    },
    async merge(_cwd, pr) {
      mergedByUs.push(pr);
      return undefined;
    },
    async close() {
      return undefined;
    },
  };
  return { forge, opened, merged, mergedByUs };
}

export function harness(
  repo: string,
  plan: Plan,
  o: {
    workers?: number;
    startOverlappingTasks?: boolean;
    budget?: { totalTokens?: number };
    workflow?: Partial<Workflow>;
    forge?: Forge;
    checkWait?: { total: number; every: number };
  } = {},
) {
  const seen: Seen[] = [];
  const cards: Card[] = [];
  const notices: { text: string; tone?: string }[] = [];
  /** Every note a task was shown with, in order. */
  const notes: string[] = [];
  const tasks = new Map<string, Task>();
  const store = new TaskStore(repo);
  const workflow: Workflow = { ...defaultWorkflow, spec: { ...defaultWorkflow.spec, advance: "auto" }, ...o.workflow };
  const engine = new Engine(
    repo,
    withStages(workflow),
    store,
    agentsFor(plan, seen),
    {
      task: (t) => {
        tasks.set(t.id, t);
        if (t.note) notes.push(`${t.id}: ${t.note}`);
      },
      card: (c) => cards.push(c),
      feed: () => {},
      notice: (text, tone) => notices.push({ text, tone }),
    },
    { worker: "You are a worker", reviewer: "You are a reviewer", spec: "You are a spec agent" },
    {
      workers: o.workers ?? 3,
      startOverlappingTasks: o.startOverlappingTasks,
      budget: o.budget,
      checkWait: o.checkWait ?? { total: 0, every: 1 },
    },
    o.forge ?? fakeForge().forge,
  );
  servers.push(serveMcp(engine, store));
  const status = (id: string) => tasks.get(id)?.status;
  return { engine, store, seen, cards, notices, notes, tasks, status };
}

export const gate = () => {
  let open!: () => void;
  const p = new Promise<void>((r) => (open = r));
  return { p, open };
};

/** Call it once at the top of a file. */
export function setUpQueue() {
  skipOriginCheck();
  afterAll(() => {
    over = true;
    for (const s of servers.splice(0)) s.stop();
  });
}
