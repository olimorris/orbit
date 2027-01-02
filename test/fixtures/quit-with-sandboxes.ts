// Quits as Orbit does, with sandbox folders still in use, for sandbox-quit.test.ts. The first argument is the exit code, or
// "wait" to run until a signal. The second is which folders it has: "check", "written" or "locked".
import { chmodSync, existsSync, mkdirSync, readdirSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
// Its handlers for "exit" and for SIGTERM are what's tested.
import "../../src/acp/session.ts";
import { machine } from "../../src/sandbox/machine.ts";
import { sandboxed } from "../../src/sandbox/sandbox.ts";
import { sandboxSystem } from "../../src/sandbox/systems.ts";
import { checkedEnv } from "./checked-env.ts";

const [how, folders] = process.argv.slice(2);
Object.assign(machine, JSON.parse(process.env.TEST_MACHINE!));

/** Makes the folder of a session that hasn't ended. */
function makeSessionFolder() {
  const session = { needs: { sites: [] }, cwd: process.cwd(), lock: {} };
  return dirname(sandboxed(["x"], checkedEnv(), session).tmp);
}

/** Makes and deletes files in a folder until it's gone, as srt does with its sockets. It stops by itself after 10 seconds. */
const WRITE = `
  const { rmSync, writeFileSync } = require("node:fs");
  const dir = process.argv.at(-1), end = Date.now() + 10_000;
  for (let n = 0; Date.now() < end; n++) {
    try { writeFileSync(dir + "/" + n, ""); } catch { break; }
    rmSync(dir + "/" + (n - 3), { force: true });
  }`;

const until = async (done: () => boolean) => {
  while (!done()) await Bun.sleep(5);
};

if (folders === "check") {
  void sandboxSystem().check([], process.env);
  await until(() => existsSync(process.env.SRT_PID!));
} else if (folders === "written") {
  // Deleting one can work at the first try by luck. Five hardly ever do.
  const written = Array.from({ length: 5 }, makeSessionFolder);
  const had = readdirSync(written[0]!).length;
  for (const dir of written)
    Bun.spawn([process.execPath, "-e", WRITE, dir], { stdin: "ignore", stdout: "ignore", stderr: "ignore" });
  await until(() => written.every((dir) => readdirSync(dir).length > had));
} else {
  const locked = join(makeSessionFolder(), "tmp/locked");
  mkdirSync(locked);
  writeFileSync(join(locked, "file"), "");
  chmodSync(locked, 0o500);
  makeSessionFolder();
  makeSessionFolder();
}
console.log("ready");
if (how === "wait") setInterval(() => {}, 1000);
else process.exit(Number(how));
