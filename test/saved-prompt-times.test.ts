// A saved prompt's set time (ADR 0088): setting it on the user's yes, and Orbit's code starting the run when it comes.
import { afterEach, expect, test } from "bun:test";
import { $ } from "bun";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { SessionOptions } from "../src/acp/session.ts";
import { serve } from "../src/commands/serve.ts";
import { startRuntime } from "../src/runtime.ts";
import { nextRunAfter, setTimeText, WEEK } from "../src/tasks/saved-prompt-times.ts";
import { pendingSavedPrompt, readSavedPrompt } from "../src/tasks/saved-prompts.ts";
import { TaskStore } from "../src/tasks/store.ts";
import { orchestratorSession, supervisor, until } from "./fixtures/orchestrator.ts";
import { skipOriginCheck } from "./fixtures/origin.ts";
import { callTool } from "./fixtures/stage.ts";
import { tempDir } from "./temp.ts";

skipOriginCheck();

const running: { stop(): unknown }[] = [];
const machineZone = process.env.TZ;
afterEach(async () => {
  for (const r of running.splice(0)) await r.stop();
  if (machineZone === undefined) delete process.env.TZ;
  else process.env.TZ = machineZone;
});

const PROMPT = "Run worthwhile-tests over the test suite.";
const HOUR = 3_600_000;
const DAY = 24 * HOUR;
/** Friday 1 January 2027, 8:00am here. */
const FRIDAY_8AM = new Date(2027, 0, 1, 8).getTime();
const TICK_MS = 5;
/** Long enough for several ticks, to see that nothing more starts. */
const severalTicks = () => Bun.sleep(TICK_MS * 8);

async function repo() {
  const dir = tempDir("orbit-spt-");
  await $`git init -q -b main && git config user.email t@t && git config user.name t && git commit -q --allow-empty -m init`.cwd(
    dir,
  );
  mkdirSync(join(dir, ".orbit/state/saved-prompts"), { recursive: true });
  writeFileSync(join(dir, ".orbit/config.json"), "{}");
  return dir;
}

const promptFile = (dir: string) => join(dir, ".orbit/state/saved-prompts/weak-tests.md");
/** Saves weak-tests. runAt: its set time, used until `usedUntil`. */
function savePrompt(dir: string, runAt?: object, usedUntil = FRIDAY_8AM, paused = false) {
  const time = runAt ? { ...runAt, usedUntil: new Date(usedUntil).toISOString() } : undefined;
  const field = time ? `runAt: ${JSON.stringify(time)}\n` : "";
  writeFileSync(promptFile(dir), `---\nname: weak-tests\nskills: []\npaused: ${paused}\n${field}---\n\n${PROMPT}\n`);
}
const runAtOf = (dir: string) => readSavedPrompt(dir, "weak-tests")!.otherFields.runAt;
const daily = { days: WEEK, time: "09:00" };
const onceAt9 = { date: "2027-01-01", time: "09:00" };

/** Orbit on a fake supervisor and a clock the test moves. */
async function open(dir: string, clock = { now: FRIDAY_8AM }, sup = supervisor([], [], { id: "acp-1" })) {
  const r = await startRuntime({
    cwd: dir,
    demo: false,
    home: dir,
    supervisor: sup.client,
    savedPromptClock: { now: () => clock.now, tickMs: TICK_MS },
  });
  running.push(r);
  await r.ready;
  await r.restored;
  return {
    r,
    sup,
    clock,
    tool: (name: string, args: object = {}) => callTool(sup.starts.at(-1)!, name, args),
    notices: () => r.model.state.items.flatMap((i) => (i.kind === "notice" ? [i.text] : [])),
    yours: () => r.model.state.items.flatMap((i) => (i.kind === "you" ? [i.text] : [])),
    runs: () => sup.prompts.filter((p) => p.includes(PROMPT)).length,
    async endTurn() {
      sup.end();
      await r.idle();
    },
  };
}
type Open = Awaited<ReturnType<typeof open>>;

/** Answers the open question, and ends the turn that tells the orchestrator. */
async function answer(o: Open, text: string) {
  const nth = o.sup.prompts.length + 1;
  const said = o.r.say(text, undefined, true);
  await until(() => o.sup.prompts.length === nth);
  await o.endTurn();
  await said;
  return o.sup.prompts.at(-1)!;
}

// Times and words

test("a 9am time stays at 9am on both sides of a clock change", () => {
  process.env.TZ = "Europe/London";
  // The clocks go forward on 28 March 2027 and back on 31 October.
  for (const [from, hoursApart] of [
    ["2027-03-27T09:00:00Z", 23],
    ["2027-10-30T08:00:00Z", 25],
  ] as const) {
    const before = Date.parse(from);
    const next = nextRunAfter(daily, before)!;
    expect((next - before) / HOUR).toBe(hoursApart);
    expect(new Date(next).getHours()).toBe(9);
  }
});

