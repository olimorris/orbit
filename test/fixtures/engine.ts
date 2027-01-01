// What the engine's tests share: repos, fake agents, and an engine with everything it says recorded.
import { afterAll, expect } from "bun:test";
import { $ } from "bun";
import { join } from "node:path";
import { Engine, type Card, type StartAgent } from "../../src/tasks/engine.ts";
import { flushLog } from "../../src/log.ts";
import { TaskStore, type Task, type TaskStatus } from "../../src/tasks/store.ts";
import { defaultWorkflow, type Workflow } from "../../src/config/workflow.ts";
import type { StageEvent } from "../../src/tasks/results/stage-tools.ts";
import { serveMcp } from "../../src/mcp/server.ts";
import { UsageLimitError } from "../../src/acp/limits.ts";
import type { Forge } from "../../src/merge/forge.ts";
import { briefOf, callTool, ownedFrom, specMarkdown, verdictArgs } from "./stage.ts";
import { skipOriginCheck } from "./origin.ts";
import { withStages } from "./lifecycle.ts";
import { initRepo, initWithOrigin } from "../repo.ts";
import { tempDir } from "../temp.ts";

/**
 * Polls f every 25ms until it holds, for up to 100 seconds, then asserts it. A whole build and review can pass 25 seconds
 * on a busy machine. It's under the default limit in test/preload.ts, so a wait that fails says which one it was.
 */
export const until = async (f: () => boolean, ms = 100_000) => {
  const end = Date.now() + ms;
  while (!f() && Date.now() < end) await Bun.sleep(25);
  expect(f()).toBe(true);
};

/** A forge that refuses every call, so no test here pushes, calls gh or reaches GitHub. */
export const offline: Forge = {
  open: async () => {
    throw new Error("The tests' forge is offline.");
  },
  view: async () => {
    throw new Error("The tests' forge is offline.");
  },
  required: async () => {
    throw new Error("The tests' forge is offline.");
  },
  merge: async () => {
    throw new Error("The tests' forge is offline.");
  },
  close: async () => {
    throw new Error("The tests' forge is offline.");
  },
};

/** Wraps agents to count prompts that have ended, by returning or throwing, so a test can wait for a turn to end. */
/** Counts the turns that have ended, and those that have started when given started. */
export function counted(agents: StartAgent, ended: { n: number }, started?: { n: number }): StartAgent {
  return async (o) => {
    const s = await agents(o);
    return {
      ...s,
      prompt: (text: string) => {
        if (started) started.n++;
        return s.prompt(text).finally(() => {
          ended.n++;
        });
      },
    };
  };
}

/** Stage agents hand in their work over Orbit's MCP server, so every engine here serves one. */
const servers: { stop(): void }[] = [];
export const serve = (engine: Engine, store: TaskStore) => {
  const s = serveMcp(engine, store);
  servers.push(s);
  return s;
};

export async function tempRepo() {
  const dir = tempDir();
  await initRepo(dir);
  return dir;
}

/** tempRepo with a bare origin that passes for GitHub and has main, so Orbit can find the repo's default branch. */
export async function repoWithOrigin() {
  const repo = tempDir();
  await initWithOrigin(repo, tempDir("orbit-remote-"));
  return repo;
}

/** Workers write the given files and leave them for Orbit to commit. Reviewers hand in the given verdict. Every stage agent hands in through its MCP tool. */
export type Fake = {
  write: string[] | ((prompt: string) => string[]);
  verdict?: "approve" | "changes";
  limited?: boolean;
  slow?: number;
  tokens?: number;
  peak?: { now: number; max: number };
};
export function fakeAgents(opts: Fake): StartAgent {
  return async (o) => {
    let owned: string[] | undefined;
    return {
      async prompt(text: string) {
        if (o.instructions?.includes("You are a spec agent")) {
          // A task with no rough owned paths, such as a main-fix task, gets them from its spec agent.
          owned ??= ownedFrom(text).filter(Boolean);
          if (!owned.length) owned = ["src/a.ts"];
          await callTool(o, "submit_spec", { markdown: specMarkdown(owned, "SPEC DRAFT\n" + briefOf(text)) });
          o.onEvent({ kind: "done", stopReason: "end_turn" });
          return;
        }
        if (opts.tokens)
          o.onEvent({ kind: "tokens", input: opts.tokens, output: 10, cacheRead: 5000, cacheWrite: 1000 });
        if (o.instructions?.includes("You are a reviewer")) {
          await callTool(o, "submit_verdict", verdictArgs(opts.verdict));
        } else if (opts.limited) {
          throw new UsageLimitError("claude", "You've hit your 5-hour limit · resets 12:40pm");
        } else {
          if (opts.peak) {
            opts.peak.now++;
            opts.peak.max = Math.max(opts.peak.max, opts.peak.now);
          }
          if (opts.slow) await Bun.sleep(opts.slow);
          if (opts.peak) opts.peak.now--;
          const files = typeof opts.write === "function" ? opts.write(text) : opts.write;
          for (const f of files) await $`mkdir -p ${join(o.cwd, f, "..")} && echo x >> ${join(o.cwd, f)}`;
          await callTool(o, "submit_build", { summary: "Done." });
        }
        o.onEvent({ kind: "done", stopReason: "end_turn" });
      },
      async cancel() {},
      close() {},
    };
  };
}

