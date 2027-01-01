import { expect, test } from "bun:test";
import { join } from "node:path";
import { Engine, type Card, type Listener } from "../src/tasks/engine.ts";
import { defaultWorkflow } from "../src/config/workflow.ts";
import {
  MAX_ROUNDS,
  Moves,
  allowedMoves,
  limitedNote,
  runIsIdle,
  cardId,
  cardKind,
  movesText,
  parseCardId,
  type Move,
} from "../src/tasks/moves.ts";
import { TaskStore, type Task } from "../src/tasks/store.ts";
import { addWaiver } from "../src/tasks/results/spec.ts";
import type { Forge } from "../src/merge/forge.ts";
import { withStages } from "./fixtures/lifecycle.ts";
import { tempDir } from "./temp.ts";

/** A Moves on a fresh repo, with everything it reports kept. */
async function setup(forge: Partial<Forge> = {}) {
  const repo = tempDir("orbit-moves-");
  const store = new TaskStore(repo);
  const cards: Card[] = [];
  const notices: string[] = [];
  const news: string[] = [];
  const lines: string[] = [];
  const answered: string[] = [];
  const shown: Task[] = [];
  const cleaned: string[] = [];
  const closed: string[] = [];
  const on: Listener = {
    task: (t) => shown.push(t),
    card: (c) => cards.push(c),
    feed: () => {},
    notice: (n) => notices.push(n),
    update: (text, wake, id) => news.push(`${wake ? "[wake] " : ""}${id}: ${text}`),
    thread: (id, text, stage) => lines.push(`${id} ${stage}: ${text}`),
    answered: (id, text) => answered.push(`${id} ${text}`),
  };
  const fake: Forge = {
    open: async () => "",
    required: async () => [],
    merge: async () => undefined,
    view: async () => ({ state: "OPEN", checks: [] }),
    close: async (_cwd, pr, branch) => {
      closed.push(`${pr} ${branch}`);
      return undefined;
    },
    ...forge,
  };
  const moves = new Moves({
    repo,
    store,
    on,
    forge: fake,
    cleanUp: async (t) => {
      cleaned.push(t.id);
    },
  });
  return { repo, store, moves, cards, notices, news, lines, answered, shown, cleaned, closed };
}

const task = (o: Partial<Task> = {}): Task => ({
  id: "T1",
  title: "Add a",
  stage: "build",
  status: "working",
  owned: ["src/a.ts"],
  ...o,
});

/** A task that's saved already, as every task a move is made on is. */
async function saved(h: { store: TaskStore }, o: Partial<Task> = {}): Promise<Task> {
  const t = task(o);
  await h.store.save(t);
  return t;
}

test("a dropped task stays dropped, even when a running copy saves", async () => {
  const h = await setup();
  await h.store.save(task({ status: "dropped" }));
  expect(await h.moves.change(task(), { note: "still going" })).toBe(false);
  expect(await h.store.load("T1")).toMatchObject({ status: "dropped" });
  expect(h.shown).toEqual([]);
});

test("a block is told once, until the task works again", async () => {
  const h = await setup();
  const t = task();
  await h.moves.create(t);
  expect(await h.moves.block(t, "No disk")).toBe(true);
  expect(await h.moves.block(t, "No disk")).toBe(false);
  expect(h.cards.map((c) => c.title)).toEqual(["T1 Add a - blocked"]);
  await h.moves.change(t, { status: "working" });
  expect(await h.moves.block(t, "No disk")).toBe(true);
  expect(h.news).toEqual(["[wake] T1: T1 is blocked at build: No disk", "[wake] T1: T1 is blocked at build: No disk"]);
  // quiet saves it and tells nobody.
  await h.moves.change(t, { status: "working" });
  expect(await h.moves.block(t, "No net", { quiet: true })).toBe(false);
  expect(await h.store.load("T1")).toMatchObject({ status: "blocked", note: "No net" });
  expect(h.cards).toHaveLength(2);
});

test("the step's start time is set when the stage or step moves, and only then", async () => {
  const h = await setup();
  const t = task({ step: "research" });
  await h.moves.create(t);
  expect(t.stepAt).toBeUndefined();
  await h.moves.change(t, { step: "design" });
  const at = t.stepAt!;
  expect(at).toBeGreaterThan(0);
  await Bun.sleep(5);
  await h.moves.change(t, { note: "thinking", rounds: 1 });
  expect(t.stepAt).toBe(at);
  await h.moves.change(t, { stage: "review" });
  expect(t.stepAt).toBeGreaterThan(at);
});

