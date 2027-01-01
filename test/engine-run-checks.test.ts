// A worker's run_checks, and one that repeats itself.
import { toolCallWaitMs } from "../src/acp/session.ts";
import { CheckRuns, RUN_CHECKS_WAIT_MS } from "../src/tasks/results/checks.ts";
import { expect, onTestFinished, test } from "bun:test";
import { $ } from "bun";
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { Engine, type StageSessionOptions, type StartAgent } from "../src/tasks/engine.ts";
import { RepeatWatch } from "../src/tasks/repeats.ts";
import { TaskStore } from "../src/tasks/store.ts";
import { defaultWorkflow } from "../src/config/workflow.ts";
import { initLog, stopLog } from "../src/log.ts";
import { callTool, verdictArgs } from "./fixtures/stage.ts";
import { withStages } from "./fixtures/lifecycle.ts";
import {
  setUpEngine,
  offline,
  serve,
  tempRepo,
  fakeAgents,
  harness,
  blockedCards,
  runsFile,
  logged,
} from "./fixtures/engine.ts";
import { tempDir } from "./temp.ts";

setUpEngine();

/**
 * A task whose one done check records each run in a file outside the worktree, and passes unless the worktree has
 * fail.txt. The worker writes src/a.ts, then does what `turn` says before it hands in, or ends its first turn there when
 * `turn` returns false. Its next turn removes fail.txt, and with `fix`, does that and ends there. A repeat is logged
 * only when a turn ends with no hand-in. cancelledAt: how many runs there had been at each cancel. Ignores *.log.
 */
async function ownChecking(
  turn: (o: StageSessionOptions, h: { runs: () => number; release: () => Promise<unknown> }) => Promise<void | false>,
  o: {
    check?: string;
    wait?: number;
    agent?: "codex";
    cap?: number;
    fix?: (o: StageSessionOptions) => Promise<void>;
  } = {},
) {
  const repo = await tempRepo();
  await $`echo '*.log' > .gitignore && mkdir src && echo t > src/tracked.ts && git add . && git commit -qm ignore`.cwd(
    repo,
  );
  const file = await runsFile();
  const gate = file + "-go";
  const runs = () => (existsSync(file) ? readFileSync(file, "utf8").trim().split("\n").length : 0);
  const release = () => Bun.write(gate, "");
  const check = o.check ?? `echo run >> ${file}; echo CHECKED; test ! -f src/fail.txt`;
  let turns = 0;
  const cancelledAt: number[] = [];
  const agents: StartAgent = async (s) => ({
    async prompt() {
      if (s.instructions?.includes("You are a reviewer")) await callTool(s, "submit_verdict", verdictArgs());
      else {
        await $`mkdir -p src && echo x >> src/a.ts`.cwd(s.cwd);
        if (!turns++) {
          if ((await turn(s as StageSessionOptions, { runs, release })) === false)
            return s.onEvent({ kind: "done", stopReason: "end_turn" });
        } else {
          await $`rm -f src/fail.txt`.cwd(s.cwd);
          if (turns === 2 && o.fix) {
            await o.fix(s as StageSessionOptions);
            return s.onEvent({ kind: "done", stopReason: "end_turn" });
          }
        }
        await callTool(s, "submit_build", { summary: "Done." });
      }
      s.onEvent({ kind: "done", stopReason: "end_turn" });
    },
    async cancel() {
      cancelledAt.push(runs());
    },
    close() {},
  });
  const store = new TaskStore(repo);
  const engine = new Engine(
    repo,
    withStages({
      ...defaultWorkflow,
      spec: { ...defaultWorkflow.spec, advance: "auto" },
      implement: { ...defaultWorkflow.implement, ...(o.agent ? { agent: o.agent } : {}) },
      done: {
        ...defaultWorkflow.done,
        checks: [check.replaceAll("$GATE", gate).replaceAll("$RUNS", file)],
        checkRetries: 0,
      },
    }),
    store,
    async (s) => (s.instructions?.includes("You are a spec agent") ? fakeAgents({ write: [] })(s) : agents(s)),
    { task: () => {}, card: () => {}, feed: () => {}, notice: () => {} },
    { worker: "You are a worker", reviewer: "You are a reviewer", spec: "You are a spec agent" },
    { workers: 1, runChecksWait: o.wait, ...(o.cap ? { toolCallWait: (a) => (a === "codex" ? o.cap! : 1e9) } : {}) },
    offline,
  );
  serve(engine, store);
  const log = join(tempDir("orbit-log-"), "log.jsonl");
  initLog(repo, {}, log);
  onTestFinished(() => stopLog());
  let note: string | undefined;
  const lines = async () =>
    (await Bun.file(log).text())
      .trim()
      .split("\n")
      .map((l) => JSON.parse(l));
  /** The log's repeat lines. Call it after built. */
  const repeats = async () => (await lines()).filter((l) => l.event.startsWith("repeat_"));
  /** Runs the task until its build is committed or blocked, and returns the log's check lines. */
  const built = async () => {
    const t = await engine.createTask({ title: "Add a", brief: "x", owned: ["src"] });
    await engine.moves.next(t.id, (x) => x.status === "blocked" || (x.stage !== "spec" && x.stage !== "build"));
    note = (await store.load(t.id))?.note;
    stopLog();
    return (await lines()).filter((l) => l.src === "check");
  };
  return { built, runs, repeats, cancelledAt, note: () => note };
}
const reused = (lines: { event: string }[]) => lines.filter((l) => l.event === "reused").length;

