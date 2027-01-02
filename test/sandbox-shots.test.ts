// What a reviewer can do with its task's screenshots, inside the real srt. GitHub runs it on a Mac for each PR, with
// ORBIT_REQUIRE_SANDBOX set, so there it fails when srt can't run. Without that, it skips where srt can't run, such
// as on a Linux machine that isn't set up for it, or inside another sandbox.
import { afterAll, expect, onTestFinished, test } from "bun:test";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  realpathSync,
  rmSync,
  symlinkSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { ORBIT_ROOT } from "../src/agents/registry.ts";
import { machine } from "../src/sandbox/machine.ts";
import { sandboxed } from "../src/sandbox/sandbox.ts";
import { checkSandbox } from "../src/sandbox/systems.ts";
import { saveShots } from "../src/tasks/results/shots.ts";

// test/no-npm.ts takes the machine's own sandbox away from every test. This file is about that one.
const before = { ...machine };
Object.assign(machine, { platform: process.platform, path: process.env.PATH, root: ORBIT_ROOT });
afterAll(() => void Object.assign(machine, before));
const check = await checkSandbox();
// When the sandbox is required, each test runs and `inside` throws why it doesn't work.
const real = test.skipIf(!check.works && !process.env.ORBIT_REQUIRE_SANDBOX);

/** A repo with two tasks, reached through a link, as a repo in a linked folder is. */
async function repo() {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), "orbit-shots-")));
  onTestFinished(() => rmSync(dir, { recursive: true, force: true }));
  mkdirSync(join(dir, "real"));
  symlinkSync(join(dir, "real"), join(dir, "repo"));
  const orbit = join(dir, "repo/.orbit"),
    cwd = join(orbit, "state/worktrees/T1");
  mkdirSync(cwd, { recursive: true });
  await Bun.write(join(orbit, "config.json"), "config");
  await Bun.write(join(orbit, "state/tasks/T1/spec.md"), "spec");
  await Bun.write(join(orbit, "state/tasks/T2/shots/other.png"), "other");
  /** Hands in one screenshot, as Orbit saves it. */
  const handIn = async (name: string) => {
    await Bun.write(join(dir, "from", name), `pixels of ${name}`);
    saveShots(shots, [join(dir, "from", name)]);
  };
  const shots = join(orbit, "state/tasks/T1/shots");
  return { orbit, cwd, shots, handIn };
}

/** Runs a shell script as a reviewer's process would run. */
function inside(at: { cwd: string; shots?: string }, script: string) {
  if (!check.works) throw new Error(check.why);
  const box = sandboxed(["/bin/sh", "-c", script], process.env, {
    needs: { sites: [] },
    cwd: at.cwd,
    shots: at.shots,
    lock: {},
  });
  onTestFinished(box.remove);
  const p = Bun.spawn(box.command, {
    cwd: at.cwd,
    env: { ...process.env, ...box.env },
    stdin: "ignore",
    stdout: "pipe",
    stderr: "pipe",
    timeout: 20_000,
  });
  return p;
}

real("a reviewer can read its own task's screenshots, and nothing else in .orbit", async () => {
  const r = await repo();
  await r.handIn("a.png");
  const read = (path: string) => new Response(inside(r, `cat '${path}' || echo refused`).stdout).text();
  expect(await read(join(r.shots, "a.png"))).toBe("pixels of a.png");
  expect(await new Response(inside(r, `ls '${r.shots}'`).stdout).text()).toBe("a.png\n");
  for (const path of ["state/tasks/T1/spec.md", "state/tasks/T2/shots/other.png", "config.json"]) {
    expect(existsSync(join(r.orbit, path))).toBe(true);
    expect([path, await read(join(r.orbit, path))]).toEqual([path, "refused\n"]);
  }
  // A session that isn't given the folder can't read it.
  const other = inside({ cwd: r.cwd }, `cat '${join(r.shots, "a.png")}' || echo refused`);
  expect(await new Response(other.stdout).text()).toBe("refused\n");
});

real("a reviewer can't add, change, move or delete a screenshot, or its folder", async () => {
  const r = await repo();
  await r.handIn("a.png");
  const a = join(r.shots, "a.png");
  const tries = [
    `echo x > '${join(r.shots, "new.png")}'`,
    `echo x > '${a}'`,
    `echo x >> '${a}'`,
    `mv '${a}' '${join(r.shots, "b.png")}'`,
    `mv '${a}' "$CLAUDE_CODE_TMPDIR/b.png"`,
    `chmod 600 '${a}'`,
    `rm -f '${a}'`,
    `mv '${r.shots}' '${r.shots}-2'`,
    `rm -rf '${r.shots}'`,
  ];
  const { stdout } = inside(r, tries.map((t) => `(${t}) 2>/dev/null && echo landed || echo refused`).join("\n"));
  expect((await new Response(stdout).text()).trim().split("\n")).toEqual(tries.map(() => "refused"));
  expect(readdirSync(r.shots)).toEqual(["a.png"]);
  expect(readFileSync(a, "utf8")).toBe("pixels of a.png");
});

real(
  "a session that started before the folder existed reads it once it has files, and again after it's made anew",
  async () => {
    const r = await repo();
    // A screenshot is there, but empty or part written, while it's being copied, so wait for all of it.
    const waitFor = (name: string) =>
      `until s=$(cat '${join(r.shots, name)}' 2>/dev/null); [ "$s" = 'pixels of ${name}' ]; do sleep 0.05; done; echo "$s"`;
    const p = inside(r, `echo started\n${waitFor("one.png")}\n${waitFor("two.png")}`);
    const reader = p.stdout.getReader();
    let said = "";
    const until = async (text: string) => {
      while (!said.includes(text)) {
        const { done, value } = await reader.read();
        if (done) throw new Error(`it ended after: ${said}`);
        said += new TextDecoder().decode(value);
      }
    };
    await until("started");
    expect(existsSync(r.shots)).toBe(false);
    await r.handIn("one.png");
    await until("pixels of one.png");
    // The next hand-in deletes the folder and makes it again.
    await r.handIn("two.png");
    await until("pixels of two.png");
    expect(await p.exited).toBe(0);
  },
);