test("owned paths are read back from the store, unless the save sets them", async () => {
  const h = await setup();
  const running = task({ owned: ["src/old.ts"] });
  await h.store.save(task({ owned: ["src/new.ts"] }));
  await h.moves.change(running, { note: "going" });
  expect(running.owned).toEqual(["src/new.ts"]);
  await h.moves.change(running, { owned: ["src/b.ts"] });
  expect((await h.store.load("T1"))!.owned).toEqual(["src/b.ts"]);
});

test("priority is read back from the store, unless the save sets it", async () => {
  const h = await setup();
  const older = task({ stage: "spec" });
  await h.store.save(task({ stage: "spec", priority: 5 }));
  await h.moves.change(older, { note: "x" });
  expect((await h.store.load("T1"))!.priority).toBe(5);
  await h.moves.change(older, { priority: 9 });
  expect((await h.store.load("T1"))!.priority).toBe(9);
});

test("a note goes when the stage or status moves, unless the move sets one", async () => {
  const h = await setup();
  const t = await saved(h, { note: "Waiting for T2 to finish." });
  await h.moves.change(t, { stage: "review" });
  expect(t.note).toBeUndefined();
  await h.moves.change(t, { status: "needs-you", note: "Review failed" });
  expect(t.note).toBe("Review failed");
});

test("after park, a task saved as working is parked, and a blocked one never is", async () => {
  const h = await setup();
  const t = task();
  await h.moves.create(t);
  await h.moves.create(task({ id: "T2", status: "queued" }));
  await h.moves.park();
  expect((await h.store.load("T1"))!.parked).toBe(true);
  expect((await h.store.load("T2"))!.parked).toBeUndefined();
  const t2 = (await h.store.load("T2"))!;
  await h.moves.change(t2, { status: "working" });
  expect(t2.parked).toBe(true);
  await h.moves.block(t2, "boom");
  expect((await h.store.load("T2"))!.parked).toBeUndefined();
});

test("an approval is spent once the task stops for you again", async () => {
  const h = await setup();
  const t = await saved(h, { stage: "merge", approved: true });
  await h.moves.change(t, { status: "working" });
  expect(t.approved).toBe(true);
  await h.moves.change(t, { status: "needs-you" });
  expect(t.approved).toBeUndefined();
  const u = await saved(h, { id: "T2", stage: "merge", approved: true });
  await h.moves.block(u, "CI is down");
  expect(u.approved).toBeUndefined();
});

test("a save is written, recorded in the task's events and shown", async () => {
  const h = await setup();
  await h.moves.change(await saved(h), { status: "queued", note: "Waiting for a free worker." });
  const events = (await h.store.read("T1", "events.jsonl"))!
    .trim()
    .split("\n")
    .map((l) => JSON.parse(l));
  expect(events).toMatchObject([
    { type: "task", stage: "build", status: "queued", note: "Waiting for a free worker." },
  ]);
  expect(h.shown).toMatchObject([{ id: "T1", status: "queued" }]);
});

test("a task that's done or dropped is marked in the roadmap", async () => {
  const h = await setup();
  await Bun.write(join(h.repo, "docs/ROADMAP.md"), "## Plan\n\n- T1 - Add a\n- T2 - Add b\n");
  await h.moves.done(await saved(h, { branch: "orbit/t1" }), "Merged.", { notice: "T1 merged." });
  await h.moves.drop(await saved(h, { id: "T2", title: "Add b" }), "You dropped it.", { notice: "Dropped T2." });
  const roadmap = await Bun.file(join(h.repo, "docs/ROADMAP.md")).text();
  expect(roadmap).toContain("- **T1 - Add a.** On branch orbit/t1.");
  expect(roadmap).toContain("- **T2 - Add b.** Dropped: You dropped it.");
});

test("done and drop queue their news without a wake-up, and tell the user as before", async () => {
  const h = await setup();
  await h.moves.done(await saved(h, { branch: "orbit/t1" }), "Merged.", {
    notice: "T1 merged.",
    news: "T1 merged.",
    answered: "merged",
  });
  await h.moves.drop(await saved(h, { id: "T2" }), "You dropped it.", {
    notice: "Dropped T2.",
    news: "The user dropped T2.",
  });
  expect(h.news).toEqual(["T1: T1 merged.", "T2: The user dropped T2."]);
  expect(h.notices).toEqual(["T1 merged.", "Dropped T2."]);
  expect(h.answered).toEqual(["T1 merged"]);
});

