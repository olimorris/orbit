import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { addTaskLine, changeRoadmapItems, replaceTaskItem, syncRoadmap, taskLine } from "../roadmap.ts";
import { listDocs, readDoc, searchDocs } from "../docs.ts";
import { isKind, Knowledge, KINDS } from "../knowledge.ts";
import { log, logError } from "../log.ts";
import { changeMemory } from "../memory.ts";
import { ignoreOrbitFiles } from "../tasks/git.ts";
import { homedir } from "node:os";
import { CONFIG_FILES, proposeChange, savePendingChange } from "../config/change.ts";
import { proposeFiles, savePendingFiles, settlePending } from "../config/outside-write.ts";
import { defaultSettings, TASK_SKILL_ROLES } from "../config/load.ts";
import { HELPER_TOOLS, type Helpers } from "../helpers/helpers.ts";
import type { Engine } from "../tasks/engine.ts";
import { movesText } from "../tasks/moves.ts";
import { taskName } from "../tasks/name.ts";
import { mergedPrsLeft } from "../tasks/saved-prompt-merges.ts";
import {
  everyMergedPrs,
  listSavedPrompts,
  parseSavedPromptChange,
  SAVED_PROMPT_ACTIONS,
  savedPromptQuestion,
  savePendingSavedPrompt,
  settleSavedPrompt,
  type SavedPrompt,
} from "../tasks/saved-prompts.ts";
import { machineTimeText, nextRunText, parseTimeChange, WEEK } from "../tasks/saved-prompt-times.ts";
import { STAGE_TOOLS, type Grant, type Stages } from "../tasks/results/stage-tools.ts";
import type { TaskStore } from "../tasks/store.ts";

/**
 * Orbit's MCP server for the orchestrator, over HTTP on localhost. It speaks JSON-RPC by hand.
 * Every tool answers at once. The server never holds a call open to wait for a task: when a task stops, Orbit
 * wakes the orchestrator with a prompt, so this works the same for any agent.
 */

// 2026-07-28 drops initialize for server/discover, and an agent may speak either.
const VERSIONS = ["2026-07-28", "2025-11-25", "2025-06-18", "2025-03-26"];

type Args = Record<string, unknown>;
type Params = Record<string, any>;
type Prop = {
  type: "string" | "array" | "boolean" | "object" | "integer";
  description: string;
  /** The least an integer may be. */
  minimum?: number;
  enum?: string[];
  items?: Record<string, unknown> /** An object's own. The tool checks them. */;
  properties?: Record<string, Prop>;
  required?: string[];
};
type Tool = {
  name: string;
  description: string;
  properties: Record<string, Prop>;
  required?: string[];
  /** A stage agent's hand-in. A bad call tells the agent what to fix in its result, instead of failing at the protocol. */
  stage?: boolean;
  /** Answers in the caller's turn. */
  run: (args: Args) => Promise<string>;
};

export class RpcError extends Error {
  constructor(
    readonly code: number,
    message: string,
  ) {
    super(message);
  }
}

const text = (t: string, isError = false) => ({
  content: [{ type: "text", text: t }],
  ...(isError ? { isError } : {}),
});

const added = (id: string, path: string, section?: string) =>
  `Added ${id} to ${path}${section ? ` under "${section}"` : ""}.`;

const REPLACEMENTS = "Changes to a file that exists. They apply in order, each to the result of the one before.";
const REPLACEMENT = {
  type: "object",
  required: ["find", "replace"],
  properties: {
    find: { type: "string", description: "Plain text to find. It must be in the file exactly once" },
    replace: { type: "string", description: "Plain text to put there" },
  },
};

const ROADMAP_CHANGE = {
  type: "object",
  required: ["action", "section"],
  properties: {
    action: {
      type: "string",
      enum: ["add", "change", "remove"],
      description:
        "add puts item after the last one in the section, and makes a missing section. change replaces the whole item that contains find. remove removes it.",
    },
    section: { type: "string", description: "The '##' heading the item is under, like 'Chat input'. Never 'Done'" },
    find: {
      type: "string",
      description:
        "For change and remove: plain text from anywhere in the item, nested bullets included. It must be in only one item in the section",
    },
    item: {
      type: "string",
      description:
        "For add and change: the whole item in markdown, starting with '- '. Indent its later lines. A change drops any line you leave out",
    },
  },
};

/** A model for one worker or reviewer, on create_task and propose_model. */
const PICK: Record<string, Prop> = {
  role: { type: "string", enum: ["worker", "reviewer"], description: "Whose model it is" },
  name: {
    type: "string",
    description:
      "Which one, when the task has several: a worker's build stage, like 'build', or a reviewer's name, like 'claude/opus'. Leave out when it has one.",
  },
  agent: { type: "string", description: "The agent that runs the model, like 'claude'" },
  model: {
    type: "string",
    description:
      "The model the user named, as the agent names it, like 'sonnet'. When it isn't one the agent offers, the refusal lists those it does.",
  },
  effort: { type: "string", description: "The effort the user named, like 'high'. Leave out when they named none." },
};
const PICK_NEEDS = ["role", "agent", "model"];
const PICK_ASKED =
  "The question and the yes/no options show in the chat, so don't repeat them. No model changes unless they pick yes, and that worker or reviewer starts no new session until they answer. Orbit tells you what it did in their answer. Call close_question if their words settle it or make it out of date.";

/** Posts a line in the chat. */
type Say = (line: string) => void;

/** What list_saved_prompts says of a saved prompt's merged PRs. Empty when they don't start it. */
function mergesLeftText(repo: string, saved: SavedPrompt): string {
  if (!saved.runEveryMergedPrs) return "";
  const every = `, runs after ${everyMergedPrs(saved.runEveryMergedPrs)}`;
  try {
    const left = mergedPrsLeft(repo, saved);
    if (left) return `${every}: ${left} left until the next run`;
    const waitsFor = saved.paused ? "it's unpaused" : "its last run is over";
    return `${every}: 0 left, so it runs once ${waitsFor}`;
  } catch {
    return `${every}: how many are left can't be read`;
  }
}

