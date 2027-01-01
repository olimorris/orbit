import { afterAll, expect, test } from "bun:test";
import { $ } from "bun";
import { join } from "node:path";
import { Engine, type StartAgent } from "../src/tasks/engine.ts";
import type { SessionOptions } from "../src/acp/session.ts";
import { TaskStore, type Task } from "../src/tasks/store.ts";
import { loadWorkflow } from "../src/config/load.ts";
import { defaultWorkflow, type AgentRef, type Workflow } from "../src/config/workflow.ts";
import { serveMcp } from "../src/mcp/server.ts";
import { callTool, ownedFrom, specMarkdown, verdictArgs } from "./fixtures/stage.ts";
import { skipOriginCheck } from "./fixtures/origin.ts";
import { withStages } from "./fixtures/lifecycle.ts";
import { initRepo } from "./repo.ts";
import { tempDir } from "./temp.ts";

skipOriginCheck();

const servers: { stop(): void }[] = [];
afterAll(() => {
  for (const s of servers) s.stop();
});
const until = async (f: () => boolean) => {
  for (let i = 0; i < 300 && !f(); i++) await Bun.sleep(25);
  expect(f()).toBe(true);
};

async function tempRepo() {
  const dir = tempDir();
  await initRepo(dir);
  return dir;
}

const escalate: AgentRef = { agent: "claude", model: "opus", effort: "high" };

/**
 * A worker that writes a.txt, and ok.txt only once a prompt says checks failed or the reviewers asked for changes.
 * Reviewers ask for changes in the first `changes` rounds. Every implement session's options are recorded, with
 * the prompts its worker got. A fake Codex worker also moves the branch, which Orbit must catch.
 */
function setup(
  repo: string,
  opts: { escalate?: AgentRef; failChecks?: boolean; commit?: boolean; changes?: number; reviewers?: AgentRef[] },
) {
  const started: SessionOptions[] = [];
  const prompts: { model?: string; text: string }[] = [];
  const threads: string[] = [];
  const tasks = new Map<string, Task>();
  let rounds = 0;
  const agents: StartAgent = async (o) => {
    if (o.role === "implement") started.push(o);
    return {
      async prompt(text: string) {
        if (o.instructions?.includes("You are a spec agent"))
          await callTool(o, "submit_spec", { markdown: specMarkdown(ownedFrom(text), "SPEC DRAFT") });
        else if (o.instructions?.includes("You are a reviewer"))
          await callTool(o, "submit_verdict", verdictArgs(rounds++ < (opts.changes ?? 0) ? "changes" : "approve"));
        else {
          prompts.push({ model: o.model, text });
          const fixing = /checks failed|asked for changes/.test(text);
          const ok = fixing || !opts.failChecks ? "touch ok.txt" : "true";
          await $`echo x >> a.txt && ${{ raw: ok }} && ${{ raw: opts.commit && fixing ? "git add -A && git com" + "mit -qm work" : "true" }}`
            .cwd(o.cwd)
            .nothrow()
            .quiet();
          await callTool(o, "submit_build", { summary: "Done." });
        }
        o.onEvent({ kind: "done", stopReason: "end_turn" });
      },
      async cancel() {},
      close() {},
    };
  };
  const workflow: Workflow = {
    ...defaultWorkflow,
    spec: { ...defaultWorkflow.spec, advance: "auto" },
    // Passes on the base commit, where there's no a.txt, so a failure is the task's own.
    done: { checks: ["test -f ok.txt || ! test -f a.txt"], criteria: [], docsToKeepCurrent: [] },
    reviewers: opts.reviewers ?? [{ agent: "claude", model: "opus" }],
    implement: { agent: "claude", model: "sonnet", escalate: opts.escalate },
  };
  const store = new TaskStore(repo);
  const engine = new Engine(
    repo,
    withStages(workflow),
    store,
    agents,
    {
      task: (t) => tasks.set(t.id, t),
      card: () => {},
      feed: () => {},
      notice: () => {},
      thread: (_id, text) => threads.push(text),
    },
    { worker: "You are a worker", reviewer: "You are a reviewer", spec: "You are a spec agent" },
  );
  servers.push(serveMcp(engine, store));
  return { engine, store, started, prompts, threads, tasks };
}

test("loadWorkflow reads implement.escalate, and leaves it undefined when unset", async () => {
  const repo = await tempRepo();
  await Bun.write(
    join(repo, ".orbit/workflow.yaml"),
    "stages:\n  build:\n    implement:\n      model: sonnet\n      escalate:\n        agent: claude\n        model: opus\n        effort: high\n",
  );
  expect((await loadWorkflow(repo)).implement.escalate).toEqual({ agent: "claude", model: "opus", effort: "high" });
  await Bun.write(join(repo, ".orbit/workflow.yaml"), "stages:\n  build:\n    implement:\n      model: sonnet\n");
  expect((await loadWorkflow(repo)).implement.escalate).toBeUndefined();
  expect(defaultWorkflow.implement.escalate).toBeUndefined();
});

