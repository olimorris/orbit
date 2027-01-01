// Orbit's question when the sandbox stops a task: turn it off for this repo's workers?
import { expect, test } from "bun:test";
import { existsSync, readFileSync, realpathSync, statSync } from "node:fs";
import { join } from "node:path";
import { defaultWorkflow, type Workflow } from "../src/config/workflow.ts";
import type { SessionOptions } from "../src/acp/session.ts";
import type { Autonomy } from "../src/config/autonomy.ts";
import type { Card, StartAgent } from "../src/tasks/engine.ts";
import type { Task } from "../src/tasks/store.ts";
import { openOwned } from "../src/sandbox/linux/placeholders.ts";
import { seenRefused } from "../src/sandbox/refusals.ts";
import { setUpEngine, until, tempRepo, fakeAgents, harness, offline, runsFile } from "./fixtures/engine.ts";
import { onMachine, skipSandboxWaits } from "./fixtures/srt.ts";
import { callTool } from "./fixtures/stage.ts";

setUpEngine();

const REFUSED = "Sandbox: sh(1) deny(1) file-write-create /elsewhere/x";
const YES = "Yes runs this repo's workers and checks without the sandbox. Reviewers stay in it.";

type Options = {
  /** What the worker reports in its first turns, in place of a hand-in. `more` is each turn's own setup. */
  says?: { reason: string; stoppedBySandbox?: boolean; paths?: string[] };
  turns?: number /** Turns that hand in before it. */;
  skip?: number;
  inTurn?: (o: SessionOptions) => void;
  /** The task's fix rounds are spent before its first turn, so one failure stops it. */
  lastRound?: boolean;
  check?: string;
  level?: Autonomy;
  takeOut?: (() => void) | null;
  repo?: string;
  verdict?: "approve" | "changes";
  workflow?: Partial<Workflow>;
  /** The worker's session that doesn't start: 1 is its first. */
  failsToStart?: number;
  /** Opens the owned paths for each worker as its sandbox does on Linux, and removes what that made when the worker closes. */
  opensOwned?: boolean;
};
async function setUp(o: Options = {}) {
  const repo = o.repo ?? (await tempRepo()),
    thread: string[] = [],
    prompts: string[] = [],
    sessions: number[] = [],
    taken: string[] = [];
  let blocked = 0,
    skip = o.skip ?? 0;
  const fakes = fakeAgents({
    write: (p) => {
      prompts.push(p);
      return ["src/a.ts"];
    },
    verdict: o.verdict,
  });
  const agents: StartAgent = async (opts) => {
    const s = await fakes(opts);
    if (opts.instructions?.includes("You are designing"))
      return {
        ...s,
        prompt: async (t: string) => {
          prompts.push(t);
          await callTool(opts, "submit_report", { report: "THE DESIGN" });
          opts.onEvent({ kind: "done", stopReason: "end_turn" });
        },
      };
    if (opts.role !== "implement") return s;
    sessions.push(1);
    if (sessions.length === o.failsToStart) throw new Error("The worker didn't start");
    if (o.lastRound)
      await (h.engine as unknown as { moves: { change(t: Task, f: Partial<Task>): Promise<boolean> } }).moves.change(
        (await h.store.load("T1"))!,
        { rounds: 2 },
      );
    const opened = o.opensOwned ? openOwned(realpathSync(opts.cwd), opts.owned!) : undefined;
    return {
      ...s,
      close: () => {
        opened?.close();
        s.close();
      },
      prompt: async (t: string) => {
        if (!o.says || blocked >= (o.turns ?? 1) || skip-- > 0) return s.prompt(t);
        blocked++;
        prompts.push(t);
        await Bun.write(opts.cwd + "/src/half.ts", "half\n");
        o.inTurn?.(opts);
        await callTool(opts, "report_blocked", o.says);
        opts.onEvent({ kind: "done", stopReason: "end_turn" });
      },
    };
  };
  const h = harness(repo, agents, 3, undefined, { advance: "auto" }, offline, thread, {
    done: { ...defaultWorkflow.done, checks: [o.check ?? "true"], checkRetries: 0 },
    ...o.workflow,
  });
  if (o.takeOut !== null)
    h.engine.takeOutWorkers =
      o.takeOut ??
      (() => {
        taken.push(repo);
      });
  if (o.level) h.engine.autonomy = () => o.level!;
  const add = (title = "Add a", ...owned: string[]) =>
    h.engine.createTask({ title, brief: "x", owned: owned.length ? owned : ["src"] });
  const card = async (kind: string, id = "T1") => {
    const of = (c: Card) => c.id.startsWith(`${id}-${kind}-`);
    await until(() => h.cards.some(of));
    return h.cards.findLast(of)!;
  };
  return { ...h, repo, thread, prompts, sessions, taken, add, card };
}
const CLAIM = { reason: "The tests need Docker.", stoppedBySandbox: true };
/** Fails inside the sandbox, passes outside it. Each run is a line in the file. */
const insideFails = (runs: string) => `echo "\${ORBIT_SANDBOX:+in}" >> ${runs}; test -z "$ORBIT_SANDBOX"`;

