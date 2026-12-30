// The commands that start or change the orchestrator conversation, side by side: what each refuses with, and what each keeps.
import { afterEach, expect, test } from "bun:test";
import { $ } from "bun";
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import type { OfferedOption } from "../src/acp/session.ts";
import { startRuntime, type Runtime } from "../src/runtime.ts";
import type { StartAgent } from "../src/tasks/engine.ts";
import { agent, supervisor, until } from "./fixtures/orchestrator.ts";
import { skipOriginCheck } from "./fixtures/origin.ts";
import { tempDir } from "./temp.ts";

skipOriginCheck();

const running: Runtime[] = [];
afterEach(() => {
  for (const r of running.splice(0)) r.stop();
});

async function repo() {
  const dir = tempDir("orbit-cc-");
  await $`git init -q -b main`.cwd(dir);
  return dir;
}
async function start(o: Partial<Parameters<typeof startRuntime>[0]> = {}) {
  const cwd = o.cwd ?? (await repo());
  const r = await startRuntime({
    cwd,
    demo: false,
    home: cwd,
    probe: async () => ({ images: false, options: [] }),
    ...o,
  });
  running.push(r);
  await r.ready;
  return r;
}
const last = (r: Runtime) => r.model.state.items.at(-1);
const bad = (text: string) => expect.objectContaining({ kind: "notice", tone: "bad", text });
const personal = (dir: string) => join(dir, ".config/orbit/config.json");

const KEEPS = "The orchestrator is busy, so it keeps this conversation. Try again when it's idle.";
const MODEL = "The orchestrator is busy, so its model stays. Try again when it's idle.";
/** Each way in, with its exact words. demo is undefined where the demo goes ahead. */
const WAYS: { name: string; run: (r: Runtime) => unknown; demo?: string; reloading: string; busy: string }[] = [
  {
    name: "/new",
    run: (r) => r.newCommand(),
    demo: "The demo can't start a new conversation.",
    reloading: "Orbit is reloading. Run /new once it's back.",
    busy: KEEPS,
  },
  {
    name: "/clear",
    run: (r) => r.newCommand("clear"),
    demo: "The demo can't start a new conversation.",
    reloading: "Orbit is reloading. Run /clear once it's back.",
    busy: KEEPS,
  },
  {
    name: "/resume",
    run: (r) => r.resumeCommand(),
    demo: "The demo can't resume a conversation.",
    reloading: "Orbit is reloading. Run /resume once it's back.",
    busy: KEEPS,
  },
  // An unknown chat, so its own check would say it's gone if it came first.
  {
    name: "a /resume pick",
    run: (r) => r.resumeSession("nope"),
    demo: "The demo can't resume a conversation.",
    reloading: "Orbit is reloading. Run /resume once it's back.",
    busy: KEEPS,
  },
  {
    name: "/model",
    run: (r) => r.modelCommand(),
    reloading: "Orbit is reloading. Run /model once it's back.",
    busy: MODEL,
  },
  {
    name: "/agents",
    run: (r) => r.agentsCommand(),
    reloading: "Orbit is reloading. Run /agents once it's back.",
    busy: MODEL,
  },
  {
    name: "a /model pick",
    run: (r) => r.pickModel({ agent: "codex", model: "gpt-5" }),
    demo: "The demo can't change the orchestrator's model.",
    reloading: "Orbit is reloading. Run /model once it's back.",
    busy: MODEL,
  },
  // No such command, which is /mcp add's own check.
  {
    name: "/mcp add",
    run: (r) => r.mcpCommand("add docs no-such-command-here"),
    demo: "The demo can't add MCP servers.",
    reloading: "Orbit is reloading. Add the server once it's back.",
    busy: "The orchestrator is busy, so docs wasn't added. Try again when it's idle.",
  },
  // It's off already, which is /mcp agent's own check.
  {
    name: "/mcp agent",
    run: (r) => r.mcpCommand("agent off"),
    demo: "The demo can't change MCP servers.",
    reloading: "Orbit is reloading. Change it once it's back.",
    busy: "The orchestrator is busy, so the setting wasn't changed. Try again when it's idle.",
  },
];

test("every command says exactly why it's refused: busy, then reloading before busy, each before its own checks", async () => {
  const sup = supervisor([], [], { id: "acp-1" });
  const r = await start({ supervisor: sup.client });
  void r.say("hello");
  await until(() => sup.prompts.length === 1);
  const refused = async (why: "busy" | "reloading") => {
    for (const way of WAYS) {
      await way.run(r);
      expect([way.name, last(r)]).toEqual([way.name, bad(way[why])]);
    }
  };
  await refused("busy");
  // Under a supervisor a reload waits for no turn, so the orchestrator is busy as well.
  await r.reload();
  expect(r.isIdle()).toBe(false);
  await refused("reloading");
  expect(r.model.state.modelPicker).toBeUndefined();
  expect(r.model.state.resumePicker).toBeUndefined();
  expect(sup.starts).toHaveLength(1);
  expect(sup.isClosed()).toBe(false);
});

