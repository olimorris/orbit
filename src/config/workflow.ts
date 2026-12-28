import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { homedir } from "node:os";
import { parse } from "yaml";
import { agentList, DEFAULT_AGENT, isAgent, type AgentKind } from "../acp/agents.ts";
import { checkPlugins, isPluginSkill, pluginIdOf, pluginProblems, pluginSkillProblem, type PluginExec } from "../acp/plugins.ts";
import type { McpServer } from "../acp/session.ts";
import { conventional, PLACEHOLDERS, plain, STANDARD_TYPES, type CommitFormat } from "../tasks/git.ts";
import { defaultMerge, parseMerge, type MergeConfig } from "../merge/gate.ts";
import { DEFAULT_ICONS, isIcon, type IconName, type Icons } from "../tui/icons.ts";
import { readKeys, type Keys } from "../tui/keys.ts";
import { isKind, isMap, lifecycleProblems, namedLifecycleProblems, type Stage, type StageKind } from "./lifecycle.ts";
import { oldNames, renamedLine, type Block } from "./renamed.ts";
import { autonomyLevels, autonomyOf, autonomyTable, testGlobs, isAutonomy, type Advance, type Level } from "./autonomy.ts";

export type { Stage, StageKind } from "./lifecycle.ts";

/**
 * Which agent runs a role. model and effort are optional: unset, the agent's own default runs and Orbit passes none.
 * effort is low, medium, high or whatever else the agent offers (Claude's effort, Codex's reasoning_effort).
 */
export type AgentRef = { agent: AgentKind; model?: string; effort?: string };
/** command runs one test file, with {file} its repo-relative path. testFiles are the globs of the files that are tests. exemptCommitTypes skip the proof. */
export type ProofConfig = { command: string; testFiles: string[]; exemptCommitTypes: string[] };
/** One entry under lifecycles: (ADR 0025). when says what it's for. */
export type NamedLifecycle = { when: string; stages: Stage[] };
/** A build step that runs before implement. Read-only: it hands the next step a written result. */
export type Step = AgentRef & { instructions?: string; checks: string[] };
/** A named workflow's step: a report or review stage with no advance. */
export type WorkflowStep =
  | Omit<Extract<Stage, { kind: "review" }>, "advance">
  | (Omit<Extract<Stage, { kind: "spec" | "report" }>, "advance" | "kind"> & { kind: "report" });
/** A short list of read-only steps run on demand (ADR 0022). post unset: the result is only printed. */
export type NamedWorkflow = { target: "pr"; post?: "comment"; steps: WorkflowStep[] };
export type Workflow = {
  /** docsToKeepCurrent: docs every task must keep in step. Each task owns them, they're shared, and the reviewers check them. */
  /** checkRetries: reruns of a check that fails after a worker's build, before Orbit tries it on the base commit. Unset means 1. */
  done: { checks: string[]; criteria: string[]; docsToKeepCurrent: string[]; checkRetries?: number };
  /** The spec stage: its own agent drafts each spec from the orchestrator's brief, and checks run on the draft. */
  /** smallTasks: useBriefForSmallTasks, whether a small task's brief can be its spec (ADR 0030). Unset means yes. */
  spec: AgentRef & { advance: Advance; instructions?: string; checks: string[]; smallTasks?: boolean };
  /** Build steps not set in workflow.yaml are skipped. */
  research?: Step;
  design?: Step;
  /** escalate: the agent that runs implement's fix rounds once checks or a review have failed. Unset, the same worker carries on. */
  implement: AgentRef & { instructions?: string; escalate?: AgentRef };
  reviewers: AgentRef[];
  /** Takes over from a reviewer whose turn hits a usage limit. Unset, the task blocks. */
  reviewFallback?: AgentRef;
  /** Most times the reviewers judge a task. When the last review still wants changes, the worker gets one fix round, then the PR opens and waits for you. */
  maxReviews: number;
  /** When Orbit's code merges a task's PR. The default, maxRisk "none", means you merge every PR. */
  merge: MergeConfig;
  /** Docs any number of tasks may own at once, such as GLOSSARY.md. They never make a path clash. A rebase conflict in one goes to the worker to resolve. */
  sharedDocs: string[];
  /** Paths or globs a worker may edit outside its owned paths. Orbit lets the edit through and adds the changed files to the task's owned paths. */
  owned: { alsoEditable: string[] };
  /** Your own shell commands, run on Orbit's events. An event left unset is undefined: for postMerge that means its default, and [] doesn't. */
  hooks: { postMerge?: string[]; taskDone?: string[]; taskBlocked?: string[]; worktreeSetup?: string[] };
  /** How Orbit writes its commit messages and PR titles: commits: in workflow.yaml. */
  commits: CommitFormat;
  /** Red-green proof of a task's new and changed tests: proof: in workflow.yaml. Unset, the proof is off. */
  proof?: ProofConfig;
  /** The stages in run order: the default built from the fields above, the written lifecycle: (ADR 0022), or the default one of lifecycles:. */
  lifecycle: Stage[];
  /** The lifecycles: block, by name, and the name tasks get. Set only when lifecycles: is written. */
  lifecycles?: Record<string, NamedLifecycle>;
  defaultLifecycle?: string;
  /** The workflows: block, by name. Nothing runs one yet (ADR 0022). */
  workflows: Record<string, NamedWorkflow>;
};
/** What the orchestrator does with an issue an agent finds outside its task. */
export type FoundIssues = "ask" | "roadmap" | "task";
export const foundIssuesOf = (v: unknown): FoundIssues => (v === "ask" || v === "task" ? v : "roadmap");
/** What the orchestrator does with a reviewer's findings that don't block the merge. */
export type ReviewNits = "ignore" | "roadmap" | "task";
export const reviewNitsOf = (v: unknown): ReviewNits => (v === "ignore" || v === "task" ? v : "roadmap");
/** The roles an MCP server can be limited to. report is research and design, worker is build and fixing review findings. */
export const MCP_ROLES = ["orchestrator", "helper", "spec", "report", "worker", "reviewer"] as const;
export type McpRole = (typeof MCP_ROLES)[number];
export type RoleServer = McpServer & { roles?: McpRole[] };

export type Settings = {
  /** instructions: the team's and your own rules, added to the orchestrator's prompt. Same shape as a stage's. */
  orchestrator: AgentRef & { /** Tokens of context past which the orchestrator is compacted. 0 turns it off. */ compactAtTokens: number; instructions?: string; mcpServers?: McpServer[]; useAgentsOwnMcpServers?: boolean; /** The orchestrator also picks skills for a task itself. Unset is false. */ pickSkillsForTasks?: boolean; foundIssues?: FoundIssues; reviewNits?: ReviewNits };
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
    if (typeof name !== "string" || !name.trim()) throw new Error(`skills[${i}] has no name. Send each skill as { name, roles? }.`);
    // The name goes into a comma-separated line of the agent's instructions, and names a folder.
    if (/[\s,/\\]/.test(name)) throw new Error(`The skill name ${JSON.stringify(name)} isn't one: it has a space, a comma or a slash. Send the skill's name alone, like "pdf", with one entry for each skill.`);
    const roles = e.roles ?? [];
    if (!Array.isArray(roles)) throw new Error(`The skill "${name}" has roles that aren't a list. Roles are ${TASK_SKILL_ROLES.join(", ")}.`);
    const unknown = roles.filter((r) => !(TASK_SKILL_ROLES as readonly unknown[]).includes(r));
    if (unknown.length) throw new Error(`The skill "${name}" names ${unknown.map((r) => JSON.stringify(r)).join(", ")}, which a task's skill can't go to. Roles are ${TASK_SKILL_ROLES.join(", ")}.`);
    const had = byName.get(name)?.roles ?? [];
    byName.set(name, { name, roles: [...new Set([...had, ...(roles.length ? roles : ["worker" as const])])] });
  });
  return [...byName.values()];
}

