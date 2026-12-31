import { open } from "node:fs/promises";
import { cpus } from "node:os";
import { join } from "node:path";

/**
 * Keeps every background file write in this process waiting, for 0.3 seconds. It opens a named pipe more times than Bun
 * has threads, and each open is stuck until another process opens the pipe's other end. That process first appends
 * otherLine to the log, as Orbit's other process would. Returns a function that cleans up.
 */
export function holdBackgroundWrites(dir: string, file: string, otherLine: string) {
  const pipe = join(dir, "pipe");
  Bun.spawnSync(["mkfifo", pipe]);
  const opens = Array.from({ length: cpus().length * 4 }, () => open(pipe, "r"));
  const script = 'sleep 0.3; echo "$2" >> "$1"; exec 3<>"$0"; sleep 5';
  const other = Bun.spawn(["sh", "-c", script, pipe, file, otherLine], { stdio: ["ignore", "ignore", "ignore"] });
  return async () => {
    for (const handle of await Promise.all(opens)) await handle.close();
    other.kill();
  };
}
