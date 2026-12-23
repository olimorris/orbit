import { expect, test } from "bun:test";
import { $ } from "bun";
import { cp, mkdtemp } from "node:fs/promises";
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

test("an npm install inside another git repo prints no commit", async () => {
  const version = (await Bun.file(join(root, "package.json")).json()).version;
  const repo = await mkdtemp(join(tmpdir(), "orbit-v-repo-"));
  const installed = join(repo, "node_modules/@olimorris/orbit");
  await cp(join(root, "src"), join(installed, "src"), { recursive: true });
  await cp(join(root, "package.json"), join(installed, "package.json"));
  // Their repo needs a HEAD, or there'd be no commit to print by mistake. Plumbing, so it needs no identity config.
  await $`git init -q && GIT_AUTHOR_NAME=t GIT_AUTHOR_EMAIL=t@t GIT_COMMITTER_NAME=t GIT_COMMITTER_EMAIL=t@t git commit-tree -m theirs $(git write-tree) | xargs git update-ref HEAD`.cwd(repo);
  const r = await $`bun ${join(installed, "src/cli.ts")} --version`.cwd(repo).quiet();
  expect(r.stdout.toString()).toBe(`orbit ${version}\n`);
});

test("orbit -h lists -v, --version", async () => {
  const r = await $`bun ${cli} -h`.quiet();
  expect(r.stdout.toString()).toContain("-v, --version");
});
