import { $ } from "bun";
import { afterAll, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { initRepo } from "./repo.ts";

const script = join(import.meta.dir, "../scripts/test-changed.ts");
const made: string[] = [];
afterAll(() => {
  for (const dir of made) rmSync(dir, { recursive: true, force: true });
});

/** A test file that prints which one it is, so the output shows what ran. */
const passes = (name: string) => `import { test } from "bun:test";\ntest("t", () => console.log("RAN ${name}"));\n`;
const fails = `import { test } from "bun:test";\ntest("t", () => { console.log("RAN wrong"); throw new Error("no"); });\n`;

function put(dir: string, files: Record<string, string>) {
  for (const [path, text] of Object.entries(files)) {
    mkdirSync(dirname(join(dir, path)), { recursive: true });
    writeFileSync(join(dir, path), text);
  }
}

/** A repo with these files on main, on a branch called work. */
async function repo(files: Record<string, string> = {}) {
  const dir = mkdtempSync(join(tmpdir(), "orbit-changed-"));
  made.push(dir);
  await initRepo(dir);
  put(dir, files);
  await $`git add . && git commit -qm files --allow-empty && git checkout -qb work`.cwd(dir).quiet();
  return dir;
}

async function changed(cwd: string) {
  const r = await $`${process.execPath} ${script}`.cwd(cwd).quiet().nothrow();
  const out = r.stdout.toString() + r.stderr.toString();
  return { code: r.exitCode, out, ran: [...out.matchAll(/^RAN (.+)$/gm)].map((m) => m[1]).sort() };
}

test("runs each test file the branch adds or changes, and no others", async () => {
  const dir = await repo({
    ".gitignore": "ignored/\n",
    "src/a.ts": "",
    "test/committed.test.ts": fails,
    "test/edited.test.ts": fails,
    "test/same.test.ts": fails,
    "test/deleted.test.ts": fails,
    "test/later.test.ts": fails,
  });
  put(dir, { "test/committed.test.ts": passes("committed"), "test/view.test.tsx": passes("view") });
  await $`git add . && git commit -qm work`.cwd(dir).quiet();
  // Main moves on after the branch left it.
  await $`git checkout -q main && echo "// more" >> test/later.test.ts && git commit -qam later && git checkout -q work`
    .cwd(dir)
    .quiet();
  rmSync(join(dir, "test/deleted.test.ts"));
  put(dir, {
    "test/edited.test.ts": passes("edited"),
    "test/new one.test.ts": passes("untracked"),
    // Its path is part of test/same.test.ts, so it only runs alone when it's given as a path.
    "same.test.ts": passes("top"),
    "src/a.ts": "// edited",
    "test/helper.ts": "throw 1",
    "ignored/x.test.ts": fails,
  });
  const r = await changed(join(dir, "test"));
  expect(r.ran).toEqual(["committed", "edited", "top", "untracked", "view"]);
  expect(r.out).toContain("PARALLEL");
  expect(r.code).toBe(0);
});

test("compares with origin/main before local main", async () => {
  const dir = await repo();
  put(dir, { "test/merged.test.ts": fails });
  await $`git add . && git commit -qm merged && git update-ref refs/remotes/origin/main HEAD`.cwd(dir).quiet();
  put(dir, { "test/mine.test.ts": passes("mine") });
  const r = await changed(dir);
  expect(r.ran).toEqual(["mine"]);
  expect(r.code).toBe(0);
});

test("with no test file changed, it runs none and passes", async () => {
  const dir = await repo({ "test/same.test.ts": fails });
  put(dir, { "src/a.ts": "" });
  expect(await changed(dir)).toEqual({ code: 0, out: "No test files added or changed on this branch.\n", ran: [] });
});

test("fails when one of the tests fails", async () => {
  const dir = await repo();
  put(dir, { "test/a.test.ts": passes("a"), "test/b.test.ts": fails });
  const r = await changed(dir);
  expect(r.ran).toEqual(["a", "wrong"]);
  expect(r.code).not.toBe(0);
});

test("fails and says why when it can't tell where the branch left main", async () => {
  const noMain = await repo({ "test/a.test.ts": fails });
  await $`git branch -qD main`.cwd(noMain).quiet();
  const unrelated = await repo({ "test/a.test.ts": fails });
  await $`git checkout -q --orphan alone && git commit -qm alone --allow-empty`.cwd(unrelated).quiet();
  for (const [dir, why] of [
    [noMain, "no origin/main or main branch"],
    [unrelated, "shares no commit"],
  ] as const) {
    const r = await changed(dir);
    expect(r.out).toContain(why);
    expect(r.ran).toEqual([]);
    expect(r.code).toBe(1);
  }
});
