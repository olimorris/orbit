import { expect, setDefaultTimeout, test } from "bun:test";
import { $ } from "bun";
import { mkdtempSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { startRuntime } from "../src/runtime.ts";
import type { StartAgent } from "../src/tasks/engine.ts";
import { TaskStore } from "../src/tasks/store.ts";

setDefaultTimeout(30_000);

const cli = join(import.meta.dir, "../src/cli.ts");

/** A repo whose run has counted 18.2M of a 10M budget: 18M by a task and 200k by the orchestrator. */
async function spentRepo() {
  const repo = mkdtempSync(join(tmpdir(), "ratchet-budget-"));
  await $`git init -q -b main && git config user.email t@t && git config user.name t && echo hi > README.md && git add . && git commit -qm init`.cwd(repo).quiet();
  await Bun.write(join(repo, ".ratchet/config.json"), JSON.stringify({ budget: { run: 10_000_000 } }));
  const store = new TaskStore(repo);
  await store.save({ id: "T1", title: "Old", stage: "merge", status: "done", owned: ["a"], tokens: { implement: { input: 18_000_000, output: 0, cacheRead: 5 } } });
  store.addOrchestratorTokens({ input: 200_000, output: 0, cacheRead: 7 });
  return { repo, store };
}

const read = (repo: string, f: string) => readFileSync(join(repo, ".ratchet/state", f), "utf8");

test("ratchet budget reset saves the lifetime total, prints before and after, and keeps history", async () => {
  const { repo, store } = await spentRepo();
  const history = () => [read(repo, "tasks/T1/task.json"), read(repo, "orchestrator.json")];
  const kept = history();
  const summary = await $`bun ${cli} summary`.cwd(repo).text();
  const r = await $`bun ${cli} budget reset < /dev/null`.cwd(repo).quiet().nothrow();
  expect(r.exitCode).toBe(0);
  expect(r.stdout.toString()).toBe("Run budget reset: counted 18.2M -> 0 (budget.run 10.0M).\n");
  expect(JSON.parse(read(repo, "budget.json"))).toEqual({ baseline: 18_200_000 });
  expect(history()).toEqual(kept);
  expect(await $`bun ${cli} summary`.cwd(repo).text()).toBe(summary);
  // A second reset counts from the first, and still saves the lifetime total.
  store.addOrchestratorTokens({ input: 3000, output: 0, cacheRead: 0 });
  expect(await $`bun ${cli} budget reset`.cwd(repo).text()).toContain("counted 3k -> 0");
  expect(store.baseline()).toBe(18_203_000);
});

test("ratchet budget with anything but reset changes nothing", async () => {
  const { repo, store } = await spentRepo();
  const r = await $`bun ${cli} budget`.cwd(repo).quiet().nothrow();
  expect(r.exitCode).toBe(1);
  expect(r.stderr.toString()).toContain("ratchet budget reset");
  expect(store.baseline()).toBe(0);
});

test("a running Ratchet starts the queued task after ratchet budget reset", async () => {
  const { repo, store } = await spentRepo();
  await store.save({ id: "T2", title: "Next", stage: "build", status: "queued", owned: ["b"] });
  await store.write("T2", "spec.md", "# Next");
  let started = 0;
  const idle = { async cancel() {}, close() {} };
  const start: StartAgent = async () => { started++; return { ...idle, prompt: () => new Promise<void>(() => {}) }; };
  const orchestrator: StartAgent = async () => ({ ...idle, async prompt() {} });
  const r = await startRuntime({ cwd: repo, demo: false, agents: { start, orchestrator } });
  try {
    await r.engine.pump();
    expect(started).toBe(0);
    expect((await store.load("T2"))?.note).toContain("budget");
    await $`bun ${cli} budget reset`.cwd(repo).quiet();
    for (let i = 0; i < 100 && !started; i++) await Bun.sleep(100);
    expect(started).toBeGreaterThan(0);
  } finally { r.stop(); }
});
