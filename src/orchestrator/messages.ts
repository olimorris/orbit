import { skillFolders, type Image } from "../acp/session.ts";
import { markSetUp } from "../commands/init.ts";
import type { Autonomy } from "../config/autonomy.ts";
import { settlePending } from "../config/outside-write.ts";
import { log, logError } from "../log.ts";
import type { Engine } from "../tasks/engine.ts";
import { ignoreOrbitFiles } from "../tasks/git.ts";
import { settleSavedPrompt } from "../tasks/saved-prompts.ts";
import { isQuestion } from "../tasks/thread.ts";
import type { coalesce } from "../tui/coalesce.ts";
import { agentCommand, namesOption, type Message, type Model } from "../tui/model.ts";
import type { Conversation, OnHeld } from "./conversation.ts";
import { nameToRun, type savedPromptRuns } from "./saved-prompt-runs.ts";

/** Where a reply to a task's thread went. text is the orchestrator's answer, empty for the spec agent and the worker (its answer lands in the thread later). */
export type Routed = { to: "spec agent" | "orchestrator" | "worker"; sent: boolean; text: string };

type Options = {
  repo: string;
  home: string;
  demo: boolean;
  model: Model;
  chunks: ReturnType<typeof coalesce>;
  conversation: Conversation;
  engine: Pick<
    Engine,
    "planAnswered" | "settlePick" | "questionAnswered" | "replySpec" | "canMessageWorker" | "messageWorker"
  >;
  /** Starts a saved prompt's run. */
  savedPrompts: ReturnType<typeof savedPromptRuns>;
  /** prompts/setup.md, before its folders are filled in. */
  setupPrompt: string;
  /** The autonomy level, read from the config each time. */
  autonomy: () => Autonomy;
  /** A written config change needs a reload: Orbit will do it by itself. what: the part it applies. Returns the line that says so. */
  configReload: (what: string) => string;
  note: (text: string, tone?: Parameters<Model["notice"]>[1]) => void;
};

