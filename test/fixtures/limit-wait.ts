// What the usage limit tests share: agents that hit a limit when told to, and an engine on them.
import { afterAll, afterEach, expect } from "bun:test";
import { $ } from "bun";
import { UsageLimitError } from "../../src/acp/limits.ts";
import type { AgentKind, Image } from "../../src/acp/session.ts";
import type { AgentRef, Workflow } from "../../src/config/workflow.ts";
import { defaultWorkflow } from "../../src/config/workflow.ts";
import { serveMcp } from "../../src/mcp/server.ts";
import type { Forge } from "../../src/merge/forge.ts";
import { Engine, type Card, type StageSessionOptions, type StartAgent } from "../../src/tasks/engine.ts";
import { TaskStore, refName, type Task } from "../../src/tasks/store.ts";
import { skipOriginCheck } from "./origin.ts";
import { withStages } from "./lifecycle.ts";
import { callTool, ownedFrom, specMarkdown, verdictArgs } from "./stage.ts";
import { initRepo } from "../repo.ts";
import { tempDir } from "../temp.ts";

export const until = async (f: () => unknown, ms = 20_000) => {
  const end = Date.now() + ms;
  while (!f() && Date.now() < end) await Bun.sleep(10);
  expect(f()).toBeTruthy();
};
const offline = async (): Promise<never> => {
  throw new Error("offline");
};
const forge: Forge = { open: offline, view: offline, required: offline, merge: offline, close: offline };

const open: { stop(): void }[] = [],
  engines: Engine[] = [];

export const AGY: AgentRef = { agent: "antigravity" },
  OPUS: AgentRef = { agent: "claude", model: "opus" },
  CODEX: AgentRef = { agent: "codex" };
export const resetsIn = (s: number) => `Individual quota reached. Resets in ${s}s.`;
export const NO_TIME = "Quota exceeded. Check your plan and billing details.";
export const LONG = "Individual quota reached. Resets in 3h.";

/** limits: what each agent and model says instead of reviewing, while it's set. A list gives one message a try, then the agent works. */
export type World = {
  limits: Record<string, string | string[] | undefined>;
  verdicts: ("approve" | "changes")[];
  reviews: { seat: string; ran: string; prompt: string; at: number; session: number }[];
  built: string[];
  work: Work;
};
export const world = (limits: World["limits"] = {}, verdicts: World["verdicts"] = []): World => ({
  limits,
  verdicts,
  reviews: [],
  built: [],
  work: { turns: [], hits: {} },
});

/** The spec agent's and workers' turns. hits: what each says instead of working, by what it runs, one message a try. breaks: the same, for an outside error. does: a worker's turn, in place of its own. */
type Work = {
  turns: { role: string; task: string; ran: string; prompt: string; images: number; at: number; session: number }[];
  hits: Record<string, string[] | undefined>;
  breaks?: Record<string, string[] | undefined>;
  does?: (o: StageSessionOptions, prompt: string) => Promise<unknown>;
};

let sessions = 0;
export function agents(w: World): StartAgent {
  return async (o: StageSessionOptions) => {
    const session = ++sessions;
    // A session's later prompts don't name the owned paths.
    let owned: string[] | undefined;
    return {
      images: true,
      async prompt(text: string, images?: Image[]) {
        owned ??= ownedFrom(text);
        if (o.role !== "review") {
          const ran = refName({ agent: o.agent as AgentKind, model: o.model });
          w.work.turns.push({
            role: o.role!,
            task: o.task!,
            ran,
            prompt: text,
            images: images?.length ?? 0,
            at: Date.now(),
            session,
          });
          const limit = w.work.hits[ran]?.shift();
          // What it had done by then stays uncommitted.
          if (limit && o.role === "implement") await $`echo half > ${o.task + ".txt"}`.cwd(o.cwd);
          if (limit) throw new UsageLimitError(o.agent!, limit);
          const broke = w.work.breaks?.[ran]?.shift();
          if (broke) throw new Error(broke);
          if (o.role === "implement" && w.work.does) {
            w.built.push(o.task!);
            return void (await w.work.does(o, text));
          }
        }
        if (o.role === "spec")
          return void (await callTool(o, "submit_spec", { markdown: specMarkdown(owned!, "SPEC DRAFT") }));
        if (o.role === "implement") {
          w.built.push(o.task!);
          await $`echo x >> ${o.task + ".txt"}`.cwd(o.cwd);
          return void (await callTool(o, "submit_build", { summary: "Done." }));
        }
        const ran = refName({ agent: o.agent as AgentKind, model: o.model });
        w.reviews.push({ seat: o.meta!.label, ran, prompt: text, at: Date.now(), session });
        const said = w.limits[ran],
          limit = Array.isArray(said) ? said.shift() : said;
        if (limit) throw new UsageLimitError(o.agent!, limit);
        await callTool(o, "submit_verdict", verdictArgs(w.verdicts.shift()));
      },
      async cancel() {},
      close() {},
    };
  };
}

