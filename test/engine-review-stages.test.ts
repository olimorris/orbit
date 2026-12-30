// Several review stages, or none (ADR 0022). Each test sets its own list.
import { expect, test } from "bun:test";
import { $ } from "bun";
import { join } from "node:path";
import { type StartAgent } from "../src/tasks/engine.ts";
import { defaultWorkflow, type Workflow } from "../src/config/workflow.ts";
import type { Stage as LifecycleStage } from "../src/config/lifecycle.ts";
import { UsageLimitError } from "../src/acp/limits.ts";
import { callTool } from "./fixtures/stage.ts";
import { githubOrigin } from "./fixtures/origin.ts";
import { setUpEngine, until, offline, tempRepo, fakeAgents, harness } from "./fixtures/engine.ts";
import { initBare } from "./repo.ts";
import { tempDir } from "./temp.ts";

setUpEngine();

// Several review stages, or none (ADR 0022). Each test sets its own list.
const reviewStage = (name: string, maxReviews = 3): LifecycleStage => ({
  kind: "review",
  name,
  reviewers: [{ agent: "claude", model: name }],
  maxReviews,
  checks: [],
  advance: "auto",
});
const lifecycle = (...reviews: LifecycleStage[]): LifecycleStage[] => [
  { ...defaultWorkflow.lifecycle[0]!, advance: "auto" } as LifecycleStage,
  defaultWorkflow.lifecycle.find((s) => s.kind === "build")!,
  ...reviews,
  defaultWorkflow.lifecycle.at(-1)!,
];

type Said = ["approve" | "changes", ("low" | "medium" | "high")?];

/** says: each review stage's verdicts, in the order it gives them. Past the last, it approves. */
async function reviews(
  stages: LifecycleStage[],
  says: Record<string, Said[]> = {},
  o: { remote?: boolean; repo?: string; stuck?: () => string | undefined } = {},
) {
  const repo = o.repo ?? (await tempRepo());
  const opened: { body: string; after: number }[] = [];
  const merged: string[] = [];
  let forge = offline;
  if (o.remote) {
    const remote = tempDir("orbit-remote-");
    await initBare(remote);
    await githubOrigin(repo, remote);
    await $`git push -q origin main`.cwd(repo).quiet();
    forge = {
      ...offline,
      open: async (_cwd, _branch, _title, body) => {
        opened.push({ body, after: said.length });
        return "https://example.test/pr/1";
      },
      view: async () => ({ state: "OPEN", sha: "abc123", base: "main", checks: [] }),
      required: async () => [],
      merge: async (_repo, pr) => {
        merged.push(pr);
        return undefined;
      },
    };
  }
  /** Each worker or reviewer turn, as "worker" or its stage. */
  const said: string[] = [];
  const prompts: string[] = [];
  let writes = 0;
  const inner = fakeAgents({ write: () => ["src/a.ts"] });
  const agents: StartAgent = async (s) => {
    if (!s.instructions?.includes("You are a worker") && !s.instructions?.includes("You are a reviewer"))
      return inner(s);
    const who = s.instructions.includes("You are a reviewer") ? s.model! : "worker";
    return {
      async prompt(text: string) {
        if (o.stuck?.() === who) throw new UsageLimitError("claude", "You've hit your 5-hour limit");
        said.push(who);
        prompts.push(text);
        if (who === "worker") {
          await $`mkdir -p ${join(s.cwd, "src")} && echo ${++writes} >> ${join(s.cwd, "src/a.ts")}`;
          await callTool(s, "submit_build", { summary: "Done." });
        } else {
          const [verdict, risk] = says[who]?.shift() ?? ["approve"];
          await callTool(s, "submit_verdict", {
            verdict,
            risk: risk ?? "low",
            summary: `${who} says ${verdict}`,
            findings: verdict === "changes" ? [`${who} finding`] : [],
          });
        }
        s.onEvent({ kind: "done", stopReason: "end_turn" });
      },
      async cancel() {},
      close() {},
    };
  };
  const workflow: Partial<Workflow> = {
    lifecycle: stages,
    merge: { ...defaultWorkflow.merge, maxRisk: "high", withoutChecks: true },
  };
  const h = harness(repo, agents, 3, undefined, {}, forge, [], workflow);
  const create = () => h.engine.createTask({ title: "Add a", brief: "x", owned: ["src"] });
  const saved = async () => (await h.store.load("T1"))!;
  const verdicts = async (file = "review.json") => JSON.parse((await h.store.read("T1", file))!) as any;
  const card = (kind: string) => h.cards.findLast((c) => c.id.startsWith(`T1-${kind}-`))!;
  return { ...h, repo, said, prompts, opened, merged, create, saved, verdicts, card };
}

