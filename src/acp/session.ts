import { readdirSync, readFileSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join, resolve } from "node:path";
// The unstable entry point, for `token_usage` alone. Budgets need those counts, and the stable import drops the updates
// without an error. The user accepted it as the one draft feature Orbit uses.
import * as acp from "@agentclientprotocol/sdk/unstable";
import { forbiddenCommand, type Role } from "../guard/commands.ts";
import { log, logError } from "../log.ts";
import type { SandboxAllows } from "../config/sandbox-settings.ts";
import { decideSandbox, sandboxState, type SandboxState } from "../sandbox/decide.ts";
import { cantHold, removeSandboxes, repoFolders, repoOf, sandboxed, type Sandboxed } from "../sandbox/sandbox.ts";
import { killOutside, leadsInto, startOutside, type Outside } from "../mcp/user-servers.ts";
import type { Refused } from "../sandbox/refusals.ts";
import { pluginGuardSettings, refusesCall, withTmp } from "../guard/owned.ts";
import {
  addedSpec,
  agentCommand,
  AGENTS,
  DEFAULT_AGENT,
  effortOption,
  isAgent,
  isNewer,
  isVersion,
  roleRefusal,
  spec,
  type AddedAgent,
  type AgentKind,
  type AgentSpec,
} from "../agents/registry.ts";
import { checkPlugins, isPluginSkill, pluginProblems } from "./plugins.ts";
import { limitError, usageLimit, UsageLimitError } from "./limits.ts";
import pkg from "../../package.json";

export type AgentEvent =
  | { kind: "text"; text: string }
  | {
      kind: "tool";
      id: string;
      title: string;
      status?: string;
      detail?: string /** The ACP tool kind, such as "edit". */;
      toolKind?: string /** What the agent sent as the call's input (ACP rawInput), when it sends one. */;
      input?: unknown;
      locations?: {
        path: string;
        line?: number | null;
      }[] /** The skill this call opened. Set only on the update that completes it. */;
      skill?: string;
    }
  /** The tokens in the context now, and the context window's size. size is 0 when the agent gives none. */
  | { kind: "usage"; used: number; size: number }
  /** Tokens one turn used, or a model call made between turns. Cache reads are kept apart: they don't count against budgets. */
  | { kind: "tokens"; input: number; output: number; cacheRead: number; cacheWrite: number }
  | { kind: "done"; stopReason: string }
  /** The agent's own report of what it's doing: working, finished, or waiting on a permission or an answer. */
  | { kind: "state"; state: "running" | "idle" | "requires_action" }
  | { kind: "error"; message: string }
  /** Orbit refused a permission request in this turn, such as a command in a read-only session. title names what was refused. */
  | { kind: "denied"; title: string }
  /** What the sandbox has refused the agent so far, and the setting that helps. Only for a worker, and for an agent whose sandbox the user can open. The orchestrator's has no note: news is what it was refused since the last one. */
  | { kind: "refused"; note: string; news?: Refused[] }
  /** Something the user should know about the session, in words for the chat. Only the orchestrator's has any. */
  | { kind: "notice"; text: string }
  /** The slash commands the agent offers now. Each one replaces the list before it. */
  | { kind: "commands"; commands: AgentCommand[] };

/** A slash command an agent offers: its name, without the /, and what it does. */
export type AgentCommand = { name: string; desc: string };

export type { AgentKind };

/** The agent didn't prove that its guard holds, so its session was refused. The supervisor's socket carries it as a marker. */
export class GuardError extends Error {}

/** Whether this agent can keep its own MCP servers in a session Orbit starts. */
export const keepsAgentMcp = (kind: AgentKind) => isAgent(kind) && spec(kind).keepsMcp;

const isGivenSkillText = (agent: AgentSpec) => agent.skillDelivery !== "loadedByAgent";
/** Whether a session on this agent gets the text of its skills in its prompt, because the agent can't be given a list to load. */
export const getsSkillText = (kind: AgentKind) => !isAgent(kind) || isGivenSkillText(spec(kind));

/** Whether a stage session on this agent can turn on Claude Code plugins (ADR 0053). */
export const loadsPlugins = (kind: AgentKind) => isAgent(kind) && !!spec(kind).plugins;

/** Where a session's skills are looked for: the user's skills folder, then the repo's. */
export const skillFolders = (repo: string, user = process.env.CLAUDE_CONFIG_DIR || join(homedir(), ".claude")) => [
  join(user, "skills"),
  join(repo, ".claude/skills"),
];

/** The skill a tool call's title says it opens. Claude's adapter titles its Skill tool this way once it has the call's input. */
const openedSkill = (title?: string) => /^Load skill: (.+)$/.exec(title ?? "")?.[1];

/** The SKILL.md of this skill, from the first folder that has it. Undefined when none does. */
export function skillFile(name: string, folders: string[]): string | undefined {
  for (const dir of folders) {
    const entry = skillEntry(dir, name);
    if (entry !== undefined) return join(dir, entry, "SKILL.md");
  }
  return undefined;
}

