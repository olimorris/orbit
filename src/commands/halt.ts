import { halt, lift, loadHalt } from "../halt/state.ts";

/** ratchet halt, and ratchet halt --lift. Returns the lines to print. */
export function haltCommand(repo: string, args: string[]): string[] {
  if (args.includes("--lift") || args.includes("--off")) {
    return [lift(repo)
      ? "Lifted the halt. Ratchet merges by merge.maxRisk in .ratchet/workflow.yaml again. Tasks it stopped are blocked: retry them in their threads."
      : "Ratchet isn't halted, so there was nothing to lift."];
  }
  const already = loadHalt(repo);
  if (!already) halt(repo);
  return [
    already ? "Ratchet is already halted." : "Halted Ratchet. A running Ratchet stops its agents within a few seconds.",
    "Nothing starts and nothing merges now. Every worktree, branch and task is still there.",
    "Run ratchet halt --lift to carry on.",
  ];
}