test("two review stages run in list order, and the PR opens only once both pass", async () => {
  const h = await reviews(lifecycle(reviewStage("security"), reviewStage("code")), {}, { remote: true });
  await h.create();
  await h.reach("T1", "done");
  expect(h.said).toEqual(["worker", "security", "code"]);
  expect(h.opened.map((p) => p.after)).toEqual([3]);
  expect(h.opened[0]!.body).toContain("- security:claude/security: approve");
  expect(h.opened[0]!.body).toContain("- code:claude/code: approve");
  expect(h.merged).toHaveLength(1);
  expect(Object.keys((await h.saved()).models!)).toEqual(["spec", "build", "security", "code"]);
  expect((await h.verdicts("verdicts-code.json")).verdicts.map((v: any) => v.reviewer)).toEqual(["code:claude/code"]);
});

test("a fix for the second review stage goes to the worker, then the first stage reviews again before the second", async () => {
  const h = await reviews(lifecycle(reviewStage("security"), reviewStage("code")), { code: [["changes"]] });
  await h.create();
  await h.reach("T1", "done");
  expect(h.said).toEqual(["worker", "security", "code", "worker", "security", "code"]);
  expect(h.prompts[3]).toContain("code finding");
  expect(await h.saved()).toMatchObject({ rounds: 1, reviews: 4 });
});

test("fix rounds are shared by every review stage, and past them the task needs you", async () => {
  const h = await reviews(lifecycle(reviewStage("security"), reviewStage("code")), {
    security: [["changes"]],
    code: [["changes"], ["changes"]],
  });
  await h.create();
  await h.reach("T1", "needs-you");
  expect(h.said).toEqual(["worker", "security", "worker", "security", "code", "worker", "security", "code"]);
  expect(await h.saved()).toMatchObject({ rounds: 2, stage: "review", step: "code" });
});

test("the task's risk is the highest any review stage gave", async () => {
  for (const [security, code] of [
    ["low", "high"],
    ["high", "low"],
  ] as const) {
    const h = await reviews(lifecycle(reviewStage("security"), reviewStage("code")), {
      security: [["approve", security]],
      code: [["approve", code]],
    });
    await h.create();
    await h.reach("T1", "done");
    expect((await h.saved()).risk).toBe("high");
  }
});

test("with no review stage, a built task goes to merge and its PR is held for you", async () => {
  const h = await reviews(lifecycle(), {}, { remote: true });
  await h.create();
  await h.reach("T1", "needs-you");
  const t = await h.saved();
  expect(t.stage).toBe("merge");
  expect(t.gate!.reasons.map((r) => r.why)).toContain("no-review");
  expect(h.said).toEqual(["worker"]);
  expect(h.merged).toEqual([]);
  await until(() => h.updates.some((u) => u.includes("T1 had no review and its PR is open")));
});

test("a review stage past its maxReviews doesn't judge again, holds the PR, and the next stage still runs", async () => {
  const h = await reviews(
    lifecycle(reviewStage("security", 1), reviewStage("code")),
    { security: [["changes", "medium"]] },
    { remote: true },
  );
  await h.create();
  await h.reach("T1", "needs-you");
  expect(h.said).toEqual(["worker", "security", "worker", "code"]);
  const t = await h.saved();
  expect(t.overruled).toContain("the security stage's maxReviews is 1");
  expect(t.risk).toBe("medium");
  expect(t.gate!.reasons.map((r) => r.why)).toEqual(["overruled"]);
  expect(h.merged).toEqual([]);
});

