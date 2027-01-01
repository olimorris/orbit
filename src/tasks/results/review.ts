import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { parse } from "yaml";
import { skillFile } from "../../acp/session.ts";

/** Every review stage's latest verdicts, in stage order. The merge stage, the held PR and the summary read it. */
export const VERDICTS = "review.json";
/** One review stage's own record, by its name. */
export const stageFile = (name: string) => `verdicts-${name}.json`;
/** A review stage's own record. */
export type StageReview = {
  /** Its latest verdicts. */
  verdicts: Verdict[];
  /** How often it has judged the task. */
  reviews?: number;
  /** Why an overrule at this stage leaves the PR held. */
  held?: string;
  /** Set when the stage had no reviews left for the task, which holds the PR. Its next review clears it. */
  ranOut?: ReviewsRanOut;
  /** Whether the worker changed the code after this stage's last review, kept when another stage's review clears the round's own record. */
  changedAfter?: boolean;
  /** The thread has said that the review starting now is the stage's last. */
  saidLast?: true;
};

/** A review stage that has used all its reviews of a task, and what happened at and after the last one. */
export type ReviewsRanOut = {
  /** The stage's name, when the task has several review stages. */
  stage?: string;
  /** How many reviews it has had. */
  reviews: number;
  lastPassed: boolean;
  /** Whether the worker changed the code after the last review. Missing when Orbit has no record of it. */
  changedAfter?: boolean;
};

export async function latestVerdicts(
  store: { read(id: string, name: string): Promise<string | undefined> },
  id: string,
): Promise<Verdict[]> {
  return JSON.parse((await store.read(id, VERDICTS)) ?? "[]");
}

export type Verdict = {
  reviewer: string;
  verdict: "approve" | "changes";
  risk: "low" | "medium" | "high";
  summary: string;
  findings: string[];
};

/** Cuts text to n characters, with an ellipsis. */
export const trim = (s: string, n: number) => (s.length > n ? s.slice(0, n - 1).trimEnd() + "…" : s);

/** Each reviewer's verdict, risk, summary and findings, trimmed, for the orchestrator to read. */
export function verdictText(verdicts: Verdict[]): string {
  return verdicts
    .map((v) =>
      [
        `- ${v.reviewer}: ${v.verdict}, ${v.risk} risk. ${trim(v.summary, 300)}`,
        ...v.findings.slice(0, 8).map((f) => "  - " + trim(f, 300)),
        ...(v.findings.length > 8 ? [`  - and ${v.findings.length - 8} more`] : []),
      ].join("\n"),
    )
    .join("\n");
}

/** What a reviewer is told about the done checks. Review only starts once every one has passed. */
export function checksText(checks: string[]): string {
  return checks.length
    ? `Orbit ran these before review, and they passed:\n${checks.map((c) => "- " + c).join("\n")}`
    : "No checks ran before review: the definition of done lists none.";
}

const rank = { low: 0, medium: 1, high: 2 } as const;
/** A task passes when every reviewer approves. Its risk is the highest any reviewer gave. */
export function combine(verdicts: Verdict[]) {
  const pass = verdicts.length > 0 && verdicts.every((v) => v.verdict === "approve");
  const risk = verdicts.reduce<Verdict["risk"]>((r, v) => (rank[v.risk] > rank[r] ? v.risk : r), "low");
  return { pass, risk };
}

/** The skills from `modelSkills` that a task's latest worker session started with, and every skill its worker sessions opened. givenAsText: that session had the text of `given` in its prompt, so it had none to open. */
export type WorkerSkills = { given: string[]; givenAsText?: boolean; opened: string[] };
/** A file of its own, since a full restart clears most of step.json. */
const WORKER_SKILLS = "worker-skills.json";

/** A task's saved record, from its state folder. A task with none has no skills. */
export function workerSkills(dir: string): WorkerSkills {
  const file = join(dir, WORKER_SKILLS);
  return { given: [], opened: [], ...(existsSync(file) ? JSON.parse(readFileSync(file, "utf8")) : {}) };
}

/** Changes a task's record. Synchronous, so two events at once can't lose each other's change. */
export function saveWorkerSkills(dir: string, change: (now: WorkerSkills) => Partial<WorkerSkills>) {
  const now = workerSkills(dir);
  const next = { ...now, ...change(now) };
  if (JSON.stringify(next) !== JSON.stringify(now))
    writeFileSync(join(dir, WORKER_SKILLS), JSON.stringify(next, null, 2));
}

/** The description in a SKILL.md, on one line. */
function skillDescription(file: string): string | undefined {
  const front = /^---\r?\n([\s\S]*?)\r?\n---/.exec(readFileSync(file, "utf8"))?.[1] ?? "";
  let found: unknown;
  // Many skills have an unquoted ": " in the description. YAML refuses that, but agents take it.
  try {
    found = parse(front)?.description;
  } catch {
    found = /^description:[ \t]*(.*)$/m.exec(front)?.[1];
  }
  return typeof found === "string" ? found.replace(/\s+/g, " ").trim() || undefined : undefined;
}

/**
 * The review prompt's section on the skills that came with the worker's model (ADR 0051), or "" when there were none. A
 * reviewer's agent may not have them, so it gets each file's path. folders are where the worker's session finds its skills.
 */
export function workerSkillsText({ given, givenAsText, opened }: WorkerSkills, folders: string[]): string {
  if (!given.length) return "";
  // A skill goes by its folder's name or the one in its SKILL.md, so the config and the agent may name it differently.
  const openedFiles = new Set(opened.map((name) => skillFile(name, folders)));
  const list = given.map((name) => {
    const file = skillFile(name, folders);
    const seen = opened.includes(name) || (!!file && openedFiles.has(file));
    const about = file && skillDescription(file);
    const openedOrNot = seen ? "opened" : "not opened";
    return [
      `- \`${name}\`: ${givenAsText ? "in the worker's prompt" : openedOrNot}`,
      ...(about ? [`  Description: ${about}`] : []),
      ...(file ? [`  File: ${file}`] : []),
    ].join("\n");
  });
  if (givenAsText)
    return `\n\n## Skills that came with the worker's model
The worker had these skills because of the model it runs on. Orbit put the full text of each one in its prompt, so it had nothing to open. They aren't always needed.

${list.join("\n")}

How to judge them:

- For each one that looks relevant to this change, read its \`SKILL.md\` and judge the change against it. You don't need the skill itself, only the file.
- Report a finding only when not following it left a real problem in this change. Name the skill and the problem, with file:line.`;
  return `\n\n## Skills that came with the worker's model
The worker had these skills because of the model it runs on. They aren't always needed, so skipping one isn't a fault by itself.

${list.join("\n")}

How to judge them:

- "Not opened" means Orbit didn't see the worker open it. It isn't proof that the worker ignored it.
- For each one not opened that looks relevant to this change, read its \`SKILL.md\` and judge the change against it. You don't need the skill itself, only the file.
- Report a finding only when skipping it left a real problem in this change. Name the skill and the problem, with file:line.`;
}
