import { REVIEWER_TOOLS, type Confined } from "./reviewer.ts";

/**
 * The guard for Copilot CLI: a list of the only tools the model gets, which can read, search and call Orbit's own. Its
 * --deny-tool rules aren't enough, because a repo's own hook can approve a call they deny. A hook can't add a tool.
 */
export function toolList(): Confined {
  return {
    args: [
      `--available-tools=${["view", "grep", "glob", ...REVIEWER_TOOLS.map((t) => `orbit-${t}`)].join(",")}`,
      // It asks before each MCP call, under a title that doesn't name the server, so Orbit's own are allowed up front.
      ...REVIEWER_TOOLS.map((t) => `--allow-tool=orbit(${t})`),
      "--disable-builtin-mcps",
    ],
    // "true" in the user's own environment would trust any repo's config and approve every call.
    env: { COPILOT_ALLOW_ALL: "false" },
  };
}
