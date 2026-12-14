import { expect, test } from "bun:test";
import { $ } from "bun";
import { mkdtemp } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

const cli = join(import.meta.dir, "../src/cli.ts");
const root = join(import.meta.dir, "..");

test("-v and --version print version and commit, from outside any repo", async () => {
  const version = (await Bun.file(join(root, "package.json")).json()).version;
  const commit = (await $`git rev-parse --short HEAD`.cwd(root).text()).trim();
  const dir = await mkdtemp(join(tmpdir(), "orbit-v-"));
  for (const f of ["-v", "--version"]) {
    const r = await $`bun ${cli} ${f}`.cwd(dir).quiet();
    expect(r.exitCode).toBe(0);
    expect(r.stdout.toString()).toBe(`orbit ${version} (${commit})\n`);
  }
});

test("orbit -h lists -v, --version", async () => {
  const r = await $`bun ${cli} -h`.quiet();
  expect(r.stdout.toString()).toContain("-v, --version");
});