test("run_checks runs the done checks in the worktree, and a hand-in with no change since reuses a passing run", async () => {
  let said: { text: string; isError: boolean } | undefined;
  const h = await ownChecking(
    async (o) => {
      said = await callTool(o, "run_checks", {});
    },
    { check: "echo run >> $RUNS; echo CHECKED; test -f src/a.ts" },
  );
  const lines = await h.built();
  expect(said!.isError).toBe(false);
  expect(said!.text).toStartWith("`echo run >> ");
  expect(said!.text).toContain("` passed:\nCHECKED");
  expect(h.runs()).toBe(1);
  expect(reused(lines)).toBe(1);
  expect(lines.find((l) => l.event === "reused")).toMatchObject({
    task: "T1",
    commands: [expect.stringContaining("CHECKED")],
  });
  expect(lines.filter((l) => l.event === "run_checks")).toMatchObject([{ result: "passed" }]);
});

for (const [change, command, runs] of [
  ["editing a tracked file", "echo y >> src/tracked.ts", 2],
  ["adding an untracked file", "echo y > src/new.ts", 2],
  ["adding an ignored file", "echo y > src/new.log", 1],
] as const) {
  test(`after a passing run_checks, ${change} ${runs === 2 ? "runs the checks again" : "doesn't run them again"} at hand-in`, async () => {
    const h = await ownChecking(async (o) => {
      await callTool(o, "run_checks", {});
      await $`sh -c ${command}`.cwd(o.cwd);
    });
    const lines = await h.built();
    expect(h.runs()).toBe(runs);
    expect(reused(lines)).toBe(2 - runs);
  });
}

test("a failed run_checks is never reused", async () => {
  let said = "";
  const h = await ownChecking(async (o) => {
    await $`touch src/fail.txt`.cwd(o.cwd);
    said = (await callTool(o, "run_checks", {})).text;
  });
  const lines = await h.built();
  expect(said).toContain("` failed:\nCHECKED");
  // The worker's run, the hand-in's, the one on the base commit, then the fix round's.
  expect(h.runs()).toBe(4);
  expect(reused(lines)).toBe(0);
});

test("run_checks holds a run longer than the old wait and answers in one call", async () => {
  const said: string[] = [];
  const h = await ownChecking(
    async (o) => {
      said.push((await callTool(o, "run_checks", {})).text);
    },
    { check: "echo run >> $RUNS; sleep 0.6; echo CHECKED", wait: 5000 },
  );
  await h.built();
  expect(said).toHaveLength(1);
  expect(said[0]).toContain("` passed:\nCHECKED");
  expect(said[0]).not.toContain("still running");
  expect(h.runs()).toBe(1);
});

test("a worker on an agent with a short tool-call limit gets the still-running reply at that limit, not at runChecksWait", async () => {
  const said: string[] = [];
  const h = await ownChecking(
    async (o, { release }) => {
      said.push((await callTool(o, "run_checks", {})).text);
      await release();
      while (!said.at(-1)!.includes("passed")) said.push((await callTool(o, "run_checks", {})).text);
    },
    { check: "echo run >> $RUNS; while [ ! -f $GATE ]; do sleep 0.05; done", wait: 60_000, cap: 100, agent: "codex" },
  );
  await h.built();
  expect(said[0]).toStartWith("The checks are still running.");
  expect(h.runs()).toBe(1);
});

