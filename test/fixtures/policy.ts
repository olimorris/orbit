import { onTestFinished } from "bun:test";
import { accessOf, type Start } from "../../src/sandbox/access.ts";
import { linuxPlan } from "../../src/sandbox/linux/linux.ts";
import { macPlan } from "../../src/sandbox/mac.ts";
import { machine } from "../../src/sandbox/machine.ts";

/** What a test starts. port: the one of Orbit's own tools. */
type Asked = Partial<Omit<Start, "needs" | "cwd" | "mcp">> & Pick<Start, "needs" | "cwd"> & { port?: number };

/** What srt would be given for this start, with this temp folder: a Mac's, or Linux's in a test that's on Linux. */
export function planFor({ port, ...start }: Asked, tmp = "/t/tmp", held: string[] = []) {
  const mcp = port ? [{ name: "orbit", url: `http://127.0.0.1:${port}/mcp` }] : undefined;
  const access = accessOf({ lock: {}, ...start, mcp });
  const plan = machine.platform === "linux" ? linuxPlan : macPlan;
  return plan(access, { tmp, held, onClose: (close) => onTestFinished(close) });
}

/** The policy alone. */
export const policyFor = (asked: Asked, tmp?: string, held?: string[]) => planFor(asked, tmp, held).policy;
