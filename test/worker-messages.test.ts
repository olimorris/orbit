import { afterAll, expect, test } from "bun:test";
import { $ } from "bun";
import { join } from "node:path";
import { Engine, type StageSessionOptions, type StartAgent } from "../src/tasks/engine.ts";
import { TaskStore, type Task, type TaskStatus } from "../src/tasks/store.ts";
import { defaultWorkflow } from "../src/config/workflow.ts";
import { heldText } from "../src/merge/gate.ts";
import { serveMcp } from "../src/mcp/server.ts";
import type { Forge } from "../src/merge/forge.ts";
import { callTool, ownedFrom, specMarkdown, verdictArgs } from "./fixtures/stage.ts";
import { skipOriginCheck } from "./fixtures/origin.ts";
import { withStages } from "./fixtures/lifecycle.ts";
import { initRepo } from "./repo.ts";
import { tempDir } from "./temp.ts";

skipOriginCheck();

const until = async (f: () => boolean, ms = 25_000) => {
  const end = Date.now() + ms;
  while (!f() && Date.now() < end) await Bun.sleep(25);
  expect(f()).toBe(true);
};

const offline: Forge = {
  open: async () => {
    throw new Error("offline");
  },
  view: async () => {
    throw new Error("offline");
  },
  required: async () => {
    throw new Error("offline");
  },
  merge: async () => {
    throw new Error("offline");
  },
  close: async () => {
    throw new Error("offline");
  },
};

const servers: { stop(): void }[] = [];
afterAll(() => {
  for (const s of servers) s.stop();
});

async function tempRepo() {
  const dir = tempDir("orbit-wm-");
  await initRepo(dir);
  return dir;
}

/** What a worker does with a prompt. n counts this task's worker prompts from 1. */
type Script = (text: string, o: StageSessionOptions, n: number) => Promise<void>;
type Seen = { role: "worker" | "reviewer"; text: string }[];

function fake(script: Script, seen: Seen): StartAgent {
  let n = 0;
  return async (o) => ({
    async prompt(text: string) {
      if (o.instructions?.includes("You are a spec agent"))
        await callTool(o, "submit_spec", { markdown: specMarkdown(ownedFrom(text), "SPEC DRAFT") });
      else if (o.instructions?.includes("You are a reviewer")) {
        seen.push({ role: "reviewer", text });
        await callTool(o, "submit_verdict", verdictArgs());
      } else {
        seen.push({ role: "worker", text });
        await script(text, o, ++n);
      }
      o.onEvent({ kind: "done", stopReason: "end_turn" });
    },
    async cancel() {},
    close() {},
  });
}

const edit = (o: StageSessionOptions) => $`echo x >> a.txt`.cwd(o.cwd);
const hand = (o: StageSessionOptions, summary: string) => callTool(o, "submit_build", { summary });

function harness(repo: string, agents: StartAgent) {
  const updates: { text: string; wake?: boolean; task?: string }[] = [];
  const answered: string[] = [];
  /** What the said hook was given, as the runtime's does: it shows the worker's answer live, and saves it. */
  const shown: string[] = [];
  const tasks = new Map<string, Task>();
  const store = new TaskStore(repo);
  const engine = new Engine(
    repo,
    withStages({ ...defaultWorkflow, spec: { ...defaultWorkflow.spec, advance: "auto" } }),
    store,
    agents,
    {
      task: (t) => tasks.set(t.id, t),
      card: () => {},
      feed: () => {},
      notice: () => {},
      answered: (id, t) => answered.push(`${id} ${t}`),
      said: (id, text) => {
        shown.push(text);
        void store.thread(id, { kind: "say", at: Date.now(), from: "worker", text });
      },
      update: (text, wake, task) => updates.push({ text, wake, task }),
    },
    { worker: "You are a worker", reviewer: "You are a reviewer", spec: "You are a spec agent" },
    { workers: 3 },
    offline,
  );
  servers.push(serveMcp(engine, store));
  const reach = (id: string, status: TaskStatus) => engine.moves.next(id, (t) => t.status === status);
  const said = async (id: string) =>
    ((await store.read(id, "thread.jsonl")) ?? "")
      .split("\n")
      .filter(Boolean)
      .map((l) => JSON.parse(l))
      .filter((e) => e.kind === "say");
  return { engine, store, tasks, updates, answered, shown, reach, said };
}

