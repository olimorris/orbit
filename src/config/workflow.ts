import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { homedir } from "node:os";
import {
  addedAgentsRead,
  agentList,
  agentNames,
  DEFAULT_AGENT,
  isAgent,
  useAddedAgents,
  type AgentKind,
} from "../agents/registry.ts";
import { ADDED_AGENTS, readAddedAgents } from "./added-agents.ts";
import {
  checkPlugins,
  isPluginSkill,
  pluginIdOf,
  pluginProblems,
  pluginSkillProblem,
  type PluginExec,
} from "../acp/plugins.ts";
import type { McpServer } from "../acp/session.ts";
import type { Icons } from "../tui/icons.ts";
import type { Keys } from "../tui/keys.ts";
import { autonomyLevels, autonomyOf, autonomyTable, isAutonomy } from "./autonomy.ts";
import { collectProblems, type ConfigProblems, type KnownAgents } from "./problems.ts";
import { agentOf, defaultAgentOf, effortOf, instructionsText, refOf, type AgentRef } from "./role.ts";
import { defaultOf, FILES, resolve, settingNames, settingProblems, type SettingName } from "./settings.ts";
import { ALLOWED_SITES, SANDBOX_ALLOWS, type SandboxAllows } from "./without-sandbox.ts";
import { readWorkflow, type Workflow, type WorkflowReading } from "./workflow-reading.ts";

export { isAgent };
export type { Stage, StageKind } from "./lifecycle.ts";
export type { ConfigProblem, ConfigProblems } from "./problems.ts";
export { instructionSkills, modelSkillsLine, skillsLine, type AgentRef } from "./role.ts";
export {
  commitsOf,
  commitsProblems,
  defaultWorkflow,
  proofOf,
  proofProblems,
  taskLifecycle,
  type NamedLifecycle,
  type NamedWorkflow,
  type ProofConfig,
  type Step,
  type TaskLifecycle,
  type Workflow,
  type WorkflowStep,
} from "./workflow-reading.ts";

/** What the orchestrator does with an issue an agent finds outside its task. */
export type FoundIssues = "ask" | "roadmap" | "task";
/** What the orchestrator does with a reviewer's findings that don't block the merge. */
export type ReviewNits = "ignore" | "roadmap" | "task";
/** The roles an MCP server can be limited to. report is research and design, worker is build and fixing review findings. */
export const MCP_ROLES = ["orchestrator", "helper", "spec", "report", "worker", "reviewer"] as const;
export type McpRole = (typeof MCP_ROLES)[number];
export type RoleServer = McpServer & { roles?: McpRole[] };

export type Settings = {
  /** instructions: the team's and your own rules, added to the orchestrator's prompt. Same shape as a stage's. */
  orchestrator: AgentRef & {
    /** Tokens of context past which the orchestrator is compacted. 0 turns it off. */ compactAtTokens: number;
    instructions?: string;
    mcpServers?: McpServer[];
    useAgentsOwnMcpServers?: boolean /** The orchestrator also picks skills for a task itself. Unset is false. */;
    pickSkillsForTasks?: boolean;
    foundIssues?: FoundIssues;
    reviewNits?: ReviewNits /** What the sandbox opens for the tools it starts, from the personal config only (ADR 0081). Unset: nothing more. */;
    sandboxAllows?: SandboxAllows;
  };
  /** Which agent runs the orchestrator's helpers (ADR 0045). */
  helper: AgentRef;
  /** max: how many tasks run at once. startOverlappingTasks: whether a worker that would sit idle takes a task that shares owned paths with a running one. maxAcrossRepos: how many tasks run at once across every open Orbit, from the personal config only. Unset means no shared limit. maxAcrossReposWhenQuiet: how many tasks across every open Orbit a quiet machine may go up to, past both limits, from the personal config only (ADR 0062). Unset, none start past them. */
  workers: { max: number; startOverlappingTasks: boolean; maxAcrossRepos?: number; maxAcrossReposWhenQuiet?: number };
  /** The top-level mcpServers, merged by name. Each reaches the roles it names, or every role. */
  mcpServers?: RoleServer[];
  /** Every server by role: the top-level list plus orchestrator.mcpServers, which is orchestrator-only. What sessions get. */
  allServers?: RoleServer[];
  /** Token budgets, per task and per run. Unset means no limit. */
  budget: { tokensPerTask?: number; totalTokens?: number };
  /** Where update_roadmap writes the roadmap, relative to the repo root. */
  roadmap: string;
  /** The folder the repo keeps its ADRs in. The spec, design and review agents are told about it. */
  adr?: string;
  /** timeoutMinutes: how long a check gets before Orbit stops it and it fails. concurrency: how many checks run at once, across all tasks. */
  checks: { timeoutMinutes: number; concurrency: number };
  /** Whether Orbit keeps the machine awake while a task is working. */
  keepAwake: boolean;
  /** Whether new work is held while the machine is short of memory or CPU, from the personal config only (ADR 0061). */
  holdNewWorkWhenMachineBusy: boolean;
  /** The repos whose agents, the orchestrator included and workers not, run outside the sandbox (ADR 0070), as the user wrote them. From the personal config only. */
  reposWithoutSandbox: string[];
  /** The sites that every role but a worker and a reviewer may reach inside the sandbox, besides its agent's own (ADR 0074). Unset is any site. From the personal config only. */
  allowedSitesForAllButWorkersAndReviewers?: string[];
  /** The repos whose workers and checks run outside the sandbox (ADR 0075). From the personal config only. */
  reposWithoutWorkerSandbox: string[];
  /** The skills each role gets, from the top-level skills: list (ADR 0033). Unset: stage agents get none and the orchestrator keeps all. */
  skills?: SkillRule[];
  /** The skills that come with a model, from the top-level modelSkills: list (ADR 0051). Unset: none do. */
  modelSkills?: ModelRule[];
  /** The Claude Code plugins each stage role turns on, from the top-level plugins: list (ADR 0053). Unset: none. */
  plugins?: PluginRule[];
};

