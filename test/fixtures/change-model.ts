// Agents whose turns run until a test ends them, and an engine on them. For the tests that change a worker's or reviewer's model.
import { afterAll, expect } from "bun:test";
import { $ } from "bun";
import {
  Engine,
  type Card,
  type LiveSession,
  type OpenAgent,
  type StageSessionOptions,
  type StartAgent,
} from "../../src/tasks/engine.ts";
import { TaskStore, reviewerKey, workerKey, type Task } from "../../src/tasks/store.ts";
import type { PlanQuestion } from "../../src/tasks/thread.ts";
import { defaultSettings } from "../../src/config/load.ts";
import { defaultWorkflow, type Workflow } from "../../src/config/workflow.ts";
import type { OfferedOption } from "../../src/acp/session.ts";
import { taskAgent } from "../../src/runtime.ts";
import { createServer, serveMcp } from "../../src/mcp/server.ts";
import type { Forge } from "../../src/merge/forge.ts";
import type { SessionMeta } from "../../src/supervisor/wire.ts";
import { callTool, ownedFrom, specMarkdown, verdictArgs } from "./stage.ts";
import { withStages } from "./lifecycle.ts";
import { initRepo } from "../repo.ts";
import { tempDir } from "../temp.ts";

export const until = async (f: () => unknown, ms = 10_000) => {
  const end = Date.now() + ms;
  while (!f() && Date.now() < end) await Bun.sleep(10);
  expect(f()).toBeTruthy();
};
const servers: { stop(): void }[] = [];
afterAll(() => {
  for (const s of servers) s.stop();
});
const offline = async (): Promise<never> => {
  throw new Error("offline");
};
const forge: Forge = { open: offline, view: offline, required: offline, merge: offline, close: offline };

type Fake = {
  o: StageSessionOptions;
  meta: SessionMeta;
  prompts: string[];
  set: string[];
  closed: boolean;
  options: OfferedOption[];
  running?: PromiseWithResolvers<void>;
};
/** none: no session can change an option. effort: changing the effort fails. stuck: so does putting the model back. */
type Mode = "all" | "none" | "effort" | "stuck";

/** Agents whose turns run until the test ends them. Specs hand in at once. The sessions outlive an engine, as a supervisor's do. */
export function agents(mode: Mode = "all") {
  const all: Fake[] = [];
  const session = (h: Fake) => ({
    get options() {
      return h.options;
    },
    ...(mode === "none"
      ? {}
      : {
          async setOption(what: "model" | "effort", value: string) {
            h.set.push(`${what}=${value}`);
            if (what === "effort" && (mode === "effort" || mode === "stuck")) throw new Error("no such effort");
            if (mode === "stuck" && h.set.filter((s) => s.startsWith("model=")).length > 1) throw new Error("stuck");
            h.options = h.options.map((x) => (x.id === what ? { ...x, current: value } : x));
          },
        }),
    async prompt(text: string) {
      h.prompts.push(text);
      if (h.meta.role === "spec")
        return void (await callTool(h.o, "submit_spec", { markdown: specMarkdown(ownedFrom(text), "SPEC DRAFT") }));
      return (h.running = Promise.withResolvers<void>()).promise;
    },
    async cancel() {},
    close() {
      h.closed = true;
    },
    setMeta(meta: SessionMeta) {
      h.meta = meta;
    },
  });
  const start: StartAgent = async (o: StageSessionOptions) => {
    const names: Record<string, string> = { opus: "Opus 5.5", sonnet: "Sonnet 5.5", haiku: "Haiku 5.5" };
    const h: Fake = {
      o,
      meta: o.meta!,
      prompts: [],
      set: [],
      closed: false,
      options:
        o.agent !== "claude"
          ? []
          : [
              {
                id: "model",
                category: "model",
                current: o.model,
                values: Object.keys(names),
                choices: Object.entries(names).map(([value, name]) => ({ value, name })),
              },
              { id: "effort", current: o.effort ?? "medium", values: ["low", "medium", "high"] },
            ],
    };
    all.push(h);
    return session(h);
  };
  const live = (engine: Engine): LiveSession[] =>
    all
      .filter((h) => !h.closed)
      .map((h) => ({
        meta: h.meta,
        attach() {
          h.o = { ...h.o, mcp: [{ name: "orbit", url: engine.stages.urlFor(h.meta.grant!.token) }] };
          return { session: session(h), turn: h.running?.promise };
        },
      }));
  const of = (label: string) => all.filter((h) => h.meta.label === label);
  /** The seat's newest session, once it's the nth and has a turn running. */
  const turn = async (label: string, nth = 1) => {
    await until(() => of(label).length >= nth && of(label).at(-1)!.running);
    return of(label).at(-1)!;
  };
  const end = (h: Fake, error?: Error) => {
    const t = h.running!;
    h.running = undefined;
    if (error) t.reject(error);
    else t.resolve();
  };
  const build = async (h: Fake, text = "x") => {
    await $`echo ${text} >> a.txt`.cwd(h.o.cwd);
    await callTool(h.o, "submit_build", { summary: "Done." });
    end(h);
  };
  const judge = async (h: Fake, verdict: "approve" | "changes" = "approve") => {
    await callTool(h.o, "submit_verdict", verdictArgs(verdict));
    end(h);
  };
  return { all, start, live, of, turn, end, build, judge };
}

