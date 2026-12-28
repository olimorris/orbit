import { expect, test } from "bun:test";
import { mkdir, mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { TaskStore, type Task } from "../src/tasks/store.ts";

test("the orchestrator's tokens add up on disk, and a missing or unreadable file counts as zero", async () => {
  const repo = await mkdtemp(join(tmpdir(), "orbit-"));
  const store = new TaskStore(repo);
  expect(await store.orchestratorTokens()).toEqual({ input: 0, output: 0, cacheRead: 0, cacheWrite: 0 });
  store.addOrchestratorTokens({ input: 1, output: 2, cacheRead: 3, cacheWrite: 4 }); store.addOrchestratorTokens({ input: 10, output: 20, cacheRead: 30, cacheWrite: 40 });
  const want = { input: 11, output: 22, cacheRead: 33, cacheWrite: 44 };
  expect(await new TaskStore(repo).orchestratorTokens()).toEqual(want);
  expect(await Bun.file(join(repo, ".orbit/state/orchestrator.json")).json()).toEqual(want);
  await Bun.write(join(repo, ".orbit/state/orchestrator.json"), "{nope");
  expect(await store.orchestratorTokens()).toEqual({ input: 0, output: 0, cacheRead: 0, cacheWrite: 0 });
  await mkdir(join(repo, ".orbit/state"), { recursive: true });
});

// The TUI asks for the run's tokens every 2 seconds. Only a task.json that changed is read again, and every change counts.
test("lifetimeTokens follows each save, a new task and a removed one", async () => {
  const repo = await mkdtemp(join(tmpdir(), "orbit-store-"));
  const store = new TaskStore(repo);
  const tokens = (input: number) => ({ implement: { input, output: 0, cacheRead: 0, cacheWrite: 0 } });
  const base = { title: "a", stage: "build" as const, status: "working" as const, owned: [] };
  await store.save({ id: "T1", ...base, tokens: tokens(100) });
  expect(await store.lifetimeTokens()).toBe(100);
  await store.save({ id: "T1", ...base, tokens: tokens(250) });
  await store.save({ id: "T2", ...base, tokens: tokens(5) });
  expect(await store.lifetimeTokens()).toBe(255);
  await rm(join(repo, ".orbit/state/tasks/T2"), { recursive: true });
  expect(await store.lifetimeTokens()).toBe(250);
});

test("a task saved when build was called implement reads as build, with no count or model lost", async () => {
  const repo = await mkdtemp(join(tmpdir(), "orbit-store-"));
  const store = new TaskStore(repo);
  const file = join(repo, ".orbit/state/tasks/T1/task.json");
  const n = (x: number) => ({ input: x, output: x * 2, cacheRead: x * 3, cacheWrite: x * 4 });
  await mkdir(join(repo, ".orbit/state/tasks/T1"), { recursive: true });
  const old = { id: "T1", title: "a", stage: "build", status: "working", owned: [], step: "implement", tokens: { implement: n(10), build: n(1) }, models: { implement: ["claude/sonnet", "claude/opus"], build: ["claude/opus"] } };
  await Bun.write(file, JSON.stringify(old));
  const t = (await store.load("T1"))!;
  expect(t.step).toBe("build");
  expect(t.tokens).toEqual({ build: n(11) });
  expect(t.models).toEqual({ build: ["claude/sonnet", "claude/opus"] });
  expect(t.lifecycle).toBeUndefined();

  // keepTokens reads the old file the same way, so the old count isn't added twice or dropped.
  store.keepTokens({ ...t, tokens: { build: n(12) } });
  const saved = await Bun.file(file).json();
  expect(saved.tokens).toEqual({ build: n(12) });
  expect(saved.step).toBe("build");
  expect(saved.models).toEqual({ build: ["claude/sonnet", "claude/opus"] });
});

test("a PR's checks are kept in their own file, so a save of an older copy of the task can't bring an earlier reading back", async () => {
  const repo = await mkdtemp(join(tmpdir(), "orbit-"));
  const store = new TaskStore(repo);
  await store.save({ id: "T1", title: "a", stage: "merge", status: "working", owned: [] } as Task);
  expect(store.patchPrChecks("T1", (c) => { c.sha = "a"; c.counts = { passed: 0, failed: 0, total: 2 }; })).toBe(true);
  const older = (await store.load("T1"))!;
  expect(older.prChecks).toEqual({ passed: 0, failed: 0, total: 2 });

  store.patchPrChecks("T1", (c) => { c.counts = { passed: 2, failed: 0, total: 2 }; });
  await store.save(older);
  // As a restart reads it.
  expect((await new TaskStore(repo).load("T1"))!.prChecks).toEqual({ passed: 2, failed: 0, total: 2 });

  const last = (await store.load("T1"))!;
  expect(store.patchPrChecks("T1", (c) => { c.counts = undefined; })).toBe(true);
  // What the task shows hasn't changed.
  expect(store.patchPrChecks("T1", (c) => { c.sha = "b"; })).toBe(false);
  await store.save(last);
  expect((await store.load("T1"))!.prChecks).toBeUndefined();
  expect(store.current("T1")!.prChecks).toBeUndefined();
  await rm(repo, { recursive: true, force: true });
});

test("a change is applied to the task on disk, so tokens kept meanwhile stay", async () => {
  const repo = await mkdtemp(join(tmpdir(), "orbit-store-"));
  const store = new TaskStore(repo);
  const tokens = (input: number) => ({ build: { input, output: 0, cacheRead: 0, cacheWrite: 0 } });
  const task: Task = { id: "T1", title: "a", stage: "build", status: "working", owned: [], tokens: tokens(1) };
  await store.save(task);
  const copy = (await store.load("T1"))!;
  const saving = store.change("T1", () => ({ note: "x" }), copy);
  store.keepTokens({ ...task, tokens: tokens(9) });
  await saving;
  expect(await store.load("T1")).toMatchObject({ note: "x", tokens: tokens(9) });
  // Undefined changes nothing, and nor does a change to a task that isn't there.
  expect(await store.change("T1", () => undefined, copy)).toBeUndefined();
  expect(await store.change("T2", () => ({ note: "x" }))).toBeUndefined();
  expect(await store.load("T2")).toBeUndefined();
  await rm(repo, { recursive: true, force: true });
});