test("a worker that says the sandbox stopped it asks, and a yes gives it a turn outside with its work kept", async () => {
  onMachine("darwin", "installed");
  skipSandboxWaits();
  const h = await setUp({ says: CLAIM });
  await h.add();
  const card = await h.card("sandbox");
  expect(card).toMatchObject({
    from: "Orbit",
    title: "T1 Add a - turn the sandbox off for this repo's workers?",
    actions: ["yes", "no"],
    stage: "build",
  });
  // Only claimed, so it's said as the worker's word.
  expect(card.summary).toBe(
    `${YES}\nThe worker says the sandbox stopped it.\n\nThe worker's reason: The tests need Docker.`,
  );
  expect(h.cards.filter((c) => c.id.includes("-blocked-"))).toEqual([]);
  expect(await h.store.load("T1")).toMatchObject({
    status: "blocked",
    note: "The worker can't go on: The tests need Docker.",
  });
  await h.engine.decide(card.id, "approve");
  await until(() => h.tasks.get("T1")?.status === "done");
  expect(h.taken).toEqual([h.repo]);
  expect(h.engine.workersOutside).toBe(true);
  expect(h.sessions).toHaveLength(2);
  expect(h.prompts[1]).toContain("The user turned the sandbox off for this repo's workers");
  expect(h.prompts[0]).not.toContain("turned the sandbox off");
  const task = (await h.store.load("T1"))!;
  expect([task.rounds ?? 0, task.sandboxAsk]).toEqual([0, undefined]);
  // What the first turn left is in the task's commit.
  expect(await Bun.$`git show --stat ${task.branch}`.cwd(h.repo).text()).toContain("src/half.ts");
});

test("what Orbit saw the sandbox refuse the worker comes after its reason, and isn't called the cause", async () => {
  onMachine("darwin", "installed");
  skipSandboxWaits();
  const h = await setUp({
    says: CLAIM,
    inTurn: (o) =>
      o.onEvent({
        kind: "refused",
        note: "The sandbox may be why this failed: it refused a write to dist/a.js. If this repo can't be built inside the sandbox, add it to `reposWithoutWorkerSandbox` in ~/.config/orbit/config.json, then /reload.",
      }),
  });
  await h.add();
  expect((await h.card("sandbox")).summary).toBe(
    `${YES}\nThe worker says the sandbox stopped it.\n\nThe worker's reason: The tests need Docker.\n\nThe sandbox refused the worker a write to dist/a.js. That may not be why the worker stopped.`,
  );
});

test("what was refused is read back from a message that first says why GitHub is shut", () => {
  const shut = "The sandbox can't stop writes to GitHub here, so the check can't open it: openssl is missing.";
  const refused =
    "The sandbox may be why this failed: it refused a write to dist/a.js. If this repo can't be built inside the sandbox, add it to `reposWithoutWorkerSandbox` in ~/.config/orbit/config.json, then /reload.";
  expect([seenRefused(refused), seenRefused(`${shut} ${refused}`), seenRefused(shut), seenRefused()]).toEqual([
    "a write to dist/a.js",
    "a write to dist/a.js",
    "",
    "",
  ]);
});

