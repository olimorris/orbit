import type { SandboxSystem } from "./interface.ts";

/** What stands in for a system the sandbox hasn't been tested on. Nothing starts inside it there. */
export const untested: SandboxSystem = {
  check: async () => ({ works: false, reason: "platform", why: "it hasn't been tested on this system yet" }),
  start() {
    throw new Error("The sandbox hasn't been tested on this system yet, so Orbit starts nothing in it.");
  },
  gaps: () => [],
  looksRefused: () => false,
  leftovers: () => [],
  explain: () => undefined,
};
