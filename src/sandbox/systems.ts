import type { Env, Health, SandboxSystem } from "./interface.ts";
import { linux } from "./linux/linux.ts";
import { mac } from "./mac.ts";
import { machine } from "./machine.ts";
import { untested } from "./untested.ts";

/** Every system the sandbox runs on, by Node's name for it. A new one is a file that fills in `SandboxSystem`, and a line here. */
const SYSTEMS: { [platform: string]: SandboxSystem | undefined } = {
  darwin: mac,
  linux,
};

/** The system Orbit is on. Ask at each use, and never keep it from an import, because tests change it. */
export const sandboxSystem = (): SandboxSystem => SYSTEMS[machine.platform] ?? untested;

/**
 * Whether a session's sandbox can be on. Only decide.ts calls it, for sessions, checks and doctor alike.
 * off: why the user's config turns it off here, when it does. sites: every one the session may reach (reachOf).
 */
export async function checkSandbox(
  env: Env = process.env,
  off?: string,
  sites: string[] | "any" = [],
): Promise<Health> {
  const system = SYSTEMS[machine.platform];
  // That's the reason there, whatever the user's settings say.
  if (!system) return untested.check(sites, env);
  if (off) {
    return { works: false, reason: "off", why: off, fix: "Take the repo off that list, or use another agent here." };
  }
  return system.check(sites, env);
}
