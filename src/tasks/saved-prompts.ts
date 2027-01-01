// Saved prompts (ADR 0087): prompts the user runs again and again with /run, each in a file of its own. The orchestrator
// proposes every change, and only the user's yes writes it.
import { randomUUID } from "node:crypto";
import { existsSync, readdirSync, readFileSync, rmSync } from "node:fs";
import { join } from "node:path";
import { parse, stringify } from "yaml";
import { isYes as picksFirst, replaceFile, savePending } from "../config/change.ts";
import { taskSkills } from "../config/workflow.ts";
import { logError } from "../log.ts";
import { removeMergeCount, removeTaskPrs, restartMergeCount } from "./saved-prompt-merges.ts";
import { applyTimeChange, nextRunText, timeQuestionText, type TimeChange } from "./saved-prompt-times.ts";

export type SavedPrompt = {
  name: string;
  prompt: string;
  skills: string[];
  paused: boolean;
  /** Orbit runs it by itself each time this many PRs have merged into the main branch. Without it, merges start nothing. */
  runEveryMergedPrs?: number;
  /** Every other field of its file, such as its set time. Kept as it is when Orbit writes the file. */
  otherFields: Record<string, unknown>;
};

/** One run of a saved prompt. Its tasks, helpers and turns carry the ID. */
export type SavedPromptRun = { name: string; id: string };

const ACTIONS = ["save", "pause", "unpause", "delete"] as const;
type Action = (typeof ACTIONS)[number];
export const SAVED_PROMPT_ACTIONS: string[] = [...ACTIONS];

/** What a save writes. */
type ProposedSave = { action: "save" } & Pick<SavedPrompt, "name" | "prompt" | "skills" | "runEveryMergedPrs">;
type ProposedChange = ProposedSave | { action: Exclude<Action, "save">; name: string } | TimeChange;
/** A change waiting for the user's answer to the plan question `question`, as the question showed it. */
export type PendingSavedPrompt = ProposedChange & { question: string };

export const savedPromptsDir = ".orbit/state/saved-prompts";

// The name is a file name and a word after /run.
const NAME = /^[a-z0-9]+(-[a-z0-9]+)*$/;
const FILE = /^---\n([\s\S]*?)\n---\n([\s\S]*)$/;

const promptFile = (repo: string, name: string) => join(repo, savedPromptsDir, `${name}.md`);
const lastRunFile = (repo: string, name: string) => join(repo, savedPromptsDir, `${name}.last-run.json`);
const pendingFile = (repo: string) => join(repo, ".orbit/state/saved-prompt-change.json");
const isMergeNumber = (n: unknown): n is number => Number.isSafeInteger(n) && (n as number) >= 1;
const messageOf = (e: unknown) => (e instanceof Error ? e.message : String(e));

// Reading and writing

/** Reads one saved prompt. Undefined when there's none. Throws when its file can't be read as one. */
export function readSavedPrompt(repo: string, name: string): SavedPrompt | undefined {
  if (!NAME.test(name) || !existsSync(promptFile(repo, name))) return undefined;
  const invalid = (why: string) => new Error(`${savedPromptsDir}/${name}.md can't be read as a saved prompt: ${why}.`);
  const parts = FILE.exec(readFileSync(promptFile(repo, name), "utf8").replace(/\r\n/g, "\n"));
  if (!parts) throw invalid("it doesn't start with fields between two --- lines");
  let fields: Record<string, unknown>;
  try {
    fields = parse(parts[1]!) ?? {};
  } catch (e) {
    throw invalid(messageOf(e).split("\n")[0]!);
  }
  if (typeof fields !== "object" || Array.isArray(fields)) throw invalid("its fields aren't a map");
  // The file's name is the one /run takes, so it wins over the field.
  const { name: _, skills = [], paused = false, runEveryMergedPrs, ...otherFields } = fields;
  const isSkillList = Array.isArray(skills) && skills.every((s) => typeof s === "string");
  if (!isSkillList) throw invalid("skills isn't a list of names");
  if (typeof paused !== "boolean") throw invalid("paused isn't true or false");
  if (runEveryMergedPrs !== undefined && !isMergeNumber(runEveryMergedPrs))
    throw invalid("runEveryMergedPrs isn't a whole number of 1 or more");
  const prompt = parts[2]!.trim();
  if (!prompt) throw invalid("it has no prompt text");
  return { name, prompt, skills, paused, ...(runEveryMergedPrs ? { runEveryMergedPrs } : {}), otherFields };
}