/** The roles a skills entry can name, the same as an MCP server's. report is research and design, worker is build and its fixes. */
export const SKILL_ROLES = ["orchestrator", "spec", "report", "worker", "reviewer"] as const;
export type SkillRole = (typeof SKILL_ROLES)[number];
/** One skills entry. No roles: every stage role (not the orchestrator). */
export type SkillRule = { name: string; roles?: SkillRole[] };

/** The roles a task's own skills can go to: every stage role. */
export const TASK_SKILL_ROLES = SKILL_ROLES.filter((r) => r !== "orchestrator");
export type TaskSkillRole = Exclude<SkillRole, "orchestrator">;
/** A skill the orchestrator gave one task, and the roles that get it (ADR 0043). */
export type TaskSkill = { name: string; roles: TaskSkillRole[] };

/** create_task's skills as a task saves them: no roles is the worker, and a name given twice is one entry. Throws on a bad one. */
export function taskSkills(raw: unknown): TaskSkill[] {
  if (raw === undefined || raw === null) return [];
  if (!Array.isArray(raw)) throw new Error("skills must be a list of { name, roles? }.");
  const byName = new Map<string, TaskSkill>();
  raw.forEach((e, i) => {
    const name = e?.name;
    if (typeof name !== "string" || !name.trim())
      throw new Error(`skills[${i}] has no name. Send each skill as { name, roles? }.`);
    // The name goes into a comma-separated line of the agent's instructions, and names a folder.
    if (/[\s,/\\]/.test(name))
      throw new Error(
        `The skill name ${JSON.stringify(name)} isn't one: it has a space, a comma or a slash. Send the skill's name alone, like "pdf", with one entry for each skill.`,
      );
    const roles = e.roles ?? [];
    if (!Array.isArray(roles))
      throw new Error(`The skill "${name}" has roles that aren't a list. Roles are ${TASK_SKILL_ROLES.join(", ")}.`);
    const unknown = roles.filter((r) => !(TASK_SKILL_ROLES as readonly unknown[]).includes(r));
    if (unknown.length)
      throw new Error(
        `The skill "${name}" names ${unknown.map((r) => JSON.stringify(r)).join(", ")}, which a task's skill can't go to. Roles are ${TASK_SKILL_ROLES.join(", ")}.`,
      );
    const had = byName.get(name)?.roles ?? [];
    byName.set(name, { name, roles: [...new Set([...had, ...(roles.length ? roles : ["worker" as const])])] });
  });
  return [...byName.values()];
}

/** One plugins entry: a plugin's full ID, `plugin@marketplace`, and the stage roles it's on for. No roles: every one. */
export type PluginRule = { name: string; roles?: TaskSkillRole[] };

