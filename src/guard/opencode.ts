import { randomBytes } from "node:crypto";

/**
 * The guard for OpenCode, which can define an agent and what it may do in its config. Orbit defines one that can read,
 * search and call Orbit's own tools, and nothing else. OpenCode doesn't offer it a tool its permissions deny.
 */

/** The tools on Orbit's MCP server a reviewer may call. Spelled out, because "orbit_*" would also match a server called "orbit_files". */
const ORBIT_TOOLS = ["submit_verdict", "report_blocked", "report_progress", "knowledge_search", "knowledge_read", "knowledge_add"];

export type LockedAgent = {
  /** The agent's name, which the session's mode has to show before it gets any work. */
  name: string;
  /** What starts OpenCode with it, for this process only. */
  args: string[];
  env: Record<string, string>;
};

/**
 * The agent's name is random, so no config can add permissions to it by naming it. The project's own config is off: its
 * tools and plugins are code that OpenCode runs as it starts, before any permission applies.
 */
export function lockedAgent(): LockedAgent {
  const name = `orbit-${randomBytes(6).toString("hex")}`;
  // The last rule that matches wins, so the denial comes first.
  const permission = { "*": "deny", read: "allow", grep: "allow", glob: "allow", list: "allow", ...Object.fromEntries(ORBIT_TOOLS.map((t) => [`orbit_${t}`, "allow"])) };
  return {
    name,
    args: ["--pure"],
    env: {
      OPENCODE_DISABLE_PROJECT_CONFIG: "1",
      OPENCODE_CONFIG_CONTENT: JSON.stringify({ permission, default_agent: name, agent: { [name]: { mode: "primary", description: "Orbit's reviewer", permission } } }),
    },
  };
}
