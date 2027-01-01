import { parse } from "yaml";
import { DEFAULT_AGENT, type AgentKind } from "../agents/registry.ts";
import { defaultMerge, parseMerge, type MergeConfig } from "../merge/gate.ts";
import { conventional, PLACEHOLDERS, plain, STANDARD_TYPES, type CommitFormat } from "../tasks/git.ts";
import { ADDED_AGENTS } from "./added-agents.ts";
import { autonomyTable, type Advance, type Level } from "./autonomy.ts";
import { isKind, isMap, lifecycleProblems, namedLifecycleProblems, type Stage, type StageKind } from "./lifecycle.ts";
import { collectProblems, type ConfigProblems, type KnownAgents, type ProblemCollector } from "./problems.ts";
import { oldNames, RENAMED, renamedLine } from "./renamed.ts";
import { instructionsText, refOf, type AgentRef } from "./role.ts";
import {
  defaultOf,
  FILES,
  resolve,
  settingNames,
  settingProblems,
  SETTINGS,
  type Setting,
  type SettingName,
  type Source,
} from "./settings.ts";

export type { Stage, StageKind } from "./lifecycle.ts";
export type { AgentRef } from "./role.ts";

/**
 * Reads .orbit/workflow.yaml: its values, its problems and where each value came from. This is the only place that turns
 * the file into a Workflow. Starting, `orbit doctor`, `orbit config` and update_config all use readWorkflow, so what one
 * accepts, the others can load. A field is read and checked in one step, and a bad one always gives a value of the right
 * shape, so readWorkflow never throws.
 */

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

/** Defaults: every role is Claude, on the agent's own default model. defaultAgent in config.json picks Codex instead, and any role can name its own. */
const defaults: Omit<Workflow, "lifecycle"> = {
  done: {
    checks: [],
    criteria: defaultOf("done.criteria"),
    docsToKeepCurrent: defaultOf("done.docsToKeepCurrent"),
    checkRetries: defaultOf("done.checkRetries"),
  },
  spec: { agent: DEFAULT_AGENT, advance: "approve", checks: [] },
  implement: { agent: DEFAULT_AGENT },
  reviewers: [{ agent: DEFAULT_AGENT }, { agent: DEFAULT_AGENT }],
  maxReviews: 3,
  merge: defaultMerge,
  sharedDocs: defaultOf("sharedDocs"),
  owned: { alsoEditable: defaultOf("owned.alsoEditable") },
  hooks: {},
  commits: conventional,
  workflows: {},
};
export const defaultWorkflow: Workflow = { ...defaults, lifecycle: builtInLifecycle(defaults) };

/** What the file's values depend on. defaultAgent runs a role that names none. level fills each switch the file leaves unset. */
export type WorkflowContext = { defaultAgent: AgentKind; level: Level; agents: KnownAgents };

/** Where a value came from: the file, the autonomy level or Orbit's own default. */
export type ValueSource = Extract<Source, "workflow" | "level" | "default">;

export type WorkflowReading = {
  /** Usable even with problems: a bad value reads as if it weren't set. */
  workflow: Workflow;
  problems: ConfigProblems;
  /** The parser's error, when the text isn't valid YAML. Everything else then reads as for an empty file. */
  invalidYaml?: Error;
  /**
   * Where one field of the workflow came from. owner is an object in `workflow` itself, such as a stage, a reviewer or the
   * merge policy, not a copy. field is the key as the file writes it, such as cooldownMinutes.
   */
  sourceOf: (owner: object, field: string) => ValueSource;
  /** Each simple setting the file can hold, with its value and source. */
  settings: ReadonlyMap<SettingName, { value: unknown; from: Source }>;
  /** Every value written under an `agent` key anywhere in the file, known or not. */
  agentsWritten: ReadonlySet<unknown>;
};

const isUnset = (v: unknown): v is undefined | null => v === undefined || v === null;
const isAboveZero = (v: unknown): v is number => Number.isInteger(v) && (v as number) > 0;

const workflowSettings = settingNames.filter((name) => (SETTINGS[name] as Setting<any>).files.includes("workflow"));