test("a drop saves the task as dropped, says what it was told to, frees the task and closes its PR", async () => {
  const h = await setup();
  const t = await saved(h, { stage: "review", status: "needs-you", pr: "http://pr/1", branch: "orbit/t1" });
  await h.moves.drop(t, "You stopped it at review.", {
    notice: "Stopped T1.",
    news: "The user stopped T1 at review.",
    answered: "dropped: why",
  });
  expect(await h.store.load("T1")).toMatchObject({ status: "dropped", note: "You stopped it at review." });
  expect(h.notices).toEqual(["Stopped T1."]);
  expect(h.news).toEqual(["T1: The user stopped T1 at review."]);
  expect(h.answered).toEqual(["T1 dropped: why"]);
  expect(h.cleaned).toEqual(["T1"]);
  expect(h.closed).toEqual(["http://pr/1 orbit/t1"]);
  // Without news, the orchestrator isn't woken.
  await h.moves.drop(await saved(h, { id: "T2" }), "The orchestrator dropped it: x", {
    notice: "The orchestrator dropped T2: x",
  });
  expect(h.news).toHaveLength(1);
});

test("a PR that won't close is noted in the thread, under the task's stage", async () => {
  const h = await setup({
    view: async () => {
      throw new Error("gh is down");
    },
  });
  await h.moves.drop(
    await saved(h, { stage: "merge", status: "needs-you", pr: "http://pr/1", branch: "b" }),
    "You dropped it.",
    { notice: "Dropped T1." },
  );
  expect(h.lines).toEqual(["T1 merge: Dropped, but Orbit couldn't close the PR: gh is down"]);
});

test("a card ID names its task and kind, and every card gets its own", () => {
  const a = cardId("T3", "review");
  const b = cardId("T3", "review");
  expect(a).not.toBe(b);
  expect(parseCardId(a)).toEqual({ taskId: "T3", kind: "review" });
  for (const kind of ["spec", "blocked", "review", "merge"] as const)
    expect(parseCardId(cardId("T12", kind))).toEqual({ taskId: "T12", kind });
  expect(cardKind("T2-merge-x")).toBe("merge");
  expect(parseCardId("T3-other-x")).toBeUndefined();
  expect(parseCardId("nonsense")).toBeUndefined();
});

test("restore posts again the card of a task that was waiting, and a restored block counts as told", async () => {
  const h = await setup();
  const blocked = await saved(h, { status: "blocked", note: "No disk" });
  await h.moves.restore(blocked);
  await h.moves.restore(
    await saved(h, { id: "T2", stage: "merge", status: "needs-you", pr: "http://pr/2", note: "risk is high" }),
  );
  await h.moves.restore(await saved(h, { id: "T3", stage: "review", status: "needs-you", note: "Review failed" }));
  expect(h.cards.map((c) => [cardKind(c.id), c.title])).toEqual([
    ["blocked", "T1 Add a - blocked"],
    ["merge", "T2 Add a - PR held for you"],
    ["review", "T3 Add a - review failed"],
  ]);
  // With nothing saved about the hold, every section is still there.
  expect(h.cards[1]!.summary).toStartWith(
    "http://pr/2\n\n### Held because\nNone on record.\n\n### Not re-reviewed\nNone.",
  );
  expect(await h.moves.block(blocked, "No disk")).toBe(false);
});

