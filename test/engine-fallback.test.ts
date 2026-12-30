// A reviewer that fails is handed to the fallback.
import { GuardError } from "../src/acp/session.ts";
import { expect, test } from "bun:test";
import { halt } from "../src/halt/state.ts";
import { join } from "node:path";
import { type StageSessionOptions, type StartAgent } from "../src/tasks/engine.ts";
import { type Workflow } from "../src/config/workflow.ts";
import { UsageLimitError } from "../src/acp/limits.ts";
import { callTool, verdictArgs } from "./fixtures/stage.ts";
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
  blockedCards,
} from "./fixtures/engine.ts";

setUpEngine();

/** What a reviewer does with its nth session. start runs as the session starts, and turn in place of a verdict. Either can throw. */
type Seat = { start?: (n: number) => unknown; turn?: (o: StageSessionOptions, n: number) => unknown };
/**
 * A task on claude/opus with codex as the fallback. Each agent hands in a verdict unless its seat says otherwise. More
 * can set the workflow, the budget and how long an outside error waits.
 */
async function handing(
  seats: Record<string, Seat>,
  more: {
    workflow?: Partial<Workflow>;
    budget?: { tokensPerTask?: number };
    waits?: number[];
    autonomy?: "hands-off";
    limits?: Record<string, { until: string }>;
  } = {},
) {
  const base = fakeAgents({ write: ["src/a.ts"] });
  const started: string[] = [],
    opened: { agent: string; access?: string; prompt: string }[] = [],
    thread: string[] = [];
  const agents: StartAgent = async (o: StageSessionOptions) => {
    const real = await base(o);
    if (o.role !== "review") return real;
    const agent = o.agent!,
      n = started.filter((a) => a === agent).length + 1;
    started.push(agent);
    await seats[agent]?.start?.(n);
    return {
      ...real,
      async prompt(text: string) {
        opened.push({ agent, access: o.access, prompt: text });
        if (seats[agent]?.turn) await seats[agent].turn(o, n);
        else await real.prompt(text);
      },
    };
  };
  const repo = await tempRepo();
  if (more.limits) await Bun.write(join(repo, ".orbit/state/limits.json"), JSON.stringify(more.limits));
  const h = harness(
    repo,
    agents,
    3,
    more.budget,
    {},
    offline,
    thread,
    { ...withFallback, ...more.workflow },
    more.waits ?? [10, 10, 10],
  );
  if (more.autonomy) h.engine.autonomy = () => more.autonomy!;
  await h.engine.createTask({ title: "Add a", brief: "x", owned: ["src"] });
  await h.engine.decide(await h.specCard("T1"), "approve");
  const handed = () => thread.filter((l) => l.includes("handed to"));
  const waited = () => thread.filter((l) => l.includes("trying again"));
  return {
    ...h,
    repo,
    thread,
    started,
    opened,
    handed,
    waited,
    note: async () => (await h.store.load("T1"))?.note,
    saved: async () => JSON.parse((await h.store.read("T1", "review.json"))!),
  };
}
const fails = (error: () => Error) => () => {
  throw error();
};
const block = (o: StageSessionOptions) => callTool(o, "report_blocked", { reason: "I can't read\nthe diff" });

for (const [when, turn, why, prompts] of [
  [
    "ends with no verdict",
    () => {},
    "The reviewer claude/opus ended its turn without calling submit_verdict, even after a reminder.",
    4,
  ],
  ["errors", fails(() => new Error("read ECONNRESET\n  at socket")), "read ECONNRESET at socket", 2],
  ["reports it can't review", block, `It reported it can't review: "I can't read the diff"`, 2],
] as const) {
  test(`a reviewer that ${when} twice is handed to the fallback, whose verdict counts as its own`, async () => {
    const h = await handing({ claude: { turn } });
    await h.reach("T1", "done");
    expect(h.started).toEqual(["claude", "claude", "codex"]);
    expect(h.opened).toHaveLength(prompts + 1);
    expect(h.opened.at(-1)).toEqual({ agent: "codex", access: "read-only", prompt: h.opened[0]!.prompt });
    expect(h.handed()).toEqual([`T1: Review by claude/opus: failed twice, handed to codex: ${why}`]);
    expect(h.waited()).toEqual([]);
    expect(await h.saved()).toMatchObject([{ reviewer: "claude/opus", verdict: "approve" }]);
    const t = (await h.store.load("T1"))!;
    expect([t.reviews, t.rounds ?? 0, t.sentBack ?? 0]).toEqual([1, 0, 0]);
  });
}