test("toolCallWaitMs keeps Codex under its 60 second limit and Claude's run_checks ceiling under its own", () => {
  expect(toolCallWaitMs("codex")).toBeLessThan(60_000);
  expect(toolCallWaitMs("claude")).toBeGreaterThan(RUN_CHECKS_WAIT_MS);
});

test("run_checks says a slow run is still going, and the next call waits on the same run", async () => {
  const said: string[] = [];
  const h = await ownChecking(
    async (o, { release }) => {
      said.push((await callTool(o, "run_checks", {})).text);
      said.push((await callTool(o, "run_checks", {})).text);
      await release();
      while (!said.at(-1)!.includes("passed")) said.push((await callTool(o, "run_checks", {})).text);
    },
    { check: "echo run >> $RUNS; while [ ! -f $GATE ]; do sleep 0.05; done", wait: 100 },
  );
  await h.built();
  expect(said[0]).toBe(
    "The checks are still running. Call run_checks again now: it waits on the same run, for up to 1 minute.",
  );
  expect(said[1]).toBe(said[0]!);
  expect(h.runs()).toBe(1);
});

test("a hand-in waits for a run_checks still going, and reuses it", async () => {
  const h = await ownChecking(
    async (o, { release }) => {
      await callTool(o, "run_checks", {});
      setTimeout(release, 300);
    },
    { check: "echo run >> $RUNS; while [ ! -f $GATE ]; do sleep 0.05; done", wait: 50 },
  );
  const lines = await h.built();
  expect(h.runs()).toBe(1);
  expect(reused(lines)).toBe(1);
});

/** A worker's run_checks as Claude reports it: the call, then how it ended. */
let checksCall = 0;
const ended = (o: StageSessionOptions, status = "completed") =>
  o.onEvent({ kind: "tool", id: `checks-${checksCall++}`, title: "orbit: run_checks", input: {}, status });

test("run_checks calls that only waited on one run never count as repeating", async () => {
  let last = "";
  const h = await ownChecking(
    async (o, { runs, release }) => {
      // Orbit says it's still running.
      for (let i = 0; i < 10; i++) {
        expect((await callTool(o, "run_checks", {})).text).toContain("still running");
        ended(o);
      }
      // The agent gives up on the call while Orbit still holds it.
      const left: Promise<unknown>[] = [];
      for (let i = 0; i < 10; i++) {
        left.push(callTool(o, "run_checks", {}));
        await Bun.sleep(1);
        ended(o, "failed");
      }
      await Promise.all(left);
      expect(runs()).toBe(1);
      await release();
      while (!last.includes("passed")) {
        last = (await callTool(o, "run_checks", {})).text;
        ended(o);
      }
    },
    { check: "echo run >> $RUNS; while [ ! -f $GATE ]; do sleep 0.05; done", wait: 50 },
  );
  await h.built();
  expect(last).toContain("passed");
  expect(h.runs()).toBe(1);
  expect(await h.repeats()).toEqual([]);
});

test("a run that ends between two run_checks calls answers the second, unless a file changed", async () => {
  for (const edited of [false, true]) {
    const said: string[] = [];
    const h = await ownChecking(
      async (o, { release }) => {
        said.push((await callTool(o, "run_checks", {})).text);
        await release();
        await Bun.sleep(500);
        if (edited) await $`echo y >> src/a.ts`.cwd(o.cwd);
        said.push((await callTool(o, "run_checks", {})).text);
      },
      { check: "echo run >> $RUNS; while [ ! -f $GATE ]; do sleep 0.05; done", wait: 200 },
    );
    await h.built();
    expect(said[0]).toContain("still running");
    expect(h.runs()).toBe(edited ? 2 : 1);
    if (!edited) expect(said[1]).toContain("passed");
  }
});

test("run_checks again after each finished run, with no edit between, is nudged at 4", async () => {
  const h = await ownChecking(async (o) => {
    for (let i = 0; i < 4; i++) {
      await callTool(o, "run_checks", {});
      ended(o);
    }
    return false;
  });
  await h.built();
  expect(await h.repeats()).toMatchObject([{ event: "repeat_nudge", title: "orbit: run_checks", count: 4 }]);
});

