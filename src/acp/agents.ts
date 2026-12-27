/**
 * Every agent Orbit runs, in one place. Nothing else names an agent: session.ts, doctor and the config read what an agent
 * is, and what it needs, from here (ADRs 0014 and 0015). To add an agent, add an entry.
 */

import { existsSync, realpathSync } from "node:fs";
import { basename, dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

/**
 * How an agent is kept in bounds: Claude's PreToolUse hook, a sandbox set through its "mode" config option, a hook that allows
 * only reads and Orbit's own tools (src/guard/antigravity.ts), or not at all. A "read-only-hook" agent can only review (ADR 0040).
 */
export type Guard = "hook" | "sandbox" | "read-only-hook" | "none";

export type AgentSpec = {
  /** The name a config file uses: `agent: claude`. */
  label: string;
  /** The command that starts the agent's ACP server. A packaged adapter's first word is its bin name: `agentCommand` swaps in the PATH copy, or else the bundled one. */
  command: string[];
  /** The npm package of the adapter. Pinned exactly in package.json: the bundled fallback and the version Orbit is tested against (ADR 0035). A copy on PATH runs first, and doctor warns when it isn't the pin. None: the command comes from PATH. */
  package?: string;
  guard: Guard;
  /** The ACP protocol version the agent speaks. Default 2. A v1 agent is started with `initialize` at protocolVersion 1 (agentInfo, clientInfo). */
  protocol?: 1 | 2;
  /** The config option ID that sets how hard the agent thinks. */
  effortId: string;
  /** Whether the agent echoes a prompt's user message back, so a turn can be tied to its prompt. */
  echoesPrompt: boolean;
  /** Whether it can keep its own MCP servers in a session Orbit starts. */
  keepsMcp: boolean;
  /** Whether the adapter reads its system prompt, plugins and settings from the new-session request's _meta, as claude-agent-acp does. */
  meta?: boolean;
  /** Whether a stage session can turn on Claude Code plugins, with the guard still holding (ADR 0053). */
  plugins?: boolean;
  /** Environment a lean session adds, such as leaving out connectors. */
  leanEnv?: Record<string, string>;
  /** Whether a normal turn whose last words are a limit message is the agent's usage limit. */
  limitInReply?: boolean;
  /** How doctor finds out the agent is logged in. */
  login: "claude" | "codex" | "gemini" | "antigravity";
};

export const AGENTS = {
  claude: {
    label: "Claude", command: ["claude-agent-acp"], package: "@agentclientprotocol/claude-agent-acp", guard: "hook", effortId: "effort",
    echoesPrompt: true, keepsMcp: true, meta: true, plugins: true, leanEnv: { ENABLE_CLAUDEAI_MCP_SERVERS: "false" }, limitInReply: true, login: "claude",
  },
  codex: {
    label: "Codex", command: ["codex-acp"], package: "@agentclientprotocol/codex-acp", guard: "sandbox", effortId: "reasoning_effort",
    echoesPrompt: false, keepsMcp: true, login: "codex",
  },
  // Gemini CLI 0.72 speaks ACP v1. Its guard stays "none" until a logged-in live session shows a mode, sandbox or hook stops an edit
  // (docs/findings.md, "Gemini (T205)"). Until then every Gemini role fails closed.
  gemini: {
    label: "Gemini", command: ["gemini", "--acp"], protocol: 1, guard: "none", effortId: "effort",
    echoesPrompt: false, keepsMcp: false, login: "gemini",
  },
  // Only a PreToolUse hook stops its edit tool, and it can't hold a shell to owned paths
  // (docs/findings.md, "Antigravity as a reviewer (T208)").
  antigravity: {
    label: "Antigravity", command: ["agy", "acp"], protocol: 1, guard: "read-only-hook", effortId: "thought_level",
    echoesPrompt: false, keepsMcp: false, limitInReply: true, login: "antigravity",
  },
} as const satisfies Record<string, AgentSpec>;

export type AgentKind = keyof typeof AGENTS;

/** The agent a role gets when its config names none. */
export const DEFAULT_AGENT: AgentKind = "claude";

export const agentNames = Object.keys(AGENTS) as AgentKind[];
export const isAgent = (raw: unknown): raw is AgentKind => typeof raw === "string" && Object.hasOwn(AGENTS, raw);
export const spec = (kind: AgentKind): AgentSpec => AGENTS[kind];

/**
 * Why this agent can't take a role, or undefined when its guard doesn't rule the role out. role is SessionOptions.role: only
 * "review" is a reviewer. An agent with no guard at all is refused apart from this.
 */
export function roleRefusal(kind: AgentKind, role: string | undefined): string | undefined {
  const a = spec(kind);
  if (a.guard !== "read-only-hook" || role === "review") return undefined;
  return `${a.label} can only review. Orbit's hook lets it read files and call Orbit's own tools, and gives it no edits and no shell. Only a reviewer can work like that, because its prompt already carries the diff.`;
}

/** The names as a sentence list: "claude, codex or gemini". */
export const agentList = () => `${agentNames.slice(0, -1).join(", ")} or ${agentNames.at(-1)}`;

/** Orbit's own folder: a clone, or the package an npm install unpacked. */
export const ORBIT_ROOT = fileURLToPath(new URL("../../", import.meta.url));

/** The node_modules folder an npm install sits in. Undefined for a clone. */
export function installedIn(root = ORBIT_ROOT): string | undefined {
  for (let dir = dirname(root); dir !== dirname(dir); dir = dirname(dir)) if (basename(dir) === "node_modules") return dir;
  return undefined;
}

/** The node_modules holding a dependency: Orbit's own, or in an npm install the one Orbit sits in, where Bun puts it. */
export function modulesDir(pkg: string, root = ORBIT_ROOT): string {
  const own = join(root, "node_modules");
  const outer = installedIn(root);
  return outer && !existsSync(join(own, pkg, "package.json")) ? outer : own;
}

/** The bundled copy of a packaged adapter's bin, in the .bin beside its package. */
export function bundledBin(kind: AgentKind, root = ORBIT_ROOT): string {
  const { command, package: pkg } = AGENTS[kind] as AgentSpec;
  return join(pkg ? modulesDir(pkg, root) : join(root, "node_modules"), ".bin", command[0]!);
}

const real = (p: string) => { try { return realpathSync(p); } catch { return p; } };

/** A packaged adapter's bin found on PATH, or undefined when there is none or the hit is the bundled copy (as under `bun run`). */
export function pathBin(kind: AgentKind, path: string | undefined = process.env.PATH, root = ORBIT_ROOT): string | undefined {
  if (!(AGENTS[kind] as AgentSpec).package || !path) return undefined;
  const found = Bun.which(AGENTS[kind].command[0], { PATH: path });
  if (!found) return undefined;
  const bundled = bundledBin(kind, root);
  return found === bundled || real(found) === real(bundled) ? undefined : found;
}

/**
 * The command that starts an agent. A packaged adapter runs the bin on PATH when there is one, so a global upgrade needs no new Orbit,
 * and the bundled copy otherwise, so it runs whatever the cwd (ADR 0035). An agent with no package runs its plain command.
 */
export function agentCommand(kind: AgentKind, path: string | undefined = process.env.PATH): string[] {
  const { command, package: pkg } = AGENTS[kind] as AgentSpec;
  if (!pkg) return [...command];
  return [pathBin(kind, path) ?? bundledBin(kind), ...command.slice(1)];
}