test("with no fallback, a reviewer that fails twice blocks the task with the reason it always had", async () => {
  const h = await handing(
    { claude: { turn: fails(() => new Error("fetch failed")) } },
    { workflow: { reviewFallback: undefined } },
  );
  await h.reach("T1", "blocked");
  expect(h.started).toEqual(["claude", "claude"]);
  expect(await h.note()).toBe(
    "Reviewer claude/opus failed twice, so the task wasn't judged. fetch failed Retry it. If its agent or model is wrong (the model may not exist), type /model in its thread to give it another.",
  );
  expect(h.handed()).toEqual([]);
});

test("a failed guard check hands the review over at once, with no second try, wait or prompt to that session", async () => {
  // The text isn't the guard check's own, and names the network: only the error's type counts.
  const h = await handing({ claude: { start: fails(() => new GuardError("fetch failed")) } });
  await h.reach("T1", "done");
  expect(h.started).toEqual(["claude", "codex"]);
  expect(h.opened.map((o) => o.agent)).toEqual(["codex"]);
  expect(h.handed()).toEqual(["T1: Review by claude/opus: guard check failed, handed to codex: fetch failed"]);
  expect(h.waited()).toEqual([]);
});

test("with no fallback, a failed guard check blocks the task with its error", async () => {
  const h = await handing(
    { claude: { start: fails(() => new GuardError("no proof")) } },
    { workflow: { reviewFallback: undefined } },
  );
  await h.reach("T1", "blocked");
  expect(h.started).toEqual(["claude"]);
  expect(await h.note()).toBe("no proof");
});

test("a reviewer that can't start for another reason gets a second try, then goes to the fallback", async () => {
  // The words of a guard check, with no marker, as from an older supervisor.
  const h = await handing({ claude: { start: fails(() => new Error("The guard didn't block the test write.")) } });
  await h.reach("T1", "done");
  expect(h.started).toEqual(["claude", "claude", "codex"]);
  expect(h.opened.map((o) => o.agent)).toEqual(["codex"]);
  expect(h.handed()).toEqual([
    "T1: Review by claude/opus: failed twice, handed to codex: The guard didn't block the test write.",
  ]);
});

test("with no fallback, a reviewer that can't start blocks the task at once", async () => {
  const h = await handing(
    { claude: { start: fails(() => new Error("no such model")) } },
    { workflow: { reviewFallback: undefined } },
  );
  await h.reach("T1", "blocked");
  expect(h.started).toEqual(["claude"]);
  expect(await h.note()).toBe("no such model");
});

test("an outside error as a reviewer starts is waited out first, and goes to the fallback once the waits are used up", async () => {
  const h = await handing({ claude: { start: fails(() => new Error("fetch failed")) } });
  await h.reach("T1", "done");
  expect(h.waited()).toHaveLength(3);
  expect(h.started).toEqual(["claude", "claude", "claude", "claude", "codex"]);
  expect(h.handed()).toEqual(["T1: Review by claude/opus: failed twice, handed to codex: fetch failed"]);
});

test("an outside error as the fallback starts uses the waits that are left, then blocks with both reasons", async () => {
  const down = fails(() => new Error("fetch failed"));
  const h = await handing({
    claude: {
      start: (n) => {
        if (n > 1) throw new Error("no such model");
        down();
      },
    },
    codex: { start: down },
  });
  await h.reach("T1", "blocked");
  // One wait on claude, and the other two on codex.
  expect(h.waited()).toHaveLength(3);
  expect(h.started).toEqual(["claude", "claude", "claude", "codex", "codex", "codex"]);
  expect(h.handed()).toHaveLength(1);
  expect(await h.note()).toBe(
    bothFailed("claude/opus failed twice: no such model", "codex couldn't start: fetch failed"),
  );
});

test("a usage limit is never one of the failed tries: it hands over as a limit, and the fallback still gets two", async () => {
  const h = await handing({
    claude: {
      turn: (_, n) => {
        throw n === 1 ? new Error("boom") : new UsageLimitError("claude", "You've hit your limit");
      },
    },
    codex: {
      turn: (o, n) => {
        if (n === 1) throw new Error("bang");
        return callTool(o, "submit_verdict", verdictArgs());
      },
    },
  });
  await h.reach("T1", "done");
  expect(h.started).toEqual(["claude", "claude", "codex", "codex"]);
  expect(h.handed()).toEqual(["T1: Review by claude/opus: usage limit, handed to codex"]);
});

