// What quitting does with the sandbox's temp folders. Each quit is a process of its own.
import { expect, onTestFinished, test } from "bun:test";
import { chmodSync, existsSync, mkdirSync, readdirSync, readFileSync, realpathSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { machine } from "../src/sandbox/machine.ts";
import { RESTART_EXIT } from "../src/reload.ts";
import { describeBox, withoutPrivateText } from "./fixtures/left-boxes.ts";
import { onMachine } from "./fixtures/srt.ts";
import { pollUntil } from "./poll.ts";
import { tempDir } from "./temp.ts";

const fixture = join(import.meta.dir, "fixtures/quit-with-sandboxes.ts");
const ANOTHER_ORBITS = "orbit-sandbox-another";

/** Quits the fixture in a temp folder of its own, while its sandbox folders are in use. */
async function quit(how: "SIGTERM" | number, folders: "check" | "written" | "locked") {
  const { bin } = onMachine("darwin", "installed");
  const srtPid = join(tempDir(), "pid"),
    node = join(bin, "node");
  // srt starts and never ends, so a check of the sandbox is still running at the quit.
  const script = [
    "#!/bin/sh",
    `[ "$1" = -p ] && { echo '["26.13.1","${node}"]'; exit; }`,
    `echo $$ > '${srtPid}'`,
    "exec sleep 60",
  ];
  writeFileSync(node, script.join("\n"));
  const tmp = realpathSync(tempDir("orbit-boxes-"));
  mkdirSync(join(tmp, ANOTHER_ORBITS, "tmp"), { recursive: true });
  const boxes = () => readdirSync(tmp).filter((f) => f.startsWith("orbit-sandbox-") && f !== ANOTHER_ORBITS);
  const p = Bun.spawn([process.execPath, fixture, how === "SIGTERM" ? "wait" : String(how), folders], {
    cwd: tempDir(),
    env: { ...process.env, TMPDIR: tmp, TEST_MACHINE: JSON.stringify(machine), SRT_PID: srtPid },
    stdin: "ignore",
    stdout: "pipe",
    stderr: "inherit",
  });
  let said = "";
  for await (const chunk of p.stdout) {
    said += new TextDecoder().decode(chunk);
    if (how === "SIGTERM" && said.includes("ready")) p.kill("SIGTERM");
  }
  const code = await p.exited;
  expect(said).toContain("ready");
  return { code, left: boxes(), tmp, srtPid };
}

const isAlive = (pid: number) => {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
};

for (const [name, how, code] of [
  ["quitting", 0, 0],
  ["/restart", RESTART_EXIT, RESTART_EXIT],
  ["SIGTERM", "SIGTERM", 0],
] as const) {
  test(`${name} deletes the folder of a sandbox check that's still running, and stops the check`, async () => {
    const run = await quit(how, "check");
    expect(run.code).toBe(code);
    expect(run.left).toEqual([]);
    await pollUntil(() => !isAlive(Number(readFileSync(run.srtPid, "utf8"))));
  }, 30_000);

  test(`${name} deletes folders that are still being written in, and leaves another Orbit's`, async () => {
    const run = await quit(how, "written");
    expect(run.code).toBe(code);
    expect(run.left).toEqual([]);
    expect(existsSync(join(run.tmp, ANOTHER_ORBITS, "tmp"))).toBe(true);
  }, 30_000);
}

test("a folder that can't be deleted stops neither the others going nor the quit", async () => {
  const run = await quit(0, "locked");
  const locked = run.left.map((name) => join(run.tmp, name, "tmp/locked")).filter(existsSync);
  onTestFinished(() => {
    for (const dir of locked) chmodSync(dir, 0o700);
  });
  expect(run.code).toBe(0);
  expect([run.left.length, locked.length]).toEqual([1, 1]);
}, 30_000);

/** A folder as a quit could leave it, with these files. */
function leftBox(files: Record<string, string>) {
  const dir = tempDir("orbit-left-");
  for (const [file, text] of Object.entries(files)) {
    mkdirSync(dirname(join(dir, file)), { recursive: true });
    writeFileSync(join(dir, file), text);
  }
  return dir;
}
const policyFor = (repo: string) => JSON.stringify({ filesystem: { denyRead: [join(repo, ".orbit")] } });

test("a folder left behind is described by its kind and its files' names, never by what's in them", () => {
  const isCheck = /^a check of the sandbox\. /,
    isSession = /^a session's or build's\. /;
  expect(describeBox(leftBox({ "repo/.orbit/state/x": "" }))).toMatch(isCheck);
  expect(describeBox(leftBox({ "tmp/allowed": "" }))).toMatch(isCheck);
  const halfGone = leftBox({});
  writeFileSync(join(halfGone, "policy.json"), policyFor(join(halfGone, "repo")));
  expect(describeBox(halfGone)).toMatch(isCheck);
  expect(describeBox(leftBox({ "folders.json": "[]" }))).toMatch(isSession);
  expect(describeBox(leftBox({ "policy.json": policyFor("/r"), "tmp/claude/a.txt": "a secret" }))).toBe(
    "a session's or build's. In it: policy.json, tmp, tmp/claude, tmp/claude/a.txt",
  );
  expect(describeBox(leftBox({}))).toBe("unknown. In it: nothing");
  expect(describeBox(leftBox({ "claude-http-1.sock": "" }))).toBe("unknown. In it: claude-http-1.sock");
});

test("what the live test prints names no user, home folder or token", () => {
  const user = { temp: "/tmp/orbit-1-live", home: "/home/sam", username: "sam" };
  const text =
    "/tmp/orbit-1-live/x /home/sam/x tmp/-home-sam-code tmp/sam.txt sk-ant-oat01-ab_c ghp_abc github_pat_1_a";
  expect(withoutPrivateText(text, user)).toBe("<temp>/x ~/x tmp/~-code tmp/<user>.txt <token> <token> <token>");
});