/** Every key the top of the file can hold. A top-level merge: is read when stages.merge is unset. */
const TOP_LEVEL_KEYS = [
  ...new Set([
    "commits",
    "done",
    ...workflowSettings.map((name) => name.split(".")[0]!),
    "proof",
    "stages",
    "merge",
    "lifecycle",
    "lifecycles",
    "defaultLifecycle",
    "workflows",
  ]),
];
/** Keys that aren't settings here, and that have a warning of their own. */
const WARNED_KEYS = [
  ADDED_AGENTS,
  ...RENAMED.filter((r) => r.file === "workflow.yaml" && r.block === "").map((r) => r.old),
];

const MERGE_KEYS_FROM_LEVEL = ["maxRisk", "protect", "maxLines", "maxFiles"];
const OTHER_MERGE_KEYS = [
  "cooldownMinutes",
  "requiredChecks",
  "withoutChecks",
  "withoutReview",
  "checkRetries",
  "reviewBot",
];

/** The file as a map. One that holds a list or a single value has no settings. */
function parseText(text: string | undefined): Pick<WorkflowReading, "invalidYaml" | "agentsWritten"> & { file: any } {
  const agentsWritten = new Set<unknown>();
  try {
    const parsed = parse(text ?? "", (key, value) => {
      if (key === "agent") agentsWritten.add(value);
      return value;
    });
    return { file: isMap(parsed) ? parsed : {}, agentsWritten };
  } catch (e) {
    return { file: {}, agentsWritten, invalidYaml: e instanceof Error ? e : new Error(String(e)) };
  }
}

/** Remembers where the fields of each object in the workflow came from. */
function recordSources() {
  const byOwner = new WeakMap<object, Map<string, ValueSource>>();
  const fieldsOf = (owner: object) => {
    const fields = byOwner.get(owner) ?? new Map<string, ValueSource>();
    byOwner.set(owner, fields);
    return fields;
  };
  return {
    /** written: what the file holds for each field. One it leaves unset came from whenUnset. */
    record(owner: object, written: Record<string, unknown>, whenUnset: ValueSource = "default") {
      for (const [field, value] of Object.entries(written))
        fieldsOf(owner).set(field, isUnset(value) ? whenUnset : "workflow");
    },
    /** Gives a copy of an object the sources of the original. */
    copy(original: object, copied: object) {
      for (const [field, source] of fieldsOf(original)) fieldsOf(copied).set(field, source);
    },
    sourceOf: (owner: object, field: string): ValueSource => byOwner.get(owner)?.get(field) ?? "default",
  };
}
type Sources = ReturnType<typeof recordSources>;

function shapeOf(raw: unknown): string {
  if (typeof raw === "string") return "text";
  if (typeof raw === "number") return "a number";
  return isMap(raw) ? "a map" : String(raw);
}

/**
 * The readers of the fields that stages:, a written lifecycle and named workflows share. Each gives the field's value,
 * reports what's wrong with it and records its source. at is the field's path in the file.
 */
function fieldReaders({ defaultAgent, level }: WorkflowContext, problems: ProblemCollector, sources: Sources) {
  /** Undefined when it's unset or isn't a list. */
  const list = (raw: unknown, at: string): any[] | undefined => {
    if (isUnset(raw) || Array.isArray(raw)) return raw ?? undefined;
    problems.stop(`${at} must be a list, not ${shapeOf(raw)}.`);
    return undefined;
  };

  const instructions = (raw: any, at: string): string | undefined => {
    if (!isMap(raw)) return instructionsText(raw);
    problems.checkRuleKeys(at, raw);
    if (!isUnset(raw.rules) && !isMap(raw.rules))
      problems.skip(`${at}.rules isn't a map with always and never, so it's skipped.`);
    // In the order they're written, which is the order the agent reads them in.
    const ruleKinds = Object.keys(isMap(raw.rules) ? raw.rules : {}).filter((k) => k === "always" || k === "never");
    const rules = ruleKinds.map((kind) => [kind, list(raw.rules[kind], `${at}.rules.${kind}`) ?? []]);
    return instructionsText({
      ...raw,
      skills: list(raw.skills, `${at}.skills`),
      rules: Object.fromEntries(rules),
    });
  };

  /** role: how a problem names whose agent it is. */
  const agentRef = (raw: any, role: string): AgentRef => {
    problems.checkAgentName(role, raw?.agent);
    const ref = refOf(raw, defaultAgent);
    sources.record(ref, { agent: raw?.agent, model: raw?.model, effort: ref.effort });
    return ref;
  };
  const optionalAgentRef = (raw: unknown, role: string): AgentRef | undefined =>
    raw && typeof raw === "object" ? agentRef(raw, role) : undefined;
  const reviewers = (raw: unknown, at: string, role: (n: number) => string): AgentRef[] =>
    (list(raw, at) ?? defaults.reviewers.map(() => ({}))).map((r, i) => agentRef(r, role(i + 1)));

  const maxReviews = (raw: unknown, at: string): number => {
    if (isAboveZero(raw)) return raw;
    if (!isUnset(raw)) problems.skip(`${at} isn't a whole number above 0, so it's ${defaults.maxReviews}.`);
    return defaults.maxReviews;
  };

  const mergePolicy = (raw: unknown): MergeConfig => {
    const policy = parseMerge(raw, level.merge);
    // maxRisk written empty is none, never the level's, so a key counts as written even with no value.
    const written = (keys: string[]) =>
      Object.fromEntries(keys.map((key) => [key, (isMap(raw) && Object.hasOwn(raw, key)) || undefined]));
    sources.record(policy, written(MERGE_KEYS_FROM_LEVEL), "level");
    sources.record(policy, written(OTHER_MERGE_KEYS));
    if (policy.reviewBot && isMap(raw)) sources.record(policy.reviewBot, { ...raw.reviewBot });
    return policy;
  };

  return { list, instructions, agentRef, optionalAgentRef, reviewers, maxReviews, mergePolicy };
}
type Fields = ReturnType<typeof fieldReaders>;

