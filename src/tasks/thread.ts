import type { Stage } from "../tui/theme.ts";
import type { StageRole } from "./stages.ts";
import type { Task } from "./store.ts";

/** What a, r and e answer with. */
export type Choice = "approve" | "reject" | "again";
/** The choices in the order a message's actions name them. */
export const choiceOrder: readonly Choice[] = ["approve", "reject", "again"];
/** What a, r and e do. Only a checks stop has the third. */
export type Actions = [string, string, string?];

/** How a message was answered: a key, a written reply, or the orchestrator dealt with it. */
export type Answer = { kind: "yes" | "no" | "reply" | "handled"; text: string };

/** Something that needs you, in a task's thread. Workers, reviewers and Ratchet send them. */
export type Message = {
  id: string;
  taskId: string;
  stage: Stage;
  /** Who it's from, like "Reviewers" or "Ratchet". */
  from: string;
  title: string;
  summary: string;
  actions?: Actions;
  /** When it arrived, in ms. */
  at: number;
  answer?: Answer;
};

/** A question from the orchestrator: no a and r, answered by a written reply. */
export const isQuestion = (m: Pick<Message, "id">): boolean => m.id.split("-")[1] === "question";

/** What a plan question goes by where a task's ID would: in Needs you, and as the thread you open. No task has it. */
export const PLAN = "Plan";

/** The orchestrator's open question about the plan, saved to .ratchet/state/plan-question.json until you answer it. */
export type PlanQuestion = { id: string; text: string; at: number };

/** A plan question as the message that waits on you. */
export const planMessage = (q: PlanQuestion): Message => ({ id: q.id, taskId: PLAN, stage: "plan", from: "Orchestrator", title: "Plan question", summary: q.text, at: q.at });

/**
 * One line of a task's record, saved to .ratchet/state/tasks/<id>/thread.jsonl. A message is saved when it arrives
 * and its answer when you give it, so the file reads in order and replays into the same thread.
 */
export type ThreadEvent =
  | { kind: "brief"; at: number; text: string }
  | { kind: "message"; at: number; message: Omit<Message, "answer"> }
  | { kind: "answer"; at: number; id: string; answer: Answer }
  /** Your words outside an answer, or the orchestrator's reply to them. */
  | { kind: "say"; at: number; from: "you" | "orchestrator"; text: string }
  | { kind: "move"; at: number; stage: Stage; text: string }
  /**
   * What a stage agent handed in, as markdown. A review also names its reviewer, verdict and risk. A spec draft also
   * names its owned paths and the checks the build must pass.
   */
  | { kind: "result"; at: number; stage: Stage; role: StageRole; reviewer?: string; verdict?: string; risk?: string; text: string; owned?: string[]; checks?: string[] }
  /** One line a stage agent posted while it worked. */
  | { kind: "progress"; at: number; stage: Stage; role: StageRole; reviewer?: string; text: string };

/** A thread event as callers give it: the time is filled in when left out. */
export type NewThreadEvent = ThreadEvent extends infer E ? (E extends { at: number } ? Omit<E, "at"> & { at?: number } : never) : never;

/** The line above a result, like "Build summary" or "Review from codex · changes · medium risk". */
export function resultLabel(e: Extract<ThreadEvent, { kind: "result" }>): string {
  if (e.role === "review") return `Review from ${e.reviewer} · ${e.verdict} · ${e.risk} risk`;
  return { research: "Research notes", design: "Design", implement: "Build summary", spec: "Spec" }[e.role];
}

/**
 * What has happened to a task, like "build → review, 1 review", and where it stands, like "waiting on you".
 * It reads only Ratchet's own state: the task record and the stages of its move events, never anything said.
 */
export function statusParts(task: Task, events: ThreadEvent[]): { happened: string; stands: string } {
  // Some moves stay in a stage (Done, an escalation), so a stage repeated in a row counts once.
  const stages = events.flatMap((e) => (e.kind === "move" ? [e.stage] : [])).filter((s, i, all) => s !== all[i - 1]);
  const times = (n: number | undefined, noun: string) => (n ? `${n} ${noun}${n === 1 ? "" : "s"}` : "");
  const counts = [times(task.rounds, "fix round"), times(task.reviews, "review"), task.sentBack ? `sent back ${task.sentBack}×` : ""];
  const happened = stages.length ? [stages.join(" → "), ...counts].filter(Boolean).join(", ") : "";
  // A note can run over several lines, and the status is always one.
  return { happened, stands: standing(task).replace(/\s+/g, " ") };
}

/** The whole status on one line: what has happened, then where the task stands. */
export function taskStatus(task: Task, events: ThreadEvent[]): string {
  const { happened, stands } = statusParts(task, events);
  return [happened, stands].filter(Boolean).join(" · ");
}

function standing(task: Task): string {
  const note = task.note?.trim();
  switch (task.status) {
    case "queued": return task.after?.length ? "queued after " + task.after.join(", ") : "queued";
    case "working": return "working in " + task.stage + (task.step && task.step !== task.stage ? ` (${task.step})` : "");
    case "needs-you": return "waiting on you";
    case "blocked": return note ? "blocked: " + note : "blocked";
    case "done": return task.pr ? "done PR " + task.pr : "done";
    case "dropped": return note ? "dropped: " + note : "dropped";
  }
}
