// What reads macOS's log for a sandboxed session or check never outlives it, or the Orbit that started it. The log is a fake.
import { expect, onTestFinished, spyOn, test } from "bun:test";
import { chmodSync, existsSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { stopRefusals, watchRefusals } from "../src/sandbox/refusals.ts";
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

test("the log reader goes when its session or check ends", async () => {
  const { log, started, gone } = fakeLog();
  const refusals = watchRefusals({ id: "a".repeat(24), log });
  await started();
  refusals.stop();
  await gone();
});

test("every log reader goes when Orbit clears up", async () => {
  const { log, started, gone } = fakeLog();
  watchRefusals({ id: "a".repeat(24), log });
  await started();
  stopRefusals();
  await gone();
});

test("a log reader that reaches its own time limit is started again, until its session ends", async () => {
  const { log, pid, started, gone } = fakeLog();
  const refusals = watchRefusals({ id: "a".repeat(24), log });
  await started();
  const first = pid(),
    { now } = performance;
  const later = spyOn(performance, "now").mockImplementation(() => now.call(performance) + 86_400_000);
  onTestFinished(() => {
    later.mockRestore();
  });
  process.kill(first, "SIGKILL");
  await pollUntil(() => pid() > 0 && pid() !== first);
  refusals.stop();
  await gone();
});

// Each runs in a process that loads nothing else of Orbit's, so no exit handler clears up for it.
for (const [how, end] of [
  ["quits straight after its last check ends", "refusals.stop(); process.exit(0);"],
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
    import { watchRefusals } from ${JSON.stringify(join(import.meta.dir, "../src/sandbox/refusals.ts"))};
    import { machine } from ${JSON.stringify(join(import.meta.dir, "../src/sandbox/system.ts"))};
    machine.platform = "darwin";
    const refusals = watchRefusals({ id: "a".repeat(24), log: ${JSON.stringify(log)} });
    for await (const _ of process.stdin) break;
    ${end}
  `,
      ],
      { stdin: "pipe", stdout: "ignore", stderr: "inherit" },
    );
    await started();
    orbit.stdin.write("end\n");
    await orbit.stdin.flush();
    await orbit.exited;
    await gone();
  });
