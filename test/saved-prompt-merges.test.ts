// Running a saved prompt after a number of merged PRs (ADR 0089), with GitHub's answers faked.
import { afterEach, beforeEach, expect, spyOn, test, type Mock } from "bun:test";
import { existsSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { SessionOptions } from "../src/acp/session.ts";
import { runPrune } from "../src/commands/prune.ts";
import { serve } from "../src/commands/serve.ts";
import { halt, lift } from "../src/halt/state.ts";
import { ghForge, type MergedPull } from "../src/merge/forge.ts";
import { startRuntime, type Runtime } from "../src/runtime.ts";
import { lastRunOf, readSavedPrompt } from "../src/tasks/saved-prompts.ts";
import { TaskStore, type Task } from "../src/tasks/store.ts";
import { agent, orchestratorSession, supervisor, until } from "./fixtures/orchestrator.ts";
import { callTool } from "./fixtures/stage.ts";
import { initWithOrigin } from "./repo.ts";
import { tempDir } from "./temp.ts";

/** What GitHub says has merged into main. Undefined when it can't be read. */
let onGitHub: MergedPull[] | undefined;
let reads: Mock<NonNullable<typeof ghForge.mergedPulls>>;
const running: { stop(): unknown }[] = [];
beforeEach(() => {
  onGitHub = [];
  reads = spyOn(ghForge, "mergedPulls").mockImplementation(async () => onGitHub && [...onGitHub]);
});
afterEach(async () => {
  for (const r of running.splice(0)) await r.stop();
  reads.mockRestore();
});

async function repo(autonomy = "balanced") {
  const dir = tempDir("orbit-spm-");
  await initWithOrigin(dir, tempDir("orbit-remote-"));
  const config = join(dir, ".orbit/config.json");
  await Bun.write(config, JSON.stringify({ autonomy }));
  return dir;
}

/** Waits for the look that the restore starts, since a test's own look is skipped while another is under way. */
const startLookEnds = ({ engine }: Runtime) =>
  until(() => !(engine.mergedPrTrigger as unknown as { looking: boolean }).looking);

/** Orbit on a fake supervisor. Its orchestrator's turns run until the test ends them, and its stage agents never finish. */
async function open(dir: string, sup = supervisor([], [], { id: "acp-1" })) {
  const r = await startRuntime({
    cwd: dir,
    demo: false,
    home: dir,
    supervisor: sup.client,
    agents: { start: async () => agent().session },
  });
  running.push(r);
  await r.ready;
  await r.restored;
  const look = () => r.engine.mergedPrTrigger.look();
  await startLookEnds(r);
  return {
    dir,
    r,
    sup,
    look,
    tool: (name: string, args: object = {}) => callTool(sup.starts.at(-1)!, name, args),
    runs: () => sup.prompts.filter((p) => p.includes(`saved prompt "weak-tests" is running`)).length,
    notices: () => r.model.state.items.flatMap((i) => (i.kind === "notice" ? [i.text] : [])),
    /** Ends the orchestrator's turn in hand. */
    async endTurn() {
      sup.end();
      await r.idle();
    },
  };
}
type Open = Awaited<ReturnType<typeof open>>;

const file = (dir: string, name: string) => join(dir, ".orbit/state/saved-prompts", name);
const COUNT = "weak-tests.merged-prs.json";
const save = { action: "save", name: "weak-tests", prompt: "Fix weak tests." };
const newTask = { title: "Fix a", brief: "Fix it", owned: ["a.ts"], summary: "Fixes a", savedPrompt: "weak-tests" };

/** Proposes a change and answers its question. Returns the question. */
async function propose(o: Open, args: object, answer = "yes") {
  const asked = await o.tool("propose_saved_prompt", { ...save, ...args });
  expect(asked).toMatchObject({ isError: false });
  const question = o.r.model.state.plan!.text;
  const before = o.sup.prompts.length;
  void o.r.say(answer, undefined, true);
  await until(() => o.sup.prompts.length > before);
  await o.endTurn();
  return question;
}
const pause = (o: Open, action: "pause" | "unpause") => propose(o, { action, prompt: undefined });

/** Merges PRs into main on GitHub, a moment from now so they come after whatever the test just did. */
async function merge(...numbers: number[]) {
  await Bun.sleep(3);
  for (const number of numbers) onGitHub!.push({ number, mergedAt: Date.now(), head: `feature-${number}`, labels: [] });
  await Bun.sleep(3);
}
const listed = async (o: Open) => (await o.tool("list_saved_prompts")).text.split("\n")[0]!;
const left = (n: number, every = 2) =>
  `weak-tests: not paused, skills: none, runs after every ${every} merged PRs: ${n} left until the next run`;
const change = (dir: string, id: string, fields: Partial<Task>) => new TaskStore(dir).change(id, () => fields);

for (const autonomy of ["hands-on", "balanced", "hands-off"])
  test(`at ${autonomy} the question shows the number, and only a yes saves it`, async () => {
    const o = await open(await repo(autonomy));
    const question = await propose(o, { runEveryMergedPrs: 20 }, "b");
    expect(question).toContain("Fix weak tests.");
    expect(question).toContain("after every 20 merged PRs into the main branch");
    expect(existsSync(file(o.dir, "weak-tests.md"))).toBe(false);
    expect(existsSync(file(o.dir, COUNT))).toBe(false);

    await propose(o, { runEveryMergedPrs: 20 });
    expect(readFileSync(file(o.dir, "weak-tests.md"), "utf8")).toContain("\nrunEveryMergedPrs: 20\n");
    expect(o.sup.prompts.at(-1)).toContain("Orbit also runs it by itself after every 20 merged PRs.");
    expect(await listed(o)).toBe(left(20, 20));
  });

test("a number that isn't a whole one of 1 or more is refused, and 0 takes the trigger off", async () => {
  const o = await open(await repo());
  for (const runEveryMergedPrs of [-1, 1.5, "20", null])
    expect(await o.tool("propose_saved_prompt", { ...save, runEveryMergedPrs })).toMatchObject({
      isError: true,
      text: expect.stringContaining("whole number of 1 or more"),
    });
  expect(o.r.model.state.plan).toBeUndefined();
  await propose(o, { runEveryMergedPrs: 1 });
  expect(await propose(o, { runEveryMergedPrs: 0 })).toContain("no longer runs by itself");
  expect(readSavedPrompt(o.dir, "weak-tests")!.runEveryMergedPrs).toBeUndefined();
  expect(existsSync(file(o.dir, COUNT))).toBe(false);
  reads.mockClear();
  await o.look();
  expect(reads).not.toHaveBeenCalled();
});

test("it runs at the number, counting only PRs merged since the save that aren't releases, and then counts from none", async () => {
  const o = await open(await repo());
  await merge(1, 2, 3);
  await propose(o, { runEveryMergedPrs: 2 });
  await merge(4);
  const release = { mergedAt: Date.now(), labels: [] };
  onGitHub!.push({ ...release, number: 5, head: "release-please--branches--main" });
  onGitHub!.push({ ...release, number: 6, head: "x", labels: ["bug", "autorelease: pending"] });
  await o.look();
  expect(reads.mock.calls.at(-1)!.slice(0, 2)).toEqual([o.dir, "main"]);
  expect(await listed(o)).toBe(left(1));
  expect(o.runs()).toBe(0);

  // Three over the number, as after Orbit was closed for a while: one run, and none carry over.
  await merge(7, 8, 9, 10);
  await o.look();
  await until(() => o.runs() === 1);
  expect(o.notices()).toContain(
    'Orbit is running the saved prompt "weak-tests" by itself: 5 PRs have merged into main.',
  );
  expect(await listed(o)).toBe(left(2));
  await o.endTurn();
  await o.look();
  expect(o.runs()).toBe(1);
  await merge(11);
  await o.look();
  expect(await listed(o)).toBe(left(1));
  await merge(12);
  await o.look();
  await until(() => o.runs() === 2);
});

test("changing the text keeps the count, and a new number or /run starts it again", async () => {
  const o = await open(await repo());
  await propose(o, { runEveryMergedPrs: 3 });
  await merge(1);
  await o.look();
  expect(await propose(o, { prompt: "Fix them all." })).toContain("after every 3 merged PRs");
  expect(await listed(o)).toBe(left(2, 3));
  await propose(o, { runEveryMergedPrs: 2 });
  await o.look();
  expect(await listed(o)).toBe(left(2));
  await merge(2);
  await o.look();
  expect(await listed(o)).toBe(left(1));
  void o.r.say("/run weak-tests");
  await until(() => o.runs() === 1);
  expect(await listed(o)).toBe(left(2));
  await o.endTurn();
  await merge(3);
  await o.look();
  expect(o.runs()).toBe(1);
  expect(await listed(o)).toBe(left(1));
});

test("a prompt can have a set time as well: each keeps the other, and a run at the time restarts the count", async () => {
  const o = await open(await repo());
  await propose(o, { runEveryMergedPrs: 2 });
  await o.tool("propose_saved_prompt_time", { name: "weak-tests", days: ["monday"], time: "09:00" });
  void o.r.say("yes", undefined, true);
  await until(() => readSavedPrompt(o.dir, "weak-tests")!.otherFields.runAt);
  await until(() => o.sup.prompts.length === 2);
  await o.endTurn();
  await propose(o, { prompt: "Fix them all." });
  expect(readSavedPrompt(o.dir, "weak-tests")).toMatchObject({
    runEveryMergedPrs: 2,
    otherFields: { runAt: { days: ["monday"], time: "09:00" } },
  });
  await merge(1);
  await o.look();
  expect(await listed(o)).toBe(left(1));
  expect((await o.tool("list_saved_prompts")).text).toContain("runs next on Monday");

  // A week's last use makes the time due at the next start.
  const path = file(o.dir, "weak-tests.md");
  writeFileSync(path, readFileSync(path, "utf8").replace(/usedUntil: .*/, "usedUntil: 2026-12-01T00:00:00.000Z"));
  o.r.stop();
  const next = await open(o.dir);
  await until(() => next.runs() === 1);
  expect(await listed(next)).toBe(left(2));
});

test("PRs of the prompt's own tasks never count, a copy's and a pruned task's included, and another prompt's do", async () => {
  const o = await open(await repo());
  await propose(o, { name: "docs", prompt: "Fix the docs." });
  await propose(o, { runEveryMergedPrs: 2 });
  for (const name of ["weak-tests", "docs"]) {
    void o.r.say(`/run ${name}`);
    await until(() => o.sup.prompts.at(-1)!.includes(`"${name}" is running`));
    await o.tool("create_task", { ...newTask, savedPrompt: name });
    await o.endTurn();
  }
  await o.tool("recreate_task", { id: "T1", reason: "a fresh start" });
  const pr = (n: number) => `https://github.com/o/r/pull/${n}`;
  await change(o.dir, "T1", { pr: pr(1) });
  await change(o.dir, "T2", { pr: pr(2), status: "done" });
  await change(o.dir, "T3", { pr: pr(3), status: "done" });
  await runPrune(o.dir, {
    tasks: [
      { id: "T1", title: "" },
      { id: "T3", title: "" },
    ],
    worktrees: [],
    branches: [],
  });
  await merge(1, 2, 3);
  await o.look();
  // Only T2's counts.
  expect(await listed(o)).toStartWith("docs:");
  expect((await o.tool("list_saved_prompts")).text).toContain(left(1));
  expect(o.runs()).toBe(1);
});

test("a due run waits while the prompt is paused or its last run is open, then goes once", async () => {
  const o = await open(await repo());
  await propose(o, { runEveryMergedPrs: 1 });
  await merge(1);
  await o.look();
  await until(() => o.runs() === 1);
  await o.tool("create_task", newTask);
  await o.endTurn();
  await merge(2);
  const aboutPrompt = () => o.notices().filter((text) => text.includes("weak-tests"));
  const before = aboutPrompt();
  await o.look();
  await o.look();
  // It asks again each minute, so it says nothing in the chat.
  expect(aboutPrompt()).toEqual(before);
  expect(o.runs()).toBe(1);
  expect(await listed(o)).toContain("0 left, so it runs once its last run is over");

  await change(o.dir, "T1", { status: "done" });
  await pause(o, "pause");
  await merge(3);
  await o.look();
  expect(o.runs()).toBe(1);
  expect(await listed(o)).toContain("0 left, so it runs once it's unpaused");
  await pause(o, "unpause");
  await o.look();
  await until(() => o.runs() === 2);
  await o.endTurn();
  await o.look();
  expect(o.runs()).toBe(2);
});

test("when GitHub can't be read, nothing is saved or run, and the next look counts again", async () => {
  const o = await open(await repo());
  await propose(o, { runEveryMergedPrs: 2 });
  await merge(1);
  await o.look();
  const saved = readFileSync(file(o.dir, COUNT), "utf8");
  const known = onGitHub!;
  onGitHub = undefined;
  await o.look();
  reads.mockRejectedValueOnce(new Error("no network"));
  await o.look();
  expect(readFileSync(file(o.dir, COUNT), "utf8")).toBe(saved);
  expect(o.runs()).toBe(0);
  onGitHub = known;
  await merge(2);
  await o.look();
  await until(() => o.runs() === 1);
});

test("nothing is read or run while Orbit is halted or about to restart, or when that begins during the read", async () => {
  const o = await open(await repo());
  await propose(o, { runEveryMergedPrs: 1 });
  await merge(1);
  const { reload, mergedPrTrigger } = o.r.engine;
  let isHalted = false;
  reads.mockImplementationOnce(async () => {
    isHalted = true;
    return onGitHub;
  });
  await mergedPrTrigger.look(() => !isHalted);
  expect(o.runs()).toBe(0);
  reads.mockClear();
  await mergedPrTrigger.look(() => false);
  void reload.drain();
  await o.look();
  expect(reads).not.toHaveBeenCalled();
  expect(lastRunOf(o.dir, "weak-tests")).toBeUndefined();
  reload.resume();
  await o.look();
  await until(() => o.runs() === 1);
});

test("the timer's own look does nothing while Orbit is halted", async () => {
  const dir = await repo();
  const first = await open(dir);
  await propose(first, { runEveryMergedPrs: 1 });
  first.r.stop();
  await merge(1);
  halt(dir);
  reads.mockClear();
  await open(dir);
  expect(reads).not.toHaveBeenCalled();
  lift(dir);
});

for (const how of ["reload", "restart"] as const) {
  const stop = async (o: Open) => {
    if (how === "reload") await o.r.reload();
    o.r.stop({ restarts: how === "restart" });
  };
  const next = (dir: string) => {
    const kept = how === "reload" ? [{ ...orchestratorSession, session: "new" }] : [];
    return open(dir, supervisor(kept, [], { id: "acp-1" }));
  };

  test(`PRs merged across a ${how} count, and a number reached before it with no run started runs once`, async () => {
    const dir = await repo();
    const first = await open(dir);
    await propose(first, { runEveryMergedPrs: 2 });
    await merge(1);
    await first.look();
    // The number is reached and saved, and Orbit stops before the run starts.
    first.r.engine.startSavedPrompt = () => false;
    await merge(2);
    await first.look();
    await stop(first);

    const second = await next(dir);
    await second.look();
    await until(() => second.runs() === 1);
    await second.endTurn();
    await stop(second);
    const third = await next(dir);
    await third.look();
    expect(third.runs()).toBe(0);
  });

  test(`a run recorded just before a ${how} isn't started again for the same PRs, even with this clock behind GitHub's`, async () => {
    const dir = await repo();
    const first = await open(dir);
    await propose(first, { runEveryMergedPrs: 1 });
    onGitHub!.push({ number: 1, mergedAt: Date.now() + 60_000, head: "a", labels: [] });
    await first.look();
    await until(() => first.runs() === 1);
    await first.endTurn();
    await stop(first);

    const second = await next(dir);
    await second.look();
    await second.look();
    expect(second.runs()).toBe(0);
  });
}

test("a trigger written into the file by hand counts from the first look, and deleting the prompt removes what it kept", async () => {
  const o = await open(await repo());
  await propose(o, {});
  await merge(1);
  const path = file(o.dir, "weak-tests.md");
  writeFileSync(path, readFileSync(path, "utf8").replace("paused: false", "paused: false\nrunEveryMergedPrs: 1"));
  await o.look();
  expect(o.runs()).toBe(0);
  await merge(2);
  await o.look();
  await until(() => o.runs() === 1);
  await o.endTurn();
  await propose(o, { action: "delete", prompt: undefined });
  expect(readdirSync(file(o.dir, "."))).toEqual([]);
});

test("a run record that can't be read starts nothing", async () => {
  const o = await open(await repo());
  await propose(o, { runEveryMergedPrs: 1 });
  await merge(1);
  const record = file(o.dir, "weak-tests.last-run.json");
  writeFileSync(record, "{");
  await o.look();
  expect(o.runs()).toBe(0);
  expect(await listed(o)).toContain("how many are left can't be read");
  rmSync(record);
  await o.look();
  await until(() => o.runs() === 1);
});

test("it runs under orbit serve, with no TUI", async () => {
  const dir = await repo();
  const first = await open(dir);
  await propose(first, { runEveryMergedPrs: 2 });
  first.r.stop();
  // Merged while Orbit was closed.
  await merge(1, 2, 3);

  const prompts: string[] = [];
  const orchestrator = async (o: SessionOptions) => ({
    async prompt(text: string) {
      prompts.push(text);
      o.onEvent({ kind: "text", text: "Nothing to do." });
    },
    async cancel() {},
    close() {},
  });
  const s = await serve(dir, { agents: { orchestrator } });
  running.push(s);
  await s.runtime.ready;
  await s.runtime.restored;
  await startLookEnds(s.runtime);
  await s.runtime.engine.mergedPrTrigger.look();
  await until(() => prompts.length);
  await s.runtime.idle();
  await s.runtime.engine.mergedPrTrigger.look();
  expect(prompts).toEqual([expect.stringContaining("Fix weak tests.")]);
});