/** The skills or plugins entries of a config file as written, each with what's wrong with it. Wrong entries are left out of rules. */
function readRoleEntries<R extends string>(
  layer: any,
  key: "skills" | "plugins",
  known: readonly R[],
): { rules: { name: string; roles?: R[] }[]; problems: string[] } {
  const isKnown = (r: unknown): r is R => (known as readonly unknown[]).includes(r);
  const list = layer?.[key];
  if (list === undefined || list === null) return { rules: [], problems: [] };
  if (!Array.isArray(list)) return { rules: [], problems: [`${key} isn't a list, so it's skipped.`] };
  const rules: { name: string; roles?: R[] }[] = [];
  const problems: string[] = [];
  list.forEach((e, i) => {
    if (!filled(e?.name)) return void problems.push(`${key}[${i}] is skipped: it has no name.`);
    if (e.roles === undefined || e.roles === null) return void rules.push({ name: e.name });
    if (!Array.isArray(e.roles)) return void problems.push(`${key}[${i}] (${e.name}) is skipped: roles isn't a list.`);
    const unknown = e.roles.filter((r: unknown) => !isKnown(r));
    if (unknown.length)
      problems.push(
        `${key}[${i}] (${e.name}) names ${unknown.map((r: unknown) => JSON.stringify(r)).join(", ")}, which ${unknown.length === 1 ? "isn't a role" : "aren't roles"}, so ${unknown.length === 1 ? "it's" : "they're"} ignored. Roles are ${known.join(", ")}.`,
      );
    rules.push({ name: e.name, roles: e.roles.filter(isKnown) });
  });
  return { rules, problems };
}

const readSkills = (layer: any) => readRoleEntries(layer, "skills", SKILL_ROLES);
const readPlugins = (layer: any) => readRoleEntries(layer, "plugins", TASK_SKILL_ROLES);

/** The lists of the config files merged by name. A later layer wins. */
function mergeByName<T extends { name: string }>(lists: T[][]): T[] {
  return [...new Map(lists.flat().map((r) => [r.name, r])).values()];
}
export const mergeSkills = (...layers: any[]): SkillRule[] => mergeByName(layers.map((l) => readSkills(l).rules));
export const mergePlugins = (...layers: any[]): PluginRule[] => mergeByName(layers.map((l) => readPlugins(l).rules));

/**
 * The skills a role's session gets. A stage role gets the entries that name it or name no role, and the skills its stage's
 * instructions.skills lists. The orchestrator gets "all" unless an entry names it, and then only those.
 */
export function skillsFor(rules: SkillRule[] | undefined, role: SkillRole, extra: string[] = []): string[] | "all" {
  const list = rules ?? [];
  if (role === "orchestrator") {
    const named = list.filter((r) => r.roles?.includes("orchestrator"));
    return named.length ? named.map((r) => r.name) : "all";
  }
  return [...new Set([...list.filter((r) => !r.roles || r.roles.includes(role)).map((r) => r.name), ...extra])];
}

/** The merged skills entries of both config files, read now. The engine uses it each time it starts a session, so a change applies to the next one. */
export function loadSkillRules(repo: string, home = homedir()): SkillRule[] {
  try {
    return mergeSkills(teamSettings(repo), mySettings(home));
  } catch {
    return [];
  }
}

/** The merged plugins entries of both config files, read now, as loadSkillRules reads skills. */
export function loadPluginRules(repo: string, home = homedir()): PluginRule[] {
  try {
    return mergePlugins(teamSettings(repo), mySettings(home));
  } catch {
    return [];
  }
}

/** The IDs of the plugins a stage role turns on. */
export const pluginsFor = (rules: PluginRule[] | undefined, role: TaskSkillRole): string[] =>
  (rules ?? []).filter((r) => !r.roles || r.roles.includes(role)).map((r) => r.name);

/**
 * Why a role's session can't use one of these skills, for the first that's a plugin's and can't be: its plugin is off for
 * the role, can't be turned on, or has no such skill. Undefined when they all can, or none is a plugin's.
 */
export async function pluginSkillRefusal(
  names: string[],
  role: TaskSkillRole,
  rules: PluginRule[],
  cwd: string,
  exec?: PluginExec,
): Promise<{ name: string; why: string } | undefined> {
  const named = names.filter(isPluginSkill);
  if (!named.length) return undefined;
  const { plugins, problems } = await checkPlugins(pluginsFor(rules, role), cwd, exec);
  for (const name of named) {
    const wrong = pluginSkillProblem(name, plugins);
    if (!wrong) continue;
    if (!wrong.off) return { name, why: wrong.why };
    // One that's on but won't load looks off too, and its own reason says more.
    const broken = problems.filter((p) => p.id.split("@")[0] === name.split(":")[0]);
    if (broken.length) return { name, why: pluginProblems(broken).slice(0, -1) };
    const id =
      rules.find((r) => r.name.split("@")[0] === name.split(":")[0])?.name ?? (await pluginIdOf(name, cwd, exec));
    const roles = [...(rules.find((r) => r.name === id)?.roles ?? []), role];
    return {
      name,
      why: `it comes from a plugin that's off for the ${role}. This entry in \`plugins\` in config.json turns it on: ${JSON.stringify({ name: id, roles })}`,
    };
  }
  return undefined;
}