export function writeSavedPrompt(
  repo: string,
  { name, prompt, skills, paused, runEveryMergedPrs, otherFields }: SavedPrompt,
) {
  const trigger = runEveryMergedPrs ? { runEveryMergedPrs } : {};
  const fields = stringify({ name, skills, paused, ...trigger, ...otherFields });
  replaceFile(promptFile(repo, name), `---\n${fields}---\n\n${prompt}\n`);
}

/** Every saved prompt by name, with why each file that can't be read isn't one. */
export function listSavedPrompts(repo: string): { prompts: SavedPrompt[]; problems: string[] } {
  const prompts: SavedPrompt[] = [];
  const problems: string[] = [];
  let files: string[] = [];
  try {
    files = readdirSync(join(repo, savedPromptsDir)).sort();
  } catch (e) {
    if ((e as { code?: string }).code !== "ENOENT") logError("engine", "read_saved_prompts", e);
  }
  for (const file of files) {
    if (!file.endsWith(".md")) continue;
    try {
      const saved = readSavedPrompt(repo, file.slice(0, -".md".length));
      if (saved) prompts.push(saved);
    } catch (e) {
      problems.push(messageOf(e));
    }
  }
  return { prompts, problems };
}

/** A line naming every saved prompt, with when it runs next if it has a time. For a name that isn't one. */
export function savedPromptNames(repo: string): string {
  const names = listSavedPrompts(repo).prompts.map((saved) => {
    const next = nextRunText(saved);
    return next ? `${saved.name} (${next})` : saved.name;
  });
  return names.length ? `Saved prompts: ${names.join(", ")}.` : "No prompts are saved yet.";
}

// Runs

type LastRunRecord = { id: string; startedAt: string };

/** What's on record of the saved prompt's last run. Undefined when it hasn't been run since it was saved. Throws on a file that can't be read. */
export function lastRunRecord(repo: string, name: string): LastRunRecord | undefined {
  if (!NAME.test(name) || !existsSync(lastRunFile(repo, name))) return undefined;
  const record = JSON.parse(readFileSync(lastRunFile(repo, name), "utf8"));
  if (typeof record?.id !== "string" || Number.isNaN(Date.parse(record.startedAt)))
    throw new Error(`${savedPromptsDir}/${name}.last-run.json can't be read as a run.`);
  return record;
}

/** The saved prompt's last run. Undefined when it hasn't been run since it was saved, or its record can't be read. */
export function lastRunOf(repo: string, name: string): SavedPromptRun | undefined {
  try {
    const record = lastRunRecord(repo, name);
    return record && { name, id: record.id };
  } catch (e) {
    logError("engine", "read_last_run", e);
    return undefined;
  }
}

/** Records that a new run starts, in place of the last one. */
export function recordRun(repo: string, name: string): SavedPromptRun {
  const run = { name, id: randomUUID() };
  const record: LastRunRecord = { id: run.id, startedAt: new Date().toISOString() };
  replaceFile(lastRunFile(repo, name), JSON.stringify(record, null, 2) + "\n");
  return run;
}

/** The run that start_helper's or create_task's `savedPrompt` names. Throws when that prompt isn't saved or hasn't been run. */
export function runNamed(repo: string, name: string): SavedPromptRun {
  if (!readSavedPrompt(repo, name))
    throw new Error(
      `No saved prompt is called "${name}". ${savedPromptNames(repo)} If it was deleted, its yes no longer covers new tasks.`,
    );
  const run = lastRunOf(repo, name);
  if (!run)
    throw new Error(
      `The saved prompt "${name}" hasn't been run, so nothing can belong to its run. The user runs it with /run ${name}.`,
    );
  return run;
}

/** Whether the yes that covers this run's tasks still stands: its saved prompt hasn't been deleted since. */
export const isStillSaved = (repo: string, run: SavedPromptRun) =>
  existsSync(promptFile(repo, run.name)) && lastRunOf(repo, run.name)?.id === run.id;

// Changing one

