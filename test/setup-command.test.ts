import { afterEach, expect, test } from "bun:test";
import { $ } from "bun";
import { existsSync } from "node:fs";
import { join } from "node:path";
import { skillFolders, type SessionOptions } from "../src/acp/session.ts";
import {
  configJson,
  init,
  isSetUp,
  lifecycleYaml,
  lifecyclesYaml,
  markSetUp,
  workflowYaml,
} from "../src/commands/init.ts";
import { remote } from "../src/commands/remote.ts";
import { serve } from "../src/commands/serve.ts";
import { savePendingChange } from "../src/config/change.ts";
import { startRuntime, type Runtime } from "../src/runtime.ts";
import type { StartAgent } from "../src/tasks/engine.ts";
import { supervisor, until } from "./fixtures/orchestrator.ts";
import { skipOriginCheck } from "./fixtures/origin.ts";
import { tempDir } from "./temp.ts";

skipOriginCheck();

const running: { stop(): unknown }[] = [];
afterEach(async () => {
  for (const r of running.splice(0)) await r.stop();
});

const temp = () => tempDir("orbit-setup-");
async function repo() {
  const dir = await temp();
  await $`git init -q -b main`.cwd(dir);
  return dir;
}
const workflowIn = (dir: string, text: string) => Bun.write(join(dir, ".orbit/workflow.yaml"), text);
const configIn = (dir: string, text: string) => Bun.write(join(dir, ".orbit/config.json"), text);

/** The guidance as its file has it, up to the folders Orbit fills in. */
const guidance = await Bun.file(new URL("../prompts/setup.md", import.meta.url)).text();
const opening = guidance.slice(0, guidance.indexOf("{{"));

/** An orchestrator that answers at once, and keeps its prompts and how it was started. */
function orchestrator() {
  const prompts: string[] = [];
  const starts: SessionOptions[] = [];
  const start: StartAgent = async (o) => {
    starts.push(o);
    return {
      async prompt(text: string) {
        prompts.push(text);
        o.onEvent({ kind: "text", text: "Which team?" });
      },
      async cancel() {},
      close() {},
    };
  };
  return { prompts, starts, start };
}
async function open(
  cwd: string,
  home: string,
  start: StartAgent = orchestrator().start,
  demo = false,
): Promise<Runtime> {
  const r = await startRuntime({ cwd, demo, home, agents: { orchestrator: start } });
  running.push(r);
  await r.ready;
  return r;
}

test("a repo is set up once its config isn't what init writes, or /setup has run", async () => {
  const cases: [string, boolean, (dir: string, home: string) => Promise<unknown> | void][] = [
    ["no config", false, () => {}],
    ["a plain init", false, (dir, home) => init(dir, false, false, false, home)],
    ["init --lifecycle", false, (dir, home) => init(dir, false, true, false, home)],
    ["init --lifecycles", false, (dir, home) => init(dir, false, false, true, home)],
    ["other checks", false, (dir) => workflowIn(dir, workflowYaml(["cargo test", "cargo clippy"]))],
    ["other checks in a lifecycle list", false, (dir) => workflowIn(dir, lifecycleYaml(["make test"]))],
    [
      "checks in brackets",
      false,
      (dir) =>
        workflowIn(
          dir,
          lifecyclesYaml([]).replace("  checks:\n    # - npm test\n", "  checks: [make test, make lint]\n"),
        ),
    ],
    [
      "a copy of the personal file",
      false,
      async (dir, home) => {
        await Bun.write(join(home, ".config/orbit/workflow.yaml"), "stages: {}\n");
        await init(dir, false, false, false, home);
      },
    ],
    [
      "an edited copy of the personal file",
      true,
      async (dir, home) => {
        await Bun.write(join(home, ".config/orbit/workflow.yaml"), "stages: {}\n");
        await workflowIn(dir, "stages: {}\n# mine\n");
      },
    ],
    [
      "an edited workflow",
      true,
      (dir) => workflowIn(dir, workflowYaml(["npm test"]).replace("model: sonnet", "model: opus")),
    ],
    [
      "written criteria",
      true,
      (dir) => workflowIn(dir, workflowYaml([]).replace("criteria: []", "criteria: [Docs match]")),
    ],
    [
      "a done setting beside the checks",
      true,
      (dir) =>
        workflowIn(
          dir,
          workflowYaml(["npm test"]).replace("  # Written criteria", "  checkRetries: 2\n  # Written criteria"),
        ),
    ],
    ["init's config.json", false, (dir) => configIn(dir, configJson)],
    ["an edited config.json", true, (dir) => configIn(dir, configJson.replace("3", "5"))],
    ["/setup has run", true, (dir) => markSetUp(dir)],
  ];
  for (const [name, want, make] of cases) {
    const [dir, home] = [await repo(), await temp()];
    await make(dir, home);
    expect([name, isSetUp(dir, home)]).toEqual([name, want]);
  }
});

test("/setup shows as your message and sends the guidance in that turn only", async () => {
  const [dir, home] = [await repo(), await temp()];
  const o = orchestrator();
  const r = await open(dir, home, o.start);
  await r.say("hello");
  expect(await r.say("/setup")).toBe("Which team?");
  await r.say("a team");
  expect(o.prompts).toHaveLength(3);
  expect(o.prompts[1]).toContain(opening);
  // The skill folders' real paths are filled in.
  for (const folder of skillFolders(dir)) expect(o.prompts[1]).toContain(`\`${folder}\``);
  expect(o.prompts[1]).not.toContain("{{");
  for (const other of [o.prompts[0], o.prompts[2], JSON.stringify(o.starts)])
    expect(other).not.toContain("Plan this repo's Orbit config");
  expect(r.model.state.items.filter((i) => i.kind === "you").map((i) => i.text)).toEqual(["hello", "/setup", "a team"]);
  expect(JSON.stringify(r.model.state.items)).not.toContain("Plan this repo's Orbit config");
});