test("a claim after a failed check cites what the sandbox refused the check, not what the agent tried by itself", async () => {
  onMachine("darwin", "installed", { reported: [REFUSED] });
  skipSandboxWaits(true);
  const h = await setUp({
    says: CLAIM,
    check: insideFails(await runsFile()),
    inTurn: (o) =>
      o.onEvent({
        kind: "refused",
        note: "The sandbox may be why this failed: it refused a write to /noise. If this repo can't be built inside the sandbox, add it to `reposWithoutWorkerSandbox` in ~/.config/orbit/config.json, then /reload.",
      }),
    skip: 1,
  });
  await h.add();
  expect((await h.card("sandbox")).summary).toBe(
    `${YES}\nThe worker says the sandbox stopped it.\n\nThe worker's reason: The tests need Docker.\n\nThe sandbox refused the checks a write to /elsewhere/x. That may not be why the worker stopped.`,
  );
});

test("a worker that doesn't say so, whatever its reason, gets the usual message, and so does one with no sandbox around it", async () => {
  skipSandboxWaits();
  const usual = async (o: Options, platform: "darwin" | "none" = "darwin", off = false) => {
    onMachine(platform, "installed");
    const h = await setUp(o);
    (h.engine as unknown as { limits: { withoutWorkerSandbox?: boolean } }).limits.withoutWorkerSandbox = off;
    await h.add();
    await h.card("blocked");
    expect(h.cards.some((c) => c.id.includes("-sandbox-"))).toBe(false);
  };
  await usual({ says: { reason: "The sandbox stopped me." } });
  await usual({ says: { ...CLAIM, stoppedBySandbox: false } });
  await usual({ says: CLAIM }, "none");
  await usual({ says: CLAIM }, "darwin", true);
  await usual({ says: CLAIM, takeOut: null });
});

test("a no leaves the setting alone and shows the usual message with its own choices, and no other task asks", async () => {
  onMachine("darwin", "installed");
  skipSandboxWaits();
  const h = await setUp({ says: CLAIM, turns: 3 });
  await h.add();
  await h.engine.decide((await h.card("sandbox")).id, "reject");
  const card = await h.card("blocked");
  expect(card.actions).toEqual(["retry", "drop"]);
  expect(card.summary).toContain("The worker can't go on: The tests need Docker.");
  expect([h.taken, h.engine.workersOutside]).toEqual([[], false]);
  expect((await h.store.load("T1"))!.sandboxAsk).toBeUndefined();
  await h.add("Next");
  await h.card("blocked", "T2");
  // Nor after a restart.
  const again = await setUp({ says: CLAIM, repo: h.repo });
  await again.engine.resume();
  await again.add("Third");
  await again.card("blocked", "T3");
  expect([...h.cards, ...again.cards].filter((c) => c.id.includes("-sandbox-"))).toHaveLength(1);
});

test("while one task asks, another the sandbox stops gets its usual message", async () => {
  onMachine("darwin", "installed");
  skipSandboxWaits();
  const h = await setUp({ says: CLAIM, turns: 2 });
  await h.add("One");
  await h.add("Two", "lib");
  await until(() => h.cards.filter((c) => /-(sandbox|blocked)-/.test(c.id)).length === 2);
  expect(h.cards.filter((c) => c.id.includes("-sandbox-"))).toHaveLength(1);
});

const CHECKS_ASK = `${YES}\nThe checks still fail, and the sandbox refused them a write to /elsewhere/x.`;

test("checks the sandbox refused something get their fix rounds first, and ask once those are spent", async () => {
  onMachine("darwin", "installed", { reported: [REFUSED] });
  skipSandboxWaits(true);
  const runs = await runsFile(),
    h = await setUp({ check: insideFails(runs) });
  await h.add();
  expect((await h.card("sandbox")).summary).toBe(CHECKS_ASK);
  expect(await h.store.load("T1")).toMatchObject({
    status: "needs-you",
    stage: "build",
    note: "Checks still fail after 2 rounds",
    rounds: 2,
  });
  // The first turn and 2 fix rounds.
  expect(h.prompts).toHaveLength(3);
  expect(new Set(readFileSync(runs, "utf8").trim().split("\n"))).toEqual(new Set(["in"]));
});