test("run_checks again after each finished run, with no edit between, is stopped at 8", async () => {
  const h = await ownChecking(async (o) => {
    for (let i = 0; i < 8; i++) {
      await callTool(o, "run_checks", {});
      ended(o);
    }
    return false;
  });
  await h.built();
  expect(h.runs()).toBe(8);
  expect(await h.repeats()).toMatchObject([{ event: "repeat_stop", title: "orbit: run_checks", count: 8 }]);
  expect(await h.note()).toContain(`ran "orbit: run_checks" 8 times with the same input`);
});

/** Runs the checks `times` times, each reported as the agent would. change: a shell command run before each. */
async function rerun(o: StageSessionOptions, times: number, change?: string) {
  for (let i = 0; i < times; i++) {
    if (change) await $`sh -c ${change}`.cwd(o.cwd);
    await callTool(o, "run_checks", {});
    ended(o);
  }
}

test("run_checks after a shell command changed a file each time never counts as repeating", async () => {
  const h = await ownChecking(async (o) => {
    await rerun(o, 9, "echo y >> src/a.ts");
    return false;
  });
  await h.built();
  // The worker's 9, then the hand-in's, since its next turn changes a file.
  expect(h.runs()).toBe(10);
  expect(await h.repeats()).toEqual([]);
});

for (const [times, event, at] of [
  [4, "repeat_nudge", [7]],
  [8, "repeat_stop", [7, 11]],
] as const) {
  test(`after a changed file starts the count over, unchanged run_checks reach ${event} at ${times}`, async () => {
    const h = await ownChecking(async (o) => {
      await rerun(o, 3);
      await rerun(o, 1, "echo y >> src/a.ts");
      await rerun(o, times - 1);
      return false;
    });
    await h.built();
    expect(await h.repeats()).toMatchObject([{ event, title: "orbit: run_checks", count: times }]);
    // Counted from the 4th run, the first after the change.
    expect(h.cancelledAt).toEqual([...at]);
  });
}

/** run_checks calls the supervisor refused while Orbit reloaded: the engine sees only the agent's report of each. */
const refused = (o: StageSessionOptions, times: number) => {
  for (let i = 0; i < times; i++) ended(o, "failed");
};

test("run_checks calls refused while Orbit reloads never count, before or after one that got results", async () => {
  const h = await ownChecking(async (o) => {
    refused(o, 9);
    await rerun(o, 3);
    refused(o, 9);
    return false;
  });
  await h.built();
  expect(await h.repeats()).toEqual([]);
});

test("refused run_checks calls don't use up a changed file", async () => {
  const h = await ownChecking(async (o) => {
    await rerun(o, 3);
    await $`echo y >> src/a.ts`.cwd(o.cwd);
    refused(o, 9);
    await rerun(o, 3);
    return false;
  });
  await h.built();
  expect(await h.repeats()).toEqual([]);
});

test("a run_checks the agent gave up on isn't counted later, once its run has ended", async () => {
  const h = await ownChecking(
    async (o, { runs, release }) => {
      const left = callTool(o, "run_checks", {});
      while (!runs()) await Bun.sleep(10);
      ended(o, "failed");
      await release();
      await left;
      refused(o, 9);
      await rerun(o, 3);
      return false;
    },
    { check: "echo run >> $RUNS; while [ ! -f $GATE ]; do sleep 0.05; done", wait: 60_000 },
  );
  await h.built();
  expect(await h.repeats()).toEqual([]);
});

test("a run that saw a changed file but ended with no results leaves the change for the next one that has them", async () => {
  const dir = await tempRepo();
  let broken = false;
  const checks = new CheckRuns(undefined, undefined, undefined, async () => {
    if (broken) throw new Error("broken");
    return undefined;
  });
  const watch = new RepeatWatch(
    () => !checks.gotResults("T1"),
    () => checks.changed("T1"),
  );
  const call = async () => {
    await checks.run("T1", dir, ["true"], 60_000).catch(() => {});
    return watch.feed({
      kind: "tool",
      id: `direct-${checksCall++}`,
      title: "orbit: run_checks",
      input: {},
      status: "completed",
    })?.act;
  };
  for (let i = 0; i < 3; i++) expect(await call()).toBeUndefined();
  await Bun.write(join(dir, "new.txt"), "x");
  broken = true;
  expect(await call()).toBeUndefined();
  broken = false;
  // The next is the first of a new count, so the nudge comes 3 calls later.
  expect([await call(), await call(), await call(), await call()]).toEqual([undefined, undefined, undefined, "nudge"]);
});