test("in the demo every command says the demo can't, before reloading and busy, and /model and /agents open the sample picker", async () => {
  const demo = await start({ demo: true, agents: { orchestrator: async () => agent().session } });
  demo.model.setBusy(true);
  const refused = async () => {
    for (const way of WAYS.filter((w) => w.demo)) {
      await way.run(demo);
      expect([way.name, last(demo)]).toEqual([way.name, bad(way.demo!)]);
    }
  };
  await refused();
  const before = demo.model.state.items.length;
  demo.modelCommand();
  expect(demo.model.state.modelPicker).toMatchObject({ view: "models" });
  demo.agentsCommand();
  expect(demo.model.state.modelPicker).toMatchObject({ view: "agents" });
  expect(demo.model.state.items).toHaveLength(before);
  void demo.reload();
  await refused();
});

test("a usage error comes before every refusal", async () => {
  const demo = await start({ demo: true, agents: { orchestrator: async () => agent().session } });
  for (const args of ["add docs", "agent maybe"]) {
    demo.mcpCommand(args);
    expect(last(demo)).toMatchObject({ tone: "bad", text: expect.stringContaining("Usage:") });
  }
});

const options: OfferedOption[] = [{ id: "model", category: "model", current: "opus", values: ["opus", "sonnet"] }];
/** An orchestrator with a message, two images and a context count behind it. settable: its model can be set on the live session, by setOption. */
async function used({
  settable = false,
  setOption = async () => {},
}: {
  settable?: boolean;
  setOption?: (what: string, value: string) => Promise<void>;
} = {}) {
  const dir = await repo();
  const acp = { id: "acp-1", fails: undefined as string | undefined };
  const sup = supervisor([], [], acp);
  const startOne = sup.client.start;
  let fails = false;
  const seen: { config: boolean; saved: boolean }[] = [];
  const session = join(dir, ".orbit/state/orchestrator-session.json");
  sup.client.start = async (o) => {
    seen.push({ config: existsSync(personal(dir)), saved: existsSync(session) });
    if (fails) throw new Error("no agent");
    return { ...(await startOne(o)), options, ...(settable ? { setOption } : {}) };
  };
  const r = await start({ cwd: dir, supervisor: sup.client });
  const talk = async (text: string) => {
    const n = sup.prompts.length;
    void r.say(text);
    await until(() => sup.prompts.length > n);
    sup.end();
    await r.idle();
  };
  await talk("hello");
  r.model.nextImage();
  r.model.nextImage();
  sup.event({ kind: "usage", used: 500_000, size: 1_000_000 });
  return {
    dir,
    acp,
    sup,
    r,
    session,
    seen,
    talk,
    breaks: () => {
      fails = true;
    },
  };
}
const kept = (r: Runtime) => r.model.state.items.some((i) => i.kind === "you" && i.text === "hello");
const notices = (r: Runtime) => r.model.state.items.flatMap((i) => (i.kind === "notice" ? [i.text] : []));

/** What each way to a new session does to the chat and the image count. */
const FRESH: { name: string; run: (r: Runtime) => unknown; chat: "emptied" | "stays"; notice?: string }[] = [
  { name: "/new", run: (r) => r.newCommand(), chat: "emptied" },
  { name: "/clear", run: (r) => r.newCommand("clear"), chat: "emptied" },
  {
    name: "a /model pick",
    run: (r) => r.pickModel({ agent: "claude", model: "sonnet" }),
    chat: "emptied",
    notice: "The orchestrator now runs sonnet. It started a fresh conversation to switch.",
  },
  {
    name: "/mcp add",
    run: (r) => r.mcpCommand("add docs http://docs"),
    chat: "stays",
    notice: "Added the MCP server docs. The orchestrator starts a fresh conversation to get it.",
  },
  {
    name: "/mcp agent",
    run: (r) => r.mcpCommand("agent on"),
    chat: "stays",
    notice: "The agent's own MCP servers are on. The orchestrator starts a fresh conversation to get them.",
  },
];
for (const { name, run, chat, notice } of FRESH) {
  test(`${name} starts a fresh session, and the chat ${chat === "stays" ? "stays" : "is saved, then emptied"}`, async () => {
    const { acp, sup, r, seen } = await used();
    acp.id = "acp-2";
    await run(r);
    expect(kept(r)).toBe(chat === "stays");
    expect(notices(r)).toEqual(notice ? [notice] : []);
    expect(r.model.chat().images).toBe(chat === "stays" ? 2 : 0);
    expect([r.model.state.tokens, r.model.state.context]).toEqual([0, undefined]);
    // Sent before the new session is there, so it waits for it.
    void r.say("next");
    await r.ready;
    await until(() => sup.prompts.length === 2);
    expect(sup.starts).toHaveLength(2);
    expect(sup.starts[1]!.resume).toBeUndefined();
    // The old session's ID went before the start. /mcp's config was written before it.
    expect(seen[1]).toEqual({ config: name.startsWith("/mcp"), saved: false });
    sup.end();
    await r.idle();
    if (chat === "stays") return;
    r.resumeCommand();
    expect(r.model.state.resumePicker!.chats.map((c) => c.first)).toEqual(["hello"]);
  });
}

