import { expect, test } from "bun:test";
import { mkdir, mkdtemp } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { TaskStore } from "../src/tasks/store.ts";

test("the orchestrator's tokens add up on disk, and a missing or unreadable file counts as zero", async () => {
  const repo = await mkdtemp(join(tmpdir(), "ratchet-"));
  const store = new TaskStore(repo);
  expect(await store.orchestratorTokens()).toEqual({ input: 0, output: 0, cacheRead: 0, cacheWrite: 0 });
  await Promise.all([store.addOrchestratorTokens({ input: 1, output: 2, cacheRead: 3, cacheWrite: 4 }), store.addOrchestratorTokens({ input: 10, output: 20, cacheRead: 30, cacheWrite: 40 })]);
  const want = { input: 11, output: 22, cacheRead: 33, cacheWrite: 44 };
  expect(await new TaskStore(repo).orchestratorTokens()).toEqual(want);
  expect(await Bun.file(join(repo, ".ratchet/state/orchestrator.json")).json()).toEqual(want);
  await Bun.write(join(repo, ".ratchet/state/orchestrator.json"), "{nope");
  expect(await store.orchestratorTokens()).toEqual({ input: 0, output: 0, cacheRead: 0, cacheWrite: 0 });
  await mkdir(join(repo, ".ratchet/state"), { recursive: true });
});
