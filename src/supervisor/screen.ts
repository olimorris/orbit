// The terminal while no reloadable part has it (ADR 0078). On a reload the old one is ended with the screen still up, and
// the new one draws over it. If none does, the supervisor puts the terminal back as it was.
import { closeSync, constants, openSync, readSync, writeSync } from "node:fs";

/** Tells the child about the screen: "keeps" when the supervisor can look after it, "kept" when one is up now. */
export const SCREEN_ENV = "ORBIT_SCREEN";
/** With "kept": the terminal's settings from before Orbit, as `stty -g` gives them. The child only ever sees them raw. */
export const TTY_ENV = "ORBIT_TTY";

/** Pops every kitty keyboard mode, since each reload pushes one, then leaves the alternate screen. */
export const LEAVE_SCREEN = "\x1b[<99u\x1b[?1049l";

/**
 * What OpenTUI writes when it closes, for when it couldn't: shows the cursor, turns off mouse reports, bracketed paste
 * and theme reports, and clears the program status and the cursor's colour and shape.
 */
const RESTORE =
  "\x1b[?2026l\x1b]7501;state=clear\x1b\\\x1b[0m\x1b]22;\x1b\\\x1b[>4;0m\x1b[?1003l\x1b[?1002l\x1b[?1000l\x1b[?1006l\x1b[?2004l" +
  LEAVE_SCREEN +
  "\x1b[?2031l\x1b[?2027l\x1b]112\x07\x1b[0 q\x1b[?25h";

/** Writes to the terminal at once. One that has gone, or takes no more, never stops Orbit. */
export function writeTerminal(text: string | Uint8Array, fd = 1) {
  let left = typeof text === "string" ? Buffer.from(text) : text;
  try {
    while (left.length) left = left.subarray(writeSync(fd, left));
  } catch {}
}

/** Sets the terminal's own settings, such as whether it echoes what's typed. */
export function setTty(settings: string) {
  try {
    Bun.spawnSync(["stty", settings], { stdin: "inherit", stdout: "ignore", stderr: "ignore" });
  } catch {}
}

/** Drops what's been typed and not read, so none of it reaches the shell. Only works while the terminal is raw. */
function dropTyped() {
  let fd: number | undefined;
  try {
    fd = openSync("/dev/tty", constants.O_RDONLY | constants.O_NONBLOCK);
    const bytes = Buffer.alloc(4096);
    while (readSync(fd, bytes) > 0);
  } catch {
    // Nothing left to read, or no terminal.
  } finally {
    if (fd !== undefined) closeSync(fd);
  }
}

/** Notes the terminal's settings before any child has it. */
export function openTerminal() {
  let settings = "";
  try {
    settings = Bun.spawnSync(["stty", "-g"], { stdin: "inherit", stdout: "pipe", stderr: "ignore" })
      .stdout.toString()
      .trim();
  } catch {}
  /** The settings only. A child that started on a raw terminal leaves it raw, however cleanly it quits. */
  const cook = () => {
    dropTyped();
    setTty(settings || "sane");
  };
  return {
    settings,
    cook,
    /** All of it: the shell's screen, with no mode of Orbit's left on. */
    restore() {
      writeTerminal(RESTORE);
      cook();
    },
  };
}