test("the next time is the first one after now, a week on when today's has gone", () => {
  const fridays = { days: ["friday"], time: "09:00" };
  expect(nextRunAfter(fridays, FRIDAY_8AM)).toBe(FRIDAY_8AM + HOUR);
  expect(nextRunAfter(fridays, FRIDAY_8AM + HOUR)).toBe(new Date(2027, 0, 8, 9).getTime());
  expect(nextRunAfter({ days: ["monday", "sunday"], time: "00:00" }, FRIDAY_8AM)).toBe(new Date(2027, 0, 3).getTime());
  expect(nextRunAfter(onceAt9, FRIDAY_8AM + HOUR)).toBeUndefined();
});

test("a time reads in plain words", () => {
  expect(setTimeText({ days: ["monday"], time: "09:00" })).toBe("every Monday at 9:00am");
  expect(setTimeText({ days: ["monday", "wednesday", "friday"], time: "14:30" })).toBe(
    "every Monday, Wednesday and Friday at 2:30pm",
  );
  expect(setTimeText({ days: WEEK, time: "00:05" })).toBe("every day at 12:05am");
  expect(setTimeText({ date: "2027-01-02", time: "12:00" })).toBe("once, on Saturday 2 January 2027 at 12:00pm");
});

// Setting one. The tool and the answer go by the real clock, so these dates are far ahead.

const mondays = { name: "weak-tests", days: ["monday"], time: "09:00" };
const farAhead = { name: "weak-tests", date: "2099-01-31", time: "14:00" };

for (const [args, words] of [
  [mondays, "every Monday at 9:00am"],
  [farAhead, "once, on Saturday 31 January 2099 at 2:00pm"],
] as const)
  test(`a yes sets a time ${words}`, async () => {
    const dir = await repo();
    savePrompt(dir);
    const o = await open(dir);
    expect((await o.tool("propose_saved_prompt_time", args)).isError).toBe(false);
    expect(o.r.model.state.plan!.text).toContain(`Run the saved prompt "weak-tests" ${words}?`);
    expect(runAtOf(dir)).toBeUndefined();
    const line = `Orbit set the saved prompt "weak-tests" to run ${words}.`;
    expect(await answer(o, "a")).toContain(line);
    expect(o.notices().join("\n")).toContain(line);
    const { name: _, ...setTime } = args;
    expect(runAtOf(dir)).toEqual({ ...setTime, usedUntil: expect.any(String) });
  });

for (const how of ["b", "something else", "dismissed", "close_question"])
  test(`"${how}" sets no time, and the change no longer waits`, async () => {
    const dir = await repo();
    savePrompt(dir);
    const before = readFileSync(promptFile(dir), "utf8");
    const o = await open(dir);
    await o.tool("propose_saved_prompt_time", mondays);
    if (how === "dismissed") o.r.dismissQuestion();
    else if (how === "close_question") await o.tool("close_question", { reason: "Moved on" });
    else expect(await answer(o, how)).toContain("wasn't a yes to set a time for the saved prompt");
    expect(pendingSavedPrompt(dir)).toBeUndefined();
    expect(readFileSync(promptFile(dir), "utf8")).toBe(before);
  });

test("a time can be changed and removed, each on a yes, and the prompt stays", async () => {
  const dir = await repo();
  savePrompt(dir, daily);
  const o = await open(dir);
  await o.tool("propose_saved_prompt_time", mondays);
  expect(o.r.model.state.plan!.text).toContain("This replaces the time it has: every day at 9:00am.");
  await answer(o, "a");
  expect(runAtOf(dir)).toMatchObject({ days: ["monday"] });
  await o.tool("propose_saved_prompt_time", { name: "weak-tests", remove: true });
  expect(o.r.model.state.plan!.text).toContain('Remove the time from the saved prompt "weak-tests"?');
  expect(runAtOf(dir)).toMatchObject({ days: ["monday"] });
  await answer(o, "a");
  expect(readSavedPrompt(dir, "weak-tests")).toEqual({
    name: "weak-tests",
    prompt: PROMPT,
    skills: [],
    paused: false,
    otherFields: {},
  });
});