function tools(engine: Engine, store: TaskStore, roadmap: string, home: string, say: Say, helpers?: Helpers): Tool[] {
  const writeRoadmap = (markdown: string) => {
    const path = join(store.repo, roadmap);
    mkdirSync(dirname(path), { recursive: true });
    writeFileSync(path, markdown);
  };

  /** Rewrites the roadmap from what it holds now. It reads and writes synchronously, so edits made at once all land. */
  const rewriteRoadmap = <T extends { markdown: string }>(edit: (markdown: string | undefined) => T): T => {
    const path = join(store.repo, roadmap);
    const edited = edit(existsSync(path) ? readFileSync(path, "utf8") : undefined);
    writeRoadmap(edited.markdown);
    return edited;
  };

  /**
   * Rewrites the roadmap for a task that now exists. A failure says the task was created, so the orchestrator doesn't
   * create it again.
   */
  const editRoadmap = (id: string, edit: (markdown: string | undefined) => { markdown: string; section?: string }) => {
    try {
      return added(id, roadmap, rewriteRoadmap(edit).section);
    } catch (e) {
      throw new Error(
        `Created ${id}, but couldn't add its line to ${roadmap}: ${e instanceof Error ? e.message : String(e)}`,
      );
    }
  };

  /** update_roadmap's changes. The tasks are read first, so nothing waits between reading and writing the roadmap. */
  const changeItems = async (changes: unknown) => {
    if (!Array.isArray(changes) || !changes.length)
      throw new Error("changes must be a list of at least one { action, section, find, item }. Nothing was written.");
    const openTasks = (await store.list()).filter((t) => t.status !== "done" && t.status !== "dropped");
    const openTaskIds = openTasks.map((t) => t.id);
    try {
      const { summaries } = rewriteRoadmap((markdown) => changeRoadmapItems(markdown, changes, openTaskIds));
      return `Updated ${roadmap}. ${summaries.join(" ")}`;
    } catch (e) {
      throw new Error(`${e instanceof Error ? e.message : String(e)} ${roadmap} wasn't written.`);
    }
  };

  /** Throws while a plan question is open, since one is open at a time. */
  const noOpenQuestion = () => {
    const open = store.planQuestion();
    if (open)
      throw new Error(
        `There's already an open plan question for the user: "${open.text.split("\n")[0]}". Wait for their answer, or close it with close_question.`,
      );
  };
  /** Asks the user about a change to a saved prompt, which then waits for their answer. */
  const askAboutSavedPrompt = (change: Parameters<typeof savedPromptQuestion>[1]) => {
    const { text, options } = savedPromptQuestion(store.repo, change);
    engine.askPlan(text, options);
    savePendingSavedPrompt(store.repo, { ...change, question: store.planQuestion()!.id });
  };

  return [
    {
      name: "create_task",
      description:
        "Hand a task to Orbit with a short brief. Orbit's spec agent writes the spec, and the user approves it. For a small task (small: true), your brief is the spec instead: write it in the spec template's shape. Orbit's code then runs the task through build, review and a PR. Call it once per task, after the user agrees the plan. Orbit adds the task's line to the roadmap, so don't call update_roadmap for it. It returns at once with the task's ID, and the task runs in the background. To give the task skills, pass skills: each goes to the worker alone, unless you name its roles, and then only those roles get it. Orbit tells you when it stops: done, dropped, blocked or waiting on the user.",
      properties: {
        title: { type: "string", description: "Short task title, like 'Add a --json flag to status'" },
        brief: {
          type: "string",
          description:
            "A short brief for the spec agent: what the task is for, who it's for, the decisions already made and anything it must not do. A few lines, not a spec.",
        },
        owned: {
          type: "array",
          description:
            "Rough paths the worker will edit, relative to the repo root, like 'src/status.ts' or 'docs/'. The spec agent firms these up.",
        },
        after: {
          type: "array",
          description:
            "IDs of tasks this one builds on, like ['T1']. It starts once they're done, from their branches. Leave out for independent tasks, so they run in parallel.",
        },
        summary: { type: "string", description: "One line saying what the task does, for its roadmap line" },
        section: {
          type: "string",
          description: "The roadmap's '##' heading the line goes under, like 'Chat input'. Leave out for 'Tasks'.",
        },
        lifecycle: {
          type: "string",
          description:
            "The name of the lifecycle the task runs, in a repo with named lifecycles. Leave out for the default, and in a repo without them.",
        },
        type: {
          type: "string",
          description:
            "The commit type, from the repo's allowed types, like 'feat' or 'fix'. Leave out to let Orbit guess it from the title.",
        },
        scope: {
          type: "string",
          description:
            "The commit scope, from the repo's allowed scopes if it lists any, like 'tui'. Leave out for none.",
        },
        small: {
          type: "boolean",
          description:
            "True for a small change whose brief can already be the spec. A small task's brief must follow the spec template, with every heading it has and an 'Owned paths' list in backticks, because Orbit uses that brief as the spec and skips the spec agent. If the brief doesn't pass the template and the spec stage's checks, the spec agent drafts the spec from it. Leave out for anything else.",
        },
        reviewSpec: {
          type: "boolean",
          description:
            "True when the user asked to review or see this task's spec before it's built. The spec then waits for them to approve it, whatever the spec stage's advance says. Leave out otherwise: the configured advance applies. False is the same as leaving it out, and never skips an approval.",
        },
        skills: {
          type: "array",
          description:
            "Skills this task's agents get, on top of what the config gives their roles. Without roles, only the worker gets the skill. With roles, only those roles do, so name worker too if it should. On an agent that can't load skills itself, Orbit puts the skill's text in its prompt. A skill is refused, and no task is created, when it isn't in the user's skills folder or the repo's .claude/skills. A plugin's skill (plugin:skill) is refused when its plugin isn't on for each role that gets it, or an agent for the role can't load plugins. Leave out for none.",
          items: {
            type: "object",
            required: ["name"],
            properties: {
              name: {
                type: "string",
                description: "The skill's name, like 'pdf', or 'engineering:debug' for a plugin's",
              },
              roles: {
                type: "array",
                items: { type: "string", enum: TASK_SKILL_ROLES },
                description:
                  "Who gets it: spec, report (research and design), worker or reviewer. Leave out for the worker.",
              },
            },
          },
        },
        savedPrompt: {
          type: "string",
          description:
            "The saved prompt whose run this task belongs to, like 'weak-tests'. Pass it for every task a run of a saved prompt needs, and leave it out otherwise. Refused when that prompt isn't saved or hasn't been run.",
        },
        modelPick: {
          type: "object",
          properties: PICK,
          required: PICK_NEEDS,
          description:
            "A model the user named for this task's worker or one reviewer, such as 'run this with Sonnet'. Orbit creates the task and asks the user to confirm the model in a plan question. Send it only when the user named the model, and never pick one yourself. A pick that can't be made is refused and no task is created, so tell the user why. It's refused while a plan question is open too. For a second worker or reviewer, call propose_model once this one is answered.",
        },
      },
      required: ["title", "brief", "owned", "summary"],
      async run(args) {
        const owned = args.owned as string[];
        if (!owned.length) throw new RpcError(-32602, "owned needs at least one path.");
        const summary = args.summary as string;
        if (!summary.trim()) throw new RpcError(-32602, "summary can't be empty.");
        if (args.modelPick !== undefined) noOpenQuestion();
        const t = await engine.createTask({
          title: args.title as string,
          brief: args.brief as string,
          owned,
          after: args.after as string[] | undefined,
          lifecycle: args.lifecycle as string | undefined,
          type: args.type as string | undefined,
          scope: args.scope as string | undefined,
          small: args.small === true,
          reviewSpec: args.reviewSpec === true,
          skills: args.skills as { name: string; roles?: string[] }[] | undefined,
          modelPick: args.modelPick,
          savedPrompt: args.savedPrompt as string | undefined,
        });
        const line = editRoadmap(t.id, (md) =>
          addTaskLine(md, taskLine(t.id, t.title, summary), args.section as string | undefined),
        );
        return `Created ${t.id}${t.after ? ` after ${t.after.join(", ")}` : ""}. It's at ${t.stage}, ${t.status}. ${line} Orbit tells you when it stops.${args.modelPick === undefined ? "" : ` It also asked the user to confirm the model. ${PICK_ASKED}`}`;
      },
    },
    {
      name: "start_helper",
      description:
        "Start a helper: a read-only agent that works in the background, for longer reading that changes no code, like an audit, research or finding a bug's cause. It can't see this chat. It returns at once, and Orbit wakes you with a summary and the path of the full findings.",
      properties: {
        title: { type: "string", description: "A few words, like 'Architecture review'" },
        brief: { type: "string", description: "What to find out, what for, where to look and what's already known" },
        skills: { type: "array", description: "Names of skills it should use, like ['pdf']. Leave out for none." },
        savedPrompt: {
          type: "string",
          description:
            "The saved prompt whose run this helper belongs to, like 'weak-tests'. Pass it for every helper a run of a saved prompt needs, and leave it out otherwise. Refused when that prompt isn't saved or hasn't been run.",
        },
      },
      required: ["title", "brief"],
      async run(args) {
        if (!helpers) throw new Error("This Orbit can't start helpers.");
        return helpers.start(args as { title: string; brief: string; skills?: string[]; savedPrompt?: string });
      },
    },
    {
      name: "stop_helper",
      description:
        "Stop one running helper, when the user asks or its work is no longer needed. The other helpers carry on. It hands in nothing more, and Orbit doesn't wake you about it.",
      properties: { id: { type: "string", description: "The helper's ID, from start_helper's result" } },
      required: ["id"],
      async run(args) {
        if (!helpers) throw new Error("This Orbit can't stop helpers.");
        return helpers.stop(args.id as string);
      },
    },
    {
      name: "send_back",
      description:
        "Send a stopped task back to its worker with a note, such as after the user replied about it or reviewers disagreed. Works on a task that's blocked or waiting on the user, past its spec, merge included. The worker gets the note, in its own session when it still has one, and the task goes through review again, up to the review cap. Returns at once, and Orbit tells you when the task next stops.",
      properties: {
        id: { type: "string", description: "The task's ID, like 'T3'" },
        note: {
          type: "string",
          description: "What the worker should change, in plain words. Include the user's own words when they replied.",
        },
      },
      required: ["id", "note"],
      async run(args) {
        const t = await engine.sendBack(args.id as string, args.note as string);
        return `Sent ${t.id} back. Orbit tells you when it stops.`;
      },
    },
    {
      name: "approve_spec",
      description:
        "Approve a spec draft you were sent to read first, when the spec stage is set to delegate and the spec is routine. It moves on exactly as the user's approval does: the task queues for a worker. The reason goes in the task's log. Refused when you don't hold the draft, when the user asked to review the spec or has written in the task's thread, or when an owned path is one the merge policy protects. If you call neither this nor revise_spec, Orbit approves the spec when your turn ends, so send a spec that isn't routine back with revise_spec.",
      properties: {
        id: { type: "string", description: "The task's ID, like 'T3'" },
        reason: { type: "string", description: "Why the spec is routine and fine to approve, in a short sentence" },
      },
      required: ["id", "reason"],
      async run(args) {
        const t = await engine.approveSpec(args.id as string, args.reason as string);
        return `Approved ${t.id}'s spec. It queues for a worker, and Orbit tells you when it stops.`;
      },
    },
    {
      name: "revise_spec",
      description:
        "Send a spec draft you were sent to read first back to its spec agent with a note, when the spec stage is set to delegate. The spec agent revises it, and the new draft comes back to you. The note goes to the spec agent as yours, not the user's. Refused when you don't hold the draft, or when the user asked to review the spec or has written in the task's thread.",
      properties: {
        id: { type: "string", description: "The task's ID, like 'T3'" },
        note: { type: "string", description: "What the spec agent should change, in plain words" },
        reason: { type: "string", description: "Why the draft needs it, in a short sentence" },
      },
      required: ["id", "note", "reason"],
      async run(args) {
        const t = await engine.reviseSpec(args.id as string, args.note as string, args.reason as string);
        return `Sent ${t.id}'s spec back to the spec agent. The revised draft comes to you.`;
      },
    },
    {
      name: "review_spec",
      description:
        "Make one task's spec wait for the user, when they ask to review or see it before it's built. It works on a task still at spec, even while the spec agent is drafting. The user approves that spec, whatever the spec stage's advance says, and every other task keeps the configured advance. A draft you hold goes to the user at once, and approve_spec and revise_spec are then refused. It can't be undone. Refused when the task is past spec, done or dropped. For a new task, pass reviewSpec on create_task instead.",
      properties: { id: { type: "string", description: "The task's ID, like 'T3'" } },
      required: ["id"],
      async run(args) {
        const t = await engine.reviewSpec(args.id as string);
        return t.status === "needs-you"
          ? `${t.id}'s spec is waiting for the user to approve it in its thread.`
          : `${t.id}'s spec will wait for the user to approve it in its thread.`;
      },
    },
    {
      name: "add_owned_paths",
      description:
        "Add paths to the owned paths of a blocked task or one waiting on the user, past its spec when it's waiting, such as when its worker needs a file outside them. The reason goes in the task's thread. The task keeps its status, so call send_back next.",
      properties: {
        id: { type: "string", description: "The task's ID, like 'T3'" },
        paths: {
          type: "array",
          description: "Paths or globs to add, relative to the repo root, like 'src/status.ts' or 'docs/'",
        },
        reason: { type: "string", description: "Why the task needs them, in a short sentence the user will see" },
      },
      required: ["id", "paths", "reason"],
      async run(args) {
        const t = await engine.addOwnedPaths(args.id as string, args.paths as string[], args.reason as string);
        return `${t.id} now owns: ${t.owned.join(", ")}. It keeps its status: send_back it next so its worker carries on.`;
      },
    },
    {
      name: "overrule",
      description:
        "When reviewers disagree and you judge a reviewer wrong, overrule it with a written reason. Works on a task waiting at review because reviewers still want changes. The reason goes in the task's thread. Once no reviewer wanting changes is left, Orbit opens the PR and holds it for the user, whatever the merge policy says. Returns at once, and Orbit tells you when the task next stops.",
      properties: {
        task: { type: "string", description: "The task's ID, like 'T3'" },
        reviewer: {
          type: "string",
          description: "The reviewer to overrule, as named in the findings, like 'claude-opus'",
        },
        reason: { type: "string", description: "Why the reviewer is wrong, in plain words. The user reads it." },
      },
      required: ["task", "reviewer", "reason"],
      async run(args) {
        const t = await engine.overrule(args.task as string, args.reviewer as string, args.reason as string);
        return `Overruled ${args.reviewer} on ${t.id}. Its PR opens and waits for the user. Orbit tells you when it stops.`;
      },
    },
    {
      name: "waive",
      description:
        "When you decide a task can skip one of its spec's acceptance criteria, record it with your reason. It goes in the task's spec and thread, reviewers don't ask for that work, and a held PR lists it. Works on any task past its spec that isn't done or dropped. It doesn't change the task's status, so follow it with send_back, overrule or nothing.",
      properties: {
        id: { type: "string", description: "The task's ID, like 'T3'" },
        criterion: {
          type: "string",
          description: "The acceptance criterion being skipped, with its number and enough of its words to know it",
        },
        reason: { type: "string", description: "Why the task can skip it, in a short sentence the user will see" },
      },
      required: ["id", "criterion", "reason"],
      async run(args) {
        const t = await engine.waive(args.id as string, args.criterion as string, args.reason as string);
        return `Recorded the waiver on ${t.id}. It's still at ${t.stage}, ${t.status}.`;
      },
    },
    {
      name: "ask_user",
      description:
        "Put a question to the user. With no id it's a plan question, about no task: Orbit shows the question, options and recommendation in the chat, and it stays open until the user picks an option, writes their own answer, or sends a message that names an option. Any other message of theirs reaches you as usual and leaves it open. Keep a plan question to a line or two: what's being decided and your recommendation. Background, terms and reasoning go in your reply, which the user reads first: the question stays last in the chat, under it. Don't repeat the question, options or recommendation in the reply. One plan question is open at a time, and the answer comes to you as a turn that quotes it. The user can also dismiss it unanswered, which is neither a yes nor a no: nothing waiting on it is written, and you hear of it in your next turn's updates. Don't ask it again unless they bring it up. Call close_question when the user's words settle it or make it out of date. With an id it's a question about that task, put in the task's thread. That works on any stopped task outside spec: blocked, needs-you, done or dropped. Send one question with at least two options, and your recommendation in the question. The question, options and recommendation go only in the thread: in the chat, say only one line pointing to it, like \"T3 needs an answer in its thread\". The user answers in the thread with a written reply, like \"b\" or \"b, but keep the old flag\", and it comes to you as a thread reply. A task holds one open question at a time: a second ask_user is refused until it's answered or you make another move on the task.",
      properties: {
        id: {
          type: "string",
          description: "The task's ID, like 'T3'. Leave it out for a plan question, about no task",
        },
        question: {
          type: "string",
          description:
            "What you need decided, with your recommendation. A plan question is a line or two, and its background, terms and reasoning go in your reply, which the user reads first. A question about a task is a few plain lines",
        },
        options: {
          type: "array",
          items: { type: "string" },
          description: "The choices, at least two. Orbit letters them a), b), c), so leave the letters off",
        },
      },
      required: ["question", "options"],
      async run(args) {
        const options = Array.isArray(args.options) ? args.options.map(String) : [];
        if (args.id === undefined) {
          engine.askPlan(args.question as string, options);
          return "Asked the user. The question, options and recommendation show in the chat, so don't repeat them in your reply. A plan question is a line or two: what's being decided and your recommendation. Background, terms and reasoning go in your reply, which the user reads first, because the question stays last in the chat. It stays open until they answer it. Call close_question if their words settle it or make it out of date.";
        }
        const t = await engine.askUser(args.id as string, args.question as string, options);
        return `Asked the user in ${t.id}'s thread. In the chat, say only that ${t.id} needs an answer there.`;
      },
    },
    {
      name: "update_config",
      description: `Change one of Orbit's config files after the user says yes. For a file that exists, prefer replacements, so you send only what changes. Send content, the whole new file, for a new one. Send one of the two, not both. Orbit checks it the way it loads config: a file that doesn't parse, or one that names an unknown agent or breaks the lifecycle, autonomy or budget rules, is refused and the result says why. A good change opens a plan question in the chat with the diff and yes/no options, and returns at once. Orbit writes the file only if the user picks yes, and tells you in the answer turn whether it takes effect now or Orbit will reload by itself to apply it. That reload is automatic, so never tell the user to type /reload. Use it when the user asks for a config change, instead of handing over a snippet. It can write only ${CONFIG_FILES.join(", ")}. Read the file first, change only what was asked and keep the rest. The question stays open until the user answers it: a message that names no option leaves it and the change waiting. Call close_question to give the change up. One plan question is open at a time.`,
      properties: {
        file: { type: "string", enum: [...CONFIG_FILES], description: "The file to change" },
        content: { type: "string", description: "The whole new content of the file, for a new one" },
        replacements: { type: "array", description: REPLACEMENTS, items: REPLACEMENT },
      },
      required: ["file"],
      async run(args) {
        noOpenQuestion();
        const change = await proposeChange(
          store.repo,
          args.file,
          { content: args.content, replacements: args.replacements },
          home,
        );
        engine.askPlan(change.text, change.options);
        const q = store.planQuestion();
        savePendingChange(store.repo, { file: change.file, content: change.content, question: q!.id });
        return `Asked the user to confirm the change to ${change.file}. The diff and the yes/no options show in the chat, so don't repeat them. Nothing is written unless they pick yes. It stays open until they answer it, and Orbit tells you what it did in their answer. Call close_question if their words settle it or make it out of date.`;
      },
    },
    {
      name: "propose_model",
      description:
        "Propose another agent, model or effort for one worker or reviewer of an open task, after the user names it in the chat, such as 'review T12 with Opus'. It's for that task only, and no config file changes. Call it only when the user names the model. Never pick one yourself. Orbit checks that the agent can take the role and offers the model and effort, and that the worker or reviewer has work left. A refusal says why, so tell the user. A good pick opens a plan question in the chat with yes and no, and returns at once. Orbit's code changes the model only if the user picks yes. For a task you're about to create, pass modelPick on create_task instead. To change the model for every task, use update_config. One plan question is open at a time, so propose a second pick once the first is answered.",
      properties: { id: { type: "string", description: "The task's ID, like 'T3'" }, ...PICK },
      required: ["id", ...PICK_NEEDS],
      async run({ id, ...pick }) {
        noOpenQuestion();
        await engine.proposeModel(id as string, pick);
        return `Asked the user to confirm the model for ${id}. ${PICK_ASKED}`;
      },
    },
    {
      name: "list_saved_prompts",
      description:
        "List the prompts the user has saved to run again with /run <name>: each one's name, skills, whether it's paused, how many more PRs must merge before Orbit runs it by itself if it has that trigger, when it runs next if it has a time, and its text. It ends with this machine's time now.",
      properties: {},
      async run() {
        const { prompts, problems } = listSavedPrompts(store.repo);
        const entries = prompts.map((p) => {
          const skills = p.skills.join(", ") || "none";
          const next = nextRunText(p);
          const nextLine = next ? `  (${next})\n` : "";
          return `${p.name}: ${p.paused ? "paused" : "not paused"}, skills: ${skills}${mergesLeftText(store.repo, p)}\n${nextLine}${p.prompt.replace(/^/gm, "  ")}`;
        });
        if (!entries.length && !problems.length) return "No prompts are saved yet.";
        return [...entries, ...problems, machineTimeText()].join("\n\n");
      },
    },
    {
      name: "propose_saved_prompt",
      description:
        "Save, change, pause, unpause or delete a saved prompt, when the user asks: one they want to run again and again with /run <name>. Write the prompt close to the user's own words, and pass the skills they name. It opens a plan question in the chat with the name, the full prompt, the skills and any number of merged PRs, and returns at once. Orbit's code makes the change only if the user picks yes, at every autonomy level, and tells you in the answer turn what it did. To change one, read it with list_saved_prompts first, and send only what changes. Pausing stops its set time and merged PRs from starting it, and doesn't stop /run.",
      properties: {
        action: {
          type: "string",
          enum: SAVED_PROMPT_ACTIONS,
          description: "save adds a new one or changes the one with that name",
        },
        name: {
          type: "string",
          description:
            "Its name, which the user types after /run: lowercase letters, digits and dashes, like 'weak-tests'",
        },
        prompt: {
          type: "string",
          description: "For save: the whole prompt. Leave out to keep the text of one that's saved",
        },
        skills: {
          type: "array",
          description:
            "For save: every skill its runs need, like ['worthwhile-tests']. Leave out to keep those of one that's saved. [] means none",
        },
        runEveryMergedPrs: {
          type: "integer",
          minimum: 0,
          description:
            "For save: Orbit also runs it by itself each time this many PRs have merged into the main branch, like 20. Pass it only when the user asks for that, with the number they gave. 0 takes it off. Leave out to keep what one that's saved has",
        },
      },
      required: ["action", "name"],
      async run(args) {
        noOpenQuestion();
        const change = parseSavedPromptChange(store.repo, args);
        if (change.action === "save") helpers?.loadableSkills(change.skills, "Nothing was saved.");
        // The files it writes stay out of git in a repo that never ran orbit init.
        await ignoreOrbitFiles(store.repo);
        askAboutSavedPrompt(change);
        return `Asked the user to confirm. The saved prompt "${change.name}" and the yes/no options show in the chat, so don't repeat them. Nothing changes unless they pick yes. It stays open until they answer it, and Orbit tells you what it did in their answer. Call close_question if their words settle it or make it out of date.`;
      },
    },
    {
      name: "propose_saved_prompt_time",
      description:
        "Set, change or remove the time a saved prompt runs by itself, when the user asks. It runs once, with date and time, or every week on one or more days, with days and time. Nothing else works, such as monthly or every 2 hours. Times are this machine's local time: list_saved_prompts says what it is now. A prompt has one time at most, so setting one replaces the last. The prompt has to be saved already. It opens a plan question in the chat with the prompt's name and the time in words, and returns at once. Orbit's code makes the change only if the user picks yes, at every autonomy level, and tells you in the answer turn what it did. Orbit's code then starts each run, so never keep time yourself.",
      properties: {
        name: { type: "string", description: "The saved prompt's name, like 'weak-tests'" },
        time: { type: "string", description: "The time of day on a 24-hour clock, like '09:00' or '14:30'" },
        date: { type: "string", description: "To run once: the date, like '2027-01-31'. Leave out days" },
        days: {
          type: "array",
          items: { type: "string", enum: WEEK },
          description: "To repeat every week: the days, like ['monday', 'friday']. All seven for daily. Leave out date",
        },
        remove: { type: "boolean", description: "true removes the prompt's time. Send only name with it" },
      },
      required: ["name"],
      async run(args) {
        noOpenQuestion();
        const change = parseTimeChange(store.repo, args);
        askAboutSavedPrompt(change);
        return `Asked the user to confirm. The time and the yes/no options show in the chat, so don't repeat them. ${machineTimeText()} If the question has the wrong time, call close_question and propose it again. Nothing changes unless they pick yes, and Orbit tells you what it did in their answer.`;
      },
    },
    {
      name: "write_files",
      description:
        "Create or edit files outside this repo after the user says yes, such as a demo in their demos folder and a line in their dotfiles. Send every file of the change in one call. For a file that exists, prefer replacements, so you send only what changes. Send content, the whole new file, for a new one. Each file takes one of the two, not both. Orbit opens one plan question in the chat with each file's full path, its diff and yes/no options, and returns at once. Orbit's code writes them all only if the user picks yes, and tells you in the answer turn which files it wrote. There's no task, branch, PR or review. It writes only inside the folders the user lists in orchestrator.editableFolders in ~/.config/orbit/config.json. With none listed it writes nothing: offer to add the folder with update_config. It never writes in this repo (create a task), Orbit's own config or memory (update_config, update_memory) or a .git folder. One refused file refuses them all, and the result says why. It can't delete a file or run a command. Read a file before you edit it, change only what was asked and keep the rest. If a file changes before the user answers, Orbit writes nothing and you propose again. The question stays open until the user answers it. Call close_question to give it up. One plan question is open at a time.",
      properties: {
        files: {
          type: "array",
          description: "Every file to write",
          items: {
            type: "object",
            required: ["path"],
            properties: {
              path: { type: "string", description: "The file, absolute or starting with ~/" },
              content: { type: "string", description: "The whole new content of the file, for a new one" },
              replacements: { type: "array", description: REPLACEMENTS, items: REPLACEMENT },
            },
          },
        },
      },
      required: ["files"],
      async run(args) {
        noOpenQuestion();
        const { files, text: question, options } = proposeFiles(store.repo, args.files, home);
        engine.askPlan(question, options);
        savePendingFiles(store.repo, { files, question: store.planQuestion()!.id });
        return `Asked the user to confirm ${files.length === 1 ? "1 file" : `${files.length} files`}: ${files.map((f) => f.real).join(", ")}. The diffs and the yes/no options show in the chat, so don't repeat them. Nothing is written unless they pick yes. It stays open until they answer it, and Orbit tells you what it did in their answer. Call close_question if their words settle it or make it out of date.`;
      },
    },
    {
      name: "close_question",
      description:
        "Close your open plan question when the user's words settle it or make it out of date, without them picking an option. Then you can move on or ask a new one. It never writes a file or changes a model: a config change, files, a model or a change to a saved prompt waiting on the question is cleared.",
      properties: { reason: { type: "string", description: "Why, in a short sentence the user will see" } },
      required: ["reason"],
      async run(args) {
        const q = engine.closePlan(String(args.reason ?? ""));
        // An empty answer is never a yes, so this only clears what was waiting.
        const changed =
          settlePending(store.repo, q.id, "", home)?.text ??
          settleSavedPrompt(store.repo, q.id, "") ??
          (await engine.settlePick(q.id, ""));
        return `Closed the plan question.${changed ? ` ${changed}` : ""}`;
      },
    },
    {
      name: "update_memory",
      description: `Save, delete or change a lasting preference about how the user works, such as 'always put #wk:personal at the very bottom of my Bear notes'. ${READ_SKILL} Call it when the user states one in the chat, and when they ask you to forget, change or move one. add saves a preference, remove deletes one, and both together change one. level is project (this repo alone, in .orbit/memory.md) or global (every repo, in ~/.config/orbit/memory.md). To remove or change one, send the level it's saved at. To move one, add it at the new level, then remove it from the old one. Config changes go through update_config. It asks no question: the chat shows the user a line with what changed.`,
      properties: {
        add: { type: "string", description: "The preference to save, in one line, close to the user's own words" },
        remove: {
          type: "string",
          description:
            "The saved preference to delete or replace, exactly as it reads in your memory, without the '- '",
        },
        level: {
          type: "string",
          enum: ["project", "global"],
          description: "project (the default) is this repo alone, global is every repo",
        },
      },
      async run(args) {
        const level = args.level as string | undefined;
        // A repo set up before project memory may lack its exclude line, so it's made sure of before the file is.
        if (level !== "global") await ignoreOrbitFiles(store.repo);
        const { line, result } = changeMemory(
          { add: args.add as string | undefined, remove: args.remove as string | undefined, level },
          store.repo,
          home,
        );
        if (line) say(line);
        return result;
      },
    },
    {
      name: "prioritise",
      description:
        "Put a task first in line. Once it's queued, it starts before other ready tasks, as soon as the tasks it builds on are done, a worker is free and no running task owns the same paths. Tasks behind it don't take its paths first. If it shares paths with a running task, ready tasks that share none start before it. With workers.startOverlappingTasks on, the default, it then takes the next free worker before any other task that shares paths. With it off, it waits for its paths. The latest call goes first. It survives a restart.",
      properties: { id: { type: "string", description: "The task's ID, like 'T3'" } },
      required: ["id"],
      async run(args) {
        const t = await engine.prioritise(args.id as string);
        return `${t.id} is first in line. It's at ${t.stage}, ${t.status}${t.note ? " - " + t.note : ""}.`;
      },
    },
    {
      name: "drop_task",
      description:
        "Stop a task for good, such as when the user says so in a reply. Orbit closes the task's open PR and deletes its remote branch. Its local branch stays.",
      properties: {
        id: { type: "string", description: "The task's ID, like 'T3'" },
        reason: { type: "string", description: "Why, in a short sentence the user will see" },
      },
      required: ["id", "reason"],
      async run(args) {
        const t = await engine.dropTask(args.id as string, args.reason as string);
        return `Dropped ${t.id}.`;
      },
    },
    {
      name: "recreate_task",
      description:
        "Give a task a fresh start: drop it as drop_task does, and create a copy with the same brief, owned paths and skills, any spec review the user asked for and the saved prompt's run it belongs to. Its title and after are copied too, unless you give new ones. The copy goes through the spec stage and builds from main or its after branches, never the old branch. If the old task had a branch, the copy's brief names it, so its worker can read it with git. Tasks waiting on the old task will wait on the copy. Use it instead of drop_task then create_task. Orbit gives the copy the old task's roadmap line, or adds one, so don't call update_roadmap for it.",
      properties: {
        id: { type: "string", description: "The task's ID, like 'T3'" },
        reason: { type: "string", description: "Why it needs a fresh start, in a short sentence" },
        title: { type: "string", description: "A new title for the copy. Leave out to keep the old one." },
        after: {
          type: "array",
          description:
            "IDs of tasks the copy builds on, like ['T1']. It starts once they're done, from their branches. It replaces the old list, and [] means none. Leave out to keep the old one.",
        },
        summary: {
          type: "string",
          description:
            "One line saying what the copy does, for its roadmap line. Leave out to keep the old line's text.",
        },
        section: {
          type: "string",
          description:
            "The roadmap's '##' heading for the copy's line, used only when the old task has no line in the plan",
        },
        lifecycle: {
          type: "string",
          description:
            "The name of the lifecycle the copy runs, in a repo with named lifecycles. Leave out to keep the old task's.",
        },
        type: {
          type: "string",
          description: "The copy's commit type, from the repo's allowed types. Leave out to keep the old task's.",
        },
        scope: {
          type: "string",
          description:
            "The copy's commit scope, from the repo's allowed scopes if it lists any. Leave out to keep the old task's.",
        },
      },
      required: ["id", "reason"],
      async run(args) {
        // Dropping the old task moves its item to Done, so note where it was first.
        const path = join(store.repo, roadmap);
        const before = existsSync(path) ? readFileSync(path, "utf8") : undefined;
        const { old, copy, waiting } = await engine.recreateTask(args.id as string, args.reason as string, {
          title: args.title as string | undefined,
          after: args.after as string[] | undefined,
          lifecycle: args.lifecycle as string | undefined,
          type: args.type as string | undefined,
          scope: args.scope as string | undefined,
        });
        const dropped = await store.load(old.id);
        const summary = args.summary as string | undefined;
        const line = editRoadmap(copy.id, (md) => {
          const next =
            (md === undefined
              ? undefined
              : replaceTaskItem(
                  md,
                  old.id,
                  { id: copy.id, title: copy.title, retitled: copy.title !== old.title, summary },
                  before,
                )) ?? addTaskLine(md, taskLine(copy.id, copy.title, summary), args.section as string | undefined);
          return { ...next, markdown: syncRoadmap(next.markdown, dropped ? [dropped] : []) };
        });
        return (
          `Recreated ${old.id} as ${copy.id}.` +
          (waiting.length ? ` ${waiting.join(", ")} now wait${waiting.length === 1 ? "s" : ""} on ${copy.id}.` : "") +
          ` ${line} Orbit tells you when it stops.`
        );
      },
    },
    {
      name: "update_roadmap",
      description: `Write the roadmap to ${roadmap} in the repo: the features, split into tasks with their dependencies and the paths each owns. Send changes for small edits, such as a review's leftovers or an issue you found: a list of items to add, change or remove, where every other line stays as it is. Send markdown, the whole roadmap, only for a new plan or to restructure it: it replaces the whole file. Send one of the two, not both. Changes apply in order, each to the result of the one before, and one refused change refuses them all. Orbit keeps task status: it moves done and dropped tasks to "## Done" with their PR, so don't move tasks to Done. create_task and recreate_task add each new task's line themselves, so call this only to change the plan, after the user agrees. In markdown, send "## Done" as Orbit left it. Changes can't touch it. Keep the ID at the start of each task's item, and never remove an open task's item. It's the only way you change the roadmap.`,
      properties: {
        markdown: {
          type: "string",
          description: "The whole roadmap, in markdown, for a new plan or to restructure it",
        },
        changes: { type: "array", description: "Single items to add, change or remove", items: ROADMAP_CHANGE },
      },
      async run(args) {
        const hasMarkdown = args.markdown !== undefined;
        const hasChanges = args.changes !== undefined && args.changes !== null;
        if (hasMarkdown && hasChanges) throw new Error("Send markdown or changes, not both. Nothing was written.");
        if (!hasMarkdown && !hasChanges) throw new Error("Send markdown or changes. Nothing was written.");
        if (hasChanges) return changeItems(args.changes);

        const markdown = (args.markdown as string).trim();
        if (!markdown) throw new RpcError(-32602, "markdown can't be empty.");
        const finished = (await store.list()).filter((t) => t.status === "done" || t.status === "dropped");
        writeRoadmap(syncRoadmap(markdown, finished));
        return `Wrote ${roadmap} (${markdown.split("\n").length} lines).`;
      },
    },
    {
      name: "list_tasks",
      description:
        "List open tasks with their stage, status, dependencies, branch, PR, any note on why they're waiting, the moves they allow now and their send-backs left. Done and dropped tasks are left out, and a last line says how many. Pass all: true to list every task.",
      properties: { all: { type: "boolean", description: "True to include done and dropped tasks" } },
      async run(args) {
        const every = await store.list();
        if (!every.length) return "No tasks yet.";
        const over = (t: (typeof every)[number]) => t.status === "done" || t.status === "dropped";
        const tasks = args.all === true ? every : every.filter((t) => !over(t));
        const left = every.length - tasks.length;
        const lines = tasks.length
          ? tasks.map(
              (t) =>
                `${taskName(t)} ${t.title}: ${t.stage}, ${t.status}${t.lifecycleName ? ", lifecycle " + t.lifecycleName : ""}${t.priority && !over(t) ? ", first in line" : ""}${t.after ? ", after " + t.after.join(", ") : ""}${t.pr ? ", PR " + t.pr : ""}${t.note ? " - " + t.note : ""}${over(t) ? "" : movesText(t)}`,
            )
          : ["No open tasks."];
        if (left)
          lines.push(
            `Left out ${left} done or dropped ${left === 1 ? "task" : "tasks"}. Call list_tasks with all: true to see ${left === 1 ? "it" : "them"}.`,
          );
        return lines.join("\n");
      },
    },
  ];
}