for (const [kind, seat, tries] of [
  ["two failed tries", { turn: fails(() => new Error("boom")) }, 2],
  ["a failed guard check", { start: fails(() => new GuardError("no proof")) }, 1],
] as const) {
  test(`after ${kind}, a usage limit that has reset doesn't bring the reviewer back`, async () => {
    // An old limit of the reviewer's, long over, as .orbit/state/limits.json keeps it.
    let judged = 0;
    const codex: Seat = {
      turn: (o) => callTool(o, "submit_verdict", verdictArgs(++judged === 1 ? "changes" : "approve")),
    };
    const h = await handing(
      { claude: seat, codex },
      { limits: { "claude/opus": { until: "2026-01-01T00:00:00.000Z" } } },
    );
    await h.reach("T1", "done");
    // The review after the fix stays with codex too, in its open session.
    expect(judged).toBe(2);
    expect(h.started).toEqual([...Array(tries).fill("claude"), "codex"]);
    expect(h.handed()).toHaveLength(1);
  });
}

for (const [kind, seat, tries, reviewer] of [
  ["two failed tries", { turn: fails(() => new Error("fetch failed")) }, 2, "claude/opus failed twice: fetch failed"],
  [
    "a failed guard check",
    { start: fails(() => new GuardError("no proof")) },
    1,
    "claude/opus failed its guard check: no proof",
  ],
  [
    "a usage limit",
    { turn: fails(() => new UsageLimitError("claude", "You've hit your limit")) },
    1,
    "claude/opus hit its usage limit: You've hit your limit",
  ],
] as const) {
  test(`after ${kind}, the fallback gets two tries, then the task blocks with both reasons and isn't retried`, async () => {
    const h = await handing({
      claude: seat,
      codex: { turn: fails(() => new Error("Internal error: read ECONNRESET")) },
    });
    await h.reach("T1", "blocked");
    expect(h.started).toEqual([...Array(tries).fill("claude"), "codex", "codex"]);
    expect(await h.note()).toBe(bothFailed(reviewer, "codex failed twice: Internal error: read ECONNRESET"));
    expect(h.handed()).toHaveLength(1);
    expect(h.waited()).toEqual([]);
  });
}

test("a fallback that fails blocks the task, even when another reviewer's error would be waited out", async () => {
  const h = await handing(
    {
      claude: { turn: fails(() => new Error("boom")) },
      codex: { turn: fails(() => new Error("bang")) },
      antigravity: { start: fails(() => new Error("fetch failed")) },
    },
    { workflow: { reviewers: [{ agent: "antigravity" }, { agent: "claude", model: "opus" }] } },
  );
  await h.reach("T1", "blocked");
  expect(await h.note()).toBe(bothFailed("claude/opus failed twice: boom", "codex failed twice: bang"));
  expect(h.waited()).toEqual([]);
});

test("a reviewer that can't go on blocks the task, even when another only waits for its limit", async () => {
  const h = await handing(
    {
      claude: { turn: fails(() => new UsageLimitError("claude", "Individual quota reached. Resets in 3h.")) },
      antigravity: { turn: fails(() => new Error("bang")) },
    },
    {
      workflow: {
        reviewers: [{ agent: "claude", model: "opus" }, { agent: "antigravity" }],
        reviewFallback: undefined,
      },
    },
  );
  await h.reach("T1", "blocked");
  expect(await h.note()).toStartWith("Reviewer antigravity failed twice, so the task wasn't judged. bang");
  // The other finished first: its limit is on record.
  expect(Object.keys(h.store.limits())).toEqual(["claude/opus"]);
});

for (const [what, error, orchestrators] of [
  ["usage limit goes to you at once", () => new UsageLimitError("codex", "Quota exceeded."), false],
  ["other failure goes to the orchestrator first", () => new Error("bang"), true],
] as const) {
  test(`at hands-off, a fallback's ${what}`, async () => {
    const h = await handing(
      { claude: { turn: fails(() => new Error("boom")) }, codex: { turn: fails(error) } },
      { autonomy: "hands-off" },
    );
    await until(() => h.tasks.get("T1")?.status === "blocked" && h.woke.some((w) => w.task === "T1"));
    expect(blockedCards(h.cards)).toHaveLength(orchestrators ? 0 : 1);
  });
}

test("later reviews stay on the fallback, a verdict of changes never hands over, and a retry after a block starts with the reviewer", async () => {
  let judged = 0;
  const h = await handing({
    claude: {
      turn: (o, n) => {
        if (n > 2) return callTool(o, "submit_verdict", verdictArgs("changes"));
        throw new Error("boom");
      },
    },
    codex: {
      turn: (o) => {
        if (++judged > 1) throw new Error("bang");
        return callTool(o, "submit_verdict", verdictArgs("changes"));
      },
    },
  });
  await h.reach("T1", "blocked");
  // Codex asked for changes. The next review went to it too, first in the session it had, then in a new one.
  expect(h.opened.map((o) => o.agent)).toEqual(["claude", "claude", "codex", "codex", "codex"]);
  expect(h.handed()).toHaveLength(1);
  expect(await h.note()).toBe(bothFailed("claude/opus failed twice: boom", "codex failed twice: bang"));
  expect((await h.store.load("T1"))!.reviews).toBe(1);
  await until(() => blockedCards(h.cards).length === 1);
  await h.engine.decide(blockedCards(h.cards)[0]!.id, "approve");
  await h.reach("T1", "needs-you");
  // Claude's changes are its own verdict each time, up to the cap.
  expect(new Set(h.opened.slice(5).map((o) => o.agent))).toEqual(new Set(["claude"]));
  expect(h.handed()).toHaveLength(1);
});

