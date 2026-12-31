// An outside error is waited out and tried again.
import { expect, onTestFinished, test } from "bun:test";
import { halt } from "../src/halt/state.ts";
import { $ } from "bun";
import { existsSync } from "node:fs";
import { join } from "node:path";
import { type StartAgent } from "../src/tasks/engine.ts";
import { flushLog, initLog, stopLog } from "../src/log.ts";
import type { Forge } from "../src/merge/forge.ts";
import {
  setUpEngine,
  until,
  offline,
  tempRepo,
  fakeAgents,
  harness,
  blockedCards,
  repoWithOrigin,
} from "./fixtures/engine.ts";

setUpEngine();

/** fakeAgents, where the sessions of one role fail their first `times` prompts with an outside error. */
function failing(
  role: "spec" | "implement" | "review",
  times: number,
  o: { error?: string; prompts?: string[]; verdicts?: ("approve" | "changes")[]; after?: number } = {},
): StartAgent {
  let seen = 0;
  const verdicts = o.verdicts ?? [];
  return async (s) => {
    const inner = await fakeAgents({
      write: ["src/a.ts"],
      get verdict() {
        return s.role === "review" ? verdicts.shift() : undefined;
      },
    })(s);
    return {
      ...inner,
      async prompt(text: string) {
        if (s.role === role) {
          o.prompts?.push(text);
          const n = seen++ - (o.after ?? 0);
          if (n >= 0 && n < times) throw new Error(o.error ?? "Internal error");
        }
        await inner.prompt(text);
      },
    };
  };
}

/** A harness whose retries wait `wait` ms, with its task's spec approved. */
async function retrying(agents: StartAgent, wait = 10, forge: Forge = offline, repo?: string) {
  const thread: string[] = [];
  const at = repo ?? (await tempRepo());
  const h = harness(at, agents, 3, undefined, {}, forge, thread, { reviewers: [{ agent: "claude" }] }, [
    wait,
    wait,
    wait,
  ]);
  await h.engine.createTask({ title: "Add a", brief: "x", owned: ["src"] });
  await h.engine.decide(await h.specCard("T1"), "approve");
  const lines = () => thread.filter((l) => l.includes("trying again"));
  return { ...h, repo: at, thread, lines };
}

test("an outside error in build is tried again, with no block and no send-back or round", async () => {
  const dir = await tempRepo();
  // Under .orbit/state, so the log isn't a change the read-only spec agent gets blamed for.
  const file = join(dir, ".orbit/state/log.jsonl");
  initLog(dir, {});
  onTestFinished(stopLog);
  const h = await retrying(failing("implement", 1), 10, offline, dir);
  await h.reach("T1", "done");
  expect(h.lines()).toEqual(["T1: Agent error, trying again in 0.01s (1 of 3): Internal error"]);
  expect(blockedCards(h.cards)).toEqual([]);
  const t = (await h.store.load("T1"))!;
  expect([t.sentBack ?? 0, t.rounds ?? 0, t.reviews]).toEqual([0, 0, 1]);
  flushLog();
  const events = (await Bun.file(file).text())
    .trim()
    .split("\n")
    .map((l) => JSON.parse(l))
    .filter((l) => l.event === "outside_retry");
  expect(events).toMatchObject([{ task: "T1", try: 1, message: "Internal error" }]);
});

test("an outside error in spec is tried again", async () => {
  const h = await retrying(failing("spec", 1));
  await h.reach("T1", "done");
  expect(h.lines()).toHaveLength(1);
});

test("an outside error as a reviewer starts is tried again at review", async () => {
  let failed = false;
  const inner = fakeAgents({ write: ["src/a.ts"] });
  const h = await retrying(async (s) => {
    if (s.role === "review" && !failed) {
      failed = true;
      throw new Error("fetch failed");
    }
    return inner(s);
  });
  await h.reach("T1", "done");
  expect(h.lines()).toEqual(["T1: Network error, trying again in 0.01s (1 of 3): fetch failed"]);
  expect((await h.store.load("T1"))!.reviews).toBe(1);
});

test("an outside error in a fix round sends the findings again, and counts no extra round or review", async () => {
  const prompts: string[] = [];
  const h = await retrying(failing("implement", 1, { prompts, after: 1, verdicts: ["changes"] }));
  await h.reach("T1", "done");
  expect(prompts).toHaveLength(3);
  expect(prompts[2]).toContain("The reviewers asked for changes.");
  const t = (await h.store.load("T1"))!;
  expect([t.sentBack ?? 0, t.rounds, t.reviews]).toEqual([0, 1, 2]);
});