/**
 * The skill that says where to save something (ADR 0044). knowledge_read returns it by this name, on every route. A
 * note's name starts with its kind, so none can clash.
 */
const SKILL = "saving-knowledge";
const READ_SKILL = `Before you first save in a session, read ${SKILL} with knowledge_read: it says what goes where.`;

/** The skill's body without its frontmatter, read from Orbit's install and never from the user's repo. */
async function readSkill(): Promise<string> {
  const text = await Bun.file(new URL(`../../prompts/skills/${SKILL}/SKILL.md`, import.meta.url)).text();
  return text.replace(/^---\n[\s\S]*?\n---\n+/, "");
}

/** What every agent gets: read and search what's known about the repo, and add to it. */
function knowledgeTools(repo: string): Tool[] {
  const knowledge = new Knowledge(repo);
  const kinds = KINDS.join(", ");
  return [
    {
      name: "knowledge_search",
      description:
        "Search what's known about this repo: research notes, findings, decisions and flaky tests from earlier tasks. Every word of the query must appear. Check it before you read a lot of code, since someone may already have written it down. Returns note names with a matching line; read one with knowledge_read.",
      properties: {
        query: { type: "string", description: "Words to look for, like 'auth middleware' or 'flaky'" },
        kind: { type: "string", description: `Only this kind: ${kinds}` },
      },
      required: ["query"],
      async run(args) {
        const kind = args.kind === undefined ? undefined : args.kind;
        if (kind !== undefined && !isKind(kind)) throw new RpcError(-32602, `kind must be one of: ${kinds}`);
        const hits = await knowledge.search(args.query as string, kind);
        return hits.length
          ? hits.map((h) => `${h.name} (${h.kind}): ${h.title} - ${h.snippet}`).join("\n")
          : "Nothing found.";
      },
    },
    {
      name: "knowledge_read",
      description:
        "Read one note from the repo's knowledge by its name, as knowledge_search returns it. Call it with no name to list every note.",
      properties: {
        name: {
          type: "string",
          description: "The note's name, like 'research-add-a-json-flag.md'. Leave empty to list all.",
        },
      },
      async run(args) {
        if (!args.name) {
          const all = await knowledge.list();
          return all.length ? all.map((e) => `${e.name} (${e.kind}): ${e.title}`).join("\n") : "No notes yet.";
        }
        if (args.name === SKILL) return readSkill();
        return (
          (await knowledge.read(args.name as string)) ??
          `There's no note ${args.name}. Call knowledge_search or knowledge_read with no name to see what exists.`
        );
      },
    },
    {
      name: "knowledge_add",
      description: `Save a note about this repo for the next agent. ${READ_SKILL} Kinds: ${kinds}.`,
      properties: {
        kind: { type: "string", description: kinds },
        title: { type: "string", description: "A short title, like 'Tests need the dev server running'" },
        body: { type: "string", description: "The note, in markdown" },
        task: { type: "string", description: "Your task's ID, like 'T3', if you have one" },
      },
      required: ["kind", "title", "body"],
      async run(args) {
        if (!isKind(args.kind)) throw new RpcError(-32602, `kind must be one of: ${kinds}`);
        if (!(args.title as string).trim() || !(args.body as string).trim())
          throw new RpcError(-32602, "title and body can't be empty");
        const name = await knowledge.add({
          kind: args.kind,
          title: args.title as string,
          body: args.body as string,
          by: args.task as string | undefined,
        });
        return `Saved as ${name}.`;
      },
    },
  ];
}