test("checks that still fail after the sandbox refused them something ask, and a yes runs them again outside with no fix round", async () => {
  onMachine("darwin", "installed", { reported: [REFUSED] });
  skipSandboxWaits(true);
  const runs = await runsFile(),
    h = await setUp({ check: insideFails(runs), lastRound: true });
  await h.add();
  const card = await h.card("sandbox");
  expect(card.summary).toBe(CHECKS_ASK);
  const turns = h.prompts.length,
    inside = readFileSync(runs, "utf8").trim().split("\n");
  expect(new Set(inside)).toEqual(new Set(["in"]));
  await h.engine.decide(card.id, "approve");
  await until(() => h.tasks.get("T1")?.status === "done");
  expect(readFileSync(runs, "utf8").split("\n").slice(inside.length, -1)).toEqual([""]);
  expect(h.prompts).toHaveLength(turns);
  expect((await h.store.load("T1"))!.rounds).toBe(2);
});

test("a no to a checks stop shows its whole message, with its own choices", async () => {
  onMachine("darwin", "installed", { reported: [REFUSED] });
  skipSandboxWaits(true);
  const h = await setUp({ check: "echo 'the real failure'; exit 1", lastRound: true });
  await h.add();
  await h.engine.decide((await h.card("sandbox")).id, "reject");
  const card = await h.card("review");
  expect(card.actions).toEqual(["open PR anyway", "stop", "run checks again"]);
  expect(card.title).toContain("checks still fail after 2 rounds");
  expect(card.summary).toContain("the real failure");
});

test("checks that fail with nothing seen refused never ask, even when their output reads like a refusal", async () => {
  onMachine("darwin", "installed");
  skipSandboxWaits();
  const h = await setUp({ check: "echo 'EPERM: operation not permitted'; exit 1", lastRound: true });
  await h.add();
  await h.card("review");
  expect(h.cards.some((c) => c.id.includes("-sandbox-"))).toBe(false);
});

test("an error between a refused check and its fix round isn't put down to the sandbox", async () => {
  onMachine("darwin", "installed", { reported: [REFUSED] });
  skipSandboxWaits(true);
  // The checks have failed and the sandbox refused them something. The fix round goes to a stronger agent, which never
  // gets its turn.
  const h = await setUp({
    check: insideFails(await runsFile()),
    workflow: { implement: { ...defaultWorkflow.implement, escalate: { agent: "claude", model: "opus" } } },
    failsToStart: 2,
  });
  await h.add();
  expect((await h.card("blocked")).summary).toContain("The worker didn't start");
  expect(h.thread.join("\n")).toContain("it refused a write to /elsewhere/x");
  expect(h.sessions).toHaveLength(2);
  expect(h.cards.some((c) => c.id.includes("-sandbox-"))).toBe(false);
});

test("checks that still fail after a report stage's fix rounds ask too, though they stop with an error", async () => {
  onMachine("darwin", "installed", { reported: [REFUSED] });
  skipSandboxWaits(true);
  const design = { agent: "claude" as const, checks: [insideFails(await runsFile())] };
  const h = await setUp({ workflow: { design } });
  await h.add();
  expect((await h.card("sandbox")).summary).toBe(CHECKS_ASK);
  expect((await h.store.load("T1"))!.note).toStartWith("The design step's checks still fail after 2 rounds:");
  // The design and its 2 fix rounds. No worker started.
  expect([h.prompts.length, h.sessions.length]).toEqual([3, 0]);
});

