/** The tools on Orbit's MCP server a reviewer may call. Spelled out, because a pattern would also match a server with a name like "orbit_files". */
export const REVIEWER_TOOLS = ["submit_verdict", "report_blocked", "report_progress", "knowledge_search", "knowledge_read", "knowledge_add"];

/** What starts an agent with only a reviewer's tools, for one process. */
export type Confined = {
  args: string[];
  env: Record<string, string>;
  /** The agent the session's mode has to show before it gets any work. */
  mode?: string;
};
