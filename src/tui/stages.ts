import { createSignal } from "solid-js";
import { isKind } from "../config/lifecycle.ts";
import { defaultWorkflow, type Stage as LifecycleStage } from "../config/workflow.ts";
import { lifecycleOf, type Task } from "../tasks/store.ts";
import type { Kind } from "./theme.ts";

/** What the TUI draws a task from: its own stage list, and which of them it's in. */

const [fallback, setFallback] = createSignal<LifecycleStage[]>(defaultWorkflow.lifecycle);
const [fallbackName, setFallbackName] = createSignal<string>();
/** The repo's lifecycle, for a task saved before tasks kept their own. `name` is the default's under lifecycles:, unset in a repo without them. */
export const setFallbackLifecycle = (stages: LifecycleStage[], name?: string) => {
  setFallback(stages);
  setFallbackName(name);
};

/** The repo's lifecycle, the default one under lifecycles:. The orbit draws a ring for each of its stages. */
export const repoLifecycle = (): LifecycleStage[] => fallback();
/** The default lifecycle's name, in a repo with lifecycles:. */
export const defaultLifecycleName = (): string | undefined => fallbackName();

/** The task's stages, in order. */
export const stagesOf = (task: Pick<Task, "lifecycle">): LifecycleStage[] =>
  lifecycleOf(task, { lifecycle: fallback() });

/** One of the repo's lifecycles:, as the switch picker lists it. */
export type LifecycleChoice = { name: string; when: string };
/** The most lifecycles the picker offers, one per digit key. */
export const PICKS = 9;
/** The task's lifecycle, and the others it can switch to: none once it has left spec. */
export type LifecycleView = { name: string; others: LifecycleChoice[] };

/** Undefined in a repo without lifecycles: (all is unset), and for a task with no lifecycle name, so nothing shows. */
export function lifecycleView(
  task: Pick<Task, "lifecycleName" | "stage" | "status">,
  all: LifecycleChoice[] | undefined,
): LifecycleView | undefined {
  if (!all || !task.lifecycleName) return undefined;
  const open = task.stage === "spec" && task.status !== "done" && task.status !== "dropped";
  return { name: task.lifecycleName, others: open ? all.filter((l) => l.name !== task.lifecycleName) : [] };
}

/**
 * Where the task is in its list, or -1. `task.step` names the stage when it's one the task's
 * `stage` covers: build covers the report and build stages. A name on a stage of another kind doesn't count.
 */
export function stageAt(
  task: Pick<Task, "lifecycle" | "stage" | "step">,
  list: readonly Pick<LifecycleStage, "name" | "kind">[] = stagesOf(task),
): number {
  const building = (kind: string) => kind === "report" || kind === "build";
  const covered = (kind: string) => (task.stage === "build" ? building(kind) : kind === task.stage);
  const named = (name: string) => list.findIndex((s) => s.name === name && covered(s.kind));
  const step = task.step ? named(task.step) : -1;
  if (step >= 0) return step;
  // Queued for its build with no step yet: it starts at the first of them.
  if (task.stage === "build" && !task.step) {
    const first = list.findIndex((s) => building(s.kind));
    if (first >= 0) return first;
  }
  const own = named(task.stage);
  return own >= 0 ? own : list.findIndex((s) => s.kind === task.stage);
}

/** The kind of a stage by its name, which picks its colour. Research and design are reports, even off the task's list. */
export function kindOf(task: Pick<Task, "lifecycle"> | undefined, name: string): Kind {
  const own = task && stagesOf(task).find((s) => s.name === name)?.kind;
  if (own) return own;
  if (name === "plan" || isKind(name)) return name;
  return name === "research" || name === "design" ? "report" : "build";
}

/** The kind of the stage the task is in. */
export const currentKind = (task: Pick<Task, "lifecycle" | "stage" | "step">): Kind =>
  stagesOf(task)[stageAt(task)]?.kind ?? kindOf(task, task.stage);