export function harness(
  repo: string,
  agents: StartAgent,
  workers = 3,
  budget?: { tokensPerTask?: number; totalTokens?: number },
  spec: Partial<typeof defaultWorkflow.spec> = {},
  forge: Forge = offline,
  thread: string[] = [],
  workflow: Partial<Workflow> = {},
  retryWaits?: number[],
  limits: Partial<ConstructorParameters<typeof Engine>[6]> = {},
) {
  const cards: Card[] = [];
  /** What the orchestrator dealt with, as "<task> <text>". */
  const answered: string[] = [];
  const notices: string[] = [];
  const updates: string[] = [];
  /** The news that woke the orchestrator, with the task it was about. */
  const woke: { task?: string; text: string }[] = [];
  const briefs: string[] = [];
  /** What stage agents put in threads. */
  const reports: { taskId: string; event: StageEvent }[] = [];
  const tasks = new Map<string, Task>();
  const store = new TaskStore(repo);
  const engine = new Engine(
    repo,
    withStages({ ...defaultWorkflow, spec: { ...defaultWorkflow.spec, ...spec }, ...workflow }),
    store,
    agents,
    {
      report: (taskId, event) => reports.push({ taskId, event }),
      task: (t) => tasks.set(t.id, t),
      card: (c) => cards.push(c),
      brief: (id, text) => briefs.push(id + ": " + text),
      feed: () => {},
      thread: (id, text) => thread.push(id + ": " + text),
      notice: (n) => notices.push(n),
      answered: (id, t) => answered.push(id + " " + t),
      update: (u, wake, task) => {
        updates.push((wake ? "[wake] " : "") + u);
        if (wake) woke.push({ task, text: u });
      },
    },
    { worker: "You are a worker", reviewer: "You are a reviewer", spec: "You are a spec agent" },
    { workers, budget, retryWaits, ...limits },
    forge,
  );
  /** The ID of the newest spec message for a task, once the spec agent has drafted it. */
  const specCard = async (taskId: string) => {
    const find = () => cards.findLast((c) => c.taskId === taskId && c.id.includes("-spec-"))?.id;
    await until(() => find() !== undefined);
    return find()!;
  };
  /** Waits for the task's first saved state with this status, the current one included. */
  const reach = (id: string, status: TaskStatus) => engine.moves.next(id, (t) => t.status === status);
  serve(engine, store);
  return { engine, store, cards, notices, tasks, updates, woke, briefs, reports, answered, specCard, reach };
}

export function stepHarness(
  repo: string,
  workflow: Partial<typeof defaultWorkflow>,
  prompts: { model?: string; text: string }[],
  tasks = new Map<string, Task>(),
  thread: string[] = [],
  adr?: string,
  instructions: string[] = [],
) {
  const agents: StartAgent = async (o) => (
    instructions.push(o.instructions ?? ""),
    {
      async prompt(text: string) {
        if (o.instructions?.includes("You are a spec agent")) {
          await callTool(o, "submit_spec", { markdown: specMarkdown(ownedFrom(text), "SPEC DRAFT") });
          o.onEvent({ kind: "done", stopReason: "end_turn" });
          return;
        }
        prompts.push({ model: o.model, text });
        if (o.instructions?.includes("You are a reviewer")) await callTool(o, "submit_verdict", verdictArgs());
        else if (o.instructions?.includes("researching"))
          await callTool(o, "submit_report", { report: "RESEARCH NOTES" });
        else if (o.instructions?.includes("designing")) await callTool(o, "submit_report", { report: "DESIGN PLAN" });
        else {
          await $`echo x >> a.txt`.cwd(o.cwd);
          await callTool(o, "submit_build", { summary: "Done." });
        }
        o.onEvent({ kind: "done", stopReason: "end_turn" });
      },
      async cancel() {},
      close() {},
    }
  );
  const store = new TaskStore(repo);
  const engine = new Engine(
    repo,
    withStages({ ...defaultWorkflow, spec: { ...defaultWorkflow.spec, advance: "auto" }, ...workflow }),
    store,
    agents,
    {
      task: (t) => tasks.set(t.id, t),
      card: () => {},
      feed: () => {},
      thread: (id, text) => thread.push(id + ": " + text),
      notice: () => {},
    },
    { worker: "You are a worker", reviewer: "You are a reviewer", spec: "You are a spec agent", adr },
    undefined,
    offline,
  );
  serve(engine, store);
  return {
    engine,
    store,
    tasks,
    reach: (id: string, status: TaskStatus) => engine.moves.next(id, (t) => t.status === status),
  };
}
/** Resolves once the task waits for a usage limit to reset. */
export const waiting = (h: ReturnType<typeof harness>) => h.engine.moves.next("T1", (t) => !!t.limited);
export const withFallback = {
  reviewers: [{ agent: "claude" as const, model: "opus" }],
  reviewFallback: { agent: "codex" as const },
};