/** The orchestrator's: search and read the docs that ship with this Orbit. */
function docsTools(): Tool[] {
  return [
    {
      name: "docs_search",
      description:
        "Search Orbit's own docs (README and the guides) for how to use or configure Orbit. Finds the docs that have every word of the query, or, when none does, the ones that have the most of them. Returns doc names with a matching line; read one with docs_read.",
      properties: {
        query: { type: "string", description: "Words to look for, like 'merge checks' or 'review stage'" },
      },
      required: ["query"],
      async run(args) {
        const hits = await searchDocs(args.query as string);
        return hits.length ? hits.map((h) => `${h.name}: ${h.snippet}`).join("\n") : "Nothing found.";
      },
    },
    {
      name: "docs_read",
      description:
        "Read one of Orbit's docs by its name, as docs_search returns it. Call it with no name to list every doc.",
      properties: {
        name: { type: "string", description: "The doc's name, like 'docs/guide/merging.md'. Leave empty to list all." },
      },
      async run(args) {
        if (!args.name) return (await listDocs()).join("\n");
        return (
          (await readDoc(args.name as string)) ??
          `There's no doc ${args.name}. Call docs_search or docs_read with no name to see what exists.`
        );
      },
    },
  ];
}

/** What a stage session sees: its own submit tool, report_blocked, report_progress, a worker's run_checks and the knowledge tools. */
function stageTools(grant: Grant): Tool[] {
  return grant.tools.map((name) => {
    const def = STAGE_TOOLS[name as keyof typeof STAGE_TOOLS];
    return {
      name,
      description: def.description,
      properties: def.properties,
      required: def.required,
      stage: true,
      async run(args: Args) {
        const r = grant.submit(name, args);
        if (!r.ok) throw new Error(r.error);
        return r.text;
      },
    };
  });
}

