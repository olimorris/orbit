import { expect, test } from "bun:test";
import { $ } from "bun";
import { chmod, copyFile, mkdir, mkdtemp, realpath, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

const root = join(import.meta.dir, "..");

test("the package is publishable as @olimorris/orbit, with the orbit command", async () => {
  const pkg = await Bun.file(join(root, "package.json")).json();
  expect(pkg.name).toBe("@olimorris/orbit");
  expect(pkg.private).toBeUndefined();
  expect(pkg.publishConfig.access).toBe("public");
  expect(pkg.repository.url).toBe("git+https://github.com/olimorris/orbit.git");
  expect(pkg.bin).toEqual({ orbit: "bin/orbit" });
});

test("the packed file holds only what an install needs", async () => {
  const out = await $`bun pm pack --dry-run`.cwd(root).text();
  const files = [...out.matchAll(/^packed \S+ (.+)$/gm)].map((m) => m[1]!);
  expect(files.filter((f) => !/^(package\.json$|README\.md$|LICEN[CS]E$|bin\/|src\/|prompts\/|docs\/guide\/|assets\/parsers\/)/.test(f))).toEqual([]);
  for (const f of ["package.json", "README.md", "LICENSE", "bin/orbit", "src/cli.ts", "prompts/orchestrator.md"]) expect(files).toContain(f);
  expect(files.some((f) => f.startsWith("docs/guide/"))).toBe(true);
  // The Lua and Python parsers, which an installed copy reads with no download.
  for (const l of ["lua", "python"]) for (const f of [`tree-sitter-${l}.wasm`, "highlights.scm", "LICENSE"]) expect(files).toContain(`assets/parsers/${l}/${f}`);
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
      return (await $`${join(dir, "bin/orbit")}`.cwd(tmp).env({ ...base, HOME: join(tmp, "home"), ...env }).text()).trim();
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
  expect(jobs["release-please"].permissions).toBeUndefined();
  expect(jobs.publish.needs).toBe("release-please");
  expect(jobs.publish.if).toContain("release_created");
  expect(jobs.publish.permissions["id-token"]).toBe("write");
  expect(jobs.publish.steps[0].with.ref).toContain("tag_name");
  expect(jobs.publish.steps.at(-1).run).toBe("npm publish");
  expect(text).not.toMatch(/NODE_AUTH_TOKEN|NPM_TOKEN/);
});
