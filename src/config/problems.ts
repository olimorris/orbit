import { agentList } from "../agents/registry.ts";
import { oldNames, renamedLine, type Block } from "./renamed.ts";
import { unknownRules } from "./role.ts";
import { FILES } from "./settings.ts";

export type ConfigProblem = { file: string; message: string };

/** unknownAgents and lifecycle, which holds every other problem of that weight, stop Orbit launching. skipped entries are only reported: Orbit runs without them. */
export type ConfigProblems = {
  unknownAgents: (ConfigProblem & { agent: string })[];
  lifecycle: ConfigProblem[];
  skipped: ConfigProblem[];
};

/** The agents a role can name. skipped: the added ones that can't be used, each with why. */
export type KnownAgents = { names: readonly string[]; skipped: readonly { name?: string; message: string }[] };

export type ProblemCollector = ReturnType<typeof collectProblems>;

/** Collects what's wrong in one config file. Each message names the file. */
export function collectProblems(file: string, agents: KnownAgents) {
  const found: ConfigProblems = { unknownAgents: [], lifecycle: [], skipped: [] };
  const problem = (message: string): ConfigProblem => ({ file, message: `${file}: ${message}` });
  /** Orbit won't launch until it's fixed. */
  const stop = (message: string) => void found.lifecycle.push(problem(message));
  /** Orbit runs without the entry. */
  const skip = (message: string) => void found.skipped.push(problem(message));

  /** Reports the agent a role names, when Orbit doesn't run it. */
  const checkAgentName = (role: string, raw: unknown) => {
    if (raw === undefined || raw === null || (typeof raw === "string" && agents.names.includes(raw))) return;
    const agent = typeof raw === "string" ? raw : JSON.stringify(raw);
    const skippedWhy = agents.skipped.find((s) => s.name === agent)?.message;
    const why = skippedWhy ? ` ${FILES.mine}: ${skippedWhy}` : "";
    found.unknownAgents.push({
      agent,
      ...problem(`${role} names the agent "${agent}". Orbit runs ${agentList([...agents.names])}.${why}`),
    });
  };

  /** Reports each key under instructions.rules that isn't always or never. */
  const checkRuleKeys = (at: string, instructions: unknown) => {
    for (const key of unknownRules(instructions))
      skip(`${at}.rules.${key} isn't a key Orbit knows, so it's skipped. The keys are always and never.`);
  };

  /** Reports each old name in one block of the file. */
  const checkOldNames = (block: Block, raw: unknown, at: string = block) => {
    for (const renamed of oldNames(file, block, raw)) {
      const line = renamedLine(renamed, at);
      if (renamed.stops) stop(`${line}.`);
      else skip(`${line}, so it's skipped. Move its value there.`);
    }
  };

  return { found, stop, skip, checkAgentName, checkRuleKeys, checkOldNames };
}
