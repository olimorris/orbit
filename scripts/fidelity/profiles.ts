import type { AnswerScript } from "./answers.ts";

export type Profile = {
  name: string;
  /** What the run tests, one line. */
  tests: string;
  /** A lifecycle the run switches the task to with `orbit lifecycle`, for a repo with lifecycles:. */
  switchTo?: string;
};

export const PROFILES: Profile[] = [
  { name: "gung-ho", tests: "hands-off, spec delegate, haiku everywhere, one reviewer, maxRisk high, withoutChecks, low token budget" },
  { name: "hands-off-defaults", tests: "autonomy hands-off with nothing else set: the level's switches and the built-in lifecycle" },
  { name: "balanced-defaults", tests: "autonomy balanced with nothing else set: the spec comes to the user, the rest runs" },
  { name: "balanced-plus", tests: "balanced with research and design on, a bun test check, two reviewers on different models, maxRisk low, maxLines" },
  { name: "hands-on-custom", tests: "hands-on with a written lifecycle: report stages, approve on stages, three hooks, merge.protect" },
  { name: "careful-engineer", tests: "hands-on with named lifecycles, the run switched to a non-default one, 3 reviewers, strict merge, hooks, per-stage models and effort, a report stage", switchTo: "thorough" },
];

export const profileNames = () => PROFILES.map((p) => p.name);

export async function loadAnswers(name: string): Promise<AnswerScript> {
  return (await import(`./profiles/${name}/answers.ts`)).default;
}