/** What stages: sets: the roles of the built-in lifecycle. An unknown key under it is left alone. */
function readStagesBlock(
  stages: any,
  fields: Fields,
  { level }: WorkflowContext,
  problems: ProblemCollector,
  sources: Sources,
) {
  const spec = stages?.spec;
  const smallTasks = spec?.useBriefForSmallTasks;
  if (!isUnset(smallTasks) && typeof smallTasks !== "boolean")
    problems.stop('stage "spec": useBriefForSmallTasks must be true or false.');
  if (!isUnset(spec?.advance) && !["auto", "approve", "delegate"].includes(spec.advance))
    problems.stop('stage "spec": advance must be auto, approve or delegate.');

  /** The agent, instructions and checks of one entry. */
  const readStep = (raw: any, role: string, at: string): Step => {
    const ref = fields.agentRef(raw, role);
    const instructions = fields.instructions(raw?.instructions, `${at}.instructions`);
    const step = { ...ref, instructions, checks: fields.list(raw?.checks, `${at}.checks`) ?? [] };
    sources.copy(ref, step);
    sources.record(step, { instructions, checks: raw?.checks });
    return step;
  };
  const optionalStep = (name: "research" | "design") => {
    const raw = stages?.build?.[name];
    return raw && typeof raw === "object" ? readStep(raw, name, `stages.build.${name}`) : undefined;
  };

  const specStep = readStep(spec, "spec", "stages.spec");
  const specStage: Workflow["spec"] = {
    ...specStep,
    advance: spec?.advance ?? level.advance.spec,
    ...(typeof smallTasks === "boolean" ? { smallTasks } : {}),
  };
  sources.copy(specStep, specStage);
  sources.record(specStage, { useBriefForSmallTasks: smallTasks });
  sources.record(specStage, { advance: spec?.advance }, "level");

  const research = optionalStep("research");
  const design = optionalStep("design");

  const rawImplement = stages?.build?.implement;
  const worker = fields.agentRef(rawImplement, "implement");
  const implement: Workflow["implement"] = {
    ...worker,
    instructions: fields.instructions(rawImplement?.instructions, "stages.build.implement.instructions"),
    escalate: fields.optionalAgentRef(rawImplement?.escalate, "implement.escalate"),
  };
  sources.copy(worker, implement);
  sources.record(implement, { instructions: implement.instructions });

  const review = stages?.review;
  return {
    spec: specStage,
    research,
    design,
    implement,
    reviewers: fields.reviewers(review?.reviewers, "stages.review.reviewers", (n) => `reviewer ${n}`),
    reviewFallback: fields.optionalAgentRef(review?.fallback, "review.fallback"),
    maxReviews: fields.maxReviews(review?.maxReviews, "stages.review.maxReviews"),
  };
}

