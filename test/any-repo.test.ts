import { expect, test } from "bun:test";
import { $ } from "bun";
import { mkdir } from "node:fs/promises";
import { join } from "node:path";
import type { SessionOptions } from "../src/acp/session.ts";
import { init } from "../src/commands/init.ts";
import { startRuntime } from "../src/runtime.ts";
import { checksText } from "../src/tasks/results/review.ts";
import { instructionsOf } from "./fixtures/orchestrator.ts";
import { tempDir } from "./temp.ts";

const temp = () => tempDir("orbit-repo-");

async function instructions(files: Record<string, string> = {}) {
  const repo = await temp(),
    home = await temp();
  await $`git init -q -b main`.cwd(repo);
  await mkdir(join(repo, ".orbit"));
  for (const [name, text] of Object.entries(files)) await Bun.write(join(repo, name), text);
  let seen: SessionOptions | undefined;
  const rt = await startRuntime({
    cwd: repo,
    demo: false,
    home,
    agents: {
      orchestrator: async (o) => {
        seen = o;
        return { async prompt() {}, async cancel() {}, close() {} };
      },
    },
  });
  await rt.ready;
  rt.stop();
  return instructionsOf(seen!)!;
}

test("the orchestrator is told the repo's own shared docs", async () => {
  expect(await instructions()).toContain("Shared docs, GLOSSARY.md, never make tasks wait");
  expect(await instructions({ ".orbit/workflow.yaml": "sharedDocs: [docs/API.md, CHANGELOG.md]\n" })).toContain(
    "Shared docs, docs/API.md, CHANGELOG.md, never",
  );
  const none = await instructions({ ".orbit/workflow.yaml": "sharedDocs: []\n" });
  expect(none).not.toMatch(/shared docs/i);
  expect(none).not.toContain("{{");
});

test("only Orbit's own repo gets the bullet about changing Orbit", async () => {
  const own = await instructions({ "package.json": '{"name":"@olimorris/orbit"}' });
  expect(own).toContain("\n- Orbit's own behaviour");
  expect(own).not.toContain("{{");
  for (const files of [undefined, { "package.json": '{"name":"other"}' }, { "package.json": '{"name":"orbit"}' }]) {
    const other = await instructions(files);
    expect(other).not.toContain("Orbit's own behaviour");
    expect(other).not.toContain("{{");
  }
});

test("reviewers are told which checks ran, or that none did", () => {
  expect(checksText(["bun test", "bun run typecheck"])).toBe(
    "Orbit ran these before review, and they passed:\n- bun test\n- bun run typecheck",
  );
  expect(checksText([])).toContain("No checks ran");
});

test("init says when it finds no checks", async () => {
  const r = await init(await temp(), false, false, false, await temp());
  expect(r.lines).toContain("No checks found. Add them under `done.checks` in .orbit/workflow.yaml.");
});

test("init writes no advance on the spec stage, and both files still load", async () => {
  const { workflowYaml, lifecycleYaml } = await import("../src/commands/init.ts");
  const { loadWorkflow } = await import("../src/config/load.ts");
  for (const make of [workflowYaml, lifecycleYaml]) {
    const text = make(["bun test"]);
    expect(text).not.toMatch(/^\s*advance:/m);
    expect(text).toContain("# advance: approve");
    const repo = await temp(),
      home = await temp();
    await Bun.write(join(repo, ".orbit/workflow.yaml"), text);
    const w = await loadWorkflow(repo, home);
    expect(w.spec.advance).toBe("approve");
    const hands = join(home, ".config/orbit/config.json");
    await Bun.write(hands, JSON.stringify({ autonomy: "hands-off" }));
    expect((await loadWorkflow(repo, home)).spec.advance).toBe("delegate");
  }
});