/** One modelSkills entry: the skills every stage session on this agent and model gets. */
export type ModelRule = { agent: AgentKind; model: string; skills: string[] };

/** The modelSkills entries of a config file as written, each with what's wrong with it. Wrong entries are left out of rules. */
function readModels(
  layer: any,
  known: (agent: string) => boolean = isAgent,
): { rules: ModelRule[]; problems: string[] } {
  const list = layer?.modelSkills;
  if (list === undefined || list === null) return { rules: [], problems: [] };
  if (!Array.isArray(list)) return { rules: [], problems: ["modelSkills isn't a list, so it's skipped."] };
  const rules: ModelRule[] = [];
  const problems: string[] = [];
  list.forEach((e, i) => {
    if (!filled(e?.agent)) return void problems.push(`modelSkills[${i}] is skipped: it has no agent.`);
    if (!known(e.agent))
      return void problems.push(
        `modelSkills[${i}] is skipped: Orbit doesn't run the agent ${JSON.stringify(e.agent)}.`,
      );
    if (!filled(e.model)) return void problems.push(`modelSkills[${i}] (${e.agent}) is skipped: it has no model.`);
    const shown = `modelSkills[${i}] (${e.agent}/${e.model})`;
    if (!Array.isArray(e.skills)) return void problems.push(`${shown} is skipped: skills isn't a list.`);
    const names: string[] = e.skills.filter(filled);
    if (names.length < e.skills.length) problems.push(`${shown} has skills that aren't names, so they're ignored.`);
    rules.push({ agent: e.agent, model: e.model, skills: [...new Set(names)] });
  });
  return { rules, problems };
}

/** The modelSkills lists of the config files merged by agent and model. A later layer's entry replaces the whole of an earlier one. */
export function mergeModels(...layers: any[]): ModelRule[] {
  const byModel = new Map<string, ModelRule>();
  for (const l of layers) for (const r of readModels(l).rules) byModel.set(`${r.agent} ${r.model}`, r);
  return [...byModel.values()];
}

/** The skills that come with the model a stage session starts on. The model matches exactly as written, so a role with none set gets none. */
export function modelSkills(rules: ModelRule[] | undefined, ref: { agent: string; model?: string }): string[] {
  return rules?.find((r) => r.agent === ref.agent && r.model === ref.model)?.skills ?? [];
}

/** The merged modelSkills entries of both config files, read now, as loadSkillRules reads skills. */
export function loadModelRules(repo: string, home = homedir()): ModelRule[] {
  try {
    return mergeModels(teamSettings(repo), mySettings(home));
  } catch {
    return [];
  }
}

export const defaultSettings: Settings = {
  orchestrator: {
    agent: DEFAULT_AGENT,
    compactAtTokens: defaultOf("orchestrator.compactAtTokens"),
    foundIssues: defaultOf("orchestrator.foundIssues"),
    reviewNits: defaultOf("orchestrator.reviewNits"),
  },
  helper: { agent: DEFAULT_AGENT },
  workers: { max: defaultOf("workers.max"), startOverlappingTasks: defaultOf("workers.startOverlappingTasks") },
  budget: {},
  roadmap: defaultOf("roadmap"),
  checks: { timeoutMinutes: defaultOf("checks.timeoutMinutes"), concurrency: defaultOf("checks.concurrency") },
  keepAwake: defaultOf("keepAwake"),
  holdNewWorkWhenMachineBusy: defaultOf("holdNewWorkWhenMachineBusy"),
  reposWithoutSandbox: defaultOf("reposWithoutSandbox"),
  reposWithoutWorkerSandbox: defaultOf("reposWithoutWorkerSandbox"),
};

async function readIf(path: string): Promise<string | undefined> {
  const f = Bun.file(path);
  return (await f.exists()) ? f.text() : undefined;
}

/** The shape every spec follows, when neither the project nor the user has their own. */
export const defaultSpecTemplate = `# <Task title>

## What to build
<What changes for the user, in a few lines.>

## Acceptance criteria
1. <Something a reviewer can check, one per line.>
2. <...>

## Owned paths
- \`<path or glob>\` - one per bullet, as narrow as the work allows. Orbit reads the backticked path.

## Out of scope
- <What this task leaves alone.>
`;

/** The spec template: the project's .orbit/spec.md, else the user's ~/.config/orbit/spec.md, else the built-in one. */
export async function loadSpecTemplate(repo: string, home = homedir()): Promise<string> {
  return (
    (await readIf(join(repo, ".orbit/spec.md"))) ??
    (await readIf(join(home, ".config/orbit/spec.md"))) ??
    defaultSpecTemplate
  );
}

