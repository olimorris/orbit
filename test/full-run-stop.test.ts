import { $ } from "bun";
import { afterAll, beforeAll, expect, test } from "bun:test";
import { cpSync, mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { commandLine, isFullRun, STOPPED } from "./full-run-stop.ts";
import { initRepo } from "./repo.ts";

const real = join(import.meta.dir, "..");
const COPIED = [
  "package.json",
  "bunfig.toml",
  "bun.lock",
  "scripts/test-changed.ts",
  "test/preload.ts",
  "test/full-run-stop.ts",
  "test/solid.ts",
  "test/repo.ts",
  "test/no-npm.ts",
  "test/temp.ts",
  "test/temp-base.ts",
  "test/fixtures/origin.ts",
];
let top: string, task: string, outside: string;

/** A checkout with this repo's own scripts and preload, and two small tests in place of the real ones. */
async function checkout(dir: string) {
  mkdirSync(dir, { recursive: true });
  await initRepo(dir);
  for (const f of COPIED) {
    mkdirSync(dirname(join(dir, f)), { recursive: true });
    cpSync(join(real, f), join(dir, f));
  }
  for (const f of ["src", "node_modules"]) symlinkSync(join(real, f), join(dir, f));
  for (const name of ["one", "two"])
    writeFileSync(
      join(dir, `test/${name}.test.ts`),
      `import { test } from "bun:test";\ntest("${name}", () => console.log("RAN ${name}"));\n`,
    );
  return dir;
}

beforeAll(async () => {
  top = mkdtempSync(join(tmpdir(), "orbit-stop-"));
  task = await checkout(join(top, "repo/.orbit/state/worktrees/T1"));
  outside = await checkout(join(top, "mine"));
});
afterAll(() => rmSync(top, { recursive: true, force: true }));

async function bun(cwd: string, args: string[], allow?: string) {
  const r = await $`${process.execPath} ${args}`
    .cwd(cwd)
    .env({ ...process.env, ORBIT_ALLOW_FULL_TEST_RUN: allow })
    .quiet()
    .nothrow();
  const out = r.stdout.toString() + r.stderr.toString();
  return {
    code: r.exitCode,
    stopped: out.includes(STOPPED),
    ran: [...out.matchAll(/^RAN (.+)$/gm)].map((m) => m[1]).sort(),
  };
}

for (const args of [["run", "test"], ["test"], ["test", "--parallel"], ["test", "-t", "one"]]) {
  test(`a task's bun ${args.join(" ")} ends at once and says what to run`, async () => {
    const r = await bun(task, args);
    expect(r).toEqual({ code: r.code, stopped: true, ran: [] });
    expect(r.code).not.toBe(0);
  });
}

test("the line says to run the change's tests by name, then test:changed", () => {
  expect(STOPPED).toMatch(/by name.*bun run test:changed/);
});

test("a task's named tests and test:changed run as normal", async () => {
  expect(await bun(task, ["test", "test/one.test.ts"])).toEqual({ code: 0, stopped: false, ran: ["one"] });
  expect(await bun(task, ["test", "--parallel", "test/one.test.ts", "test/two.test.ts"])).toEqual({
    code: 0,
    stopped: false,
    ran: ["one", "two"],
  });
  expect(await bun(task, ["run", "test:changed"])).toEqual({ code: 0, stopped: false, ran: ["one", "two"] });
});

test("ORBIT_ALLOW_FULL_TEST_RUN=1 lets a task run everything", async () => {
  expect(await bun(task, ["run", "test"], "1")).toEqual({ code: 0, stopped: false, ran: ["one", "two"] });
});

test("a full run outside a task's worktree isn't stopped", async () => {
  expect(await bun(outside, ["test"])).toEqual({ code: 0, stopped: false, ran: ["one", "two"] });
  expect(await bun(outside, ["run", "test"])).toEqual({ code: 0, stopped: false, ran: ["one", "two"] });
});

test("tells a full run from a named one", () => {
  const full = (line: string) => isFullRun(line.split(" "), task);
  for (const line of [
    "bun test --timeout 500",
    "bun test --shard=1/4",
    "bun test --bail",
    "bun test test",
    "bun test test/",
    "bun test ./test",
    "bun test .",
    "bun test .test.ts",
    "bun test one test/",
  ])
    expect([line, full(line)]).toEqual([line, true]);
  for (const line of [
    "bun test one",
    "bun test -t name two",
    "bun test ./test/one.test.ts",
    "bun --silent test one --bail",
    "bun test nothing-like-it",
    "bun run dev",
  ])
    expect([line, full(line)]).toEqual([line, false]);
});

test("reads a process's command line, and gives nothing for one that isn't there", () => {
  expect(commandLine(process.pid)).toContain("test");
  expect(commandLine(2 ** 30)).toBeUndefined();
});
