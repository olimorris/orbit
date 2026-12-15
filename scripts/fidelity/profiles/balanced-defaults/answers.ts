import { pick, type AnswerScript } from "../../answers.ts";

/** Balanced: the spec comes to the user and the PR is theirs to merge. Approve the spec, open the PR if asked. */
export default { rules: [pick("approve the spec", /spec/i, "approve"), pick("open the PR anyway", /./, "open PR anyway")] } satisfies AnswerScript;