/** The paths that never make two tasks wait on each other: the shared docs, and the docs every task keeps in step. */
export const neverClash = (w: Workflow): string[] => [...w.sharedDocs, ...w.done.docsToKeepCurrent];

const personalConfig = (home: string) => join(home, ".config/orbit/config.json");

/** A config file's JSON, or {} when there's none. One that doesn't parse throws an error that names it, so the engine can tell the user which one to fix. */
function readConfig(path: string, shown: string): any {
  const t = existsSync(path) ? readFileSync(path, "utf8") : "";
  try {
    return t ? (JSON.parse(t) ?? {}) : {};
  } catch (e) {
    throw new Error(`${shown}: ${e instanceof Error ? e.message : e}`);
  }
}
const teamSettings = (repo: string) => readConfig(join(repo, FILES.team), FILES.team);
const mySettings = (home: string) => readConfig(personalConfig(home), FILES.mine);
/** A simple setting from the personal config alone. One that doesn't parse throws. */
const personal = <N extends SettingName>(name: N, home: string, editor?: string) =>
  resolve(name, { mine: mySettings(home) }, { editor }).value;
/** As personal, and a config that doesn't parse gives the default. */
const personalOrDefault = <N extends SettingName>(name: N, home: string, editor?: string) => {
  try {
    return personal(name, home, editor);
  } catch {
    return defaultOf(name, { editor });
  }
};

/**
 * Makes the personal config's added agents the ones this process runs, in place of any before. Orbit calls it once as it
 * starts, so a change counts after a reload. A file that doesn't parse adds none, and its loader reports it.
 */
export function loadAddedAgents(home = homedir()) {
  let mine: unknown;
  try {
    mine = mySettings(home);
  } catch {}
  useAddedAgents(readAddedAgents(mine).agents);
}
/** For a command that starts agents and calls only the loaders below. */
const needAddedAgents = (home: string) => {
  if (!addedAgentsRead()) loadAddedAgents(home);
};

// Each reads the personal config only, now. The values and defaults are in settings.ts.

/** Whether threads open quiet or full. */
export const tuiThreads = async (home = homedir()): Promise<"quiet" | "full"> => personal("tui.threads", home);

/** Whether Orbit sends terminal notifications. */
export const tuiNotify = (home = homedir()): boolean => personalOrDefault("tui.notify", home);

/** Whether Orbit may download parsers for a walkthrough's diffs. */
export const tuiDownloadParsers = (home = homedir()): boolean => personalOrDefault("tui.downloadParsers", home);

/** The changed icons that can be drawn. checkConfig reports the rest. */
export const tuiIcons = (home = homedir()): Partial<Icons> => personalOrDefault("tui.icons", home);

/** The changed keys that can be used. checkConfig reports the rest. */
export const tuiKeys = (home = homedir()): Partial<Keys> => personalOrDefault("tui.keys", home);

/** The command that opens a task's files, else $EDITOR. Read on each press, so a change counts at once. */
export const editorCommand = (home = homedir(), fallback = process.env.EDITOR): string[] | undefined =>
  personalOrDefault("editor", home, fallback);

/**
 * The folders outside the repo where the orchestrator may propose file changes, which Orbit writes after a yes
 * (ADR 0041). They're as the user wrote them. Read each time it's needed, so a change counts at once. A file that
 * doesn't parse grants nothing.
 */
export const editableFolders = (home = homedir()): string[] => personalOrDefault("orchestrator.editableFolders", home);

/** How many days a done or dropped task is kept. 0 is off. */
export const pruneTasksAfterDays = (home = homedir()): number => personal("pruneTasksAfterDays", home);

/** workers.maxAcrossRepos (ADR 0060) and workers.maxAcrossReposWhenQuiet (ADR 0062). */
export const sharedLimits = (home = homedir()): { maxAcrossRepos?: number; maxAcrossReposWhenQuiet?: number } => ({
  maxAcrossRepos: personal("workers.maxAcrossRepos", home),
  maxAcrossReposWhenQuiet: personal("workers.maxAcrossReposWhenQuiet", home),
});

const filled = (v: unknown): v is string => typeof v === "string" && v !== "";
/** An entry needs a name and a url or a command. "orbit" is Orbit's own server, so no entry may take its name. */
const isMcpServer = (s: any): s is McpServer =>
  filled(s?.name) && s.name.toLowerCase() !== "orbit" && (filled(s.url) || filled(s.command));