test("a failed reviewer waits only for the fallback's limit, and your retry then tries the reviewer twice, not for ever", async () => {
  const h = await handing(
    {
      claude: { turn: fails(() => new Error("boom")) },
      codex: { turn: fails(() => new UsageLimitError("codex", "Individual quota reached. Resets in 3h.")) },
    },
    { limits: { "claude/opus": { until: "2026-01-01T00:00:00.000Z" } } },
  );
  expect((await waiting(h)).limited!.agent).toBe("codex");
  expect(h.started).toEqual(["claude", "claude", "codex"]);
  await until(() => blockedCards(h.cards).length === 1);
  await h.engine.decide(blockedCards(h.cards)[0]!.id, "approve");
  await until(() => h.started.length > 3);
  expect((await waiting(h)).limited!.agent).toBe("codex");
  // Codex is known to be out, so it isn't asked again.
  expect(h.started).toEqual(["claude", "claude", "codex", "claude", "claude"]);
  // Saved, so a reload during the wait still knows who has the review.
  expect(JSON.parse((await h.store.read("T1", "fallback.json"))!)).toEqual({
    "claude/opus": { cause: "failed", error: "boom" },
  });
});

for (const stop of ["budget", "halt", "drop", "quit", "reload"] as const) {
  test(`a ${stop} in a reviewer's second try never hands over`, async () => {
    const hold = Promise.withResolvers<void>();
    let cut = false;
    const h = await handing(
      {
        claude: {
          turn: async (o, n) => {
            if (n === 1) throw new Error("boom");
            cut = true;
            if (stop === "budget") o.onEvent({ kind: "tokens", input: 5000, output: 10, cacheRead: 0, cacheWrite: 0 });
            else await hold.promise;
            throw new Error("The session was closed.");
          },
        },
      },
      { budget: { tokensPerTask: 1000 } },
    );
    await until(() => cut);
    if (stop === "halt") {
      halt(h.repo);
      h.engine.halt();
      hold.resolve();
      await h.reach("T1", "blocked");
      expect((await h.store.load("T1"))?.halted).toBe(true);
    } else if (stop === "drop") {
      await h.engine.dropTask("T1", "no longer wanted");
      hold.resolve();
    } else if (stop === "quit") {
      h.engine.closeAll();
      hold.resolve();
    } else if (stop === "reload") {
      await h.engine.handOver();
      hold.resolve();
    } else {
      await h.reach("T1", "blocked");
      expect(await h.note()).toContain("its budget is");
    }
    await h.engine.reload.idle("flow");
    expect(h.started).toEqual(["claude", "claude"]);
    expect(h.handed()).toEqual([]);
    expect((await h.store.read("T1", "fallback.json")) ?? "{}").toBe("{}");
  });
}

test("a reviewer whose second try fails while Orbit waits to restart is handed over only once work carries on", async () => {
  const hold = Promise.withResolvers<void>();
  let second = false;
  const h = await handing({
    claude: {
      turn: async (_, n) => {
        if (n === 2) {
          second = true;
          await hold.promise;
        }
        throw new Error("boom");
      },
    },
  });
  await until(() => second);
  const drained = h.engine.reload.drain();
  hold.resolve();
  await drained;
  expect(h.started).toEqual(["claude", "claude"]);
  expect(h.handed()).toEqual([]);
});

for (const [when, turn, why] of [
  [
    "ends with no verdict",
    () => {},
    "The reviewer claude/opus ended its turn without calling submit_verdict, even after a reminder. The sandbox refused a.com.",
  ],
  [
    "reports it can't review",
    block,
    `It reported it can't review: "The sandbox refused a.com. Its reason: I can't read the diff"`,
  ],
] as const) {
  test(`a reviewer that ${when} says what the sandbox refused it, before anything that could be cut short`, async () => {
    const h = await handing({
      claude: {
        turn: (o) => {
          o.onEvent({ kind: "refused", note: "The sandbox refused a.com." });
          return turn(o as never);
        },
      },
    });
    await h.reach("T1", "done");
    expect(h.handed()).toEqual([`T1: Review by claude/opus: failed twice, handed to codex: ${why}`]);
  });
}
