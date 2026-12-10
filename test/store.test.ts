import { expect, test } from "bun:test";
import { mkdir, mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { TaskStore } from "../src/tasks/store.ts";

test("the orchestrator's tokens add up on disk, and a missing or unreadable file counts as zero", async () => {
  const repo = await mkdtemp(join(tmpdir(), "ratchet-"));
  const store = new TaskStore(repo);
  expect(await store.orchestratorTokens()).toEqual({ input: 0, output: 0, cacheRead: 0, cacheWrite: 0 });
  store.addOrchestratorTokens({ input: 1, output: 2, cacheRead: 3, cacheWrite: 4 }); store.addOrchestratorTokens({ input: 10, output: 20, cacheRead: 30, cacheWrite: 40 });
  const want = { input: 11, output: 22, cacheRead: 33, cacheWrite: 44 };
  expect(await new TaskStore(repo).orchestratorTokens()).toEqual(want);
  expect(await Bun.file(join(repo, ".ratchet/state/orchestrator.json")).json()).toEqual(want);
  await Bun.write(join(repo, ".ratchet/state/orchestrator.json"), "{nope");
  expect(await store.orchestratorTokens()).toEqual({ input: 0, output: 0, cacheRead: 0, cacheWrite: 0 });
  await mkdir(join(repo, ".ratchet/state"), { recursive: true });
});

// The TUI asks for the run's tokens every 2 seconds. Only a task.json that changed is read again, and every change counts.
test("lifetimeTokens follows each save, a new task and a removed one", async () => {
  const repo = await mkdtemp(join(tmpdir(), "ratchet-store-"));
  const store = new TaskStore(repo);
  const tokens = (input: number) => ({ implement: { input, output: 0, cacheRead: 0, cacheWrite: 0 } });
  const base = { title: "a", stage: "build" as const, status: "working" as const, owned: [] };
  await store.save({ id: "T1", ...base, tokens: tokens(100) });
  expect(await store.lifetimeTokens()).toBe(100);
  await store.save({ id: "T1", ...base, tokens: tokens(250) });
  await store.save({ id: "T2", ...base, tokens: tokens(5) });
  expect(await store.lifetimeTokens()).toBe(255);
  await rm(join(repo, ".ratchet/state/tasks/T2"), { recursive: true });
  expect(await store.lifetimeTokens()).toBe(250);
});
