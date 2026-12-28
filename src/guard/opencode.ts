import { randomBytes } from "node:crypto";
import { REVIEWER_TOOLS, type Confined } from "./reviewer.ts";

/**
 * The guard for OpenCode, which can define an agent and what it may do in its config. Orbit defines one that can read,
 * search and call Orbit's own tools, and nothing else. OpenCode doesn't offer it a tool its permissions deny.
 */

/**
 * The agent's name is random, so no config can add permissions to it by naming it. The project's own config is off: its
 * tools and plugins are code that OpenCode runs as it starts, before any permission applies.
 */
export function lockedAgent(): Confined & { mode: string } {
  const name = `orbit-${randomBytes(6).toString("hex")}`;
  // The last rule that matches wins, so the denial comes first.
  const permission = { "*": "deny", read: "allow", grep: "allow", glob: "allow", list: "allow", ...Object.fromEntries(REVIEWER_TOOLS.map((t) => [`orbit_${t}`, "allow"])) };
  return {
    mode: name,
    args: ["--pure"],
    env: {
      OPENCODE_DISABLE_PROJECT_CONFIG: "1",
      OPENCODE_CONFIG_CONTENT: JSON.stringify({ permission, default_agent: name, agent: { [name]: { mode: "primary", description: "Orbit's reviewer", permission } } }),
    },
  };
}
