import type { SessionOptions } from "../../src/acp/session.ts";

/** What a fake stage agent does with the MCP link Orbit gave its session: calls a tool over HTTP, as a real agent would. */
export async function callTool(
  o: Pick<SessionOptions, "mcp">,
  name: string,
  args: object,
): Promise<{ text: string; isError: boolean }> {
  const url = o.mcp?.find((s) => s.name === "orbit")?.url;
  if (!url) throw new Error("the session got no orbit MCP link");
  const r = await rpc(url, "tools/call", { name, arguments: args });
  return r.error
    ? { text: r.error.message, isError: true }
    : { text: r.result.content.map((c: { text: string }) => c.text).join(""), isError: !!r.result.isError };
}

/** One JSON-RPC call to an MCP URL. */
export async function rpc(url: string, method: string, params: object = {}): Promise<any> {
  return (await fetch(url, { method: "POST", body: JSON.stringify({ jsonrpc: "2.0", id: 1, method, params }) })).json();
}

/** A spec that passes submit_spec with the default template: every heading, and the owned paths in backticks. */
export const specMarkdown = (owned: string[], body = "Make it.") =>
  `# Task\n\n## What to build\n${body}\n\n## Acceptance criteria\n1. It works.\n\n## Owned paths\n${owned.map((p) => `- \`${p}\``).join("\n")}\n\n## Out of scope\n- Nothing else.\n`;

/** The owned paths in a spec agent's first prompt ("Rough owned paths: a, b"), so a fake can submit a spec that keeps them. */
export const ownedFrom = (prompt: string) => prompt.match(/Rough owned paths: (.*)/)?.[1]?.split(", ") ?? ["src"];

/** The arguments of a verdict. */
export const verdictArgs = (verdict: "approve" | "changes" = "approve", extra: object = {}) => ({
  verdict,
  risk: "low",
  summary: "ok",
  findings: verdict === "changes" ? ["src/a.ts:1 fix it"] : [],
  ...extra,
});

/** What a fake spec agent writes in its spec: the brief from its first prompt, or the whole prompt (a reply) when it has none. The template in a first prompt has its own "Owned paths" heading, which would hide the real one. */
export const briefOf = (prompt: string) => prompt.match(/## Brief\n([\s\S]*?)\n\nRough owned paths/)?.[1] ?? prompt;
