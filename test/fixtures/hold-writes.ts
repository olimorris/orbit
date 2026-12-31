import { writeFileSync } from "node:fs";
import { open } from "node:fs/promises";
import { cpus } from "node:os";
import { join } from "node:path";

const releaseFile = (dir: string) => join(dir, "release");

/** Lets go of the writes that holdBackgroundWrites holds for this folder. It doesn't wait for them to land. */
export function releaseHeldWrites(dir: string) {
  writeFileSync(releaseFile(dir), "");
}

/**
 * Keeps every background file write in this process waiting until releaseHeldWrites is called. It opens a named pipe
 * more times than Bun has threads, and each open is stuck until another process opens the pipe's other end. On release,
 * that process first appends otherLine to the log, as Orbit's other process would. It's a process of its own because the
 * caller may be blocked by then, and it ends by itself once this one has gone. Returns a function that cleans up.
 */
export function holdBackgroundWrites(dir: string, file: string, otherLine: string) {
  const pipe = join(dir, "pipe");
  Bun.spawnSync(["mkfifo", pipe]);
  const opens = Array.from({ length: cpus().length * 4 }, () => open(pipe, "r"));
  const script = `
    caller_is_alive() { kill -0 "$PPID" 2>/dev/null; }
    while [ ! -e "$3" ]; do caller_is_alive || exit; sleep 0.01; done
    echo "$2" >> "$1"
    exec 3<>"$0"
    while caller_is_alive; do sleep 0.01; done
  `;
  const other = Bun.spawn(["sh", "-c", script, pipe, file, otherLine, releaseFile(dir)], {
    stdio: ["ignore", "ignore", "ignore"],
  });
  return async () => {
    releaseHeldWrites(dir);
    for (const handle of await Promise.all(opens)) await handle.close();
    other.kill();
  };
}
