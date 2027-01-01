import type { Stage } from "../tui/theme.ts";
import type { FoundIssue } from "./results/found-issues.ts";
import type { StageRole } from "./results/stage-tools.ts";
import type { Task } from "./store.ts";
import type { TaskSkill } from "../config/load.ts";

/** What a, r and e answer with. */
export type Choice = "approve" | "reject" | "again";
/** The choices in the order a message's actions name them. */
export const choiceOrder: readonly Choice[] = ["approve", "reject", "again"];
/** The third action of a checks stop. */
export const RUN_CHECKS_AGAIN = "run checks again";
/** The third action of a PR held because the task's reviews ran out. */
export const REVIEW_AGAIN = "review again";
/** What a, r and e do. A warning has only the first. Only a checks stop and a PR held because its reviews ran out have the third. */
export type Actions = [string, string?, string?];

/** How a message was answered: a key, a written reply, or the orchestrator dealt with it. */
export type Answer = { kind: "yes" | "no" | "reply" | "handled"; text: string } & (SentBack | { what?: undefined });

/** A task went back to its worker. note: the first line of why, when this event is the one that says it. */
export type SentBack = { what: "sent-back"; note?: string };
/**
 * What a line of Orbit's own in a thread is about, saved beside its sentence. Code reads this and never the sentence, so
 * the wording is free to change. An ended task's note is what its sentence says after "Done" or "Dropped".
 */
export type Happened =
  | SentBack
  | { what: "ended"; outcome: "done" | "dropped"; note?: string }
  | { what: "stage" | "decided" | "model" | "lifecycle" | "last-review" | "note" };

/** A send-back, with the first line of its note. The whole note is in the sentence. */
export function sentBack(note = ""): SentBack {
  const first = note.trim().split("\n")[0]!.trim();
  return { what: "sent-back", ...(first ? { note: first } : {}) };
}

/** Something that needs you, in a task's thread. Workers, reviewers and Orbit send them. */
export type Message = {
  id: string;
  taskId: string;
  stage: Stage;
  /** Who it's from, like "Reviewers" or "Orbit". */
  from: string;
  title: string;
  summary: string;
  actions?: Actions;
  /** When it arrived, in ms. */
  at: number;
  answer?: Answer;
  /** Orbit posted it again, after a reload or a closed question. It was asked where its original was. */
  restored?: boolean;
};

/** A question from the orchestrator: no a and r, answered by a written reply. */
export const isQuestion = (m: Pick<Message, "id">): boolean => m.id.split("-")[1] === "question";

/** The orchestrator's open question about the plan, saved to .orbit/state/plan-question.json until you answer it. */
export type PlanQuestion = { id: string; text: string; at: number };

/**
 * One line of a task's record, saved to .orbit/state/tasks/<id>/thread.jsonl. A message is saved when it arrives
 * and its answer when you give it, so the file reads in order and replays into the same thread.
 */
export type ThreadEvent =
  /** skills: what the orchestrator gave the task, shown under the brief. */
  | { kind: "brief"; at: number; text: string; skills?: TaskSkill[] }
  | { kind: "message"; at: number; message: Omit<Message, "answer"> }
  | { kind: "answer"; at: number; id: string; answer: Answer }
  /** Your words outside an answer, or the orchestrator's or (at hands-on) the worker's reply to them. */
  | { kind: "say"; at: number; from: "you" | "orchestrator" | "worker"; text: string }
  /** Events saved before `what` have only the sentence. */
  | ({ kind: "move"; at: number; stage: Stage; text: string } & (Happened | { what?: undefined }))
  /**
   * What a stage agent handed in, as markdown. A review also names its reviewer, verdict and risk. A spec draft also
   * names its owned paths and the checks the build must pass.
   */
  | {
      kind: "result";
      at: number;
      stage: Stage;
      role: StageRole;
      reviewer?: string;
      verdict?: string;
      risk?: string;
      text: string;
      owned?: string[];
      checks?: string[] /** A build's screenshots, in the task's state folder. */;
      shots?: { name: string; size?: string; path: string }[];
      /** What a build's worker found outside the task, if no earlier build summary lists it. Not in `text`, which the orchestrator can be given again. */
      foundIssues?: FoundIssue[];
    }
  /** One line a stage agent posted while it worked. */
  | { kind: "progress"; at: number; stage: Stage; role: StageRole; reviewer?: string; text: string };

/** A thread event as callers give it: the time is filled in when left out. */
export type NewThreadEvent = ThreadEvent extends infer E
  ? E extends { at: number }
    ? Omit<E, "at"> & { at?: number }
    : never
  : never;

/** The brief's skills line, like "Skills: pdf (worker), code-review (reviewer)". */
export const skillsGiven = (skills: TaskSkill[]) =>
  "Skills: " + skills.map((s) => `${s.name} (${s.roles.join(", ")})`).join(", ");

/** The line above a result, like "Build summary" or "Review from codex · changes · medium risk". */
export function resultLabel(e: Extract<ThreadEvent, { kind: "result" }>): string {
  if (e.role === "review") return `Review from ${e.reviewer} · ${e.verdict} · ${e.risk} risk`;
  return { research: "Research notes", design: "Design", implement: "Build summary", spec: "Spec" }[e.role];
}

/**
 * What has happened to a task, like "build → review, 1 review", and where it stands, like "waiting on you".
 * It reads only Orbit's own state: the task record and the stages of its move events, never anything said.
 */
export function statusParts(task: Task, events: ThreadEvent[]): { happened: string; stands: string } {
  // Some moves stay in a stage (Done, an escalation), so a stage repeated in a row counts once.
  const stages = events.flatMap((e) => (e.kind === "move" ? [e.stage] : [])).filter((s, i, all) => s !== all[i - 1]);
  const times = (n: number | undefined, noun: string) => (n ? `${n} ${noun}${n === 1 ? "" : "s"}` : "");
  const counts = [
    times(task.rounds, "fix round"),
    times(task.reviews, "review"),
    task.sentBack ? `sent back ${task.sentBack}×` : "",
  ];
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
    case "queued":
      return task.after?.length ? "queued after " + task.after.join(", ") : "queued";
    case "working":
      return "working in " + task.stage + (task.step && task.step !== task.stage ? ` (${task.step})` : "");
    case "needs-you":
      return "waiting on you";
    case "blocked":
      return note ? "blocked: " + note : "blocked";
    case "done":
      return task.pr ? "done PR " + task.pr : "done";
    case "dropped":
      return note ? "dropped: " + note : "dropped";
  }
}