test("every way to a new session clears the context count and forgets the saved session, even when the start fails", async () => {
  const past = { name: "a /resume pick", run: (r: Runtime) => r.resumeSession("acp-0") };
  for (const { name, run } of [...FRESH, past]) {
    const t = await used();
    if (name === past.name) {
      await Bun.write(
        join(t.dir, ".orbit/state/orchestrator-chats/acp-0.json"),
        JSON.stringify({ acp: "acp-0", agent: "claude", at: 1, first: "older", items: [] }),
      );
    }
    expect([name, existsSync(t.session)]).toEqual([name, true]);
    t.breaks();
    await run(t.r);
    await t.r.ready;
    expect([name, existsSync(t.session), t.r.model.state.tokens, t.r.model.state.context]).toEqual([
      name,
      false,
      0,
      undefined,
    ]);
    expect(notices(t.r)).toContain("Couldn't start the orchestrator: Error: no agent");
  }
});

test("a /model pick set on the live session keeps the session, the chat, the image count and the context count", async () => {
  const { sup, r, session } = await used({ settable: true });
  await r.pickModel({ agent: "claude", model: "sonnet" });
  await r.ready;
  expect(sup.starts).toHaveLength(1);
  expect(kept(r)).toBe(true);
  expect(notices(r)).toEqual(["The orchestrator now runs sonnet."]);
  expect(r.model.chat().images).toBe(2);
  expect([r.model.state.tokens, r.model.state.context]).toEqual([500_000, 50]);
  expect(JSON.parse(readFileSync(session, "utf8"))).toMatchObject({ sessionId: "acp-1" });
});

/** The chat's messages, replies and plan questions, in order. */
const talked = (r: Runtime) =>
  r.model.state.items.flatMap((i) =>
    i.kind === "you" || i.kind === "orchestrator" || i.kind === "question" ? [i.text] : [],
  );
const resumable = (r: Runtime) => {
  r.resumeCommand();
  return r.model.state.resumePicker!.chats.map((c) => c.first);
};
const pastChat = (dir: string, acp: string) =>
  JSON.parse(readFileSync(join(dir, `.orbit/state/orchestrator-chats/${acp}.json`), "utf8"));
/** A /model pick whose setOption is still pending. */
async function picking() {
  const set = Promise.withResolvers<void>();
  const t = await used({ settable: true, setOption: () => set.promise });
  t.acp.id = "acp-2";
  const picked = t.r.pickModel({ agent: "claude", model: "sonnet" });
  return { ...t, set, picked };
}

test("a chat left for another agent stays with its own: /resume lists it only on that agent", async () => {
  const { dir, acp, r } = await used();
  acp.id = "acp-2";
  await r.pickModel({ agent: "codex", model: "gpt-5" });
  await r.ready;
  expect(pastChat(dir, "acp-1").agent).toBe("claude");
  r.resumeCommand();
  expect(r.model.state.resumePicker?.chats ?? []).toEqual([]);
  acp.id = "acp-3";
  await r.pickModel({ agent: "claude", model: "opus" });
  await r.ready;
  expect(resumable(r)).toEqual(["hello"]);
});

test("a message sent while a /model pick is being set gets its answer from the fresh session when setting it fails", async () => {
  const { dir, sup, r, set, picked } = await picking();
  void r.say("next");
  void r.say("and then");
  // Long enough for the turn to have started, were it not held.
  await Bun.sleep(50);
  expect(sup.prompts).toHaveLength(1);
  set.reject(new Error("the agent refused"));
  await picked;
  await until(() => sup.prompts.length === 2);
  expect(sup.starts).toHaveLength(2);
  expect(sup.starts[1]).toMatchObject({ agent: "claude", model: "sonnet" });
  expect(sup.prompts[1]).toContain("next");
  sup.event({ kind: "text", text: "Answered." });
  sup.end();
  await until(() => sup.prompts.length === 3);
  sup.event({ kind: "text", text: "Also answered." });
  sup.end();
  await r.idle();
  expect(talked(r)).toEqual(["next", "Answered.", "and then", "Also answered."]);
  expect(notices(r)).toEqual(["The orchestrator now runs sonnet. It started a fresh conversation to switch."]);
  expect(resumable(r)).toEqual(["hello"]);
  // The message left the old chat, so it's in one conversation only.
  expect(pastChat(dir, "acp-1").items.map((i: { text: string }) => i.text)).toEqual(["hello"]);
});