/** The skills' names. Throws on one that isn't a name. */
const skillNames = (raw: unknown) => {
  if (!Array.isArray(raw)) throw new Error("skills must be a list of names. Nothing was saved.");
  return taskSkills(raw.map((name) => ({ name }))).map((s) => s.name);
};

/** The number of merged PRs asked for. Undefined for 0, which takes the trigger off. */
function mergeNumber(raw: unknown): number | undefined {
  if (raw === 0) return undefined;
  if (!isMergeNumber(raw))
    throw new Error(
      "runEveryMergedPrs must be a whole number of 1 or more, or 0 to stop running after merged PRs. Ask the user for the number if they gave none. Nothing was saved.",
    );
  return raw;
}

/** What the orchestrator asked to change. Throws with what to fix. For a prompt that's saved already, whatever is left out stays as it is. */
export function parseSavedPromptChange(repo: string, args: Record<string, unknown>): ProposedChange {
  const action = ACTIONS.find((a) => a === args.action);
  if (!action) throw new Error(`action must be one of: ${ACTIONS.join(", ")}. Nothing was saved.`);
  const name = String(args.name ?? "").trim();
  if (!NAME.test(name))
    throw new Error(
      `"${name}" can't be a saved prompt's name. Use lowercase letters, digits and single dashes, like "weak-tests". Nothing was saved.`,
    );
  const saved = readSavedPrompt(repo, name);
  if (action !== "save") {
    if (!saved) throw new Error(`No saved prompt is called "${name}". ${savedPromptNames(repo)}`);
    if (args.prompt !== undefined || args.skills !== undefined || args.runEveryMergedPrs !== undefined)
      throw new Error(
        `prompt, skills and runEveryMergedPrs go with the save action, not ${action}. Nothing was changed.`,
      );
    if (action !== "delete" && saved.paused === (action === "pause"))
      throw new Error(`The saved prompt "${name}" is ${saved.paused ? "paused" : "not paused"} already.`);
    return { action, name };
  }
  const prompt = args.prompt === undefined ? saved?.prompt : String(args.prompt).replace(/\r\n/g, "\n").trim();
  if (!prompt) throw new Error("prompt can't be empty for a new saved prompt. Nothing was saved.");
  const skills = args.skills === undefined ? (saved?.skills ?? []) : skillNames(args.skills);
  const runEveryMergedPrs =
    args.runEveryMergedPrs === undefined ? saved?.runEveryMergedPrs : mergeNumber(args.runEveryMergedPrs);
  const isSame =
    saved?.prompt === prompt && saved.skills.join() === skills.join() && saved.runEveryMergedPrs === runEveryMergedPrs;
  if (isSame) throw new Error(`The saved prompt "${name}" holds that already, so there's nothing to change.`);
  return { action, name, prompt, skills, ...(runEveryMergedPrs ? { runEveryMergedPrs } : {}) };
}

/** "every merged PR" or "every 20 merged PRs". */
export const everyMergedPrs = (n: number) => (n === 1 ? "every merged PR" : `every ${n} merged PRs`);

