import { afterAll, expect, test } from "bun:test";
import { join } from "node:path";
import { Engine, type Card, type StartAgent } from "../src/tasks/engine.ts";
import { TaskStore } from "../src/tasks/store.ts";
import { defaultWorkflow, type Workflow } from "../src/config/workflow.ts";
import { createServer, serveMcp } from "../src/mcp/server.ts";
import { callTool, specMarkdown } from "./fixtures/stage.ts";
import { skipOriginCheck } from "./fixtures/origin.ts";
import { withStages } from "./fixtures/lifecycle.ts";
import { initRepo } from "./repo.ts";
import { tempDir } from "./temp.ts";

skipOriginCheck();
const servers: { stop(): void }[] = [];
afterAll(() => {
  for (const s of servers) s.stop();
});
const until = async (f: () => boolean, ms = 15_000) => {
  const end = Date.now() + ms;
  while (!f() && Date.now() < end) await Bun.sleep(20);
  expect(f()).toBe(true);
};

type Advance = "approve" | "auto" | "delegate";
const flow = (advance: Advance, protect: string[] = []): Workflow =>
  withStages({
    ...defaultWorkflow,
    spec: { ...defaultWorkflow.spec, advance },
    merge: { ...defaultWorkflow.merge, protect },
  });

async function setup(advance: Advance = "delegate", owned = ["src/a.ts"], protect: string[] = []) {
  const repo = tempDir();
  await initRepo(repo);
  const store = new TaskStore(repo);
  const woke: string[] = [];
  /** The hold each wake-up handed over. */
  const holds: string[] = [];
  const cards: Card[] = [];
  const notices: string[] = [];
  const reports: string[] = [];
  /** What the answered hook shows, worded as the runtime does: the orchestrator's moves have no `by`, so it prefixes them. */
  const answers: string[] = [];
  /** What each answered call gives the chat: false for nothing. */
  const answerChats: (string | false | undefined)[] = [];
  /** What the engine put in threads, in order. */
  const thread: string[] = [];
  /** What the spec agent was prompted with. */
  const prompts: string[] = [];
  let drafts = 0;
  const agents: StartAgent = async (o) => ({
    async prompt(text: string) {
      if (o.instructions?.includes("You are a spec agent")) {
        prompts.push(text);
        await callTool(o, "submit_spec", { markdown: specMarkdown(owned, `DRAFT ${++drafts}`) });
      }
      // A worker never finishes: these tests stop at the spec.
      else await new Promise(() => {});
      o.onEvent({ kind: "done", stopReason: "end_turn" });
    },
    async cancel() {},
    close() {},
  });
  const listener = {
    task: () => {},
    thread: (id: string, text: string) => thread.push(`${id}: ${text}`),
    card: (c: Card) => cards.push(c),
    feed: () => {},
    notice: (n: string) => notices.push(n),
    report: (_id: string, e: { kind: string }) => reports.push(e.kind),
    answered: (_id: string, t: string, by?: string, chat?: string | false) => {
      answers.push(by ? t : "the orchestrator " + t);
      answerChats.push(chat);
    },
    update: (u: string, wake?: boolean, _id?: string, hold?: string) => {
      if (wake) {
        woke.push(u);
        holds.push(hold!);
      }
    },
  };
  const make = (w: Workflow) =>
    new Engine(repo, w, store, agents, listener, { worker: "", reviewer: "", spec: "You are a spec agent" });
  const engine = make(flow(advance, protect));
  servers.push(serveMcp(engine, store));
  const server = createServer(engine, store);
  let id = 0;
  const call = async (name: string, args: object) =>
    (await server.respond({ id: ++id, method: "tools/call", params: { name, arguments: args } })) as any;
  const text = (r: any): string => r.error?.message ?? r.result.content[0].text;
  const refused = (r: any) => !!r.error || !!r.result?.isError;
  const create = async () => {
    await engine.createTask({ title: "Add a", brief: "x", owned: ["src"] });
  };
  return {
    repo,
    store,
    engine,
    make,
    thread,
    woke,
    holds,
    cards,
    notices,
    reports,
    answers,
    answerChats,
    prompts,
    call,
    text,
    refused,
    create,
  };
}
type H = Awaited<ReturnType<typeof setup>>;
const stateOf = async (h: H) => (await h.store.load("T1"))!;
const held = async (h: H) => {
  const h2 = h;
  await h2.create();
  await until(() => h2.woke.length === 1);
  return h2;
};

