import type { IdleWake } from "../tasks/store.ts";
import { withShellOutput } from "../tui/model.ts";
import type { News } from "./files.ts";

// What the orchestrator is told around your words and the news. Only conversation.ts uses it.

/** A chat message's prompt: the shell commands run before it, your words, and the plan question they leave open. */
export const messagePrompt = (typed: string, shell?: string, plan?: string) => withShellOutput(shell ?? "", typed)
  + (plan ? stillOpen(plan) : "");
/** The note that a message leaves the plan question open. */
export const stillOpen = (plan: string) => `\n\n[Orbit] Your plan question is still open: the user's message above doesn't name one of its options. Call close_question if their words settle it or make it out of date. The question:\n${plan}`;

/** What a wake-up asks for. A helper's news says for itself what to do with it, since the user hasn't seen that. */
export function wakeUp(news: News[], idle: IdleWake[]): string {
  const helpers = news.filter((n) => n.helper).length;
  if (helpers && helpers === news.length) return "Answer in a few lines.";
  if (idle.length) return `Then tell the user in a line or two what ${news.length ? "this means" : "ended"} and what you started, if anything. Orbit's own note about each task is already in front of them, so don't repeat it.`;
  return `Tell the user in a line or two what ${helpers ? "the other updates mean" : "this means"} and what happens next, if anything. Orbit's own ${helpers ? "notes about those are" : "note about it is"} already in front of them, so don't repeat ${helpers ? "them" : "it"}.`;
}

/** What the orchestrator is told when the run is idle. It judges what's agreed: Orbit never reads the roadmap for that. asking: a plan question is open, so it can't ask another. */
export function idleText(idle: IdleWake[], asking: boolean): string {
  return [
    `- The run is idle: nothing is running, and nothing queued can start. ${idle.map((w) => w.what).join(". ")}.`,
    "  - Start any agreed work that's left and doesn't need a task that's waiting. Its usual approvals at this autonomy level still apply.",
    `  - Agreed means the user has said yes to it. Leave out roadmap items they haven't agreed, such as backlog notes. If you aren't sure about one, ${asking ? "leave it out and say so" : "ask"}.`,
    asking
      ? "  - Your plan question is still open for the user, so don't ask another. If no agreed work is left, just tell them the run is finished."
      : "  - If no agreed work is left, tell the user the run is finished and ask what's next, with `ask_user` and no `id`.",
    ...(idle.some((w) => w.held) ? ["  - One line is all to say about the held PR. That doesn't stop you from starting other agreed work."] : []),
  ].join("\n");
}
