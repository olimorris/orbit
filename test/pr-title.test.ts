import { afterEach, expect, test } from "bun:test";
import { $ } from "bun";
import { chmod, mkdtemp, readFile, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { openPr, plain, taskMessage } from "../src/tasks/git.ts";

const path = process.env.PATH;
afterEach(() => { process.env.PATH = path; });

/** Runs openPr with a fake gh on PATH and a local bare repo as origin; returns the --title gh got. */
async function titleSent(title: string, format?: typeof plain): Promise<string> {
  const root = await mkdtemp(join(tmpdir(), "ratchet-prtitle-"));
  const origin = join(root, "origin.git");
  const work = join(root, "work");
  await $`git init -q --bare ${origin} && git init -q -b main ${work}`.quiet();
  await $`git config user.email t@t && git config user.name t && git remote add origin ${origin}`.cwd(work).quiet();
  await $`git commit -q --allow-empty -m init`.cwd(work).quiet();
  const bin = join(root, "bin");
  await $`mkdir ${bin}`.quiet();
  const out = join(root, "args.txt");
  await writeFile(join(bin, "gh"), `#!/bin/sh\nfor a in "$@"; do printf '%s\\n' "$a"; done > "${out}"\necho https://example.test/pr/1\n`);
  await chmod(join(bin, "gh"), 0o755);
  process.env.PATH = `${bin}:${path}`;
  await openPr(work, "main", taskMessage({ id: "T1", title }, format), "body");
  const args = (await readFile(out, "utf8")).split("\n");
  return args[args.indexOf("--title") + 1]!;
}

test("a plain task title opens the PR with a conventional title", async () => {
  expect(await titleSent("Add truncate(s, n)")).toBe("feat: add truncate(s, n)");
});

test("an already conventional title is unchanged", async () => {
  expect(await titleSent("fix: handle empty input")).toBe("fix: handle empty input");
});

test("with the plain format the PR title is the task title", async () => {
  expect(await titleSent("Add truncate(s, n)", plain)).toBe("Add truncate(s, n)");
});

test("the PR title uses the task's type and scope", async () => {
  expect(taskMessage({ id: "T1", title: "Series 2: Add x", type: "fix", scope: "tui" })).toBe("fix(tui): add x");
});
