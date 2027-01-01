import { expect, test } from "bun:test";
import { $ } from "bun";
import { chmod, copyFile, mkdir, mkdtemp, realpath, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { AGENTS, isVersion, type AgentSpec } from "../src/agents/registry.ts";

const root = join(import.meta.dir, "..");

test("the package is publishable as @olimorris/orbit, with the orbit command", async () => {
  const pkg = await Bun.file(join(root, "package.json")).json();
  expect(pkg.name).toBe("@olimorris/orbit");
  expect(pkg.private).toBeUndefined();
  expect(pkg.publishConfig.access).toBe("public");
  expect(pkg.repository.url).toBe("git+https://github.com/olimorris/orbit.git");
  expect(pkg.bin).toEqual({ orbit: "bin/orbit" });
});

test("a new install takes any adapter from the minimum up, and one exact ACP SDK", async () => {
  const { dependencies } = await Bun.file(join(root, "package.json")).json();
  for (const { package: name } of Object.values(AGENTS) as AgentSpec[]) {
    if (!name) continue;
    const range: string = dependencies[name];
    const minimum = range.match(/\d+\.\d+\.\d+/)![0];
    const [major, minor] = minimum.split(".").map(Number) as [number, number];
    for (const version of [minimum, `${major}.${minor + 1}.0`, `${major + 1}.0.0`])
      expect([name, version, Bun.semver.satisfies(version, range)]).toEqual([name, version, true]);
    expect(Bun.semver.satisfies("0.0.1", range)).toBe(false);
  }
  expect(isVersion(dependencies["@agentclientprotocol/sdk"])).toBe(true);
});

test("the sandbox comes with Orbit, at one exact version that the lock file has too", async () => {
  const name = "@anthropic-ai/sandbox-runtime";
  const { dependencies } = await Bun.file(join(root, "package.json")).json();
  // A range would run a version nobody has tested live (ADR 0070).
  expect(isVersion(dependencies[name])).toBe(true);
  const lock = Bun.JSONC.parse(await Bun.file(join(root, "bun.lock")).text()) as any;
  expect(lock.workspaces[""].dependencies[name]).toBe(dependencies[name]);
  expect(lock.packages[name][0]).toBe(`${name}@${dependencies[name]}`);
});

test("the packed file holds only what an install needs", async () => {
  const out = await $`bun pm pack --dry-run`.cwd(root).text();
  const files = [...out.matchAll(/^packed \S+ (.+)$/gm)].map((m) => m[1]!);
  expect(
    files.filter((f) => !/^(package\.json$|README\.md$|LICEN[CS]E$|bin\/|src\/|prompts\/|docs\/guide\/)/.test(f)),
  ).toEqual([]);
  for (const f of ["package.json", "README.md", "LICENSE", "bin/orbit", "src/cli.ts", "prompts/orchestrator.md"])
    expect(files).toContain(f);
  expect(files.some((f) => f.startsWith("docs/guide/"))).toBe(true);
});

test("bin/orbit keeps its named copy of bun in a clone, and outside the package in an npm install", async () => {
  const tmp = await realpath(await mkdtemp(join(tmpdir(), "orbit-bin-")));
  try {
    const run = async (dir: string, env: Record<string, string> = {}) => {
      await mkdir(join(dir, "bin"), { recursive: true });
      await copyFile(join(root, "bin/orbit"), join(dir, "bin/orbit"));
      await chmod(join(dir, "bin/orbit"), 0o755);
      await Bun.write(join(dir, "src/cli.ts"), "console.log(process.execPath);\n");
      // Unset, not empty: Bun puts its own cache in the current folder when XDG_CACHE_HOME is "".
      const { XDG_CACHE_HOME: _, ...base } = process.env;
      return (
        await $`${join(dir, "bin/orbit")}`
          .cwd(tmp)
          .env({ ...base, HOME: join(tmp, "home"), ...env })
          .text()
      ).trim();
    };
    const clone = join(tmp, "clone");
    expect(await run(clone)).toBe(join(clone, "node_modules/.cache/orbit/orbit"));
    const installed = join(tmp, "g/node_modules/@olimorris/orbit");
    const named = join(tmp, "home/.cache/orbit/orbit");
    expect(await run(installed)).toBe(named);
    // An upgrade replaces the package folder.
    await rm(installed, { recursive: true });
    expect(await Bun.file(named).exists()).toBe(true);
    expect(await run(installed, { XDG_CACHE_HOME: join(tmp, "xdg") })).toBe(join(tmp, "xdg/orbit/orbit"));
  } finally {
    await rm(tmp, { recursive: true, force: true });
  }
});

test("only a new release publishes, from its own job with no npm token", async () => {
  const text = await Bun.file(join(root, ".github/workflows/release-please.yml")).text();
  const { jobs, permissions } = Bun.YAML.parse(text) as any;
  expect(permissions["id-token"]).toBeUndefined();
  expect(permissions).toEqual({});
  expect(jobs["release-please"].permissions).toEqual({});
  expect(JSON.stringify(jobs.publish)).not.toMatch(/app-token|RELEASE_APP/);
  expect(jobs.publish.needs).toBe("release-please");
  expect(jobs.publish.if).toContain("release_created");
  expect(jobs.publish.permissions["id-token"]).toBe("write");
  expect(jobs.publish.steps[0].with.ref).toContain("tag_name");
  expect(jobs.publish.steps.at(-1).run).toBe("npm publish");
  expect(text).not.toMatch(/NODE_AUTH_TOKEN|NPM_TOKEN/);
});
