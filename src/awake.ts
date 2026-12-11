import { log, logError } from "./log.ts";
import type { Task } from "./tui/model.ts";

/** Starts the process that holds the machine awake. Tests pass a fake. */
export type StartAwake = (cmd: string[]) => { kill(): void };

const spawn: StartAwake = (cmd) => {
  const p = Bun.spawn(cmd, { stdin: "ignore", stdout: "ignore", stderr: "ignore" });
  // It must never be what keeps Ratchet running.
  p.unref();
  return p;
};

/** Whether Ratchet can keep this machine awake: macOS with caffeinate. */
export const canKeepAwake = (platform: string = process.platform, which: (cmd: string) => string | null = Bun.which) =>
  platform === "darwin" && !!which("caffeinate");

/** Holds the machine awake while any task is working. `on` is the keepAwake setting. */
export function createAwake(opts: { on: boolean; supported?: boolean; start?: StartAwake }) {
  const able = opts.on && (opts.supported ?? canKeepAwake());
  let held: ReturnType<StartAwake> | undefined;
  let stopped = false;
  const release = () => {
    if (!held) return;
    held.kill();
    held = undefined;
    log("engine", "awake_released");
  };
  return {
    /** Takes or releases the hold to match the tasks as they are now. */
    update(tasks: readonly Pick<Task, "status">[]) {
      if (!able || stopped) return;
      if (!tasks.some((t) => t.status === "working")) return release();
      if (held) return;
      try {
        // -w ends it with this process, so a killed Ratchet leaves nothing behind.
        held = (opts.start ?? spawn)(["caffeinate", "-is", "-w", String(process.pid)]);
        log("engine", "awake_held");
      } catch (e) {
        logError("engine", "keep_awake", e);
      }
    },
    /** Releases the hold for good, on quit and on reload. */
    stop() {
      stopped = true;
      release();
    },
  };
}