export async function tempRepo() {
  const dir = tempDir();
  await initRepo(dir);
  return dir;
}

export const base: Workflow = {
  ...defaultWorkflow,
  spec: { ...defaultWorkflow.spec, advance: "auto" },
  done: { checks: [], criteria: [], docsToKeepCurrent: [] },
  implement: { agent: "claude", model: "sonnet", effort: "medium" },
  reviewers: [
    { agent: "claude", model: "opus" },
    { agent: "claude", model: "haiku" },
  ],
};
/** Fails until the worker writes "fixed", and passes on the base commit, so a failure is the task's own. */
export const failing = {
  done: { checks: ["test ! -f a.txt || grep -q fixed a.txt"], criteria: [], docsToKeepCurrent: [] },
};

export function engineOn(repo: string, a: ReturnType<typeof agents>, workflow: Partial<Workflow> = {}, workers = 3) {
  const tasks = new Map<string, Task>();
  const thread: string[] = [];
  const cards: Card[] = [];
  const notices: string[] = [],
    updates: string[] = [],
    asked: PlanQuestion[] = [];
  const store = new TaskStore(repo);
  const w = withStages({ ...base, ...workflow });
  const engine = new Engine(
    repo,
    w,
    store,
    a.start,
    {
      task: (t) => tasks.set(t.id, JSON.parse(JSON.stringify(t))),
      card: (c) => cards.push(c),
      feed: () => {},
      notice: (text) => notices.push(text),
      update: (text) => updates.push(text),
      plan: (q) => asked.push(q),
      thread: (id, text) => thread.push(`${id}: ${text}`),
    },
    { worker: "You are a worker", reviewer: "You are a reviewer", spec: "You are a spec agent" },
    { workers },
    forge,
  );
  engine.skillRules = () => [];
  engine.modelRules = () => [];
  engine.pluginRules = () => [];
  servers.push(serveMcp(engine, store));
  const mcp = createServer(engine, store, "all", undefined, repo);
  /** Calls one of the orchestrator's tools. Returns what it said, and whether it refused. */
  const tool = async (name: string, args: object) => {
    const r = (await mcp.respond({ id: 1, method: "tools/call", params: { name, arguments: args } })) as {
      result?: { content: { text: string }[]; isError?: boolean };
      error?: { message: string };
    };
    return { text: r.result?.content[0]!.text ?? r.error!.message, refused: !!r.error || !!r.result?.isError };
  };
  const list = async (id = "T1") => {
    const r = await engine.openAgents(id);
    return "why" in r ? r.why : r.agents;
  };
  const keys = async (id = "T1") => {
    const r = await list(id);
    return typeof r === "string" ? r : r.map((x) => x.key);
  };
  const one = async (key: string, id = "T1") => ((await list(id)) as OpenAgent[]).find((x) => x.key === key)!;
  const header = () => taskAgent(tasks.get("T1") ?? store.current("T1")!, w, defaultSettings);
  const picks = () => thread.flatMap((l) => l.split("Model changed: ")[1] ?? []);
  return { engine, store, tasks, thread, cards, notices, updates, asked, tool, list, keys, one, header, picks };
}
export const make = (h: ReturnType<typeof engineOn>, title = "Add a") =>
  h.engine.createTask({ title, brief: "Make a", owned: ["a.txt"] });
export const WORKER = workerKey("build");
export const OPUS = reviewerKey("review", "claude/opus"),
  HAIKU = reviewerKey("review", "claude/haiku");
