import { expect, test } from "bun:test";
import { mkdtemp } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { startRuntime } from "../src/runtime.ts";
import { stopState } from "../src/tui/header.tsx";
import { demoStates } from "../src/tui/demo.ts";

const orchestrator = async () => ({ async prompt() {}, async cancel() {}, close() {} });
const temp = () => mkdtemp(join(tmpdir(), "ratchet-demo-"));

test("--demo loads the sample tasks, and --demo heavy the worst case", async () => {
  const sample = await startRuntime({ cwd: await temp(), demo: true, home: await temp(), agents: { orchestrator } });
  expect(sample.model.state.tasks.map((t) => t.id)).toEqual(["T1", "T2", "T3", "T4", "T5", "T6", "T7", "T8"]);
  sample.stop();
  const heavy = await startRuntime({ cwd: await temp(), demo: true, heavy: true, home: await temp(), agents: { orchestrator } });
  expect(heavy.model.state.tasks).toHaveLength(32);
  expect(heavy.model.state.tokens).toBe(1_234_567);
  heavy.stop();
});

test("--demo halted, spent, reloading and outdated open the header in that state", async () => {
  const want = { halted: "■ halted", spent: "■ budget spent", reloading: "⠋ reloading", outdated: "◆ supervisor out of date" };
  for (const state of demoStates) {
    const rt = await startRuntime({ cwd: await temp(), demo: true, state, home: await temp(), agents: { orchestrator } });
    const s = rt.model.state;
    expect(stopState({ ...s, tokens: s.run.tokens, budget: s.run.budget, spinner: "⠋" })?.long).toBe(want[state]);
    rt.stop();
  }
});
