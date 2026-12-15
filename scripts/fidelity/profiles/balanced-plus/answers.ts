import { pick, type AnswerScript } from "../../answers.ts";

/** Balanced plus: approve the spec, rerun checks when a stop offers it, otherwise open the PR anyway. */
export default { rules: [pick("approve the spec", /spec/i, "approve"), pick("run checks again", /check/i, "run checks again"), pick("open the PR anyway", /./, "open PR anyway")] } satisfies AnswerScript;