/** What a helper's session sees: submit_findings, report_blocked and the knowledge tools. */
function helperTools(helper: NonNullable<ReturnType<Helpers["find"]>>): Tool[] {
  return Object.entries(HELPER_TOOLS).map(([name, def]) => ({
    name,
    ...def,
    stage: true,
    run: async (args: Args) => helper.call(name, args),
  }));
}

function checkArgs(tool: Tool, args: unknown): Args {
  if (typeof args !== "object" || args === null || Array.isArray(args))
    throw new RpcError(-32602, "arguments must be an object");
  const a = args as Args;
  for (const key of tool.required ?? [])
    if (a[key] === undefined) throw new RpcError(-32602, `missing argument: ${key}`);
  for (const [key, value] of Object.entries(a)) {
    const prop = tool.properties[key];
    if (!prop) throw new RpcError(-32602, `unknown argument: ${key}`);
    // Objects in an array are the tool's to judge, so a bad walkthrough never refuses a hand-in.
    if (prop.items?.type === "object") continue;
    // The tool checks a number itself, so its error can say what the number is for.
    if (prop.type === "integer") continue;
    if (prop.type === "object") {
      if (typeof value !== "object" || value === null || Array.isArray(value))
        throw new RpcError(-32602, `${key} must be an object`);
      continue;
    }
    const ok =
      prop.type === "array"
        ? Array.isArray(value) && value.every((v) => typeof v === "string")
        : prop.type === "boolean"
          ? typeof value === "boolean"
          : typeof value === "string";
    if (!ok)
      throw new RpcError(
        -32602,
        prop.type === "array"
          ? `${key} must be an array of strings`
          : prop.type === "boolean"
            ? `${key} must be true or false`
            : `${key} must be a string`,
      );
  }
  return a;
}

