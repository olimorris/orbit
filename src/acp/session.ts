import { readdirSync, readFileSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join, resolve } from "node:path";
import * as acp from "@agentclientprotocol/sdk/experimental/v2/unstable";
import * as acp1 from "@agentclientprotocol/sdk/unstable";
import { forbiddenCommand, type Role } from "../guard/commands.ts";
import { log, logError } from "../log.ts";
import { allowedSitesNow, listedNow, offBy, type SandboxAllows } from "../config/sandbox-settings.ts";
import {
  cantHold,
  checkSandbox,
  isSandboxed,
  reachOf,
  removeSandboxes,
  repoFolders,
  repoOf,
  sandboxed,
  type SandboxCheck,
  type Sandboxed,
} from "../sandbox/sandbox.ts";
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

/** An MCP server as session/new takes it. ACP v1 has no `type` on a stdio server. */
function acpServer(s: McpServer, cwd: string, path?: string, v1 = false) {
  if (isUrl(s)) return { type: "http" as const, name: s.name, url: s.url, headers: pairs(s.headers) };
  const { name, command = "", args, env } = s as Extract<McpServer, { command: string }>;
  const found = findCommand(command, cwd, path);
  if (!found) throw new Error(`MCP server "${name}": there's no command "${command}".`);
  const server = { name, command: found, args: args ?? [], env: pairs(env) };
  return v1 ? (server as typeof server & { type: "stdio" }) : { type: "stdio" as const, ...server };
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

/** Where a session runs. none: its agent or this machine has no sandbox, so there's nothing to say about one. */
export type SandboxState = "inside" | "outside" | "none";

/** What a check of the sandbox means for the session it was made for. One with no reason is for an agent with no sandbox settings. */
export const sandboxState = (check: SandboxCheck | { works: false; why: string }): SandboxState =>
  check.works ? "inside" : "reason" in check && check.reason !== "platform" ? "outside" : "none";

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
  /** How hard the agent thinks, set through its effort config option (its ID is in the registry). A value the agent doesn't offer fails the start. */
  effort?: string;
  /** What the session is for, such as orchestrator, implement or review. The debug log uses it, and an agent that can only review starts for no other. */
  role?: string;
  /** The task it works on, for the debug log. */
  task?: string;
  /** Added to the agent's own system prompt. Claude gets it appended through its adapter's _meta, other agents through ACP's systemPrompt, or in front of the first prompt when they refuse it. */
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
   * The ACP session ID of an earlier session to resume with session/resume, after a restart. The session gets these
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
  /** The session is an earlier one, resumed with session/resume: it still has its context. */
  resumed?: boolean;
  /** SessionOptions.resume was set but a fresh session started instead. Why. */
  resumeFailed?: string;
  /** Where the session's start found it runs. Unset for a role that's never sandboxed. */
  sandbox?: SandboxState;
  /** Whether the agent takes images in a prompt: its initialize reply has capabilities.session.prompt.image, or agentCapabilities.promptCapabilities.image on ACP v1. */
  images?: boolean;
  /** The session's select config options as they stand now: each one's current value, and every value with its name and description. */
  options?: OfferedOption[];
  /**
   * Sets the session's model or effort now, through session/set_config_option, so the conversation stays. Throws, saying
   * why, when the agent doesn't offer the option or the value. Missing: the session can't switch in place.
   */
  setOption?(what: "model" | "effort", value: string): Promise<void>;
  /** Resolves when the agent's turn ends: the idle state update after this prompt was accepted. Rejects when the prompt or the turn ends in an error, such as a closed connection, and with UsageLimitError when the agent hit its usage limit or quota. One turn at a time: callers queue. */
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

/** Whether the agent echoes the prompt's user message back as an update, so a turn can be tied to its prompt. An agent that doesn't ends its turn at the first idle after its prompt is accepted. */

/** Tool kinds a read-only session may use. Everything else (edit, delete, move, execute, ...) could change files, so it's denied. */
const harmless = new Set(["read", "search", "fetch", "think"]);

/** What decidePermission reads of a v2 permission request. The subject is the tool call, or the command the agent will run. */
type PermissionParams = {
  title?: string;
  subject?: {
    type: string;
    toolCall?: {
      /** The agent's own name for the tool, such as Write. */ name?: string | null;
      kind?: string | null;
      rawInput?: unknown;
    } | null;
    command?: string;
  } | null;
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
function commandsIn({ title, subject }: PermissionParams): string[] {
  if (subject?.type === "command") return subject.command ? [subject.command] : [];
  const call = subject?.toolCall;
  const raw = (isObject(call?.rawInput) ? call.rawInput : {}) as Record<string, unknown>;
  const given = [raw.command, raw.cmd, raw.commands].flatMap((c) =>
    typeof c === "string"
      ? [c]
      : Array.isArray(c)
        ? [c.filter((w) => typeof w === "string").join(" "), ...c.filter((w): w is string => typeof w === "string")]
        : [],
  );
  if (given.length || call?.kind !== "execute") return given;
  return [title, (call as { title?: string }).title].flatMap((t) =>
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
  const subject = params.subject;
  // A command subject is a command being run. A tool call carries the command in its raw input, when it has one.
  const command =
    subject?.type === "command"
      ? subject.command
      : (subject?.toolCall?.rawInput as { command?: unknown } | null | undefined)?.command;
  const kind = subject?.type === "command" ? "execute" : (subject?.toolCall?.kind ?? "");
  // The command guard also holds here, for an agent that asks before it runs a command: no session merges, pushes or pulls.
  const commands = guard?.anyShape ? commandsIn(params) : typeof command === "string" ? [command] : [];
  const forbidden =
    guard && withTmp(guard.tmp, () => commands.map((c) => forbiddenCommand(c, guard.role, guard.cwd)).find(Boolean));
  const call = subject?.type === "command" ? { name: "Bash", rawInput: { command } } : (subject?.toolCall ?? {});
  const outside = guard?.owned && withTmp(guard.tmp, () => refusesCall(call, guard.owned!, guard.role, guard.cwd));
  if (
    forbidden ||
    outside ||
    (readOnly &&
      !harmless.has(kind) &&
      !(
        subject?.type !== "command" &&
        (orbitTool(params.title) || orbitTool((subject?.toolCall as { title?: string } | null | undefined)?.title))
      ))
  ) {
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
  inputTokens?: number;
  outputTokens?: number;
  cachedReadTokens?: number | null;
  cachedWriteTokens?: number | null;
  thoughtTokens?: number | null;
};

/**
 * One turn's tokens from the usage on a v1 prompt's reply. Cache reads are kept apart. An agent can count thinking inside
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

/** One v2 `token_usage` update's tokens. Here inputTokens has the cached ones in it, and outputTokens the thinking. */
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

/** Where keepUsage puts a v1 reply's usage. */
const USAGE_META = "orbit/usage";

/** The SDK drops `usage` from a v1 prompt's reply, and Antigravity counts its tokens nowhere else in the protocol. It keeps `_meta`, so the usage goes there. */
function keepUsage(stream: acp1.Stream): acp1.Stream {
  const readable = stream.readable.pipeThrough(
    new TransformStream<acp1.AnyMessage, acp1.AnyMessage>({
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
function describeOption(o: {
  id?: string;
  configId?: string;
  category?: string | null;
  currentValue?: string;
}): OfferedOption {
  return {
    id: (o.configId ?? o.id)!,
    ...(o.category ? { category: o.category } : {}),
    current: o.currentValue,
    values: offered(o),
    choices: offeredChoices(o),
  };
}

/** What Orbit uses of a running ACP session. The SDK's v2 session is one, and v1Session makes a v1 session look like one. */
type LiveSession = Pick<
  acp.ActiveSession,
  "sessionId" | "configOptions" | "newSessionResponse" | "prompt" | "nextUpdate" | "setConfigOption" | "dispose"
>;

/** What an agent's initialize reply says it can do, the same for both protocol versions. */
type Caps = { images: boolean; mcp: { http: boolean; stdio: boolean }; systemPrompt: boolean; resume: boolean };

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
type ClientConnection1 = ReturnType<ReturnType<typeof acp1.client>["connect"]>;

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

const ME = { name: "orbit", version: pkg.version };
const INIT_V1 = { protocolVersion: acp1.PROTOCOL_VERSION, clientInfo: ME, clientCapabilities: {} };
const INIT_V2 = { protocolVersion: acp.PROTOCOL_VERSION, info: ME, capabilities: {} };

/** What an agent's reply to `initialize` says it can do, and its version. */
function capsOf(reply: unknown, v1: boolean): Caps & { version?: string } {
  if (v1) {
    const { agentCapabilities: caps, agentInfo } = reply as acp1.InitializeResponse;
    // v1 has no stdio flag: every v1 agent must take stdio MCP servers.
    return {
      version: agentInfo?.version,
      images: !!caps?.promptCapabilities?.image,
      mcp: { http: !!caps?.mcpCapabilities?.http, stdio: true },
      systemPrompt: !!caps?.sessionCapabilities?.systemPrompt,
      resume: !!caps?.sessionCapabilities?.resume,
    };
  }
  const init = reply as acp.InitializeResponse;
  const session = init.capabilities?.session;
  const mcp = (session as { mcp?: { http?: object | null; stdio?: object | null } | null } | undefined)?.mcp;
  // Resume is a baseline session method in v2: an agent with session capabilities has it.
  return {
    version: init.info?.version,
    images: !!session?.prompt?.image,
    mcp: { http: mcp?.http != null, stdio: mcp?.stdio != null },
    systemPrompt: !!session?.systemPrompt,
    resume: !!session,
  };
}

/** An ID no request on the connection uses after: the SDK counts from 0. */
const ASK_ID = 1_000_000;

/**
 * Sends `initialize` before there's a connection, and reads which protocol version the agent answers in. The params hold both
 * versions' fields. An agent that refuses them is asked again in v1's own, because the SDK's v1 agents check them strictly.
 */
async function askVersion(stream: acp1.Stream, agent: AgentSpec): Promise<{ v1: boolean; reply: unknown }> {
  const reader = stream.readable.getReader(),
    writer = stream.writable.getWriter();
  const ask = async (id: number, params: object): Promise<{ result?: unknown; error?: { message?: string } }> => {
    await writer.write({ jsonrpc: "2.0", id, method: "initialize", params } as never);
    for (;;) {
      const { value, done } = await reader.read();
      if (done) throw new Error("The agent's connection closed.");
      // Anything else it says first is about no request of Orbit's.
      const said = value as { id?: unknown; method?: unknown };
      if (said?.id === id && said.method === undefined) return said as never;
    }
  };
  try {
    let said = await ask(ASK_ID, { ...INIT_V1, ...INIT_V2 });
    if (said.error) said = await ask(ASK_ID + 1, INIT_V1);
    if (said.error) throw new Error(said.error.message ?? "The agent refused `initialize`.");
    const version = (said.result as { protocolVersion?: unknown } | null)?.protocolVersion;
    if (version !== 1 && version !== 2)
      throw new Error(
        `${agent.label} answered with ACP version ${JSON.stringify(version) ?? "unknown"}. Orbit speaks versions 1 and 2.`,
      );
    return { v1: version === 1, reply: said.result };
  } finally {
    reader.releaseLock();
    writer.releaseLock();
  }
}

/** Answers the SDK's own `initialize` with the reply the agent has already given, so the agent isn't asked again. The SDK sends no request before it. */
function answered(stream: acp1.Stream, reply: unknown): acp1.Stream {
  let give!: (m: acp1.AnyMessage) => void;
  const readable = stream.readable.pipeThrough(
    new TransformStream<acp1.AnyMessage, acp1.AnyMessage>({
      start(out) {
        give = (m) => out.enqueue(m);
      },
    }),
  );
  const writer = stream.writable.getWriter();
  const writable = new WritableStream<acp1.AnyMessage>({
    async write(m) {
      const { id, method } = m as { id?: unknown; method?: unknown };
      if (method === "initialize") give({ jsonrpc: "2.0", id, result: reply } as never);
      else await writer.write(m);
    },
    close: () => writer.close(),
    abort: (why) => writer.abort(why),
  });
  return { readable, writable };
}

/** What a session does with an agent's requests. on1 answers a v1 permission request, on2 a v2 one. A probe answers none. */
type Answers = {
  on1(p: acp1.RequestPermissionRequest): Promise<acp1.RequestPermissionResponse>;
  on2(p: acp.RequestPermissionRequest): Promise<acp.RequestPermissionResponse>;
};
type Connected = {
  conn: ClientConnection;
  v1: boolean /** Sends `initialize`, checks the agent's version and says what it can do. */;
  initialize(): Promise<Caps>;
};

/** Connects to an agent's process in the protocol version it speaks: the registry's, or the one the agent answers in. */
async function connect(
  agent: AgentSpec,
  output: WritableStream<Uint8Array>,
  input: ReadableStream<Uint8Array>,
  answers?: Answers,
): Promise<Connected> {
  const raw = acp1.ndJsonStream(output, input);
  const asked = agent.protocol === undefined ? await askVersion(raw, agent) : undefined;
  const stream = asked ? answered(raw, asked.reply) : raw;
  const v1 = asked?.v1 ?? agent.protocol === 1;
  let conn: ClientConnection;
  if (v1) {
    const app = acp1.client({ name: "orbit" });
    conn = (answers ? app.onRequest("session/request_permission", ({ params }) => answers.on1(params)) : app).connect(
      keepUsage(stream),
    ) as unknown as ClientConnection;
  } else {
    const app = acp.client({ name: "orbit" });
    conn = (answers ? app.onRequest("session/request_permission", ({ params }) => answers.on2(params)) : app).connect(
      stream as unknown as acp.Stream,
    );
  }
  return {
    conn,
    v1,
    async initialize() {
      const { version, ...caps } = capsOf(
        v1
          ? await (conn.agent as unknown as ClientConnection1["agent"]).request<acp1.InitializeResponse>(
              "initialize",
              INIT_V1,
            )
          : await conn.agent.request("initialize", INIT_V2),
        v1,
      );
      checkVersion(agent, version);
      return caps;
    },
  };
}

type V1Session = LiveSession & {
  /** A v1 permission request in v2's shape. */ permission(
    params: acp1.RequestPermissionRequest,
  ): PermissionParams /** Reports a state v1 has no update for. Does nothing between turns. */;
  state(state: "running" | "requires_action"): void;
};

/**
 * An ACP v1 session in the shape of a v2 one, so the rest of launch() runs both. A v1 prompt's reply is the end of its
 * turn, so prompt() here returns once it's sent, and the reply becomes the idle update that ends a v2 turn.
 */
function v1Session(session: acp1.ActiveSession, conn: ClientConnection1): V1Session {
  type Message = { kind: string; update: { sessionUpdate: string; [k: string]: unknown } };
  const asV2 = (list: unknown) => ((list ?? []) as { id: string }[]).map((o) => ({ ...o, configId: o.id }));
  let configOptions = asV2(session.newSessionResponse.configOptions);
  // What each unfinished tool call has said so far, by ID. A permission request may name only what changed, and
  // decidePermission needs the kind and the command, so the rest comes from here.
  const calls = new Map<string, { title?: string; kind?: string; rawInput?: unknown }>();
  const merge = ({ toolCallId, title, kind, rawInput, status }: acp1.ToolCallUpdate) => {
    const last = calls.get(toolCallId);
    const now = { title: title ?? last?.title, kind: kind ?? last?.kind, rawInput: inputOf(rawInput, last?.rawInput) };
    if (status === "completed" || status === "failed") calls.delete(toolCallId);
    else calls.set(toolCallId, now);
    return now;
  };
  const queue: Message[] = [];
  let waiting: { resolve(m: Message): void; reject(e: unknown): void } | undefined;
  let over: unknown;
  let busy = false;
  const push = (m: Message) => {
    if (waiting) {
      waiting.resolve(m);
      waiting = undefined;
    } else queue.push(m);
  };
  const state = (to: string) => {
    if (busy) push({ kind: "update", update: { sessionUpdate: "state_update", state: to } });
  };
  const stop = (end: Record<string, unknown>) => {
    busy = false;
    push({ kind: "stop", update: { sessionUpdate: "state_update", state: "idle", ...end } });
  };
  // Reads every message as it arrives, so a config option update is never applied after a newer reply.
  void (async () => {
    for (;;) {
      try {
        const m = await session.nextUpdate();
        if (m.kind === "stop") {
          stop({ stopReason: m.response.stopReason, usage: m.response._meta?.[USAGE_META] });
          continue;
        }
        const u = m.update;
        if (u.sessionUpdate === "config_option_update") configOptions = asV2(u.configOptions);
        if (u.sessionUpdate === "tool_call" || u.sessionUpdate === "tool_call_update") merge(u);
        push({
          kind: "update",
          update: { ...u, sessionUpdate: u.sessionUpdate === "tool_call" ? "tool_call_update" : u.sessionUpdate },
        });
      } catch (e) {
        // A rejected prompt is a turn that ended in an error. Anything else means the session or its connection is gone.
        if (busy && !conn.signal.aborted) {
          stop({ stopReason: "error", error: { message: e instanceof Error ? e.message : String(e) } });
          continue;
        }
        over = e ?? new Error("The session is over.");
        waiting?.reject(over);
        return;
      }
    }
  })();
  return {
    sessionId: session.sessionId,
    get configOptions() {
      return configOptions;
    },
    newSessionResponse: session.newSessionResponse,
    async prompt(content: Parameters<acp1.ActiveSession["prompt"]>[0]) {
      busy = true;
      state("running");
      // Its result, or its error, arrives through nextUpdate, after every update the agent sent before it.
      session.prompt(content).catch(() => {});
      return {};
    },
    nextUpdate: () => {
      const next = queue.shift();
      if (next) return Promise.resolve(next);
      return over
        ? Promise.reject(over)
        : new Promise<Message>((resolve, reject) => {
            waiting = { resolve, reject };
          });
    },
    async setConfigOption({ configId, value }: { configId: string; value: string }) {
      const reply = await conn.agent.request("session/set_config_option", {
        sessionId: session.sessionId,
        configId,
        value,
      });
      configOptions = asV2(reply.configOptions);
      return reply;
    },
    dispose() {
      busy = false;
      session.dispose();
    },
    permission: ({ toolCall, options }: acp1.RequestPermissionRequest) => {
      const call = merge(toolCall);
      return { title: call.title, subject: { type: "tool_call", toolCall: { ...toolCall, ...call } }, options };
    },
    state,
  } as unknown as V1Session;
}

type Choice = { id: string; category?: string; noun: string; plural: string };
const MODEL: Choice = { id: "model", category: "model", noun: "model", plural: "models" };

const noOption = (what: Choice, value: string) =>
  `The agent has no ${what.noun} option, so it can't run the ${what.noun} "${value}".`;

/** Sets one of the session's select config options. Throws, naming the options, when the agent doesn't offer the option or the value. */
async function choose(
  session: LiveSession,
  what: Choice,
  value: string,
  missing = noOption(what, value),
): Promise<string> {
  const option =
    session.configOptions?.find((o) => o.type === "select" && o.configId === what.id) ??
    (what.category
      ? session.configOptions?.find((o) => o.type === "select" && o.category === what.category)
      : undefined);
  const values = option ? offered(option) : [];
  if (!option) throw new Error(missing);
  if (!values.includes(value))
    throw new Error(`The agent doesn't offer the ${what.noun} "${value}". Its ${what.plural}: ${values.join(", ")}.`);
  if ((option as { currentValue?: string }).currentValue === value) return option.configId;
  await session.setConfigOption({ configId: option.configId, type: "id", value });
  return option.configId;
}

/** Sets the session's model through its "model" config option, the same way for every agent. */
const chooseModel = (session: LiveSession, model: string) => choose(session, MODEL, model);

/** Sets the mode an agent's guard needs, through its "mode" config option. With no mode option, nothing else keeps it in bounds, so the start fails. */
const chooseMode = (session: LiveSession, mode: string) =>
  choose(
    session,
    { id: "mode", category: "mode", noun: "mode", plural: "modes" },
    mode,
    `The agent has no mode option, so Orbit can't make it "${mode}" and won't start it without that.`,
  );

/** The effort option's ID differs by agent, so it comes from the registry, or from what the agent offers. */
const chooseEffort = (session: LiveSession, agent: AgentSpec, effort: string) =>
  choose(
    session,
    {
      id:
        effortOption(
          agent,
          session.configOptions?.filter((o) => o.type === "select"),
        )?.configId ??
        agent.effortId ??
        "",
      noun: "effort",
      plural: "efforts",
    },
    effort,
  );

/** The agent a session runs. One the user added is as the session's options say, since the supervisor reads no config. An agent of Orbit's own is never taken from there. */
function agentOf(kind: AgentKind, added?: AddedAgent): AgentSpec {
  return added?.name === kind && !Object.hasOwn(AGENTS, kind) ? addedSpec(added) : spec(kind);
}

/** The usage limit's name for an agent. limitOf reads it back as one word that starts with a letter. */
const limitName = (kind: AgentKind) => (/^[a-z]/i.test(kind) ? kind : `agent_${kind}`).replace(/\W/g, "_");

/** What a worker is told on Linux, where the sandbox mounts each file it owns (src/sandbox/linux/placeholders.ts). */
const MOUNTED_FILES = `In this sandbox:
- A new file the task owns by its full name is there already, and empty. Read it, then write it. Orbit removes the ones you leave empty.
- A new folder the task owns with no \`/\` or \`/**\` at its end is an empty file, because Orbit can't tell it's a folder. You can't make it.
- A file the task owns by its full name can't be deleted, renamed or replaced, only written in place. "Device or resource busy" means you tried.
- "Read-only file system" means the task doesn't own that path, or the sandbox can't open it.
If the task needs one of these, call \`report_blocked\` with each path in \`paths\`, and leave \`stoppedBySandbox\` out. Orbit then says what the task should own instead. Add \`stoppedBySandbox: true\` only for a path that owning more can't fix: a file at the top of the repo that has to be replaced, or one you were told the sandbox never opens.`;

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
  // Each tool call's title, by ID. Codex's permission request for an MCP tool names only the call's ID and a generic title ("Run MCP tool?"), so the title comes from the call itself.
  const titles = new Map<string, string>();
  // And its kind and input. How an agent with no lock of its own words a request isn't known, so it may name only the ID of a call that runs a command.
  const described = new Map<string, { kind?: string | null; rawInput?: unknown }>();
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
  /** An error's message with what the sandbox refused, once macOS has had time to report it. */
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
    if (isSandboxed(opts.role)) {
      const works = opts.role === "implement",
        list = works ? "reposWithoutWorkerSandbox" : "reposWithoutSandbox";
      // A reviewer reads code that may be hostile, and a worker runs what it wrote, so neither gets the sites the others can reach.
      const sites = works || opts.role === "review" ? [] : (opts.allowedSites ?? allowedSitesNow());
      const check = guard.sandbox
        ? await checkSandbox(
            env,
            (opts.withoutSandbox ?? listedNow(repoOf(opts.cwd), list)) ? offBy(list) : undefined,
            reachOf(guard.sandbox, sites),
          )
        : { works: false as const, why: `Orbit has no sandbox settings for ${agent.label}` };
      // Nothing else would hold it, so it never starts.
      if (!check.works && guard.onlySandbox)
        throw new GuardError(
          "reason" in check ? cantHold(agent.label, check) : `${agent.label} can't start: ${check.why}.`,
        );
      if (check.works)
        box = sandboxed(check.srt, command, {
          needs: guard.sandbox!,
          cwd: opts.cwd,
          resume: opts.resume,
          saved: opts.role === "spec",
          sites: check.githubClosed && sites === "any" ? [] : sites,
          githubClosed: check.githubClosed,
          hideKeys: !works && opts.role !== "review",
          ...(works ? { build: { owned: opts.owned ?? [], tmp: opts.env?.TMPDIR } } : {}),
          ...(opts.role === "orchestrator" ? { orchestrator: opts.sandboxAllows ?? {} } : {}),
          ...(opts.role === "review" ? { shots: opts.shotsFolder } : {}),
          lock,
          mcp,
          serversPort: outside?.port,
          onRefused: () => refusedNews(),
        });
      if (check.works && check.githubClosed) refusedNews();
      runs = sandboxState(check);
      sandbox = check.works
        ? {
            on: true,
            ...(check.githubClosed
              ? { [sites === "any" ? "onlyListedSites" : "githubClosed"]: check.githubClosed }
              : {}),
          }
        : { on: false, why: check.why };
    }
    proc = spawn();
  } catch (e) {
    cleanUp();
    throw e;
  }
  const inside = box ? IN_SANDBOX : "";
  const instructions =
    [opts.instructionsBySandbox?.[runs ?? "none"] ?? opts.instructions, skillText, box?.moved && MOUNTED_FILES]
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
  const answer = (p: PermissionParams) => {
    const callId = (p.subject?.toolCall as { toolCallId?: string } | null | undefined)?.toolCallId;
    const known = callId ? titles.get(callId) : undefined;
    const before = callId ? described.get(callId) : undefined;
    if (before && p.subject?.toolCall)
      p = {
        ...p,
        subject: {
          ...p.subject,
          toolCall: {
            ...p.subject.toolCall,
            kind: p.subject.toolCall.kind ?? before.kind,
            rawInput: inputOf(p.subject.toolCall.rawInput, before.rawInput),
          },
        },
      };
    const call = p.subject?.toolCall as { name?: string; rawInput?: unknown } | null | undefined;
    const own = !!guard.callsOrbit?.(call?.name, call?.rawInput);
    const decision = decidePermission(
      known && p.subject?.toolCall
        ? { ...p, subject: { ...p.subject, toolCall: { ...p.subject.toolCall, title: known } as never } }
        : p,
      readOnly && !own && !guard.onlySandbox,
      {
        role: opts.guardRole ?? (opts.role === "orchestrator" ? "orchestrator" : "agent"),
        cwd: opts.cwd,
        ...(plugins.length ? { owned: opts.owned ?? [], tmp: box?.tmp ?? env.TMPDIR } : {}),
        ...(guard.onlySandbox ? { anyShape: true } : {}),
      },
    );
    const tc = p.subject;
    log(
      "acp",
      "permission",
      {
        role: opts.role,
        tool: p.title,
        kind: tc?.type === "command" ? "execute" : tc?.toolCall?.kind,
        readOnly,
        decision: decision.outcome,
        subject: tc,
      },
      opts.task,
    );
    const chosen = (decision.outcome as { optionId?: string }).optionId;
    const refused =
      decision.outcome.outcome === "cancelled" ||
      p.options.find((o) => o.optionId === chosen)?.kind.startsWith("reject");
    if (refused)
      emit({
        kind: "denied",
        title:
          tc?.type === "command"
            ? String(tc.command ?? "a command")
            : (known ?? tc?.toolCall?.kind ?? p.title ?? "a tool call"),
      });
    return decision;
  };
  let live1: V1Session | undefined;
  // Set as the session starts, once the agent's protocol version is known.
  let v1 = false;
  let conn!: ClientConnection;
  let ctx!: ClientConnection["agent"];
  /** The session as the rest of launch() uses it, whichever version the agent speaks. */
  const live = (s: acp.ActiveSession): LiveSession =>
    v1 ? (live1 = v1Session(s as unknown as acp1.ActiveSession, conn as unknown as ClientConnection1)) : s;
  const who = { role: opts.role, agent: kind, model: opts.model };
  let stopped = false;
  const stopProcess = () => {
    stopped = true;
    conn?.close();
    proc.kill();
    outside?.stop();
  };

  let session!: LiveSession;
  // Instructions that didn't go in the system prompt go in front of the first prompt.
  let preface = "";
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
    const connected = await connect(agent, output, proc.stdout as ReadableStream<Uint8Array>, {
      async on1(params) {
        live1?.state("requires_action");
        try {
          return answer(
            live1?.permission(params) ?? {
              subject: { type: "tool_call", toolCall: params.toolCall },
              options: params.options,
            },
          );
        } finally {
          live1?.state("running");
        }
      },
      on2: async (params) => answer(params as PermissionParams),
    });
    ({ conn, v1 } = connected);
    ctx = conn.agent;
    // The start gave up while the agent was still being asked.
    if (stopped) {
      conn.close();
      throw new Error("The session was closed.");
    }
    const caps = await connected.initialize();
    images = caps.images;
    // An agent that can't take a kind of MCP server would never see its tools, so it doesn't start.
    for (const transport of ["http", "stdio"] as const) {
      const needing = mcp.filter((s) => (isUrl(s) ? "http" : "stdio") === transport).map((s) => `"${s.name}"`);
      if (needing.length && !caps.mcp[transport])
        throw new Error(
          `${kind} doesn't support MCP servers over ${transport}, which ${needing.length === 1 ? "this server needs" : "these servers need"}: ${needing.join(", ")}.`,
        );
    }
    const mcpServers = mcp.map((s) => acpServer(s, opts.cwd, env.PATH, v1));
    const request: acp.NewSessionRequest = { cwd: opts.cwd, mcpServers };
    if (agent.meta) {
      // The adapter reads its own system prompt and options from _meta, so the agent's prompt stays and the instructions are appended.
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
      request._meta = {
        ...(instructions ? { systemPrompt: { append: instructions } } : {}),
        claudeCode: { options },
      };
    } else if (instructions) {
      if (caps.systemPrompt) request.systemPrompt = { mode: "append", content: [{ type: "text", text: instructions }] };
      else preface = instructions + "\n\n";
    }
    const start = async (r: acp.NewSessionRequest) => live(await ctx.buildSession(r).start());
    // The reply has no session ID, so it's attached under the one asked for.
    if (opts.resume) {
      if (!caps.resume)
        resumeFailed = `${kind} doesn't advertise ${v1 ? "session/resume" : "session support"}, so it can't resume a session.`;
      else {
        try {
          const response = await ctx.request("session/resume", {
            sessionId: opts.resume,
            cwd: request.cwd,
            mcpServers: request.mcpServers,
            ...(request.systemPrompt ? { systemPrompt: request.systemPrompt } : {}),
            ...(request._meta ? { _meta: request._meta } : {}),
          });
          // attachSession is private in the SDK's types but is how its own start() wraps a session/new reply.
          session = live(
            (ctx as unknown as { attachSession(r: acp.NewSessionResponse): acp.ActiveSession }).attachSession({
              ...response,
              sessionId: opts.resume,
            }),
          );
          resumed = true;
        } catch (e) {
          resumeFailed = e instanceof Error ? e.message : String(e);
          log("acp", "resume_failed", { ...who, sessionId: opts.resume, error: resumeFailed }, opts.task);
        }
      }
    }
    // Its sandbox lets it write the resumed session's files alone, so a fresh one would never be saved.
    if (resumeFailed && startsAfresh) return;
    try {
      if (!session) session = await start(request);
    } catch (e) {
      // An agent that refuses the system prompt still gets the instructions, in front of the first prompt.
      if (!request.systemPrompt) throw e;
      log("acp", "system_prompt_refused", { ...who, error: String(e) }, opts.task);
      preface = instructions + "\n\n";
      delete request.systemPrompt;
      session = await start(request);
    }
    // The mode comes first: a session that can't be made safe never gets as far as its model. A resumed session gets the same, so a changed setting applies.
    if (guard.setsModeToAccess && opts.access) await chooseMode(session, opts.access);
    if (lock.mode) {
      try {
        await chooseMode(session, lock.mode);
      } catch (e) {
        throw unproven(agent, "guard mode is on", messageOf(e));
      }
      proved({ mode: lock.mode });
    }
    if (opts.model) await chooseModel(session, opts.model);
    if (opts.effort) await chooseEffort(session, agent, opts.effort);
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
      systemPrompt: agent.meta ? "meta" : preface ? "preface" : instructions ? "append" : "none",
    },
    opts.task,
  );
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
  // ACP v2 lists them in the session/new reply, in later updates, or both.
  if (session.newSessionResponse.availableCommands?.length) commands(session.newSessionResponse.availableCommands);

  // A prompt returns as soon as the agent takes it. Its turn ends with the next idle state update, so one turn runs at a time.
  // On ACP v1 the reply is the end of the turn, and v1Session turns it into that idle.
  // It ends at the first idle after the prompt's own user message. The prompt's reply and its echo can come in either order.
  type Turn = {
    /** The last message the agent has sent in this turn. */ last: string /** That message's ID, when the agent gives one. */;
    lastId?: string /** A tool call came since. */;
    cut?: boolean;
    accepted: boolean /** The reply's messageId, once it's known. */;
    messageId?: string /** The prompt's user message has come back. */;
    echoed: boolean;
    echoId?: string;
    early?: { error?: string };
    end(error?: string): void;
    fail(e: unknown): void;
  };
  let turn: Turn | undefined;
  /** Adds text to the turn's last message. A new ID starts a new message. With no IDs, a tool call in between does. */
  const hear = (t: Turn, text: string, id?: string) => {
    if (id ? id !== t.lastId : t.cut) t.last = "";
    t.last += text;
    t.lastId = id;
    t.cut = false;
  };
  let closed = false;
  // The agent's last reported state, and whether anything happened since the last idle that counted. An idle with
  // nothing before it repeats a snapshot, and doesn't end a turn or report usage twice.
  let state = "idle";
  let active = false;
  const seen = new Set<string>();

  const tokens = (t: ReturnType<typeof tokensOf>, raw: object) => {
    log("acp", "tokens", { role: opts.role, agent: kind, sessionId: session.sessionId, ...t, ...raw }, opts.task);
    emit({ kind: "tokens", ...t });
  };
  // A v2 agent reports each model call on its own. A turn's calls are added up and reported once, at its idle.
  let calls: (ReturnType<typeof tokensOf> & { calls: number }) | undefined;
  const reportCalls = () => {
    if (calls) {
      const { calls: n, ...t } = calls;
      calls = undefined;
      tokens(t, { calls: n });
    }
  };

  const onIdle = (u: { stopReason?: string | null; usage?: Usage | null; error?: { message?: string } | null }) => {
    const stopReason = u.stopReason ?? "end_turn";
    note("stop", { stopReason });
    if (u.usage) tokens(tokensOf(u.usage), { raw: u.usage });
    reportCalls();
    emit({ kind: "done", stopReason });
    const error =
      stopReason === "error" ? (u.error?.message ?? "the agent stopped with an error") : stopProblem(stopReason);
    if (!turn) return;
    // An idle before the prompt's own message is an older turn's. An error ends the turn whatever came before it.
    // An agent that doesn't echo messages ends its turn at the first idle after its prompt is accepted.
    // A v1 idle is made from the prompt's own reply, so it needs no echo.
    if (!v1 && stopReason !== "error" && agent.echoesPrompt && !turn.echoed) return;
    // The idle can arrive before the reply to the prompt that started the turn. It counts once the prompt is accepted.
    if (!turn.accepted) turn.early = { error };
    else turn.end(error);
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

  void (async () => {
    for (;;) {
      const m = await session.nextUpdate().catch(() => null);
      if (!m) {
        flushText();
        return;
      }
      lastUpdate = Date.now();
      const u = m.update as { sessionUpdate: string; [k: string]: any };
      if (m.kind === "stop") {
        // An idle that carries an error counts even with nothing before it: it's how a turn that failed to start ends.
        if (state === "idle" && !active && (u as { stopReason?: string }).stopReason !== "error") {
          note("state_update", { state: "idle", repeated: true });
          continue;
        }
        state = "idle";
        active = false;
        emit({ kind: "state", state: "idle" });
        onIdle(u as never);
        continue;
      }
      if (u.sessionUpdate === "state_update") {
        active = true;
        if (u.state !== state) {
          state = u.state;
          note("state_update", { state: u.state });
          if (u.state === "running" || u.state === "requires_action") emit({ kind: "state", state: u.state });
        }
      } else if (u.sessionUpdate === "user_message" || u.sessionUpdate === "user_message_chunk") {
        active = true;
        // The first one after the prompt went out is the prompt's own, unless the agent says it's another message's.
        if (turn && !turn.echoed && !(turn.messageId && u.messageId && turn.messageId !== u.messageId)) {
          turn.echoed = true;
          turn.echoId = u.messageId ?? undefined;
        }
      } else if (u.sessionUpdate === "agent_message_chunk" && u.content.type === "text") {
        active = true;
        said += u.content.text;
        if (turn) hear(turn, u.content.text, u.messageId ?? undefined);
        emit({ kind: "text", text: u.content.text });
      } else if (u.sessionUpdate === "tool_call_update") {
        active = true;
        if (turn) turn.cut = true;
        // A tool call arrives as upserts: the first one for an ID is the call, the rest update it.
        const first = !seen.has(u.toolCallId);
        seen.add(u.toolCallId);
        if (u.title) titles.set(u.toolCallId, u.title);
        if (guard.onlySandbox) {
          const last = described.get(u.toolCallId);
          described.set(u.toolCallId, { kind: u.kind ?? last?.kind, rawInput: inputOf(u.rawInput, last?.rawInput) });
        }
        if (u.status === "failed" && box?.refusals)
          box.refusals.failed(JSON.stringify(u.content ?? u.rawOutput ?? "").replaceAll("\\n", "\n"));
        const detail = u.status === "failed" ? JSON.stringify(u.content ?? u.rawOutput ?? "").slice(0, 600) : undefined;
        const skill =
          u.status === "completed" && !isGivenSkillText(agent) ? openedSkill(titles.get(u.toolCallId)) : undefined;
        note(first ? "tool_call" : "tool_update", {
          id: u.toolCallId,
          name: u.title,
          status: u.status,
          ...(detail ? { detail } : {}),
        });
        emit({
          kind: "tool",
          id: u.toolCallId,
          title: u.title ?? "",
          status: u.status ?? undefined,
          detail,
          ...(u.kind ? { toolKind: u.kind } : {}),
          ...(u.rawInput !== undefined && u.rawInput !== null ? { input: u.rawInput } : {}),
          ...(u.locations?.length
            ? {
                locations: u.locations.map((l: { path: string; line?: number | null }) => ({
                  path: l.path,
                  ...(l.line != null ? { line: l.line } : {}),
                })),
              }
            : {}),
          ...(skill ? { skill } : {}),
        });
      } else if (u.sessionUpdate === "usage_update") {
        note("usage", { used: u.used, size: u.size });
        emit({ kind: "usage", used: u.used, size: u.size ?? 0 });
      } else if (u.sessionUpdate === "token_usage") {
        const t = reportedTokens(u.usage),
          had = calls;
        calls = {
          input: (had?.input ?? 0) + t.input,
          output: (had?.output ?? 0) + t.output,
          cacheRead: (had?.cacheRead ?? 0) + t.cacheRead,
          cacheWrite: (had?.cacheWrite ?? 0) + t.cacheWrite,
          calls: (had?.calls ?? 0) + 1,
        };
        // Between turns there's no idle to wait for.
        if (state === "idle") reportCalls();
      } else if (u.sessionUpdate === "available_commands_update") commands(u.availableCommands);
      else note("update", { sessionUpdate: u.sessionUpdate });
    }
  })().catch((e) => logError("acp", "session_updates", e, opts.task));

  // The connection ended (the agent exited, or Orbit closed it): a turn still waiting will never end.
  void conn.closed.then(async () => {
    closed = true;
    const tail = await stderr.settled();
    turn?.fail(new Error(withStderr(await withRefusals("The agent's connection closed." + inside), tail)));
  });

  const readOptions = () =>
    (session.configOptions ?? []).filter((o) => o.type === "select").map((o) => describeOption(o as never));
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
      const id = what === "model" ? await chooseModel(session, value) : await chooseEffort(session, agent, value);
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
      if (!closed && !turn && box?.moved?.()) await startAgain();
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
          accepted: false,
          echoed: false,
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
      // Settles only when the turn fails, so a stalled or closed turn doesn't wait on a reply that won't come.
      const gone = done.then(() => new Promise<never>(() => {}));
      gone.catch(() => {});
      startClock(mine);
      try {
        // The turn can end before the prompt's reply: a stall, or a closed connection. Don't wait on a reply that won't come.
        const reply = await Promise.race([
          gone,
          session.prompt(
            pasted?.length
              ? [
                  { type: "text", text: sent },
                  ...pasted.map((i) => ({ type: "image" as const, data: i.data, mimeType: i.mimeType })),
                ]
              : sent,
          ),
        ]);
        mine.accepted = true;
        mine.messageId = reply.messageId ?? undefined;
        // An echo of some other message isn't this prompt's.
        if (mine.echoed && mine.echoId && mine.messageId && mine.echoId !== mine.messageId) mine.echoed = false;
        note("prompt_accepted", { messageId: reply.messageId });
        if (mine.early) mine.end(mine.early.error);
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
    if (guard.onlySandbox) {
      const check = await checkSandbox(
        env,
        listedNow(repoOf(cwd)) ? offBy("reposWithoutSandbox") : undefined,
        guard.sandbox!.sites,
      );
      if (!check.works) throw new GuardError(cantHold(agent.label, check));
      box = sandboxed(check.srt, full, { needs: guard.sandbox!, cwd, githubClosed: check.githubClosed, lock });
    }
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
        const connected = await connect(agent, output, proc.stdout as ReadableStream<Uint8Array>);
        conn = connected.conn;
        const { images, mcp } = await connected.initialize();
        if (connected.v1) {
          const session = await (conn as unknown as ClientConnection1).agent
            .buildSession({ cwd, mcpServers: [] })
            .start();
          const options = (session.newSessionResponse.configOptions ?? [])
            .filter((o) => o.type === "select" && o.id)
            .map((o) => describeOption(o as never));
          session.dispose();
          return { options, images, mcp, ...(await refusedNote()) };
        }
        const session = await conn.agent.buildSession({ cwd, mcpServers: [] }).start();
        const options = (session.configOptions ?? [])
          .filter((o) => o.type === "select")
          .map((o) => describeOption(o as never));
        // Commands come in the session/new reply, or in an update just after it.
        const names = (list: unknown) => (Array.isArray(list) ? list : []).map((c) => String(c.name));
        let commands = names(session.newSessionResponse.availableCommands);
        const until = Date.now() + commandsMs;
        while (!commands.length && Date.now() < until) {
          const m = await Promise.race([
            session.nextUpdate().catch(() => null),
            Bun.sleep(Math.max(0, until - Date.now())).then(() => null),
          ]);
          if (!m) break;
          const u = m.update as { sessionUpdate?: string; availableCommands?: unknown };
          if (u?.sessionUpdate === "available_commands_update") commands = names(u.availableCommands);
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
