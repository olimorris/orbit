// A worker's or reviewer's usage limit, and Antigravity's quota message.
import { killAgents, startAgent } from "../src/acp/session.ts";
import { expect, onTestFinished, test } from "bun:test";
import { type StartAgent } from "../src/tasks/engine.ts";
import { type Workflow } from "../src/config/workflow.ts";
import { UsageLimitError } from "../src/acp/limits.ts";
import { verdictArgs } from "./fixtures/stage.ts";
import {
  setUpEngine,
  until,
  offline,
  tempRepo,
  fakeAgents,
  harness,
  waiting,
  withFallback,
  bothFailed,
} from "./fixtures/engine.ts";

setUpEngine();

test("a worker that hits the usage limit waits for its reset and says why", async () => {
  const repo = await tempRepo();
  const h = harness(repo, fakeAgents({ write: [], limited: true }));
  await h.engine.createTask({ title: "Add a", brief: "x", owned: ["src"] });
  await h.engine.decide(await h.specCard("T1"), "approve");
  expect(await waiting(h)).toMatchObject({
    stage: "build",
    status: "queued",
    note: expect.stringMatching(/^Claude is out of quota until .*\d\d:\d\d$/),
  });
  await until(() => !!h.cards.at(-1)?.title.includes("out of quota"));
});

test("a quota stop blocks the task as a usage limit, naming the agent, with no reminder", async () => {
  let turns = 0;
  const base = fakeAgents({ write: [] });
  const agents: StartAgent = async (o) =>
    o.role !== "implement"
      ? base(o)
      : {
          async prompt() {
            turns++;
            throw new UsageLimitError("codex", "Quota exceeded. Check your plan and billing details.");
          },
          async cancel() {},
          close() {},
        };
  const h = harness(await tempRepo(), agents);
  await h.engine.createTask({ title: "Add a", brief: "x", owned: ["src"] });
  await h.engine.decide(await h.specCard("T1"), "approve");
  await h.reach("T1", "blocked");
  expect(h.tasks.get("T1")?.note).toBe("Codex usage limit: Quota exceeded. Check your plan and billing details.");
  expect(turns).toBe(1);
});

const TIMED = "You've hit your 5-hour limit · resets 12:40pm",
  UNTIMED = "You've hit your 5-hour limit";
/** Reviewers on claude are out of usage. The fallback, codex, hands in a verdict unless it's out too, with no reset time. */
function limitedReviewers(spareLimited = false, limit = TIMED) {
  const base = fakeAgents({ write: ["src/a.ts"] });
  const opened: { agent?: string; model?: string; access?: string; prompt: string }[] = [];
  const agents: StartAgent = async (o) => {
    const real = await base(o);
    if (o.role !== "review") return real;
    return {
      ...real,
      async prompt(text: string) {
        opened.push({ agent: o.agent, model: o.model, access: o.access, prompt: text });
        if (o.agent === "claude") throw new UsageLimitError("claude", limit);
        if (spareLimited) throw new UsageLimitError("codex", "Quota exceeded.");
        return real.prompt(text);
      },
    };
  };
  return { agents, opened };
}

test("a reviewer on its usage limit is handed to the fallback, whose verdict counts as its own", async () => {
  const { agents, opened } = limitedReviewers();
  const thread: string[] = [];
  const h = harness(await tempRepo(), agents, 3, undefined, {}, offline, thread, withFallback);
  await h.engine.createTask({ title: "Add a", brief: "x", owned: ["src"] });
  await h.engine.decide(await h.specCard("T1"), "approve");
  await until(() => h.tasks.get("T1")?.status === "done");
  expect(opened.map((o) => o.agent)).toEqual(["claude", "codex"]);
  expect(opened[1]).toMatchObject({ access: "read-only", prompt: opened[0]!.prompt });
  expect(thread).toContain("T1: Review by claude/opus: usage limit, handed to codex");
  expect(JSON.parse((await h.store.read("T1", "review.json"))!)).toMatchObject([
    { reviewer: "claude/opus", verdict: "approve" },
  ]);
});

for (const [spare, limit] of [
  [true, TIMED],
  [true, UNTIMED],
  [false, TIMED],
  [false, UNTIMED],
] as const) {
  const ends = limit === TIMED ? "waits for the reset" : "blocks the task, as no limit has a time";
  test(`a reviewer on its usage limit with ${spare ? "a limited fallback" : "no fallback"} ${ends}`, async () => {
    const { agents, opened } = limitedReviewers(true, limit);
    const h = harness(
      await tempRepo(),
      agents,
      3,
      undefined,
      {},
      offline,
      [],
      spare ? withFallback : { reviewers: withFallback.reviewers },
    );
    await h.engine.createTask({ title: "Add a", brief: "x", owned: ["src"] });
    await h.engine.decide(await h.specCard("T1"), "approve");
    if (limit === TIMED) expect((await waiting(h)).note).toStartWith("Claude is out of quota until ");
    else
      expect((await h.reach("T1", "blocked")).note).toBe(
        spare
          ? bothFailed(`claude/opus hit its usage limit: ${UNTIMED}`, "codex hit its usage limit: Quota exceeded.")
          : `Claude usage limit: ${UNTIMED}`,
      );
    expect(opened.map((o) => o.agent)).toEqual(spare ? ["claude", "codex"] : ["claude"]);
  });
}