test("a report stage after a build asks too, once the build's fix rounds are spent", async () => {
  onMachine("darwin", "installed", { reported: [REFUSED] });
  skipSandboxWaits(true);
  const design = { agent: "claude" as const, checks: [insideFails(await runsFile())] };
  const h = await setUp({
    lastRound: true,
    workflow: {
      lifecycle: [
        { kind: "spec", name: "spec", agent: "claude", checks: [], advance: "auto" },
        { kind: "build", name: "build", agent: "claude", checks: [], advance: "auto" },
        { kind: "report", name: "design", ...design, advance: "auto" },
        {
          kind: "review",
          name: "review",
          reviewers: [{ agent: "claude" }],
          maxReviews: 3,
          checks: [],
          advance: "auto",
        },
        { kind: "merge", name: "merge", policy: defaultWorkflow.merge },
      ],
    },
  });
  await h.add();
  expect((await h.card("sandbox")).summary).toBe(CHECKS_ASK);
  expect((await h.store.load("T1"))!.note).toStartWith("The design stage's checks still fail after 2 rounds:");
});

test("at hands-off it goes straight to the user, and wakes no orchestrator", async () => {
  onMachine("darwin", "installed");
  skipSandboxWaits();
  const h = await setUp({ says: CLAIM, level: "hands-off" });
  await h.add();
  await h.card("sandbox");
  await until(() => h.updates.some((u) => u.includes("Only they can answer")));
  expect(h.woke.filter((w) => w.text.includes("sandbox"))).toEqual([]);
  // A no goes to the user too.
  await h.engine.decide((await h.card("sandbox")).id, "reject");
  await h.card("blocked");
});

test("an orchestrator's move closes the question with no answer, and a later task can ask", async () => {
  onMachine("darwin", "installed");
  skipSandboxWaits();
  const h = await setUp({ says: CLAIM, turns: 2 });
  await h.add();
  const card = await h.card("sandbox");
  await expect(h.engine.askUser("T1", "q?", ["a", "b"])).rejects.toThrow("already has an open question");
  await h.engine.addOwnedPaths("T1", ["docs"], "needs docs");
  expect((await h.store.load("T1"))!.sandboxAsk).toBeDefined();
  await h.engine.dropTask("T1", "not worth it");
  expect((await h.store.load("T1"))!.sandboxAsk).toBeUndefined();
  // Its stale card does nothing.
  await h.engine.decide(card.id, "approve");
  expect([h.taken, h.engine.workersOutside, h.store.sandboxKept()]).toEqual([[], false, false]);
  await h.add("Next");
  const next = await h.card("sandbox", "T2");
  await h.engine.sendBack("T2", "Do it another way.");
  await until(() => h.tasks.get("T2")?.status === "done");
  await h.engine.decide(next.id, "approve");
  expect([h.taken, h.engine.workersOutside, h.store.sandboxKept()]).toEqual([[], false, false]);
});

test("a restart shows the question again, and a yes then still carries on", async () => {
  onMachine("darwin", "installed");
  skipSandboxWaits();
  const h = await setUp({ says: CLAIM });
  await h.add();
  const first = await h.card("sandbox");
  h.engine.closeAll();
  const next = await setUp({ repo: h.repo, says: CLAIM });
  await next.engine.resume();
  const card = await next.card("sandbox");
  expect(card).toMatchObject({ summary: first.summary, actions: ["yes", "no"], restored: true });
  expect(card.id).not.toBe(first.id);
  // It still holds the repo's one question.
  await next.add("Other");
  await next.card("blocked", "T2");
  await next.engine.decide(card.id, "approve");
  await until(() => next.tasks.get("T1")?.status === "done");
  expect(next.prompts.at(-1)).toContain("turned the sandbox off");
});