test("a delegated draft wakes the orchestrator with the draft and owned paths, and the task isn't needs-you", async () => {
  const h = await held(await setup());
  expect(h.woke[0]).toContain("DRAFT 1");
  expect(h.woke[0]).toContain("src/a.ts");
  expect(h.woke[0]).toMatch(/approve_spec/);
  expect(h.woke[0]).toMatch(/revise_spec/);
  expect(h.woke[0]).toMatch(/end your turn/);
  expect(h.reports).toContain("result");
  const t = await stateOf(h);
  expect(t.status).toBe("working");
  expect(t.note).toMatch(/orchestrator is reading the spec/);
});

test("approve_spec moves the spec on as the user's approval does, and logs the reason", async () => {
  const h = await held(await setup());
  const r = await h.call("approve_spec", { id: "T1", reason: "routine job" });
  expect(h.refused(r)).toBe(false);
  expect((await stateOf(h)).stage).toBe("build");
  expect(await h.store.read("T1", "spec.md")).toContain("DRAFT 1");
  expect(h.notices.some((n) => /orchestrator approved T1's spec/.test(n))).toBe(true);
  // The thread's answer line reads "the orchestrator approved", not "the orchestrator approved by the orchestrator".
  expect(h.answers).toEqual(["the orchestrator approved"]);
  const events = (await h.store.read("T1", "events.jsonl")) ?? "";
  expect(events).toContain('"approve_spec"');
  expect(events).toContain("routine job");
});

test("revise_spec sends the note to the spec agent as the orchestrator's, and the new draft comes back", async () => {
  const h = await held(await setup());
  const r = await h.call("revise_spec", { id: "T1", note: "Drop the extra flag", reason: "scope" });
  expect(h.refused(r)).toBe(false);
  await until(() => h.woke.length === 2);
  expect(h.woke[1]).toContain("DRAFT 2");
  const sent = h.prompts.at(-1)!;
  expect(sent).toContain("Drop the extra flag");
  expect(sent).toMatch(/orchestrator wrote this note[^:]*not the user/);
  expect((await stateOf(h)).stage).toBe("spec");
  expect((await stateOf(h)).status).toBe("working");
});

for (const tool of ["approve_spec", "revise_spec"]) {
  const args = tool === "revise_spec" ? { id: "T1", note: "n", reason: "r" } : { id: "T1", reason: "r" };

  test(`${tool} is refused when the orchestrator isn't holding the draft`, async () => {
    // A protected path sends the spec to the user when the turn ends.
    const h = await held(await setup("delegate", [".github/"], [".github/**"]));
    await h.engine.specTurnEnded([{ id: "T1", hold: h.holds[0]! }]);
    const r = await h.call(tool, args);
    expect(h.refused(r)).toBe(true);
    expect(h.text(r)).toMatch(/aren't holding/);
    expect((await stateOf(h)).status).toBe("needs-you");
  });

  test(`${tool} is refused past spec`, async () => {
    const h = await held(await setup());
    await h.call("approve_spec", { id: "T1", reason: "r" });
    const r = await h.call(tool, args);
    expect(h.refused(r)).toBe(true);
    expect(h.text(r)).toMatch(/not at spec/);
  });

  for (const advance of ["approve", "auto"] as const) {
    test(`${tool} is refused with advance: ${advance}`, async () => {
      const h = await setup(advance);
      await h.create();
      await until(() => h.cards.length > 0 || h.notices.length > 1);
      const r = await h.call(tool, args);
      expect(h.refused(r)).toBe(true);
      expect(h.woke).toEqual([]);
    });
  }

  test(`${tool} is refused once the config's level is turned down, and changes nothing`, async () => {
    const h = await held(await setup());
    (h.engine as any).workflow = flow("approve");
    const r = await h.call(tool, args);
    expect(h.refused(r)).toBe(true);
    expect(h.text(r)).toMatch(/delegate/);
    const t = await stateOf(h);
    expect(t.stage).toBe("spec");
    expect(t.status).toBe("working");
  });

  test(`${tool} is refused once the saved lifecycle isn't delegate`, async () => {
    const h = await held(await setup());
    const t = await stateOf(h);
    await h.store.write("T1", "task.json", JSON.stringify({ ...t, lifecycle: flow("approve").lifecycle }));
    expect(h.refused(await h.call(tool, args))).toBe(true);
  });

  for (const [what, line] of [
    ["a say from you", { kind: "say", at: 1, from: "you", text: "hold on" }],
    ["a reply", { kind: "answer", at: 1, id: "T1-question-1", answer: { kind: "reply", text: "b" } }],
  ] as const) {
    test(`${tool} is refused after ${what} in the thread`, async () => {
      const h = await held(await setup());
      await h.store.write("T1", "thread.jsonl", JSON.stringify(line) + "\n");
      const r = await h.call(tool, args);
      expect(h.refused(r)).toBe(true);
      expect(h.text(r)).toMatch(/written in/);
      expect((await stateOf(h)).stage).toBe("spec");
    });
  }

  test(`${tool} isn't stopped by the orchestrator's own thread lines`, async () => {
    const h = await held(await setup());
    await h.store.write(
      "T1",
      "thread.jsonl",
      JSON.stringify({ kind: "say", at: 1, from: "orchestrator", text: "hi" }) + "\n",
    );
    expect(h.refused(await h.call(tool, args))).toBe(false);
  });
}

for (const [owned, ok] of [
  [[".github/"], false],
  [[".github/workflows/ci.yml"], false],
  [["src/"], true],
] as const) {
  test(`approve_spec with owned ${owned[0]} and protect .github/** is ${ok ? "allowed" : "refused"}`, async () => {
    const h = await held(await setup("delegate", [...owned], [".github/**"]));
    const r = await h.call("approve_spec", { id: "T1", reason: "r" });
    expect(h.refused(r)).toBe(!ok);
    if (!ok) {
      expect(h.text(r)).toMatch(/protects/);
      expect((await stateOf(h)).stage).toBe("spec");
      // revising approves nothing, so it has no protect check.
      expect(h.refused(await h.call("revise_spec", { id: "T1", note: "n", reason: "r" }))).toBe(false);
    }
  });
}

for (const owned of ["db/migrations", "db/migrations/", "db/migrations/**"])
  test(`a spec that owns ${owned} is protected by **/migrations`, async () => {
    const h = await held(await setup("delegate", [owned], ["**/migrations"]));
    const r = await h.call("approve_spec", { id: "T1", reason: "r" });
    expect(h.refused(r)).toBe(true);
    expect(h.text(r)).toMatch(/protects/);
  });

test("a turn that ends with neither call approves the spec for the user", async () => {
  const h = await held(await setup());
  await h.engine.specTurnEnded([{ id: "T1", hold: h.holds[0]! }]);
  expect((await stateOf(h)).stage).toBe("build");
  expect(h.answers).toContain("the orchestrator approved");
  expect(h.thread).toContain("T1: Approved for you: the orchestrator didn't decide");
  expect(await h.store.read("T1", "spec.md")).toContain("DRAFT 1");
  expect(h.refused(await h.call("approve_spec", { id: "T1", reason: "r" }))).toBe(true);
});

test("a turn that never read the draft hands the spec to the user", async () => {
  const h = await held(await setup());
  await h.engine.specTurnEnded([{ id: "T1", hold: h.holds[0]! }], false);
  expect((await stateOf(h)).status).toBe("needs-you");
  expect((await stateOf(h)).stage).toBe("spec");
});

test("a turn that ends with neither call after the user wrote hands the spec to the user", async () => {
  const h = await held(await setup());
  await h.store.write("T1", "spec-user", "1");
  await h.engine.specTurnEnded([{ id: "T1", hold: h.holds[0]! }]);
  expect((await stateOf(h)).status).toBe("needs-you");
  expect(h.cards.some((c) => c.taskId === "T1" && c.id.includes("-spec-"))).toBe(true);
});

test("a refused call still ends with the spec going to the user", async () => {
  const h = await held(await setup("delegate", [".github/"], [".github/**"]));
  expect(h.refused(await h.call("approve_spec", { id: "T1", reason: "r" }))).toBe(true);
  await h.engine.specTurnEnded([{ id: "T1", hold: h.holds[0]! }]);
  expect((await stateOf(h)).status).toBe("needs-you");
});

test("a revised draft that lands before the revising turn ends goes to the orchestrator, not the user", async () => {
  const h = await held(await setup());
  await h.call("revise_spec", { id: "T1", note: "n", reason: "r" });
  await until(() => h.woke.length === 2);
  // The first turn ends now, holding only the first draft's news.
  await h.engine.specTurnEnded([{ id: "T1", hold: h.holds[0]! }]);
  expect((await stateOf(h)).status).toBe("working");
  expect(h.refused(await h.call("approve_spec", { id: "T1", reason: "r" }))).toBe(false);
});

test("a turn that approved leaves the task alone when it ends", async () => {
  const h = await held(await setup());
  await h.call("approve_spec", { id: "T1", reason: "r" });
  await h.engine.specTurnEnded([{ id: "T1", hold: h.holds[0]! }]);
  expect((await stateOf(h)).stage).toBe("build");
});

test("a held spec goes to the user after a restart", async () => {
  const h = await held(await setup());
  await h.make(flow("delegate")).resume();
  const t = await stateOf(h);
  expect(t.stage).toBe("spec");
  expect(t.status).toBe("needs-you");
});

test("your approval on the card wins over the orchestrator's hold", async () => {
  const h = await held(await setup());
  await h.engine.decide(h.cards.findLast((c) => c.id.includes("-spec-"))!.id, "approve");
  expect((await stateOf(h)).stage).toBe("build");
  expect(h.refused(await h.call("approve_spec", { id: "T1", reason: "r" }))).toBe(true);
});

test("your written reply goes to the spec agent, and the next draft is yours", async () => {
  const h = await held(await setup());
  expect(await h.engine.replySpec("T1", "Use a different name")).toBe(true);
  await until(() => h.prompts.length === 2);
  expect(h.prompts[1]).toContain("The user replied");
  await until(() => h.cards.length === 2);
  await h.engine.moves.next("T1", (t) => t.status === "needs-you");
  expect(h.woke.length).toBe(1);
  expect(h.refused(await h.call("approve_spec", { id: "T1", reason: "r" }))).toBe(true);
});

test("with approve nothing is held and the orchestrator isn't woken", async () => {
  const h = await setup("approve");
  await h.create();
  await until(() => h.cards.length === 1);
  await h.engine.moves.next("T1", (t) => t.status === "needs-you");
  expect(h.woke).toEqual([]);
});

test("the orchestrator's prompt names the spec tools only when the spec stage is delegate", async () => {
  const { fillOrchestratorPrompt } = await import("../src/runtime.ts");
  const { readFileSync } = await import("node:fs");
  const { defaultSettings } = await import("../src/config/workflow.ts");
  const prompt = readFileSync(join(import.meta.dir, "../prompts/orchestrator.md"), "utf8");
  const on = await fillOrchestratorPrompt(prompt, process.cwd(), flow("delegate"), defaultSettings);
  expect(on).toContain("approve_spec");
  expect(on).toContain("revise_spec");
  expect(on).not.toContain("{{spec-approval}}");
  const off = await fillOrchestratorPrompt(prompt, process.cwd(), flow("approve"), defaultSettings);
  expect(off).toContain("Only the user approves a spec");
  expect(off).not.toContain("approve_spec");
});

test("approve_spec writes a Decided for you thread line and event, and one short line in the chat; a refused call writes none", async () => {
  const h = await held(await setup());
  const bad = await h.call("approve_spec", { id: "T9", reason: "r" });
  expect(h.refused(bad)).toBe(true);
  expect((await h.store.read("T1", "events.jsonl")) ?? "").not.toContain('"decided"');
  const store = h.store;
  const r = await h.call("approve_spec", { id: "T1", reason: "routine job" });
  expect(h.refused(r)).toBe(false);
  expect(h.notices.filter((n) => n.includes("orchestrator"))).toEqual([
    "The orchestrator approved T1's spec. A worker is starting.",
  ]);
  expect(h.notices.join("\n")).not.toMatch(/Decided for you|routine job/);
  // The notice is all the chat gets: the card it settled adds no line of its own.
  expect(h.answerChats).toEqual([false]);
  const events = ((await store.read("T1", "events.jsonl")) ?? "")
    .split("\n")
    .filter((l) => l.includes('"type":"decided"'))
    .map((l) => JSON.parse(l));
  expect(events).toMatchObject([{ move: "approve_spec", decision: "Approved the spec", reason: "routine job" }]);
  const at = h.thread.findIndex((l) => l.startsWith("T1: Decided for you"));
  expect(at).toBeGreaterThan(-1);
  expect(h.thread[at]).toBe("T1: Decided for you: Approved the spec. Reason: routine job");
  expect(h.thread.filter((l) => l.includes("Decided for you")).length).toBe(1);
});

test("revise_spec writes a Decided for you line naming the note and the reason", async () => {
  const h = await held(await setup());
  await h.call("revise_spec", { id: "T1", note: "Drop the extra flag", reason: "scope" });
  expect(h.notices.filter((n) => n.includes("orchestrator") || n.includes("Decided"))).toEqual([
    "The orchestrator sent T1's spec back.",
  ]);
  const line = h.thread.find((l) => l.startsWith("T1: Decided for you"))!;
  expect(line).toContain("Drop the extra flag");
  expect(line).toContain("scope");
});

test("a spec with a review requested goes to the user, never to the orchestrator", async () => {
  const h = await setup();
  await h.engine.createTask({ title: "Add a", brief: "x", owned: ["src"], reviewSpec: true });
  await h.engine.moves.next("T1", (t) => t.status === "needs-you");
  await until(() => h.cards.length === 1);
  expect(h.woke).toEqual([]);
  for (const [tool, extra] of [
    ["approve_spec", {}],
    ["revise_spec", { note: "n" }],
  ] as const) {
    const r = await h.call(tool, { id: "T1", reason: "r", ...extra });
    expect(h.refused(r)).toBe(true);
    expect(h.text(r)).toMatch(/user asked to review T1's spec/);
  }
  expect(await stateOf(h)).toMatchObject({ stage: "spec", status: "needs-you" });
});

test("review_spec on a held draft gives it to the user at once, and the turn's end doesn't approve it", async () => {
  const h = await held(await setup());
  const r = await h.call("review_spec", { id: "T1" });
  expect(h.refused(r)).toBe(false);
  expect(await stateOf(h)).toMatchObject({ stage: "spec", status: "needs-you", reviewSpec: true });
  // The card posted with the hold still stands, so there's no second one.
  expect(h.cards.length).toBe(1);
  const refused = await h.call("approve_spec", { id: "T1", reason: "r" });
  expect(h.refused(refused)).toBe(true);
  expect(h.text(refused)).toMatch(/user asked to review/);
  await h.engine.specTurnEnded([{ id: "T1", hold: h.holds[0]! }]);
  expect(await stateOf(h)).toMatchObject({ stage: "spec", status: "needs-you" });
  await h.engine.decide(h.cards[0]!.id, "approve");
  expect((await stateOf(h)).stage).toBe("build");
});