/** What the user writes, in the chat or a task's thread: works out what it is and who gets it. The conversation decides when the orchestrator is sent it. */
export function userMessages(o: Options) {
  const { repo, home, demo, model, chunks, conversation, engine, note } = o;

  /** Sends your answer to the plan question to the orchestrator. Resolves to what it said, or "" when the answer was refused. */
  const answerPlan = async (text: string, images?: Image[], onHeld?: OnHeld): Promise<string> => {
    // Refused before it's recorded, so the question stays open.
    if (conversation.refusesMessage("Answer") || conversation.refusesImages(images)) return "";
    chunks.flush();
    const about = model.state.plan!;
    // While a restart waits, the answer is a queued message: the question closes, and the answer goes in the chat when its turn starts.
    const typed = conversation.restarting ? text : undefined;
    if (typed === undefined) model.answerPlan(text);
    else model.closePlan();
    log("tui", "plan_answer", { message: about.id });
    if (!demo) engine.planAnswered();
    // A config change or files outside the repo that the orchestrator proposed: only a yes writes it. The chat and the orchestrator hear what Orbit did.
    const wrote = demo ? undefined : settlePending(repo, about.id, text, home);
    // So is a model you named for a task (ADR 0080). A yes is waited for, as a live session can take a while to switch.
    const picked = demo ? undefined : engine.settlePick(about.id, text);
    const settled = wrote && [wrote.text, ...(wrote.reload ? [o.configReload(wrote.reload)] : [])].join(" ");
    // And so is a change to a saved prompt (ADR 0087).
    const savedPrompt = demo ? undefined : settleSavedPrompt(repo, about.id, text);
    const changed = settled ?? savedPrompt ?? (typeof picked === "object" ? await picked : picked);
    if (changed) note(changed);
    return conversation.answer(
      `[The user answered your plan question]\n${text}\n\nThe question it answers:\n${about.text}${changed ? `\n\n[Orbit] ${changed}` : ""}\n\nAnswer in a few lines. Your answer goes in the chat.`,
      { images, typed, onHeld },
    );
  };

  /** Closes the plan question with no answer, from the picker's last row. It starts no turn: the orchestrator hears in its next one. */
  const dismissQuestion = () => {
    const open = model.state.plan;
    if (!open) return;
    if (conversation.refusesDismissal()) return;
    model.closePlan();
    log("engine", "plan_dismissed", { message: open.id });
    if (!demo) {
      engine.planAnswered();
      // An empty answer is never a yes, so this only clears what was waiting.
      settlePending(repo, open.id, "", home);
      void engine.settlePick(open.id, "");
      settleSavedPrompt(repo, open.id, "");
    }
    conversation.dismissed(open.text);
    note("You dismissed the plan question.");
  };

  /** What the orchestrator gets for /setup: prompts/setup.md, with the folders skills load from. */
  const setupText = () =>
    o.setupPrompt.replace("{{skill-folders}}", () =>
      skillFolders(repo)
        .map((f) => `\`${f}\``)
        .join(" and "),
    );
  /** /setup's own work, beside its turn. config.json stays out of git before a yes can write it, as after init. It counts as run only once there's an orchestrator to run it. */
  const startSetup = async () => {
    try {
      await ignoreOrbitFiles(repo);
      await conversation.ready;
      if (conversation.session) markSetUp(repo);
    } catch (e) {
      logError("engine", "setup", e);
    }
  };

  /**
   * A message in the chat: the orchestrator answers it there. picked: it came from the plan question's picker.
   * /setup is Orbit's own: the chat shows it, and the orchestrator gets the setup guidance in its place.
   * /run is Orbit's own too: it starts a saved prompt's run.
   * Sent while the orchestrator isn't idle, it's a queued message (Conversation.say). /setup and plan answers go in the
   * chat at once. While a restart waits, all of them are queued messages.
   * Resolves to what the orchestrator said, when its turn ends. onHeld: called if a waiting restart holds that turn.
   */
  const say = (text: string, images?: Image[], picked?: boolean, onHeld?: OnHeld) => {
    const setup = !picked && text.trim() === "/setup";
    if (setup && demo) {
      note("The demo can't plan a config.", "bad");
      return Promise.resolve("");
    }
    const savedPrompt = picked ? undefined : nameToRun(text);
    if (savedPrompt !== undefined && demo) {
      note("The demo can't run a saved prompt.", "bad");
      return Promise.resolve("");
    }
    if (savedPrompt !== undefined) return o.savedPrompts.start(savedPrompt, onHeld);
    const command = !!agentCommand(text, model.state.commands);
    const open = model.state.plan;
    // The picker's words answer the open plan question whatever they say. A typed message answers it only when it names an option.
    if (open && (picked || (!command && !setup && namesOption(text, open.text))))
      return answerPlan(text, images, onHeld);
    // The orchestrator is known by now in practice. If it isn't, the turn makes the same check of the images.
    if (conversation.refusesMessage("Send it") || conversation.refusesImages(images)) return Promise.resolve("");
    if (setup) {
      const typed = conversation.restarting ? text.trim() : undefined;
      if (typed === undefined) {
        chunks.flush();
        model.say(text);
      }
      const said = conversation.answer(setupText(), { images, plan: open?.text, typed, onHeld });
      return startSetup().then(() => said);
    }
    // Any other message leaves the plan question open, and the orchestrator hears that it is.
    return conversation.say(text, { images, command, plan: open?.text, onHeld });
  };

  /** Whether the orchestrator has a question open on the task, which a reply answers. */
  const openQuestion = (taskId: string) => {
    const m = model
      .waiting()
      .filter((x) => x.taskId === taskId)
      .at(-1);
    return !!m && isQuestion(m);
  };

  /** Whether a reply in the task's thread would go to its worker now (ADR 0024): hands-on, a build stage, and no open question from the orchestrator. */
  const toWorker = async (taskId: string) =>
    !demo && o.autonomy() === "hands-on" && !openQuestion(taskId) && (await engine.canMessageWorker(taskId));

  /** Sends a reply in a task's thread on its way. `record` returns the waiting message it was about, if any. onHeld: as for say. */
  const reply = async (
    taskId: string,
    text: string,
    record: () => Message | undefined,
    images?: Image[],
    onHeld?: OnHeld,
  ): Promise<Routed> => {
    // In the spec stage a reply goes to the task's spec agent, which revises the spec.
    if (model.state.tasks.find((t) => t.id === taskId)?.stage === "spec") {
      if (demo) {
        log("tui", "thread_route", { to: "spec agent", message: record()?.id }, taskId);
        return { to: "spec agent", sent: false, text: "" };
      }
      // A reply with images is recorded only once the spec agent has taken them, so a refused one leaves the thread as it was.
      const early = images?.length ? undefined : record();
      const sent = await engine.replySpec(taskId, text, images);
      if (sent === "no-images") return { to: "spec agent", sent: false, text: "" };
      log(
        "tui",
        "thread_route",
        { to: "spec agent", message: (early ?? (images?.length ? record() : undefined))?.id },
        taskId,
      );
      // The engine says itself when the spec agent can't take images.
      if (sent === false) note(`${taskId}'s spec is no longer waiting, so the spec agent didn't get your reply.`);
      return { to: "spec agent", sent: sent === true, text: "" };
    }
    // At hands-on you can talk to a worker (ADR 0024): a reply on a build stage goes to it, unless the orchestrator's question is open. Orbit's code sends it, so the orchestrator hears of it only in its next updates.
    if (!images?.length && (await toWorker(taskId))) {
      const about = record();
      log("tui", "thread_route", { to: "worker", message: about?.id }, taskId);
      const sent = await engine.messageWorker(taskId, text);
      return { to: "worker", sent, text: "" };
    }
    // Otherwise you never talk to a worker. Any other reply goes to the orchestrator with the thread's recent history, and its answer lands in the thread.
    // Checked before the reply is recorded, so a refused one leaves the thread as it was.
    if (conversation.refusesImages(images)) return { to: "orchestrator", sent: false, text: "" };
    const about = record();
    log("tui", "thread_route", { to: "orchestrator", message: about?.id }, taskId);
    if (about && isQuestion(about) && !demo) await engine.questionAnswered(taskId);
    const said = await conversation.reply(
      taskId,
      `[The user replied in ${taskId}'s thread]\n${text}\n\nThe thread's recent history, oldest first:\n${model.history(taskId)}\n\nAnswer in a few lines. Your answer goes in the thread, not the chat.`,
      { images, onHeld },
    );
    return { to: "orchestrator", sent: true, text: said };
  };

  return { say, dismissQuestion, reply, toWorker };
}