export async function tempRepo() {
  const dir = tempDir();
  await initRepo(dir);
  return dir;
}

export function engineOn(
  repo: string,
  w: World,
  review: { reviewers: AgentRef[]; reviewFallback?: AgentRef },
  o: { gap?: number; workers?: number; flow?: Partial<Workflow> } = {},
) {
  const tasks = new Map<string, Task>(),
    thread: string[] = [],
    cards: Card[] = [],
    answered: string[] = [],
    woke: string[] = [];
  let idle = 0;
  const store = new TaskStore(repo);
  const workflow: Workflow = withStages({
    ...defaultWorkflow,
    spec: { ...defaultWorkflow.spec, advance: "auto" },
    done: { checks: [], criteria: [], docsToKeepCurrent: [] },
    implement: { agent: "claude", model: "sonnet" },
    ...review,
    ...o.flow,
  });
  const engine = new Engine(
    repo,
    workflow,
    store,
    agents(w),
    {
      task: (t) => tasks.set(t.id, structuredClone(t)),
      card: (c) => cards.push(c),
      feed: () => {},
      notice: () => {},
      thread: (id, text) => thread.push(`${id}: ${text}`),
      answered: (id, text) => answered.push(`${id}: ${text}`),
      update: (text, wake) => {
        if (wake) woke.push(text);
      },
      idle: () => {
        idle++;
      },
    },
    { worker: "You are a worker", reviewer: "You are a reviewer", spec: "You are a spec agent" },
    { workers: o.workers ?? 3, limitGap: o.gap ?? 0 },
    forge,
  );
  engine.skillRules = () => [];
  engine.modelRules = () => [];
  engine.pluginRules = () => [];
  engines.push(engine);
  const server = serveMcp(engine, store);
  open.push(server);
  const make = (id = "T1", more: { owned?: string[]; after?: string[] } = {}) =>
    engine.createTask({ title: `Add ${id}`, brief: "Make it", owned: [`${id}.txt`], ...more });
  /** The task's first state from now that waits for a limit, past `after` when given. */
  const waits = (id = "T1", after = 0) => engine.moves.next(id, (t) => !!t.limited && t.limited.until > after);
  /** With no origin, a task that passes review ends as done. */
  const done = (id = "T1") => engine.moves.next(id, (t) => t.status === "done");
  const verdicts = async (id = "T1") =>
    JSON.parse((await store.read(id, "review.json")) ?? "[]").map(
      (v: { reviewer: string; verdict: string }) => `${v.reviewer} ${v.verdict}`,
    );
  return {
    engine,
    store,
    url: server.link.open().url,
    tasks,
    thread,
    cards,
    answered,
    woke,
    idle: () => idle,
    make,
    waits,
    done,
    verdicts,
  };
}
export const ran = (w: World) => w.reviews.map((r) => r.ran);

/** Call it once at the top of a file: each test's engines close after it, and the MCP servers stop when the file ends. */
export function setUpLimits() {
  skipOriginCheck();
  afterEach(() => {
    for (const e of engines.splice(0)) e.closeAll();
  });
  afterAll(() => {
    for (const s of open.splice(0)) s.stop();
  });
}