/** builtInLifecycle, with the source of each stage's fields. */
function lifecycleFromStages(
  flat: Omit<Workflow, "lifecycle">,
  rawMaxReviews: unknown,
  level: Level,
  sources: Sources,
): Stage[] {
  const lifecycle = builtInLifecycle(flat, level);
  const entries: Record<string, object | undefined> = {
    spec: flat.spec,
    research: flat.research,
    design: flat.design,
    build: flat.implement,
  };
  for (const stage of lifecycle) {
    if (stage.kind !== "spec") sources.record(stage, { advance: undefined }, "level");
    if (stage.kind === "review")
      sources.record(stage, { maxReviews: isAboveZero(rawMaxReviews) ? rawMaxReviews : undefined });
    const entry = entries[stage.name];
    if (entry) sources.copy(entry, stage);
  }
  return lifecycle;
}

/**
 * A written list of stages, in order: a lifecycle's or a named workflow's. An entry with no known kind is left out, as
 * lifecycleProblems and workflowProblems report it. block is the list's path in the file.
 */
function readStageList(
  raw: unknown,
  block: string,
  fields: Fields,
  { level }: WorkflowContext,
  sources: Sources,
): Stage[] {
  const readStage = (s: any, i: number): Stage[] => {
    const at = `${block}.${stepName(s) ?? i + 1}`;
    const kind: StageKind | undefined = isKind(s?.kind) ? s.kind : undefined;
    // An agent is checked even in a stage that can't run or can't take one, so every wrong name is reported at once.
    const ref = fields.agentRef(s, at);
    // A stage of another kind can't take reviewers, and lifecycleProblems says so.
    const rawReviewers = kind === "review" || Array.isArray(s?.reviewers) ? s.reviewers : undefined;
    const reviewers = fields.reviewers(rawReviewers, `${at}.reviewers`, (n) => `${at} reviewer ${n}`);
    const fallback = fields.optionalAgentRef(s?.fallback, `${at} fallback`);
    const escalate = fields.optionalAgentRef(s?.escalate, `${at} escalate`);
    if (!kind) return [];

    const name = String(s.name ?? kind);
    if (kind === "merge") {
      const { kind: _kind, name: _name, ...policy } = s;
      return [{ kind, name, policy: fields.mergePolicy(policy) }];
    }

    const runs = {
      name,
      instructions: fields.instructions(s.instructions, `${at}.instructions`),
      checks: fields.list(s.checks, `${at}.checks`) ?? [],
      advance: s.advance ?? level.advance[kind],
    };
    const recorded = <T extends Stage>(stage: T, written: Record<string, unknown> = {}): T => {
      sources.record(stage, { instructions: runs.instructions, checks: s.checks, ...written });
      sources.record(stage, { advance: s.advance }, "level");
      return stage;
    };
    if (kind === "review") {
      // A named workflow reviews once, so there the number does nothing and a bad one isn't reported.
      const isIgnored = block.startsWith("workflows.") && !isAboveZero(s.maxReviews);
      const maxReviews = fields.maxReviews(isIgnored ? undefined : s.maxReviews, `${at}.maxReviews`);
      const written = isAboveZero(s.maxReviews) ? s.maxReviews : undefined;
      return [recorded({ kind, ...runs, reviewers, fallback, maxReviews }, { maxReviews: written })];
    }

    const withAgent = <T extends Stage>(stage: T, written?: Record<string, unknown>): T => {
      sources.copy(ref, stage);
      return recorded(stage, written);
    };
    if (kind === "build") return [withAgent({ kind, ...runs, ...ref, escalate })];
    if (kind === "report") return [withAgent({ kind, ...runs, ...ref })];
    const { useBriefForSmallTasks } = s;
    const smallTasks = typeof useBriefForSmallTasks === "boolean" ? { smallTasks: useBriefForSmallTasks } : {};
    return [withAgent({ kind, ...runs, ...ref, ...smallTasks }, { useBriefForSmallTasks })];
  };
  return (Array.isArray(raw) ? raw : []).flatMap(readStage);
}

/** The lifecycles: block, by name. namedLifecycleProblems reports the rules it breaks. */
function readNamedLifecycles(raw: unknown, readStages: (raw: unknown, block: string) => Stage[]) {
  const entries = Object.entries(isMap(raw) ? raw : {});
  return Object.fromEntries(
    entries.map(([name, l]): [string, NamedLifecycle] => [
      name,
      { when: typeof l?.when === "string" ? l.when : "", stages: readStages(l?.stages, `lifecycles.${name}`) },
    ]),
  );
}

