import { expect, setDefaultTimeout, test } from "bun:test";
import { $ } from "bun";
import { mkdir, mkdtemp } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { SessionOptions } from "../src/acp/session.ts";
import { init } from "../src/commands/init.ts";
import { startRuntime } from "../src/runtime.ts";
import { checksText } from "../src/tasks/review.ts";

setDefaultTimeout(30_000);

const temp = () => mkdtemp(join(tmpdir(), "ratchet-repo-"));

async function instructions(files: Record<string, string> = {}) {
  const repo = await temp(), home = await temp();
  await $`git init -q -b main`.cwd(repo);
  await mkdir(join(repo, ".ratchet"));
  for (const [name, text] of Object.entries(files)) await Bun.write(join(repo, name), text);
  let seen: SessionOptions | undefined;
  const rt = await startRuntime({ cwd: repo, demo: false, home, agents: { orchestrator: async (o) => { seen = o; return { async prompt() {}, async cancel() {}, close() {} }; } } });
  await rt.ready;
  rt.stop();
  return seen!.instructions!;
}

test("the orchestrator is told the repo's own shared docs", async () => {
  expect(await instructions()).toContain("Shared docs, GLOSSARY.md, never make tasks wait");
  expect(await instructions({ ".ratchet/workflow.yaml": "shared: [docs/API.md, CHANGELOG.md]\n" })).toContain("Shared docs, docs/API.md, CHANGELOG.md, never");
  const none = await instructions({ ".ratchet/workflow.yaml": "shared: []\n" });
  expect(none).not.toMatch(/shared docs/i);
  expect(none).not.toContain("{{");
});

test("only Ratchet's own repo gets the bullet about changing Ratchet", async () => {
  const own = await instructions({ "package.json": '{"name":"ratchet"}' });
  expect(own).toContain("\n- Ratchet's own behaviour");
  expect(own).not.toContain("{{");
  for (const files of [undefined, { "package.json": '{"name":"other"}' }]) {
    const other = await instructions(files);
    expect(other).not.toContain("Ratchet's own behaviour");
    expect(other).not.toContain("{{");
  }
});

test("reviewers are told which checks ran, or that none did", () => {
  expect(checksText(["bun test", "bun run typecheck"])).toBe("Ratchet ran these before review, and they passed:\n- bun test\n- bun run typecheck");
  expect(checksText([])).toContain("No checks ran");
});

test("init says when it finds no checks", async () => {
  const r = await init(await temp(), false, false, false, await temp());
  expect(r.lines).toContain("No checks found. Add them under `done.checks` in .ratchet/workflow.yaml.");
});

test("init writes no advance on the spec stage, and both files still load", async () => {
  const { workflowYaml, lifecycleYaml } = await import("../src/commands/init.ts");
  const { loadWorkflow } = await import("../src/config/workflow.ts");
  for (const make of [workflowYaml, lifecycleYaml]) {
    const text = make(["bun test"]);
    expect(text).not.toMatch(/^\s*advance:/m);
    expect(text).toContain("# advance: approve");
    const repo = await temp(), home = await temp();
    await Bun.write(join(repo, ".ratchet/workflow.yaml"), text);
    const w = await loadWorkflow(repo, home);
    expect(w.spec.advance).toBe("approve");
    const hands = join(home, ".config/ratchet/config.json");
    await Bun.write(hands, JSON.stringify({ autonomy: "hands-off" }));
    expect((await loadWorkflow(repo, home)).spec.advance).toBe("delegate");
  }
});