test("a held PR's card is rebuilt after a restart from the task's saved files", async () => {
  const h = await setup();
  const t = task({ stage: "merge", status: "working", pr: "http://pr/1", overruled: "claude overruled: wrong" });
  await h.moves.create(t);
  await h.store.write(
    "T1",
    "review.json",
    JSON.stringify([{ reviewer: "claude", verdict: "changes", risk: "low", summary: "s", findings: ["No test"] }]),
  );
  await h.store.write("T1", "spec.md", addWaiver("# Spec", { criterion: "1. a", reason: "later" }));
  const gate = {
    checks: [{ name: "ci", state: "fail" as const }],
    reasons: [{ why: "failed-checks" as const, checks: ["ci"] }],
    commits: ["1234abc fix: late"],
  };
  await h.moves.hold(t, { note: "check ci failed", gate, text: await h.moves.heldMessage(t, gate), news: "held" });
  // A new Moves has only what's on disk.
  const cards: Card[] = [];
  const store = new TaskStore(h.repo);
  const restarted = new Moves({
    repo: h.repo,
    store,
    on: { task: () => {}, card: (c) => cards.push(c), feed: () => {}, notice: () => {} },
    forge: {} as Forge,
    cleanUp: async () => {},
  });
  await restarted.restore((await store.load("T1"))!);
  expect(cards[0]!.summary).toBe(h.cards[0]!.summary);
  expect(cards[0]!.actions).toEqual(["merge", "leave it"]);
  expect(cards[0]!.summary).toContain(
    "### Not re-reviewed\n- claude: No test\n\n### Messages to the worker\nNone.\n\n### Commits since review\n- 1234abc fix: late\n\n### Checks\n- ci: fail\n\n### Waivers\n- 1. a\n  Reason: later\n\n### What to try\n- Rerun ci",
  );
});

test("next resolves on the task's first saved state that matches, the current one included", async () => {
  const h = await setup();
  const t = task();
  await h.moves.create(t);
  expect(await h.moves.next("T1", (x) => x.status === "working")).toMatchObject({ status: "working" });
  const blocked = h.moves.next("T1", (x) => x.status === "blocked");
  const other = h.moves.next("T2", (x) => x.status === "blocked");
  let settled = false;
  void other.then(() => {
    settled = true;
  });
  await h.moves.change(t, { status: "queued" });
  await h.moves.block(t, "No disk");
  // It resolves with the state it matched, after what the move did at once: the card is there.
  expect(await blocked).toMatchObject({ status: "blocked", note: "No disk" });
  expect(h.cards).toHaveLength(1);
  await Bun.sleep(10);
  expect(settled).toBe(false);
});

test("each kind of task allows its own moves", () => {
  const moves = (o: Partial<Task>) => allowedMoves(task(o)).moves.join(" ");
  expect(moves({ stage: "spec", status: "needs-you" })).toBe("prioritise drop_task recreate_task");
  expect(moves({ stage: "spec", status: "blocked" })).toBe("add_owned_paths prioritise drop_task recreate_task");
  expect(moves({ status: "working" })).toBe("waive prioritise drop_task recreate_task");
  expect(moves({ status: "blocked" })).toBe(
    "send_back add_owned_paths ask_user waive prioritise drop_task recreate_task",
  );
  expect(moves({ stage: "review", status: "needs-you" })).toBe(
    "send_back add_owned_paths overrule ask_user waive prioritise drop_task recreate_task",
  );
  expect(moves({ status: "blocked", question: { id: "q", text: "?" } })).not.toContain("ask_user");
  expect(moves({ status: "done" })).toBe("ask_user");
  expect(moves({ status: "dropped" })).toBe("ask_user recreate_task");
  expect(movesText(task({ stage: "spec", status: "done" }))).toBe(" Moves: none. Send-backs left: 2.");
});

test("send-backs left count down to none, and then send_back goes", () => {
  const at = (sentBack?: number) => allowedMoves(task({ status: "blocked", sentBack }));
  expect(at().sendBacksLeft).toBe(MAX_ROUNDS);
  expect(at(1).sendBacksLeft).toBe(1);
  expect(at(1).moves).toContain("send_back");
  for (const n of [MAX_ROUNDS, MAX_ROUNDS + 1]) {
    expect(at(n).sendBacksLeft).toBe(0);
    expect(at(n).moves).not.toContain("send_back");
  }
});

