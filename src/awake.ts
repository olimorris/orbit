import { log, logError } from "./log.ts";
import type { Task } from "./tui/model.ts";

/** Starts the process that holds the machine awake. Tests pass a fake. */
export type StartAwake = (cmd: string[]) => { kill(): void; exited: Promise<unknown> };

/** What keeping awake needs to know about the machine. Tests pass a fake. */
export type AwakeSystem = {
  platform: string;
  which(cmd: string): string | null;
  /** Runs a short command to its end, and never throws. */
  run(cmd: string[]): Promise<{ ok: boolean; out: string }>;
};

/** A hold on the machine that lasts until it's released. */
type Hold = { release(): void };

const RUN_TIMEOUT_MS = 5000;

const spawn: StartAwake = (cmd) => {
  const p = Bun.spawn(cmd, { stdin: "ignore", stdout: "ignore", stderr: "ignore" });
  // It must never be what keeps Orbit running.
  p.unref();
  return p;
};

const thisSystem: AwakeSystem = {
  platform: process.platform,
  which: Bun.which,
  async run(cmd) {
    try {
      // systemd-inhibit can only ask for a password when stdin is a terminal.
      const p = Bun.spawn(cmd, { stdin: "ignore", stdout: "pipe", stderr: "ignore", timeout: RUN_TIMEOUT_MS });
      p.unref();
      const out = await new Response(p.stdout).text();
      return { ok: (await p.exited) === 0, out };
    } catch {
      return { ok: false, out: "" };
    }
  },
};

/** Whether this machine has the tool Orbit keeps it awake with. On Linux, the system can still refuse. */
export function hasAwakeTool({ platform, which }: Pick<AwakeSystem, "platform" | "which"> = thisSystem) {
  if (platform === "darwin") return !!which("caffeinate");
  if (platform === "linux") return !!which("systemd-inhibit");
  return false;
}

/** Best first. Over SSH, systemd refuses a sleep lock and allows an idle one. */
const SYSTEMD_LOCKS = ["sleep:idle", "idle"];

/**
 * The systemd-inhibit command, up to the command it wraps, for the best lock the system allows. Undefined when it
 * refuses them all. It takes each lock for a moment to find out.
 */
async function allowedInhibitCommand(run: AwakeSystem["run"]): Promise<string[] | undefined> {
  const help = await run(["systemd-inhibit", "--help"]);
  // Without the help there's no telling whether an attempt could ask for a password, so none is made.
  if (!help.ok) return undefined;
  // From v257 it can ask for a password unless told not to. Older versions never ask, and fail on the option.
  const neverAsk = help.out.includes("--no-ask-password") ? ["--no-ask-password"] : [];
  for (const lock of SYSTEMD_LOCKS) {
    const inhibit = [
      "systemd-inhibit",
      ...neverAsk,
      `--what=${lock}`,
      "--mode=block",
      "--who=Orbit",
      "--why=A task is working",
    ];
    const attempt = await run([...inhibit, "true"]);
    if (attempt.ok) return inhibit;
  }
  return undefined;
}

/** Why Orbit can't keep this machine awake, as a sentence, or undefined when it can. */
export async function keepAwakeProblem(system: AwakeSystem = thisSystem): Promise<string | undefined> {
  if (system.platform !== "linux") {
    return hasAwakeTool(system) ? undefined : "It needs macOS and caffeinate.";
  }
  if (!hasAwakeTool(system)) return "systemd-inhibit isn't installed.";
  const inhibit = await allowedInhibitCommand(system.run);
  return inhibit ? undefined : "The system refused to let Orbit hold it awake.";
}

function holdWithCaffeinate(start: StartAwake): Hold {
  // -w ends it with this process, so a killed Orbit leaves nothing behind.
  const caffeinate = start(["caffeinate", "-is", "-w", String(process.pid)]);
  log("engine", "awake_held");
  return {
    release() {
      caffeinate.kill();
      log("engine", "awake_released");
    },
  };
}

/** Returns at once and takes the lock in the background. A refusal is only logged. */
function holdWithSystemd(start: StartAwake, run: AwakeSystem["run"]): Hold {
  let released = false;
  let inhibitor: ReturnType<StartAwake> | undefined;

  const take = async () => {
    const inhibit = await allowedInhibitCommand(run);
    if (released) return;
    if (!inhibit) {
      log("engine", "awake_refused", { reason: "the system allowed no lock, so nothing holds the machine awake" });
      return;
    }
    // The lock lasts as long as the command it wraps. This one ends with Orbit, even when Orbit is killed.
    const started = start([...inhibit, "tail", `--pid=${process.pid}`, "-f", "/dev/null"]);
    inhibitor = started;
    log("engine", "awake_held", { command: inhibit });
    await started.exited;
    if (released) return;
    inhibitor = undefined;
    log("engine", "awake_ended", { reason: "systemd-inhibit ended early, so nothing holds the machine awake" });
  };
  take().catch((e) => logError("engine", "keep_awake", e));

  return {
    release() {
      released = true;
      if (!inhibitor) return;
      inhibitor.kill();
      log("engine", "awake_released");
    },
  };
}

/** Holds the machine awake while any task is working. `on` is the keepAwake setting. */
export function createAwake(opts: { on: boolean; system?: AwakeSystem; start?: StartAwake }) {
  const system = opts.system ?? thisSystem;
  const start = opts.start ?? spawn;
  const able = opts.on && hasAwakeTool(system);
  // A refused hold stays here too, so Orbit doesn't ask again while the same tasks work.
  let hold: Hold | undefined;
  let stopped = false;
  const release = () => {
    hold?.release();
    hold = undefined;
  };
  return {
    /** Takes or releases the hold to match the tasks as they are now. */
    update(tasks: readonly Pick<Task, "status">[]) {
      if (!able || stopped) return;
      if (!tasks.some((t) => t.status === "working")) return release();
      if (hold) return;
      try {
        hold = system.platform === "linux" ? holdWithSystemd(start, system.run) : holdWithCaffeinate(start);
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