test("/setup tells the orchestrator how to suggest a plugin's skill", async () => {
  const o = orchestrator();
  const r = await open(await repo(), await temp(), o.start);
  await r.say("/setup");
  const said = o.prompts[0]!;
  expect(said).toContain("`claude plugin list --json`");
  expect(said).toContain('`"plugins": [{ "name": "plugin@marketplace", "roles": ["worker"] }]`');
  expect(said).toContain("turn it on only once the user agrees");
  expect(said).toContain("Background, terms and reasoning go in your reply, which the user reads first");
  expect(said).toContain("Never put a plugin's skill in `.orbit/workflow.yaml`");
  expect(said).not.toContain("Never suggest one that comes from a plugin");
});

test("/setup leaves an open plan question open, and says so", async () => {
  const o = orchestrator();
  const r = await open(await repo(), await temp(), o.start);
  r.engine.askPlan("One PR or two?", ["one", "/setup"]);
  await r.say("/setup");
  expect(r.model.state.plan).toBeDefined();
  expect(o.prompts[0]).toContain(opening);
  expect(o.prompts[0]).toContain("Your plan question is still open");
});

test("the hint shows until the repo is set up, at launch and after /new and /clear", async () => {
  const [dir, home] = [await repo(), await temp()];
  await init(dir, false, false, false, home);
  const r = await open(dir, home);
  expect(r.model.state.setupHint).toBe(true);
  await r.say("hello");
  r.newCommand();
  await r.ready;
  expect(r.model.state.setupHint).toBe(true);
  await r.say("/setup");
  r.newCommand("clear");
  await r.ready;
  expect(r.model.state.setupHint).toBe(false);
  expect((await open(dir, home)).model.state.setupHint).toBe(false);

  const team = await repo();
  await workflowIn(team, "stages: {}\n");
  expect((await open(team, home)).model.state.setupHint).toBe(false);
});

test("/setup doesn't count as run when the orchestrator couldn't start", async () => {
  const [dir, home] = [await repo(), await temp()];
  const r = await open(dir, home, async () => {
    throw new Error("not logged in");
  });
  await r.say("/setup");
  expect(isSetUp(dir, home)).toBe(false);
});

test("the demo refuses /setup with a notice and never shows the hint", async () => {
  const dir = await repo();
  const o = orchestrator();
  const r = await open(dir, await temp(), o.start, true);
  expect(r.model.state.setupHint).toBe(false);
  await r.say("/setup");
  expect(r.model.state.items.at(-1)).toMatchObject({
    kind: "notice",
    tone: "bad",
    text: "The demo can't plan a config.",
  });
  expect(o.prompts).toEqual([]);
  expect(existsSync(join(dir, ".orbit"))).toBe(false);
});

test("with no orbit init, git doesn't list config.json after /setup and a yes to it", async () => {
  const dir = await repo();
  const r = await open(dir, await temp());
  await r.say("/setup");
  r.engine.askPlan("Write .orbit/config.json?", ["Yes, write it", "No, leave it"]);
  savePendingChange(dir, { file: ".orbit/config.json", content: "{}\n", question: r.model.state.plan!.id });
  await r.say("yes");
  expect(existsSync(join(dir, ".orbit/config.json"))).toBe(true);
  expect(await $`git status --porcelain -uall`.cwd(dir).text()).toBe("");
});

for (const ends of ["restart", "cancel"] as const) {
  test(`/setup sent while a restart waits shows in grey, and its guidance goes after a ${ends}`, async () => {
    const [dir, home] = [await repo(), await temp()];
    const open = async (sup: ReturnType<typeof supervisor>) => {
      const r = await startRuntime({ cwd: dir, demo: false, home, supervisor: sup.client });
      running.push(r);
      await r.ready;
      return r;
    };
    let sup = supervisor([], [], { id: "acp-1" });
    let r = await open(sup);
    void r.say("one");
    await until(() => sup.prompts.length === 1);
    const asked = r.restart();
    if (!("done" in asked)) throw new Error("expected a wait");
    void r.say("/setup");
    void r.say("two");
    expect(r.model.state.queued).toEqual(["/setup", "two"]);
    expect(r.model.state.items.filter((i) => i.kind === "you")).toHaveLength(1);
    if (ends === "cancel") r.cancelRestart();
    sup.end();
    if (ends === "restart") {
      expect(await asked.done).toBe(true);
      r.stop({ restarts: true });
      running.splice(0);
      sup = supervisor([], [], { id: "acp-1" });
      r = await open(sup);
    }
    const n = ends === "restart" ? 1 : 2;
    await until(() => sup.prompts.length === n);
    expect(sup.prompts[n - 1]).toContain(opening);
    sup.end();
    await until(() => sup.prompts.length === n + 1);
    sup.end();
    await r.idle();
    expect(r.model.state.items.flatMap((i) => (i.kind === "you" ? [i.text] : []))).toEqual(["one", "/setup", "two"]);
  });
}

test('orbit say "/setup" starts the same turn', async () => {
  const dir = await repo();
  const o = orchestrator();
  running.push(await serve(dir, { agents: { orchestrator: o.start } }));
  const said = await remote(dir, "say", ["/setup"]);
  expect(said).toMatchObject({ code: 0, out: expect.stringContaining("Which team?") });
  expect(o.prompts).toHaveLength(1);
  expect(o.prompts[0]).toContain(opening);
  expect((await remote(dir, "chat", [])).out).not.toContain("Plan this repo's Orbit config");
});
