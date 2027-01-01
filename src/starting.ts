// What a start says and logs. The screen draws before tasks are restored and the orchestrator is ready, so each of those
// says so once it's slow. Every step's time goes in the log.
import { log } from "./log.ts";
import type { userMessages } from "./orchestrator/messages.ts";
import { nameToRun } from "./orchestrator/saved-prompt-runs.ts";
import { isQuestion } from "./tasks/thread.ts";
import { namesOption, type Message, type Model } from "./tui/model.ts";

/** How long after the first draw a step may still run before its label shows, and the least time a label then stays. */
export const LABEL_MS = 500;

/** Writes how long one step of this start took. more: what else its line says. */
export const logStep = (step: string, ms: number, more: Record<string, unknown> = {}) =>
  log("engine", "start_step", { step, ms: Math.round(ms), ...more });

/** Runs a step of the start and logs its time, one that fails included. more: what else its line says, from its result. */
export async function timeStep<T>(
  step: string,
  run: () => Promise<T>,
  more?: (result: T) => Record<string, unknown>,
): Promise<T> {
  const from = performance.now();
  let result: T;
  try {
    result = await run();
  } catch (e) {
    logStep(step, performance.now() - from, { failed: true });
    throw e;
  }
  logStep(step, performance.now() - from, more?.(result));
  return result;
}

/** timeStep for a step that can run again later, as a new conversation's sandbox check does. Only its first run is the start's. */
export function timeFirst(step: string) {
  let first = true;
  return <T>(run: () => Promise<T>): Promise<T> => {
    if (!first) return run();
    first = false;
    return timeStep(step, run);
  };
}

/**
 * Shows a label while a step is slow. Call it at the first draw. A step that ends within LABEL_MS shows nothing, and a
 * label that shows stays for LABEL_MS, so none flickers. How the step ends doesn't matter.
 */
export function showWhileSlow(step: Promise<unknown>, show: (on: boolean) => void) {
  let over = false,
    shown = false,
    held = false;
  const hide = () => {
    if (!over || !shown || held) return;
    shown = false;
    show(false);
  };
  setTimeout(() => {
    if (over) return;
    shown = held = true;
    show(true);
    setTimeout(() => {
      held = false;
      hide();
    }, LABEL_MS);
  }, LABEL_MS);
  const end = () => {
    over = true;
    hide();
  };
  void step.then(end, end);
}

/**
 * For what the user does while tasks are restored. Returns a function that gives nothing once they are, so it goes ahead at
 * once, and before that a promise to wait for. The promise never resolves if the restore fails or Orbit stops first, so
 * nothing acts on a task that's half restored.
 */
export function waitFor(restored: Promise<void>, isStopped: () => boolean): () => Promise<void> | undefined {
  let over = false;
  const waited = new Promise<void>((resolve) => {
    void restored.then(
      () => {
        if (isStopped()) return;
        over = true;
        resolve();
      },
      () => {},
    );
  });
  return () => (over ? undefined : waited);
}

/**
 * What the user writes, held while tasks are restored when it's about one of them or answers the plan question. /run is
 * held too, since it looks at the last run's tasks and helpers. Any other message goes on at once. A question stays open
 * until then, so its answer can be given twice: only the first counts.
 */
export function onceRestored(o: {
  model: Model;
  messages: Pick<ReturnType<typeof userMessages>, "say" | "dismissQuestion" | "reply">;
  restoring: () => Promise<void> | undefined;
}) {
  const { model, messages, restoring } = o;
  /** The answers that wait, by question and text. */
  const waiting = new Set<string>();
  const isAgain = (question: string, text: string) => {
    const key = `${question} ${text}`;
    return waiting.has(key) || !waiting.add(key);
  };

  const say: typeof messages.say = async (text, images, picked, onHeld) => {
    const wait = restoring();
    const open = model.state.plan;
    if (wait && open && (picked || namesOption(text, open.text))) {
      const { id } = open;
      if (isAgain(id, text)) return "";
      await wait;
      // Another of the picker's rows settled it first.
      if (picked && model.state.plan?.id !== id) return "";
    } else if (wait && !picked && nameToRun(text) !== undefined) await wait;
    return messages.say(text, images, picked, onHeld);
  };

  const dismissQuestion = () => {
    const wait = restoring();
    if (wait) void wait.then(messages.dismissQuestion);
    else messages.dismissQuestion();
  };

  const reply: typeof messages.reply = async (taskId, text, record, images, onHeld) => {
    const wait = restoring();
    if (wait) {
      const about = model
        .waiting()
        .filter((m) => m.taskId === taskId)
        .at(-1);
      // The saved task has its question before the restore posts it again.
      const asked = !!model.state.tasks.find((t) => t.id === taskId)?.question;
      if (asked || (about && isQuestion(about))) {
        // It stays open until its answer goes, since that's how the reply finds its way to the orchestrator. By task, as
        // the question can be posted between two presses.
        if (isAgain(taskId, text)) return { to: "orchestrator", sent: false, text: "" };
      } else if (!images?.length) {
        // In the thread at once, as you'd expect of what you typed. Images can still be refused, so those wait.
        const told: Message | undefined = record();
        record = () => told;
      }
      await wait;
    }
    return messages.reply(taskId, text, record, images, onHeld);
  };

  return { say, dismissQuestion, reply };
}