/** Reviewers on claude fail as their session starts, before any prompt. So does the fallback, codex, when spareLimited is set. */
function limitedStarts(error: () => Error = () => new UsageLimitError("claude", TIMED), spareLimited = false) {
  const base = fakeAgents({ write: ["src/a.ts"] });
  const started: (string | undefined)[] = [],
    prompted: (string | undefined)[] = [];
  const agents: StartAgent = async (o) => {
    if (o.role !== "review") return base(o);
    started.push(o.agent);
    if (o.agent === "claude") throw error();
    if (spareLimited) throw new UsageLimitError("codex", "Quota exceeded.");
    const real = await base(o);
    return {
      ...real,
      async prompt(text: string) {
        prompted.push(o.agent);
        return real.prompt(text);
      },
    };
  };
  return { agents, started, prompted };
}

// The supervisor passes a start's error on as plain text, so both forms count.
for (const [form, error] of [
  ["", undefined],
  [", as the supervisor's plain text", () => new Error("Claude usage limit: You've hit your 5-hour limit")],
] as const)
  test(`a reviewer that hits its usage limit while starting is handed to the fallback${form}`, async () => {
    const { agents, started, prompted } = limitedStarts(error);
    const thread: string[] = [];
    const h = harness(await tempRepo(), agents, 3, undefined, {}, offline, thread, withFallback);
    await h.engine.createTask({ title: "Add a", brief: "x", owned: ["src"] });
    await h.engine.decide(await h.specCard("T1"), "approve");
    await h.reach("T1", "done");
    expect(started).toEqual(["claude", "codex"]);
    expect(prompted).toEqual(["codex"]);
    expect(thread.filter((l) => l.includes("usage limit"))).toEqual([
      "T1: Review by claude/opus: usage limit, handed to codex",
    ]);
    expect(JSON.parse((await h.store.read("T1", "review.json"))!)).toMatchObject([
      { reviewer: "claude/opus", verdict: "approve" },
    ]);
  });

for (const [spare, limit] of [
  [true, TIMED],
  [true, UNTIMED],
  [false, TIMED],
  [false, UNTIMED],
] as const) {
  const ends = limit === TIMED ? "waits for the reset" : "blocks the task, as no limit has a time";
  test(`a reviewer that hits its usage limit while starting, with ${spare ? "a limited fallback" : "no fallback"}, ${ends}`, async () => {
    const { agents, started } = limitedStarts(() => new UsageLimitError("claude", limit), true);
    const h = harness(
      await tempRepo(),
      agents,
      3,
      undefined,
      {},
      offline,
      [],
      spare ? withFallback : { reviewers: withFallback.reviewers },
    );
    await h.engine.createTask({ title: "Add a", brief: "x", owned: ["src"] });
    await h.engine.decide(await h.specCard("T1"), "approve");
    if (limit === TIMED) expect((await waiting(h)).note).toStartWith("Claude is out of quota until ");
    else
      expect((await h.reach("T1", "blocked")).note).toBe(
        spare
          ? bothFailed(`claude/opus hit its usage limit: ${UNTIMED}`, "codex hit its usage limit: Quota exceeded.")
          : `Claude usage limit: ${UNTIMED}`,
      );
    expect(started).toEqual(spare ? ["claude", "codex"] : ["claude"]);
  });
}

const QUOTA =
  "⚠ Individual quota reached. Please upgrade your subscription to increase your limits. Resets in 1h8m14s.";
/** An Antigravity reviewer in a real session, over the fake ACP v1 agent, with a fallback that approves. env picks what the agent does. */
function quotaReviewer(env: Record<string, string>) {
  onTestFinished(killAgents);
  const base = fakeAgents({ write: ["src/a.ts"] });
  const started: (string | undefined)[] = [];
  let prompts = 0;
  const agents: StartAgent = async (o) => {
    if (o.role !== "review") return base(o);
    started.push(o.agent);
    if (o.agent !== "antigravity") return base(o);
    const s = await startAgent({
      ...o,
      env,
      command: ["bun", new URL("./fixtures/fake-agent-v1.ts", import.meta.url).pathname],
    });
    return {
      ...s,
      prompt: (text: string) => {
        prompts++;
        return s.prompt(text);
      },
    };
  };
  return { agents, started, prompts: () => prompts };
}
const agyReview = { reviewers: [{ agent: "antigravity" as const }] };
const runQuota = async (
  env: Record<string, string>,
  workflow: Partial<Workflow>,
  status: "done" | "waiting" | "blocked",
) => {
  const r = quotaReviewer(env);
  const thread: string[] = [];
  const h = harness(await tempRepo(), r.agents, 3, undefined, {}, offline, thread, workflow);
  await h.engine.createTask({ title: "Add a", brief: "x", owned: ["src"] });
  await h.engine.decide(await h.specCard("T1"), "approve");
  await (status === "waiting" ? waiting(h) : h.reach("T1", status));
  return { ...r, h, thread, task: h.tasks.get("T1")! };
};

