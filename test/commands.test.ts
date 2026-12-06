import { expect, test } from "bun:test";
import { $ } from "bun";
import { mkdtemp } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { parse } from "yaml";
import { init } from "../src/commands/init.ts";
import { doctor, formatChecks } from "../src/commands/doctor.ts";
import { loadWorkflow } from "../src/config/workflow.ts";

async function repo() {
  const dir = await mkdtemp(join(tmpdir(), "ratchet-"));
  await $`git init -q`.cwd(dir);
  await Bun.write(join(dir, "package.json"), JSON.stringify({ scripts: { test: "x", typecheck: "y", build: "z" } }));
  await Bun.write(join(dir, "bun.lock"), "");
  return dir;
}

test("init writes a workflow Ratchet can read, with checks from package.json", async () => {
  const dir = await repo();
  const r = await init(dir);
  expect(r.ok).toBe(true);
  const y = parse(await Bun.file(join(dir, ".ratchet/workflow.yaml")).text());
  expect(y.done.checks).toEqual(["bun run test", "bun run typecheck"]);
  const wf = await loadWorkflow(dir);
  expect(wf.reviewers.map((r) => r.model)).toEqual(["opus", "sonnet"]);
  expect(JSON.parse(await Bun.file(join(dir, ".ratchet/config.json")).text()).orchestrator.model).toBe("opus");
});

test("init won't overwrite without --force", async () => {
  const dir = await repo();
  await init(dir);
  const again = await init(dir);
  expect(again.ok).toBe(false);
  expect(again.lines[0]).toContain("--force");
  expect((await init(dir, true)).ok).toBe(true);
});

test("doctor flags a repo with no commits and a workflow with an unsupported agent", async () => {
  const dir = await repo();
  await Bun.write(join(dir, ".ratchet/workflow.yaml"), "stages:\n  review:\n    reviewers:\n      - agent: gemini\n        model: gpt\n");
  const checks = await doctor(dir);
  expect(checks.find((c) => c.label === "Git")?.ok).toBe(false);
  expect(checks.find((c) => c.label === "Remote")?.ok).toBe("warn");
  expect(checks.find((c) => c.label === "Workflow")?.fix).toContain("Not gemini");
  const out = formatChecks(checks, { colour: false, repo: "~/x" });
  expect(out).toContain("Ratchet doctor ~/x");
  expect(out).toContain("→ Commit once");
  // The warning count depends on which agents this machine is logged in to.
  expect(out).toMatch(/✗ \d+ problems?, \d+ warnings?\./);
});

test("doctor warns when GitHub's required checks can't be read, and says what the gate does", async () => {
  const dir = await repo();
  await $`git remote add origin https://example.com/x.git`.cwd(dir);
  await Bun.write(join(dir, ".ratchet/workflow.yaml"), "merge:\n  maxRisk: low\n");
  const find = async (required: string[] | undefined, yaml?: string) => {
    if (yaml) await Bun.write(join(dir, ".ratchet/workflow.yaml"), yaml);
    return (await doctor(dir, { required: async () => required })).find((c) => c.label === "Required checks");
  };
  const c = await find(undefined);
  expect(c?.ok).toBe("warn");
  expect(c?.fix).toContain("holds every PR for you");
  expect((await find([]))?.detail).toContain("no required checks");
  expect(await find(["ci"])).toBeUndefined();
  expect(await find(undefined, "merge:\n  maxRisk: low\n  required: [ci]\n")).toBeUndefined();
  expect(await find(undefined, "merge:\n  maxRisk: none\n")).toBeUndefined();
});