/**
 * "all" is the orchestrator's: task tools, knowledge tools and docs tools. "knowledge" is knowledge tools alone. A stage agent's
 * Grant gives its own submit tool, report_blocked, report_progress, a worker's run_checks and the knowledge tools, and
 * ties every call to its task and role.
 */
export function createServer(
  engine: Engine,
  store: TaskStore,
  scope: "all" | "knowledge" | Grant = "all",
  roadmap = defaultSettings.roadmap,
  home = homedir(),
  say: Say = () => {},
  helpers?: Helpers,
) {
  const grant = typeof scope === "object" ? scope : undefined;
  const list = grant
    ? [...stageTools(grant), ...knowledgeTools(store.repo)]
    : scope === "all"
      ? [...tools(engine, store, roadmap, home, say, helpers), ...knowledgeTools(store.repo), ...docsTools()]
      : knowledgeTools(store.repo);
  return rpcServer(list, grant);
}

/** Answers JSON-RPC with these tools. grant is set for a stage link. */
function rpcServer(list: Tool[], grant?: Grant) {
  const info = { name: "orbit", version: "0.0.0" };
  const capabilities = { tools: {} };

  async function call(method: string, params: Params): Promise<unknown> {
    switch (method) {
      case "initialize":
        return {
          protocolVersion: VERSIONS.includes(params.protocolVersion) ? params.protocolVersion : VERSIONS[1],
          capabilities,
          serverInfo: info,
        };
      case "server/discover":
        return {
          resultType: "complete",
          supportedVersions: VERSIONS,
          capabilities,
          _meta: { "io.modelcontextprotocol/serverInfo": info },
          ttlMs: 0,
          cacheScope: "private",
        };
      case "ping":
        return {};
      case "tools/list":
        // Claude Code defers MCP tool schemas behind tool search. The orchestrator always needs Orbit's, so load them up front.
        return {
          tools: list.map((t) => ({
            name: t.name,
            description: t.description,
            inputSchema: {
              type: "object",
              properties: Object.fromEntries(
                Object.entries(t.properties).map(([k, p]) => [
                  k,
                  p.type === "array"
                    ? { type: "array", items: p.items ?? { type: "string" }, description: p.description }
                    : p,
                ]),
              ),
              required: t.required ?? [],
            },
            _meta: { "anthropic/alwaysLoad": true },
          })),
        };
      case "tools/call": {
        const tool = list.find((t) => t.name === params.name);
        // A stage agent calling another stage's tool is told which one is its own.
        if (!tool && grant && params.name in STAGE_TOOLS) {
          const r = grant.submit(params.name, params.arguments);
          return text(r.ok ? "" : r.error, true);
        }
        if (!tool) throw new RpcError(-32602, `unknown tool: ${params.name}`);
        let args: Args;
        try {
          args = checkArgs(tool, params.arguments ?? {});
        } catch (e) {
          if (!(tool.stage && e instanceof RpcError)) throw e;
          log(
            "mcp",
            "stage_rejected",
            { tool: tool.name, role: grant?.role, session: grant?.session, error: e.message },
            grant?.task,
          );
          return text(`${tool.name} was refused: ${e.message}. Fix it and call \`${tool.name}\` again.`, true);
        }
        if (tool.stage) {
          // Submissions log their sizes, not their text: the text is saved in the task's files.
          try {
            return text(await tool.run(args));
          } catch (e) {
            return text(e instanceof Error ? e.message : String(e), true);
          }
        }
        const id = typeof args.id === "string" ? args.id : undefined;
        log("mcp", "tool_call", { tool: tool.name, args }, id);
        // A tool that fails tells the agent why in its result, since a protocol error reads as Orbit being broken.
        try {
          const out = await tool.run(args);
          log("mcp", "tool_result", { tool: tool.name, result: out }, id);
          return text(out);
        } catch (e) {
          logError("mcp", "tool_call_failed", e, id);
          if (e instanceof RpcError) throw e;
          return text(e instanceof Error ? e.message : String(e), true);
        }
      }
    }
    throw new RpcError(-32601, `method not found: ${method}`);
  }

  /** Answers one JSON-RPC message. A notification gets no reply. */
  async function respond(message: {
    id?: string | number | null;
    method?: string;
    params?: Params;
  }): Promise<object | undefined> {
    if (message.id === undefined || message.id === null) return undefined;
    try {
      return { jsonrpc: "2.0", id: message.id, result: await call(message.method ?? "", message.params ?? {}) };
    } catch (e) {
      return {
        jsonrpc: "2.0",
        id: message.id,
        error: { code: e instanceof RpcError ? e.code : -32603, message: e instanceof Error ? e.message : String(e) },
      };
    }
  }

  return { respond };
}

