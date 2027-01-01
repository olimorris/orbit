import { expect, test } from "bun:test";
import { startRuntime } from "../src/runtime.ts";
import { stopState } from "../src/tui/header.tsx";
import { createModel } from "../src/tui/model.ts";
import { demoStates, loadDemo } from "../src/tui/demo.ts";
import { ringStages } from "../src/tui/orbit-geometry.ts";
import { defaultLifecycleName, repoLifecycle, setFallbackLifecycle } from "../src/tui/stages.ts";
import { defaultWorkflow } from "../src/config/workflow.ts";
import { tempDir } from "./temp.ts";

const orchestrator = async () => ({ async prompt() {}, async cancel() {}, close() {} });
const expectedIds = () => {
  const m = createModel({ quiet: false });
  loadDemo(m);
  return m.state.tasks.map((t) => t.id);
};
const temp = () => tempDir("orbit-demo-");

test("--demo loads the sample tasks, and --demo heavy the worst case", async () => {
  const sample = await startRuntime({ cwd: await temp(), demo: true, home: await temp(), agents: { orchestrator } });
  expect(sample.model.state.tasks.map((t) => t.id)).toEqual(expectedIds());
  sample.stop();
  const heavy = await startRuntime({
    cwd: await temp(),
    demo: true,
    heavy: true,
    home: await temp(),
    agents: { orchestrator },
  });
  expect(heavy.model.state.tasks).toHaveLength(64);
  expect(heavy.model.state.tokens).toBe(1_234_567);
  heavy.stop();
});

test("--demo halted, spent, reloading and outdated open the header in that state", async () => {
  const want = {
    halted: "■ halted",
    spent: "■ budget spent",
    reloading: "⠋ reloading",
    outdated: "◆ supervisor out of date",
    lifecycles: undefined,
  };
  for (const state of demoStates) {
    const rt = await startRuntime({
      cwd: await temp(),
      demo: true,
      state,
      home: await temp(),
      agents: { orchestrator },
    });
    const s = rt.model.state;
    expect(stopState({ ...s, tokens: s.run.tokens, budget: s.run.budget, spinner: "⠋" })?.long).toBe(want[state]);
    rt.stop();
  }
});

test("--demo lifecycles names three lifecycles, and its live tasks need a review ring the default lacks", async () => {
  const rt = await startRuntime({
    cwd: await temp(),
    demo: true,
    state: "lifecycles",
    home: await temp(),
    agents: { orchestrator },
  });
  try {
    expect(rt.model.state.lifecycles?.map((l) => l.name)).toEqual(["standard", "complex", "secure"]);
    expect(defaultLifecycleName()).toBe("standard");
    const { waiting, running } = rt.model.taskGroups();
    expect(ringStages(repoLifecycle(), [...waiting, ...running]).map((s) => s.name)).toEqual([
      "spec",
      "build",
      "review",
      "merge",
    ]);
  } finally {
    rt.stop();
    setFallbackLifecycle(defaultWorkflow.lifecycle);
  }
});
