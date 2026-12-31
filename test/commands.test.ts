import { expect, spyOn, test } from "bun:test";
import { $ } from "bun";
import { join } from "node:path";
import { parse } from "yaml";
import { init } from "../src/commands/init.ts";
import { configReport } from "../src/commands/config.ts";
import { doctor, formatChecks, type Exec } from "../src/commands/doctor.ts";
import { checkConfig, loadWorkflow } from "../src/config/workflow.ts";
import { githubOrigin } from "./fixtures/origin.ts";
import * as gitModule from "../src/tasks/git.ts";
import { offline } from "./repo.ts";
import { tempDir } from "./temp.ts";

async function temp() {
  return tempDir("orbit-home-");
}

async function repo() {
  const dir = tempDir();
  await $`git init -q`.cwd(dir);
  await Bun.write(join(dir, "package.json"), JSON.stringify({ scripts: { test: "x", typecheck: "y", build: "z" } }));
  await Bun.write(join(dir, "bun.lock"), "");
  return dir;
}

test("init keeps config.json out of git, and works outside a git repo", async () => {
  const dir = await repo();
  expect((await init(dir, false, false, false, await temp())).lines.join("\n")).not.toContain("Commit both");
  expect(await $`git status --porcelain`.cwd(dir).text()).not.toContain("config.json");
  expect(await Bun.file(join(dir, ".git/info/exclude")).text()).toContain(".orbit/config.json");
  const plain = tempDir("orbit-plain-");
  expect((await init(plain, false, false, false, await temp())).ok).toBe(true);
  expect(await Bun.file(join(plain, ".orbit/config.json")).exists()).toBe(true);
});

test("init writes a workflow Orbit can read, with checks from package.json", async () => {
  const dir = await repo();
  const r = await init(dir, false, false, false, await temp());
  expect(r.ok).toBe(true);
  const y = parse(await Bun.file(join(dir, ".orbit/workflow.yaml")).text());
  expect(y.done.checks).toEqual(["bun run test", "bun run typecheck"]);
  const wf = await loadWorkflow(dir);
  expect(wf.reviewers.map((r) => r.model)).toEqual(["opus", "sonnet"]);
  expect(JSON.parse(await Bun.file(join(dir, ".orbit/config.json")).text()).orchestrator.model).toBe("opus");
});

test("init won't overwrite without --force", async () => {
  const dir = await repo();
  await init(dir, false, false, false, await temp());
  const again = await init(dir, false, false, false, await temp());
  expect(again.ok).toBe(false);
  expect(again.lines[0]).toContain("--force");
  expect((await init(dir, true, false, false, await temp())).ok).toBe(true);
});

test("init --lifecycle writes a lifecycle: with the same settings, and no stages: or merge:", async () => {
  const dir = await repo();
  const plain = await repo();
  expect((await init(dir, false, true, false, await temp())).ok).toBe(true);
  await init(plain, false, false, false, await temp());
  const text = await Bun.file(join(dir, ".orbit/workflow.yaml")).text();
  const y = parse(text);
  expect(Object.keys(y)).toEqual(["done", "lifecycle"]);
  expect(y.lifecycle.map((s: { kind: string }) => s.kind)).toEqual(["spec", "build", "review", "merge"]);
  expect(y.done.checks).toEqual(["bun run test", "bun run typecheck"]);
  for (const key of ["maxRisk", "protect", "maxLines", "maxFiles", "cooldownMinutes", "requiredChecks"])
    expect(text).toContain(`    # ${key}:`);
  const home = join(dir, "home");
  expect(await checkConfig(dir, home)).toEqual({ unknownAgents: [], lifecycle: [], skipped: [] });
  const [wf, old] = [await loadWorkflow(dir, home), await loadWorkflow(plain, home)];
  expect(wf.lifecycle).toEqual(old.lifecycle);
  expect(parse(await Bun.file(join(plain, ".orbit/workflow.yaml")).text()).stages).toBeDefined();
});

