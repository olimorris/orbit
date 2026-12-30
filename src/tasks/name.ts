/** The PR's number from its link (`…/pull/222` is 222), when the task has one. */
export function prNumber(task: { pr?: string }): string | undefined {
  return task.pr?.match(/\/pull\/(\d+)/)?.[1] ?? task.pr?.match(/#(\d+)/)?.[1];
}

/** A task's name in pieces: `T259`, or `T259 (`, `#441` and `)` once it has a PR. The number carries the PR's URL. */
export function nameParts(task: { id: string; pr?: string }): { text: string; url?: string }[] {
  const n = prNumber(task);
  return n ? [{ text: task.id + " (" }, { text: "#" + n, url: task.pr }, { text: ")" }] : [{ text: task.id }];
}

/** A task's name as text: `T259 (#441)`, or `T259` before it has a PR. */
export const taskName = (task: { id: string; pr?: string }) =>
  nameParts(task)
    .map((p) => p.text)
    .join("");
