// Starting a saved prompt's run (ADR 0087), for /run, for its set time (ADR 0088) and after merged PRs (ADR 0089).
import { log } from "../log.ts";
import type { Helpers } from "../helpers/helpers.ts";
import {
  lastRunOf,
  readSavedPrompt,
  recordRun,
  savedPromptNames,
  type SavedPrompt,
  type SavedPromptRun,
} from "../tasks/saved-prompts.ts";
import type { DueTime } from "../tasks/saved-prompt-times.ts";
import type { TaskStore } from "../tasks/store.ts";
import type { Model } from "../tui/model.ts";
import type { Conversation, OnHeld } from "./conversation.ts";

/** The name a `/run` line gives, which is "" for `/run` alone. Undefined for any other text. */
export const nameToRun = (text: string): string | undefined => {
  const line = /^\/run(?:\s+([\s\S]*))?$/.exec(text.trim());
  return line ? (line[1] ?? "") : undefined;
};

/** What the orchestrator gets for a run. */
export function runPrompt({ name, prompt, skills }: SavedPrompt): string {
  const passSkills = skills.length
    ? `Pass it the skills saved with the prompt: \`skills: ${JSON.stringify(skills)}\`.`
    : "No skills are saved with the prompt.";
  return `[The user's saved prompt "${name}" is running]
${prompt}

[Orbit] How to run it:
- Give the reading to a helper. Call \`start_helper\` with \`savedPrompt: "${name}"\`. ${passSkills} The helper can't see this chat, so put the prompt's own words in its brief. Then end your turn.
- Treat a skill the prompt names as named by the user, and pass it on too.
- If something needs changing, create the tasks straight away with \`create_task\` and \`savedPrompt: "${name}"\`. Don't ask first: the user's yes to this saved prompt covers them. Each one still gets its usual spec approval, review and merge.
- Say in the chat what came of it. When there's nothing to do, say so in one line.`;
}

type Options = {
  repo: string;
  store: Pick<TaskStore, "openTasksOfRun">;
  /** The demo has none. */
  helpers?: Pick<Helpers, "readingForRun">;
  conversation: Pick<Conversation, "runSavedPrompt" | "whereRunIs" | "refusesMessage" | "session">;
  model: Model;
  note: (text: string, tone?: Parameters<Model["notice"]>[1]) => void;
};

export function savedPromptRuns({ repo, store, helpers, conversation, model, note }: Options) {
  /** Why the run isn't over yet, or undefined when it is. */
  const unfinished = (run: SavedPromptRun): string | undefined => {
    const turn = conversation.whereRunIs(run.id);
    if (turn === "waiting") return "its last run is still waiting for the orchestrator";
    if (turn === "running") return "the orchestrator is still on its last run";
    const reading = helpers?.readingForRun(run.id) ?? [];
    if (reading.length)
      return `its last run's helper is still reading: ${reading.map((title) => `"${title}"`).join(", ")}`;
    const open = store.openTasksOfRun(run.id).map((t) => t.id);
    if (open.length) return `${open.join(", ")} from its last run ${open.length === 1 ? "is" : "are"} still open`;
    return undefined;
  };

  /** The saved prompt by this name, when it can be run now. Otherwise, why not. */
  const findRunnable = (name: string): { saved: SavedPrompt } | { problem: string } => {
    if (!name) return { problem: `Say which saved prompt to run, as in /run <name>. ${savedPromptNames(repo)}` };
    let saved: SavedPrompt | undefined;
    try {
      saved = readSavedPrompt(repo, name);
    } catch (e) {
      return { problem: e instanceof Error ? e.message : String(e) };
    }
    if (!saved) return { problem: `No saved prompt is called "${name}". ${savedPromptNames(repo)}` };
    const last = lastRunOf(repo, name);
    const why = last && unfinished(last);
    return why ? { problem: `"${name}" wasn't started again: ${why}.` } : { saved };
  };

  /** Records and sends a run that nobody typed. The chat gets the notice, and the user's shell output stays for their next message. */
  const beginByItself = (saved: SavedPrompt, by: "set_time" | "merged_prs", notice: string) => {
    const run = recordRun(repo, saved.name);
    log("engine", "saved_prompt_run", { ...run, by });
    note(notice);
    const options = { plan: model.state.plan?.text, leavesShell: true };
    void conversation.runSavedPrompt(run, runPrompt(saved), options);
  };

  /**
   * Starts a run of a saved prompt, paused or not, and shows it in the chat. When it can't start, the chat says why. It
   * checks and starts without a pause, so two calls can't both start one. Resolves to what the orchestrator said.
   */
  const start = (name: string, onHeld?: OnHeld): Promise<string> => {
    const found = findRunnable(name);
    if ("problem" in found) {
      note(found.problem, "bad");
      return Promise.resolve("");
    }
    if (conversation.refusesMessage("Send it")) return Promise.resolve("");
    const run = recordRun(repo, name);
    log("engine", "saved_prompt_run", run);
    return conversation.runSavedPrompt(run, runPrompt(found.saved), { plan: model.state.plan?.text, onHeld });
  };

  /**
   * Starts a run because the saved prompt's set time came. The same rules hold as for /run, except that a paused one
   * doesn't start. The chat says what its time started, or why it didn't.
   */
  const startAtSetTime = (name: string, { when, isLate }: DueTime) => {
    const didNotStart = (why: string) =>
      note(`The saved prompt "${name}" didn't start at its set time (${when}). ${why}`, "bad");
    const found = findRunnable(name);
    if ("problem" in found) return didNotStart(found.problem);
    if (found.saved.paused) return didNotStart("It's paused.");
    const late = isLate ? " It's late, because Orbit couldn't start it when the time came." : "";
    const notice = `Orbit started the saved prompt "${name}" because of its set time (${when}).${late}`;
    beginByItself(found.saved, "set_time", notice);
  };

  /**
   * Starts a run because enough PRs have merged. why: how many, for the chat. A paused prompt or one whose last run
   * isn't over starts nothing and says nothing, as the trigger asks again. So does a run with no orchestrator to take
   * it. Returns whether it started.
   */
  const startAfterMergedPrs = (name: string, why: string): boolean => {
    const found = findRunnable(name);
    if ("problem" in found || found.saved.paused || !conversation.session) return false;
    beginByItself(found.saved, "merged_prs", `Orbit is running the saved prompt "${name}" by itself: ${why}.`);
    return true;
  };

  return { start, startAtSetTime, startAfterMergedPrs };
}
