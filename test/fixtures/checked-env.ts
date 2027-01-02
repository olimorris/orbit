import type { Env } from "../../src/sandbox/interface.ts";
import { checkedRuntimes } from "../../src/sandbox/srt.ts";

/** An environment that a check has passed for, for a test that only looks at what would start. No such program is there. */
export function checkedEnv(): Env {
  const env: Env = {};
  checkedRuntimes.set(env, { node: "node", cli: "srt", folders: [] });
  return env;
}