/** A task whose worker blocked on its first prompt, so it's stopped at build. */
async function stopped(script: Script) {
  const repo = await tempRepo();
  const seen: Seen = [];
  const h = harness(
    repo,
    fake(async (text, o, n) => {
      if (n === 1) {
        await callTool(o, "report_blocked", { reason: "I need a decision" });
        return;
      }
      await script(text, o, n);
    }, seen),
  );
  const t = await h.engine.createTask({ title: "Add a", brief: "Make a", owned: ["a.txt"] });
  await h.reach(t.id, "blocked");
  return { ...h, seen, repo, id: t.id };
}

const workers = (seen: Seen) => seen.filter((s) => s.role === "worker");

test("a message mid-turn is sent after the turn, and the hand-in that turn made is set aside", async () => {
  const seen: Seen = [];
  let release!: () => void;
  const gate = new Promise<void>((r) => (release = r));
  const h = harness(
    await tempRepo(),
    fake(async (text, o, n) => {
      if (n === 1) {
        await gate;
        await edit(o);
        await hand(o, "First.");
        return;
      }
      o.onEvent({ kind: "text", text: "Tabs it is." });
      await edit(o);
      await hand(o, "Second.");
    }, seen),
  );
  const t = await h.engine.createTask({ title: "Add a", brief: "Make a", owned: ["a.txt"] });
  await until(() => workers(seen).length === 1);
  expect(await h.engine.messageWorker(t.id, "Use tabs\nplease")).toBe(true);
  // Saved before anything sent it.
  expect(h.store.workerMessages(t.id).map((m) => m.text)).toEqual(["Use tabs\nplease"]);
  release();
  await until(() => workers(seen).length === 2);
  expect(workers(seen)[1]!.text).toContain("Use tabs");
  expect(workers(seen)[1]!.text).toContain("call submit_build again");
  // The task goes on only from the second hand-in.
  await until(() => seen.some((s) => s.role === "reviewer"));
  expect(await h.store.read(t.id, "build.md")).toBe("Second.");
  expect(h.store.workerMessages(t.id)[0]!.sent).toBe(true);
  // The reviewers hear it, and it used no round or send-back.
  const reviewer = seen.find((s) => s.role === "reviewer")!.text;
  expect(reviewer).toContain("## The user's messages to the worker");
  expect(reviewer).toContain("- Use tabs");
  const task = (await h.store.load(t.id))!;
  expect(task.rounds ?? 0).toBe(0);
  expect(task.sentBack ?? 0).toBe(0);
  // The worker's answer is in the thread. The orchestrator is told word for word, and isn't woken.
  await until(() => h.updates.some((u) => u.text.includes("Use tabs")));
  expect(h.updates.find((u) => u.text.includes("Use tabs"))).toMatchObject({ wake: false, task: t.id });
  expect((await h.said(t.id)).filter((e) => e.from === "worker").map((e) => e.text)).toContain("Tabs it is.");
});

test("a message on a task stopped at build runs a turn, and a turn that changes no files leaves the task as it was", async () => {
  const h = await stopped(async (_text, o) => {
    o.onEvent({ kind: "text", text: "Because of X." });
  });
  const before = (await h.store.load(h.id))!;
  expect(before.status).toBe("blocked");
  expect(await h.engine.messageWorker(h.id, "Why did you stop?")).toBe(true);
  await until(() => workers(h.seen).length === 2);
  expect(workers(h.seen)[1]!.text).toContain("Why did you stop?");
  // The second turn has ended and the engine is done with it: its answer is out and nothing is in flight.
  await until(() => h.shown.length === 1);
  await h.engine.reload.idle("turn", "flow", "opening", "tidy");
  // No reminder to hand in.
  expect(workers(h.seen)).toHaveLength(2);
  const after = (await h.store.load(h.id))!;
  expect(after.status).toBe("blocked");
  expect(after.note).toBe(before.note);
  expect(after.rounds ?? 0).toBe(0);
  expect((await h.said(h.id)).filter((e) => e.from === "worker").map((e) => e.text)).toEqual(["Because of X."]);
  // The runtime's hook puts it in the live thread too, or orbit thread and the TUI show it only after a reload.
  expect(h.shown).toEqual(["Because of X."]);
});