/** The text in a code block, so none of its own markdown or "a)" lines read as part of the question. */
function codeBlock(text: string): string {
  const longestRun = Math.max(0, ...(text.match(/`+/g) ?? []).map((run) => run.length));
  const fence = "`".repeat(Math.max(3, longestRun + 1));
  return `${fence}text\n${text}\n${fence}`;
}

const YES: Record<PendingSavedPrompt["action"], string> = {
  save: "Yes, save it",
  pause: "Yes, pause it",
  unpause: "Yes, unpause it",
  delete: "Yes, delete it",
  "set-time": "Yes, set this time",
  "remove-time": "Yes, remove the time",
};
/** What a change does, after "a yes to" and "couldn't". */
const DOES: Record<PendingSavedPrompt["action"], string> = {
  save: "save",
  pause: "pause",
  unpause: "unpause",
  delete: "delete",
  "set-time": "set a time for",
  "remove-time": "remove the time from",
};
const NO = "No, leave things as they are";

/** The plan question for a change. */
export function savedPromptQuestion(repo: string, change: ProposedChange): { text: string; options: string[] } {
  const options = [YES[change.action], NO];
  const { name } = change;
  if (change.action === "set-time" || change.action === "remove-time")
    return { text: timeQuestionText(repo, change), options };
  if (change.action !== "save") {
    const verb = change.action[0]!.toUpperCase() + change.action.slice(1);
    return { text: `${verb} the saved prompt "${name}"?`, options };
  }
  const saved = readSavedPrompt(repo, name);
  const ask = saved ? `Change the saved prompt "${name}" to this?` : `Save this prompt as "${name}"?`;
  const { runEveryMergedPrs } = change;
  const trigger = runEveryMergedPrs
    ? [`Orbit also runs it by itself after ${everyMergedPrs(runEveryMergedPrs)} into the main branch.`]
    : saved?.runEveryMergedPrs
      ? ["It no longer runs by itself after merged PRs."]
      : [];
  const text = [
    `${ask} Each run may create tasks without asking you first.`,
    codeBlock(change.prompt),
    `Skills: ${change.skills.join(", ") || "none"}.${saved?.paused ? " It stays paused." : ""}`,
    ...trigger,
  ].join("\n\n");
  return { text, options };
}

/** The change that waits. Missing or unreadable counts as none. */
export function pendingSavedPrompt(repo: string): PendingSavedPrompt | undefined {
  try {
    return JSON.parse(readFileSync(pendingFile(repo), "utf8")) ?? undefined;
  } catch {
    return undefined;
  }
}
export const savePendingSavedPrompt = (repo: string, pending: PendingSavedPrompt | undefined) =>
  savePending(pendingFile(repo), pending);

/** Makes the change the user said yes to, and returns the line that says so. */
function applyChange(repo: string, change: PendingSavedPrompt): string {
  const { name } = change;
  if (change.action === "set-time" || change.action === "remove-time") return applyTimeChange(repo, change);
  if (change.action === "delete") {
    rmSync(promptFile(repo, name), { force: true });
    // A new prompt with this name hasn't been run, whatever this one did.
    rmSync(lastRunFile(repo, name), { force: true });
    removeMergeCount(repo, name);
    removeTaskPrs(repo, name);
    return `Orbit deleted the saved prompt "${name}".`;
  }
  // Read now, so a field added to the file since the question is kept.
  const saved = readSavedPrompt(repo, name);
  if (change.action === "save") {
    const { prompt, skills, runEveryMergedPrs } = change;
    // A new number starts a new count, and other changes leave the count alone.
    if (!runEveryMergedPrs) removeMergeCount(repo, name);
    else if (runEveryMergedPrs !== saved?.runEveryMergedPrs) restartMergeCount(repo, name);
    writeSavedPrompt(repo, { paused: false, otherFields: {}, ...saved, name, prompt, skills, runEveryMergedPrs });
    const trigger = runEveryMergedPrs
      ? ` Orbit also runs it by itself after ${everyMergedPrs(runEveryMergedPrs)}.`
      : "";
    return `Orbit saved the prompt "${name}". Run it with /run ${name}.${trigger}`;
  }
  if (!saved) return `Orbit changed nothing: the saved prompt "${name}" is gone.`;
  writeSavedPrompt(repo, { ...saved, paused: change.action === "pause" });
  return `Orbit ${change.action}d the saved prompt "${name}".`;
}

/**
 * The plan question `question` was answered, dismissed or closed. A yes makes the change that waits on it. Any other answer,
 * or a change left by an older question, writes nothing. It's cleared either way. Returns the line for the chat and the
 * orchestrator, or undefined when nothing waited on this question.
 */
export function settleSavedPrompt(repo: string, question: string, answer: string): string | undefined {
  const pending = pendingSavedPrompt(repo);
  if (!pending) return undefined;
  savePendingSavedPrompt(repo, undefined);
  if (pending.question !== question) return undefined;
  const isYes = picksFirst(answer) || answer.trim().toLowerCase() === YES[pending.action].toLowerCase();
  if (!isYes)
    return `Orbit changed nothing: the answer wasn't a yes to ${DOES[pending.action]} the saved prompt "${pending.name}".`;
  try {
    return applyChange(repo, pending);
  } catch (e) {
    return `Orbit couldn't ${DOES[pending.action]} the saved prompt "${pending.name}": ${messageOf(e)}`;
  }
}
