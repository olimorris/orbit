// The issues a worker found outside its task (submit_build's foundIssues): kept with the task, shown once in its thread and sent once to the orchestrator.
import type { Task, TaskStore } from "../store.ts";

/** A real problem a worker came across outside its task and didn't fix. */
export type FoundIssue = { file: string; problem: string };
/** An issue as the task's folder has it. Each mark is missing until it's true. */
export type SavedIssue = FoundIssue & {
  /** A build summary in the thread lists it. */
  shown?: true;
  /** It's in the orchestrator's saved queue. */
  sent?: true;
};

type IssueStore = Pick<TaskStore, "foundIssues" | "saveFoundIssues">;

/** What makes two entries the same issue: the file and problem, whatever their case and whitespace. */
const identity = ({ file, problem }: FoundIssue) =>
  JSON.stringify([file, problem].map((text) => text.replace(/\s+/g, "").toLowerCase()));

const listed = (issues: FoundIssue[]) => issues.map(({ file, problem }) => `- ${file}: ${problem}`).join("\n");

/** Adds a hand-in's issues to the task's, less those already there. */
export function recordIssues(store: IssueStore, taskId: string, handedIn: FoundIssue[] = []) {
  const saved = store.foundIssues(taskId);
  const known = new Set(saved.map(identity));
  const added: SavedIssue[] = [];
  for (const { file, problem } of handedIn) {
    const id = identity({ file, problem });
    if (known.has(id)) continue;
    known.add(id);
    added.push({ file, problem });
  }
  if (added.length) store.saveFoundIssues(taskId, [...saved, ...added]);
}

/** The issues that no build summary in the thread lists yet. */
export const unshownIssues = (store: IssueStore, taskId: string): FoundIssue[] =>
  store
    .foundIssues(taskId)
    .filter((issue) => !issue.shown)
    .map(({ file, problem }) => ({ file, problem }));

/** Call it with no await since unshownIssues(), so it marks only those. */
export function markIssuesShown(store: IssueStore, taskId: string) {
  const saved = store.foundIssues(taskId);
  if (saved.some((issue) => !issue.shown))
    store.saveFoundIssues(
      taskId,
      saved.map((issue) => ({ ...issue, shown: true })),
    );
}

/**
 * What the orchestrator is told of the issues it hasn't heard of, or undefined with none. It ends in a sentence, because
 * the task's moves are added straight after it.
 */
export function unsentIssuesText(store: IssueStore, task: Pick<Task, "id">): string | undefined {
  const unsent = store.foundIssues(task.id).filter((issue) => !issue.sent);
  if (!unsent.length) return undefined;
  return `${task.id}'s worker found these issues outside the task and didn't fix them:\n${listed(unsent)}\n\nTreat each as an issue outside ${task.id}, not as work left on it.`;
}

/** Call it with no await since unsentIssuesText(), so it marks only those. */
export function markIssuesSent(store: IssueStore, taskId: string) {
  store.saveFoundIssues(
    taskId,
    store.foundIssues(taskId).map((issue) => ({ ...issue, sent: true })),
  );
}

/** What a new worker session is told of the issues the task already has, or undefined with none. */
export function recordedIssuesText(store: IssueStore, taskId: string): string | undefined {
  const saved = store.foundIssues(taskId);
  if (!saved.length) return undefined;
  return `## Issues already recorded\n\nA worker on this task already handed in these issues from outside it. Don't list them in \`foundIssues\` again, even in other words.\n\n${listed(saved)}`;
}
