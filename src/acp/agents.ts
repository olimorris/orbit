/**
 * Every agent Ratchet runs, in one place. Nothing else names an agent: session.ts, doctor and the config read what an agent
 * is, and what it needs, from here (ADRs 0014 and 0015). To add an agent, add an entry.
 */

/** How an agent is kept to its owned paths: Claude's PreToolUse hook, a sandbox set through its "mode" config option, or not at all. */
export type Guard = "hook" | "sandbox" | "none";

export type AgentSpec = {
  /** The name a config file uses: `agent: claude`. */
  label: string;
  /** The command that starts the agent's ACP server. A packaged adapter's first word is its bin in node_modules/.bin, run from Ratchet's folder. */
  command: string[];
  /** The npm package of the adapter. Pinned exactly in package.json, and doctor fails when the installed version isn't the pin. None: the command comes from PATH. */
  package?: string;
  guard: Guard;
  /** The config option ID that sets how hard the agent thinks. */
  effortId: string;
  /** Whether the agent echoes a prompt's user message back, so a turn can be tied to its prompt. */
  echoesPrompt: boolean;
  /** Whether it can keep its own MCP servers in a session Ratchet starts. */
  keepsMcp: boolean;
  /** Whether the adapter reads its system prompt, plugins and settings from the new-session request's _meta, as claude-agent-acp does. */
  meta?: boolean;
  /** Environment a lean session adds, such as leaving out connectors. */
  leanEnv?: Record<string, string>;
  /** Whether a normal turn ending with a limit message is the agent's usage limit. */
  limitInReply?: boolean;
  /** How doctor finds out the agent is logged in. */
  login: "claude" | "codex" | "gemini";
};

export const AGENTS = {
  claude: {
    label: "Claude", command: ["claude-agent-acp"], package: "@agentclientprotocol/claude-agent-acp", guard: "hook", effortId: "effort",
    echoesPrompt: true, keepsMcp: true, meta: true, leanEnv: { ENABLE_CLAUDEAI_MCP_SERVERS: "false" }, limitInReply: true, login: "claude",
  },
  codex: {
    label: "Codex", command: ["codex-acp"], package: "@agentclientprotocol/codex-acp", guard: "sandbox", effortId: "reasoning_effort",
    echoesPrompt: false, keepsMcp: true, login: "codex",
  },
  // Gemini CLI 0.72 speaks ACP protocol v1 with no config options, and has no hook Ratchet can set, so it can't be kept in bounds yet (docs/findings.md).
  gemini: {
    label: "Gemini", command: ["gemini", "--acp"], guard: "none", effortId: "effort",
    echoesPrompt: false, keepsMcp: false, login: "gemini",
  },
} as const satisfies Record<string, AgentSpec>;

export type AgentKind = keyof typeof AGENTS;

/** The agent a role gets when its config names none. */
export const DEFAULT_AGENT: AgentKind = "claude";

export const agentNames = Object.keys(AGENTS) as AgentKind[];
export const isAgent = (raw: unknown): raw is AgentKind => typeof raw === "string" && Object.hasOwn(AGENTS, raw);
export const spec = (kind: AgentKind): AgentSpec => AGENTS[kind];

/** The names as a sentence list: "claude, codex or gemini". */
export const agentList = () => `${agentNames.slice(0, -1).join(", ")} or ${agentNames.at(-1)}`;

/** The command that starts an agent: a packaged adapter's bin installed beside Ratchet, so it runs whatever the cwd. */
export function agentCommand(kind: AgentKind): string[] {
  const { command, package: pkg } = AGENTS[kind] as AgentSpec;
  if (!pkg) return [...command];
  return [new URL(`../../node_modules/.bin/${command[0]}`, import.meta.url).pathname, ...command.slice(1)];
}