test("a time Orbit can't keep is refused before the user is asked", async () => {
  const dir = await repo();
  savePrompt(dir);
  const o = await open(dir);
  const name = "weak-tests";
  for (const [args, why] of [
    [{ ...mondays, name: "other" }, "No saved prompt is called"],
    [{ name, days: ["every 2 hours"], time: "09:00" }, "once, with date and time, or every week"],
    [{ name, time: "09:00" }, "either date or days"],
    [{ ...mondays, date: "2099-01-31" }, "either date or days"],
    [{ name, days: ["first of the month"], time: "09:00" }, "days must be a list"],
    [{ name, days: [], time: "09:00" }, "days must be a list"],
    [{ ...mondays, time: "9am" }, "24-hour time"],
    [{ ...farAhead, date: "2099-02-30" }, "a real date"],
    [{ ...farAhead, date: "2020-01-31" }, "already passed"],
    [{ name, remove: true }, "has no time to remove"],
  ] as const) {
    const said = await o.tool("propose_saved_prompt_time", args);
    expect(said).toMatchObject({ isError: true, text: expect.stringContaining(why) });
  }
  expect(o.r.model.state.plan).toBeUndefined();
});

test("list_saved_prompts and /run say when each prompt runs next", async () => {
  const dir = await repo();
  savePrompt(dir, { days: ["monday"], time: "09:00" });
  writeFileSync(join(dir, ".orbit/state/saved-prompts/docs.md"), "---\nname: docs\n---\n\nRead the docs.\n");
  const o = await open(dir);
  const next = "runs next on Monday 4 January 2027 at 9:00am (every Monday at 9:00am)";
  const listed = (await o.tool("list_saved_prompts")).text;
  expect(listed).toContain(`weak-tests: not paused, skills: none\n  (${next})\n`);
  expect(listed).toContain("docs: not paused, skills: none\n  Read the docs.");
  await o.r.say("/run");
  expect(o.notices().at(-1)).toContain(`Saved prompts: docs, weak-tests (${next}).`);
});

// Starting

test("a one-off time starts one run, and then there's no next one", async () => {
  const dir = await repo();
  savePrompt(dir, onceAt9);
  const o = await open(dir);
  await severalTicks();
  expect(o.runs()).toBe(0);
  o.clock.now += HOUR;
  await until(() => o.runs() === 1);
  expect(o.yours()).toEqual(["/run weak-tests"]);
  const said = o.notices().at(-1)!;
  expect(said).toContain('Orbit started the saved prompt "weak-tests" because of its set time (once, on Friday');
  expect(said).not.toContain("late");
  expect(runAtOf(dir)).toBeUndefined();
  await o.endTurn();
  o.clock.now += 7 * DAY;
  await severalTicks();
  expect(o.runs()).toBe(1);
});

test("a repeating time starts a run each time it comes", async () => {
  const dir = await repo();
  savePrompt(dir, daily);
  const o = await open(dir);
  for (const nth of [1, 2]) {
    o.clock.now = new Date(2027, 0, nth, 9).getTime();
    await until(() => o.runs() === nth);
    await o.endTurn();
    await severalTicks();
    expect(o.runs()).toBe(nth);
  }
});

test("times missed while Orbit was closed start one run, and the next is the next future time", async () => {
  const dir = await repo();
  savePrompt(dir, daily, FRIDAY_8AM - 5 * DAY);
  const o = await open(dir);
  await until(() => o.runs() === 1);
  expect(o.notices().at(-1)).toContain("It's late");
  await o.endTurn();
  await severalTicks();
  expect(o.runs()).toBe(1);
  o.clock.now += HOUR;
  await until(() => o.runs() === 2);
});

test("a run waits behind the orchestrator's turn, and leaves shell output for the user's next message", async () => {
  const dir = await repo();
  savePrompt(dir, onceAt9);
  const o = await open(dir);
  void o.r.say("one");
  await until(() => o.sup.prompts.length === 1);
  o.r.model.shell("ls", "secret.txt", 0);
  o.clock.now += HOUR;
  await until(() => o.r.model.state.queued.length);
  expect(o.r.model.state.queued).toEqual(["/run weak-tests"]);
  o.sup.end();
  await until(() => o.runs() === 1);
  expect(o.sup.prompts[1]).not.toContain("secret.txt");
  await o.endTurn();
  void o.r.say("two");
  await until(() => o.sup.prompts.length === 3);
  expect(o.sup.prompts[2]).toContain("secret.txt");
});

test("a paused prompt, or one whose last run has an open task, doesn't start, and that time is used", async () => {
  const dir = await repo();
  savePrompt(dir, daily, FRIDAY_8AM, true);
  const o = await open(dir);
  o.clock.now += HOUR;
  await until(() => o.notices().some((n) => n.includes("didn't start at its set time")));
  expect(o.notices().at(-1)).toContain("It's paused.");

  savePrompt(dir, daily, o.clock.now);
  void o.r.say("/run weak-tests");
  await until(() => o.runs() === 1);
  await o.tool("create_task", { title: "A", brief: "A", owned: ["a.ts"], summary: "A", savedPrompt: "weak-tests" });
  await o.endTurn();
  o.clock.now += DAY;
  await until(() => o.notices().some((n) => n.includes("T1 from its last run is still open")));
  await new TaskStore(dir).change("T1", () => ({ status: "dropped" }));
  await severalTicks();
  expect(o.runs()).toBe(1);
  o.clock.now += DAY;
  await until(() => o.runs() === 2);
});