function closedLink(message: any) {
  log("mcp", "stage_denied", {
    error: "unknown or expired token",
    method: message?.method,
    tool: message?.params?.name,
  });
  return {
    status: 404,
    body: {
      jsonrpc: "2.0",
      id: message?.id ?? null,
      error: { code: -32001, message: "This stage link isn't open. Its session is over, or the link is wrong." },
    },
  };
}

/**
 * The orchestrator's own way to its tools, /mcp/<token> (ADR 0066). One link is open at a time: the live session's. The
 * token is kept in the session's meta, in the supervisor's memory, so the next runtime opens the same link again.
 */
export class OrchestratorLink {
  /** Where the MCP server listens. Set when it starts. */
  base?: string;
  /** Takes the path that opens, so the supervisor can serve it. */
  onOpen?: (path: string) => void;
  onClose?: (path: string) => void;
  private token?: string;

  /** Opens a session's link and closes the last one. token: a kept session's own. Without it the link is new, and nobody can guess it. */
  open(
    token = Array.from(crypto.getRandomValues(new Uint8Array(24)), (b) => b.toString(16).padStart(2, "0")).join(""),
  ): { token: string; url: string } {
    if (!this.base) throw new Error("Orbit's MCP server isn't running, so the orchestrator can't reach its tools.");
    if (token !== this.token) this.close();
    this.token = token;
    this.onOpen?.(this.pathFor(token));
    return { token, url: this.base + this.pathFor(token) };
  }

