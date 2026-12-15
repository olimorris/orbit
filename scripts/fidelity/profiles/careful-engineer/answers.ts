import { pick, type AnswerScript } from "../../answers.ts";

/** Careful engineer: every stage with advance: approve comes to the user. Approve each, open the PR anyway if asked. */
export default { rules: [pick("approve a stage", /./, "approve"), pick("open the PR anyway", /./, "open PR anyway")] } satisfies AnswerScript;
