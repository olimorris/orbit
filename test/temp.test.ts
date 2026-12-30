import { expect, test } from "bun:test";
import { existsSync, readFileSync, readdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { tempDir } from "./temp.ts";

/** Runs a test file under this repo's preload, with a system temp folder of its own. */
async function run(body: string) {
  const system = tempDir("orbit-temp-"),
    dir = tempDir("orbit-temp-"),
    out = join(dir, "out");
  const file = join(dir, "inner.test.ts");
  writeFileSync(
    file,
    `import { test } from "bun:test";
import { appendFileSync, mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { tempDir } from ${JSON.stringify(join(import.meta.dir, "temp.ts"))};
const system = ${JSON.stringify(system)};
const say = (path: string) => appendFileSync(${JSON.stringify(out)}, path + "\\n");
${body}`,
  );
  // Loaded only from the folder it runs in.
  const p = Bun.spawn([process.execPath, "test", file], {
    cwd: join(import.meta.dir, ".."),
    env: { ...process.env, TMPDIR: system, ORBIT_TEST_TMPDIR: undefined },
    stdout: "pipe",
    stderr: "pipe",
  });
  const [code, text] = await Promise.all([p.exited, new Response(p.stderr).text()]);
  return {
    code,
    text,
    made: readFileSync(out, "utf8").trim().split("\n"),
    left: readdirSync(system).filter((n) => !n.startsWith("orbit-test-tsx-")),
  };
}

test("a run fails and names each folder its tests or their child processes left, and deletes it", async () => {
  const r = await run(`
test("own", () => say(mkdtempSync(join(tmpdir(), "mine-"))));
test("child", () => { say(Bun.spawnSync(["mktemp", "-d", join(tmpdir(), "child-XXXXXX")]).stdout.toString().trim()); });
test("past the file's own folder", () => say(mkdtempSync(join(system, "past-"))));
`);
  expect(r.code).toBe(1);
  expect(r.text).toContain("The tests left 3 temp folders behind");
  expect(r.made).toHaveLength(3);
  for (const dir of r.made) {
    expect(r.text).toContain(dir);
    expect(existsSync(dir)).toBe(false);
  }
  expect(r.left).toEqual([]);
});

test("tempDir's folder goes when its test throws, and a folder from another process is left alone and fails nothing", async () => {
  const r = await run(`
test("throws", () => { say(tempDir("thrown-")); throw new Error("on purpose"); });
test("another process", () => { Bun.spawnSync(["mkdir", join(system, "theirs")]); });
`);
  expect(r.text).toContain("on purpose");
  expect(r.text).not.toContain("behind");
  expect(existsSync(r.made[0]!)).toBe(false);
  expect(r.left).toEqual(["theirs"]);
});