/** The roles in an entry's roles: that are known. Undefined when it has none, so every role gets it. */
const rolesBad = (s: any) => s?.roles !== undefined && s.roles !== null && !Array.isArray(s.roles);
const rolesOf = (s: any): McpRole[] | undefined =>
  Array.isArray(s?.roles)
    ? s.roles.filter((r: unknown): r is McpRole => (MCP_ROLES as readonly unknown[]).includes(r))
    : undefined;
const toServer = (s: any): RoleServer => {
  const { roles: _r, ...rest } = s;
  const roles = rolesOf(s);
  return roles ? { ...rest, roles } : rest;
};

/** The config files' orchestrator.mcpServers, merged by name. A later layer wins. */
export function mergeServers(...layers: any[]): McpServer[] {
  const byName = new Map<string, McpServer>();
  for (const l of layers) {
    const list = l?.orchestrator?.mcpServers;
    for (const s of Array.isArray(list) ? list : []) if (isMcpServer(s)) byName.set(s.name, s);
  }
  return [...byName.values()];
}

/** The top-level mcpServers, merged by name. A later layer wins. With orchestrator, each file's orchestrator.mcpServers join, orchestrator-only, and a file's top-level entry wins over its own. */
export function mergeRoleServers(layers: any[], orchestrator: boolean): RoleServer[] {
  const byName = new Map<string, RoleServer>();
  for (const l of layers) {
    if (orchestrator)
      for (const s of Array.isArray(l?.orchestrator?.mcpServers) ? l.orchestrator.mcpServers : [])
        if (isMcpServer(s)) byName.set(s.name, { ...toServer(s), roles: ["orchestrator"] });
    for (const s of Array.isArray(l?.mcpServers) ? l.mcpServers : [])
      if (isMcpServer(s) && !rolesBad(s)) byName.set(s.name, toServer(s));
  }
  return [...byName.values()];
}

/** The servers a role gets: those with no roles, and those naming it. Orbit's own server is added by the caller. Only the orchestrator's say which Orbit runs. */
export function serversFor(servers: RoleServer[] | undefined, role: McpRole): McpServer[] {
  return (servers ?? [])
    .filter((s) => !s.roles || s.roles.includes(role))
    .map(({ roles: _r, ...s }) => {
      if (role !== "orchestrator" && "runByOrbit" in s) delete s.runByOrbit;
      return s as McpServer;
    });
}

/**
 * Marks the servers that start as a program and come from the personal config. Orbit runs those outside the orchestrator's
 * sandbox (ADR 0082). mine: what the personal config gives alone. It's the last layer, so what it names is its own. A file
 * can't set the mark itself.
 */
function markMine<T extends McpServer>(merged: T[], mine: McpServer[]): T[] {
  const names = new Set(mine.map((s) => s.name));
  return merged.map((s) => {
    const { runByOrbit: _, ...rest } = s as T & { runByOrbit?: unknown };
    return (names.has(s.name) && !s.url ? { ...rest, runByOrbit: true } : rest) as T;
  });
}

/**
 * Saves a server to orchestrator.mcpServers in the personal config, keeping its other keys and replacing a server of the
 * same name. Returns the merged list. Never the team's file: URLs and args can hold secrets.
 */
export function addMcpServer(repo: string, server: McpServer, home = homedir()): McpServer[] {
  // Both files are read first, so one that doesn't parse stops this before anything is written.
  const team = teamSettings(repo);
  const mine = mySettings(home);
  const list: any[] = Array.isArray(mine.orchestrator?.mcpServers) ? mine.orchestrator.mcpServers : [];
  mine.orchestrator = { ...mine.orchestrator, mcpServers: [...list.filter((s) => s?.name !== server.name), server] };
  writeMine(home, mine);
  return markMine(mergeServers(team, mine), mergeServers(mine));
}

/** Saves orchestrator.useAgentsOwnMcpServers to the personal config, keeping its other keys. */
export function setAgentMcpServers(repo: string, on: boolean, home = homedir()) {
  // As above: a team file that doesn't parse stops this too.
  teamSettings(repo);
  const mine = mySettings(home);
  mine.orchestrator = { ...mine.orchestrator, useAgentsOwnMcpServers: on };
  writeMine(home, mine);
}

function writeMine(home: string, mine: object) {
  mkdirSync(dirname(personalConfig(home)), { recursive: true });
  writeFileSync(personalConfig(home), JSON.stringify(mine, null, 2) + "\n");
}