/** One plugins entry: a plugin's full ID, `plugin@marketplace`, and the stage roles it's on for. No roles: every one. */
export type PluginRule = { name: string; roles?: TaskSkillRole[] };

/** The skills or plugins entries of a config file as written, each with what's wrong with it. Wrong entries are left out of rules. */
function readRoleEntries<R extends string>(layer: any, key: "skills" | "plugins", known: readonly R[]): { rules: { name: string; roles?: R[] }[]; problems: string[] } {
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
    if (unknown.length) problems.push(`${key}[${i}] (${e.name}) names ${unknown.map((r: unknown) => JSON.stringify(r)).join(", ")}, which ${unknown.length === 1 ? "isn't a role" : "aren't roles"}, so ${unknown.length === 1 ? "it's" : "they're"} ignored. Roles are ${known.join(", ")}.`);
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
const mergeSkills = (...layers: any[]): SkillRule[] => mergeByName(layers.map((l) => readSkills(l).rules));
const mergePlugins = (...layers: any[]): PluginRule[] => mergeByName(layers.map((l) => readPlugins(l).rules));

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
  try { return mergeSkills(teamSettings(repo), mySettings(home)); } catch { return []; }
}

/** The merged plugins entries of both config files, read now, as loadSkillRules reads skills. */
export function loadPluginRules(repo: string, home = homedir()): PluginRule[] {
  try { return mergePlugins(teamSettings(repo), mySettings(home)); } catch { return []; }
}

/** The IDs of the plugins a stage role turns on. */
export const pluginsFor = (rules: PluginRule[] | undefined, role: TaskSkillRole): string[] =>
  (rules ?? []).filter((r) => !r.roles || r.roles.includes(role)).map((r) => r.name);

/**
 * Why a role's session can't use one of these skills, for the first that's a plugin's and can't be: its plugin is off for
 * the role, can't be turned on, or has no such skill. Undefined when they all can, or none is a plugin's.
 */
export async function pluginSkillRefusal(names: string[], role: TaskSkillRole, rules: PluginRule[], cwd: string, exec?: PluginExec): Promise<{ name: string; why: string } | undefined> {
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
    const id = rules.find((r) => r.name.split("@")[0] === name.split(":")[0])?.name ?? (await pluginIdOf(name, cwd, exec));
    const roles = [...(rules.find((r) => r.name === id)?.roles ?? []), role];
    return { name, why: `it comes from a plugin that's off for the ${role}. This entry in \`plugins\` in config.json turns it on: ${JSON.stringify({ name: id, roles })}` };
  }
  return undefined;
}

/** One modelSkills entry: the skills every stage session on this agent and model gets. */
export type ModelRule = { agent: AgentKind; model: string; skills: string[] };

