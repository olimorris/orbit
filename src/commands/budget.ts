import { loadSettings } from "../config/workflow.ts";
import { TaskStore } from "../tasks/store.ts";
import { short } from "./summary.ts";

/** orbit budget reset: the run budget counts from now. Task records and the orchestrator's total stay. Returns the line to print. */
export async function budgetReset(repo: string): Promise<string> {
  const store = new TaskStore(repo);
  const total = await store.lifetimeTokens();
  const before = Math.max(0, total - store.baseline());
  store.saveBaseline(total);
  // A config that doesn't parse mustn't stop a reset. The line just leaves the budget out.
  const run = await loadSettings(repo).then(
    (s) => s.budget.totalTokens,
    () => undefined,
  );
  return `Run budget reset: counted ${short(before)} -> 0${run === undefined ? "" : ` (budget.totalTokens ${short(run)})`}.`;
}