/** This skill's own folder in a skills folder. Claude's `skills` option matches the folder's name or the `name` in its SKILL.md. */
function skillEntry(dir: string, name: string): string | undefined {
  let entries: string[] = [];
  try {
    entries = readdirSync(dir);
  } catch {
    return undefined;
  }
  return entries.find((entry) => {
    try {
      const front = /^---\r?\n([\s\S]*?)\r?\n---/.exec(readFileSync(join(dir, entry, "SKILL.md"), "utf8"))?.[1] ?? "";
      return entry === name || /^name:[ \t]*(.*?)[ \t\r]*$/m.exec(front)?.[1]?.replace(/^(["'])(.*)\1$/, "$2") === name;
    } catch {
      return false;
    }
  });
}

/** Why a session with no plugins on can't have a skill, on any agent. Undefined when it can. */
export function skillProblem(name: string, folders: string[]): string | undefined {
  if (name.includes(":")) return "it comes from a plugin, and none is on";
  return skillFile(name, folders) ? undefined : `it isn't in ${folders.join(" or ")}`;
}

/** Throws when a session can't have one of these skills. A plugin's skill is checked with its plugin, on an agent that loads plugins. */
function checkSkills(names: string[], agent: AgentSpec, folders: string[]) {
  for (const name of names) {
    if (isPluginSkill(name)) {
      if (agent.plugins) continue;
      throw new Error(
        `${agent.label} can't have the skill "${name}": it comes from a plugin, and ${agent.label} can't load Claude Code plugins. Take it off this role, or give the role another agent.`,
      );
    }
    if (!skillFile(name, folders))
      throw new Error(
        `The skill "${name}" can't be found, so the session didn't start. Orbit looked in ${folders.join(" and ")}. Check the name, add the skill to one of them, or take it off this role.`,
      );
  }
}

/** The text of these skills for a prompt. One named twice, by its folder and by the name in its SKILL.md, is there once under both names. */
function skillsText(names: string[], folders: string[]): string {
  const namesByFile = new Map<string, string[]>();
  for (const name of new Set(names)) {
    const file = skillFile(name, folders)!;
    namesByFile.set(file, [...(namesByFile.get(file) ?? []), name]);
  }
  const sections = [...namesByFile].map(([file, called]) => {
    const text = readFileSync(file, "utf8").trim();
    return `<skill name="${called.join(", ")}" folder="${dirname(file)}">\n${text}\n</skill>`;
  });
  return `# Your skills

Each skill's \`SKILL.md\` is below in full, so you don't need to load or open it. Follow a skill when you're told to use it, or when it fits the work. It may name other files in its folder. If you can't open one, carry on without it.

${sections.join("\n\n")}`;
}

/** The longest one MCP tool call may hold on this agent, in ms. */
export const toolCallWaitMs = (kind: AgentKind) => spec(kind).toolCallWaitMs;

/**
 * The tool-call timeout Orbit's own MCP server gets, on an agent that reads its options from _meta. Without one, Claude
 * Code gives up on an HTTP response after 60 seconds ("The operation timed out."), and on a silent call after 300. This
 * lifts both. MCP_TOOL_TIMEOUT lifts only the first, and would cover the user's servers too.
 */
export const ORBIT_SERVER_TIMEOUT_MS = 60 * 60_000;
/** The same for a server Orbit runs outside the sandbox: what Claude Code gives one it starts itself, so no call that worked over stdio is cut off. */
export const OUTSIDE_SERVER_TIMEOUT_MS = 100_000_000;

/** An MCP server the agent can call: over HTTP, or a command the agent runs and talks to over stdio. */
export type McpServer =
  | { name: string; url: string; headers?: Record<string, string>; command?: undefined }
  | {
      name: string;
      command: string;
      args?: string[];
      env?: Record<string, string>;
      url?: undefined /** It's the user's own, from the personal config, so Orbit runs it outside the orchestrator's sandbox (ADR 0082). Only the config's loader sets it. */;
      runByOrbit?: true;
    };

/** The absolute path of an MCP server's command, which ACP requires. Undefined when there's no such command. */
export function findCommand(command: string, cwd: string, path = process.env.PATH): string | undefined {
  if (command.includes("/")) return resolve(cwd, command);
  return Bun.which(command, { PATH: path ?? "" }) ?? undefined;
}

/** The built-in tools a Claude session loads. Each one costs prompt tokens, so a role gets only what it uses (docs/findings.md, T131). `Skill` is there only when the session has skills to use (ADR 0033). Tool search stays only when the agent keeps its own MCP servers or the session has a user MCP server (any but orbit), whose tools are deferred. */
export function claudeTools(
  access: "read-only" | "workspace-write",
  agentMcp: boolean,
  userMcp = false,
  skills = true,
): string[] {
  const edit = access === "workspace-write" ? ["Edit", "Write", "MultiEdit"] : [];
  return [
    "Read",
    "Grep",
    "Glob",
    "Bash",
    ...(skills ? ["Skill"] : []),
    ...edit,
    "WebFetch",
    "WebSearch",
    ...(agentMcp || userMcp ? ["ToolSearch"] : []),
  ];
}

const isUrl = (s: McpServer): s is Extract<McpServer, { url: string }> => s.url !== undefined && s.url !== "";
const pairs = (o?: Record<string, string>) =>
  Object.entries(o ?? {}).map(([name, value]) => ({ name, value: String(value) }));

/** An MCP server as session/new takes it. A stdio server has no `type`. */
function acpServer(s: McpServer, cwd: string, path?: string): acp.McpServer {
  if (isUrl(s)) return { type: "http" as const, name: s.name, url: s.url, headers: pairs(s.headers) };
  const { name, command = "", args, env } = s as Extract<McpServer, { command: string }>;
  const found = findCommand(command, cwd, path);
  if (!found) throw new Error(`MCP server "${name}": there's no command "${command}".`);
  return { name, command: found, args: args ?? [], env: pairs(env) };
}

/**
 * The orchestrator's MCP servers, with those the user set up in their own config started outside its sandbox (ADR 0082). One
 * whose program is in the repo stays inside. One with no such command is left out and said, and the rest start.
 */
async function orchestratorServers(
  servers: McpServer[],
  cwd: string,
  env: Record<string, string | undefined>,
  headless: boolean | undefined,
  problem: (text: string) => void,
): Promise<{ mcp: McpServer[]; outside?: Outside }> {
  const repo = servers.some((s) => !isUrl(s) && s.runByOrbit) ? repoFolders(cwd) : [];
  const own: (Extract<McpServer, { command: string }> & { program: string })[] = [];
  const rest = servers.filter((s) => {
    if (isUrl(s)) return true;
    const found = findCommand(s.command ?? "", cwd, env.PATH);
    if (!found) {
      problem(`The MCP server "${s.name}" didn't start: there's no command "${s.command}"`);
      return false;
    }
    const program = resolve(cwd, found);
    if (!s.runByOrbit || leadsInto(program, repo)) return true;
    own.push({ ...s, program });
    return false;
  });
  if (!own.length) return { mcp: rest };
  const outside = await startOutside(own, { env: headless ? headlessEnv() : process.env, repo, problem });
  return { mcp: [...rest, ...outside.links], outside };
}

export type { SandboxState };

export type SessionOptions = {
  cwd: string;
  /** Which adapter runs the session. Defaults to the registry's default agent. */
  agent?: AgentKind;
  /** What the personal config says of that agent, when the user added it. The supervisor reads no config, so it comes with the session. */
  added?: AddedAgent;
  /** The session can't edit: every permission request that would change a file or run a command is denied. A Codex session with access "read-only" is this too. */
  readOnly?: boolean;
  /**
   * What the session may do to the filesystem. Codex gets its "mode" config option set to this, and never starts if its
   * adapter doesn't offer it. Claude ignores it: its hook keeps it to `owned`.
   */
  access?: "read-only" | "workspace-write";
  /** Whether the user turned the sandbox off for this repo: reposWithoutWorkerSandbox for a worker, reposWithoutSandbox for any other role. Only a role that can be sandboxed reads it. Unset, it's looked up in the personal config, as `orbit run` has it. */
  withoutSandbox?: boolean;
  /** The sites it may reach inside the sandbox, besides its agent's own. A reviewer or a worker never reads it. Unset, it's looked up as withoutSandbox is. */
  allowedSites?: string[] | "any";
  /** What the user opened inside the sandbox for the orchestrator's tools (ADR 0081). No other role reads it. Unset, nothing more opens. */
  sandboxAllows?: SandboxAllows;
  /** The folder of the task's screenshots, which a reviewer may read inside the sandbox (ADR 0083). It needn't exist yet. No other role reads it. */
  shotsFolder?: string;
  /** The paths the session may edit, relative to cwd. Claude's guard enforces them. Defaults to none. */
  owned?: string[];
  /** Which commands the guard allows: an "agent" (the default) or the "orchestrator", which only reads the repo. */
  guardRole?: Role;
  model?: string;
  /** How hard the agent thinks, set through its effort config option (see effortOption in the registry). A value the agent doesn't offer fails the start. */
  effort?: string;
  /** What the session is for, such as orchestrator, implement or review. The debug log uses it, and an agent that can only review starts for no other. */
  role?: string;
  /** The task it works on, for the debug log. */
  task?: string;
  /** Added to the agent's own system prompt. It goes in ACP's systemPrompt, or in front of the first prompt when the agent doesn't advertise that or refuses it. */
  instructions?: string;
  /** The whole instructions for each place the session may turn out to run, in place of `instructions`. The start picks one once it has checked the sandbox. */
  instructionsBySandbox?: Record<SandboxState, string>;
  /**
   * Start with only the user's rules, and Orbit's own MCP servers (ADR 0017). The skills are `skills`. Claude leaves out the user's
   * plugins, MCP servers and claude.ai connectors, which cost tokens in every session. On by default. Other agents ignore it.
   */
  lean?: boolean;
  /**
   * Keep the agent's own MCP servers in a lean session. Claude then loads the servers in its own config and its claude.ai
   * connectors, and its plugins stay off. Codex keeps its own anyway. An agent that can't (see keepsAgentMcp) never starts.
   */
  agentMcp?: boolean;
  /**
   * The skills the session gets: the names of the only ones it may use, an empty list for none, or "all". Unset is "all", as
   * `orbit run` has it. An agent that can't load a list (see getsSkillText) gets each one's text in its prompt, and keeps the
   * skills of its own. The session never starts when a named one can't be found.
   */
  skills?: string[] | "all";
  /**
   * The IDs of the Claude Code plugins to turn on, as `plugin@marketplace` (ADR 0053). Each loads whole: its hooks run and
   * all its skills are on. The session never starts when one can't be turned on safely, or the agent can't load plugins.
   */
  plugins?: string[];
  /** MCP servers the agent can call. */
  mcp?: McpServer[];
  /** Run without the terminal's identity, so the agent can't act on the tab Orbit runs in. Workers and reviewers are headless. */
  headless?: boolean;
  /** Extra environment for the agent process. */
  env?: Record<string, string>;
  /**
   * The ACP session ID of an earlier session to resume after a restart, with session/resume or else session/load. The session gets these
   * options (cwd, MCP servers, model, effort, mode) as a new one does. When the agent can't resume it, or resume fails,
   * a fresh session starts and AgentSession.resumeFailed says why.
   */
  resume?: string;
  /** The command to run instead of the adapter's bin. Tests point it at a fake agent. */
  command?: string[];
  /** How long starting the agent (initialize, session/new, config options) may take. Defaults to 2 minutes. Tests use a short one. */
  startTimeoutMs?: number;
  /** How long a turn may go with no update from the agent before Orbit stops it. Defaults to 30 minutes. Tests use a short one. */
  stallMs?: number;
  onEvent: (e: AgentEvent) => void;
};

/** A pasted image: base64 bytes and their MIME type, such as image/png. */
export type Image = { data: string; mimeType: string };

export type AgentSession = {
  /** The agent's own ID for the session. Orbit saves it so a restart can resume the session. */
  sessionId?: string;
  /** The session is an earlier one, resumed: it still has its context. */
  resumed?: boolean;
  /** SessionOptions.resume was set but a fresh session started instead. Why. */
  resumeFailed?: string;
  /** Where the session's start found it runs. Unset for a role that's never sandboxed. */
  sandbox?: SandboxState;
  /** Whether the agent takes images in a prompt: its initialize reply has agentCapabilities.promptCapabilities.image. */
  images?: boolean;
  /** The session's select config options as they stand now: each one's current value, and every value with its name and description. */
  options?: OfferedOption[];
  /**
   * Sets the session's model or effort now, through session/set_config_option, so the conversation stays. Throws, saying
   * why, when the agent doesn't offer the option or the value. Missing: the session can't switch in place.
   */
  setOption?(what: "model" | "effort", value: string): Promise<void>;
  /** Resolves when the agent's turn ends: its reply to session/prompt. Rejects when the prompt or the turn ends in an error, such as a closed connection, and with UsageLimitError when the agent hit its usage limit or quota. One turn at a time: callers queue. */
  /** command: the text is one of the agent's slash commands, so nothing goes in front of it. */
  prompt(text: string, images?: Image[], opts?: { command?: boolean }): Promise<void>;
  cancel(): Promise<void>;
  close(): void;
};

/** The plugins the user's Claude Code settings turn on. A lean session turns each one off. */
async function userPlugins(home = process.env.CLAUDE_CONFIG_DIR ?? `${process.env.HOME}/.claude`): Promise<string[]> {
  const s = await Bun.file(`${home}/settings.json`)
    .json()
    .catch(() => ({}));
  return Object.entries(s?.enabledPlugins ?? {})
    .filter(([, on]) => on === true)
    .map(([id]) => id);
}

/** The environment without terminal identity, such as Rex's REX_BLOCK, so hooks that act on "this tab" do nothing. */
export function headlessEnv(env: Record<string, string | undefined> = process.env) {
  return Object.fromEntries(
    Object.entries(env).filter(
      ([k]) => !/^(REX_|TMUX|ZELLIJ|KITTY_WINDOW_ID|WEZTERM_PANE|ITERM_SESSION_ID|TERM_SESSION_ID)/.test(k),
    ),
  );
}

/** Every agent process Orbit started, so quitting stops them all, even one still starting up. */
const running = new Set<ReturnType<typeof Bun.spawn>>();
export function killAgents() {
  for (const p of running) p.kill();
  running.clear();
  killOutside();
}
process.on("exit", () => {
  try {
    killAgents();
  } finally {
    removeSandboxes();
  }
});
// Closing the terminal sends SIGHUP. Quit then too, so no agent outlives Orbit.
for (const sig of ["SIGHUP", "SIGTERM"] as const)
  process.on(sig, () => {
    try {
      killAgents();
    } finally {
      process.exit(0);
    }
  });

/** How long starting an agent may take, and how long a turn may go quiet. */
const START_TIMEOUT_MS = 2 * 60_000;
const STALL_MS = 30 * 60_000;
/** How much of an adapter's stderr is kept. */
const STDERR_TAIL = 8 * 1024;

/** A span in plain words: "2 minutes", "30 seconds". */
function span(ms: number) {
  const n = (v: number) => String(Math.round(v * 10) / 10);
  return ms >= 60_000
    ? `${n(ms / 60_000)} minute${ms === 60_000 ? "" : "s"}`
    : `${n(ms / 1000)} second${ms === 1000 ? "" : "s"}`;
}

/** Reads a process's stderr all the time and keeps its last ~8 KB, so a crash can say why. taken: reads a whole line first, and keeps it out when it says so. */
function watchStderr(
  proc: ReturnType<typeof Bun.spawn>,
  who: Record<string, unknown>,
  task?: string,
  taken?: (line: string) => boolean,
) {
  let tail = "";
  const keep = (text: string) => {
    tail += text;
    if (tail.length > STDERR_TAIL) tail = tail.slice(-STDERR_TAIL);
  };
  const decoder = new TextDecoder();
  const done = (async () => {
    let rest = "";
    try {
      for await (const c of proc.stderr as ReadableStream<Uint8Array>) {
        const text = decoder.decode(c, { stream: true });
        if (!taken) {
          keep(text);
          continue;
        }
        const lines = (rest + text).split("\n");
        rest = lines.pop()!.slice(-STDERR_TAIL);
        for (const line of lines) if (!taken(line)) keep(line + "\n");
      }
    } catch {
      /* the stream ended */
    }
    if (rest && !taken?.(rest)) keep(rest);
  })();
  let logged = false;
  /** The tail so far, once the stream has ended or a moment has passed. Logs it once. */
  const settled = async () => {
    await Promise.race([done, Bun.sleep(300)]);
    const text = tail.trim();
    if (text && !logged) {
      logged = true;
      log("acp", "stderr", { ...who, stderr: text }, task);
    }
    return text;
  };
  void proc.exited.then(settled);
  return { settled };
}

/** Added to a failure inside the sandbox, which can be the cause. The session is never tried again outside it: a repo could break the sandbox on purpose to get that. */
const IN_SANDBOX = " (This session ran inside the sandbox.)";

/** The message with the adapter's stderr under it, when there is any. */
const withStderr = (message: string, tail: string) => (tail ? `${message}\nThe agent's stderr:\n${tail}` : message);

/** Why a turn that ended with this stop reason failed. Undefined for a stop that counts as success. */
function stopProblem(stopReason: string): string | undefined {
  if (stopReason === "refusal") return "The agent stopped: it refused the request (refusal).";
  if (stopReason === "max_tokens") return "The agent stopped: it hit its output token limit (max_tokens).";
  if (stopReason === "max_turn_requests")
    return "The agent stopped: it hit its limit on model requests in one turn (max_turn_requests).";
  return undefined;
}

/** Tool kinds a read-only session may use. Everything else (edit, delete, move, execute, ...) could change files, so it's denied. */
const harmless = new Set(["read", "search", "fetch", "think"]);

/** What decidePermission reads of a permission request. */
type PermissionParams = {
  toolCall: {
    title?: string | null;
    /** The agent's own name for the tool, such as Write. */
    name?: string | null;
    kind?: string | null;
    rawInput?: unknown;
  };
  /** The title the call had before this request. Codex asks for an MCP tool as "Run MCP tool?", and only this names it. */
  earlierTitle?: string | null;
  options: { kind: string; optionId: string }[];
};

/** A call to one of Orbit's own MCP tools (hand-in, report_blocked, report_progress, knowledge). Agents name them differently, such as mcp__orbit__submit_spec. It's how a read-only session hands in its work, so it isn't an edit. */
// The whole title must be the tool's name, so a shell command that merely mentions one ("echo orbit: submit_spec") never passes.
// Every tool on /mcp must be listed here, or a Codex orchestrator can't call it. test/session.test.ts checks the list against the server's.
const orbitTool = (title: unknown) =>
  typeof title === "string" &&
  /^\s*(tool:\s*)?(mcp__orbit__|orbit\s*[:/]\s*)(submit_\w+|report_blocked|report_progress|knowledge_\w+|create_task|start_helper|stop_helper|send_back|overrule|ask_user|write_files|close_question|drop_task|recreate_task|list_tasks|update_roadmap|prioritise|update_config|propose_model|list_saved_prompts|propose_saved_prompt|propose_saved_prompt_time|update_memory|add_owned_paths|waive|approve_spec|revise_spec|review_spec|docs_search|docs_read)\s*$/i.test(
    title,
  );

/** Whether a tool call's title is Orbit's run_checks, however the agent writes it. */
export const isChecksCall = (title: string) =>
  /^\s*(tool:\s*)?(mcp__orbit__|orbit\s*[:/]\s*)run_checks\s*$/i.test(title);

/**
 * Every string in a request that could be the command it's about: the command itself, given as text or as a list of words, or
 * the title of a call that runs something. A list is read whole and word by word, since a word can be a shell's script.
 */
function commandsIn({ toolCall, earlierTitle }: PermissionParams): string[] {
  const raw = isObject(toolCall.rawInput) ? toolCall.rawInput : {};
  const given = [raw.command, raw.cmd, raw.commands].flatMap((c) =>
    typeof c === "string"
      ? [c]
      : Array.isArray(c)
        ? [c.filter((w) => typeof w === "string").join(" "), ...c.filter((w): w is string => typeof w === "string")]
        : [],
  );
  if (given.length || toolCall.kind !== "execute") return given;
  return [toolCall.title, earlierTitle].flatMap((t) =>
    t ? [t, ...[...t.matchAll(/`([^`]+)`/g)].map((m) => m[1]!)] : [],
  );
}

/** Answers an agent's permission request. A read-only session is denied anything that isn't plainly a read, except Orbit's own tools. */
export function decidePermission(
  params: PermissionParams,
  readOnly?: boolean,
  guard?: {
    role: Role;
    cwd: string /** The paths the session may edit, set when a plugin is on: its hook can change a call after Orbit's hook has checked it. */;
    owned?: string[] /** The session's own TMPDIR, when it isn't Orbit's. */;
    tmp?: string /** How this agent words a request isn't known, so a command is looked for wherever one can be. */;
    anyShape?: boolean;
  },
) {
  const { toolCall } = params;
  const command = (toolCall.rawInput as { command?: unknown } | null | undefined)?.command;
  // The command guard also holds here, for an agent that asks before it runs a command: no session merges, pushes or pulls.
  const commands = guard?.anyShape ? commandsIn(params) : typeof command === "string" ? [command] : [];
  const forbidden =
    guard && withTmp(guard.tmp, () => commands.map((c) => forbiddenCommand(c, guard.role, guard.cwd)).find(Boolean));
  const outside = guard?.owned && withTmp(guard.tmp, () => refusesCall(toolCall, guard.owned!, guard.role, guard.cwd));
  const isOrbitTool = orbitTool(toolCall.title) || orbitTool(params.earlierTitle);
  const changesFiles = !harmless.has(toolCall.kind ?? "") && !isOrbitTool;
  if (forbidden || outside || (readOnly && changesFiles)) {
    // Codex offers two rejections: "decline" carries on without the call, "cancel" ends the whole turn. Prefer one that carries on.
    const rejects = params.options.filter((o) => o.kind === "reject_once" || o.kind === "reject_always");
    const deny = rejects.find((o) => !/cancel|abort/i.test(o.optionId)) ?? rejects[0];
    return deny
      ? { outcome: { outcome: "selected" as const, optionId: deny.optionId } }
      : { outcome: { outcome: "cancelled" as const } };
  }
  const allow =
    params.options.find((o) => o.kind === "allow_once") ??
    params.options.find((o) => o.kind === "allow_always") ??
    params.options[0]!;
  return { outcome: { outcome: "selected" as const, optionId: allow.optionId } };
}

type Usage = {
  totalTokens?: number | null;
  inputTokens?: number | null;
  outputTokens?: number | null;
  cachedReadTokens?: number | null;
  cachedWriteTokens?: number | null;
  thoughtTokens?: number | null;
};

/**
 * One turn's tokens from the usage on a prompt's reply. Cache reads are kept apart. An agent can count thinking inside
 * outputTokens and report it again as thoughtTokens, so thought tokens are added only when totalTokens shows they aren't in output.
 */
export function tokensOf(u: Usage) {
  const input = u.inputTokens ?? 0,
    out = u.outputTokens ?? 0,
    cacheRead = u.cachedReadTokens ?? 0,
    cacheWrite = u.cachedWriteTokens ?? 0,
    thought = u.thoughtTokens ?? 0;
  const apart =
    thought > 0 && typeof u.totalTokens === "number" && u.totalTokens >= input + out + cacheRead + cacheWrite + thought;
  return { input, output: out + (apart ? thought : 0), cacheRead, cacheWrite };
}

/** One `token_usage` update's tokens. Here inputTokens has the cached ones in it, and outputTokens the thinking. */
function reportedTokens(u: Usage) {
  const cacheRead = u.cachedReadTokens ?? 0,
    cacheWrite = u.cachedWriteTokens ?? 0;
  return {
    input: Math.max(0, (u.inputTokens ?? 0) - cacheRead - cacheWrite),
    output: u.outputTokens ?? 0,
    cacheRead,
    cacheWrite,
  };
}

/** Where keepUsage puts a reply's usage. */
const USAGE_META = "orbit/usage";

/** The SDK drops `usage` from a prompt's reply, and Antigravity counts its tokens nowhere else in the protocol. It keeps `_meta`, so the usage goes there. */
function keepUsage(stream: acp.Stream): acp.Stream {
  const readable = stream.readable.pipeThrough(
    new TransformStream<acp.AnyMessage, acp.AnyMessage>({
      transform(m, out) {
        const result = (m as { result?: { usage?: unknown; _meta?: object | null } | null }).result;
        if (result?.usage) result._meta = { ...result._meta, [USAGE_META]: result.usage };
        out.enqueue(m);
      },
    }),
  );
  return { writable: stream.writable, readable };
}

/** Starts a session on the adapter for `opts.agent`. */
export const startAgent = (opts: SessionOptions) => launch(opts.agent ?? DEFAULT_AGENT, opts);

/** The values a select config option offers, flattened out of its groups. */
function offered(option: object): string[] {
  const all = ((option as { options?: unknown }).options ?? []) as { value?: string; options?: { value: string }[] }[];
  return all.flatMap((o) => (o.options ? o.options.map((x) => x.value) : o.value !== undefined ? [o.value] : []));
}

/** What one select option's value is called: its name, and a short description when the agent gives one. */
type Offered = { value: string; name?: string; description?: string };

/** The values a select config option offers with their names and descriptions, flattened out of its groups. */
function offeredChoices(option: object): Offered[] {
  type Item = { value?: string; name?: string; description?: string | null; options?: Item[] };
  const all = ((option as { options?: unknown }).options ?? []) as Item[];
  const one = (o: Item): Offered[] =>
    o.value === undefined
      ? []
      : [
          {
            value: o.value,
            ...(o.name ? { name: o.name } : {}),
            ...(o.description ? { description: o.description } : {}),
          },
        ];
  return all.flatMap((o) => (o.options ? o.options.flatMap(one) : one(o)));
}

/** An option as OfferedOption: its values, and their names and descriptions. */
function describeOption(o: SelectOption): OfferedOption {
  return {
    id: o.id,
    ...(o.category ? { category: o.category } : {}),
    current: o.currentValue,
    values: offered(o),
    choices: offeredChoices(o),
  };
}

type SelectOption = Extract<acp.SessionConfigOption, { type: "select" }>;
/** The options Orbit can read and set: those with a list of values. */
const selectsOf = (options: acp.SessionConfigOption[]) =>
  options.filter((o): o is SelectOption => o.type === "select" && !!o.id);

/** What an agent's initialize reply says it can do. */
type Caps = {
  images: boolean;
  mcp: { http: boolean; stdio: boolean };
  systemPrompt: boolean;
  /** How it takes an earlier session back. Undefined when it can't. */
  resumeMethod?: "session/resume" | "session/load";
};

/** The error for an agent whose guard isn't proven. */
const unproven = ({ label }: AgentSpec, that: string, why: string) =>
  new GuardError(`Orbit couldn't prove that ${label}'s ${that}, so it won't start the session: ${why}`);

/** A call's input as last told. OpenCode asks with an empty input for a call it has already described, which must not hide a command. */
const inputOf = (now: unknown, before: unknown) =>
  now === undefined || now === null || (isObject(now) && !Object.keys(now).length) ? (before ?? now) : now;
const isObject = (v: unknown): v is Record<string, unknown> => typeof v === "object" && v !== null && !Array.isArray(v);

const messageOf = (e: unknown) => (e instanceof Error ? e.message : String(e));

/** A failed start with the adapter's stderr under it. A GuardError stays one: it sends a review to the fallback at once. */
const startError = (e: unknown, tail: string, inside = "") =>
  new (e instanceof GuardError ? GuardError : Error)(withStderr(messageOf(e) + inside, tail));

type ClientConnection = ReturnType<ReturnType<typeof acp.client>["connect"]>;

/** Throws when the agent is older than its guard holds on, or gives no version. */
function checkVersion(agent: AgentSpec, version: string | undefined) {
  const oldest = agent.guard.oldestVersion;
  if (oldest && (!isVersion(version) || isNewer(oldest, version)))
    throw unproven(
      agent,
      "guard holds on this version",
      `${version ? `it's ${version}` : "the agent gives none"}, and the guard needs ${oldest} or newer. Update ${agent.label}.`,
    );
}

const INIT = {
  protocolVersion: acp.PROTOCOL_VERSION,
  clientInfo: { name: "orbit", version: pkg.version },
  // Draft, and what makes an agent send `token_usage`. See the import.
  clientCapabilities: { session: { tokenUsage: {} } },
};

function resumeMethodOf(caps: acp.AgentCapabilities | undefined): Caps["resumeMethod"] {
  if (caps?.sessionCapabilities?.resume) return "session/resume";
  return caps?.loadSession ? "session/load" : undefined;
}

/** What an agent's reply to `initialize` says it can do. */
function capsOf({ agentCapabilities: caps }: acp.InitializeResponse): Caps {
  return {
    images: !!caps?.promptCapabilities?.image,
    // ACP has no stdio flag: every agent must take stdio MCP servers.
    mcp: { http: !!caps?.mcpCapabilities?.http, stdio: true },
    systemPrompt: !!caps?.sessionCapabilities?.systemPrompt,
    resumeMethod: resumeMethodOf(caps),
  };
}

/** Connects to an agent's process. onPermission answers its permission requests, and a probe has none. */
function connect(
  output: WritableStream<Uint8Array>,
  input: ReadableStream<Uint8Array>,
  onPermission?: (p: acp.RequestPermissionRequest) => acp.RequestPermissionResponse,
): ClientConnection {
  const app = acp.client({ name: "orbit" });
  if (onPermission) app.onRequest("session/request_permission", ({ params }) => onPermission(params));
  return app.connect(keepUsage(acp.ndJsonStream(output, input)));
}

/** Sends `initialize`, checks the ACP version and the agent's own, and says what the agent can do. */
async function initialize(conn: ClientConnection, agent: AgentSpec): Promise<Caps> {
  const reply = await conn.agent.request<acp.InitializeResponse>("initialize", INIT).catch((e) => {
    throw conn.signal.aborted ? new Error("The agent's connection closed.") : e;
  });
  const version: unknown = reply?.protocolVersion;
  if (version !== acp.PROTOCOL_VERSION)
    throw new Error(
      `${agent.label} answered with ACP version ${JSON.stringify(version) ?? "unknown"}. Orbit speaks only version ${acp.PROTOCOL_VERSION}.`,
    );
  checkVersion(agent, reply.agentInfo?.version);
  return capsOf(reply);
}

/** A session's config options as they stand now, and how to set one. */
type ConfigOptions = { now(): acp.SessionConfigOption[]; set(configId: string, value: string): Promise<void> };

/** One kind of option Orbit sets: how to find it among those offered, and what messages call it. */
type Choice = { find(options: SelectOption[]): SelectOption | undefined; noun: string; plural: string };
const byIdOrCategory = (name: string) => (options: SelectOption[]) =>
  options.find((o) => o.id === name) ?? options.find((o) => o.category === name);
const MODEL: Choice = { find: byIdOrCategory("model"), noun: "model", plural: "models" };
const MODE: Choice = { find: byIdOrCategory("mode"), noun: "mode", plural: "modes" };
const EFFORT: Choice = { find: effortOption, noun: "effort", plural: "efforts" };

const noOption = (what: Choice, value: string) =>
  `The agent has no ${what.noun} option, so it can't run the ${what.noun} "${value}".`;

/** Sets one of the session's select config options and gives its ID. Throws, naming the options, when the agent doesn't offer the option or the value. */
async function choose(
  config: ConfigOptions,
  what: Choice,
  value: string,
  missing = noOption(what, value),
): Promise<string> {
  const option = what.find(selectsOf(config.now()));
  if (!option) throw new Error(missing);
  const values = offered(option);
  if (!values.includes(value))
    throw new Error(`The agent doesn't offer the ${what.noun} "${value}". Its ${what.plural}: ${values.join(", ")}.`);
  if (option.currentValue !== value) await config.set(option.id, value);
  return option.id;
}

/** Sets the mode an agent's guard needs. With no mode option, nothing else keeps it in bounds, so the start fails. */
const chooseMode = (config: ConfigOptions, mode: string) =>
  choose(
    config,
    MODE,
    mode,
    `The agent has no mode option, so Orbit can't make it "${mode}" and won't start it without that.`,
  );

/** The agent a session runs. One the user added is as the session's options say, since the supervisor reads no config. An agent of Orbit's own is never taken from there. */
function agentOf(kind: AgentKind, added?: AddedAgent): AgentSpec {
  return added?.name === kind && !Object.hasOwn(AGENTS, kind) ? addedSpec(added) : spec(kind);
}

/** The usage limit's name for an agent. limitOf reads it back as one word that starts with a letter. */
const limitName = (kind: AgentKind) => (/^[a-z]/i.test(kind) ? kind : `agent_${kind}`).replace(/\W/g, "_");

async function launch(kind: AgentKind, opts: SessionOptions): Promise<AgentSession> {
  // Fails closed, before anything is spawned.
  if (opts.agentMcp && !keepsAgentMcp(kind))
    throw new Error(
      `${kind} can't keep its own MCP servers. Turn off orchestrator.useAgentsOwnMcpServers or switch agent.`,
    );
  const agent = agentOf(kind, opts.added);
  const namedSkills = Array.isArray(opts.skills) ? opts.skills : [];
  const folders = skillFolders(opts.cwd);
  checkSkills(namedSkills, agent, folders);
  const skillText = namedSkills.length && isGivenSkillText(agent) ? skillsText(namedSkills, folders) : "";
  if (opts.plugins?.length && !loadsPlugins(kind))
    throw new Error(
      `${kind} can't load Claude Code plugins, so it can't run a role that has ${opts.plugins.map((n) => `"${n}"`).join(", ")} on. Take the role off ${opts.plugins.length === 1 ? "that entry" : "those entries"} in \`plugins\` in config.json, or give the role another agent.`,
    );
  const { guard } = agent;
  if (guard.covers === "none")
    throw new Error(
      `${agent.label} can't be kept in bounds: no hook or sandbox mode has been verified live for it, so Orbit won't start it.`,
    );
  const refused = roleRefusal(agent, opts.role);
  if (refused) throw new Error(refused);
  const { plugins, problems } = await checkPlugins(opts.plugins ?? [], opts.cwd);
  if (problems.length)
    throw new Error(`${pluginProblems(problems)} The \`plugins\` list in config.json turns it on for this role.`);
  // While the agent proves its lock holds, nothing it does is part of its work, so only the tokens it spends are reported.
  let proving = false,
    triedTool = false;
  const emit = (e: AgentEvent) => {
    if (proving && e.kind === "tool") triedTool = true;
    if (!proving || e.kind === "tokens" || e.kind === "commands") opts.onEvent(e);
  };
  // What each unfinished tool call has said so far, by ID. A permission request may name only what changed, or only the ID,
  // and the decision needs the title, the kind and the command.
  const calls = new Map<string, Pick<acp.ToolCallUpdate, "title" | "kind" | "rawInput">>();
  // Behind its own lock, an agent that must not edit is also denied every permission request that would.
  const readOnly =
    opts.readOnly || guard.covers === "reviewer" || (!!guard.setsModeToAccess && opts.access === "read-only");
  // A lean session leaves out the agent's connectors too, unless it keeps the agent's own MCP servers.
  const adapter = opts.command ?? (agent.package ? await agentCommand(kind, { cwd: opts.cwd }) : [...agent.command]);
  const lock = guard.lock?.({ owned: opts.owned ?? [], role: opts.guardRole ?? "agent" }) ?? {};
  const env: Record<string, string | undefined> = {
    ...(opts.headless ? headlessEnv() : process.env),
    ...((opts.lean ?? true) && !opts.agentMcp ? agent.leanEnv : {}),
    ...opts.env,
    ...lock.env,
  };
  const command = [...adapter, ...(lock.args ?? [])];
  // Around the lock, not instead of it. Where the sandbox can't run, an agent has the lock alone.
  let box: Sandboxed | undefined;
  let sandbox: { on: true; onlyListedSites?: string; githubClosed?: string } | { on: false; why: string } | undefined;
  let runs: SandboxState | undefined;
  /** What the sandbox refused goes out as it's reported, once for a burst. */
  let toldRefused: ReturnType<typeof setTimeout> | undefined;
  const refusedNews = () => {
    toldRefused ??= setTimeout(() => {
      toldRefused = undefined;
      const news = opts.role === "orchestrator" ? box?.refusals?.news() : undefined;
      if (news) {
        for (const writes of box!.refusals!.objectWrites())
          log("acp", "sandbox_refused", { role: opts.role, agent: kind, ...writes }, opts.task);
        if (!news.length) return;
        log("acp", "sandbox_refused", { role: opts.role, agent: kind, news }, opts.task);
        return opts.onEvent({ kind: "refused", note: "", news });
      }
      const note = box?.refusals?.note(agent.label);
      if (!note) return;
      log("acp", "sandbox_refused", { role: opts.role, agent: kind, note }, opts.task);
      opts.onEvent({ kind: "refused", note });
    }, 50);
  };
  /** An error's message with what the sandbox refused, once the system has had time to report it. */
  const withRefusals = async (message: string) => {
    const note = await box?.refusals?.settled(agent.label);
    return note ? `${message} ${note}` : message;
  };
  let mcp = opts.mcp ?? [];
  let outside: Outside | undefined;
  const cleanUp = () => {
    lock.remove?.();
    box?.remove();
    outside?.stop();
  };
  const spawn = () =>
    Bun.spawn(box?.command ?? command, {
      stdin: "pipe",
      stdout: "pipe",
      stderr: "pipe",
      cwd: opts.cwd,
      env: { ...env, ...box?.env },
    });
  let proc: ReturnType<typeof spawn>;
  try {
    if (opts.role === "orchestrator")
      ({ mcp, outside } = await orchestratorServers(mcp, opts.cwd, env, opts.headless, (text) =>
        opts.onEvent({ kind: "notice", text }),
      ));
    const decision = await decideSandbox(
      {
        kind: "session",
        role: opts.role,
        agent,
        cwd: opts.cwd,
        withoutSandbox: opts.withoutSandbox,
        allowedSites: opts.allowedSites,
      },
      env,
    );
    // Nothing else would hold it, so it never starts.
    if (!decision.works && guard.onlySandbox) throw new GuardError(cantHold(agent.label, decision));
    if (decision.works) {
      const isWorker = opts.role === "implement";
      const { githubClosed } = decision;
      box = sandboxed(command, env, {
        needs: guard.sandbox!,
        cwd: opts.cwd,
        resume: opts.resume,
        saved: opts.role === "spec",
        sites: decision.sites,
        githubClosed,
        hideKeys: !isWorker && opts.role !== "review",
        ...(isWorker ? { build: { owned: opts.owned ?? [], tmp: opts.env?.TMPDIR } } : {}),
        ...(opts.role === "orchestrator" ? { orchestrator: opts.sandboxAllows ?? {} } : {}),
        ...(opts.role === "review" ? { shots: opts.shotsFolder } : {}),
        lock,
        mcp,
        serversPort: outside?.port,
        onRefused: () => refusedNews(),
      });
      if (githubClosed) refusedNews();
      const whatClosed = decision.onlyOwnSites ? "onlyListedSites" : "githubClosed";
      sandbox = { on: true, ...(githubClosed ? { [whatClosed]: githubClosed } : {}) };
    } else if (decision.reason !== "role") {
      sandbox = { on: false, why: decision.why };
    }
    if (sandbox) runs = sandboxState(decision);
    proc = spawn();
  } catch (e) {
    cleanUp();
    throw e;
  }
  const inside = box ? IN_SANDBOX : "";
  const instructions =
    [opts.instructionsBySandbox?.[runs ?? "none"] ?? opts.instructions, skillText, box?.agentNote]
      .filter(Boolean)
      .join("\n\n") || undefined;
  running.add(proc);
  // The lock outlives the process: an agent still stopping could write without it. When Orbit exits first, its files stay in the temp folder.
  void proc.exited.then(() => {
    running.delete(proc);
    cleanUp();
  });
  const stderr = watchStderr(
    proc,
    { role: opts.role, agent: kind },
    opts.task,
    box?.refusals && ((line) => box!.refusals!.line(line)),
  );
  const output = new WritableStream<Uint8Array>({
    write(c) {
      proc.stdin.write(c);
      proc.stdin.flush();
    },
  });
  const answer = ({ toolCall, options }: acp.RequestPermissionRequest): acp.RequestPermissionResponse => {
    const before = calls.get(toolCall.toolCallId);
    const call = {
      ...toolCall,
      kind: toolCall.kind ?? before?.kind,
      rawInput: inputOf(toolCall.rawInput, before?.rawInput),
    };
    calls.set(toolCall.toolCallId, {
      title: before?.title ?? call.title,
      kind: call.kind,
      rawInput: call.rawInput,
    });
    const own = !!guard.callsOrbit?.(call.name, call.rawInput);
    const decision = decidePermission(
      { toolCall: call, earlierTitle: before?.title, options },
      readOnly && !own && !guard.onlySandbox,
      {
        role: opts.guardRole ?? (opts.role === "orchestrator" ? "orchestrator" : "agent"),
        cwd: opts.cwd,
        ...(plugins.length ? { owned: opts.owned ?? [], tmp: box?.tmp ?? env.TMPDIR } : {}),
        ...(guard.onlySandbox ? { anyShape: true } : {}),
      },
    );
    const title = before?.title ?? call.title ?? call.kind ?? "a tool call";
    log(
      "acp",
      "permission",
      { role: opts.role, tool: title, kind: call.kind, readOnly, decision: decision.outcome, toolCall: call },
      opts.task,
    );
    const chosen = (decision.outcome as { optionId?: string }).optionId;
    const refused =
      decision.outcome.outcome === "cancelled" || options.find((o) => o.optionId === chosen)?.kind.startsWith("reject");
    if (refused) emit({ kind: "denied", title });
    return decision;
  };
  let conn!: ClientConnection;
  let ctx!: ClientConnection["agent"];
  const who = { role: opts.role, agent: kind, model: opts.model };
  let stopped = false;
  const stopProcess = () => {
    stopped = true;
    conn?.close();
    proc.kill();
    outside?.stop();
  };

  // Agent text arrives in small chunks. Log it as one line when something else happens.
  let said = "";
  const flushText = () => {
    if (said) {
      log("acp", "agent_text", { role: opts.role, text: said }, opts.task);
      said = "";
    }
  };
  const note = (name: string, data: Record<string, unknown> = {}) => {
    flushText();
    log("acp", name, { role: opts.role, ...data }, opts.task);
  };

  /** One prompt's turn. It ends with the prompt's reply, so one runs at a time. */
  type Turn = {
    /** The last message the agent has sent in this turn. */
    last: string;
    /** That message's ID, when the agent gives one. */
    lastId?: string;
    /** A tool call came since. */
    cut?: boolean;
    end(error?: string): void;
    fail(e: unknown): void;
  };
  let turn: Turn | undefined;
  let closed = false;
  let state: "running" | "idle" | "requires_action" = "idle";
  /** Reports what the agent is doing. ACP has no update for it, so Orbit works it out from the turn. */
  const setState = (to: typeof state) => {
    if (to === state) return;
    state = to;
    note("state_update", { state });
    emit({ kind: "state", state });
  };
  const onPermission = (request: acp.RequestPermissionRequest) => {
    if (turn) setState("requires_action");
    try {
      return answer(request);
    } finally {
      if (turn) setState("running");
    }
  };

  let session!: acp.ActiveSession;
  let configOptions: acp.SessionConfigOption[] = [];
  const config: ConfigOptions = {
    now: () => configOptions,
    async set(configId, value) {
      const { sessionId } = session;
      const reply = await ctx.request("session/set_config_option", { sessionId, configId, value });
      configOptions = reply.configOptions;
    },
  };
  /** What the session says, in order. `failed` is a prompt the agent answered with an error. */
  type Heard = acp.ActiveSessionMessage | { kind: "failed"; error: unknown };
  // What arrives before the session has started waits for that.
  const early: Heard[] = [];
  let hearMessage = (m: Heard) => {
    early.push(m);
  };
  const listen = async () => {
    for (;;) {
      try {
        const m = await session.nextUpdate();
        // Taken as it arrives, even while the session starts, so an old list never replaces a newer reply's.
        if (m.kind !== "stop" && m.update.sessionUpdate === "config_option_update")
          configOptions = m.update.configOptions;
        hearMessage(m);
      } catch (error) {
        // A refused prompt fails this once, and the session carries on. Anything else means it's over.
        if (!turn || closed || conn.signal.aborted) break;
        hearMessage({ kind: "failed", error });
      }
    }
    flushText();
  };
  const begin = (started: acp.ActiveSession) => {
    session = started;
    configOptions = started.newSessionResponse.configOptions ?? [];
    listen().catch((e) => logError("acp", "session_updates", e, opts.task));
  };
  // Instructions that didn't go in the system prompt go in front of the first prompt.
  let preface = "";
  let inSystemPrompt = false;
  let images = false;
  let resumed = false;
  let resumeFailed: string | undefined;
  /** A resume that fails starts the agent again, with a sandbox for a new session. */
  const startsAfresh = !!box && opts.role === "orchestrator";
  const startMs = opts.startTimeoutMs ?? START_TIMEOUT_MS;
  const proved = (evidence: object) =>
    log("acp", "guard_proof", { ...who, sessionId: session.sessionId, resumed, evidence }, opts.task);
  const notProved = (e: unknown) =>
    log("acp", "guard_unproven", { ...who, sessionId: session?.sessionId, why: messageOf(e) }, opts.task);
  const starting = async () => {
    conn = connect(output, proc.stdout as ReadableStream<Uint8Array>, onPermission);
    ctx = conn.agent;
    const caps = await initialize(conn, agent);
    images = caps.images;
    // An agent that can't take a server would never see its tools, so it doesn't start. Every agent must take stdio ones.
    const overHttp = mcp.filter(isUrl).map((server) => `"${server.name}"`);
    if (overHttp.length && !caps.mcp.http) {
      const which = overHttp.length === 1 ? "this server needs" : "these servers need";
      throw new Error(`${kind} doesn't support MCP servers over http, which ${which}: ${overHttp.join(", ")}.`);
    }
    const mcpServers = mcp.map((s) => acpServer(s, opts.cwd, env.PATH));
    const request: acp.NewSessionRequest = { cwd: opts.cwd, mcpServers };
    if (agent.meta) {
      // The adapter reads Claude Code's own options from _meta.
      const options: Record<string, unknown> = {};
      const settings: Record<string, unknown> = { ...lock.settings };
      if (opts.lean ?? true) {
        if (!opts.agentMcp) options.strictMcpConfig = true;
        const off = await userPlugins();
        if (off.length) settings.enabledPlugins = Object.fromEntries(off.map((p) => [p, false]));
      }
      if (plugins.length)
        Object.assign(settings, pluginGuardSettings(), {
          enabledPlugins: {
            ...(settings.enabledPlugins as object | undefined),
            ...Object.fromEntries(plugins.map((p) => [p.id, true])),
          },
        });
      // Last, and merged: a plugin's settings can hold some of the same groups.
      if (box)
        for (const [key, value] of Object.entries(guard.sandbox?.settings ?? {}))
          settings[key] = isObject(settings[key]) && isObject(value) ? { ...settings[key], ...value } : value;
      if (Object.keys(settings).length) options.settings = settings;
      // ACP has no field for a server's timeout, so the servers on Orbit's own links go in the options. The adapter prefers an ACP server of the same name, so they go only there.
      const timeouts = new Map([
        ["orbit", ORBIT_SERVER_TIMEOUT_MS],
        ...(outside?.links ?? []).map((l): [string, number] => [l.name, OUTSIDE_SERVER_TIMEOUT_MS]),
      ]);
      const own = mcp.filter(isUrl).filter((m) => timeouts.has(m.name));
      if (own.length) {
        options.mcpServers = Object.fromEntries(
          own.map((m) => [
            m.name,
            { type: "http", url: m.url, ...(m.headers ? { headers: m.headers } : {}), timeout: timeouts.get(m.name) },
          ]),
        );
        request.mcpServers = mcpServers.filter((m) => !own.some((o) => o.name === m.name));
      }
      // A list limits the session to those skills, and [] hides them all. "all" and unset leave the CLI's default, which is every skill.
      // A plugin's skills are named one by one, because Claude Code refuses `plugin:*`.
      const skills = Array.isArray(opts.skills)
        ? [...new Set([...opts.skills, ...plugins.flatMap((p) => p.skills)])]
        : undefined;
      if (skills) options.skills = skills;
      if (opts.access)
        options.tools = claudeTools(
          opts.access,
          !!opts.agentMcp,
          mcp.some((s) => s.name !== "orbit"),
          !skills || skills.length > 0 || plugins.length > 0,
        );
      request._meta = { claudeCode: { options } };
    }
    if (instructions) {
      if (caps.systemPrompt) request.systemPrompt = { mode: "append", content: [{ type: "text", text: instructions }] };
      else preface = instructions + "\n\n";
    }
    if (opts.resume && !caps.resumeMethod)
      resumeFailed = `${kind} doesn't advertise session/resume or session/load, so it can't resume a session.`;
    if (opts.resume && caps.resumeMethod) {
      try {
        const response = await ctx.request(caps.resumeMethod, { ...request, sessionId: opts.resume });
        // session/load sends the whole history again before it replies. The SDK drops updates for a session that isn't
        // attached, so attaching only now keeps the history out of the chat, the log and the token counts.
        // The reply has no session ID. attachSession is private in the SDK's types, but is how its own start() wraps one.
        const { attachSession } = ctx as unknown as { attachSession(r: acp.NewSessionResponse): acp.ActiveSession };
        begin(attachSession.call(ctx, { ...response, sessionId: opts.resume }));
        resumed = true;
      } catch (e) {
        resumeFailed = messageOf(e);
        log("acp", "resume_failed", { ...who, sessionId: opts.resume, error: resumeFailed }, opts.task);
      }
    }
    // Its sandbox lets it write the resumed session's files alone, so a fresh one would never be saved.
    if (resumeFailed && startsAfresh) return;
    try {
      if (!session) begin(await ctx.buildSession(request).start());
    } catch (e) {
      // An agent that refuses the system prompt still gets the instructions, in front of the first prompt.
      if (!request.systemPrompt) throw e;
      log("acp", "system_prompt_refused", { ...who, error: String(e) }, opts.task);
      preface = instructions + "\n\n";
      delete request.systemPrompt;
      begin(await ctx.buildSession(request).start());
    }
    inSystemPrompt = !!request.systemPrompt;
    // The mode comes first: a session that can't be made safe never gets as far as its model. A resumed session gets the same, so a changed setting applies.
    if (guard.setsModeToAccess && opts.access) await chooseMode(config, opts.access);
    if (lock.mode) {
      try {
        await chooseMode(config, lock.mode);
      } catch (e) {
        throw unproven(agent, "guard mode is on", messageOf(e));
      }
      proved({ mode: lock.mode });
    }
    if (opts.model) await choose(config, MODEL, opts.model);
    if (opts.effort) await choose(config, EFFORT, opts.effort);
  };
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    const began = starting();
    began.catch(() => {});
    await Promise.race([
      began,
      new Promise<never>((_, reject) => {
        timer = setTimeout(() => reject(new Error(`The agent didn't start within ${span(startMs)}.`)), startMs);
      }),
    ]);
  } catch (e) {
    if (e instanceof GuardError) notProved(e);
    stopProcess();
    const tail = await stderr.settled();
    throw startError(e, tail, await withRefusals(inside));
  } finally {
    clearTimeout(timer);
  }

  if (resumeFailed && startsAfresh) {
    stopProcess();
    return Object.assign(await launch(kind, { ...opts, resume: undefined }), { resumeFailed });
  }
  // The resumed conversation already has the instructions an earlier start put in front of its first prompt.
  if (resumed) preface = "";
  if (resumed)
    log("acp", "session_resumed", { ...who, cwd: opts.cwd, sessionId: session.sessionId, task: opts.task }, opts.task);
  log(
    "acp",
    "session_start",
    {
      resumed,
      resumeFailed,
      ...who,
      cwd: opts.cwd,
      sessionId: session.sessionId,
      readOnly,
      ...(sandbox ? { sandbox } : {}),
      access: opts.access,
      effort: opts.effort,
      mcp: mcp.map((s) => s.name),
      ...(outside ? { outsideSandbox: outside.links.map((l) => l.name) } : {}),
      ...(plugins.length ? { plugins: plugins.map((p) => p.id) } : {}),
      systemPrompt: inSystemPrompt ? "append" : preface ? "preface" : "none",
    },
    opts.task,
  );
  const commands = (list: unknown) => {
    const found = (Array.isArray(list) ? list : []).map((c) => ({
      name: String(c.name),
      desc: String(c.description ?? ""),
    }));
    // log's clip cuts arrays at 50 and strings at 2000 chars, so the names go in comma-joined chunks under that.
    const names: string[] = [];
    let chunk = "";
    for (const c of found) {
      if (chunk && chunk.length + c.name.length > 1500) {
        names.push(chunk);
        chunk = "";
      }
      chunk += (chunk ? "," : "") + c.name;
    }
    if (chunk) names.push(chunk);
    note("commands", { count: found.length, names });
    emit({ kind: "commands", commands: found });
  };
  /** Adds text to the turn's last message. A new ID starts a new message. With no IDs, a tool call in between does. */
  const hear = (t: Turn, text: string, id?: string) => {
    if (id ? id !== t.lastId : t.cut) t.last = "";
    t.last += text;
    t.lastId = id;
    t.cut = false;
  };
  const tokens = (t: ReturnType<typeof tokensOf>, raw: object) => {
    log("acp", "tokens", { role: opts.role, agent: kind, sessionId: session.sessionId, ...t, ...raw }, opts.task);
    emit({ kind: "tokens", ...t });
  };
  // An agent may report each model call on its own. A turn's calls are added up and reported once, as it ends.
  let spent: (ReturnType<typeof tokensOf> & { calls: number }) | undefined;
  const reportSpent = () => {
    if (!spent) return;
    const { calls: modelCalls, ...t } = spent;
    spent = undefined;
    tokens(t, { calls: modelCalls });
  };
  const spend = (t: ReturnType<typeof tokensOf>) => {
    spent = {
      input: (spent?.input ?? 0) + t.input,
      output: (spent?.output ?? 0) + t.output,
      cacheRead: (spent?.cacheRead ?? 0) + t.cacheRead,
      cacheWrite: (spent?.cacheWrite ?? 0) + t.cacheWrite,
      calls: (spent?.calls ?? 0) + 1,
    };
    // Between turns there's no reply to wait for.
    if (!turn) reportSpent();
  };

  /** Ends the turn, with the usage its reply carried or the error the agent answered with. */
  const endTurn = (stopReason: string, { usage, error }: { usage?: Usage; error?: string }) => {
    setState("idle");
    note("stop", { stopReason });
    // An agent can send both, and they count the same tokens.
    if (spent) reportSpent();
    else if (usage) tokens(tokensOf(usage), { raw: usage });
    emit({ kind: "done", stopReason });
    turn?.end(error ?? stopProblem(stopReason));
  };

  // A turn with no update from the agent for the stall limit is stopped.
  const stallMs = opts.stallMs ?? STALL_MS;
  let lastUpdate = Date.now();
  let clock: ReturnType<typeof setTimeout> | undefined;
  const stopClock = () => {
    clearTimeout(clock);
    clock = undefined;
  };
  const startClock = (mine: Turn) => {
    stopClock();
    lastUpdate = Date.now();
    const check = () => {
      if (turn !== mine) return;
      const quiet = Date.now() - lastUpdate;
      if (quiet < stallMs) {
        clock = setTimeout(check, stallMs - quiet);
        return;
      }
      note("stall", { quietMs: quiet });
      mine.fail(new Error(`The agent sent nothing for ${span(stallMs)}, so Orbit stopped the turn.`));
      void ctx.notify("session/cancel", { sessionId: session.sessionId }).catch(() => {});
      api.close();
    };
    clock = setTimeout(check, stallMs);
  };

  const onToolCall = (u: Extract<acp.SessionUpdate, { sessionUpdate: "tool_call" | "tool_call_update" }>) => {
    if (turn) turn.cut = true;
    const before = calls.get(u.toolCallId);
    const title = u.title || before?.title;
    if (u.status === "completed" || u.status === "failed") calls.delete(u.toolCallId);
    else
      calls.set(u.toolCallId, {
        title,
        kind: u.kind ?? before?.kind,
        rawInput: inputOf(u.rawInput, before?.rawInput),
      });
    const failure = u.status === "failed" ? JSON.stringify(u.content ?? u.rawOutput ?? "") : undefined;
    if (failure !== undefined) box?.refusals?.failed(failure.replaceAll("\\n", "\n"));
    const detail = failure?.slice(0, 600);
    const skill = u.status === "completed" && !isGivenSkillText(agent) ? openedSkill(title ?? undefined) : undefined;
    note(u.sessionUpdate === "tool_call" ? "tool_call" : "tool_update", {
      id: u.toolCallId,
      name: u.title,
      status: u.status,
      ...(detail ? { detail } : {}),
    });
    const locations = u.locations?.map((l) => ({ path: l.path, ...(l.line != null ? { line: l.line } : {}) }));
    emit({
      kind: "tool",
      id: u.toolCallId,
      title: u.title ?? "",
      status: u.status ?? undefined,
      detail,
      ...(u.kind ? { toolKind: u.kind } : {}),
      ...(u.rawInput !== undefined && u.rawInput !== null ? { input: u.rawInput } : {}),
      ...(locations?.length ? { locations } : {}),
      ...(skill ? { skill } : {}),
    });
  };

  const onUpdate = (u: acp.SessionUpdate) => {
    switch (u.sessionUpdate) {
      case "agent_message_chunk":
        if (u.content.type !== "text") return note("update", { sessionUpdate: u.sessionUpdate });
        said += u.content.text;
        if (turn) hear(turn, u.content.text, u.messageId ?? undefined);
        return emit({ kind: "text", text: u.content.text });
      case "tool_call":
      case "tool_call_update":
        return onToolCall(u);
      case "usage_update":
        note("usage", { used: u.used, size: u.size });
        return emit({ kind: "usage", used: u.used, size: u.size ?? 0 });
      case "token_usage":
        return spend(reportedTokens(u.usage));
      case "available_commands_update":
        return commands(u.availableCommands);
      default:
        return note("update", { sessionUpdate: u.sessionUpdate });
    }
  };

  hearMessage = (m) => {
    lastUpdate = Date.now();
    if (m.kind === "failed") return endTurn("error", { error: messageOf(m.error) });
    if (m.kind === "stop")
      return endTurn(m.response.stopReason, { usage: m.response._meta?.[USAGE_META] as Usage | undefined });
    onUpdate(m.update);
  };
  early.forEach(hearMessage);

  // The connection ended (the agent exited, or Orbit closed it): a turn still waiting will never end.
  void conn.closed.then(async () => {
    closed = true;
    const tail = await stderr.settled();
    turn?.fail(new Error(withStderr(await withRefusals("The agent's connection closed." + inside), tail)));
  });

  const readOptions = () => selectsOf(configOptions).map(describeOption);
  let liveOptions = readOptions();
  /** The same session in a new process, once this one's files were replaced under it. Everything goes to that from then on. */
  let next: AgentSession | undefined;
  let prompted = resumed,
    ended = false;
  const picked: { model?: string; effort?: string } = {};
  const startAgain = async () => {
    note("files_moved", who);
    closed = true;
    session.dispose();
    stopProcess();
    await proc.exited;
    const again = await launch(kind, { ...opts, ...picked, resume: prompted ? session.sessionId : undefined });
    if (ended || (prompted && !again.resumed)) {
      again.close();
      throw new Error(
        ended
          ? "The session was closed."
          : `The task's files were replaced, and the session couldn't start again: ${again.resumeFailed}`,
      );
    }
    next = again;
  };
  const api: AgentSession = {
    images,
    get options() {
      return next ? next.options : liveOptions;
    },
    async setOption(what, value) {
      if (next) return next.setOption!(what, value);
      if (closed) throw new Error("The session is closed.");
      const id = await choose(config, what === "model" ? MODEL : EFFORT, value);
      // The adapter's own list may not follow a change, so the new value is put in by hand.
      liveOptions = readOptions().map((o) => (o.id === id ? { ...o, current: value } : o));
      picked[what] = value;
      note("set_option", { what, value });
    },
    sessionId: session.sessionId,
    resumed,
    ...(resumeFailed ? { resumeFailed } : {}),
    sandbox: runs,
    async prompt(text, pasted, how) {
      if (!closed && !turn && box?.isStale()) await startAgain();
      if (next) return next.prompt(text, pasted, how);
      if (closed)
        throw new Error(
          withStderr(await withRefusals("The agent's connection closed." + inside), await stderr.settled()),
        );
      // Fails closed: nothing is sent to an agent that can't take images.
      if (pasted?.length && !images) throw new Error(`${kind} can't take images.`);
      if (turn) throw new Error("The agent is already working on a prompt. Prompts run one at a time.");
      // A slash command is only read as one at the start, so instructions still waiting go with the next prompt.
      const sent = how?.command ? text : preface + text;
      if (!how?.command) preface = "";
      prompted = true;
      note("prompt", { text: sent, ...(pasted?.length ? { images: pasted.length } : {}) });
      const done = new Promise<void>((resolve, reject) => {
        const t: Turn = {
          last: "",
          end: (error) => {
            turn = undefined;
            stopClock();
            error ? reject(new Error(error)) : resolve();
          },
          fail: (e) => {
            turn = undefined;
            stopClock();
            reject(e);
          },
        };
        turn = t;
      });
      done.catch(() => {});
      const mine = turn!;
      startClock(mine);
      setState("running");
      const imageBlocks = pasted?.map((i) => ({ type: "image" as const, data: i.data, mimeType: i.mimeType })) ?? [];
      // The reply, or the error, comes through listen(), after every update the agent sent before it.
      session.prompt([{ type: "text", text: sent }, ...imageBlocks]).catch(() => {});
      try {
        // A turn that ends in an error throws, so a caller never takes the partial reply for a finished one.
        await done;
        flushText();
        // A limit can come with no error: the turn ends normally, and the last thing the agent says is the limit message.
        const limit = agent.limitInReply ? usageLimit(mine.last) : undefined;
        if (limit) throw new UsageLimitError(limitName(kind), limit);
      } catch (e) {
        if (turn === mine) turn = undefined;
        stopClock();
        flushText();
        logError("acp", "prompt", e, opts.task);
        const message = e instanceof Error ? e.message : String(e);
        // A limit isn't reported as an error event: the caller says what it means.
        if (e instanceof UsageLimitError) throw e;
        if (limitError(message)) throw new UsageLimitError(limitName(kind), message);
        // An adapter can send the limit as text, then end the turn in an error that doesn't say why.
        const limit = usageLimit(mine.last);
        if (limit) throw new UsageLimitError(limitName(kind), limit);
        emit({ kind: "error", message: String(e) });
        // A closed connection's message has both in it already.
        throw message.includes(inside) ? e : new Error(await withRefusals(message + inside));
      }
    },
    async cancel() {
      if (next) return next.cancel();
      note("cancel");
      await ctx.notify("session/cancel", { sessionId: session.sessionId });
    },
    close() {
      ended = true;
      if (next) return next.close();
      note("session_stop", who);
      closed = true;
      stopClock();
      turn?.fail(new Error("The session was closed."));
      session.dispose();
      stopProcess();
    },
  };
  if (lock.proof) {
    // The agent gets no work until it has shown that its lock holds.
    const { that, prompt, evidence } = lock.proof;
    proving = true;
    let late: ReturnType<typeof setTimeout> | undefined;
    try {
      const tooLate = new Promise<never>((_, reject) => {
        late = setTimeout(() => reject(new Error(`the check didn't finish within ${span(startMs)}.`)), startMs);
      });
      // A command prompt keeps the instructions for the first real one. A model that called no tool gets one more try.
      for (let n = 0; n < 2 && !triedTool; n++)
        await Promise.race([api.prompt(prompt, undefined, { command: true }), tooLate]);
      proved(evidence(triedTool));
    } catch (e) {
      if (e instanceof UsageLimitError) {
        api.close();
        throw e;
      }
      notProved(e);
      api.close();
      throw startError(unproven(agent, that, messageOf(e)), await stderr.settled(), inside);
    } finally {
      clearTimeout(late);
      proving = false;
    }
  }
  return api;
}

/** One select config option an agent offers: its ID, its current value and every value. choices: the same values with their names and descriptions. */
export type OfferedOption = {
  id: string;
  category?: string;
  current?: string;
  values: string[];
  choices?: { value: string; name?: string; description?: string }[];
};

/** What probeAgent reads: the config options an agent offers, whether it takes images in a prompt, and which MCP transports it takes. */
export type Probed = {
  options: OfferedOption[];
  images: boolean;
  mcp?: { http: boolean; stdio: boolean } /** The names of the slash commands the agent advertised, when it said. */;
  commands?: string[] /** What the sandbox refused it as it started, and the setting that allows it. */;
  refused?: string;
};

/**
 * Starts an agent just far enough to read the config options it offers, then stops it. `orbit doctor` uses it to
 * check an agent has what Orbit needs (a mode option, the models and efforts a workflow names). Rejects when the
 * agent can't start, such as when it isn't logged in. commandsMs: how long to wait for an agent that lists no commands.
 */
export async function probeAgent(
  kind: AgentKind,
  cwd: string,
  command?: string[],
  timeoutMs = 30_000,
  commandsMs = 2000,
): Promise<Probed> {
  const agent = spec(kind);
  const { guard } = agent;
  const adapter = command ?? (await agentCommand(kind, { cwd }));
  // Some agents run a project's own code as they start, so a probe is locked too.
  const lock = guard.lock?.() ?? {};
  const env: Record<string, string | undefined> = { ...headlessEnv(), ...lock.env };
  const full = [...adapter, ...(lock.args ?? [])];
  let box: Sandboxed | undefined;
  const cleanUp = () => {
    lock.remove?.();
    box?.remove();
  };
  const spawn = () =>
    Bun.spawn(box?.command ?? full, {
      stdin: "pipe",
      stdout: "pipe",
      stderr: "pipe",
      cwd,
      env: { ...env, ...box?.env },
    });
  let proc: ReturnType<typeof spawn>;
  try {
    const decision = await decideSandbox({ kind: "probe", agent, cwd }, env);
    // Nothing else would hold it, so it never starts.
    if (!decision.works && guard.onlySandbox) throw new GuardError(cantHold(agent.label, decision));
    if (decision.works)
      box = sandboxed(full, env, {
        needs: guard.sandbox!,
        cwd,
        sites: decision.sites,
        githubClosed: decision.githubClosed,
        lock,
      });
    proc = spawn();
  } catch (e) {
    cleanUp();
    throw e;
  }
  running.add(proc);
  void proc.exited.then(() => {
    running.delete(proc);
    cleanUp();
  });
  const stderr = watchStderr(
    proc,
    { agent: kind, probe: true },
    undefined,
    box?.refusals && ((line) => box!.refusals!.line(line)),
  );
  /** What the sandbox refused, with a space before it. */
  const refusals = async () => {
    const note = await box?.refusals?.settled(agent.label);
    return note ? ` ${note}` : "";
  };
  const output = new WritableStream<Uint8Array>({
    write(c) {
      proc.stdin.write(c);
      proc.stdin.flush();
    },
  });
  const refusedNote = async () => {
    const refused = (await refusals()).trim();
    return refused ? { refused } : {};
  };
  let conn: ClientConnection | undefined;
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([
      (async () => {
        conn = connect(output, proc.stdout as ReadableStream<Uint8Array>);
        const { images, mcp } = await initialize(conn, agent);
        const session = await conn.agent.buildSession({ cwd, mcpServers: [] }).start();
        const options = selectsOf(session.newSessionResponse.configOptions ?? []).map(describeOption);
        // Commands come only in an update, sent after the session/new reply.
        let commands: string[] = [];
        const until = Date.now() + commandsMs;
        while (!commands.length && Date.now() < until) {
          const m = await Promise.race([
            session.nextUpdate().catch(() => null),
            Bun.sleep(Math.max(0, until - Date.now())).then(() => null),
          ]);
          if (!m) break;
          if (m.kind !== "stop" && m.update.sessionUpdate === "available_commands_update")
            commands = m.update.availableCommands.map((c) => c.name);
        }
        session.dispose();
        return { options, images, mcp, commands, ...(await refusedNote()) };
      })(),
      new Promise<never>((_, reject) => {
        timer = setTimeout(
          () => reject(new Error(`it didn't answer within ${Math.round(timeoutMs / 1000)} seconds`)),
          timeoutMs,
        );
      }),
    ]);
  } catch (e) {
    conn?.close();
    proc.kill();
    const tail = await stderr.settled();
    const refused = await refusals();
    throw Object.assign(startError(e, tail, refused), refused ? { refused: refused.trim() } : {});
  } finally {
    clearTimeout(timer);
    conn?.close();
    proc.kill();
  }
}

/**
 * The model a session runs, short and lower-case, like "opus-5.5", from its config options. Undefined when the agent's
 * option has no name this can trust, so the caller keeps its own label. Only Claude is read: its choice name ("Opus 5.5")
 * or, for the "default" choice, its description. Other agents give no name yet (not checked live).
 */
export function liveModelName(kind: string, options: OfferedOption[] | undefined): string | undefined {
  if (!isAgent(kind) || !spec(kind).meta) return undefined; // the Claude-style adapter, per the registry
  const option = options?.find((o) => o.id === "model") ?? options?.find((o) => o.category === "model");
  if (!option?.current) return undefined;
  const choice = option.choices?.find((c) => c.value === option.current);
  const short = (s?: string) => {
    const m = s?.trim().match(/^([a-z]+) (\d+(?:\.\d+)*)$/i);
    return m ? `${m[1]!.toLowerCase()}-${m[2]}` : undefined;
  };
  const fromId = option.current.match(/^claude-([a-z]+)-(\d+(?:-\d{1,2})?)(?:-\d{8})?$/);
  return (
    short(choice?.name) ??
    (option.current === "default" ? short(choice?.description) : undefined) ??
    (fromId ? `${fromId[1]}-${fromId[2]!.replace("-", ".")}` : undefined)
  );
}
