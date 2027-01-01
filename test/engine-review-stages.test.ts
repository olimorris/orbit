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
          if (!text.includes("CHANGE NOTHING"))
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
  const thread: string[] = [];
  const h = harness(repo, agents, 3, undefined, {}, forge, thread, workflow);
  const create = () => h.engine.createTask({ title: "Add a", brief: "x", owned: ["src"] });
  const saved = async () => (await h.store.load("T1"))!;
  const verdicts = async (file = "review.json") => JSON.parse((await h.store.read("T1", file))!) as any;
  const card = (kind: string) => h.cards.findLast((c) => c.id.startsWith(`T1-${kind}-`))!;
  return { ...h, repo, thread, said, prompts, opened, merged, create, saved, verdicts, card };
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
  expect(t.overruled).toBeUndefined();
  expect(t.reviewsRanOut).toEqual([{ stage: "security", reviews: 1, lastPassed: false, changedAfter: true }]);
  expect(t.risk).toBe("medium");
  expect(t.gate!.reasons.map((r) => r.why)).toEqual(["reviews-ran-out"]);
  expect(h.merged).toEqual([]);
});

test("each review stage counts its own reviews, and the last one past its cap goes to merge", async () => {
  const h = await reviews(lifecycle(reviewStage("security", 2), reviewStage("code", 1)), { code: [["changes"]] });
  await h.create();
  await h.reach("T1", "done");
  expect(h.said).toEqual(["worker", "security", "code", "worker", "security"]);
  // The security stage's second review came after the fix. What the worker did since the code stage's review is still known.
  expect((await h.saved()).reviewsRanOut).toEqual([
    { stage: "code", reviews: 1, lastPassed: false, changedAfter: true },
  ]);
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

// A task's last review is announced, and its held PR offers one more (`review again`).

const LAST_REVIEW = "T1: This is the task's last review. Changes after it won't be reviewed unless you allow another.";
const lastReviewLines = (h: { thread: string[] }) => h.thread.filter((line) => line.includes("the task's last review"));
const heldCards = (h: { cards: { id: string }[] }) => h.cards.filter((c) => c.id.startsWith("T1-merge-")).length;
const HELD_ACTIONS: [string, string, string] = ["merge", "leave it", "review again"];

/** A task with one review stage, its PR held because its only review wanted changes and the worker then fixed them. */
async function outOfReviews(says: Said[]) {
  const stages = lifecycle(reviewStage("review", 1));
  const h = await reviews(stages, { review: [["changes"], ...says] }, { remote: true });
  await h.create();
  await until(() => heldCards(h) === 1);
  return { ...h, stages };
}

test("the line before the last review shows once, before its verdicts, and the orchestrator hears without being woken", async () => {
  const h: Awaited<ReturnType<typeof reviews>> = await reviews(
    lifecycle(reviewStage("review", 2)),
    { review: [["changes"]] },
    { remote: true, stuck: () => void linesAtTurn.push(lastReviewLines(h).length) as undefined },
  );
  /** How many times the line had shown as each agent's turn started. */
  const linesAtTurn: number[] = [];
  await h.create();
  await h.reach("T1", "done");
  expect(h.said).toEqual(["worker", "review", "worker", "review"]);
  expect(linesAtTurn).toEqual([0, 0, 0, 1]);
  expect(lastReviewLines(h)).toEqual([LAST_REVIEW]);
  const news = h.updates.filter((u) => u.includes("is starting its last review"));
  expect(news).toHaveLength(1);
  expect(news[0]).toStartWith("T1 is starting its last review.");
});

test("with several review stages, the line names the one whose last review it is", async () => {
  const h = await reviews(lifecycle(reviewStage("security", 1), reviewStage("code")), {}, { remote: true });
  await h.create();
  await h.reach("T1", "done");
  expect(lastReviewLines(h)).toEqual([
    "T1: This is the task's last review at the security stage. Changes after it won't be reviewed there unless you allow another.",
  ]);
});

test("a last review that a restart or a retry starts again isn't announced twice", async () => {
  const stages = lifecycle(reviewStage("review", 1));
  let stuck: string | undefined = "review";
  const h = await reviews(stages, {}, { stuck: () => stuck });
  await h.create();
  await h.reach("T1", "blocked");
  expect(lastReviewLines(h)).toHaveLength(1);
  h.engine.closeAll();
  await h.store.save({ ...(await h.saved()), status: "working", note: undefined });
  const next = await reviews(stages, {}, { repo: h.repo });
  await next.engine.resume();
  await next.reach("T1", "done");
  expect(next.said).toEqual(["review"]);
  expect(lastReviewLines(next)).toEqual([]);
});

test("one more review that passes starts with the reviewers and lets the gate merge the PR", async () => {
  const h = await outOfReviews([["approve"]]);
  expect(h.card("merge").actions).toEqual(HELD_ACTIONS);
  const before = await h.saved();
  await h.engine.decide(h.card("merge").id, "again");
  await h.reach("T1", "done");
  expect(h.said).toEqual(["worker", "review", "worker", "review"]);
  const t = await h.saved();
  expect(t.reviewsRanOut).toBeUndefined();
  expect(t).toMatchObject({ extraReviews: 1, reviews: 2, rounds: before.rounds! });
  expect(t.sentBack).toBe(before.sentBack);
  expect(h.merged).toHaveLength(1);
  // The extra review is a last one too.
  expect(lastReviewLines(h)).toEqual([LAST_REVIEW, LAST_REVIEW]);
  expect(h.updates).toContain("The user allowed one more review of T1.");
});

test("when the extra review runs out again, the PR is held and offers another", async () => {
  const h = await outOfReviews([["changes"]]);
  await h.engine.decide(h.card("merge").id, "again");
  await until(() => heldCards(h) === 2);
  expect(h.said).toEqual(["worker", "review", "worker", "review", "worker"]);
  expect(h.card("merge").actions).toEqual(HELD_ACTIONS);
  expect(h.card("merge").summary).toContain("the task has had 2 reviews, the most it can have");
  expect((await h.saved()).rounds).toBe(2);
});

test("the extra review gives every review stage one more, from the first", async () => {
  const h = await reviews(
    lifecycle(reviewStage("security", 1), reviewStage("code", 1)),
    { code: [["changes"]] },
    { remote: true },
  );
  await h.create();
  await until(() => heldCards(h) === 1);
  expect((await h.saved()).reviewsRanOut!.map((s) => s.stage)).toEqual(["security", "code"]);
  await h.engine.decide(h.card("merge").id, "again");
  await h.reach("T1", "done");
  expect(h.said).toEqual(["worker", "security", "code", "worker", "security", "code"]);
  expect(h.merged).toHaveLength(1);
});

test("one press allows one review, and a stale message allows none", async () => {
  const h = await outOfReviews([["approve"]]);
  const { id } = h.card("merge");
  await Promise.all([h.engine.decide(id, "again"), h.engine.decide(id, "again")]);
  await h.reach("T1", "done");
  await h.engine.decide(id, "again");
  expect(await h.saved()).toMatchObject({ status: "done", extraReviews: 1, reviews: 2 });
  expect(h.said).toHaveLength(4);
});

test("a restart keeps the held PR's message, its reason and its third action", async () => {
  const h = await outOfReviews([]);
  h.engine.closeAll();
  const next = await reviews(h.stages, {}, { repo: h.repo });
  await next.engine.resume();
  await until(() => heldCards(next) === 1);
  expect(next.card("merge").actions).toEqual(HELD_ACTIONS);
  expect(next.card("merge").summary).toBe(h.card("merge").summary);
});

test("a send-back after the last review gets no review, and a round that changes nothing doesn't hide an earlier change", async () => {
  const h = await outOfReviews([]);
  const record = await h.saved();
  await h.engine.sendBack("T1", "CHANGE NOTHING.");
  await until(() => heldCards(h) === 2);
  expect(h.said).toEqual(["worker", "review", "worker", "worker"]);
  const t = await h.saved();
  expect(t.extraReviews).toBeUndefined();
  expect(t.reviewsRanOut).toEqual(record.reviewsRanOut);
  expect(t.reviewsRanOut![0]!.changedAfter).toBe(true);
});

test("a PR you opened past the reviewers has no third action, and answering with one does nothing", async () => {
  const h = await reviews(
    lifecycle(reviewStage("review")),
    { review: [["changes"], ["changes"], ["changes"]] },
    { remote: true },
  );
  await h.create();
  await h.reach("T1", "needs-you");
  await h.engine.decide(h.card("review").id, "approve");
  await until(() => heldCards(h) === 1);
  expect(h.card("merge").actions).toEqual(["merge", "leave it"]);
  await h.engine.decide(h.card("merge").id, "again");
  expect(await h.saved()).toMatchObject({ stage: "merge", status: "needs-you" });
  expect((await h.saved()).extraReviews).toBeUndefined();
});