test("each review stage counts its own reviews, and the last one past its cap goes to merge", async () => {
  const h = await reviews(lifecycle(reviewStage("security", 2), reviewStage("code", 1)), { code: [["changes"]] });
  await h.create();
  await h.reach("T1", "done");
  expect(h.said).toEqual(["worker", "security", "code", "worker", "security"]);
  expect((await h.saved()).overruled).toContain("the code stage's maxReviews is 1");
});

test("an overrule acts on the review stage the task stopped at, and the later stages still review", async () => {
  const h = await reviews(lifecycle(reviewStage("security"), reviewStage("code")), {
    security: [["changes"], ["changes"], ["changes", "medium"]],
  });
  await h.create();
  await h.reach("T1", "needs-you");
  expect((await h.saved()).step).toBe("security");
  await expect(h.engine.overrule("T1", "code:claude/code", "No")).rejects.toThrow(
    "Its reviewers are security:claude/security",
  );
  await h.engine.overrule("T1", "security:claude/security", "Not in the spec");
  await h.reach("T1", "done");
  expect(h.said.at(-1)).toBe("code");
  const t = await h.saved();
  expect(t.overruled).toBe("security:claude/security overruled: Not in the spec");
  expect(t.risk).toBe("medium");
  expect((await h.verdicts()).map((v: any) => v.verdict)).toEqual(["changes", "approve"]);
});

test("opening the PR for you takes every review stage's latest verdicts", async () => {
  const h = await reviews(
    lifecycle(reviewStage("security"), reviewStage("code")),
    { security: [["approve", "high"]], code: [["changes"], ["changes"], ["changes"]] },
    { remote: true },
  );
  await h.create();
  await h.reach("T1", "needs-you");
  // The later rounds' security reviews said low.
  expect((await h.verdicts()).map((v: any) => v.reviewer)).toEqual(["security:claude/security", "code:claude/code"]);
  await h.engine.decide(h.card("review").id, "approve");
  await until(() => h.opened.length === 1);
  expect(h.opened[0]!.body).toContain("security:claude/security: approve");
  expect(h.opened[0]!.body).toContain("code:claude/code: changes");
});

test("a retry of a task blocked in the second review stage resumes there", async () => {
  let stuck: string | undefined = "code";
  const h = await reviews(lifecycle(reviewStage("security"), reviewStage("code")), {}, { stuck: () => stuck });
  await h.create();
  await h.reach("T1", "blocked");
  stuck = undefined;
  await h.engine.decide(h.card("blocked").id, "approve");
  await h.reach("T1", "done");
  expect(h.said).toEqual(["worker", "security", "code"]);
});

test("a restart in the second review stage resumes there", async () => {
  const stages = lifecycle(reviewStage("security"), reviewStage("code"));
  let stuck: string | undefined = "code";
  const h = await reviews(stages, {}, { stuck: () => stuck });
  await h.create();
  await h.reach("T1", "blocked");
  h.engine.closeAll();
  // As a quit leaves it: still working in review.
  await h.store.save({ ...(await h.saved()), status: "working", note: undefined });
  const next = await reviews(stages, {}, { repo: h.repo });
  await next.engine.resume();
  await next.reach("T1", "done");
  expect(next.said).toEqual(["code"]);
});

test("a fix after a later review stage reruns the first, without building the stages in between again", async () => {
  const [spec, build, merge] = lifecycle() as [LifecycleStage, LifecycleStage, LifecycleStage];
  const second = { ...build, name: "polish" } as LifecycleStage;
  const h = await reviews([spec, build, reviewStage("security"), second, reviewStage("code"), merge], {
    code: [["changes"]],
  });
  await h.create();
  await h.reach("T1", "done");
  expect(h.said).toEqual(["worker", "security", "worker", "code", "worker", "security", "code"]);
});
