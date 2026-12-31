import type { MergeConfig } from "../merge/gate.ts";
import type { Advance } from "./autonomy.ts";
import { oldNames, renamedLine } from "./renamed.ts";
import type { AgentRef } from "./workflow.ts";

/** The lifecycle as an ordered stage list, and the rules a written one must follow (ADR 0022). */
export const stageKinds = ["spec", "report", "build", "review", "merge"] as const;
export type StageKind = (typeof stageKinds)[number];

/** What every stage but merge takes. */
type Runs = { name: string; instructions?: string; checks: string[]; advance: Advance };
export type Stage =
  /** smallTasks: useBriefForSmallTasks, which only a spec stage takes (ADR 0030). Unset means on. A task saves it in task.json, so the field keeps its name (ADR 0063). */
  | (Runs & AgentRef & { kind: "spec" | "report"; smallTasks?: boolean })
  /** escalate: the agent that runs the fix rounds once checks or a review have failed. */
  | (Runs & AgentRef & { kind: "build"; escalate?: AgentRef })
  | (Runs & { kind: "review"; reviewers: AgentRef[]; fallback?: AgentRef; maxReviews: number })
  | { kind: "merge"; name: string; policy: MergeConfig };

export const MAX_STAGES = 8;
/** A report is saved as <name>.md among the task's files, so it can't take one of theirs. */
const TASK_FILES = ["brief", "spec", "build"];
const everyStage = ["kind", "name"];
const runs = [...everyStage, "agent", "model", "effort", "instructions", "checks", "advance"];
const keysOf: Record<StageKind, string[]> = {
  spec: [...runs, "useBriefForSmallTasks"],
  report: runs,
  build: [...runs, "escalate"],
  review: [...runs, "reviewers", "fallback", "maxReviews"],
  merge: [
    ...everyStage,
    "maxRisk",
    "protect",
    "maxLines",
    "maxFiles",
    "cooldownMinutes",
    "requiredChecks",
    "checkRetries",
    "withoutChecks",
    "withoutReview",
    "reviewBot",
  ],
};

/** What a stage's instructions: takes. Written directly on the stage, the error says to move them there. */
const instructionKeys = ["skills", "rules", "prompt"];

export const isKind = (raw: unknown): raw is StageKind => stageKinds.includes(raw as StageKind);
const unset = (raw: unknown) => raw === undefined || raw === null;
export const isMap = (raw: unknown): raw is Record<string, any> =>
  !!raw && typeof raw === "object" && !Array.isArray(raw);

/** The rule a stage's or a lifecycle's name breaks, if any. */
function nameProblem(name: unknown): string | undefined {
  if (typeof name !== "string" || !/^[a-z][a-z0-9-]{0,19}$/.test(name))
    return "name must be a short lowercase word: letters, digits and dashes, starting with a letter, at most 20 characters.";
  return name === "plan" ? "name can't be plan." : undefined;
}

/**
 * Every rule a written lifecycle breaks, one message each, naming the stage. Empty means it passes them all.
 * of is the lifecycle's name under lifecycles:, and each message names it too.
 */
