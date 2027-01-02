// The engine with a sandbox that works (a fake srt): which checks run in it, and what the user and the worker are told.
import { expect, onTestFinished, spyOn, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { defaultWorkflow } from "../src/config/workflow.ts";
import { headlessEnv, type SessionOptions } from "../src/acp/session.ts";
import * as sandbox from "../src/sandbox/sandbox.ts";
import * as systems from "../src/sandbox/systems.ts";
import { setUpEngine, until, tempRepo, fakeAgents, harness, offline, runsFile } from "./fixtures/engine.ts";
import { onMachine, skipSandboxWaits } from "./fixtures/srt.ts";
import { callTool } from "./fixtures/stage.ts";

setUpEngine();

const REFUSED = "Sandbox: sh(1) deny(1) file-write-create /elsewhere/x";
const WHY =
  "The sandbox may be why this failed: it refused a write to /elsewhere/x. If this repo can't be built inside the sandbox, add it to `reposWithoutWorkerSandbox`";

/** One task on src/, with this check. `inWorker` runs in each worker's turn, before it hands in. */
async function run(
  check: string,
  o: { owned?: string[]; inWorker?: (o: SessionOptions) => Promise<unknown>; without?: boolean } = {},
) {
  const repo = await tempRepo(),
    thread: string[] = [],
    prompts: string[] = [],
    told: string[] = [];
  const fakes = fakeAgents({
    write: (p) => {
      prompts.push(p);
      return ["src/a.ts"];
    },
  });
  const h = harness(
    repo,
    async (opts) => {
      const s = await fakes(opts);
      return opts.role !== "implement"
        ? s
        : {
            ...s,
            prompt: async (t: string) => {
              told.push(thread.join("\n"));
              await o.inWorker?.(opts);
              return s.prompt(t);
            },
          };
    },
    3,
    undefined,
    { advance: "auto" },
    offline,
    thread,
    { done: { ...defaultWorkflow.done, checks: [check], checkRetries: 0 } },
  );
  (h.engine as unknown as { limits: { withoutWorkerSandbox?: boolean } }).limits.withoutWorkerSandbox = o.without;
  await h.engine.createTask({ title: "Add a", brief: "x", owned: o.owned ?? ["src"] });
  return { ...h, repo, thread, prompts, told };
}
/** Where each run of a check was, and whether it was inside. */
const mark = (runs: string) => `echo "\${ORBIT_SANDBOX:+in} $(basename "$(pwd)")" >> ${runs}`;
const marks = (runs: string) =>
  readFileSync(runs, "utf8")
    .trim()
    .split("\n")
    .map((l) => l.trim());

test("run_checks, the checks after a hand-in and the ones on the base commit all run inside the sandbox", async () => {
  onMachine("darwin", "installed");
  skipSandboxWaits();
  const runs = await runsFile();
  // Fails on the branch until the worker's second turn, and passes on the base.
  let asked = 0;
  const r = await run(`${mark(runs)}; test ! -f src/a.ts || test $(wc -l < src/a.ts) -ge 2`, {
    inWorker: async (o) => {
      if (!asked++) await callTool(o, "run_checks", {});
    },
  });
  await until(() => r.tasks.get("T1")?.status === "done");
  expect(new Set(marks(runs))).toEqual(new Set(["in T1", "in T1-base"]));
  // An ordinary failure doesn't blame the sandbox, for the worker or the user.
  expect(r.prompts[1]).toContain("checks failed");
  expect([...r.prompts, ...r.thread].join("\n")).not.toContain("sandbox");
});

test("a check the sandbox refused something says so once in the thread, and to the worker", async () => {
  onMachine("darwin", "installed", { reported: [REFUSED] });
  skipSandboxWaits(true);
  let reply = "";
  const r = await run("test $(cat src/a.ts 2>/dev/null | wc -l) -ge 2", {
    inWorker: async (o) => {
      reply ||= (await callTool(o, "run_checks", {})).text;
    },
  });
  await until(() => r.tasks.get("T1")?.status === "done");
  expect(reply).toContain(WHY);
  expect(r.prompts[1]).toContain(WHY);
  expect(r.thread.filter((l) => l.includes(WHY))).toHaveLength(1);
});

test("a check that fails on the base because of the sandbox makes no task to fix the base", async () => {
  onMachine("darwin", "installed", { reported: [REFUSED] });
  skipSandboxWaits(true);
  const r = await run("exit 1");
  await until(() => r.thread.some((l) => l.includes("Orbit created no task to fix the base")));
  await until(() => r.tasks.get("T1")?.status === "needs-you");
  expect(await r.store.load("T2")).toBeUndefined();
  expect(r.tasks.get("T1")?.heldBy).toBeUndefined();
});

test("a check that fails on the base with nothing refused does make a task to fix the base", async () => {
  onMachine("darwin", "installed");
  skipSandboxWaits();
  const r = await run("exit 1");
  await until(() => r.tasks.get("T2")?.mainFix === true);
  // T2's own checks would otherwise still be running in the next tests.
  await until(() => r.tasks.get("T2")?.status === "needs-you");
});

test("an owned path the sandbox can't open is said in the thread and to the worker, before it starts", async () => {
  onMachine("darwin", "installed");
  skipSandboxWaits();
  const r = await run("true", { owned: ["src", ".vscode/", "pkg/.mcp.json"] });
  await until(() => r.tasks.get("T1")?.status === "done");
  expect(r.told[0]).toContain(
    "The sandbox never opens .vscode/, pkg/.mcp.json, so the worker can't write there, though the task owns it. If this repo can't be built inside the sandbox, add it to `reposWithoutWorkerSandbox`",
  );
  expect(r.prompts[0]).toContain("The sandbox never opens .vscode/, pkg/.mcp.json");
  expect(r.prompts[0]).toContain("`reposWithoutWorkerSandbox`");
});

test("whether a worker is inside is checked with the environment and sites its session has", async () => {
  onMachine("darwin", "installed");
  skipSandboxWaits();
  const tmux = process.env.TMUX;
  process.env.TMUX = "/tmp/tmux-1/default";
  const checks = spyOn(systems, "checkSandbox");
  onTestFinished(() => {
    checks.mockRestore();
    if (tmux === undefined) delete process.env.TMUX;
    else process.env.TMUX = tmux;
  });
  const r = await run("true", { owned: ["src", ".vscode/"] });
  await until(() => r.tasks.get("T1")?.status === "done");
  // The first is the worker's. The rest are Orbit's checks, which start from Orbit's own environment.
  const [env, offBecause, sites] = checks.mock.calls[0]!;
  expect(env).toEqual(headlessEnv());
  expect([offBecause, sites]).toEqual([undefined, ["api.anthropic.com"]]);
});

for (const [where, platform, without] of [
  ["with the repo in reposWithoutWorkerSandbox", "darwin", true],
  ["where the sandbox can't run", "none", false],
] as const) {
  test(`${where}, nothing is said of an owned path the sandbox can't open`, async () => {
    onMachine(platform, "installed");
    skipSandboxWaits();
    const r = await run("true", { owned: ["src", ".vscode/"], without });
    await until(() => r.tasks.get("T1")?.status === "done");
    expect([...r.prompts, ...r.thread].join("\n")).not.toContain("sandbox");
  });

  test(`${where}, checks run as they always have`, async () => {
    onMachine(platform, "installed");
    const runs = await runsFile(),
      r = await run(mark(runs), { without });
    await until(() => r.tasks.get("T1")?.status === "done");
    expect(new Set(marks(runs))).toEqual(new Set(["T1"]));
  });
}

test("a check may write what the task owns and may also edit, and its temp folder", async () => {
  onMachine("darwin", "installed");
  skipSandboxWaits();
  const kept = join(await runsFile(), "..", "policy.json"),
    before = process.env.FAKE_SRT_KEEP;
  process.env.FAKE_SRT_KEEP = kept;
  try {
    const r = await run("true");
    await until(() => r.tasks.get("T1")?.status === "done");
    const { filesystem } = JSON.parse(readFileSync(kept, "utf8")),
      wt = filesystem.allowRead[0] as string;
    const wide = defaultWorkflow.owned.alsoEditable;
    expect(wide.length).toBeGreaterThan(0);
    expect(filesystem.allowWrite[0]).toMatchObject({ path: expect.stringMatching(/orbit-\w+-T1$/), literal: true });
    expect(filesystem.allowWrite).toContainEqual({ path: join(wt, "src"), literal: true });
    expect(
      filesystem.allowWrite.some(
        (w: unknown) => typeof w === "string" && w.startsWith(join(wt, wide[0]!).split("*")[0]!),
      ),
    ).toBe(true);
  } finally {
    if (before === undefined) delete process.env.FAKE_SRT_KEEP;
    else process.env.FAKE_SRT_KEEP = before;
  }
});
