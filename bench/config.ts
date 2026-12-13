/**
 * The one config both arms read. Change a value here and both arms change with it. Nothing else in bench/ names a
 * model, an effort or a budget.
 */
export const BENCH = {
  /** Claude's model alias, as `claude --model` and Ratchet's `model:` both take it. */
  model: "opus",
  /** The effort. Unset means the agent's own default, for both arms. */
  effort: undefined as string | undefined,
  /** The most a run may spend, in dollars. The claude arm gets it as --max-budget-usd. The ratchet arm gets budget.task, from the price table. */
  budgetUsd: 5,
  /** How long one run may take before it's stopped, in minutes. */
  timeoutMin: 45,
  /** How long `bun test` may take on the hidden tests, in seconds. */
  scoreTimeoutSec: 300,
  /** Repeats per task per arm in the pilot. */
  pilotRepeats: 3,
} as const;

export type Arm = "claude" | "ratchet";
export const ARMS: readonly Arm[] = ["claude", "ratchet"];