/** The workflows: block, by name. workflowProblems reports the rules it breaks. */
function readNamedWorkflows(raw: unknown, readStages: (raw: unknown, block: string) => Stage[]) {
  const entries = Object.entries(isMap(raw) ? raw : {});
  return Object.fromEntries(
    entries.map(([name, w]): [string, NamedWorkflow] => {
      const steps = readStages(w?.steps, `workflows.${name}`).flatMap((s): WorkflowStep[] => {
        if (s.kind !== "report" && s.kind !== "review") return [];
        const { advance: _advance, ...step } = s;
        return [step as WorkflowStep];
      });
      return [name, { target: "pr", post: w?.post === "comment" ? "comment" : undefined, steps }];
    }),
  );
}

/** Reports the rules the file breaks as a whole: its top-level keys, and the shape of each block. */
function checkBlocks(file: Record<string, any>, problems: ProblemCollector) {
  const checkClashes = (own: string, others: string[]) => {
    if (file[own] === undefined) return;
    for (const key of others)
      if (file[key] !== undefined) problems.stop(`has both ${own}: and ${key}:. Keep only one.`);
  };
  if (file.lifecycle !== undefined) lifecycleProblems(file.lifecycle).forEach(problems.stop);
  checkClashes("lifecycle", ["stages", "merge"]);
  namedLifecycleProblems(file.lifecycles, file.defaultLifecycle).forEach(problems.stop);
  checkClashes("lifecycles", ["lifecycle", "stages", "merge"]);
  workflowProblems(file.workflows).forEach(problems.stop);
  commitsProblems(file.commits).forEach(problems.stop);
  proofProblems(file.proof).forEach(problems.stop);

  const unknownKeys = Object.keys(file).filter((key) => ![...TOP_LEVEL_KEYS, ...WARNED_KEYS].includes(key));
  const keys = unknownKeys.length === 1 ? "key" : "keys";
  if (unknownKeys.length)
    problems.stop(
      `has the unknown top-level ${keys} ${unknownKeys.join(", ")}. It takes ${TOP_LEVEL_KEYS.join(", ")}.`,
    );

  // Those in proof:, workflows: and a written lifecycle's stages are reported with each one's other problems, above.
  problems.checkOldNames("", file);
  problems.checkOldNames("done", file.done);
  problems.checkOldNames("spec", file.stages?.spec, "stages.spec");
  problems.checkOldNames("merge", file.stages?.merge, "stages.merge");
  problems.checkOldNames("merge", file.merge);
}

