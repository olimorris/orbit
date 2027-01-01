// A model the user named in the chat for one of a task's workers or reviewers, while it waits for their yes.
import { rmSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { agentKinds, agentLabel, type AgentKind } from "../agents/registry.ts";
import { isYes as picksFirst, replaceFile } from "../config/change.ts";
import type { AgentRef } from "../config/workflow.ts";

/** What the orchestrator asks for, on propose_model or create_task. name: which worker or reviewer, when the task has several. */
export type ModelAsk = { role: "worker" | "reviewer"; name?: string; agent: AgentKind; model: string; effort?: string };

/** The pick that waits on the plan question `question`. key: the seat's, as changeModel takes it. who: the seat in a sentence. was: what it runs with no yes. answered: the user said yes, and Orbit hasn't applied it yet. */
export type PendingPick = {
  question: string;
  task: string;
  key: string;
  who: string;
  was: string;
  pick: { agent: AgentKind; model: string; effort?: string };
  answered?: true;
};

type Choice = { value: string; name: string };
/** What an agent lets you pick, or why it offers nothing. */
export type AgentOffers = { models: Choice[]; efforts: Choice[] } | { reason: string };

/** A worker or reviewer as findSeat needs it. */
type Seat = { role: "implement" | "review"; label: string; stage: { name: string }; open: boolean; who: string };

const YES = "Yes, use it";
const NO = "No, leave the model as it is";

const file = (repo: string) => join(repo, ".orbit/state/model-pick.json");

/** The pick that waits. Missing or unreadable counts as none. */
export function pendingPick(repo: string): PendingPick | undefined {
  try {
    return JSON.parse(readFileSync(file(repo), "utf8")) ?? undefined;
  } catch {
    return undefined;
  }
}
/** Saves the pick that waits, or with none, clears it. */
export function savePendingPick(repo: string, pick: PendingPick | undefined) {
  if (!pick) return rmSync(file(repo), { force: true });
  replaceFile(file(repo), JSON.stringify(pick, null, 2) + "\n");
}

/** Whether an answer picks the option that applies it. */
export const isYes = (answer: string) => picksFirst(answer) || answer.trim().toLowerCase() === YES.toLowerCase();

/** An agent, model and effort in a sentence. */
export const runText = ({ agent, model, effort }: AgentRef) =>
  `${agentLabel(agent)}${model ? ` ${model}` : "'s default model"}${effort ? ` at ${effort} effort` : ""}`;

/** Why a task whose worker or reviewer the question is about waits. */
export const askedNote = (who: string) => `Waiting for your answer in the chat about ${who}'s model.`;

/** The plan question. next: an earlier pick that waits for the seat's next session. */
export function pickQuestion(
  task: { id: string; title: string },
  who: string,
  now: AgentRef,
  next: AgentRef | undefined,
  pick: AgentRef,
): { text: string; options: string[] } {
  const later = next ? ` (${runText(next)} from its next session)` : "";
  return {
    text: `${task.id} (${task.title}): run ${who} on ${runText(pick)}, for this task only?\nIt takes the place of ${runText(now)}${later}.`,
    options: [YES, NO],
  };
}

/** Reads what the orchestrator sent. Throws with what to fix. */
export function parseAsk(raw: unknown): ModelAsk {
  if (typeof raw !== "object" || raw === null || Array.isArray(raw))
    throw new Error("The model pick must be an object with role, agent and model.");
  const { role, name, agent, model, effort, ...rest } = raw as Record<string, unknown>;
  const extra = Object.keys(rest);
  if (extra.length)
    throw new Error(`The model pick has no field ${extra.join(", ")}. Send role, name, agent, model and effort.`);
  if (role !== "worker" && role !== "reviewer")
    throw new Error("role must be worker or reviewer. Only their models can be changed for one task.");
  const text = (what: string, value: unknown) => {
    if (typeof value !== "string" || !value.trim()) throw new Error(`${what} must be a string that isn't empty.`);
    return value.trim();
  };
  // In any letter case. No two agents' names differ only by it (readAddedAgents).
  const said = text("agent", agent),
    kind = agentKinds().find((k) => k.toLowerCase() === said.toLowerCase());
  if (!kind) throw new Error(`Orbit doesn't run the agent "${said}". It runs ${agentKinds().join(", ")}.`);
  return {
    role,
    agent: kind,
    model: text("model", model),
    ...(name === undefined ? {} : { name: text("name", name) }),
    ...(effort === undefined ? {} : { effort: text("effort", effort) }),
  };
}

/** The worker or reviewer the ask is for. Throws when it has no work left, or when it isn't clear which one is meant. */
export function findSeat<S extends Seat>(seats: S[], { role, name }: ModelAsk, task: string): S {
  const all = seats.filter((s) => s.role === (role === "worker" ? "implement" : "review"));
  if (!all.length) throw new Error(`${task} has no ${role}.`);
  // A worker goes by its build stage's name, and a reviewer by its own.
  const nameOf = (s: S) => (role === "worker" ? s.stage.name : s.label);
  const listed = `Its ${role}s are: ${all.map(nameOf).join(", ")}.`;
  let found = all;
  if (name !== undefined) {
    const said = name.toLowerCase();
    found = all.filter((s) => nameOf(s).toLowerCase() === said);
    // With several review stages a reviewer's name starts with its stage, which can be left off, or be all that's said.
    if (!found.length && role === "reviewer")
      found = all.filter(
        (s) => s.label.toLowerCase() === `${s.stage.name}:${said}`.toLowerCase() || s.stage.name.toLowerCase() === said,
      );
    if (!found.length) throw new Error(`${task} has no ${role} called "${name}". ${listed}`);
  }
  if (found.length > 1)
    throw new Error(
      `${task} has ${all.length} ${role}s, so it isn't clear which one the pick is for. ${listed} Send its name, and ask the user if they didn't say which.`,
    );
  const seat = found[0]!;
  if (!seat.open)
    throw new Error(
      `${seat.who[0]!.toUpperCase()}${seat.who.slice(1)} on ${task} has no work left, so its model can't change.`,
    );
  return seat;
}

/** The ask's model and effort as the agent names them. Throws with what the agent offers when it doesn't offer one. */
export function offeredPick(ask: ModelAsk, offers: AgentOffers): PendingPick["pick"] {
  if ("reason" in offers) throw new Error(offers.reason);
  const find = (what: string, all: Choice[], said: string) => {
    const same = (s: string) => s.toLowerCase() === said.toLowerCase();
    const hit = all.find((c) => same(c.value)) ?? all.find((c) => same(c.name));
    if (hit) return hit.value;
    const list = all.map((c) => (c.name === c.value ? c.value : `${c.value} (${c.name})`)).join(", ");
    throw new Error(
      `${agentLabel(ask.agent)} doesn't offer the ${what} "${said}". ${list ? `It offers: ${list}.` : `It offers no ${what} to pick.`}`,
    );
  };
  return {
    agent: ask.agent,
    model: find("model", offers.models, ask.model),
    ...(ask.effort === undefined ? {} : { effort: find("effort", offers.efforts, ask.effort) }),
  };
}
