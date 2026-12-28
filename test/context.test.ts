import { afterEach, expect, setDefaultTimeout, test } from "bun:test";
import { $ } from "bun";
import { mkdtemp } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { startRuntime, type Runtime } from "../src/runtime.ts";
import type { StartAgent } from "../src/tasks/engine.ts";

setDefaultTimeout(30_000);

const running: Runtime[] = [];
afterEach(() => { for (const r of running.splice(0)) r.stop(); });

/** A runtime whose orchestrator reports each of `sizes` as its context size, if any, then ends its turn. */
async function start(sizes: number[]) {
  const dir = await mkdtemp(join(tmpdir(), "orbit-"));
  await $`git init -q -b main`.cwd(dir);
  await Bun.write(join(dir, ".orbit/config.json"), JSON.stringify({ orchestrator: { agent: "codex", model: "x" } }));
  const orchestrator: StartAgent = async (o) => ({
    async prompt() {
      for (const size of sizes) o.onEvent({ kind: "usage", used: 76_000, size });
      o.onEvent({ kind: "done", stopReason: "end_turn" });
    },
    async cancel() {}, close() {},
  });
  const r = await startRuntime({ cwd: dir, demo: false, home: await mkdtemp(join(tmpdir(), "orbit-home-")), agents: { orchestrator } });
  running.push(r);
  await r.say("one");
  await r.say("two");
  return r;
}
const notices = (r: Runtime) => r.model.state.items.flatMap((i) => (i.kind === "notice" && i.text.includes("context size") ? [i.text] : []));
const missing = "codex doesn't report its context size, so Orbit can't show how full it is.";

test("the orchestrator's context shows as a whole percent", async () => {
  const r = await start([200_000]);
  expect(r.model.state.context).toBe(38);
  expect(notices(r)).toEqual([]);
});

test("an orchestrator that sends no usage update gets one notice and no context", async () => {
  const r = await start([]);
  expect(r.model.state.context).toBeUndefined();
  expect(notices(r)).toEqual([missing]);
});

test("a usage update with no size counts as none", async () => {
  const r = await start([0]);
  expect(r.model.state.context).toBeUndefined();
  expect(notices(r)).toEqual([missing]);
});