test("a file changed after a failed hand-in starts the run_checks count over too", async () => {
  const h = await ownChecking(
    async (o) => {
      await $`touch src/fail.txt`.cwd(o.cwd);
      await rerun(o, 3);
    },
    { fix: (o) => rerun(o, 3) },
  );
  await h.built();
  // The worker's 3, the hand-in's, the one on the base commit, the fix round's 3, then its hand-in's.
  expect(h.runs()).toBe(9);
  expect(await h.repeats()).toEqual([]);
});

test("a run_checks after one finished runs the checks afresh", async () => {
  const h = await ownChecking(async (o) => {
    await callTool(o, "run_checks", {});
    await callTool(o, "run_checks", {});
  });
  await h.built();
  expect(h.runs()).toBe(2);
});

/** Workers repeat one call `times` times a turn, cut short when Orbit cancels. Once nudged, they stop repeating and hand in. */
function repeating(times: number, prompts: string[], cancels: { n: number }, obeys = true): StartAgent {
  const base = fakeAgents({ write: ["src/a.ts"] });
  return async (o) => {
    const inner = await base(o);
    if (o.role !== "implement") return inner;
    let cancelled = false;
    return {
      ...inner,
      async cancel() {
        cancelled = true;
        cancels.n++;
      },
      async prompt(text: string) {
        prompts.push(text);
        cancelled = false;
        if (obeys && text.includes("same tool call")) return inner.prompt(text);
        for (let i = 0; i < times && !cancelled; i++) {
          o.onEvent({
            kind: "tool",
            id: `c${prompts.length}-${i}`,
            title: "bun test",
            status: "completed",
            input: { command: "bun test" },
          });
          await Bun.sleep(1);
        }
        if (!cancelled) return inner.prompt(text);
      },
    };
  };
}

test("a worker that repeats one call 4 times has its turn cancelled and hears a nudge", async () => {
  const dir = await tempRepo();
  initLog(dir, {});
  onTestFinished(stopLog);
  const prompts: string[] = [];
  const cancels = { n: 0 };
  const h = harness(dir, repeating(10, prompts, cancels), 3, undefined, {}, offline, [], {
    reviewers: [{ agent: "claude" }],
  });
  await h.engine.createTask({ title: "Add a", brief: "x", owned: ["src"] });
  await h.engine.decide(await h.specCard("T1"), "approve");
  await h.reach("T1", "done");
  expect(cancels.n).toBe(1);
  expect(prompts).toHaveLength(2);
  expect(prompts[1]).toContain("bun test");
  expect(prompts[1]).toContain("Try something else");
  expect(await logged(dir, "repeat_nudge")).toMatchObject([{ task: "T1", title: "bun test", count: 4 }]);
  expect(await logged(dir, "repeat_stop")).toEqual([]);
});

test("a worker that keeps repeating to 8 is stopped and the task blocks", async () => {
  const dir = await tempRepo();
  initLog(dir, {});
  onTestFinished(stopLog);
  const prompts: string[] = [];
  const thread: string[] = [];
  const h = harness(dir, repeating(10, prompts, { n: 0 }, false), 3, undefined, {}, offline, thread, {
    reviewers: [{ agent: "claude" }],
  });
  await h.engine.createTask({ title: "Add a", brief: "x", owned: ["src"] });
  await h.engine.decide(await h.specCard("T1"), "approve");
  await h.reach("T1", "blocked");
  const t = (await h.store.load("T1"))!;
  expect(t.note).toContain(`ran "bun test" 8 times with the same input`);
  expect(blockedCards(h.cards).length).toBeGreaterThan(0);
  expect(JSON.stringify(h.cards.filter((c) => c.id.includes("-blocked-")))).toContain("bun test");
  expect(await logged(dir, "repeat_stop")).toMatchObject([{ task: "T1", title: "bun test", count: 8 }]);
});