test("a message on a stopped task whose turn changes files gets the usual hand-in and flow", async () => {
  const h = await stopped(async (_text, o) => {
    await edit(o);
    await hand(o, "Fixed it.");
  });
  await h.engine.messageWorker(h.id, "Add the file");
  await until(() => workers(h.seen).length === 2);
  await until(() => h.seen.some((s) => s.role === "reviewer"));
  expect(await h.store.read(h.id, "build.md")).toBe("Fixed it.");
  expect((await h.store.load(h.id))!.status).not.toBe("blocked");
  expect(h.answered.some((a) => a.startsWith(h.id))).toBe(true);
  expect((await h.store.load(h.id))!.sentBack ?? 0).toBe(0);
});

test("a message saved but not sent when Orbit reloads is delivered to a new worker with the task's usual prompt", async () => {
  const first = await stopped(async () => {});
  first.engine.closeAll();
  // Saved, and never sent: Orbit went down in between.
  first.store.addWorkerMessage(first.id, "Use tabs");
  const seen: Seen = [];
  const h = harness(
    first.repo,
    fake(async (_text, o) => {
      o.onEvent({ kind: "text", text: "Noted." });
    }, seen),
  );
  await h.engine.resume();
  await until(() => workers(seen).length === 1);
  const text = workers(seen)[0]!.text;
  expect(text).toContain(`# Task ${first.id}: Add a`);
  expect(text).toContain("SPEC DRAFT");
  expect(text).toContain("## The user's messages to the worker\n- Use tabs");
  // Said once, not twice.
  expect(text.split("Use tabs")).toHaveLength(2);
  await until(() => h.store.workerMessages(first.id)[0]!.sent === true);
  expect((await h.store.load(first.id))!.status).toBe("blocked");
});

test("a task that isn't on a build stage takes no message", async () => {
  const h = harness(
    await tempRepo(),
    fake(async () => {}, []),
  );
  await h.store.save({ id: "T1", title: "x", stage: "build", step: "review", status: "working", owned: ["a.txt"] });
  expect(await h.engine.canMessageWorker("T1")).toBe(false);
  expect(await h.engine.messageWorker("T1", "hi")).toBe(false);
  expect(h.store.workerMessages("T1")).toEqual([]);
  await h.store.save({ id: "T2", title: "x", stage: "spec", status: "needs-you", owned: ["a.txt"] });
  expect(await h.engine.canMessageWorker("T2")).toBe(false);
  await h.store.save({ id: "T3", title: "x", stage: "build", step: "build", status: "blocked", owned: ["a.txt"] });
  expect(await h.engine.canMessageWorker("T3")).toBe(true);
});

test("the held-PR message lists the messages to the worker, and says none when there are none", async () => {
  const h = harness(
    await tempRepo(),
    fake(async () => {}, []),
  );
  const task: Task = { id: "T1", title: "x", stage: "merge", status: "needs-you", owned: ["a.txt"] };
  await h.store.save(task);
  expect(await h.engine.moves.heldMessage(task)).toContain("### Messages to the worker\nNone.");
  h.store.addWorkerMessage("T1", "Keep it short");
  expect(await h.engine.moves.heldMessage(task)).toContain("### Messages to the worker\n- Keep it short");
  expect(heldText({ reasons: [], checks: [], verdicts: [], waivers: [] })).toContain(
    "### Messages to the worker\nNone.",
  );
});

test("reviewers and a later worker's prompt leave the messages section out when there are none", async () => {
  const seen: Seen = [];
  const h = harness(
    await tempRepo(),
    fake(async (_t, o) => {
      await edit(o);
      await hand(o, "Done.");
    }, seen),
  );
  const t = await h.engine.createTask({ title: "Add a", brief: "Make a", owned: ["a.txt"] });
  await until(() => seen.some((s) => s.role === "reviewer"));
  expect(seen.map((s) => s.text).join("\n")).not.toContain("messages to the worker");
  expect(h.store.workerMessages(t.id)).toEqual([]);
});
