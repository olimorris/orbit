// A full restart (the supervisor went too): stage sessions are resumed by their saved ACP session ID, and Orbit says so when it can't.
import { afterAll, expect, test } from "bun:test";
import { $ } from "bun";
import { join } from "node:path";
import { Engine, type StartAgent } from "../src/tasks/engine.ts";
import { TaskStore } from "../src/tasks/store.ts";
import { defaultWorkflow } from "../src/config/workflow.ts";
import { serveMcp } from "../src/mcp/server.ts";
import type { Forge } from "../src/merge/forge.ts";
import type { AgentSession, SessionOptions } from "../src/acp/session.ts";
import { callTool, ownedFrom, specMarkdown } from "./fixtures/stage.ts";
import { skipOriginCheck } from "./fixtures/origin.ts";
import { withStages } from "./fixtures/lifecycle.ts";
import { initRepo } from "./repo.ts";
import { tempDir } from "./temp.ts";

skipOriginCheck();
const until = async (f: () => boolean, ms = 10_000) => {
  const end = Date.now() + ms;
  while (!f() && Date.now() < end) await Bun.sleep(25);
  expect(f()).toBe(true);
};
const servers: { stop(): void }[] = [];
afterAll(() => {
  for (const s of servers) s.stop();
});
const offline = async (): Promise<never> => {
  throw new Error("offline");
};
const forge: Forge = { open: offline, view: offline, required: offline, merge: offline, close: offline };

type Started = {
  o: SessionOptions;
  id: string;
  resumed: boolean;
  prompts: string[];
  closed: boolean;
  end?: () => void;
};

/** Agents that give each new session an ID, and resume one they know. refuse: why resume fails. */
function agents(refuse?: string) {
  const all: Started[] = [];
  let n = 0;
  const known = new Set<string>();
  const start: StartAgent = async (o) => {
    const resumed = !!o.resume && !refuse && known.has(o.resume);
    const id = resumed ? o.resume! : `acp-${++n}`;
    known.add(id);
    const s: Started = { o, id, resumed, prompts: [], closed: false };
    all.push(s);
    const session: AgentSession = {
      sessionId: id,
      resumed,
      ...(o.resume && !resumed ? { resumeFailed: refuse ?? "no such session" } : {}),
      prompt: (text) => {
        s.prompts.push(text);
        return new Promise<void>((resolve) => {
          s.end = resolve;
        });
      },
      cancel: async () => {},
      close: () => {
        s.closed = true;
      },
    };
    return session;
  };
  const of = (role: string) => all.filter((s) => s.o.role === role);
  return { all, start, of };
}

async function tempRepo() {
  const dir = tempDir();
  await initRepo(dir);
  await $`git remote add origin https://github.com/o/r.git && git config url.${join(dir, ".git")}.insteadOf https://github.com/o/r.git`.cwd(
    dir,
  );
  return dir;
}

function engineOn(repo: string, start: StartAgent) {
  const lines: string[] = [];
  const store = new TaskStore(repo);
  const engine = new Engine(
    repo,
    withStages({ ...defaultWorkflow, spec: { ...defaultWorkflow.spec, advance: "auto" } }),
    store,
    start,
    {
      task: () => {},
      card: () => {},
      feed: () => {},
      notice: () => {},
      thread: (_id: string, text: string) => lines.push(text),
    },
    { worker: "You are a worker", reviewer: "You are a reviewer", spec: "You are a spec agent" },
    { workers: 3 },
    forge,
  );
  servers.push(serveMcp(engine, store));
  return { engine, store, lines };
}

/** Starts a task and runs it to a worker mid-turn. Specs hand in at once. */
async function toWorker(repo: string, a: ReturnType<typeof agents>) {
  const old = engineOn(repo, (o) => a.start(o));
  await old.engine.createTask({ title: "Add a", brief: "Make a", owned: ["a.txt"] });
  const specWatch = setInterval(() => {
    const spec = a.of("spec").find((s) => s.prompts.length && !s.closed && s.end);
    if (spec) {
      const end = spec.end;
      spec.end = undefined;
      void callTool(spec.o, "submit_spec", { markdown: specMarkdown(ownedFrom(spec.prompts[0]!)) }).then(() => end!());
    }
  }, 25);
  await until(() => a.of("implement").some((s) => s.prompts.length > 0));
  clearInterval(specWatch);
  return old;
}