test("a worker stopped in a fix round gets the same findings again after a restart and a yes, with no round counted", async () => {
  onMachine("darwin", "installed");
  skipSandboxWaits();
  const check = "test ! -f src/a.ts || test $(wc -l < src/a.ts) -ge 2";
  // Its first turn builds, and its second, the fix round, is blocked.
  const h = await setUp({ check });
  const start = (h.engine as unknown as { startAgent: StartAgent }).startAgent;
  let turn = 0;
  (h.engine as unknown as { startAgent: StartAgent }).startAgent = async (o) => {
    const s = await start(o);
    return o.role !== "implement"
      ? s
      : {
          ...s,
          prompt: async (t: string) => {
            if (turn++ !== 1) return s.prompt(t);
            await callTool(o, "report_blocked", CLAIM);
          },
        };
  };
  await h.add();
  await h.card("sandbox");
  h.engine.closeAll();
  const next = await setUp({ repo: h.repo, check });
  await next.engine.resume();
  await next.engine.decide((await next.card("sandbox")).id, "approve");
  await until(() => next.tasks.get("T1")?.status === "done");
  expect(next.prompts[0]).toContain("Orbit's checks failed. Fix these.");
  expect(next.prompts[0]).toContain("turned the sandbox off");
  expect((await next.store.load("T1"))!.rounds).toBe(1);
});

test("a setting that can't be saved says why, and the task stays stopped with its question", async () => {
  onMachine("darwin", "installed");
  skipSandboxWaits();
  let fails = true;
  const h = await setUp({
    says: CLAIM,
    takeOut: () => {
      if (fails) throw new Error("EACCES: permission denied");
    },
  });
  await h.add();
  const card = await h.card("sandbox");
  await h.engine.decide(card.id, "approve");
  expect(h.thread.at(-1)).toContain("EACCES: permission denied. The sandbox is still on.");
  expect(h.engine.workersOutside).toBe(false);
  expect(await h.store.load("T1")).toMatchObject({ status: "blocked" });
  const again = h.cards.at(-1)!;
  expect(again.id).toMatch(/^T1-sandbox-/);
  expect(again.id).not.toBe(card.id);
  fails = false;
  await h.engine.decide(again.id, "approve");
  await until(() => h.tasks.get("T1")?.status === "done");
});

const refuseSite = (o: SessionOptions) =>
  o.onEvent({
    kind: "refused",
    note: "The sandbox may be why this failed: it refused api.github.com. If this repo can't be built inside the sandbox, add it to `reposWithoutWorkerSandbox` in ~/.config/orbit/config.json, then /reload.",
  });
const BLOCKED_BY_PATHS = "The worker can't go on: the task's owned paths need a change.";

test("a new folder owned by its bare name blocks the task with what to own, and owning that lets the worker carry on", async () => {
  onMachine("linux", "installed");
  skipSandboxWaits();
  const says = { reason: "I can't make the folder docs/api.", paths: ["docs/api"], stoppedBySandbox: true };
  const startsAsFolder: boolean[] = [];
  const h = await setUp({ says, opensOwned: true, inTurn: refuseSite });
  const start = (h.engine as unknown as { startAgent: StartAgent }).startAgent;
  (h.engine as unknown as { startAgent: StartAgent }).startAgent = async (o) => {
    const s = await start(o);
    if (o.role === "implement") startsAsFolder.push(statSync(join(o.cwd, "docs/api")).isDirectory());
    return s;
  };
  await h.add("Add a", "src/a.ts", "src/half.ts", "docs/api");
  await until(() => h.cards.some((c) => c.id.includes("-sandbox-") || c.id.includes("-blocked-")));
  expect(h.cards.filter((c) => c.id.includes("-sandbox-"))).toEqual([]);
  const { summary } = await h.card("blocked");
  expect(summary).toContain(
    `${BLOCKED_BY_PATHS}\n- \`docs/api\`: Orbit made an empty file at \`docs/api\`, because the task owns it by its bare name. If it's meant to be a folder, own \`docs/api/**\`.\n\nThe worker's reason: I can't make the folder docs/api.`,
  );
  expect(summary).not.toContain("api.github.com");
  expect(summary).not.toContain("reposWithoutWorkerSandbox");
  const task = (await h.store.load("T1"))!;
  expect([task.status, task.sandboxAsk]).toEqual(["blocked", undefined]);

  await h.engine.addOwnedPaths("T1", ["docs/api/**"], "It's a folder.");
  expect(existsSync(join(task.worktree!, "docs/api"))).toBe(false);
  await h.engine.sendBack("T1", "You own the folder now.");
  await until(() => h.tasks.get("T1")?.status === "done");
  expect(startsAsFolder).toEqual([false, true]);
});