/** Reads the text of .orbit/workflow.yaml. No text is no file, which gives the defaults. */
export function readWorkflow(text: string | undefined, context: WorkflowContext): WorkflowReading {
  const { file, invalidYaml, agentsWritten } = parseText(text);
  const { level } = context;
  const problems = collectProblems(FILES.workflow, context.agents);
  const sources = recordSources();
  const fields = fieldReaders(context, problems, sources);
  const readStages = (raw: unknown, block: string) => readStageList(raw, block, fields, context, sources);

  const settings = new Map<SettingName, { value: unknown; from: Source }>();
  const readSettings = (names: SettingName[]) => {
    for (const name of names) {
      settingProblems(name, "workflow", { workflow: file }, { level }).forEach(problems.skip);
      settings.set(name, resolve(name, { workflow: file }, { level }));
    }
  };
  const isHook = (name: SettingName) => name.startsWith("hooks.");

  // The chat lists the problems in the order they're found here.
  checkBlocks(file, problems);
  readSettings(workflowSettings.filter(isHook));
  const stages = readStagesBlock(file.stages, fields, context, problems, sources);
  const done = { checks: fields.list(file.done?.checks, "done.checks") ?? [] };
  const written = readStages(file.lifecycle, "lifecycle");
  const lifecycles = readNamedLifecycles(file.lifecycles, readStages);
  const workflows = readNamedWorkflows(file.workflows, readStages);

  readSettings(workflowSettings.filter((name) => !isHook(name)));
  const setting = <N extends SettingName>(name: N) =>
    settings.get(name)!.value as ReturnType<typeof resolve<N>>["value"];
  if (!isUnset(file[ADDED_AGENTS]))
    problems.skip(`${ADDED_AGENTS} is skipped. Orbit reads it only from ${FILES.mine}.`);

  const proof = proofOf(file.proof);
  const flat: Omit<Workflow, "lifecycle"> = {
    ...stages,
    done: {
      ...done,
      criteria: setting("done.criteria"),
      docsToKeepCurrent: setting("done.docsToKeepCurrent"),
      checkRetries: setting("done.checkRetries"),
    },
    // merge: belongs under stages. A top-level merge: block is read too.
    merge: fields.mergePolicy(file.stages?.merge ?? file.merge),
    sharedDocs: setting("sharedDocs"),
    owned: { alsoEditable: setting("owned.alsoEditable") },
    hooks: {
      postMerge: setting("hooks.postMerge"),
      taskDone: setting("hooks.taskDone"),
      taskBlocked: setting("hooks.taskBlocked"),
      worktreeSetup: setting("hooks.worktreeSetup"),
    },
    commits: commitsOf(file.commits),
    ...(proof ? { proof } : {}),
    workflows,
  };

  const single = (): Workflow =>
    file.lifecycle === undefined
      ? { ...flat, lifecycle: lifecycleFromStages(flat, file.stages?.review?.maxReviews, level, sources) }
      : fromLifecycle(flat, written);
  const named = (): Workflow => {
    const byDefault = typeof file.defaultLifecycle === "string" ? file.defaultLifecycle : undefined;
    const isThere = byDefault !== undefined && Object.hasOwn(lifecycles, byDefault);
    // A default that names none is a problem. Until it's fixed, the rest reads as without lifecycles:.
    const picked = isThere ? fromLifecycle(flat, lifecycles[byDefault]!.stages) : single();
    return { ...picked, lifecycles, defaultLifecycle: byDefault };
  };
  const workflow = file.lifecycles === undefined ? single() : named();

  const { research, design } = file.stages?.build ?? {};
  sources.record(workflow, {
    lifecycle: file.lifecycle ?? research ?? design,
    merge: file.stages?.merge ?? file.merge,
    commits: file.commits,
    proof: file.proof,
  });
  sources.record(workflow.done, { checks: file.done?.checks });
  const { format, types, scopes } = isMap(file.commits)
    ? file.commits
    : { format: file.commits, types: file.commits, scopes: file.commits };
  sources.record(workflow.commits, { format, types, scopes });
  if (workflow.proof) sources.record(workflow.proof, { exemptCommitTypes: file.proof.exemptCommitTypes });

  return {
    workflow,
    problems: problems.found,
    ...(invalidYaml ? { invalidYaml } : {}),
    sourceOf: sources.sourceOf,
    settings,
    agentsWritten,
  };
}

/** Today's lifecycle, as a stage list. research and design are there only when set. */
function builtInLifecycle(w: Omit<Workflow, "lifecycle">, { advance }: Level = autonomyTable.balanced): Stage[] {
  const report = (name: string, step?: Step): Stage[] =>
    step ? [{ kind: "report", name, ...step, advance: advance.report }] : [];
  return [
    { kind: "spec", name: "spec", ...w.spec },
    ...report("research", w.research),
    ...report("design", w.design),
    { kind: "build", name: "build", ...w.implement, checks: [], advance: advance.build },
    {
      kind: "review",
      name: "review",
      reviewers: w.reviewers,
      fallback: w.reviewFallback,
      maxReviews: w.maxReviews,
      checks: [],
      advance: advance.review,
    },
    { kind: "merge", name: "merge", policy: w.merge },
  ];
}

/**
 * A written lifecycle, with the fields stages: would have set read from it. The merge gate and the thread header read these
 * through taskLifecycle, and doctor reads the roles. Each task runs from the stage list itself.
 */
