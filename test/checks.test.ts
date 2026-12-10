import { afterEach, expect, test } from "bun:test";
import { $ } from "bun";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Checks, Slots, worktreeTree } from "../src/tasks/checks.ts";

const dirs: string[] = [];
async function repo() {
  const dir = await mkdtemp(join(tmpdir(), "ratchet-checks-"));
  dirs.push(dir);
  await $`git init -q -b main && git config user.email t@t && git config user.name t && echo hi > a.txt && git add . && git commit -qm init`.cwd(dir).quiet();
  return dir;
}
afterEach(async () => { for (const d of dirs.splice(0)) await rm(d, { recursive: true, force: true }); });

test("slots let only so many through, and each is given back once", async () => {
  const slots = new Slots(1);
  const first = await slots.take();
  let second = false;
  const next = slots.take().then((free) => { second = true; return free; });
  await Bun.sleep(20);
  expect(second).toBe(false);
  first();
  first();
  const free = await next;
  expect(second).toBe(true);
  // Giving the first back twice didn't open a second place.
  let third = false;
  void slots.take().then(() => { third = true; });
  await Bun.sleep(20);
  expect(third).toBe(false);
  free();
  await Bun.sleep(0);
  expect(third).toBe(true);
});

// Two tasks' checks with one slot never overlap: each writes its start and end, and they don't interleave.
test("with concurrency 1, checks from different tasks run one after another", async () => {
  const dir = await repo();
  const checks = new Checks({ concurrency: 1 });
  const cmd = (n: string) => `echo start-${n} >> log; sleep 0.2; echo end-${n} >> log`;
  await Promise.all([checks.run(dir, [cmd("a")], "T1"), checks.run(dir, [cmd("b")], "T2")]);
  const [s1, e1, s2, e2] = (await readFile(join(dir, "log"), "utf8")).trim().split("\n");
  expect([e1, s2, e2]).toEqual([s1!.replace("start", "end"), s1 === "start-a" ? "start-b" : "start-a", (s1 === "start-a" ? "start-b" : "start-a").replace("start", "end")]);
});

test("a check runs at a lower priority", async () => {
  const dir = await repo();
  const [r] = await new Checks().run(dir, ["ps -o nice= -p $$"]);
  expect(Number(r!.output.trim())).toBeGreaterThanOrEqual(10);
});

test("the worktree's tree follows its files, tracked or not, and leaves its index alone", async () => {
  const dir = await repo();
  const clean = await worktreeTree(dir);
  expect(clean).toMatch(/^[0-9a-f]{40}$/);
  await writeFile(join(dir, "new.txt"), "x");
  const added = await worktreeTree(dir);
  expect(added).not.toBe(clean);
  expect((await $`git status --porcelain`.cwd(dir).text()).trim()).toBe("?? new.txt");
  await rm(join(dir, "new.txt"));
  expect(await worktreeTree(dir)).toBe(clean);
});

test("a worker's passing run is reused at hand-in only when nothing changed since", async () => {
  const dir = await repo();
  const checks = new Checks();
  expect(await checks.forWorker("T1", dir, ["true"])).toContain("All 1 checks passed");
  expect(await checks.stillPassing("T1", dir, ["true"])).toBe(true);
  // Asking uses it up.
  expect(await checks.stillPassing("T1", dir, ["true"])).toBe(false);
  await checks.forWorker("T1", dir, ["true"]);
  await writeFile(join(dir, "a.txt"), "changed");
  expect(await checks.stillPassing("T1", dir, ["true"])).toBe(false);
  // Other commands than the ones that passed aren't covered.
  await checks.forWorker("T1", dir, ["true"]);
  expect(await checks.stillPassing("T1", dir, ["true", "false"])).toBe(false);
});

test("a failing run says which checks failed, with their output, and isn't reused", async () => {
  const dir = await repo();
  const checks = new Checks();
  const out = await checks.forWorker("T1", dir, ["true", "echo broken >&2; exit 1"]);
  expect(out).toContain("1 of 2 checks failed");
  expect(out).toContain("broken");
  expect(await checks.stillPassing("T1", dir, ["true", "echo broken >&2; exit 1"])).toBe(false);
});

test("a run that takes longer than a tool call says it's still running, and the next call waits on the same run", async () => {
  const dir = await repo();
  const checks = new Checks({ waitMs: 50 });
  const cmd = "echo ran >> runs; sleep 0.3";
  expect(await checks.forWorker("T1", dir, [cmd])).toContain("still running");
  expect(await checks.forWorker("T1", dir, [cmd])).toContain("still running");
  await Bun.sleep(400);
  // The second call waited on the first run rather than starting its own.
  expect((await readFile(join(dir, "runs"), "utf8")).trim().split("\n")).toEqual(["ran"]);
  // The run wrote a file into the worktree, so it didn't check what's there now, and the hand-in runs the checks again.
  expect(await checks.stillPassing("T1", dir, [cmd])).toBe(false);
});

test("with no checks set there's nothing to run", async () => {
  expect(await new Checks().forWorker("T1", "/nowhere", [])).toContain("nothing to run");
});