/** The reason a task blocks once its reviewer and the fallback have both failed. */
export const bothFailed = (reviewer: string, spare: string, name = "claude/opus", fallback = "codex") =>
  `Reviewer ${name} and its fallback ${fallback} both failed, so the task wasn't judged.\n\n- ${reviewer}\n- ${spare}\n\nA retry starts with ${name}. If an agent or model is wrong (the model may not exist), type /model in its thread to give it another.`;

export const blockedCards = (cards: Card[]) => cards.filter((c) => c.id.includes("-blocked-"));

/** Each worker writes src/<its task id>.ts, and nothing on later rounds. */
export const ownFile = (text: string) => {
  const id = text.match(/# Task (T\d+)/)?.[1];
  return id ? [`src/${id}.ts`] : [];
};
export const done = (h: ReturnType<typeof harness>, id: string) => h.tasks.get(id)?.status === "done";

/**
 * Workers leave files uncommitted, like a worker whose git commit was denied. The reviewer named "codex" does what the
 * given function says each time it's prompted: throw, reply in text without handing in anything, or submit a verdict.
 */
type CodexSays = Error | string | ReturnType<typeof verdictArgs>;
export function noCommitAgents(
  files: string[],
  reviewer: (attempt: number) => CodexSays,
  seen?: { attempts: number },
): StartAgent {
  return async (o) => ({
    async prompt(text: string) {
      if (o.instructions?.includes("You are a spec agent")) {
        await callTool(o, "submit_spec", { markdown: specMarkdown(ownedFrom(text), "SPEC DRAFT") });
        o.onEvent({ kind: "done", stopReason: "end_turn" });
        return;
      }
      if (o.instructions?.includes("You are a reviewer")) {
        if (o.agent === "claude") await callTool(o, "submit_verdict", verdictArgs("approve", { summary: "fine" }));
        else {
          const r = reviewer(seen ? seen.attempts++ : 0);
          if (r instanceof Error) throw r;
          if (typeof r === "string") o.onEvent({ kind: "text", text: r });
          else await callTool(o, "submit_verdict", r);
        }
      } else {
        for (const f of files) await $`mkdir -p ${join(o.cwd, f, "..")} && echo x >> ${join(o.cwd, f)}`;
        await callTool(o, "submit_build", { summary: "Done." });
      }
      o.onEvent({ kind: "done", stopReason: "end_turn" });
    },
    async cancel() {},
    close() {},
  });
}
export const twoReviewers = {
  ...defaultWorkflow,
  reviewers: [{ agent: "claude" as const }, { agent: "codex" as const, model: "gpt-6.2" }],
};
export async function approved(repo: string, agents: StartAgent, workflow = twoReviewers) {
  const h = harness(repo, agents, 3, undefined, {}, offline, [], workflow);
  await h.engine.createTask({ title: "Add truncate(s, n)", brief: "x", owned: ["src"] });
  await h.engine.decide(await h.specCard("T1"), "approve");
  return h;
}

export async function atReview(repo: string, extra: Partial<Task> = {}) {
  // The worktree is the temp repo. Without one, an overrule's PR step runs git where `bun test` was started.
  const h = harness(repo, fakeAgents({ write: [] }));
  const verdicts = [
    { reviewer: "claude/opus", verdict: "changes", risk: "medium", summary: "wants tabs", findings: ["a"] },
    { reviewer: "codex/gpt", verdict: "approve", risk: "low", summary: "ok", findings: [] },
  ];
  await h.store.save({
    id: "T1",
    title: "a",
    stage: "review",
    status: "needs-you",
    owned: ["src"],
    worktree: repo,
    ...extra,
  });
  await h.store.write("T1", "review.json", JSON.stringify(verdicts));
  return h;
}

/** A file outside every worktree, where a check records each run's folder. */
export const runsFile = async () => join(tempDir("orbit-runs-"), "runs");

export async function logged(dir: string, event: string) {
  flushLog();
  const text = await Bun.file(join(dir, ".orbit/state/log.jsonl")).text();
  return text
    .trim()
    .split("\n")
    .map((l) => JSON.parse(l))
    .filter((l) => l.event === event);
}

/**
 * Call it once at the top of a file that runs an engine. The repos have no remote, so nothing can reach GitHub, and the
 * origin check is skipped. The MCP servers stop when the file ends.
 */
export function setUpEngine() {
  afterAll(() => {
    for (const s of servers.splice(0)) s.stop();
  });
  return skipOriginCheck();
}