test("a message sent while a /model pick is being set is answered on the same session when that works", async () => {
  const { sup, r, set, picked } = await picking();
  void r.say("next");
  set.resolve();
  await picked;
  await until(() => sup.prompts.length === 2);
  sup.event({ kind: "text", text: "Answered." });
  sup.end();
  await r.idle();
  expect(sup.starts).toHaveLength(1);
  expect(sup.isClosed()).toBe(false);
  expect(talked(r)).toEqual(["hello", "next", "Answered."]);
});

test("a plan question open during a failed /model pick stays open below the message, or goes with its answer", async () => {
  for (const answer of [false, true]) {
    const set = Promise.withResolvers<void>();
    const { sup, r, acp } = await used({ settable: true, setOption: () => set.promise });
    acp.id = "acp-2";
    r.model.setPlan({ id: "Q1", text: "Ship it?", at: 1 });
    const picked = r.pickModel({ agent: "claude", model: "sonnet" });
    void r.say("next", undefined, answer);
    set.reject(new Error("the agent refused"));
    await picked;
    await until(() => sup.prompts.length === 2);
    expect(talked(r)).toEqual(answer ? ["Ship it?", "next"] : ["next", "Ship it?"]);
    expect(!!r.model.state.plan).toBe(!answer);
    sup.end();
    await r.idle();
  }
});

test("while a /model pick is being set, every other change is refused and the first pick stands", async () => {
  for (const works of [true, false]) {
    const set = Promise.withResolvers<void>();
    const asked: string[] = [];
    const { dir, sup, r, acp } = await used({
      settable: true,
      setOption: (_, value) => {
        asked.push(value);
        return set.promise;
      },
    });
    acp.id = "acp-2";
    const picked = r.pickModel({ agent: "claude", model: "sonnet" });
    const busy = (why: string) => `The orchestrator is busy, so ${why}. Try again when it's idle.`;
    const refused = async (run: () => unknown, why: string) => {
      const before = notices(r).length;
      await run();
      expect(notices(r).slice(before)).toEqual([busy(why)]);
    };
    await refused(() => r.pickModel({ agent: "claude", model: "haiku" }), "its model stays");
    await refused(() => r.pickModel({ agent: "codex", model: "gpt-5" }), "its model stays");
    await refused(() => r.newCommand(), "it keeps this conversation");
    await refused(() => r.resumeCommand(), "it keeps this conversation");
    await refused(() => r.resumeSession("acp-1"), "it keeps this conversation");
    await refused(() => r.mcpCommand("add docs https://docs.example.com/mcp"), "docs wasn't added");
    expect(existsSync(personal(dir))).toBe(false);
    works ? set.resolve() : set.reject(new Error("the agent refused"));
    await picked;
    await r.ready;
    expect(asked).toEqual(["sonnet"]);
    expect(sup.starts.map((s) => s.model).slice(1)).toEqual(works ? [] : ["sonnet"]);
    expect(notices(r).at(-1)).toBe(
      `The orchestrator now runs sonnet.${works ? "" : " It started a fresh conversation to switch."}`,
    );
    // Once it's settled, a change is taken again.
    acp.id = "acp-3";
    r.newCommand();
    await r.ready;
    expect(sup.starts).toHaveLength(works ? 2 : 3);
    expect(sup.starts.at(-1)).toMatchObject({ agent: "claude", model: "sonnet" });
  }
});

test("a /resume pick brings back the picked chat with its own image count", async () => {
  const { acp, r, talk } = await used();
  acp.id = "acp-2";
  r.newCommand();
  await r.ready;
  await talk("second");
  r.resumeSession("acp-1");
  await r.ready;
  expect(kept(r)).toBe(true);
  expect(r.model.state.items.some((i) => i.kind === "you" && i.text === "second")).toBe(false);
  expect(notices(r)).toContain('Resuming the conversation "hello".');
  expect(r.model.chat().images).toBe(2);
});

test("/new and /clear read the /setup hint again, and a /model pick doesn't", async () => {
  for (const [run, again] of [
    [FRESH[0]!.run, true],
    [FRESH[1]!.run, true],
    [FRESH[2]!.run, false],
  ] as const) {
    const { r } = await used();
    r.model.setSetupHint(false);
    await run(r);
    await r.ready;
    expect(r.model.state.setupHint).toBe(again);
  }
});
