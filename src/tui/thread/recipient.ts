import type { Autonomy } from "../../config/autonomy.ts";
import type { Task } from "../../tasks/store.ts";
import { currentKind } from "../stages.ts";

/** Who a reply in a task's thread goes to. */
export type Recipient = "spec agent" | "orchestrator" | "worker";

/**
 * Who your reply goes to, in one place for the input rule and the key row. The spec agent in a spec stage. At hands-on,
 * the worker on a build stage while the task is in play (the engine's `canMessage`). The orchestrator otherwise, and
 * always when it has a question open.
 */
export function recipientOf(
  task: Pick<Task, "stage" | "step" | "status" | "halted" | "lifecycle">,
  autonomy: Autonomy | undefined,
  question = false,
): Recipient {
  if (task.stage === "spec") return "spec agent";
  if (question) return "orchestrator";
  const live = ["working", "queued", "needs-you", "blocked"].includes(task.status);
  if (autonomy === "hands-on" && task.stage === "build" && !task.halted && live && currentKind(task) === "build")
    return "worker";
  return "orchestrator";
}

/** The rule's label for a task's thread: `reply to T3`, or `reply to T3's worker`. */
export const ruleLabel = (id: string, to: Recipient) => ` reply to ${id}${to === "worker" ? "'s worker" : ""} `;

/** The key row's words after `i`: `reply to the worker`. */
export const keyLabel = (to: Recipient) => "reply to the " + to;