test("the engine refuses a move exactly when allowedMoves leaves it out", async () => {
  const { repo, store } = await setup();
  const engine = new Engine(
    repo,
    withStages(defaultWorkflow),
    store,
    async () => {
      throw new Error("no agents");
    },
    { task: () => {}, card: () => {}, feed: () => {}, notice: () => {} },
    { worker: "", reviewer: "" },
  );
  // Each call stops just past its guard, so an allowed move changes nothing that matters and starts nothing.
  const past = "past the guard";
  const event = store.event.bind(store);
  store.event = async (id, e) => {
    if ((e as { type: string }).type === "choice") throw new Error(past);
    return event(id, e);
  };
  engine.createTask = async () => {
    throw new Error(past);
  };
  const calls: Record<Move, [() => Promise<unknown>, string]> = {
    send_back: [() => engine.sendBack("T1", "n"), past],
    add_owned_paths: [() => engine.addOwnedPaths("T1", [], "r"), "at least one path"],
    overrule: [() => engine.overrule("T1", "x", " "), "needs a written reason"],
    ask_user: [() => engine.askUser("T1", " ", []), "needs some text"],
    waive: [() => engine.waive("T1", " ", "r"), "needs the criterion"],
    prioritise: [() => engine.prioritise("T1"), past],
    drop_task: [() => engine.dropTask("T1", "r"), past],
    recreate_task: [() => engine.recreateTask("T1", "r"), past],
  };
  const wrong: string[] = [];
  for (const stage of ["spec", "build", "review", "merge"] as const)
    for (const status of ["queued", "working", "blocked", "needs-you", "done", "dropped"] as const)
      for (const sentBack of [0, MAX_ROUNDS])
        for (const question of [undefined, { id: "q", text: "?" }])
          for (const [move, [call, through]] of Object.entries(calls) as [Move, [() => Promise<unknown>, string]][]) {
            const t = task({ stage, status, sentBack, question });
            await store.save(t);
            const said = await call().then(
              () => "no error",
              (e: Error) => e.message,
            );
            if (said.includes(through) !== allowedMoves(t).moves.includes(move))
              wrong.push(`${move} ${stage} ${status} ${sentBack} ${!!question}: ${said}`);
          }
  expect(wrong).toEqual([]);
});

test("the run is idle only when nothing is working or able to start", () => {
  const t = (id: string, status: Task["status"], o: Partial<Task> = {}) => task({ id, status, ...o });
  const idle: Task[][] = [
    [],
    [t("T1", "done"), t("T2", "dropped")],
    [t("T1", "needs-you"), t("T2", "blocked")],
    // Queued behind one that waits, however far down.
    [t("T1", "needs-you"), t("T2", "queued", { after: ["T1"] }), t("T3", "queued", { after: ["T2"] })],
    [t("T1", "blocked"), t("T2", "done"), t("T3", "queued", { after: ["T2", "T1"] })],
    // A merge held behind a fix that waits.
    [t("T1", "working", { stage: "merge", heldBy: "T2" }), t("T2", "blocked", { mainFix: true })],
  ];
  const busy: Task[][] = [
    [t("T1", "working"), t("T2", "blocked")],
    [t("T1", "queued")],
    [t("T1", "done"), t("T2", "queued", { after: ["T1"] })],
    // The queue is about to block it, and that tells the orchestrator.
    [t("T1", "dropped"), t("T2", "queued", { after: ["T1"] })],
    [t("T1", "blocked", { halted: true })],
    [t("T1", "working", { stage: "merge", heldBy: "T2" }), t("T2", "working", { mainFix: true })],
    [t("T1", "working", { stage: "merge", heldBy: "T2" }), t("T2", "done", { mainFix: true })],
  ];
  expect(idle.map(runIsIdle)).toEqual(idle.map(() => true));
  expect(busy.map(runIsIdle)).toEqual(busy.map(() => false));
});

test("a task that ends or stops is recorded for the idle wake-up, and a quiet block or a refused save isn't", async () => {
  const h = await setup();
  const said = { notice: "n", news: "x" };
  await h.moves.done(await saved(h), "", said);
  await h.moves.drop(await saved(h, { id: "T2" }), "", said);
  await h.moves.block(await saved(h, { id: "T3" }), "No disk");
  await h.moves.hold(await saved(h, { id: "T4" }), {
    note: "big",
    gate: { checks: [], reasons: [] },
    text: "",
    news: "held",
  });
  await h.moves.block(await saved(h, { id: "T5" }), "No net", { quiet: true });
  await h.moves.done(task({ id: "T2" }), "", said);
  expect(h.store.idleWake().map(({ id, what, held }) => ({ id, what, held }))).toEqual([
    { id: "T1", what: "T1 (Add a) is done", held: undefined },
    { id: "T2", what: "T2 (Add a) was dropped", held: undefined },
    { id: "T3", what: "T3 (Add a) is blocked", held: undefined },
    { id: "T4", what: "T4 (Add a) has its PR held for the user", held: true },
  ]);
});