test("a runAt that can't be read is said once, and starts nothing", async () => {
  const dir = await repo();
  savePrompt(dir, { days: ["someday"], time: "09:00" });
  const o = await open(dir);
  await severalTicks();
  expect(o.notices().filter((n) => n.includes("runAt can't be read"))).toHaveLength(1);
  expect((await o.tool("list_saved_prompts")).text).toContain("runAt can't be read");
  expect(o.runs()).toBe(0);
});

// A new Orbit on the same files

const kept = { ...orchestratorSession, session: "new" };

for (const how of ["reload", "restart", "crash"] as const)
  test(`a run that began before a ${how} isn't started again`, async () => {
    const dir = await repo();
    savePrompt(dir, onceAt9);
    const first = await open(dir);
    first.clock.now += HOUR;
    await until(() => first.runs() === 1);
    if (how === "reload") await first.r.reload();
    first.r.stop({ restarts: how === "restart" });
    const held = how === "reload" ? [{ ...kept, turn: "t1" }] : [];
    const next = await open(dir, first.clock, supervisor(held));
    if (how === "reload") next.sup.turnEnd("t1");
    await severalTicks();
    expect(next.runs()).toBe(0);
  });

test("a crash between the record and the run loses that run, and never repeats it", async () => {
  const dir = await repo();
  savePrompt(dir, daily);
  const o = await open(dir);
  // The record of the run fails, as if Orbit had died there.
  mkdirSync(join(dir, ".orbit/state/saved-prompts/weak-tests.last-run.json"));
  o.clock.now += HOUR;
  await until(() => (runAtOf(dir) as { usedUntil: string }).usedUntil === new Date(o.clock.now).toISOString());
  await severalTicks();
  expect(o.runs()).toBe(0);
});

test("a time that comes during a reload is left for the next Orbit, which starts it once", async () => {
  const dir = await repo();
  savePrompt(dir, onceAt9);
  const first = await open(dir);
  await first.r.reload();
  first.clock.now += HOUR;
  await severalTicks();
  expect(runAtOf(dir)).toBeDefined();
  first.r.stop();
  const next = await open(dir, first.clock, supervisor([kept]));
  await until(() => next.runs() === 1);
  await severalTicks();
  expect(first.runs() + next.runs()).toBe(1);
});

test("a time that comes while a restart waits is left alone, and starts if the restart is cancelled", async () => {
  const dir = await repo();
  savePrompt(dir, onceAt9);
  const o = await open(dir);
  void o.r.say("one");
  await until(() => o.sup.prompts.length === 1);
  o.r.restart();
  o.clock.now += HOUR;
  await severalTicks();
  expect(runAtOf(dir)).toBeDefined();
  expect(o.r.model.state.queued).toEqual([]);
  o.r.cancelRestart();
  await until(() => o.r.model.state.queued.length === 1);
});

test("orbit serve starts a run at its time, with no screen and nobody asking", async () => {
  const dir = await repo();
  // serve goes by the real clock, so the time is one that came a minute ago.
  const now = Date.now();
  const at = new Date(now - 60_000);
  const time = [at.getHours(), at.getMinutes()].map((n) => String(n).padStart(2, "0")).join(":");
  savePrompt(dir, { days: WEEK, time }, now - 10 * 60_000);
  const prompts: string[] = [];
  const orchestrator = async (o: SessionOptions) => ({
    async prompt(text: string) {
      prompts.push(text);
      o.onEvent({ kind: "text", text: "Nothing to do." });
    },
    async cancel() {},
    close() {},
  });
  running.push(await serve(dir, { agents: { orchestrator } }));
  await until(() => prompts.length);
  expect(prompts).toEqual([expect.stringContaining(PROMPT)]);
});

test("the demo starts nothing at a set time", async () => {
  const dir = await repo();
  savePrompt(dir, daily, FRIDAY_8AM - 5 * DAY);
  const before = readFileSync(promptFile(dir), "utf8");
  const r = await startRuntime({
    cwd: dir,
    demo: true,
    home: dir,
    savedPromptClock: { now: () => FRIDAY_8AM, tickMs: TICK_MS },
  });
  running.push(r);
  await severalTicks();
  expect(readFileSync(promptFile(dir), "utf8")).toBe(before);
});