/** The modelSkills entries of a config file as written, each with what's wrong with it. Wrong entries are left out of rules. */
function readModels(layer: any): { rules: ModelRule[]; problems: string[] } {
  const list = layer?.modelSkills;
  if (list === undefined || list === null) return { rules: [], problems: [] };
  if (!Array.isArray(list)) return { rules: [], problems: ["modelSkills isn't a list, so it's skipped."] };
  const rules: ModelRule[] = [];
  const problems: string[] = [];
  list.forEach((e, i) => {
    if (!filled(e?.agent)) return void problems.push(`modelSkills[${i}] is skipped: it has no agent.`);
    if (!isAgent(e.agent)) return void problems.push(`modelSkills[${i}] is skipped: Orbit doesn't run the agent ${JSON.stringify(e.agent)}.`);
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
  try { return mergeModels(teamSettings(repo), mySettings(home)); } catch { return []; }
}

/** Defaults: every role is Claude, on the agent's own default model. defaultAgent in config.json picks Codex instead, and any role can name its own. */
const defaults: Omit<Workflow, "lifecycle"> = {
  done: { checks: [], criteria: [], docsToKeepCurrent: [], checkRetries: 1 },
  spec: { agent: DEFAULT_AGENT, advance: "approve", checks: [] },
  implement: { agent: DEFAULT_AGENT },
  reviewers: [{ agent: DEFAULT_AGENT }, { agent: DEFAULT_AGENT }],
  maxReviews: 3,
  merge: defaultMerge,
  sharedDocs: ["GLOSSARY.md"],
  owned: { alsoEditable: testGlobs },
  hooks: {},
  commits: conventional,
  workflows: {},
};
export const defaultWorkflow: Workflow = { ...defaults, lifecycle: builtInLifecycle(defaults) };
export const defaultSettings: Settings = { orchestrator: { agent: DEFAULT_AGENT, compactAtTokens: 120_000, foundIssues: "roadmap", reviewNits: "roadmap" }, helper: { agent: DEFAULT_AGENT }, workers: { max: 3, startOverlappingTasks: true }, budget: {}, roadmap: "docs/ROADMAP.md", checks: { timeoutMinutes: 15, concurrency: 1 }, keepAwake: true, holdNewWorkWhenMachineBusy: false };

async function readIf(path: string): Promise<string | undefined> {
  const f = Bun.file(path);
  return (await f.exists()) ? f.text() : undefined;
}

const SKILLS_LINE = "Use these skills: ";
/** The line that tells an agent to use these skills. */
export const skillsLine = (names: string[]) => SKILLS_LINE + names.join(", ") + ".";
/** The line for the skills that come with a session's model. It doesn't start as skillsLine does, so instructionSkills never reads it back. */
export const modelSkillsLine = (names: string[]) => `These skills come with your model: ${names.join(", ")}. Use each one when it fits the work. They aren't always needed, but always use one that a "Use these skills" line names.`;
/** The skills a stage's instructions name (its instructions.skills), read back from the text instructionsText wrote. */
export function instructionSkills(text?: string): string[] {
  const found: string[] = [];
  for (const line of (text ?? "").split("\n")) {
    if (!line.startsWith(SKILLS_LINE) || !line.endsWith(".")) continue;
    for (const n of line.slice(SKILLS_LINE.length, -1).split(",")) if (n.trim()) found.push(n.trim());
  }
  return found;
}

/** The keys under instructions.rules that aren't always or never. They're left out of the prompt, and checkConfig reports them. */
const unknownRules = (raw: any): string[] => (isMap(raw?.rules) ? Object.keys(raw.rules).filter((k) => k !== "always" && k !== "never") : []);

function instructionsText(raw: any): string | undefined {
  if (!raw) return undefined;
  if (typeof raw === "string") return raw;
  const lines: string[] = [];
  if (raw.skills?.length) lines.push(skillsLine(raw.skills));
  const unknown = unknownRules(raw);
  for (const [kind, rules] of Object.entries(raw.rules ?? {}).filter(([k]) => !unknown.includes(k))) for (const r of rules as string[]) lines.push(`${kind === "never" ? "Never" : "Always"}: ${r}`);
  if (raw.prompt) lines.push(raw.prompt);
  return lines.join("\n") || undefined;
}

type Agent = AgentKind;
export { isAgent };
/**
 * A role that names no agent gets the fallback. An unknown name is kept as it is, never swapped for another agent:
 * checkConfig reports it, and Orbit refuses to launch.
 */
const agentOf = (raw: unknown, fallback: Agent): Agent => (raw ?? fallback) as Agent;
const effortOf = (raw: unknown): string | undefined => (typeof raw === "string" && raw ? raw : undefined);
const refOf = (raw: any, fallback: Agent): AgentRef => ({ agent: agentOf(raw?.agent, fallback), model: raw?.model, effort: effortOf(raw?.effort) });
const optionalRef = (raw: unknown, fallback: Agent): AgentRef | undefined => (raw && typeof raw === "object" ? refOf(raw, fallback) : undefined);
const reviewersOf = (raw: any, fallback: Agent): AgentRef[] => (raw ?? defaults.reviewers.map(() => ({}))).map((r: unknown) => refOf(r, fallback));
const maxReviewsOf = (raw: unknown): number => (positive(raw) ? raw : defaults.maxReviews);

function loadStep(raw: any, fallback: Agent): Step | undefined {
  if (!raw || typeof raw !== "object") return undefined;
  return { ...refOf(raw, fallback), instructions: instructionsText(raw.instructions), checks: raw.checks ?? [] };
}

/** Today's lifecycle, as a stage list. research and design are there only when set. */
function builtInLifecycle(w: Omit<Workflow, "lifecycle">, { advance }: Level = autonomyTable.balanced): Stage[] {
  const report = (name: string, step?: Step): Stage[] => (step ? [{ kind: "report", name, ...step, advance: advance.report }] : []);
  return [
    { kind: "spec", name: "spec", ...w.spec },
    ...report("research", w.research),
    ...report("design", w.design),
    { kind: "build", name: "build", ...w.implement, checks: [], advance: advance.build },
    { kind: "review", name: "review", reviewers: w.reviewers, fallback: w.reviewFallback, maxReviews: w.maxReviews, checks: [], advance: advance.review },
    { kind: "merge", name: "merge", policy: w.merge },
  ];
}

/** A written lifecycle: as stages, in order. An entry with no known kind is left out: lifecycleProblems reports it. */
function writtenLifecycle(raw: unknown, fallback: Agent, level: Level = autonomyTable.balanced): Stage[] {
  return (Array.isArray(raw) ? raw : []).flatMap((s: any): Stage[] => {
    if (!isKind(s?.kind)) return [];
    const kind: StageKind = s.kind;
    const name = String(s.name ?? kind);
    if (kind === "merge") {
      const { kind: _kind, name: _name, ...policy } = s;
      return [{ kind, name, policy: parseMerge(policy, level.merge) }];
    }
    const runs = {
      name, instructions: instructionsText(s.instructions), checks: s.checks ?? [],
      advance: s.advance ?? level.advance[kind],
    };
    if (kind === "review") return [{
      kind, ...runs, reviewers: reviewersOf(s.reviewers, fallback),
      fallback: optionalRef(s.fallback, fallback), maxReviews: maxReviewsOf(s.maxReviews),
    }];
    if (kind === "build") return [{ kind, ...runs, ...refOf(s, fallback), escalate: optionalRef(s.escalate, fallback) }];
    if (kind === "spec") return [{ kind, ...runs, ...refOf(s, fallback), ...(typeof s.useBriefForSmallTasks === "boolean" ? { smallTasks: s.useBriefForSmallTasks } : {}) }];
    return [{ kind, ...runs, ...refOf(s, fallback) }];
  });
}

/**
 * A written lifecycle, with the fields stages: would have set read from it. The merge gate and the thread header read these
 * through taskLifecycle, and doctor reads the roles. Each task runs from the stage list itself.
 */
function fromLifecycle(w: Omit<Workflow, "lifecycle">, lifecycle: Stage[]): Workflow {
  const of = <K extends Stage["kind"]>(kind: K) => lifecycle.filter((s): s is Stage & { kind: K } => s.kind === kind);
  const step = (name: string): Step | undefined => of("report").find((s) => s.name === name) as Step | undefined;
  const [spec] = of("spec"), [build] = of("build"), reviews = of("review"), [merge] = of("merge");
  return {
    ...w, lifecycle,
    spec: (spec as Workflow["spec"] | undefined) ?? w.spec,
    research: step("research"),
    design: step("design"),
    implement: (build as Workflow["implement"] | undefined) ?? w.implement,
    reviewers: reviews.flatMap((s) => s.reviewers),
    reviewFallback: reviews.find((s) => s.fallback)?.fallback,
    maxReviews: reviews[0]?.maxReviews ?? w.maxReviews,
    merge: merge?.policy ?? defaultMerge,
  };
}

/** What a task's lifecycle gives the code that runs after planning: its stages, merge policy and roles. */
export type TaskLifecycle = Pick<Workflow, "spec" | "implement" | "reviewers" | "merge"> & { stages: Stage[] };

/**
 * The lifecycle a task saved the name of, as the config is now (ADR 0025). A task in a repo without lifecycles: has no
 * name. Nothing when no lifecycle matches: another one's rules never stand in.
 */
export function taskLifecycle(w: Workflow, name: string | undefined): TaskLifecycle | undefined {
  let found: Workflow;
  if (!w.lifecycles) {
    if (name !== undefined) return undefined;
    found = w;
  } else {
    if (name === undefined || !Object.hasOwn(w.lifecycles, name)) return undefined;
    found = fromLifecycle(w, w.lifecycles[name]!.stages);
  }
  const { lifecycle: stages, spec, implement, reviewers, merge } = found;
  return { stages, spec, implement, reviewers, merge };
}

/** The lifecycles: block, by name. What breaks a rule is left to namedLifecycleProblems to report. */
function namedLifecycles(raw: unknown, fallback: Agent, level: Level): Record<string, NamedLifecycle> {
  if (!isMap(raw)) return {};
  return Object.fromEntries(Object.entries(raw).map(([name, l]) =>
    [name, { when: typeof l?.when === "string" ? l.when : "", stages: writtenLifecycle(l?.stages, fallback, level) }]));
}

/** The workflows: block, by name. What breaks a rule is left to workflowProblems to report. */
function namedWorkflows(raw: unknown, fallback: Agent): Record<string, NamedWorkflow> {
  if (!isMap(raw)) return {};
  return Object.fromEntries(Object.entries(raw).map(([name, w]) => {
    const steps = writtenLifecycle(w?.steps, fallback).flatMap((s): WorkflowStep[] => {
      if (s.kind !== "report" && s.kind !== "review") return [];
      const { advance: _advance, ...step } = s;
      return [step as WorkflowStep];
    });
    return [name, { target: "pr", post: w?.post === "comment" ? "comment" : undefined, steps }];
  }));
}

/** A step's name, which defaults to its kind. */
const stepName = (s: any): string | undefined => {
  const name = s?.name ?? s?.kind;
  return name === undefined || name === null || name === "" ? undefined : String(name);
};

/** Every rule the workflows: block breaks, one message each, naming the workflow and step. */
function workflowProblems(raw: unknown): string[] {
  if (raw === undefined || raw === null) return [];
  if (!isMap(raw)) return ["workflows: must be a map of name to workflow."];
  const problems: string[] = [];
  for (const [name, w] of Object.entries(raw)) {
    const broke = (rule: string, step = "") => problems.push(`workflow "${name}"${step}: ${rule}`);
    const old = oldNames("workflow.yaml", "workflow", w);
    for (const r of old) broke(`${renamedLine(r)}.`);
    if (w?.target !== "pr" && !(old.length && w.target === undefined)) broke("target must be pr.");
    if (w?.post !== undefined && w.post !== null && w.post !== "comment") broke("post must be comment, or unset.");
    if (!Array.isArray(w?.steps) || !w.steps.length) { broke("steps must be a list with at least one step."); continue; }
    const seen = new Set<string>();
    w.steps.forEach((s: any, i: number) => {
      const own = stepName(s);
      const at = own ? ` step "${own}"` : ` step ${i + 1}`;
      if (s?.kind === "build" || s?.kind === "merge") broke("a named workflow edits and merges nothing, so only report and review steps are allowed.", at);
      else if (s?.kind !== "report" && s?.kind !== "review") broke("kind must be report or review.", at);
      if (own && seen.has(own)) broke("step names must be unique within a workflow.", at);
      if (own) seen.add(own);
    });
  }
  return problems;
}

/** A hook is one command or a list of them. Any other shape counts as unset. */
const commandsOf = (raw: unknown): string[] | undefined =>
  typeof raw === "string" ? [raw] : Array.isArray(raw) && raw.every((c) => typeof c === "string") ? raw : undefined;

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
  return (await readIf(join(repo, ".orbit/spec.md"))) ?? (await readIf(join(home, ".config/orbit/spec.md"))) ?? defaultSpecTemplate;
}

/** The paths that never make two tasks wait on each other: the shared docs, and the docs every task keeps in step. */
export const neverClash = (w: Workflow): string[] => [...w.sharedDocs, ...w.done.docsToKeepCurrent];

const textsOf = (raw: unknown[]): string[] => raw.filter((p): p is string => typeof p === "string");

const positive = (v: unknown): v is number => Number.isInteger(v) && (v as number) > 0;
const count = (v: unknown): v is number => v === 0 || positive(v);

export async function loadWorkflow(repo: string, home = homedir()): Promise<Workflow> {
  const text = await readIf(join(repo, ".orbit/workflow.yaml"));
  const y = (text ? parse(text) : undefined) ?? {};
  const team = teamSettings(repo), mine = mySettings(home);
  const fallback = defaultAgentOf(team, mine);
  // Fills every switch the files leave unset.
  const level = autonomyTable[autonomyOf(team, mine)];
  const ref = (raw: unknown) => refOf(raw, fallback);
  const implement = y.stages?.build?.implement ?? {};
  const workflow: Omit<Workflow, "lifecycle"> = {
    done: { checks: y.done?.checks ?? [], criteria: y.done?.criteria ?? [], docsToKeepCurrent: Array.isArray(y.done?.docsToKeepCurrent) ? textsOf(y.done.docsToKeepCurrent) : defaultWorkflow.done.docsToKeepCurrent, checkRetries: count(y.done?.checkRetries) ? y.done.checkRetries : defaultWorkflow.done.checkRetries },
    spec: {
      ...ref(y.stages?.spec),
      advance: y.stages?.spec?.advance ?? level.advance.spec,
      instructions: instructionsText(y.stages?.spec?.instructions),
      checks: y.stages?.spec?.checks ?? [],
      ...(typeof y.stages?.spec?.useBriefForSmallTasks === "boolean" ? { smallTasks: y.stages.spec.useBriefForSmallTasks } : {}),
    },
    research: loadStep(y.stages?.build?.research, fallback),
    design: loadStep(y.stages?.build?.design, fallback),
    implement: {
      ...ref(implement), instructions: instructionsText(implement.instructions),
      escalate: optionalRef(implement.escalate, fallback),
    },
    reviewers: reviewersOf(y.stages?.review?.reviewers, fallback),
    reviewFallback: optionalRef(y.stages?.review?.fallback, fallback),
    maxReviews: maxReviewsOf(y.stages?.review?.maxReviews),
    // merge: belongs under stages. A top-level merge: block is read too.
    merge: parseMerge(y.stages?.merge ?? y.merge, level.merge),
    sharedDocs: Array.isArray(y.sharedDocs) ? textsOf(y.sharedDocs) : defaultWorkflow.sharedDocs,
    // A written list replaces the level's, [] included. One that isn't a list is empty.
    owned: { alsoEditable: textsOf([y.owned?.alsoEditable ?? level.alsoEditable].find(Array.isArray) ?? []) },
    hooks: { postMerge: commandsOf(y.hooks?.postMerge), taskDone: commandsOf(y.hooks?.taskDone), taskBlocked: commandsOf(y.hooks?.taskBlocked), worktreeSetup: commandsOf(y.hooks?.worktreeSetup) },
    commits: commitsOf(y.commits),
    ...(proofOf(y.proof) ? { proof: proofOf(y.proof)! } : {}),
    workflows: namedWorkflows(y.workflows, fallback),
  };
  const one = () => y.lifecycle === undefined
    ? { ...workflow, lifecycle: builtInLifecycle(workflow, level) }
    : fromLifecycle(workflow, writtenLifecycle(y.lifecycle, fallback, level));
  if (y.lifecycles === undefined) return one();
  const lifecycles = namedLifecycles(y.lifecycles, fallback, level);
  const byDefault = typeof y.defaultLifecycle === "string" ? y.defaultLifecycle : undefined;
  // A default that names none is reported by checkConfig. Until it's fixed, the rest reads as without lifecycles:.
  const picked = byDefault !== undefined && Object.hasOwn(lifecycles, byDefault) ? fromLifecycle(workflow, lifecycles[byDefault]!.stages) : one();
  return { ...picked, lifecycles, defaultLifecycle: byDefault };
}

const personalConfig = (home: string) => join(home, ".config/orbit/config.json");

/** A config file's JSON, or {} when there's none. One that doesn't parse throws an error that names it, so the engine can tell the user which one to fix. */
function readConfig(path: string, shown: string): any {
  const t = existsSync(path) ? readFileSync(path, "utf8") : "";
  try { return t ? (JSON.parse(t) ?? {}) : {}; } catch (e) { throw new Error(`${shown}: ${e instanceof Error ? e.message : e}`); }
}
const teamSettings = (repo: string) => readConfig(join(repo, ".orbit/config.json"), ".orbit/config.json");
const mySettings = (home: string) => readConfig(personalConfig(home), "~/.config/orbit/config.json");

/** defaultAgent from the config files, the personal one winning. Unset, claude. */
const defaultAgentOf = (team: any, mine: any): Agent => agentOf(mine.defaultAgent ?? team.defaultAgent, DEFAULT_AGENT);

/** tui.threads from the personal config only: "full" opens threads full, anything else quiet. */
export async function tuiThreads(home = homedir()): Promise<"quiet" | "full"> {
  return mySettings(home).tui?.threads === "full" ? "full" : "quiet";
}

/** tui.notify from the personal config only: false turns terminal notifications off. Anything else leaves them on. */
export function tuiNotify(home = homedir()): boolean {
  try { return mySettings(home).tui?.notify !== false; } catch { return true; }
}

/** tui.downloadParsers from the personal config only: true lets Orbit download parsers for a walkthrough's diffs. Anything else doesn't. */
export function tuiDownloadParsers(home = homedir()): boolean {
  try { return mySettings(home).tui?.downloadParsers === true; } catch { return false; }
}

const isIconName = (name: string): name is IconName => Object.hasOwn(DEFAULT_ICONS, name);

/** tui.icons from the personal config only: the entries that name an icon and can be drawn. checkConfig reports the rest. */
export function tuiIcons(home = homedir()): Partial<Icons> {
  try {
    const raw = mySettings(home).tui?.icons;
    if (!isMap(raw)) return {};
    return Object.fromEntries(Object.entries(raw).filter(([name, v]) => isIconName(name) && isIcon(v)));
  } catch { return {}; }
}

/** tui.keys from the personal config only: the changes that can be used. checkConfig reports the rest. */
export function tuiKeys(home = homedir()): Partial<Keys> {
  try { return readKeys(mySettings(home).tui?.keys).own; } catch { return {}; }
}

/** A command as its words: a list as it is, or text split at its spaces. Undefined for anything else, or nothing. */
function commandWords(raw: unknown): string[] | undefined {
  const words = typeof raw === "string" ? raw.split(/\s+/).filter(Boolean) : Array.isArray(raw) && raw.every((w) => typeof w === "string") ? (raw as string[]) : [];
  return words[0] ? words : undefined;
}

/** The command that opens a task's files: editor from the personal config only, else $EDITOR. Read on each press, so a change counts at once. */
export function editorCommand(home = homedir(), fallback = process.env.EDITOR): string[] | undefined {
  let mine: string[] | undefined;
  try { mine = commandWords(mySettings(home).editor); } catch {}
  return mine ?? commandWords(fallback);
}

/** What's wrong with editor, as one plain line. */
const editorProblems = (raw: unknown): string[] =>
  raw === undefined || raw === null || commandWords(raw) ? [] : [`editor is ${JSON.stringify(raw)}. It must be a command, as text or a list of text, so $EDITOR is used.`];

/** Whether an orchestrator.editableFolders entry names a folder in full: absolute, or from the home folder. */
const isFullFolder = (v: unknown): v is string => typeof v === "string" && (v.startsWith("/") || v.startsWith("~/"));

/**
 * orchestrator.editableFolders from the personal config only: the folders outside the repo where the orchestrator may
 * propose file changes, which Orbit writes after a yes (ADR 0041). They're as the user wrote them. Read each time it's
 * needed, so a change counts at once. A file that doesn't parse grants nothing.
 */
export function editableFolders(home = homedir()): string[] {
  try {
    const raw = mySettings(home).orchestrator?.editableFolders;
    return Array.isArray(raw) ? raw.filter(isFullFolder) : [];
  } catch { return []; }
}

/** What's wrong with orchestrator.editableFolders, each as one plain line. */
function editableFolderProblems(raw: unknown): string[] {
  if (raw === undefined || raw === null) return [];
  if (!Array.isArray(raw)) return ["orchestrator.editableFolders isn't a list, so Orbit can write in no folder outside the repo."];
  return raw.flatMap((v, i) => (isFullFolder(v) ? [] : [`orchestrator.editableFolders[${i}] is ${JSON.stringify(v)}. It must be a folder that is absolute or starts with ~/, so it's skipped.`]));
}

/** What's wrong with tui.icons, each as one plain line. */
function iconProblems(raw: unknown): string[] {
  if (raw === undefined || raw === null) return [];
  const names = Object.keys(DEFAULT_ICONS).join(", ");
  if (!isMap(raw)) return [`tui.icons is ${JSON.stringify(raw)}. It must be an object with any of ${names}, so the default icons are used.`];
  return Object.entries(raw).flatMap(([name, v]) => {
    if (!isIconName(name)) return [`tui.icons.${name} isn't an icon name, so it's skipped. The names are ${names}.`];
    return isIcon(v) ? [] : [`tui.icons.${name} is ${JSON.stringify(v)}. It must be text one or two cells wide, so the default ${DEFAULT_ICONS[name]} is used.`];
  });
}

/** What's wrong with tui.keys, each as one plain line. */
const keyProblems = (raw: unknown): string[] => readKeys(raw).problems;

/** pruneTasksAfterDays from the personal config only. Default 30, 0 is off. Anything but a whole number of 0 or more counts as unset. */
export function pruneTasksAfterDays(home = homedir()): number {
  const v = mySettings(home).pruneTasksAfterDays;
  return typeof v === "number" && Number.isInteger(v) && v >= 0 ? v : 30;
}

/**
 * workers.maxAcrossRepos (ADR 0060) and workers.maxAcrossReposWhenQuiet (ADR 0062), from the personal config only. Anything but a
 * whole number above 0 counts as unset.
 */
export function sharedLimits(home = homedir()): { maxAcrossRepos?: number; maxAcrossReposWhenQuiet?: number } {
  const { maxAcrossRepos, maxAcrossReposWhenQuiet } = mySettings(home).workers ?? {};
  return { maxAcrossRepos: isLimit(maxAcrossRepos) ? maxAcrossRepos : undefined, maxAcrossReposWhenQuiet: isLimit(maxAcrossReposWhenQuiet) ? maxAcrossReposWhenQuiet : undefined };
}
const isLimit = (v: unknown): v is number => typeof v === "number" && Number.isInteger(v) && v > 0;
const sharedLimitProblems = (workers: any): string[] => ["maxAcrossRepos", "maxAcrossReposWhenQuiet"].flatMap((key) => {
  const v: unknown = workers?.[key];
  return v === undefined || v === null || isLimit(v) ? [] : [`workers.${key} is ${JSON.stringify(v)}. It must be a whole number above 0, so it's skipped.`];
});

/** workers.max from your own file, else the repo's. Anything but a whole number above 0 is the default. */
const workersMax = (team: any, mine: any): number => {
  const v: unknown = mine.workers?.max ?? team.workers?.max;
  return isLimit(v) ? v : defaultSettings.workers.max;
};
const maxProblems = (workers: any): string[] => {
  const v: unknown = workers?.max;
  return v === undefined || v === null || isLimit(v) ? [] : [`workers.max is ${JSON.stringify(v)}. It must be a whole number of 1 or more, so the default ${defaultSettings.workers.max} applies.`];
};

/** holdNewWorkWhenMachineBusy from the personal config only (ADR 0061). Anything but true is off. */
const holdNewWorkWhenMachineBusy = (home: string): boolean => mySettings(home).holdNewWorkWhenMachineBusy === true;
const holdProblems = (v: unknown): string[] => (v === undefined || v === null || typeof v === "boolean" ? [] : [`holdNewWorkWhenMachineBusy is ${JSON.stringify(v)}. It must be true or false, so it's off.`]);

const filled = (v: unknown): v is string => typeof v === "string" && v !== "";
/** An entry needs a name and a url or a command. "orbit" is Orbit's own server, so no entry may take its name. */
const isMcpServer = (s: any): s is McpServer => filled(s?.name) && s.name.toLowerCase() !== "orbit" && (filled(s.url) || filled(s.command));

/** The roles in an entry's roles: that are known. Undefined when it has none, so every role gets it. */
const rolesBad = (s: any) => s?.roles !== undefined && s.roles !== null && !Array.isArray(s.roles);
const rolesOf = (s: any): McpRole[] | undefined => Array.isArray(s?.roles) ? s.roles.filter((r: unknown): r is McpRole => (MCP_ROLES as readonly unknown[]).includes(r)) : undefined;
const toServer = (s: any): RoleServer => { const { roles: _r, ...rest } = s; const roles = rolesOf(s); return roles ? { ...rest, roles } : rest; };

/** The config files' orchestrator.mcpServers, merged by name. A later layer wins. */
function mergeServers(...layers: any[]): McpServer[] {
  const byName = new Map<string, McpServer>();
  for (const l of layers) {
    const list = l?.orchestrator?.mcpServers;
    for (const s of Array.isArray(list) ? list : []) if (isMcpServer(s)) byName.set(s.name, s);
  }
  return [...byName.values()];
}

/** The top-level mcpServers, merged by name. A later layer wins. With orchestrator, each file's orchestrator.mcpServers join, orchestrator-only, and a file's top-level entry wins over its own. */
function mergeRoleServers(layers: any[], orchestrator: boolean): RoleServer[] {
  const byName = new Map<string, RoleServer>();
  for (const l of layers) {
    if (orchestrator) for (const s of Array.isArray(l?.orchestrator?.mcpServers) ? l.orchestrator.mcpServers : []) if (isMcpServer(s)) byName.set(s.name, { ...toServer(s), roles: ["orchestrator"] });
    for (const s of Array.isArray(l?.mcpServers) ? l.mcpServers : []) if (isMcpServer(s) && !rolesBad(s)) byName.set(s.name, toServer(s));
  }
  return [...byName.values()];
}

/** The servers a role gets: those with no roles, and those naming it. Orbit's own server is added by the caller. */
export function serversFor(servers: RoleServer[] | undefined, role: McpRole): McpServer[] {
  return (servers ?? []).filter((s) => !s.roles || s.roles.includes(role)).map(({ roles: _r, ...s }) => s as McpServer);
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
  return mergeServers(team, mine);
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

/** A whole number of 0 or more. Anything else is the default. */
const validCompactAt = (v: unknown): v is number => typeof v === "number" && Number.isInteger(v) && v >= 0;

export async function loadSettings(repo: string, home = homedir()): Promise<Settings> {
  const team = teamSettings(repo);
  const mine = mySettings(home);
  const servers = mergeServers(team, mine);
  const topServers = mergeRoleServers([team, mine], false);
  const allServers = mergeRoleServers([team, mine], true);
  const skills = mergeSkills(team, mine);
  const modelRules = mergeModels(team, mine);
  const plugins = mergePlugins(team, mine);
  const { foundIssues, reviewNits } = autonomyTable[autonomyOf(team, mine)];
  // A layer that changes the agent without a model drops the model before it: Claude's "opus" means nothing to Codex.
  const merged = (layers: any[], start: Record<string, any>) => layers.reduce((acc, layer) => {
    if (!layer || typeof layer !== "object") return acc;
    const switched = layer.agent !== undefined && layer.agent !== acc.agent && layer.model === undefined;
    return { ...acc, ...(switched ? { model: undefined } : {}), ...layer };
  }, start);
  const orchestrator = merged([team.orchestrator, mine.orchestrator], { ...defaultSettings.orchestrator, foundIssues, reviewNits, agent: defaultAgentOf(team, mine) });
  return {
    orchestrator: { ...orchestrator, agent: agentOf(orchestrator.agent, defaultAgentOf(team, mine)), effort: effortOf(orchestrator.effort), foundIssues: foundIssuesOf(orchestrator.foundIssues), reviewNits: reviewNitsOf(orchestrator.reviewNits), instructions: instructionsText(orchestrator.instructions), mcpServers: servers.length ? servers : undefined, useAgentsOwnMcpServers: orchestrator.useAgentsOwnMcpServers === true ? true : undefined, pickSkillsForTasks: orchestrator.pickSkillsForTasks === true ? true : undefined, compactAtTokens: [mine.orchestrator?.compactAtTokens, team.orchestrator?.compactAtTokens].find(validCompactAt) ?? defaultSettings.orchestrator.compactAtTokens },
    helper: refOf(merged([team.helper, mine.helper], { agent: defaultAgentOf(team, mine) }), defaultAgentOf(team, mine)),
    workers: {
      ...defaultSettings.workers, ...team.workers, ...mine.workers,
      max: workersMax(team, mine),
      startOverlappingTasks: [mine.workers?.startOverlappingTasks, team.workers?.startOverlappingTasks].find((v) => typeof v === "boolean") ?? defaultSettings.workers.startOverlappingTasks,
      // Always set, so the team's file can't give either.
      ...sharedLimits(home),
    },
    mcpServers: topServers.length ? topServers : undefined,
    allServers: allServers.length ? allServers : undefined,
    budget: { ...team.budget, ...mine.budget },
    roadmap: [mine.roadmap, team.roadmap].find(filled) ?? defaultSettings.roadmap,
    adr: [mine.adr, team.adr].find(filled),
    checks: {
      timeoutMinutes: [mine.checks?.timeoutMinutes, team.checks?.timeoutMinutes].find((m) => typeof m === "number" && m > 0) ?? defaultSettings.checks.timeoutMinutes,
      concurrency: [mine.checks?.concurrency, team.checks?.concurrency].find((n) => Number.isInteger(n) && n > 0) ?? defaultSettings.checks.concurrency,
    },
    keepAwake: [mine.keepAwake, team.keepAwake].find((v) => typeof v === "boolean") ?? defaultSettings.keepAwake,
    holdNewWorkWhenMachineBusy: holdNewWorkWhenMachineBusy(home),
    ...(skills.length ? { skills } : {}),
    ...(modelRules.length ? { modelSkills: modelRules } : {}),
    ...(plugins.length ? { plugins } : {}),
  };
}

export type ConfigProblem = { file: string; message: string };
const unwritten = (v: unknown) => v === undefined || v === null;
const wordList = (v: unknown): v is string[] => Array.isArray(v) && v.every((x) => typeof x === "string" && x.trim() !== "");

/** commits: as a format. What commitsProblems reports is read as its default, so a broken one never reaches a commit. */
export function commitsOf(raw: unknown): CommitFormat {
  if (raw === "plain") return plain;
  if (!isMap(raw)) return conventional;
  const o = raw as Record<string, unknown>;
  return {
    format: typeof o.format === "string" && o.format.trim() ? o.format : conventional.format,
    types: wordList(o.types) && o.types.length ? o.types.map((t) => t.trim()) : STANDARD_TYPES,
    scopes: wordList(o.scopes) ? o.scopes.map((t) => t.trim()) : [],
  };
}

/** proof: as a config. Unset, or a block that proofProblems reports, it's undefined: the proof is off (checkConfig stops Orbit launching on a broken one). */
export function proofOf(raw: unknown): ProofConfig | undefined {
  if (raw === undefined || raw === null || proofProblems(raw).length) return undefined;
  const o = raw as Record<string, unknown>;
  return { command: (o.command as string).trim(), testFiles: (o.testFiles as string[]).map((t) => t.trim()), exemptCommitTypes: unwritten(o.exemptCommitTypes) ? [] : (o.exemptCommitTypes as string[]).map((t) => t.trim()) };
}

/** What's wrong with proof:, each as one plain line. */
export function proofProblems(raw: unknown): string[] {
  if (raw === undefined || raw === null) return [];
  if (!isMap(raw)) return [`proof is ${JSON.stringify(raw)}. It must be a block with command, testFiles and exemptCommitTypes.`];
  const o = raw as Record<string, unknown>;
  const old = oldNames("workflow.yaml", "proof", raw);
  const out = old.map((r) => `${renamedLine(r, "proof")}.`);
  /** A key still under its old name is reported once, not as missing too. */
  const waits = (key: string) => unwritten(o[key]) && old.some((r) => r.now === key);
  if (!waits("command") && (typeof o.command !== "string" || !o.command.trim())) out.push("proof.command must be the command that runs one test file, like \"bun test {file}\".");
  else if (typeof o.command === "string" && !o.command.includes("{file}")) out.push("proof.command must hold {file}, where Orbit puts each test file's path, like \"bun test {file}\".");
  if (!waits("testFiles") && !(wordList(o.testFiles) && o.testFiles.length)) out.push("proof.testFiles must be a list of one or more globs that match the test files, like [\"test/**/*.test.ts\"].");
  if (!unwritten(o.exemptCommitTypes) && !wordList(o.exemptCommitTypes)) out.push("proof.exemptCommitTypes must be a list of commit types, like [docs].");
  const unknown = Object.keys(o).filter((k) => !["command", "testFiles", "exemptCommitTypes"].includes(k) && !old.some((r) => r.old === k));
  if (unknown.length) out.push(`proof has the unknown key ${unknown.join(", ")}. It takes command, testFiles and exemptCommitTypes.`);
  return out;
}

/** What's wrong with commits:, each as one plain line. */
export function commitsProblems(raw: unknown): string[] {
  if (raw === undefined || raw === null || raw === "conventional" || raw === "plain") return [];
  if (!isMap(raw)) return [`commits is ${JSON.stringify(raw)}. It must be conventional, plain, or a block with format, types and scopes.`];
  const o = raw as Record<string, unknown>;
  const out: string[] = [];
  if (o.format !== undefined) {
    if (typeof o.format !== "string" || !o.format.trim()) out.push("commits.format must be a line of text, like \"{type}({scope}): {subject}\".");
    else {
      const unknown = [...new Set([...o.format.matchAll(/\{([^{}]*)\}/g)].map((m) => m[1]!).filter((n) => !PLACEHOLDERS.includes(n)))];
      if (unknown.length) out.push(`commits.format has the unknown placeholder ${unknown.map((n) => `{${n}}`).join(", ")}. Use ${PLACEHOLDERS.map((n) => `{${n}}`).join(", ").replace(/, (?=[^,]*$)/, " or ")}.`);
    }
  }
  if (o.types !== undefined && !(wordList(o.types) && o.types.length)) out.push("commits.types must be a list of one or more words, like [feat, fix].");
  if (o.scopes !== undefined && !wordList(o.scopes)) out.push("commits.scopes must be a list of words, like [tui, engine].");
  return out;
}

/** unknownAgents and lifecycle, which also holds the lifecycles:, workflows: and autonomy problems, stop Orbit launching. skipped entries are only reported: Orbit runs without them. */
export type ConfigProblems = { unknownAgents: (ConfigProblem & { agent: string })[]; lifecycle: ConfigProblem[]; skipped: ConfigProblem[] };

/** What's wrong in the config files, for doctor and for launch. A file that doesn't parse is left to the loaders to report. */
export async function checkConfig(repo: string, home = homedir()): Promise<ConfigProblems> {
  const found: ConfigProblems = { unknownAgents: [], lifecycle: [], skipped: [] };
  const named = (file: string, role: string, raw: unknown) => {
    if (raw === undefined || raw === null || isAgent(raw)) return;
    const agent = typeof raw === "string" ? raw : JSON.stringify(raw);
    found.unknownAgents.push({ file, agent, message: `${file}: ${role} names the agent "${agent}". Orbit runs ${agentList()}.` });
  };
  const skip = (file: string, message: string) => found.skipped.push({ file, message: `${file}: ${message}` });
  const ruleKeys = (file: string, at: string, raw: unknown) => {
    for (const key of unknownRules(raw)) skip(file, `${at}.rules.${key} isn't a key Orbit knows, so it's skipped. The keys are always and never.`);
  };

  /** Reports each old name in one block of a file. */
  const renamed = (file: string, block: Block, raw: unknown, at: string = block) => {
    for (const r of oldNames(file, block, raw)) {
      if (r.stops) found.lifecycle.push({ file, message: `${file}: ${renamedLine(r, at)}.` });
      else skip(file, `${renamedLine(r, at)}, so it's skipped. Move its value there.`);
    }
  };

  const file = ".orbit/workflow.yaml";
  let y: any = {};
  try { y = parse((await readIf(join(repo, file))) ?? "") ?? {}; } catch {}
  const broken: string[] = [];
  const clashes = (own: string, others: string[]) => {
    for (const key of others) if (y[key] !== undefined) broken.push(`has both ${own}: and ${key}:. Keep only one.`);
  };
  if (y.lifecycle !== undefined) {
    broken.push(...lifecycleProblems(y.lifecycle));
    clashes("lifecycle", ["stages", "merge"]);
  }
  broken.push(...namedLifecycleProblems(y.lifecycles, y.defaultLifecycle));
  if (y.lifecycles !== undefined) {
    clashes("lifecycles", ["lifecycle", "stages", "merge"]);
  }
  broken.push(...workflowProblems(y.workflows));
  broken.push(...commitsProblems(y.commits));
  broken.push(...proofProblems(y.proof));
  found.lifecycle = broken.map((m) => ({ file, message: `${file}: ${m}` }));
  const build = y.stages?.build;
  const reviewers = y.stages?.review?.reviewers;
  // Those in proof:, workflows: and a written lifecycle's stages are reported with each one's other problems, above.
  renamed(file, "", y);
  renamed(file, "done", y.done);
  renamed(file, "spec", y.stages?.spec, "stages.spec");
  renamed(file, "merge", y.stages?.merge, "stages.merge");
  renamed(file, "merge", y.merge);
  const small = y.stages?.spec?.useBriefForSmallTasks;
  if (small !== undefined && small !== null && typeof small !== "boolean") found.lifecycle.push({ file, message: `${file}: stage "spec": useBriefForSmallTasks must be true or false.` });
  named(file, "spec", y.stages?.spec?.agent);
  named(file, "research", build?.research?.agent);
  named(file, "design", build?.design?.agent);
  named(file, "implement", build?.implement?.agent);
  named(file, "implement.escalate", build?.implement?.escalate?.agent);
  if (Array.isArray(reviewers)) reviewers.forEach((r, i) => named(file, `reviewer ${i + 1}`, r?.agent));
  named(file, "review.fallback", y.stages?.review?.fallback?.agent);
  ruleKeys(file, "stages.spec.instructions", y.stages?.spec?.instructions);
  for (const step of ["research", "design", "implement"]) ruleKeys(file, `stages.build.${step}.instructions`, build?.[step]?.instructions);
  /** The agents a lifecycle stage or a named workflow's step names. */
  const namedStage = (role: string, s: any) => {
    named(file, role, s?.agent);
    // A merge stage takes no instructions.
    if (isKind(s?.kind) && s.kind !== "merge") ruleKeys(file, `${role}.instructions`, s.instructions);
    if (Array.isArray(s?.reviewers)) s.reviewers.forEach((r: any, n: number) => named(file, `${role} reviewer ${n + 1}`, r?.agent));
    named(file, `${role} fallback`, s?.fallback?.agent);
    named(file, `${role} escalate`, s?.escalate?.agent);
  };
  const lifecycleStages = (prefix: string, stages: unknown) => (Array.isArray(stages) ? stages : []).forEach((s: any, i: number) => {
    const role = `${prefix}.${stepName(s) ?? i + 1}`;
    namedStage(role, s);
    if (s?.kind === "review" && s.maxReviews !== undefined && s.maxReviews !== null && !positive(s.maxReviews))
      skip(file, `${role}.maxReviews isn't a whole number above 0, so it's ${defaultWorkflow.maxReviews}.`);
  });
  lifecycleStages("lifecycle", y.lifecycle);
  for (const [name, l] of Object.entries(isMap(y.lifecycles) ? y.lifecycles : {})) lifecycleStages(`lifecycles.${name}`, (l as any)?.stages);
  for (const [name, w] of Object.entries(isMap(y.workflows) ? y.workflows : {})) {
    const steps = (w as any)?.steps;
    if (Array.isArray(steps)) steps.forEach((s: any, i: number) => namedStage(`workflows.${name}.${stepName(s) ?? i + 1}`, s));
  }
  for (const event of ["postMerge", "taskDone", "taskBlocked"]) {
    const raw = y.hooks?.[event];
    if (raw !== undefined && raw !== null && commandsOf(raw) === undefined)
      skip(file, `hooks.${event} isn't a command or a list of commands, so it's skipped${event === "postMerge" ? " and postMerge falls back to its default" : ""}.`);
  }
  const maxReviews = y.stages?.review?.maxReviews;
  if (maxReviews !== undefined && maxReviews !== null && !positive(maxReviews))
    skip(file, `stages.review.maxReviews isn't a whole number above 0, so it's ${defaultWorkflow.maxReviews}.`);
  const retries = y.done?.checkRetries;
  if (retries !== undefined && retries !== null && !count(retries))
    skip(file, `done.checkRetries isn't a whole number, 0 or above, so it's ${defaultWorkflow.done.checkRetries}.`);
  for (const [key, list] of [["sharedDocs", y.sharedDocs], ["done.docsToKeepCurrent", y.done?.docsToKeepCurrent]] as const) {
    if (list === undefined || list === null) continue;
    if (!Array.isArray(list)) skip(file, `${key} isn't a list, so the default is used.`);
    else if (textsOf(list).length < list.length) skip(file, `${key} holds entries that aren't text, so they're skipped.`);
  }
  const wide = y.owned?.alsoEditable;
  if (wide !== undefined && wide !== null) {
    if (!Array.isArray(wide)) skip(file, "owned.alsoEditable isn't a list, so it's empty.");
    else if (!wide.every((p: unknown) => typeof p === "string")) skip(file, "owned.alsoEditable holds entries that aren't text, so they're skipped.");
  }

  const configs = [
    [".orbit/config.json", () => teamSettings(repo)],
    ["~/.config/orbit/config.json", () => mySettings(home)],
  ] as const;
  for (const [shown, read] of configs) {
    let c: any = {};
    try { c = read(); } catch {}
    renamed(shown, "", c);
    for (const block of ["budget", "checks", "workers", "orchestrator"] as const) renamed(shown, block, c[block]);
    if (c.autonomy !== undefined && c.autonomy !== null && !isAutonomy(c.autonomy))
      found.lifecycle.push({ file: shown, message: `${shown}: autonomy is ${JSON.stringify(c.autonomy)}. It must be ${autonomyLevels.join(", ").replace(/, (?=[^,]*$)/, " or ")}.` });
    const b = c.budget;
    if (b !== undefined && b !== null) {
      if (typeof b !== "object" || Array.isArray(b))
        found.lifecycle.push({ file: shown, message: `${shown}: budget is ${JSON.stringify(b)}. It must be an object with tokensPerTask and totalTokens, each a number of 0 or more.` });
      else for (const k of ["tokensPerTask", "totalTokens"] as const) {
        const v = b[k];
        if (v !== undefined && v !== null && !(typeof v === "number" && Number.isFinite(v) && v >= 0))
          found.lifecycle.push({ file: shown, message: `${shown}: budget.${k} is ${JSON.stringify(v)}. It must be a number of 0 or more.` });
      }
    }
    named(shown, "defaultAgent", c.defaultAgent);
    named(shown, "orchestrator", c.orchestrator?.agent);
    named(shown, "helper", c.helper?.agent);
    ruleKeys(shown, "orchestrator.instructions", c.orchestrator?.instructions);
    const own = c.orchestrator?.useAgentsOwnMcpServers;
    if (own !== undefined && own !== null && typeof own !== "boolean") skip(shown, "orchestrator.useAgentsOwnMcpServers isn't true or false, so it's off.");
    const picks = c.orchestrator?.pickSkillsForTasks;
    if (picks !== undefined && picks !== null && typeof picks !== "boolean") skip(shown, "orchestrator.pickSkillsForTasks isn't true or false, so it's off.");
    const at = c.orchestrator?.compactAtTokens;
    if (at !== undefined && at !== null && !validCompactAt(at)) skip(shown, `orchestrator.compactAtTokens is ${JSON.stringify(at)}. It must be a whole number of 0 or more, so the default ${defaultSettings.orchestrator.compactAtTokens} applies.`);
    for (const key of ["orchestrator.mcpServers", "mcpServers"]) {
      const list = key === "mcpServers" ? c.mcpServers : c.orchestrator?.mcpServers;
      if (list === undefined || list === null) continue;
      if (!Array.isArray(list)) { skip(shown, `${key} isn't a list, so it's skipped.`); continue; }
      list.forEach((s, i) => {
        if (!isMcpServer(s)) {
          const why = !filled(s?.name) ? "it has no name" : s.name.toLowerCase() === "orbit" ? "the name orbit is Orbit's own" : "it has neither url nor command";
          skip(shown, `${key}[${i}] is skipped: ${why}.`);
          return;
        }
        if (key === "mcpServers" && (s as any).roles !== undefined && (s as any).roles !== null) {
          const bad = Array.isArray((s as any).roles) ? (s as any).roles.filter((r: unknown) => !(MCP_ROLES as readonly unknown[]).includes(r)) : undefined;
          if (!bad) skip(shown, `${key}[${i}] (${s.name}) is skipped: roles isn't a list.`);
          else if (bad.length) skip(shown, `${key}[${i}] (${s.name}) names unknown roles ${bad.map((r: unknown) => JSON.stringify(r)).join(", ")}, which are ignored. Roles are ${MCP_ROLES.join(", ")}.`);
        }
      });
    }
    for (const why of [...readSkills(c).problems, ...readModels(c).problems, ...readPlugins(c).problems, ...maxProblems(c.workers)]) skip(shown, why);
    // Personal only, so the team's file is never read for it.
    if (shown.startsWith("~")) for (const why of [...iconProblems(c.tui?.icons), ...keyProblems(c.tui?.keys), ...editorProblems(c.editor), ...editableFolderProblems(c.orchestrator?.editableFolders), ...sharedLimitProblems(c.workers), ...holdProblems(c.holdNewWorkWhenMachineBusy)]) skip(shown, why);
  }
  return found;
}

/** Orbit won't launch with a role it can't run, a lifecycle:, lifecycles: or workflows: block it can't follow, or a bad autonomy. The message is one plain line. */
export class UnknownAgentError extends Error {}