export function lifecycleProblems(raw: unknown, of?: string): string[] {
  const lifecycle = of === undefined ? "lifecycle" : `lifecycle "${of}"`;
  if (!Array.isArray(raw))
    return [
      of === undefined ? "lifecycle: must be a list of stages." : `${lifecycle}: stages must be a list of stages.`,
    ];
  const problems: string[] = [];
  const stages = raw.map((entry, i) => {
    const s: Record<string, unknown> = entry && typeof entry === "object" && !Array.isArray(entry) ? entry : {};
    const kind = isKind(s.kind) ? s.kind : undefined;
    const name = unset(s.name) ? kind : s.name;
    const label = typeof name === "string" && name ? `stage "${name}"` : `stage ${i + 1}`;
    return { s, kind, name, label, at: i + 1 };
  });
  const broke = (label: string, rule: string) => problems.push(`${lifecycle} ${label}: ${rule}`);

  const seen = new Map<unknown, number>();
  for (const { s, kind, name, label, at } of stages) {
    if (!kind) broke(label, "kind must be spec, report, build, review or merge.");
    if (name !== undefined) {
      const bad = nameProblem(name);
      if (bad) broke(label, bad);
      const first = seen.get(name);
      if (first !== undefined) broke(label, `name must be unique, and stages ${first} and ${at} share it.`);
      else seen.set(name, at);
    }
    if (!kind) continue;
    if (kind === "report" && TASK_FILES.includes(name as string))
      broke(label, `a report stage can't be named ${name}: Orbit keeps its own ${name}.md for each task.`);
    const old = kind === "spec" || kind === "merge" ? oldNames("workflow.yaml", kind, s) : [];
    for (const r of old) broke(label, `${renamedLine(r)}.`);
    const unknown = Object.keys(s).filter((k) => !keysOf[kind].includes(k) && !old.some((r) => r.old === k));
    const takesInstructions = keysOf[kind].includes("instructions");
    const misplaced = takesInstructions ? unknown.filter((k) => instructionKeys.includes(k)) : [];
    const extra = unknown.filter((k) => !misplaced.includes(k));
    if (misplaced.length) broke(label, `put ${misplaced.join(", ")} under instructions.`);
    if (extra.length) broke(label, `a ${kind} stage doesn't take ${extra.join(", ")}.`);
    if (kind === "spec" && !unset(s.useBriefForSmallTasks) && typeof s.useBriefForSmallTasks !== "boolean")
      broke(label, "useBriefForSmallTasks must be true or false.");
    const advances: unknown[] = kind === "spec" ? ["auto", "approve", "delegate"] : ["auto", "approve"];
    if (keysOf[kind].includes("advance") && !unset(s.advance) && !advances.includes(s.advance))
      broke(label, kind === "spec" ? "advance must be auto, approve or delegate." : "advance must be auto or approve.");
  }

  const ofKind = (kind: StageKind) => stages.filter((s) => s.kind === kind);
  for (const [kind, where, at] of [
    ["spec", "first", 1],
    ["merge", "last", stages.length],
  ] as const) {
    const [one, two] = ofKind(kind);
    const rule = `there must be exactly one ${kind} stage, and it comes ${where}.`;
    if (!one) problems.push(`${lifecycle} has no ${kind} stage: ${rule}`);
    else if (two) broke(two.label, rule);
    else if (one.at !== at) broke(one.label, rule);
  }
  if (!ofKind("build").length) problems.push(`${lifecycle} has no build stage: there must be at least one.`);
  const review = ofKind("review").at(-1);
  const late = review && ofKind("build").find((s) => s.at > review.at);
  if (late) broke(late.label, "no build stage may come after the last review stage.");
  const over = stages[MAX_STAGES];
  if (over) broke(over.label, `there can be at most ${MAX_STAGES} stages.`);
  return problems;
}

/** Every rule lifecycles: and defaultLifecycle break (ADR 0025). Either argument is undefined when its key isn't written. */
export function namedLifecycleProblems(raw: unknown, byDefault: unknown): string[] {
  if (raw === undefined) return byDefault === undefined ? [] : ["defaultLifecycle is written without lifecycles:."];
  const problems: string[] = [];
  const entries = isMap(raw) ? Object.entries(raw) : [];
  if (!entries.length) problems.push("lifecycles: must be a map of name to lifecycle, with at least one.");
  if (unset(byDefault)) problems.push("defaultLifecycle is missing. Name one of the lifecycles.");
  else if (!entries.some(([name]) => name === byDefault))
    problems.push(`defaultLifecycle names "${byDefault}", and there's no lifecycle by that name.`);
  for (const [name, entry] of entries) {
    const broke = (rule: string) => problems.push(`lifecycle "${name}": ${rule}`);
    const l: Record<string, unknown> = isMap(entry) ? entry : {};
    const bad = nameProblem(name);
    if (bad) broke(bad);
    if (typeof l.when !== "string" || !l.when.trim()) broke("when must say what the lifecycle is for.");
    const extra = Object.keys(l).filter((k) => k !== "when" && k !== "stages");
    if (extra.length) broke(`a lifecycle takes when and stages, not ${extra.join(", ")}.`);
    if (unset(l.stages)) broke("has no stages.");
    else problems.push(...lifecycleProblems(l.stages, name));
  }
  return problems;
}