test("after a full restart the worker's session is resumed, and its cut-off turn is told to carry on", async () => {
  const repo = await tempRepo();
  const a = agents();
  const old = await toWorker(repo, a);
  const first = a.of("implement")[0]!;
  expect(new TaskStore(repo).state("T1").seats?.worker?.sessionId).toBe(first.id);
  // Orbit quits with the turn running: the session closes, and its ID stays.
  old.engine.closeAll();
  expect(first.closed).toBe(true);
  expect(new TaskStore(repo).state("T1").seats?.worker?.sessionId).toBe(first.id);

  const next = engineOn(repo, (o) => a.start(o));
  await next.engine.resume([]);
  await until(() => a.of("implement").length === 2 && a.of("implement")[1]!.prompts.length > 0);
  const again = a.of("implement")[1]!;
  expect(again.o.resume).toBe(first.id);
  expect(again.resumed).toBe(true);
  // The new session's link is the new engine's, not the old one's.
  expect(again.o.mcp![0]!.url).not.toBe(first.o.mcp![0]!.url);
  expect(again.prompts).toHaveLength(1);
  expect(again.prompts[0]).toStartWith("Orbit restarted during your last turn. Carry on from where you were.");
  expect(again.prompts[0]).toContain("Add a");
  expect(next.lines.filter((l) => l.includes("Couldn't resume"))).toEqual([]);

  // The step finishes as normal: the hand-in is taken.
  await Bun.write(join(again.o.cwd, "a.txt"), "1\n");
  await callTool(again.o, "submit_build", { summary: "Done." });
  again.end!();
  await until(() => a.of("review").length > 0);
  expect(again.prompts).toHaveLength(1);
  // Resuming used the saved ID once: a second session for the seat starts fresh.
  expect(a.of("implement").filter((s) => s.o.resume)).toHaveLength(1);
});

test("a resume that fails starts a fresh session and says so in the task's thread", async () => {
  const repo = await tempRepo();
  const a = agents("session not found");
  const old = await toWorker(repo, a);
  const first = a.of("implement")[0]!;
  old.engine.closeAll();

  const next = engineOn(repo, (o) => a.start(o));
  await next.engine.resume([]);
  await until(() => a.of("implement").length === 2 && a.of("implement")[1]!.prompts.length > 0);
  const fresh = a.of("implement")[1]!;
  expect(fresh.o.resume).toBe(first.id);
  expect(fresh.resumed).toBe(false);
  expect(fresh.prompts[0]).not.toContain("Carry on from where you were");
  expect(next.lines.filter((l) => l.includes("Couldn't resume"))).toEqual([
    "Couldn't resume the worker's session: session not found. Started a fresh one.",
  ]);
  // The fresh session's own ID is the one saved now.
  expect(next.store.state("T1").seats?.worker?.sessionId).toBe(fresh.id);
});

test("a session closed for good forgets its ID", async () => {
  const repo = await tempRepo();
  const a = agents();
  const old = await toWorker(repo, a);
  await old.engine.dropTask("T1", "not needed");
  await until(() => a.of("implement")[0]!.closed);
  expect(new TaskStore(repo).state("T1").seats?.worker?.sessionId).toBeUndefined();
});

test("a reload takes live sessions over and resumes nothing", async () => {
  const repo = await tempRepo();
  const a = agents();
  const old = await toWorker(repo, a);
  const first = a.of("implement")[0]!;
  await old.engine.handOver();
  await old.engine.park();
  const next = engineOn(repo, (o) => a.start(o));
  await next.engine.resume([
    {
      meta: { task: "T1", role: "implement", label: "worker", grant: undefined as never },
      attach: () => ({
        session: {
          prompt: () => new Promise<void>(() => {}),
          cancel: async () => {},
          close: () => {
            first.closed = true;
          },
        },
      }),
    },
  ]);
  expect(a.of("implement").filter((s) => s.o.resume)).toEqual([]);
});

test("a handover forgets the tasks a drain stopped, so a later undrain acts on none of them", async () => {
  const repo = await tempRepo();
  const a = agents();
  const old = await toWorker(repo, a);
  const paused = (old.engine as unknown as { paused: Set<string> }).paused;
  void old.engine.drain();
  paused.add("T1");
  await old.engine.handOver();
  expect(paused.size).toBe(0);
  await old.engine.undrain();
  expect(old.lines.filter((l) => l.includes("restart was cancelled"))).toEqual([]);
});

test("a session whose task wasn't mid-turn isn't told its turn was cut off, and one that was still is", async () => {
  const repo = await tempRepo();
  const a = agents();
  const old = await toWorker(repo, a);
  const first = a.of("implement")[0]!;
  // The task waits on you now, but its seat still has the cut-off mark from an earlier quit.
  old.store.patchState("T1", (s) => {
    s.seats!.worker!.cutOff = true;
  });
  old.engine.closeAll();
  const t = (await old.store.load("T1"))!;
  await old.store.save({ ...t, status: "needs-you", parked: undefined });
  const next = engineOn(repo, (o) => a.start(o));
  await next.engine.resume([]);
  expect(next.store.state("T1").seats?.worker?.sessionId).toBe(first.id);
  expect(next.store.state("T1").seats?.worker?.cutOff).toBeUndefined();
  expect(
    (next.engine as unknown as { resumable: Map<string, Map<string, { cutOff?: boolean }>> }).resumable
      .get("T1")
      ?.get("worker")?.cutOff,
  ).toBeUndefined();
});

test("a done or dropped task's step.json holds no saved session IDs, even when Orbit quit first", async () => {
  const repo = await tempRepo();
  const a = agents();
  const old = await toWorker(repo, a);
  old.engine.closeAll();
  expect(new TaskStore(repo).state("T1").seats?.worker?.sessionId).toBeDefined();
  await old.engine.dropTask("T1", "not needed");
  const seats = new TaskStore(repo).state("T1").seats ?? {};
  expect(Object.values(seats).filter((s) => s.sessionId)).toEqual([]);
});
