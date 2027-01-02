import { realpathSync } from "node:fs";
import type { Env } from "../interface.ts";
import { machine } from "../machine.ts";

/** What srt looks for on PATH on Linux, and the package each is in. */
const PROGRAMS = [
  ["bwrap", "bubblewrap"],
  ["socat", "socat"],
  ["rg", "ripgrep"],
] as const;

/** Where a program is on PATH, with links followed. */
export function findProgram(program: string, env: Env = process.env): string | undefined {
  const at = Bun.which(program, { PATH: machine.path ?? env.PATH ?? "" });
  try {
    return at ? realpathSync(at) : undefined;
  } catch {
    return undefined;
  }
}

/** The packages whose program isn't there. find: where a program is, when it's there. */
export const missingPackages = (find: (program: string) => string | undefined) =>
  PROGRAMS.filter(([program]) => !find(program)).map(([, name]) => name);
