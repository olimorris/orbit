import { halt, lift, loadHalt } from "../halt/state.ts";

/** orbit halt, and orbit halt --lift. Returns the lines to print. */
export function haltCommand(repo: string, args: string[]): string[] {
  if (args.includes("--lift") || args.includes("--off")) {
    return [
      lift(repo)
        ? "Lifted the halt. Orbit merges by merge.maxRisk in .orbit/workflow.yaml again. Tasks it stopped carry on from where they were."
        : "Orbit isn't halted, so there was nothing to lift.",
    ];
  }
  const already = loadHalt(repo);
  if (!already) halt(repo);
  return [
    already ? "Orbit is already halted." : "Halted Orbit. A running Orbit stops its agents within a few seconds.",
    "Nothing starts and nothing merges now. Every worktree, branch and task is still there.",
    "Run orbit halt --lift to carry on.",
  ];
}