test("uncommenting the default template's merge example gives a merge policy under stages:", async () => {
  const dir = await repo(),
    home = await temp();
  await init(dir, false, false, false, home);
  const file = join(dir, ".orbit/workflow.yaml");
  const text = await Bun.file(file).text();
  const from = text.indexOf("  # merge:\n");
  expect(from).toBeGreaterThan(text.indexOf("\nstages:\n"));
  await Bun.write(file, text.slice(0, from) + text.slice(from).replace(/^  # /gm, "  "));
  expect(Object.keys(parse(await Bun.file(file).text()).stages)).toEqual(["spec", "build", "review", "merge"]);
  expect(await checkConfig(dir, home)).toEqual({ unknownAgents: [], lifecycle: [], skipped: [] });
  expect((await loadWorkflow(dir, home)).merge).toMatchObject({
    maxRisk: "none",
    protect: [".github/**", "**/migrations/**"],
    maxLines: 400,
    maxFiles: 15,
    cooldown: 0,
    required: ["ci"],
  });
});

test("orbit init --lifecycle won't overwrite without --force", async () => {
  const dir = await repo();
  const cli = join(import.meta.dir, "../src/cli.ts");
  const run = (...args: string[]) => $`${process.execPath} ${cli} init ${args}`.cwd(dir).quiet().nothrow();
  const yaml = () => Bun.file(join(dir, ".orbit/workflow.yaml")).text();
  expect((await run()).exitCode).toBe(0);
  const again = await run("--lifecycle");
  expect(again.exitCode).toBe(1);
  expect(again.stdout.toString()).toContain("orbit init --lifecycle --force");
  expect(await yaml()).toContain("\nstages:");
  expect((await run("--lifecycle", "--force")).exitCode).toBe(0);
  expect(await yaml()).toContain("\nlifecycle:");
});

test("doctor flags a repo with no commits and a workflow with an unsupported agent", async () => {
  const dir = await repo();
  await Bun.write(
    join(dir, ".orbit/workflow.yaml"),
    "stages:\n  review:\n    reviewers:\n      - agent: aider\n        model: gpt\n",
  );
  const checks = await doctor(dir, undefined, undefined, offline);
  expect(checks.find((c) => c.label === "Git")?.ok).toBe(false);
  expect(checks.find((c) => c.label === "Remote")).toMatchObject({ ok: false, group: "Repo" });
  expect(checks.find((c) => c.label === "Workflow")?.fix).toContain("Not aider");
  const out = formatChecks(checks, { colour: false, repo: "~/x" });
  expect(out).toContain("Orbit doctor ~/x");
  expect(out).toContain("→ Commit once");
  // The warning count depends on which agents this machine is logged in to.
  expect(out).toMatch(/✗ \d+ problems?(, \d+ warnings?)?\./);
});

test("doctor warns when GitHub's required checks can't be read, and says what the gate does", async () => {
  const dir = await repo();
  // Inside a worker's task temp folder the insteadOf rewrite makes origin a local path there, which doctor takes for a
  // live-test scratch repo and skips this check for. This test is about a GitHub origin, so it isn't one.
  const scratch = spyOn(gitModule, "scratchOrigin").mockResolvedValue(false);
  // origin's default branch is trunk, while the checkout is on another.
  const bare = tempDir("orbit-remote-");
  await $`git init -q --bare -b trunk`.cwd(bare).quiet();
  await $`git checkout -qb mine && git -c user.name=t -c user.email=t@t commit -q --allow-empty -m init`
    .cwd(dir)
    .quiet();
  await githubOrigin(dir, bare);
  await $`git push -q origin mine:trunk`.cwd(dir).quiet();
  await Bun.write(join(dir, ".orbit/workflow.yaml"), "merge:\n  maxRisk: low\n");
  const find = async (required: string[] | undefined, yaml?: string) => {
    if (yaml) await Bun.write(join(dir, ".orbit/workflow.yaml"), yaml);
    return (
      await doctor(
        dir,
        {
          required: async (_, base) => {
            expect(base).toBe("trunk");
            return required;
          },
        },
        undefined,
        offline,
      )
    ).find((c) => c.label === "Required checks");
  };
  const c = await find(undefined);
  expect(c?.ok).toBe("warn");
  expect(c?.fix).toContain("holds every PR for you");
  expect((await find([]))?.detail).toContain("no required checks");
  expect(await find(["ci"])).toBeUndefined();
  expect(await find(undefined, "merge:\n  maxRisk: low\n  requiredChecks: [ci]\n")).toBeUndefined();
  expect(await find(undefined, "merge:\n  maxRisk: none\n")).toBeUndefined();
  scratch.mockRestore();
});

test("doctor fails without an origin on GitHub, and says how to fix it", async () => {
  const dir = await repo();
  const remote = async () =>
    (await doctor(dir, { required: async () => ["ci"] }, undefined, offline)).find((c) => c.label === "Remote")!;
  const none = {
    ok: false,
    group: "Repo",
    detail: expect.stringContaining("no remote named origin"),
    fix: expect.stringContaining("git remote add origin"),
  };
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
  const line = async (images: boolean) =>
    (await doctor(dir, { required: async () => ["ci"] }, probe(images), offline)).filter((c) =>
      c.label.startsWith("Images"),
    );
  // An agent that takes images is no check to print.
  expect(await line(true)).toEqual([]);
  const without = await line(false);
  expect(without).toMatchObject([{ ok: "warn", label: "Images (claude)", detail: "can't take pasted images" }]);
  expect(formatChecks(without, { colour: false, repo: dir })).toContain("No problems, 1 warning");
});

const loggedOut: Exec = async (cmd, cwd) => (cmd[0] === "claude" ? { ok: false, out: "" } : offline(cmd, cwd));
const doctorWith = async (files: Record<string, string>, exec: Exec = offline) => {
  const dir = await repo(),
    home = tempDir("orbit-home-");
  for (const [path, text] of Object.entries(files)) await Bun.write(join(dir, path), text);
  return doctor(dir, { required: async () => ["ci"] }, undefined, exec, home);
};

test("doctor fails an unknown agent on any role, naming the role and the agent", async () => {
  const checks = await doctorWith({
    ".orbit/workflow.yaml": "stages:\n  build:\n    implement:\n      escalate:\n        agent: aider\n",
    ".orbit/config.json": JSON.stringify({ orchestrator: { agent: "aider" } }),
  });
  const failed = checks.filter((c) => c.ok === false).map((c) => c.detail);
  expect(failed).toContain(
    '.orbit/workflow.yaml: implement.escalate names the agent "aider". Orbit runs claude, codex, gemini or antigravity.',
  );
  expect(failed).toContain(
    '.orbit/config.json: orchestrator names the agent "aider". Orbit runs claude, codex, gemini or antigravity.',
  );
});

test("doctor fails a missing Claude login when a role uses Claude, and says nothing about it otherwise", async () => {
  const claude = async (files: Record<string, string>) =>
    (await doctorWith(files, loggedOut)).find((c) => c.label === "Claude")?.ok;
  const codex = { ".orbit/config.json": JSON.stringify({ defaultAgent: "codex" }) };
  expect(await claude(codex)).toBeUndefined();
  expect(await claude({})).toBe(false);
  expect(
    await claude({
      ...codex,
      ".orbit/workflow.yaml": "stages:\n  build:\n    implement:\n      escalate:\n        agent: claude\n",
    }),
  ).toBe(false);
});

test("doctor warns about badly shaped entries, naming the file and key", async () => {
  const checks = await doctorWith({
    ".orbit/workflow.yaml": "hooks:\n  taskBlocked: { run: c }\nshared: [a, 1]\n",
    ".orbit/config.json": JSON.stringify({ orchestrator: { mcpServers: [{ name: "empty" }] } }),
  });
  const warned = checks
    .filter((c) => c.ok === "warn")
    .map((c) => c.detail)
    .join("\n");
  expect(warned).toContain(".orbit/workflow.yaml: hooks.taskBlocked");
  expect(warned).toContain(".orbit/workflow.yaml: shared");
  expect(warned).toContain(".orbit/config.json: orchestrator.mcpServers[0]");
});

test("doctor checks required checks for a merge policy under stages", async () => {
  const dir = await repo();
  await $`git remote add origin https://github.com/owner/repo.git`.cwd(dir);
  await Bun.write(join(dir, ".orbit/workflow.yaml"), "stages:\n  merge: { maxRisk: low }\n");
  // This origin can't be reached, so the real lookup would go to GitHub and then run the real gh.
  const branch = spyOn(gitModule, "defaultBranch").mockResolvedValue("main");
  try {
    const checks = await doctor(dir, { required: async () => undefined }, undefined, offline);
    expect(checks.find((c) => c.label === "Required checks")?.ok).toBe("warn");
  } finally {
    branch.mockRestore();
  }
});

test("orbit and orbit serve refuse an unknown agent with one line, before any supervisor", async () => {
  const dir = await repo(),
    home = tempDir("orbit-home-");
  await Bun.write(join(dir, ".orbit/config.json"), JSON.stringify({ orchestrator: { agent: "aider" } }));
  const cli = join(import.meta.dir, "../src/cli.ts");
  for (const args of [[], ["serve"]]) {
    const run = Bun.spawn([process.execPath, cli, ...args], {
      cwd: dir,
      env: { ...process.env, HOME: home },
      stdin: "ignore",
      stdout: "pipe",
      stderr: "pipe",
    });
    expect(await run.exited).toBe(1);
    expect((await new Response(run.stderr).text()).trim()).toBe(
      '.orbit/config.json: orchestrator names the agent "aider". Orbit runs claude, codex, gemini or antigravity.',
    );
  }
});

test("init --lifecycles writes two named lifecycles that load and pass checkConfig", async () => {
  const dir = await repo();
  expect((await init(dir, false, false, true, await temp())).ok).toBe(true);
  const text = await Bun.file(join(dir, ".orbit/workflow.yaml")).text();
  const y = parse(text);
  expect(Object.keys(y)).toEqual(["done", "defaultLifecycle", "lifecycles"]);
  expect(y.defaultLifecycle).toBe("feature");
  expect(Object.keys(y.lifecycles)).toEqual(["feature", "bugfix"]);
  expect(y.lifecycles.feature.stages.map((s: { kind: string }) => s.kind)).toEqual([
    "spec",
    "build",
    "review",
    "merge",
  ]);
  expect(y.lifecycles.feature.stages[0].advance).toBe("approve");
  expect(y.lifecycles.feature.stages[2].reviewers).toHaveLength(2);
  expect(y.lifecycles.feature.stages[3].maxRisk).toBe("none");
  expect(y.lifecycles.bugfix.stages.map((s: { kind: string }) => s.kind)).toEqual(["spec", "build", "review", "merge"]);
  expect(y.lifecycles.bugfix.stages[2].reviewers).toHaveLength(1);
  expect(y.lifecycles.feature.when).toBeTruthy();
  expect(y.lifecycles.bugfix.when).toBeTruthy();
  expect(y.done.checks).toEqual(["bun run test", "bun run typecheck"]);
  for (const key of ["protect", "maxLines", "maxFiles", "cooldownMinutes", "requiredChecks"])
    expect(text).toContain(`# ${key}:`);
  const home = join(dir, "home");
  expect(await checkConfig(dir, home)).toEqual({ unknownAgents: [], lifecycle: [], skipped: [] });
  const wf = await loadWorkflow(dir, home);
  expect(Object.keys(wf.lifecycles!)).toEqual(["feature", "bugfix"]);
  expect(wf.defaultLifecycle).toBe("feature");
});

test("orbit init --lifecycles won't overwrite without --force, and --help lists it", async () => {
  const dir = await repo();
  const cli = join(import.meta.dir, "../src/cli.ts");
  const run = (...args: string[]) => $`${process.execPath} ${cli} init ${args}`.cwd(dir).quiet().nothrow();
  const yaml = () => Bun.file(join(dir, ".orbit/workflow.yaml")).text();
  expect((await run()).exitCode).toBe(0);
  const again = await run("--lifecycles");
  expect(again.exitCode).toBe(1);
  expect(again.stdout.toString()).toContain("orbit init --lifecycles --force");
  expect(await yaml()).toContain("\nstages:");
  expect((await run("--lifecycles", "--force")).exitCode).toBe(0);
  expect(await yaml()).toContain("\nlifecycles:");
  expect(await $`${process.execPath} ${cli} --help`.quiet().text()).toContain("--lifecycles");
});

test("config prints a sample commit message, and doctor names a bad commits: line", async () => {
  const dir = tempDir();
  await $`git init -q`.cwd(dir);
  await Bun.write(
    join(dir, ".orbit/workflow.yaml"),
    "commits:\n  format: '{type}({scope}): {subject}'\n  scopes: [tui]\n",
  );
  const shown = await configReport(dir, join(dir, "home"));
  expect(
    shown.ok && shown.groups.find((g) => g.title === "Commit format")!.rows.find((r) => r.label === "example"),
  ).toMatchObject({ value: "feat(tui): add a --json flag", source: ".orbit/workflow.yaml" });
  await Bun.write(join(dir, ".orbit/workflow.yaml"), "commits:\n  format: '{oops}'\n");
  const bad = (await doctor(dir, undefined, undefined, offline))
    .filter((c) => c.ok === false)
    .map((c) => c.detail)
    .join("\n");
  expect(bad).toContain("unknown placeholder {oops}");
  expect((await doctor(dir, undefined, undefined, offline)).some((c) => c.label === "Commits")).toBe(false);
});

test("init copies ~/.config/orbit/workflow.yaml byte for byte and names it", async () => {
  const dir = await repo();
  const home = await temp();
  const text = "# mine\ndone:\n  checks: []\n";
  await Bun.write(join(home, ".config/orbit/workflow.yaml"), text);
  const r = await init(dir, false, false, false, home);
  expect(r.ok).toBe(true);
  expect(await Bun.file(join(dir, ".orbit/workflow.yaml")).text()).toBe(text);
  expect(r.lines[0]).toContain("~/.config/orbit/workflow.yaml");
  expect(r.lines.join("\n")).not.toContain("No checks found");
  expect(JSON.parse(await Bun.file(join(dir, ".orbit/config.json")).text()).orchestrator.model).toBe("opus");
});

test("init uses the built-in template with no personal file, or with --lifecycle", async () => {
  const home = await temp();
  const none = await repo();
  const r = await init(none, false, false, false, home);
  expect(r.lines[0]).toContain("built-in template");
  expect(parse(await Bun.file(join(none, ".orbit/workflow.yaml")).text()).done.checks).toEqual([
    "bun run test",
    "bun run typecheck",
  ]);
  await Bun.write(join(home, ".config/orbit/workflow.yaml"), "done:\n  checks: []\n");
  const flag = await repo();
  const f = await init(flag, false, true, false, home);
  expect(f.lines[0]).toContain("built-in template");
  expect(Object.keys(parse(await Bun.file(join(flag, ".orbit/workflow.yaml")).text()))).toEqual(["done", "lifecycle"]);
});
