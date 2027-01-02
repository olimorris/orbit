// What reads macOS's log for a sandboxed session or check never outlives it, or the Orbit that started it. The log is a fake.
import { expect, onTestFinished, spyOn, test } from "bun:test";
import { chmodSync, existsSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { readOnlyAccess } from "../src/sandbox/access.ts";
import { removeSandboxes } from "../src/sandbox/folders.ts";
import { mac } from "../src/sandbox/mac.ts";
import { machine } from "../src/sandbox/machine.ts";
import { checkedEnv } from "./fixtures/checked-env.ts";
import { onMachine } from "./fixtures/srt.ts";
import { pollUntil } from "./poll.ts";
import { tempDir } from "./temp.ts";

/** A log that runs until it's stopped, and says which process it is. */
function fakeLog() {
  const dir = realpathSync(tempDir("orbit-reader-")),
    log = join(dir, "log"),
    file = join(dir, "pid");
  writeFileSync(log, `#!/bin/sh\necho $$ > '${file}'\nexec sleep 60\n`);
  chmodSync(log, 0o755);
  const pid = () => (existsSync(file) ? Number(readFileSync(file, "utf8")) : 0);
  const alive = () => {
    try {
      process.kill(pid(), 0);
      return true;
    } catch {
      return false;
    }
  };
  onTestFinished(() => {
    if (pid() && alive()) process.kill(pid(), "SIGKILL");
    rmSync(dir, { recursive: true, force: true });
  });
  return {
    log,
    pid,
    started: () => pollUntil(() => pid() > 0),
    gone: async () => {
      await pollUntil(() => !alive());
      expect(alive()).toBe(false);
    },
  };
}

/** A sandbox that nothing runs in yet, whose refusals this program logs. */
function boxWithLog(log: string) {
  onMachine("darwin");
  machine.log = log;
  const access = { ...readOnlyAccess(realpathSync(tempDir("orbit-box-"))), reportsRefusals: true };
  return mac.start(["true"], access, checkedEnv());
}

test("the log reader goes when its session or check ends", async () => {
  const { log, started, gone } = fakeLog();
  const box = boxWithLog(log);
  await started();
  box.close();
  await gone();
});

test("every log reader goes when Orbit clears up", async () => {
  const { log, started, gone } = fakeLog();
  boxWithLog(log);
  await started();
  removeSandboxes();
  await gone();
});

test("a log reader that reaches its own time limit is started again, until its session ends", async () => {
  const { log, pid, started, gone } = fakeLog();
  const box = boxWithLog(log);
  await started();
  const first = pid(),
    { now } = performance;
  const later = spyOn(performance, "now").mockImplementation(() => now.call(performance) + 86_400_000);
  onTestFinished(() => {
    later.mockRestore();
  });
  process.kill(first, "SIGKILL");
  await pollUntil(() => pid() > 0 && pid() !== first);
  box.close();
  await gone();
});

// Each runs in a process that loads nothing else of Orbit's, so no exit handler clears up for it.
for (const [how, end] of [
  ["quits straight after its last check ends", "box.close(); process.exit(0);"],
  // A check runs in a session of its own, so it can outlive Orbit. It mustn't hold the reader open.
  [
    "is killed, though a check it started runs on",
    `Bun.spawn(["sleep", "20"], { detached: true, stdin: "ignore", stdout: "ignore", stderr: "ignore" }).unref(); process.kill(process.pid, "SIGKILL");`,
  ],
] as const)
  test(`the log reader goes when Orbit ${how}`, async () => {
    const { log, started, gone } = fakeLog();
    const orbit = Bun.spawn(
      [
        process.execPath,
        "-e",
        `
    import { readOnlyAccess } from ${JSON.stringify(join(import.meta.dir, "../src/sandbox/access.ts"))};
    import { mac } from ${JSON.stringify(join(import.meta.dir, "../src/sandbox/mac.ts"))};
    import { machine } from ${JSON.stringify(join(import.meta.dir, "../src/sandbox/machine.ts"))};
    import { checkedEnv } from ${JSON.stringify(join(import.meta.dir, "fixtures/checked-env.ts"))};
    machine.log = ${JSON.stringify(log)};
    const access = { ...readOnlyAccess(process.cwd()), reportsRefusals: true };
    const box = mac.start(["true"], access, checkedEnv());
    for await (const _ of process.stdin) break;
    ${end}
  `,
      ],
      {
        // One that's killed leaves its sandbox's folder there.
        env: { ...process.env, TMPDIR: tempDir("orbit-killed-") },
        stdin: "pipe",
        stdout: "ignore",
        stderr: "inherit",
      },
    );
    await started();
    orbit.stdin.write("end\n");
    await orbit.stdin.flush();
    await orbit.exited;
    await gone();
  });