export async function loadSettings(repo: string, home = homedir()): Promise<Settings> {
  needAddedAgents(home);
  const team = teamSettings(repo);
  const mine = mySettings(home);
  const servers = markMine(mergeServers(team, mine), mergeServers(mine));
  const topServers = markMine(mergeRoleServers([team, mine], false), mergeRoleServers([mine], false));
  const allServers = markMine(mergeRoleServers([team, mine], true), mergeRoleServers([mine], true));
  const skills = mergeSkills(team, mine);
  const modelRules = mergeModels(team, mine);
  const plugins = mergePlugins(team, mine);
  const level = autonomyTable[autonomyOf(team, mine)];
  /** A simple setting's value, by its full name. */
  const get = <N extends SettingName>(name: N) => resolve(name, { team, mine }, { level }).value;
  // A layer that changes the agent without a model drops the model before it: Claude's "opus" means nothing to Codex.
  const merged = (layers: any[], start: Record<string, any>) =>
    layers.reduce((acc, layer) => {
      if (!layer || typeof layer !== "object") return acc;
      const switched = layer.agent !== undefined && layer.agent !== acc.agent && layer.model === undefined;
      return { ...acc, ...(switched ? { model: undefined } : {}), ...layer };
    }, start);
  const orchestrator = merged([team.orchestrator, mine.orchestrator], { agent: defaultAgentOf(team, mine) });
  return {
    orchestrator: {
      ...orchestrator,
      agent: agentOf(orchestrator.agent, defaultAgentOf(team, mine)),
      effort: effortOf(orchestrator.effort),
      instructions: instructionsText(orchestrator.instructions),
      mcpServers: servers.length ? servers : undefined,
      compactAtTokens: get("orchestrator.compactAtTokens"),
      foundIssues: get("orchestrator.foundIssues"),
      reviewNits: get("orchestrator.reviewNits"),
      useAgentsOwnMcpServers: get("orchestrator.useAgentsOwnMcpServers") || undefined,
      pickSkillsForTasks: get("orchestrator.pickSkillsForTasks") || undefined,
      // Always said here, or a repo's own value would come through with the rest of its block.
      sandboxAllows: get(SANDBOX_ALLOWS),
    },
    helper: refOf(
      merged([team.helper, mine.helper], { agent: defaultAgentOf(team, mine) }),
      defaultAgentOf(team, mine),
    ),
    workers: {
      max: get("workers.max"),
      startOverlappingTasks: get("workers.startOverlappingTasks"),
      maxAcrossRepos: get("workers.maxAcrossRepos"),
      maxAcrossReposWhenQuiet: get("workers.maxAcrossReposWhenQuiet"),
    },
    mcpServers: topServers.length ? topServers : undefined,
    allServers: allServers.length ? allServers : undefined,
    budget: { ...team.budget, ...mine.budget },
    roadmap: get("roadmap"),
    adr: get("adr"),
    checks: { timeoutMinutes: get("checks.timeoutMinutes"), concurrency: get("checks.concurrency") },
    keepAwake: get("keepAwake"),
    holdNewWorkWhenMachineBusy: get("holdNewWorkWhenMachineBusy"),
    reposWithoutSandbox: get("reposWithoutSandbox"),
    allowedSitesForAllButWorkersAndReviewers: get(ALLOWED_SITES),
    reposWithoutWorkerSandbox: get("reposWithoutWorkerSandbox"),
    ...(skills.length ? { skills } : {}),
    ...(modelRules.length ? { modelSkills: modelRules } : {}),
    ...(plugins.length ? { plugins } : {}),
  };
}

/** A config file's JSON, or {} for one that doesn't parse, which the loaders report. */
function readOrEmpty(read: () => any): any {
  try {
    return read();
  } catch {
    return {};
  }
}

/** The agents a role can name, from this home's file and not from what this process runs: a change that's only proposed is checked too. */
function knownAgents(mine: any): KnownAgents {
  const added = readAddedAgents(mine);
  return { names: [...agentNames, ...added.agents.map((a) => a.name)], skipped: added.skipped };
}

/** The repo's workflow.yaml as Orbit reads it: values, problems and sources. A config.json that doesn't parse counts as empty. */
export async function workflowReading(repo: string, home = homedir()): Promise<WorkflowReading> {
  const text = await readIf(join(repo, FILES.workflow));
  const team = readOrEmpty(() => teamSettings(repo));
  const mine = readOrEmpty(() => mySettings(home));
  return readWorkflow(text, {
    defaultAgent: defaultAgentOf(team, mine),
    level: autonomyTable[autonomyOf(team, mine)],
    agents: knownAgents(mine),
  });
}

/** The values of workflow.yaml. Throws when it or a config.json it depends on doesn't parse. checkConfig reports every other problem. */
export async function loadWorkflow(repo: string, home = homedir()): Promise<Workflow> {
  needAddedAgents(home);
  const { workflow, invalidYaml } = await workflowReading(repo, home);
  if (invalidYaml) throw invalidYaml;
  teamSettings(repo);
  mySettings(home);
  return workflow;
}

