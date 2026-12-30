// An engine in a process of its own, for test/engine-places.test.ts. Its agents are fakes. It starts the repo's saved
// tasks once the go file is there, and writes when each worker and check starts and ends to a file every Orbit shares.
import "../no-npm.ts";
import { appendFileSync, existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { defaultWorkflow } from "../../src/config/workflow.ts";
import { serveMcp } from "../../src/mcp/server.ts";
import type { Forge } from "../../src/merge/forge.ts";
import { Engine, type StartAgent } from "../../src/tasks/engine.ts";
import { Places } from "../../src/tasks/places.ts";
import { TaskStore } from "../../src/tasks/store.ts";
import { withStages } from "./lifecycle.ts";
import { fakeMachine } from "./machine.ts";
import { callTool, verdictArgs } from "./stage.ts";

export type OrbitOptions = {
  home: string;
  repo: string;
  name: string;
  max?: number /** Set: extra tasks start with no gap between them, on a machine that is always quiet. */;
  maxAcrossReposWhenQuiet?: number;
  workers: number /** How many tasks the Orbits must have run at once before any worker's turn ends. */;
  together: number;
  go: string;
  order: string;
};
const o = JSON.parse(process.argv[2]!) as OrbitOptions;

/** How long a turn waits for the others, from when this Orbit starts. Past it, too few ever ran at once, and the test says so. */
const TOGETHER_MS = 20_000;
let began = Infinity;
/** The most tasks that have run at once so far, over every Orbit. */
const peak = () => {
  let now = 0,
    most = 0;
  for (const l of readFileSync(o.order, "utf8").split("\n"))
    if (l.slice(1).startsWith("task")) most = Math.max(most, (now += l[0] === "+" ? 1 : -1));
  return most;
};

const no = async (): Promise<never> => {
  throw new Error("offline");
};
const forge: Forge = { open: no, view: no, required: no, merge: no, close: no };
const agents: StartAgent = async (s) => ({
  async prompt(text: string) {
    if (s.instructions?.includes("You are a reviewer")) await callTool(s, "submit_verdict", verdictArgs());
    else {
      const n = text.match(/# Task T(\d+)/)?.[1];
      const id = `${o.name}-T${n}`;
      appendFileSync(o.order, `+task ${id}\n`);
      await Bun.write(join(s.cwd, `${n}.txt`), "x\n");
      // On a slow machine, a turn of a fixed length can end before the next task starts.
      while (peak() < o.together && Date.now() - began < TOGETHER_MS) await Bun.sleep(5);
      // Long enough that one started past the limit shows.
      await Bun.sleep(150);
      // Before the hand-in: the place goes back some time after it.
      appendFileSync(o.order, `-task ${id}\n`);
      await callTool(s, "submit_build", { summary: "Done." });
    }
    s.onEvent({ kind: "done", stopReason: "end_turn" });
  },
  async cancel() {},
  close() {},
});
const store = new TaskStore(o.repo);
const places = await Places.open({
  home: o.home,
  repo: o.repo,
  max: o.max,
  maxAcrossReposWhenQuiet: o.maxAcrossReposWhenQuiet,
  startGap: 0,
});
const quiet = o.maxAcrossReposWhenQuiet ? fakeMachine() : undefined;
const mark = (sign: string) => `echo "${sign}check ${o.name}" >> ${o.order}`;
const engine = new Engine(
  o.repo,
  withStages({
    ...defaultWorkflow,
    done: { ...defaultWorkflow.done, checks: [`${mark("+")}; sleep 0.1; ${mark("-")}`] },
  }),
  store,
  agents,
  { task: () => {}, card: () => {}, feed: () => {}, notice: () => {} },
  { worker: "You are a worker", reviewer: "You are a reviewer", spec: "You are a spec agent" },
  { workers: o.workers, startOverlappingTasks: true, retryWaits: [], places, quiet: quiet?.machine },
  forge,
);
const server = serveMcp(engine, store);
const tasks = await store.list();
console.log("ready");
while (!existsSync(o.go)) await Bun.sleep(1);
began = Date.now();
if (quiet)
  void (async () => {
    await quiet.goQuiet();
    for (;;) await quiet.pass(3_000);
  })();
await engine.resume();
// With no GitHub to open a PR on, each task blocks once it's through review.
await Promise.all(tasks.map((t) => engine.moves.next(t.id, (x) => x.status === "blocked")));
engine.closeAll();
places.close();
server.stop();
process.exit(0);