test("an outside error after a send-back keeps the note for the retry", async () => {
  const prompts: string[] = [];
  const inner = fakeAgents({ write: ["src/a.ts"] });
  const errors = ["boom", "Internal error"];
  const h = await retrying(async (s) => {
    const agent = await inner(s);
    return s.role !== "implement"
      ? agent
      : {
          ...agent,
          async prompt(text: string) {
            prompts.push(text);
            const error = errors.shift();
            if (error) throw new Error(error);
            await agent.prompt(text);
          },
        };
  });
  await h.reach("T1", "blocked");
  await h.engine.sendBack("T1", "MIND THE GAP");
  await h.reach("T1", "done");
  expect(prompts).toHaveLength(3);
  expect(prompts[2]).toContain("MIND THE GAP");
  expect((await h.store.load("T1"))!.sentBack).toBe(1);
});

test("a retried build is rebased onto what landed on main, as your retry is", async () => {
  const repo = await repoWithOrigin();
  const inner = fakeAgents({ write: ["src/a.ts"] });
  let failed = false;
  let sawMain = false;
  const h = await retrying(
    async (s) => {
      const agent = await inner(s);
      return s.role !== "implement"
        ? agent
        : {
            ...agent,
            async prompt(text: string) {
              if (failed) {
                sawMain = existsSync(join(s.cwd, "other.txt"));
                return agent.prompt(text);
              }
              failed = true;
              await $`echo more > other.txt && git add other.txt && git commit -qm other && git push -q origin main`
                .cwd(repo)
                .quiet();
              throw new Error("Internal error");
            },
          };
    },
    10,
    offline,
    repo,
  );
  // The tests' forge can't open the PR, so the task stops there.
  await h.reach("T1", "blocked");
  expect(sawMain).toBe(true);
});

test("once the tries are used up the task blocks, and the note says how often it was tried", async () => {
  const h = await retrying(failing("implement", Infinity));
  await h.reach("T1", "blocked");
  expect(h.tasks.get("T1")?.note).toBe("Internal error\n\nOrbit tried again 3 times before blocking.");
  expect(h.lines()).toHaveLength(3);
  expect(h.lines()[2]).toContain("(3 of 3)");
  expect(blockedCards(h.cards)).toHaveLength(1);
  // Your retry starts the count again.
  await h.engine.decide(blockedCards(h.cards)[0]!.id, "approve");
  await until(() => h.lines().length === 6);
});

for (const stop of ["drop", "halt", "close"] as const) {
  test(`a ${stop} during the wait stops the retries`, async () => {
    const prompts: string[] = [];
    const h = await retrying(failing("implement", Infinity, { prompts }), 300);
    await until(() => h.lines().length === 1);
    if (stop === "drop") await h.engine.dropTask("T1", "no longer wanted");
    else if (stop === "halt") {
      halt(h.repo);
      h.engine.halt();
      await h.reach("T1", "blocked");
    } else h.engine.closeAll();
    // A positive signal first: the stop has taken effect. Then wait out the retry delay to see nothing starts.
    if (stop === "drop") await until(() => h.tasks.get("T1")?.status === "dropped");
    else if (stop === "halt") await until(() => h.tasks.get("T1")?.halted === true);
    else await until(() => h.engine.reload.closing);
    await Bun.sleep(600);
    expect(prompts).toHaveLength(1);
    expect((await h.store.load("T1"))!.status).toBe(
      stop === "drop" ? "dropped" : stop === "halt" ? "blocked" : "working",
    );
    if (stop === "halt") expect((await h.store.load("T1"))!.halted).toBe(true);
    expect(blockedCards(h.cards)).toEqual([]);
  });
}

test("a PR that fails to open once is tried again, and the task doesn't block", async () => {
  const repo = await repoWithOrigin();
  let opens = 0;
  const forge: Forge = {
    ...offline,
    open: async () => {
      if (++opens === 1)
        throw new Error("gh pr create failed: GraphQL: Something went wrong while executing your query");
      return "https://example.test/pr/1";
    },
    view: async () => ({ state: "OPEN", sha: "abc123", base: "main", checks: [] }),
    required: async () => [],
  };
  const h = await retrying(fakeAgents({ write: ["src/a.ts"] }), 10, forge, repo);
  await h.reach("T1", "needs-you");
  expect(opens).toBe(2);
  expect(h.lines()).toEqual([
    "T1: GitHub error, trying again in 0.01s (1 of 3): Couldn't open a PR. gh pr create failed: GraphQL: Something went wrong while executing your query",
  ]);
  expect(blockedCards(h.cards)).toEqual([]);
  expect((await h.store.load("T1"))!.pr).toBe("https://example.test/pr/1");
});
