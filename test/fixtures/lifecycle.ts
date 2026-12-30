import { defaultWorkflow, type Step, type Workflow } from "../../src/config/workflow.ts";
import type { Stage } from "../../src/config/lifecycle.ts";

/**
 * A workflow a test built by hand, with its stage list built from its fields, as loadWorkflow builds the default. A test
 * that sets its own lifecycle keeps it.
 */
export function withStages(w: Workflow): Workflow {
  if (w.lifecycle !== defaultWorkflow.lifecycle) return w;
  const report = (name: string, step?: Step): Stage[] =>
    step ? [{ kind: "report", name, ...step, advance: "auto" }] : [];
  return {
    ...w,
    lifecycle: [
      { kind: "spec", name: "spec", ...w.spec },
      ...report("research", w.research),
      ...report("design", w.design),
      { kind: "build", name: "build", ...w.implement, checks: [], advance: "auto" },
      {
        kind: "review",
        name: "review",
        reviewers: w.reviewers,
        fallback: w.reviewFallback,
        maxReviews: w.maxReviews,
        checks: [],
        advance: "auto",
      },
      { kind: "merge", name: "merge", policy: w.merge },
    ],
  };
}