test("a stop from a stale copy of a dropped task tells nobody and leaves its idle record alone", async () => {
  const h = await setup();
  await h.moves.drop(await saved(h), "", { notice: "n", news: "dropped" });
  const before = h.store.idleWake();
  expect(before.map((w) => w.what)).toEqual(["T1 (Add a) was dropped"]);
  expect(await h.moves.block(task(), "No disk")).toBe(false);
  await h.moves.needsYou(task(), "review", "Changes", "", "news");
  await h.moves.hold(task(), { note: "big", gate: { checks: [], reasons: [] }, text: "", news: "held" });
  expect(h.store.idleWake()).toEqual(before);
  expect(h.cards).toEqual([]);
  expect(h.news).toEqual(["T1: dropped"]);
});

test("a wait for a usage limit names the agent and the local time, and the day when it isn't today", () => {
  const now = new Date(2026, 11, 26, 18, 46).getTime();
  expect(limitedNote({ agent: "antigravity", until: new Date(2026, 11, 26, 19, 54).getTime() }, now)).toBe(
    "Antigravity is out of quota until 19:54",
  );
  expect(limitedNote({ agent: "claude", until: new Date(2026, 11, 27, 0, 5).getTime() }, now)).toBe(
    "Claude is out of quota until Sun 27 Dec 00:05",
  );
});

test("a wait for a usage limit wakes nobody, survives an older copy's save, and closes its card when the task starts", async () => {
  const h = await setup();
  const t = await saved(h, { stage: "review" }),
    older = { ...t };
  const limited = { agent: "antigravity" as const, until: Date.now() + 60_000 };
  await h.moves.waitForQuota(t, limited);
  expect(h.cards).toMatchObject([{ taskId: "T1", stage: "review", waits: true, actions: ["retry", "drop"] }]);
  expect(h.news).toEqual([]);
  await h.moves.change({ ...older, status: "queued" }, { priority: 1 });
  expect(await h.store.load("T1")).toMatchObject({ status: "queued", limited });
  expect(h.answered).toEqual([]);
  await h.moves.change(t, { status: "working" });
  expect((await h.store.load("T1"))!.limited).toBeUndefined();
  expect(h.answered).toEqual(["T1 Orbit is trying the review again"]);
});

for (const stage of ["spec", "build", "merge"])
  test(`a wait for a usage limit at ${stage} stays there, and its words name it`, async () => {
    const h = await setup();
    const t = await saved(h, { stage });
    await h.moves.waitForQuota(t, { agent: "claude", until: Date.now() + 60_000 });
    expect(await h.store.load("T1")).toMatchObject({ stage, status: "queued" });
    expect(h.cards).toMatchObject([
      {
        stage,
        title: expect.stringContaining("out of quota"),
        actions: ["retry", "drop"],
        summary: expect.stringContaining(`Orbit then tries the ${stage} again by itself.`),
      },
    ]);
    await h.moves.change(t, { stage: stage === "spec" ? "spec" : "build", status: "working" });
    expect(h.answered).toEqual([`T1 Orbit is trying the ${stage} again`]);
  });

test("a spec or a merge that waits for a usage limit is busy, though a task it builds on is blocked", () => {
  const dep = task({ id: "T1", stage: "build", status: "blocked" });
  const next = (stage: string) => runIsIdle([dep, task({ id: "T2", stage, status: "queued", after: ["T1"] })]);
  expect([next("spec"), next("merge"), next("build")]).toEqual([false, false, true]);
});

/** A change to one field, the value it starts with, and what it becomes. */
const FIELDS: [string, Partial<Task>, Partial<Task>][] = [
  ["owned", {}, { owned: ["src/b.ts"] }],
  ["question", {}, { question: { id: "T1-question-1", text: "Which?" } }],
  ["a closed question", { question: { id: "T1-question-1", text: "Which?" } }, { question: undefined }],
  ["priority", {}, { priority: 5 }],
  ["limited", { status: "queued" }, { limited: { agent: "claude", until: 9 } }],
  ["tryLimited", { status: "queued" }, { tryLimited: true }],
  ["reviewSpec", { stage: "spec" }, { reviewSpec: true }],
  [
    "the lifecycle",
    { stage: "spec", lifecycle: defaultWorkflow.lifecycle, lifecycleName: "one" },
    { lifecycle: defaultWorkflow.lifecycle.slice(1), lifecycleName: "two" },
  ],
  ["base", {}, { base: "abc" }],
  ["gate", { gate: { checks: [], reasons: [] } }, { gate: undefined }],
];