test("failed checks move the next round to a new session on the escalate agent", async () => {
  const repo = await tempRepo();
  const h = setup(repo, { escalate, failChecks: true });
  await h.engine.createTask({ title: "Add a", brief: "Make a", owned: ["a.txt", "ok.txt"] });
  await until(() => h.prompts.length >= 2);
  expect(h.started).toHaveLength(2);
  expect(h.started[0]).toMatchObject({ agent: "claude", model: "sonnet" });
  expect(h.started[1]).toMatchObject({ agent: "claude", model: "opus", effort: "high", access: "workspace-write" });
  expect(h.started[1]!.owned).toBeDefined();
  expect(h.prompts[1]!.text).toContain("checks failed");
  expect(h.prompts[1]!.text).toContain("Add a");
  expect(h.prompts[1]!.text).toContain("You own: a.txt, ok.txt");
  expect(h.threads).toEqual([expect.stringContaining("only on the task's branch"), "Escalated to claude/opus"]);
});

test("send-back rounds run on the escalate session, and later ones reuse it", async () => {
  const repo = await tempRepo();
  const h = setup(repo, { escalate, changes: 2 });
  await h.engine.createTask({ title: "Add a", brief: "Make a", owned: ["a.txt", "ok.txt"] });
  await until(() => h.prompts.filter((p) => p.text.includes("asked for changes")).length >= 2);
  expect(h.started.map((s) => s.model)).toEqual(["sonnet", "opus"]);
  expect(h.prompts.map((p) => p.model)).toEqual(["sonnet", "opus", "opus"]);
  expect(h.threads).toEqual(["Escalated to claude/opus"]);
});

test("with escalate unset, no new session and no thread line", async () => {
  const repo = await tempRepo();
  const h = setup(repo, { failChecks: true, changes: 1 });
  await h.engine.createTask({ title: "Add a", brief: "Make a", owned: ["a.txt", "ok.txt"] });
  await until(() => h.prompts.filter((p) => p.text.includes("asked for changes")).length >= 1);
  expect(h.started).toHaveLength(1);
  // The one line is about the failed check: nothing says it escalated.
  expect(h.threads).toEqual([expect.stringContaining("only on the task's branch")]);
});

test("a Codex escalate ref on a Claude base gets the Codex turn checks", async () => {
  const repo = await tempRepo();
  const h = setup(repo, { escalate: { agent: "codex", model: "gpt-6.2" }, failChecks: true, commit: true });
  await h.engine.createTask({ title: "Add a", brief: "Make a", owned: ["a.txt", "ok.txt"] });
  // The fake commits in its turn, which moves the branch: no worker may.
  await until(() => h.tasks.get("T1")?.status === "blocked");
  expect(h.started[1]).toMatchObject({ agent: "codex", model: "gpt-6.2", access: "workspace-write" });
  expect(h.started[1]!.owned).toBeDefined();
  expect(h.tasks.get("T1")?.note).toContain("moved");
});

test("the task records each step's agents and models, with no repeats, and keeps them on disk", async () => {
  const repo = await tempRepo();
  // Two reviewers, one with no model.
  const h = setup(repo, { escalate, changes: 2, reviewers: [{ agent: "claude", model: "opus" }, { agent: "claude" }] });
  const t = await h.engine.createTask({ title: "Add a", brief: "Make a", owned: ["a.txt", "ok.txt"] });
  await until(
    () =>
      h.prompts.filter((p) => p.text.includes("asked for changes")).length >= 1 &&
      h.tasks.get(t.id)?.models?.review?.length === 2,
  );
  const spec = defaultWorkflow.spec;
  // A new TaskStore, as after a restart.
  const saved = await new TaskStore(repo).load(t.id);
  expect(saved?.models?.spec).toEqual([spec.model ? `${spec.agent}/${spec.model}` : spec.agent]);
  expect(saved?.models?.build).toEqual(["claude/sonnet", "claude/opus"]);
  expect(saved?.models?.review?.toSorted()).toEqual(["claude", "claude/opus"]);
});

test("a session whose model can't be saved is closed", async () => {
  const repo = await tempRepo();
  let started = 0,
    closed = 0;
  const store = new TaskStore(repo);
  const save = store.save.bind(store);
  // Only the save that records the model fails, so the task can still be marked blocked.
  let failed = false;
  store.save = async (task) => {
    if (task.models && !failed) {
      failed = true;
      throw new Error("disk full");
    }
    await save(task);
  };
  const engine = new Engine(
    repo,
    withStages(defaultWorkflow),
    store,
    async () => {
      started++;
      return {
        async prompt() {},
        async cancel() {},
        close() {
          closed++;
        },
      };
    },
    { task: () => {}, card: () => {}, feed: () => {}, notice: () => {} },
    { worker: "You are a worker", reviewer: "You are a reviewer", spec: "You are a spec agent" },
  );
  servers.push(serveMcp(engine, store));
  await engine.createTask({ title: "Add a", brief: "Make a", owned: ["a.txt"] });
  await until(() => closed > 0);
  expect(closed).toBe(started);
});
