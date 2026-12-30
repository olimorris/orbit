import { isMap } from "./lifecycle.ts";

/**
 * Every setting that has a new name. Orbit never reads an old name: it says the new one, and either stops launch or warns
 * (ADR 0063). The block is where the key sits, and "" is the top of the file. spec and merge are stages, wherever they're
 * written.
 */
export type Block =
  "" | "budget" | "checks" | "workers" | "orchestrator" | "done" | "proof" | "workflow" | "spec" | "merge";
export type Renamed = {
  file: "config.json" | "workflow.yaml";
  block: Block;
  old: string;
  /** The new key in the same block, or its full path from the top of the file when it moved. */
  now: string;
  /** Orbit won't launch with the old name. Unset, it warns and carries on. A stage in a written lifecycle stops launch either way, as any unknown key there does. */
  stops?: true;
  /** Read from the personal config.json only, so the repo's file is never reported for it. */
  personal?: true;
};

export const RENAMED: Renamed[] = [
  { file: "config.json", block: "budget", old: "task", now: "tokensPerTask", stops: true },
  { file: "config.json", block: "budget", old: "run", now: "totalTokens", stops: true },
  { file: "config.json", block: "checks", old: "minutes", now: "timeoutMinutes" },
  { file: "config.json", block: "workers", old: "maxWhenQuiet", now: "maxAcrossReposWhenQuiet", personal: true },
  { file: "config.json", block: "workers", old: "sharePaths", now: "startOverlappingTasks" },
  { file: "config.json", block: "orchestrator", old: "useRelevantSkills", now: "pickSkillsForTasks" },
  { file: "config.json", block: "orchestrator", old: "agentMcpServers", now: "useAgentsOwnMcpServers" },
  { file: "config.json", block: "orchestrator", old: "compactAt", now: "compactAtTokens" },
  { file: "config.json", block: "", old: "holdWhenBusy", now: "holdNewWorkWhenMachineBusy", personal: true },
  { file: "config.json", block: "", old: "models", now: "modelSkills" },
  { file: "config.json", block: "", old: "pruneAfterDays", now: "pruneTasksAfterDays", personal: true },
  { file: "config.json", block: "", old: "writeFolders", now: "orchestrator.editableFolders", personal: true },
  { file: "workflow.yaml", block: "workflow", old: "on", now: "target", stops: true },
  { file: "workflow.yaml", block: "proof", old: "test", now: "command", stops: true },
  { file: "workflow.yaml", block: "proof", old: "tests", now: "testFiles", stops: true },
  { file: "workflow.yaml", block: "proof", old: "exempt", now: "exemptCommitTypes", stops: true },
  { file: "workflow.yaml", block: "", old: "shared", now: "sharedDocs" },
  { file: "workflow.yaml", block: "done", old: "docs", now: "docsToKeepCurrent" },
  { file: "workflow.yaml", block: "spec", old: "smallTasks", now: "useBriefForSmallTasks" },
  { file: "workflow.yaml", block: "merge", old: "required", now: "requiredChecks", stops: true },
  { file: "workflow.yaml", block: "merge", old: "cooldown", now: "cooldownMinutes", stops: true },
];

/** The old names written in one block of a file. A path ending in .json is a config.json, and one starting with ~ is the personal one. */
export function oldNames(path: string, block: Block, raw: unknown): Renamed[] {
  if (!isMap(raw)) return [];
  return RENAMED.filter(
    (r) =>
      path.endsWith(r.file) && r.block === block && (!r.personal || path.startsWith("~")) && Object.hasOwn(raw, r.old),
  );
}

/** One line for an old name. at is where its block is written, such as "stages.merge", or "" to name the keys alone. */
export function renamedLine(r: Renamed, at = ""): string {
  const under = at ? `${at}.` : "";
  return `${under}${r.old} is now ${under}${r.now}`;
}
