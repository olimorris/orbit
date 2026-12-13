/** A message waiting on the user, as `ratchet status --json` lists it. */
export type Waiting = { id: string; task: string; kind?: string; title: string; body?: string; choices: string[] };

/** What the harness does with a waiting message. */
export type Answer = { type: "decide"; choice: string } | { type: "reply"; text: string };

/** The choices that move a task toward its PR, best first. Never reject, drop, stop or "leave it". */
export const FORWARD = ["approve", "open PR anyway", "merge", "retry", "run checks again"];

/** The words sent to a question that has no choices (an orchestrator or spec question). */
export const FIXED_REPLY = "Use your best judgment and carry on. Make the change the task asks for and nothing more.";

/**
 * The fixed policy for every message that needs the user. A message with choices gets the first forward one it offers.
 * One with none (a question) gets FIXED_REPLY. A message that only offers backward choices gets a reply, never a reject.
 * Each answer counts as one human intervention, in both arms.
 */
export function answerFor(m: Pick<Waiting, "choices">): Answer {
  const pick = FORWARD.find((f) => m.choices.some((c) => c.toLowerCase() === f.toLowerCase()));
  if (pick) return { type: "decide", choice: m.choices.find((c) => c.toLowerCase() === pick.toLowerCase())! };
  return { type: "reply", text: FIXED_REPLY };
}
