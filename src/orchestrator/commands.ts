import { findCommand, keepsAgentMcp, type McpServer } from "../acp/session.ts";
import { addMcpServer, serversFor, setAgentMcpServers, type Settings } from "../config/workflow.ts";
import { log, logError } from "../log.ts";
import type { Model } from "../tui/model.ts";
import type { Conversation, Refusal } from "./conversation.ts";

type Options = {
  repo: string;
  home: string;
  model: Model;
  conversation: Conversation;
  /** The orchestrator's settings, read as they stand each time. */
  settings: Settings["orchestrator"];
  /** The top-level MCP servers, for every role. */
  allServers: Settings["allServers"];
  /** Reads again whether the empty chat points to /setup. */
  showSetupHint: () => void;
  note: (text: string, tone?: Parameters<Model["notice"]>[1]) => void;
};

/** The words of a command line. Quotes keep a word with spaces together. */
const words = (line: string) =>
  [...line.matchAll(/(?:"[^"]*"|'[^']*'|[^\s"']|["'])+/g)].map(([w]) =>
    w.replace(/"([^"]*)"|'([^']*)'/g, (_, a, b) => a ?? b),
  );

const MCP_USAGE =
  "Usage: /mcp add <name> <url>, /mcp add <name> <command> [args...], or /mcp agent on|off. /mcp lists them.";

/** /new, /clear, /resume and /mcp. Each says what differs, and the conversation refuses it or starts the new session. */
export function chatCommands(o: Options) {
  const { repo, home, model, conversation, settings, note } = o;

  // The servers you added. ACP takes them only when a session starts, so adding one starts a new session.
  let servers: McpServer[] = settings.mcpServers ?? [];
  // Names saved by /mcp add this session. They replace a top-level server of the same name.
  const added = new Set<string>();
  // What the orchestrator's session gets: every top-level server for its role, plus orchestrator.mcpServers.
  const orchestratorServers = (): McpServer[] => [
    ...serversFor(o.allServers, "orchestrator").filter((s) => !added.has(s.name)),
    ...servers.filter((s) => added.has(s.name)),
  ];
  // Whether it keeps the agent's own MCP servers too. Only the orchestrator's session ever gets this.
  let agentMcp = settings.useAgentsOwnMcpServers ?? false;

  /** /new, or /clear: a fresh orchestrator session, with the prompt and tools of the code now running. */
  const newCommand = (name: "new" | "clear" = "new") => {
    const change = conversation.change({
      demo: "The demo can't start a new conversation.",
      reloading: `Run /${name}`,
      busy: "it keeps this conversation",
    });
    if (!change) return;
    log("engine", "orchestrator_new");
    o.showSetupHint();
    change.start({ chat: "new" });
  };

  const RESUME: Refusal = {
    demo: "The demo can't resume a conversation.",
    reloading: "Run /resume",
    busy: "it keeps this conversation",
  };

  /** /resume opens a picker of this agent's past orchestrator conversations. Enter in it calls resumeSession. */
  const resumeCommand = () => {
    if (conversation.change(RESUME)) model.openResumePicker(conversation.pastChats());
  };

  /** Switches to a past conversation by its agent session ID: its chat comes back and the orchestrator resumes its context. */
  const resumeSession = (acp: string) => conversation.change(RESUME)?.start({ chat: "past", acp });

  /** /mcp agent on|off. Like adding a server, it saves to your config and starts a fresh orchestrator session. */
  const agentMcpCommand = (value?: string, extra?: string) => {
    const refuse = (why: string) => note(why, "bad");
    if ((value !== "on" && value !== "off") || extra !== undefined) return refuse(MCP_USAGE);
    const on = value === "on";
    const change = conversation.change({
      demo: "The demo can't change MCP servers.",
      reloading: "Change it",
      busy: "the setting wasn't changed",
    });
    if (!change) return;
    if (on === agentMcp) return note(`The agent's own MCP servers are already ${value}.`);
    // Saved, it would stop the orchestrator starting, now and on every later launch.
    if (on && !keepsAgentMcp(settings.agent))
      return refuse(`${settings.agent} can't keep its own MCP servers, so the setting wasn't changed.`);
    try {
      setAgentMcpServers(repo, on, home);
    } catch (e) {
      logError("engine", "mcp_agent", e);
      return refuse(`Couldn't change the setting: ${e instanceof Error ? e.message : e}`);
    }
    agentMcp = on;
    log("engine", "mcp_agent", { on });
    change.start({
      chat: "stays",
      notice: `The agent's own MCP servers are ${value}. The orchestrator starts a fresh conversation ${on ? "to get them" : "without them"}.`,
    });
  };

  /**
   * /mcp in the chat. args is what follows it: nothing lists the added servers, "add <name> <target...>" saves one
   * and starts a fresh orchestrator session that has it, and "agent on|off" sets whether it keeps the agent's own.
   * It runs without a pause up to the restart, so no turn can start in between.
   */
  const mcpCommand = (args = "") => {
    const [verb, serverName, target, ...rest] = words(args);
    const refuse = (why: string) => note(why, "bad");
    if (verb === "agent") return agentMcpCommand(serverName, target);
    if (!verb) {
      note(`The agent's own MCP servers are ${agentMcp ? "on" : "off"}.`);
      if (!servers.length) return note("No MCP servers added. " + MCP_USAGE);
      for (const s of servers)
        note(`MCP server ${s.name}: ${s.url || [s.command, ...((s as { args?: string[] }).args ?? [])].join(" ")}`);
      return;
    }
    if (verb !== "add" || !serverName || !target) return refuse(MCP_USAGE);
    if (serverName.toLowerCase() === "orbit")
      return refuse(`The name "${serverName}" is Orbit's own server. Pick another.`);
    const isUrl = /^https?:\/\//i.test(target);
    if (isUrl && rest.length) return refuse(MCP_USAGE);
    const change = conversation.change({
      demo: "The demo can't add MCP servers.",
      reloading: "Add the server",
      busy: `${serverName} wasn't added`,
    });
    if (!change) return;
    // A command that isn't there would be left out of every session.
    if (!isUrl && !findCommand(target, repo))
      return refuse(`There's no command "${target}", so ${serverName} wasn't added.`);
    const server: McpServer = isUrl
      ? { name: serverName, url: target }
      : { name: serverName, command: target, args: rest };
    try {
      servers = addMcpServer(repo, server, home);
      added.add(server.name);
    } catch (e) {
      logError("engine", "mcp_add", e);
      return refuse(`Couldn't add ${serverName}: ${e instanceof Error ? e.message : e}`);
    }
    log("engine", "mcp_added", { name: serverName });
    change.start({
      chat: "stays",
      notice: `Added the MCP server ${serverName}. The orchestrator starts a fresh conversation to get it.`,
    });
  };

  return {
    newCommand,
    resumeCommand,
    resumeSession,
    mcpCommand,
    /** The MCP servers a session started now gets, less Orbit's own. */
    servers: orchestratorServers,
    /** Whether a session started now keeps the agent's own MCP servers. */
    agentMcp: () => agentMcp,
  };
}