for (const [what, from, to] of FIELDS)
  test(`a change to ${what} and one to another field from a second copy are both saved, in any order`, async () => {
    for (const order of ["first", "last", "together"]) {
      const h = await setup();
      await h.store.save(task(from));
      const [a, b] = [(await h.store.load("T1"))!, (await h.store.load("T1"))!];
      const one = () => h.moves.change(a, to),
        other = () => h.moves.change(b, { rounds: 2 });
      if (order === "together") expect(await Promise.all([one(), other()])).toEqual([true, true]);
      else for (const run of order === "first" ? [one, other] : [other, one]) expect(await run()).toBe(true);
      const saved = (await h.store.load("T1"))!;
      expect(saved).toEqual(task({ ...from, ...to, rounds: 2 }));
      // The copy that saved last has both.
      if (order !== "together") expect(order === "first" ? b : a).toEqual(saved);
    }
  });

test("when two copies change the same field, the change applied last is saved", async () => {
  const h = await setup();
  await h.store.save(task());
  const [a, b] = [(await h.store.load("T1"))!, (await h.store.load("T1"))!];
  await h.moves.change(b, { risk: "high" });
  await h.moves.change(a, { risk: "low" });
  expect((await h.store.load("T1"))!.risk).toBe("low");
  await Promise.all([h.moves.change(a, { risk: "medium" }), h.moves.change(b, { risk: "high" })]);
  expect((await h.store.load("T1"))!.risk).toBe("high");
});

test("a change that expects the task still at spec is refused once it isn't, and nobody is told", async () => {
  const h = await setup();
  await h.store.save(task({ stage: "spec" }));
  const atSpec = (t: Task) => t.stage === "spec";
  const copy = (await h.store.load("T1"))!;
  expect(await h.moves.change(copy, { note: "drafting" }, atSpec)).toBe(true);
  await h.moves.change((await h.store.load("T1"))!, { stage: "build" });
  const now = (await h.store.load("T1"))!;
  const events = await h.store.read("T1", "events.jsonl");
  h.shown.length = 0;
  // A copy that isn't at spec itself, so only what the change expects can refuse it.
  const other = (await h.store.load("T1"))!;
  expect(await h.moves.change(other, { priority: 1, status: "queued" }, atSpec)).toBe(false);
  expect(other).toEqual(now);
  expect(await h.store.load("T1")).toEqual(now);
  expect(await h.store.read("T1", "events.jsonl")).toBe(events);
  expect([h.shown, h.answered, h.notices, h.news, h.lines, h.cards]).toEqual([[], [], [], [], [], []]);
  // The copy that's still at spec is refused in the same way. With no expectation it isn't, and it can't pull the task back.
  expect(await h.moves.change(copy, { note: "late" }, atSpec)).toBe(false);
  expect(await h.moves.change(copy, { note: "late" })).toBe(true);
  expect(copy.stage).toBe("build");
  // A change to a dropped task is refused whatever it expects.
  await h.moves.change(other, { status: "dropped" });
  expect(await h.moves.change(now, { note: "late" })).toBe(false);
});

test("an edit made on the copy itself is never saved", async () => {
  const h = await setup();
  await h.store.save(task({ rounds: 1 }));
  const copy = (await h.store.load("T1"))!;
  copy.rounds = 9;
  copy.halted = true;
  await h.moves.change(copy, { note: "x" });
  expect(await h.store.load("T1")).toEqual(task({ rounds: 1, note: "x" }));
  expect(copy).toEqual(task({ rounds: 1, note: "x" }));
});

test("a change that builds on a saved value goes by the saved one, so two from older copies both count", async () => {
  const h = await setup();
  await h.store.save(task({ rounds: 1 }));
  const [a, b] = [(await h.store.load("T1"))!, (await h.store.load("T1"))!];
  const add = (path: string) => (saved: Task) => ({ rounds: (saved.rounds ?? 0) + 1, owned: [...saved.owned, path] });
  await Promise.all([h.moves.change(a, add("b.ts")), h.moves.change(b, add("c.ts"))]);
  expect(await h.store.load("T1")).toMatchObject({ rounds: 3, owned: ["src/a.ts", "b.ts", "c.ts"] });
});

const used = (input: number) => ({ input, output: 0, cacheRead: 0, cacheWrite: 0 });

