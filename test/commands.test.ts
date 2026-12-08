import { expect, setDefaultTimeout, test } from "bun:test";
import { $ } from "bun";
import { mkdtemp } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { parse } from "yaml";
import { init } from "../src/commands/init.ts";
import { doctor, formatChecks, type Exec } from "../src/commands/doctor.ts";
import { loadWorkflow } from "../src/config/workflow.ts";
import { githubOrigin } from "./fixtures/origin.ts";

// Doctor runs git and the agents' CLIs, which can be slow on a busy machine.
setDefaultTimeout(30_000);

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
  expect(checks.find((c) => c.label === "Remote")).toMatchObject({ ok: false, group: "Repo" });
  expect(checks.find((c) => c.label === "Workflow")?.fix).toContain("Not gemini");
  const out = formatChecks(checks, { colour: false, repo: "~/x" });
  expect(out).toContain("Ratchet doctor ~/x");
  expect(out).toContain("→ Commit once");
  // The warning count depends on which agents this machine is logged in to.
  expect(out).toMatch(/✗ \d+ problems?(, \d+ warnings?)?\./);
});

/** gh and claude answer from here, so doctor never reaches GitHub or Anthropic. Git runs for real. */
const offline: Exec = async (cmd, cwd) => {
  if (cmd[0] === "gh") return { ok: false, out: "" };
  if (cmd[0] === "claude") return { ok: true, out: JSON.stringify({ loggedIn: true, authMethod: "test" }) };
  const r = await $`${cmd}`.cwd(cwd).quiet().nothrow();
  return { ok: r.exitCode === 0, out: r.stdout.toString().trim() };
};

test("doctor warns when GitHub's required checks can't be read, and says what the gate does", async () => {
  const dir = await repo();
  // origin's default branch is trunk, while the checkout is on another.
  const bare = await mkdtemp(join(tmpdir(), "ratchet-remote-"));
  await $`git init -q --bare -b trunk`.cwd(bare).quiet();
  await $`git checkout -qb mine && git -c user.name=t -c user.email=t@t commit -q --allow-empty -m init`.cwd(dir).quiet();
  await githubOrigin(dir, bare);
  await $`git push -q origin mine:trunk`.cwd(dir).quiet();
  await Bun.write(join(dir, ".ratchet/workflow.yaml"), "merge:\n  maxRisk: low\n");
  const find = async (required: string[] | undefined, yaml?: string) => {
    if (yaml) await Bun.write(join(dir, ".ratchet/workflow.yaml"), yaml);
    return (await doctor(dir, { required: async (_, base) => { expect(base).toBe("trunk"); return required; } }, undefined, offline)).find((c) => c.label === "Required checks");
  };
  const c = await find(undefined);
  expect(c?.ok).toBe("warn");
  expect(c?.fix).toContain("holds every PR for you");
  expect((await find([]))?.detail).toContain("no required checks");
  expect(await find(["ci"])).toBeUndefined();
  expect(await find(undefined, "merge:\n  maxRisk: low\n  required: [ci]\n")).toBeUndefined();
  expect(await find(undefined, "merge:\n  maxRisk: none\n")).toBeUndefined();
});

test("doctor fails without an origin on GitHub, and says how to fix it", async () => {
  const dir = await repo();
  const remote = async () => (await doctor(dir, { required: async () => ["ci"] }, undefined, offline)).find((c) => c.label === "Remote")!;
  const none = { ok: false, group: "Repo", detail: expect.stringContaining("no remote named origin"), fix: expect.stringContaining("git remote add origin") };
  expect(await remote()).toMatchObject(none);
  await $`git remote add upstream https://github.com/o/r.git`.cwd(dir);
  expect(await remote()).toMatchObject(none);
  await $`git remote add origin https://gitlab.com/o/r.git`.cwd(dir);
  expect(await remote()).toMatchObject({ ok: false, detail: expect.stringContaining("isn't on GitHub") });
  for (const url of ["https://github.com/o/r.git", "git@github.com:o/r.git"]) {
    await $`git remote set-url origin ${url}`.cwd(dir);
    expect((await remote()).ok).toBe(true);
  }
});

test("doctor says per agent whether it takes pasted images, and a missing capability is a warning", async () => {
  const dir = await repo();
  const probe = (images: boolean) => async () => ({ options: [{ id: "effort", values: ["low"] }], images });
  const line = async (images: boolean) => (await doctor(dir, { required: async () => ["ci"] }, probe(images), offline)).filter((c) => c.label.startsWith("Images"));
  expect(await line(true)).toMatchObject([{ ok: true, label: "Images (claude)", detail: "takes pasted images" }]);
  const without = await line(false);
  expect(without).toMatchObject([{ ok: "warn", label: "Images (claude)", detail: "can't take pasted images" }]);
  expect(formatChecks(without, { colour: false, repo: dir })).toContain("No problems, 1 warning");
});
