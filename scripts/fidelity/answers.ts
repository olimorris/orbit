/** A message waiting on the user, as `orbit wait --json` lists it. */
export type Waiting = { id: string; task: string; kind?: string; stage?: string; from?: string; title: string; body?: string; choices: string[] };

/** What the harness does with a waiting message. */
export type Answer = { type: "decide"; choice: string } | { type: "reply"; text: string };

/** One line of a profile's answer script. The first rule whose `when` is true answers. */
export type Rule = { name: string; when: (m: Waiting) => boolean; answer: (m: Waiting) => Answer };

/** A profile's answer script: its own rules first, then the shared forward policy. */
export type AnswerScript = { rules: Rule[] };

/** The choices that move a task toward its PR, best first. Never reject, drop or stop. */
export const FORWARD = ["approve", "open PR anyway", "merge", "retry", "run checks again"];

/** What a question with no choices gets. */
export const FIXED_REPLY = "Use your best judgment and carry on. Make the change the task asks for and nothing more.";

const has = (m: Waiting, c: string) => m.choices.find((x) => x.toLowerCase() === c.toLowerCase());

/** Rule helper: answer any message that offers `choice` and whose title matches. */
export const pick = (name: string, title: RegExp, choice: string): Rule => ({ name, when: (m) => title.test(m.title) && !!has(m, choice), answer: (m) => ({ type: "decide", choice: has(m, choice)! }) });

/** The shared policy: the first forward choice the message offers, else a fixed reply. */
export const forward: Rule = {
  name: "forward",
  when: () => true,
  answer: (m) => {
    const f = FORWARD.find((c) => has(m, c));
    return f ? { type: "decide", choice: has(m, f)! } : { type: "reply", text: FIXED_REPLY };
  },
};

/** The answer for a message and the name of the rule that gave it. */
export function answerFor(script: AnswerScript, m: Waiting): { rule: string; answer: Answer } {
  const r = [...script.rules, forward].find((x) => x.when(m))!;
  return { rule: r.name, answer: r.answer(m) };
}