/** What's wrong in the config files, for doctor and for launch. A file that doesn't parse is left to the loaders to report. */
export async function checkConfig(repo: string, home = homedir()): Promise<ConfigProblems> {
  const { problems } = await workflowReading(repo, home);
  const layers = { team: readOrEmpty(() => teamSettings(repo)), mine: readOrEmpty(() => mySettings(home)) };
  const all = [problems, ...(["team", "mine"] as const).map((layer) => settingsProblems(layer, layers))];
  return {
    unknownAgents: all.flatMap((p) => p.unknownAgents),
    lifecycle: all.flatMap((p) => p.lifecycle),
    skipped: all.flatMap((p) => p.skipped),
  };
}

/** What's wrong in one config.json. The other one is there because its values can win. */
function settingsProblems(layer: "team" | "mine", layers: { team: any; mine: any }): ConfigProblems {
  const config = layers[layer];
  const agents = knownAgents(layers.mine);
  const { found, stop, skip, checkAgentName, checkRuleKeys, checkOldNames } = collectProblems(FILES[layer], agents);
  const level = autonomyTable[autonomyOf(layers.team, layers.mine)];

  if (layer === "mine") for (const s of agents.skipped) skip(s.message);
  else if (config[ADDED_AGENTS] !== undefined && config[ADDED_AGENTS] !== null)
    skip(`${ADDED_AGENTS} is skipped. Orbit reads it only from ${FILES.mine}.`);

  checkOldNames("", config);
  for (const block of ["budget", "checks", "workers", "orchestrator"] as const) checkOldNames(block, config[block]);
  if (config.autonomy !== undefined && config.autonomy !== null && !isAutonomy(config.autonomy))
    stop(
      `autonomy is ${JSON.stringify(config.autonomy)}. It must be ${autonomyLevels.join(", ").replace(/, (?=[^,]*$)/, " or ")}.`,
    );
  const budget = config.budget;
  if (budget !== undefined && budget !== null) {
    if (typeof budget !== "object" || Array.isArray(budget))
      stop(
        `budget is ${JSON.stringify(budget)}. It must be an object with tokensPerTask and totalTokens, each a number of 0 or more.`,
      );
    else
      for (const key of ["tokensPerTask", "totalTokens"] as const) {
        const v = budget[key];
        if (v !== undefined && v !== null && !(typeof v === "number" && Number.isFinite(v) && v >= 0))
          stop(`budget.${key} is ${JSON.stringify(v)}. It must be a number of 0 or more.`);
      }
  }
  checkAgentName("defaultAgent", config.defaultAgent);
  checkAgentName("orchestrator", config.orchestrator?.agent);
  checkAgentName("helper", config.helper?.agent);
  checkRuleKeys("orchestrator.instructions", config.orchestrator?.instructions);
  for (const name of settingNames) settingProblems(name, layer, layers, { level }).forEach(skip);
  for (const key of ["orchestrator.mcpServers", "mcpServers"]) {
    const list = key === "mcpServers" ? config.mcpServers : config.orchestrator?.mcpServers;
    if (list === undefined || list === null) continue;
    if (!Array.isArray(list)) {
      skip(`${key} isn't a list, so it's skipped.`);
      continue;
    }
    list.forEach((s, i) => {
      if (!isMcpServer(s)) {
        const why = !filled(s?.name)
          ? "it has no name"
          : s.name.toLowerCase() === "orbit"
            ? "the name orbit is Orbit's own"
            : "it has neither url nor command";
        skip(`${key}[${i}] is skipped: ${why}.`);
        return;
      }
      if (key === "mcpServers" && (s as any).roles !== undefined && (s as any).roles !== null) {
        const bad = Array.isArray((s as any).roles)
          ? (s as any).roles.filter((r: unknown) => !(MCP_ROLES as readonly unknown[]).includes(r))
          : undefined;
        if (!bad) skip(`${key}[${i}] (${s.name}) is skipped: roles isn't a list.`);
        else if (bad.length)
          skip(
            `${key}[${i}] (${s.name}) names unknown roles ${bad.map((r: unknown) => JSON.stringify(r)).join(", ")}, which are ignored. Roles are ${MCP_ROLES.join(", ")}.`,
          );
      }
    });
  }
  for (const why of [
    ...readSkills(config).problems,
    ...readModels(config, (agent) => agents.names.includes(agent)).problems,
    ...readPlugins(config).problems,
  ])
    skip(why);
  return found;
}

/** Orbit won't launch with a role it can't run, a lifecycle:, lifecycles: or workflows: block it can't follow, or a bad autonomy. The message is one plain line. */
export class UnknownAgentError extends Error {}
