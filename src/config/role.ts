import { DEFAULT_AGENT, type AgentKind } from "../agents/registry.ts";
import { isMap } from "./lifecycle.ts";

/** What a role's entry holds in any of the config files: its agent, and its instructions. */

/**
 * Which agent runs a role. model and effort are optional: unset, the agent's own default runs and Orbit passes none.
 * effort is low, medium, high or whatever else the agent offers (Claude's effort, Codex's reasoning_effort).
 */
export type AgentRef = { agent: AgentKind; model?: string; effort?: string };

/**
 * A role that names no agent gets the fallback. An unknown name is kept as it is, never swapped for another agent:
 * checkConfig reports it, and Orbit refuses to launch.
 */
export const agentOf = (raw: unknown, fallback: AgentKind): AgentKind => (raw ?? fallback) as AgentKind;
export const effortOf = (raw: unknown): string | undefined => (typeof raw === "string" && raw ? raw : undefined);
export const refOf = (raw: any, fallback: AgentKind): AgentRef => ({
  agent: agentOf(raw?.agent, fallback),
  model: raw?.model,
  effort: effortOf(raw?.effort),
});
export const optionalRef = (raw: unknown, fallback: AgentKind): AgentRef | undefined =>
  raw && typeof raw === "object" ? refOf(raw, fallback) : undefined;

/** defaultAgent from the config files, the personal one winning. Unset, claude. */
export const defaultAgentOf = (team: any, mine: any): AgentKind =>
  agentOf(mine.defaultAgent ?? team.defaultAgent, DEFAULT_AGENT);

const SKILLS_LINE = "Use these skills: ";
/** The line that tells an agent to use these skills. */
export const skillsLine = (names: string[]) => SKILLS_LINE + names.join(", ") + ".";
/** The line for the skills that come with a session's model. It doesn't start as skillsLine does, so instructionSkills never reads it back. */
export const modelSkillsLine = (names: string[]) =>
  `These skills come with your model: ${names.join(", ")}. Use each one when it fits the work. They aren't always needed, but always use one that a "Use these skills" line names.`;
/** The skills a stage's instructions name (its instructions.skills), read back from the text instructionsText wrote. */
export function instructionSkills(text?: string): string[] {
  const found: string[] = [];
  for (const line of (text ?? "").split("\n")) {
    if (!line.startsWith(SKILLS_LINE) || !line.endsWith(".")) continue;
    for (const n of line.slice(SKILLS_LINE.length, -1).split(",")) if (n.trim()) found.push(n.trim());
  }
  return found;
}

/** The keys under instructions.rules that aren't always or never. They're left out of the prompt, and checkConfig reports them. */
export const unknownRules = (raw: any): string[] =>
  isMap(raw?.rules) ? Object.keys(raw.rules).filter((k) => k !== "always" && k !== "never") : [];

export function instructionsText(raw: any): string | undefined {
  if (!raw) return undefined;
  if (typeof raw === "string") return raw;
  const lines: string[] = [];
  if (raw.skills?.length) lines.push(skillsLine(raw.skills));
  const unknown = unknownRules(raw);
  for (const [kind, rules] of Object.entries(raw.rules ?? {}).filter(([k]) => !unknown.includes(k)))
    for (const r of rules as string[]) lines.push(`${kind === "never" ? "Never" : "Always"}: ${r}`);
  if (raw.prompt) lines.push(raw.prompt);
  return lines.join("\n") || undefined;
}
