import type { Stage } from "../tui/theme.ts";

/** How a message was answered: a or r, a written reply, or the orchestrator dealt with it. */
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
  /** What a and r do. */
  actions?: [string, string];
  /** When it arrived, in ms. */
  at: number;
  answer?: Answer;
};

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
  | { kind: "move"; at: number; stage: Stage; text: string };

/** A thread event as callers give it: the time is filled in when left out. */
export type NewThreadEvent = ThreadEvent extends infer E ? (E extends { at: number } ? Omit<E, "at"> & { at?: number } : never) : never;
