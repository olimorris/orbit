// Saved prompts (ADR 0087): saving one on the user's yes, running it with /run, and what its run may create.
import { afterEach, expect, test } from "bun:test";
import { $ } from "bun";
import { existsSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { SessionOptions } from "../src/acp/session.ts";
import { remote } from "../src/commands/remote.ts";
import { reset, resetPlan } from "../src/commands/reset.ts";
import { serve } from "../src/commands/serve.ts";
import { startRuntime, type Runtime } from "../src/runtime.ts";
import { listSavedPrompts, pendingSavedPrompt, readSavedPrompt } from "../src/tasks/saved-prompts.ts";
import { TaskStore, type TaskStatus } from "../src/tasks/store.ts";
import { slashMatches } from "../src/tui/app.tsx";
import { agent, orchestratorSession, supervisor, until } from "./fixtures/orchestrator.ts";
import { skipOriginCheck } from "./fixtures/origin.ts";
import { callTool } from "./fixtures/stage.ts";
import { tempDir } from "./temp.ts";

skipOriginCheck();

const running: { stop(): unknown }[] = [];
afterEach(async () => {
  for (const r of running.splice(0)) await r.stop();
});

async function repo(autonomy = "balanced") {
  const dir = tempDir("orbit-sp-");
  await $`git init -q -b main && git config user.email t@t && git config user.name t && git commit -q --allow-empty -m init`.cwd(
    dir,
  );
  mkdirSync(join(dir, ".orbit"));
  writeFileSync(join(dir, ".orbit/config.json"), JSON.stringify({ autonomy }));
  mkdirSync(join(dir, ".claude/skills/worthwhile-tests"), { recursive: true });
  writeFileSync(
    join(dir, ".claude/skills/worthwhile-tests/SKILL.md"),
    "---\nname: worthwhile-tests\n---\nRead tests.\n",
  );
  return dir;
}

type StageSession = ReturnType<typeof agent> & { options: SessionOptions };

/** Orbit on a fake supervisor, whose orchestrator's turns run until the test ends them. Helpers and spec agents do too. */
async function open(dir: string, sup = supervisor([], [], { id: "acp-1" })) {
  const sessions: StageSession[] = [];
  const start = async (options: SessionOptions) => {
    const stage = { ...agent(), options };
    sessions.push(stage);
    return stage.session;
  };
  const r = await startRuntime({ cwd: dir, demo: false, home: dir, supervisor: sup.client, agents: { start } });
  running.push(r);
  await r.ready;
  await r.restored;
  const tool = (name: string, args: object = {}) => callTool(sup.starts.at(-1)!, name, args);
  return {
    dir,
    r,
    sup,
    tool,
    helpers: () => sessions.filter((s) => s.options.role === "helper"),
    notices: () => r.model.state.items.flatMap((i) => (i.kind === "notice" ? [i.text] : [])),
    yours: () => r.model.state.items.flatMap((i) => (i.kind === "you" ? [i.text] : [])),
    /** Ends the orchestrator's turn in hand, once there is one. */
    async endTurn(nth: number) {
      await until(() => sup.prompts.length >= nth);
      sup.end();
      await until(() => r.isIdle() || sup.prompts.length > nth);
    },
  };
}
type Open = Awaited<ReturnType<typeof open>>;

const folder = (dir: string) => join(dir, ".orbit/state/saved-prompts");
const PROMPT = "Run worthwhile-tests over the test suite.\n\nFix what's weak.";
function savePrompt(dir: string, name = "weak-tests", fields = "") {
  mkdirSync(folder(dir), { recursive: true });
  const text = `---\nname: ${name}\nskills:\n  - worthwhile-tests\npaused: false\n${fields}---\n\n${PROMPT}\n`;
  writeFileSync(join(folder(dir), `${name}.md`), text);
}
const proposal = { action: "save", name: "weak-tests", prompt: PROMPT, skills: ["worthwhile-tests"] };
const newTask = { title: "Fix a", brief: "Fix it", owned: ["a.ts"], summary: "Fixes a", savedPrompt: "weak-tests" };
const finish = (dir: string, id: string, status: TaskStatus) => new TaskStore(dir).change(id, () => ({ status }));

/** Answers the open question and ends the turn that tells the orchestrator. Returns that turn's prompt. */
async function answer(o: Open, text: string) {
  const said = o.r.say(text);
  const nth = o.sup.prompts.length + 1;
  await until(() => o.sup.prompts.length === nth);
  o.sup.end();
  await said;
  return o.sup.prompts.at(-1)!;
}

for (const autonomy of ["hands-on", "balanced", "hands-off"])
  test(`at ${autonomy} a proposed prompt is shown in full and saved only on a yes`, async () => {
    const o = await open(await repo(autonomy));
    expect((await o.tool("propose_saved_prompt", proposal)).isError).toBe(false);
    const question = o.r.model.state.plan!.text;
    for (const shown of ["weak-tests", PROMPT, "Skills: worthwhile-tests."]) expect(question).toContain(shown);
    expect(existsSync(folder(o.dir))).toBe(false);

    const told = await answer(o, "yes");
    const line = 'Orbit saved the prompt "weak-tests". Run it with /run weak-tests.';
    expect(told).toContain(line);
    expect(o.notices()).toContain(line);
    expect(readFileSync(join(folder(o.dir), "weak-tests.md"), "utf8")).toBe(
      `---\nname: weak-tests\nskills:\n  - worthwhile-tests\npaused: false\n---\n\n${PROMPT}\n`,
    );
    expect(await $`git status --porcelain -uall -- .orbit`.cwd(o.dir).text()).toBe("");
  });

for (const how of ["b", "a, but shorter", "something else", "dismissed", "close_question"])
  test(`"${how}" saves nothing, and the change no longer waits`, async () => {
    const o = await open(await repo());
    await o.tool("propose_saved_prompt", proposal);
    if (how === "dismissed") o.r.dismissQuestion();
    else if (how === "close_question")
      expect((await o.tool("close_question", { reason: "Moved on" })).text).toContain("Orbit changed nothing");
    else {
      const said = o.r.say(how, undefined, true);
      await o.endTurn(1);
      await said;
      expect(o.sup.prompts[0]).toContain("[Orbit] Orbit changed nothing");
    }
    expect(o.r.model.state.plan).toBeUndefined();
    expect(pendingSavedPrompt(o.dir)).toBeUndefined();
    expect(existsSync(folder(o.dir))).toBe(false);
  });

test("pausing, unpausing, changing and deleting each ask, and a trigger field stays as it was", async () => {
  const o = await open(await repo());
  savePrompt(o.dir, "weak-tests", "trigger:\n  afterMergedPrs: 10\n");
  const saved = () => readSavedPrompt(o.dir, "weak-tests");
  const change = async (args: object) => {
    const before = saved();
    expect((await o.tool("propose_saved_prompt", { name: "weak-tests", ...args })).isError).toBe(false);
    expect(o.r.model.state.plan!.text).toContain('saved prompt "weak-tests"');
    expect(saved()).toEqual(before);
    await answer(o, "yes");
  };
  const trigger = { trigger: { afterMergedPrs: 10 } };
  await change({ action: "pause" });
  expect(saved()).toMatchObject({ paused: true, prompt: PROMPT, otherFields: trigger });
  expect((await o.tool("list_saved_prompts")).text).toStartWith("weak-tests: paused, skills: worthwhile-tests\n");
  // The skills it leaves out stay, and so does the pause.
  await change({ action: "save", prompt: "Read less." });
  expect(saved()).toEqual({
    name: "weak-tests",
    prompt: "Read less.",
    skills: ["worthwhile-tests"],
    paused: true,
    otherFields: trigger,
  });
  await change({ action: "unpause" });
  expect(saved()).toMatchObject({ paused: false, otherFields: trigger });
  await change({ action: "delete" });
  expect(saved()).toBeUndefined();
  expect((await o.tool("list_saved_prompts")).text).toBe("No prompts are saved yet.");
});

test("a proposal that can't be saved is refused before the user is asked", async () => {
  const o = await open(await repo());
  for (const [args, why] of [
    [{ ...proposal, name: "Weak Tests" }, "can't be a saved prompt's name"],
    [{ ...proposal, name: "../escape" }, "can't be a saved prompt's name"],
    [{ ...proposal, prompt: " " }, "prompt can't be empty"],
    [{ ...proposal, skills: ["no-such-skill"] }, "Nothing was saved"],
    [{ action: "pause", name: "weak-tests" }, "No saved prompt is called"],
    [{ action: "start", name: "weak-tests" }, "action must be one of"],
  ] as const) {
    const said = await o.tool("propose_saved_prompt", args);
    expect(said).toMatchObject({ isError: true, text: expect.stringContaining(why) });
  }
  expect(o.r.model.state.plan).toBeUndefined();
});

test("code fences and lettered lines in the prompt stay inside the question, and its own options still answer it", async () => {
  const o = await open(await repo());
  const prompt = "Check:\n```sh\nmake\n```\na) the first\nb) the second";
  await o.tool("propose_saved_prompt", { ...proposal, prompt });
  expect(o.r.model.state.plan!.text).toContain(`\`\`\`\`text\n${prompt}\n\`\`\`\``);
  await answer(o, "a");
  expect(readSavedPrompt(o.dir, "weak-tests")!.prompt).toBe(prompt);
});

for (const how of ["reload", "restart"] as const)
  test(`a question left open across a ${how} still saves what it showed`, async () => {
    const dir = await repo();
    const first = await open(dir);
    await first.tool("propose_saved_prompt", proposal);
    if (how === "reload") await first.r.reload();
    first.r.stop({ restarts: how === "restart" });
    const next = await open(dir, supervisor(how === "reload" ? [{ ...orchestratorSession, session: "new" }] : []));
    expect(next.r.model.state.plan!.text).toContain(PROMPT);
    await answer(next, "yes");
    expect(readSavedPrompt(dir, "weak-tests")).toMatchObject({ prompt: PROMPT, skills: ["worthwhile-tests"] });
  });

test("saved prompts survive orbit reset, and a file that can't be read is named in the list", async () => {
  const dir = await repo();
  savePrompt(dir);
  await reset(dir, await resetPlan(dir));
  writeFileSync(join(folder(dir), "broken.md"), "no fields");
  const { prompts, problems } = listSavedPrompts(dir);
  expect(prompts.map((p) => p.name)).toEqual(["weak-tests"]);
  expect(problems).toEqual([expect.stringContaining("broken.md can't be read")]);
});

test("/run shows in the chat and gives the orchestrator the prompt with how to run it, paused or not", async () => {
  const o = await open(await repo());
  savePrompt(o.dir);
  const file = join(folder(o.dir), "weak-tests.md");
  writeFileSync(file, readFileSync(file, "utf8").replace("paused: false", "paused: true"));
  void o.r.say("/run weak-tests");
  await until(() => o.sup.prompts.length === 1);
  expect(o.yours()).toEqual(["/run weak-tests"]);
  for (const part of [
    PROMPT,
    "start_helper",
    'skills: ["worthwhile-tests"]',
    'savedPrompt: "weak-tests"',
    "Don't ask first",
    "as named by the user",
    "in one line",
  ])
    expect(o.sup.prompts[0]).toContain(part);
});

test("/run sent while the orchestrator is busy waits its turn, and no message before or after joins it", async () => {
  const o = await open(await repo());
  savePrompt(o.dir);
  for (const text of ["one", "two", "/run weak-tests", "three"]) void o.r.say(text);
  expect(o.r.model.state.queued).toEqual(["two", "/run weak-tests", "three"]);
  for (const nth of [1, 2, 3, 4]) await o.endTurn(nth);
  await o.r.idle();
  expect(o.yours()).toEqual(["one", "two", "/run weak-tests", "three"]);
  expect(o.sup.prompts[1]).toBe("two");
  expect(o.sup.prompts[2]).toContain(PROMPT);
  expect(o.sup.prompts[3]).toBe("three");
});

test("/run with no name or an unknown one starts nothing and says what's saved", async () => {
  const o = await open(await repo());
  await o.r.say("/run weak-tests");
  expect(o.notices().at(-1)).toBe('No saved prompt is called "weak-tests". No prompts are saved yet.');
  savePrompt(o.dir);
  savePrompt(o.dir, "docs");
  await o.r.say("/run");
  expect(o.notices().at(-1)).toContain("Saved prompts: docs, weak-tests.");
  await o.r.say("/run ../weak-tests");
  expect(o.notices().at(-1)).toContain("Saved prompts: docs, weak-tests.");
  // It's a command only as a whole word.
  expect(o.sup.prompts).toEqual([]);
  void o.r.say("/runner");
  await until(() => o.sup.prompts.length === 1);
  expect(slashMatches("/ru").map((c) => c.name)).toEqual(["run"]);
});

test("the demo refuses /run", async () => {
  const dir = await repo();
  const a = agent();
  const r = await startRuntime({ cwd: dir, demo: true, home: dir, agents: { orchestrator: async () => a.session } });
  running.push(r);
  await r.say("/run weak-tests");
  expect(r.model.state.items.at(-1)).toMatchObject({ kind: "notice", text: "The demo can't run a saved prompt." });
  expect(a.prompts).toEqual([]);
});

test('orbit say "/run <name>" starts the same turn', async () => {
  const dir = await repo();
  savePrompt(dir);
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
  const said = await remote(dir, "say", ["/run weak-tests"]);
  expect(said).toMatchObject({ code: 0, out: expect.stringContaining("Nothing to do.") });
  expect(prompts).toEqual([expect.stringContaining(PROMPT)]);
});

test("a helper or task can't join a saved prompt's run that isn't there", async () => {
  const o = await open(await repo());
  const helper = { title: "Read", brief: "Read", savedPrompt: "weak-tests" };
  for (const why of ["No saved prompt is called", "hasn't been run"]) {
    for (const [name, args] of [
      ["start_helper", helper],
      ["create_task", newTask],
    ] as const)
      expect(await o.tool(name, args)).toMatchObject({ isError: true, text: expect.stringContaining(why) });
    savePrompt(o.dir);
  }
  expect(o.helpers()).toEqual([]);
  expect(await new TaskStore(o.dir).list()).toEqual([]);
});

/** Starts a run whose turn has started a helper and ended. */
async function runWithHelper(o: Open) {
  void o.r.say("/run weak-tests");
  await until(() => o.sup.prompts.length === 1);
  const started = await o.tool("start_helper", { title: "Weak tests", brief: PROMPT, savedPrompt: "weak-tests" });
  expect(started.isError).toBe(false);
  await o.endTurn(1);
  await o.r.idle();
  await until(() => o.helpers()[0]?.prompts.length);
  return o.helpers()[0]!;
}
const handIn = async (helper: StageSession) => {
  await callTool(helper.options, "submit_findings", { summary: "Two are weak.", findings: "a.test.ts:1" });
  helper.end();
};

test("a run can't start again until its turn, its helper, the news of it and its tasks have all ended", async () => {
  const o = await open(await repo());
  savePrompt(o.dir);
  const refused = async (why: string) => {
    const before = o.sup.prompts.length;
    await o.r.say("/run weak-tests");
    expect(o.notices().at(-1)).toContain(why);
    expect(o.sup.prompts).toHaveLength(before);
  };
  void o.r.say("one");
  void o.r.say("/run weak-tests");
  await refused("still waiting for the orchestrator");
  await o.endTurn(1);
  await until(() => o.sup.prompts.length === 2);
  await refused("still on its last run");
  await o.tool("start_helper", { title: "Weak tests", brief: PROMPT, savedPrompt: "weak-tests" });
  await o.endTurn(2);
  await o.r.idle();
  await refused('helper is still reading: "Weak tests"');

  await until(() => o.helpers()[0]?.prompts.length);
  await handIn(o.helpers()[0]!);
  await until(() => o.sup.prompts.length === 3);
  const news = o.sup.prompts[2]!;
  for (const part of ["Two are weak.", 'saved prompt "weak-tests"', "without asking"]) expect(news).toContain(part);
  await refused("still on its last run");

  expect((await o.tool("create_task", newTask)).text).toContain("Created T1");
  expect((await o.tool("create_task", { ...newTask, savedPrompt: undefined })).text).toContain("Created T2");
  await o.tool("recreate_task", { id: "T1", reason: "a fresh start" });
  await o.endTurn(3);
  await o.r.idle();
  const store = new TaskStore(o.dir);
  const runOf = (id: string) => store.current(id)!.savedPromptRun;
  expect(runOf("T1")).toMatchObject({ name: "weak-tests" });
  expect(runOf("T2")).toBeUndefined();
  expect(runOf("T3")).toEqual(runOf("T1"));
  // T1 was dropped and T2 isn't the run's, so only the copy holds it.
  await refused("T3 from its last run is still open");
  await finish(o.dir, "T3", "done");
  void o.r.say("/run weak-tests");
  await until(() => o.sup.prompts.length === 4);
  expect(o.sup.prompts[3]).toContain(PROMPT);
});

test("news of a helper whose saved prompt was deleted says to ask before creating tasks", async () => {
  const o = await open(await repo());
  savePrompt(o.dir);
  const helper = await runWithHelper(o);
  await o.tool("propose_saved_prompt", { action: "delete", name: "weak-tests" });
  await answer(o, "yes");
  const before = o.sup.prompts.length;
  await handIn(helper);
  await until(() => o.sup.prompts.length === before + 1);
  expect(o.sup.prompts.at(-1)).toContain("deleted since. Ask the user before");
  // Saved again under the same name, it hasn't been run.
  savePrompt(o.dir);
  expect((await o.tool("create_task", newTask)).text).toContain("hasn't been run");
});

for (const how of ["reload", "restart"] as const) {
  test(`after a ${how}, an open task of the last run still holds the next one`, async () => {
    const dir = await repo();
    savePrompt(dir);
    const first = await open(dir);
    void first.r.say("/run weak-tests");
    await until(() => first.sup.prompts.length === 1);
    await first.tool("create_task", newTask);
    await first.endTurn(1);
    await first.r.idle();
    // Blocked, so nothing starts on it in the next Orbit.
    await finish(dir, "T1", "blocked");
    if (how === "reload") await first.r.reload();
    first.r.stop({ restarts: how === "restart" });

    const next = await open(dir, supervisor(how === "reload" ? [{ ...orchestratorSession, session: "new" }] : []));
    await next.r.say("/run weak-tests");
    expect(next.notices().at(-1)).toContain("T1 from its last run is still open");
    await finish(dir, "T1", "dropped");
    void next.r.say("/run weak-tests");
    await until(() => next.sup.prompts.some((p) => p.includes(PROMPT)));
  });

  test(`a run that waits through a ${how} still goes once, and holds the next one meanwhile`, async () => {
    const dir = await repo();
    savePrompt(dir);
    const first = await open(dir);
    void first.r.say("one");
    await until(() => first.sup.prompts.length === 1);
    void first.r.say("/run weak-tests");
    if (how === "reload") await first.r.reload();
    else {
      const asked = first.r.restart();
      first.sup.end();
      expect("done" in asked && (await asked.done)).toBe(true);
    }
    first.r.stop({ restarts: how === "restart" });

    const kept = [{ ...orchestratorSession, session: "new", turn: "t1" }];
    const next = await open(dir, supervisor(how === "reload" ? kept : []));
    await next.r.say("/run weak-tests");
    expect(next.notices().at(-1)).toContain("wasn't started again");
    if (how === "reload") next.sup.turnEnd("t1");
    await next.endTurn(1);
    await next.r.idle();
    expect(next.sup.prompts).toHaveLength(1);
    expect(next.sup.prompts[0]).toContain(PROMPT);
  });
}

test("a run's turn in hand across a reload holds the next one until it ends", async () => {
  const dir = await repo();
  savePrompt(dir);
  const first = await open(dir);
  void first.r.say("/run weak-tests");
  await until(() => first.sup.prompts.length === 1);
  await first.r.reload();
  first.r.stop();
  const next = await open(dir, supervisor([{ ...orchestratorSession, session: "new", turn: "t1" }]));
  await next.r.say("/run weak-tests");
  expect(next.notices().at(-1)).toContain("still on its last run");
  next.sup.turnEnd("t1");
  await next.r.idle();
  void next.r.say("/run weak-tests");
  await until(() => next.sup.prompts.length === 1);
});

test("a helper that a quit cut off no longer holds its saved prompt, once the orchestrator has heard", async () => {
  const dir = await repo();
  savePrompt(dir);
  const first = await open(dir);
  await runWithHelper(first);
  first.r.stop();
  const next = await open(dir);
  await until(() => next.sup.prompts.length === 1);
  expect(next.sup.prompts[0]).toContain("Orbit closed while it was running");
  await next.r.say("/run weak-tests");
  expect(next.notices().at(-1)).toContain("still on its last run");
  await next.endTurn(1);
  await next.r.idle();
  void next.r.say("/run weak-tests");
  await until(() => next.sup.prompts.length === 2);
  expect(readdirSync(folder(dir)).sort()).toEqual(["weak-tests.last-run.json", "weak-tests.md"]);
});