for (const [when, env, prompts] of [
  ["ends its review with the quota message", { FAKE_SAYS: QUOTA }, 1],
  ["ends its review with the quota message after other text", { FAKE_SAYS: `I'll read the diff.\n${QUOTA}` }, 1],
  ["answers the guard check with the quota message", { FAKE_HOOK: "quota", FAKE_SAYS: QUOTA }, 0],
] as const) {
  test(`an Antigravity reviewer that ${when} is handed to the fallback straight away`, async () => {
    const r = await runQuota(env, { ...agyReview, reviewFallback: withFallback.reviewFallback }, "done");
    expect(r.started).toEqual(["antigravity", "codex"]);
    expect(r.prompts()).toBe(prompts);
    expect(r.thread.filter((l) => l.includes("usage limit"))).toEqual([
      "T1: Review by antigravity: usage limit, handed to codex",
    ]);
    expect(r.thread.filter((l) => l.includes("guard"))).toEqual([]);
    expect(r.task.rounds ?? 0).toBe(0);
    expect(JSON.parse((await r.h.store.read("T1", "review.json"))!)).toMatchObject([
      { reviewer: "antigravity", verdict: "approve" },
    ]);
  });

  test(`with no fallback, an Antigravity reviewer that ${when} waits for the reset, and the guard isn't named`, async () => {
    const r = await runQuota(env, agyReview, "waiting");
    expect(r.task.note).toMatch(/^Antigravity is out of quota until (\w+ \d+ \w+ )?\d\d:\d\d$/);
    expect(JSON.stringify([r.h.cards, r.thread])).not.toContain("guard");
    expect(r.started).toEqual(["antigravity"]);
    expect(r.prompts()).toBe(prompts);
  });
}

test("an Antigravity reviewer that fails its guard check is handed to the fallback at once, and blocks the task with none", async () => {
  const why =
    "Orbit couldn't prove that Antigravity's guard hook is running, so it won't start the session: a write it should have refused went through.";
  const r = await runQuota(
    { FAKE_HOOK: "skip" },
    { ...agyReview, reviewFallback: withFallback.reviewFallback },
    "done",
  );
  expect(r.started).toEqual(["antigravity", "codex"]);
  expect(r.prompts()).toBe(0);
  expect(r.thread.filter((l) => l.includes("handed to"))).toEqual([
    `T1: Review by antigravity: guard check failed, handed to codex: ${why}`,
  ]);
  const alone = await runQuota({ FAKE_HOOK: "skip" }, agyReview, "blocked");
  expect(alone.task.note).toBe(why);
  expect(alone.started).toEqual(["antigravity"]);
});

for (const [how, says] of [
  ["mentions the quota message", `I checked that "quota reached" is matched: "${QUOTA}".`],
  ["ends with the quota message", QUOTA],
] as const) {
  test(`an Antigravity review that hands in a verdict and ${how} is accepted`, async () => {
    const findings = ["src/a.ts:1 says quota reached"];
    const r = await runQuota(
      { FAKE_SUBMIT: JSON.stringify(verdictArgs("approve", { findings })), FAKE_SAYS: says },
      { ...agyReview, reviewFallback: withFallback.reviewFallback },
      "done",
    );
    expect(r.started).toEqual(["antigravity"]);
    expect(r.prompts()).toBe(1);
    expect(JSON.parse((await r.h.store.read("T1", "review.json"))!)).toMatchObject([
      { reviewer: "antigravity", verdict: "approve", findings },
    ]);
  });
}

test("a handed-in step goes through when the reply mentions a limit", async () => {
  const base = fakeAgents({ write: ["src/a.ts"] });
  const agents: StartAgent = async (o) => {
    const s = await base(o);
    return {
      ...s,
      async prompt(text: string) {
        o.onEvent({ kind: "text", text: "You've hit your 5-hour limit · resets 12:40pm" });
        await s.prompt(text);
      },
    };
  };
  const h = harness(await tempRepo(), agents);
  await h.engine.createTask({ title: "Add a", brief: "x", owned: ["src"] });
  await h.engine.decide(await h.specCard("T1"), "approve");
  await h.reach("T1", "done");
});