function fromLifecycle(w: Omit<Workflow, "lifecycle">, lifecycle: Stage[]): Workflow {
  const of = <K extends Stage["kind"]>(kind: K) => lifecycle.filter((s): s is Stage & { kind: K } => s.kind === kind);
  const step = (name: string): Step | undefined => of("report").find((s) => s.name === name) as Step | undefined;
  const [spec] = of("spec"),
    [build] = of("build"),
    reviews = of("review"),
    [merge] = of("merge");
  return {
    ...w,
    lifecycle,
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
    if (!Array.isArray(w?.steps) || !w.steps.length) {
      broke("steps must be a list with at least one step.");
      continue;
    }
    const seen = new Set<string>();
    w.steps.forEach((s: any, i: number) => {
      const own = stepName(s);
      const at = own ? ` step "${own}"` : ` step ${i + 1}`;
      if (s?.kind === "build" || s?.kind === "merge")
        broke("a named workflow edits and merges nothing, so only report and review steps are allowed.", at);
      else if (s?.kind !== "report" && s?.kind !== "review") broke("kind must be report or review.", at);
      if (own && seen.has(own)) broke("step names must be unique within a workflow.", at);
      if (own) seen.add(own);
    });
  }
  return problems;
}

/** A list of words, none of them blank. */
const wordList = (v: unknown): v is string[] =>
  Array.isArray(v) && v.every((x) => typeof x === "string" && x.trim() !== "");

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
  return {
    command: (o.command as string).trim(),
    testFiles: (o.testFiles as string[]).map((t) => t.trim()),
    exemptCommitTypes: isUnset(o.exemptCommitTypes) ? [] : (o.exemptCommitTypes as string[]).map((t) => t.trim()),
  };
}

/** What's wrong with proof:, each as one plain line. */
export function proofProblems(raw: unknown): string[] {
  if (raw === undefined || raw === null) return [];
  if (!isMap(raw))
    return [`proof is ${JSON.stringify(raw)}. It must be a block with command, testFiles and exemptCommitTypes.`];
  const o = raw as Record<string, unknown>;
  const old = oldNames("workflow.yaml", "proof", raw);
  const out = old.map((r) => `${renamedLine(r, "proof")}.`);
  /** A key still under its old name is reported once, not as missing too. */
  const waits = (key: string) => isUnset(o[key]) && old.some((r) => r.now === key);
  if (!waits("command") && (typeof o.command !== "string" || !o.command.trim()))
    out.push('proof.command must be the command that runs one test file, like "bun test {file}".');
  else if (typeof o.command === "string" && !o.command.includes("{file}"))
    out.push('proof.command must hold {file}, where Orbit puts each test file\'s path, like "bun test {file}".');
  if (!waits("testFiles") && !(wordList(o.testFiles) && o.testFiles.length))
    out.push(
      'proof.testFiles must be a list of one or more globs that match the test files, like ["test/**/*.test.ts"].',
    );
  if (!isUnset(o.exemptCommitTypes) && !wordList(o.exemptCommitTypes))
    out.push("proof.exemptCommitTypes must be a list of commit types, like [docs].");
  const unknown = Object.keys(o).filter(
    (k) => !["command", "testFiles", "exemptCommitTypes"].includes(k) && !old.some((r) => r.old === k),
  );
  if (unknown.length)
    out.push(`proof has the unknown key ${unknown.join(", ")}. It takes command, testFiles and exemptCommitTypes.`);
  return out;
}

/** What's wrong with commits:, each as one plain line. */
export function commitsProblems(raw: unknown): string[] {
  if (raw === undefined || raw === null || raw === "conventional" || raw === "plain") return [];
  if (!isMap(raw))
    return [
      `commits is ${JSON.stringify(raw)}. It must be conventional, plain, or a block with format, types and scopes.`,
    ];
  const o = raw as Record<string, unknown>;
  const out: string[] = [];
  if (o.format !== undefined) {
    if (typeof o.format !== "string" || !o.format.trim())
      out.push('commits.format must be a line of text, like "{type}({scope}): {subject}".');
    else {
      const unknown = [
        ...new Set([...o.format.matchAll(/\{([^{}]*)\}/g)].map((m) => m[1]!).filter((n) => !PLACEHOLDERS.includes(n))),
      ];
      if (unknown.length)
        out.push(
          `commits.format has the unknown placeholder ${unknown.map((n) => `{${n}}`).join(", ")}. Use ${PLACEHOLDERS.map(
            (n) => `{${n}}`,
          )
            .join(", ")
            .replace(/, (?=[^,]*$)/, " or ")}.`,
        );
    }
  }
  if (o.types !== undefined && !(wordList(o.types) && o.types.length))
    out.push("commits.types must be a list of one or more words, like [feat, fix].");
  if (o.scopes !== undefined && !wordList(o.scopes))
    out.push("commits.scopes must be a list of words, like [tui, engine].");
  return out;
}