/** A repo with files in it, for a task whose owned paths open only some of them. */
async function repoWith(...files: string[]) {
  const repo = await tempRepo();
  for (const f of files) await Bun.write(join(repo, f), "x\n");
  await Bun.$`git add -A && git commit -qm files`.cwd(repo).quiet();
  return repo;
}
const OWNED = ["src/a.ts", "src/half.ts"];

for (const [what, platforms, owned, path, said] of [
  ["a path the task doesn't own", ["linux", "darwin"], [], "lib/b.ts", "The task doesn't own it. Own `lib/b.ts`."],
  [
    "a path inside a new folder owned by its bare name",
    ["linux"],
    ["docs/api"],
    "docs/api/index.md",
    "Orbit made an empty file at `docs/api`, because the task owns it by its bare name. If it's meant to be a folder, own `docs/api/**`.",
  ],
  [
    "a file owned by its full name that has to be replaced",
    ["linux"],
    ["lib/a.ts"],
    "lib/a.ts",
    "The task owns this file and not its folder, so the sandbox lets the worker write in it, but not delete, rename or replace it. Own `lib/**`.",
  ],
  [
    "a new file that only a pattern covers",
    ["linux"],
    ["lib/*.ts"],
    "lib/new.ts",
    "It's a new file that only a pattern covers, and the sandbox can't open one of those. Own `lib/new.ts`.",
  ],
] as const)
  test(`${what} blocks the task with what to own, whether or not the worker blames the sandbox`, async () => {
    skipSandboxWaits();
    for (const platform of platforms)
      for (const stoppedBySandbox of [true, false]) {
        onMachine(platform, "installed");
        const h = await setUp({
          repo: await repoWith("lib/a.ts"),
          opensOwned: platform === "linux",
          says: { reason: "I can't go on.", paths: [path], stoppedBySandbox },
          inTurn: refuseSite,
        });
        await h.add("Add a", ...OWNED, ...owned);
        await until(() => h.cards.some((c) => c.id.includes("-sandbox-") || c.id.includes("-blocked-")));
        expect(h.cards.some((c) => c.id.includes("-sandbox-"))).toBe(false);
        expect((await h.store.load("T1"))!.note).toBe(
          `${BLOCKED_BY_PATHS}\n- \`${path}\`: ${said}\n\nThe worker's reason: I can't go on.`,
        );
      }
  });

test("a worker that blames the sandbox still asks when a path it names isn't one that owning more would fix", async () => {
  skipSandboxWaits();
  const asks = async (platform: "darwin" | "linux", paths: string[], ...owned: string[]) => {
    onMachine(platform, "installed");
    const h = await setUp({
      repo: await repoWith("lib/a.ts", "bun.lock"),
      opensOwned: platform === "linux",
      says: { ...CLAIM, paths },
    });
    await h.add("Add a", ...OWNED, ...owned);
    expect((await h.card("sandbox")).summary).toBe(
      `${YES}\nThe worker says the sandbox stopped it.\n\nThe worker's reason: The tests need Docker.`,
    );
  };
  await asks("linux", []);
  // Nothing is wrong with it.
  await asks("linux", ["lib/a.ts"], "lib");
  // On a Mac, a file owned by its full name can be replaced.
  await asks("darwin", ["lib/a.ts"], "lib/a.ts");
  await asks("linux", ["/elsewhere/x"]);
  await asks("linux", [".vscode/settings.json"], ".vscode/settings.json");
  await asks("linux", ["bun.lock"], "bun.lock");
  // One of several is enough.
  await asks("linux", ["lib/b.ts", "/elsewhere/x"]);
});

test("a path that owning more would fix is judged by what the worker's session may edit too", async () => {
  onMachine("darwin", "installed");
  skipSandboxWaits();
  const h = await setUp({
    says: { ...CLAIM, paths: ["lib/b.ts"] },
    workflow: { owned: { alsoEditable: ["lib/**"] } },
  });
  await h.add();
  await h.card("sandbox");
});