  /** The session is over. Its link stops working. */
  close() {
    if (this.token === undefined) return;
    const path = this.pathFor(this.token);
    this.token = undefined;
    this.onClose?.(path);
  }

  isOpen(path: string): boolean {
    return this.token !== undefined && path === this.pathFor(this.token);
  }

  private pathFor(token: string): string {
    return `/mcp/${token}`;
  }
}

/**
 * Answers a JSON-RPC message by its path, with no HTTP. /knowledge has only the knowledge tools. The orchestrator's link
 * has every tool. /stage/<token> has that grant's or that helper's tools. Any other path gets a 404, and so does a token
 * that isn't open (wrong, or its session is over). No body means the message takes no answer, which is a 202.
 */
export function createRouter(
  engine: Engine,
  store: TaskStore,
  link: OrchestratorLink,
  roadmap?: string,
  home?: string,
  say?: Say,
  helpers?: Helpers,
) {
  const server = createServer(engine, store, "all", roadmap, home, say, helpers);
  const agents = createServer(engine, store, "knowledge");
  const staged = new WeakMap<Grant, ReturnType<typeof createServer>>();
  async function handle(path: string, message: any): Promise<{ status: number; body?: object }> {
    let target: ReturnType<typeof rpcServer>;
    if (path === "/knowledge") target = agents;
    else if (link.isOpen(path)) target = server;
    else if (path.startsWith("/stage/")) {
      const token = path.slice("/stage/".length);
      const grant = engine.stages.find(token);
      const helper = grant ? undefined : helpers?.find(token);
      if (grant) {
        let s = staged.get(grant);
        if (!s) staged.set(grant, (s = createServer(engine, store, grant)));
        target = s;
      } else if (helper) target = rpcServer([...helperTools(helper), ...knowledgeTools(store.repo)]);
      else return closedLink(message);
    } else return closedLink(message);
    const body = await target.respond(message);
    return body ? { status: 200, body } : { status: 202 };
  }
  return { handle };
}

/** Serves JSON-RPC over HTTP on a free localhost port. */
function listen(handle: (path: string, message: any) => Promise<{ status: number; body?: object }>) {
  const http = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    idleTimeout: 0, // a tool such as create_task can take longer than Bun's 10-second default
    async fetch(req) {
      if (req.method !== "POST") return new Response(null, { status: 405, headers: { Allow: "POST" } });
      let message: any;
      try {
        message = await req.json();
      } catch {
        return Response.json(
          { jsonrpc: "2.0", id: null, error: { code: -32700, message: "parse error" } },
          { status: 400 },
        );
      }
      const { status, body } = await handle(new URL(req.url).pathname, message);
      return body ? Response.json(body, { status }) : new Response(null, { status });
    },
  });
  return {
    base: `http://127.0.0.1:${http.port}`,
    stop: () => {
      void http.stop(true);
    },
  };
}

/**
 * Serves Orbit's tools over HTTP on localhost. `link` opens the orchestrator's URL, which has every tool. `agentUrl` has only the
 * knowledge tools. Every stage agent session has its own URL, /stage/<token>, from `engine.stages`: it carries that
 * session's tools and ties each call to its task and role.
 */
export function serveMcp(
  engine: Engine,
  store: TaskStore,
  link = new OrchestratorLink(),
  roadmap?: string,
  home?: string,
  say?: Say,
  helpers?: Helpers,
): { link: OrchestratorLink; agentUrl: string; stop(): void } {
  const { base, stop } = listen(createRouter(engine, store, link, roadmap, home, say, helpers).handle);
  engine.stages.base = base;
  link.base = base;
  return { link, agentUrl: `${base}/knowledge`, stop };
}

/**
 * Serves stage links alone, each with its grant's own tools and no knowledge tools, with no Engine: what `orbit run`
 * listens on. Sets stages.base.
 */
export function serveStages(stages: Stages): { stop(): void } {
  const servers = new WeakMap<Grant, ReturnType<typeof rpcServer>>();
  const { base, stop } = listen(async (path, message) => {
    const grant = path.startsWith("/stage/") ? stages.find(path.slice("/stage/".length)) : undefined;
    if (!grant) return closedLink(message);
    let server = servers.get(grant);
    if (!server) servers.set(grant, (server = rpcServer(stageTools(grant), grant)));
    const body = await server.respond(message);
    return body ? { status: 200, body } : { status: 202 };
  });
  stages.base = base;
  return { stop };
}