test("tokens counted on a task are added once, by its next change, whichever copy makes it", async () => {
  const h = await setup();
  await h.store.save(task({ tokens: { spec: used(1) } }));
  const [a, b] = [(await h.store.load("T1"))!, (await h.store.load("T1"))!];
  h.moves.count("T1", "spec", used(10));
  h.moves.count("T1", "build", used(5));
  const saving = h.moves.change(a, { note: "one" });
  await Promise.resolve();
  h.moves.count("T1", "build", used(3));
  await Promise.all([saving, h.moves.change(b, {})]);
  await h.moves.change(a, {});
  expect((await h.store.load("T1"))!.tokens).toEqual({ spec: used(11), build: used(8) });
});

test("tokens counted when a write fails are saved by the next change", async () => {
  const h = await setup();
  await h.store.save(task());
  const copy = (await h.store.load("T1"))!;
  h.moves.count("T1", "build", used(5));
  const save = h.store.save;
  h.store.save = async () => {
    h.moves.count("T1", "build", used(2));
    throw new Error("disk full");
  };
  await expect(h.moves.change(copy, {})).rejects.toThrow("disk full");
  h.store.save = save;
  await h.moves.change(copy, {});
  expect((await h.store.load("T1"))!.tokens).toEqual({ build: used(7) });
});

test("keepTokens puts what was counted on disk at once, and no later change adds it again", async () => {
  const h = await setup();
  await h.store.save(task({ tokens: { build: used(1) } }));
  const copy = (await h.store.load("T1"))!;
  h.moves.count("T1", "build", used(5));
  h.moves.keepTokens();
  h.moves.keepTokens();
  expect(h.store.current("T1")!.tokens).toEqual({ build: used(6) });
  await h.moves.change(copy, { note: "x" });
  expect((await h.store.load("T1"))!.tokens).toEqual({ build: used(6) });
});

test("a change whose write fails is saved by the next one from the same copy", async () => {
  const h = await setup();
  await h.store.save(task());
  const copy = (await h.store.load("T1"))!;
  const save = h.store.save;
  h.store.save = async () => {
    throw new Error("disk full");
  };
  await expect(h.moves.change(copy, { stage: "merge" })).rejects.toThrow("disk full");
  h.store.save = save;
  expect(await h.moves.block(copy, "disk full")).toBe(true);
  expect(await h.store.load("T1")).toMatchObject({ stage: "merge", status: "blocked" });
});

test("the rules go by the saved task, not by an older copy", async () => {
  const h = await setup();
  await h.store.save(task({ status: "needs-you" }));
  const older = async () => (await h.store.load("T1"))!;
  const a = await older(),
    b = await older();
  const limited = { agent: "claude" as const, until: 9 };
  await h.moves.change(await older(), {
    stage: "review",
    status: "queued",
    limited,
    note: "Out of quota",
    question: { id: "q", text: "?" },
  });
  h.answered.length = 0;
  // To this copy it's still at build. The saved task is at review already, so its note stays and its step's time doesn't start again.
  const at = (await older()).stepAt;
  await Bun.sleep(5);
  await h.moves.change(a, { stage: "review" });
  expect(await older()).toMatchObject({ note: "Out of quota", stepAt: at, limited });
  await h.moves.change(b, { status: "working" });
  const now = await older();
  expect([now.note, now.limited, now.question]).toEqual([undefined, undefined, undefined]);
  expect(h.answered).toEqual([
    "T1 Orbit moved the task on, so the question is closed.",
    "T1 Orbit is trying the review again",
  ]);
  // An approval saved from another copy is spent by a stop from this one.
  await h.moves.change(await older(), { approved: true });
  await h.moves.change(b, { status: "needs-you" });
  expect((await older()).approved).toBeUndefined();
});

test("park keeps a change saved after it listed the tasks, and leaves one that stopped since", async () => {
  const h = await setup();
  await h.store.save(task());
  await h.store.save(task({ id: "T2" }));
  const list = h.store.list.bind(h.store);
  h.store.list = async () => {
    const all = await list();
    await h.moves.change((await h.store.load("T1"))!, { priority: 4 });
    await h.moves.block((await h.store.load("T2"))!, "No disk");
    return all;
  };
  await h.moves.park();
  expect(await h.store.load("T1")).toMatchObject({ status: "working", parked: true, priority: 4 });
  expect(await h.store.load("T2")).toEqual(task({ id: "T2", status: "blocked", note: "No disk" }));
});
