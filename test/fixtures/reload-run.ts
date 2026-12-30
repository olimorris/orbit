// Drives reload-app.ts in a pseudo-terminal, and keeps everything it writes.
import { existsSync, mkdirSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { terminal } from "./terminal.ts";
import { tempDir } from "../temp.ts";

const COLUMNS = 100,
  ROWS = 30;
/** Local modes in termios, which macOS and Linux number differently. */
const ECHO = 0x8,
  ICANON = process.platform === "darwin" ? 0x100 : 0x2;

/** Whether a program can be given a terminal here. A sandbox may refuse one. */
export function hasPty(): boolean {
  try {
    const p = Bun.spawn(["true"], { terminal: { cols: 10, rows: 5, data() {} } });
    p.kill();
    return true;
  } catch {
    return false;
  }
}

/** Orbit in a terminal of its own, on a fresh repo. `view` is a saved place that's there before it starts. before: puts files in the repo first. */
export function runOrbit(view?: object, before?: (repo: string) => void) {
  const repo = realpathSync(tempDir("rs-"));
  const git = Bun.spawnSync(
    [
      "sh",
      "-c",
      "git init -q -b main . && git config user.email a@b.c && git config user.name a && mkdir .orbit && git commit -q --allow-empty -m x",
    ],
    { cwd: repo },
  );
  if (git.exitCode !== 0) throw new Error(git.stderr.toString());
  const viewFile = join(repo, ".orbit/state/view.json");
  if (view) {
    mkdirSync(join(repo, ".orbit/state"));
    writeFileSync(viewFile, JSON.stringify(view));
  }
  before?.(repo);
  const screen = terminal(COLUMNS, ROWS);
  /** Every write, with when it came. */
  const writes: { at: number; bytes: string }[] = [];
  const decoder = new TextDecoder();
  const child = Bun.spawn([process.execPath, fileURLToPath(new URL("reload-app.ts", import.meta.url)), repo], {
    // It makes a folder of its own there, and never deletes it.
    env: { ...process.env, TERM: "xterm-256color", TMPDIR: tempDir("rt-") },
    terminal: {
      cols: COLUMNS,
      rows: ROWS,
      data(_, chunk) {
        const bytes = decoder.decode(chunk, { stream: true });
        writes.push({ at: performance.now(), bytes });
        screen.write(bytes);
      },
    },
  });
  const until = async (what: string, met: () => boolean, ms = 45_000) => {
    const end = performance.now() + ms;
    while (!met()) {
      if (performance.now() > end) throw new Error(`Never saw ${what}. The screen:\n${screen.text()}`);
      await Bun.sleep(5);
    }
  };
  /** Waits until nothing has been written for a while. */
  const quiet = () => until("a still screen", () => performance.now() - (writes.at(-1)?.at ?? 0) > 400);
  const type = (keys: string) => void child.terminal!.write(keys);
  const events = () => {
    try {
      return readFileSync(join(repo, ".orbit/state/log.jsonl"), "utf8")
        .trim()
        .split("\n")
        .map((l) => JSON.parse(l) as Record<string, any>);
    } catch {
      return [];
    }
  };
  /** The entries in Orbit's log for one event. */
  const logged = (event: string) => events().filter((e) => e.event === event);
  const command = async (name: string) => {
    type(name);
    await until("the command typed", () => screen.text().includes(name));
    await Bun.sleep(100);
    type("\r");
  };
  return {
    repo,
    screen,
    writes,
    child,
    until,
    quiet,
    type,
    logged,
    /** Whether the terminal is as a shell needs it: echoing, by the line, off the alternate screen and with no mouse or paste reports. */
    normal: () =>
      !!(child.terminal!.localFlags & ECHO) &&
      !!(child.terminal!.localFlags & ICANON) &&
      !screen.onAlt &&
      !["1000", "1002", "1003", "1006", "2004"].some((m) => screen.modes.has(m)),
    /** Sends a message and waits for the end of its reply. */
    async say(text: string, answer: string) {
      type(text);
      await until("the message typed", () => screen.text().includes(text));
      type("\r");
      await until(answer, () => screen.text().includes(answer));
      await quiet();
    },
    /** Adds or removes one of the files reload-app.ts looks for. */
    file: (name: string) => writeFileSync(join(repo, name), ""),
    noFile: (name: string) => rmSync(join(repo, name)),
    /** Whether a saved place is still there. */
    left: () => existsSync(viewFile),
    resize(columns: number, rows: number) {
      screen.resize(columns, rows);
      child.terminal!.resize(columns, rows);
    },
    command,
    /** Reloads, and waits until the new Orbit's own screen is up. */
    async reload(during?: () => Promise<void>) {
      const before = logged("reload_drawn").length;
      await command("/reload");
      await during?.();
      await until("the new Orbit drawn", () => logged("reload_drawn").length > before);
      await quiet();
    },
    async [Symbol.asyncDispose]() {
      child.kill("SIGTERM");
      await Promise.race([child.exited, Bun.sleep(3000)]);
      child.kill("SIGKILL");
    },
  };
}
