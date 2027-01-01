import { afterAll, expect, test } from "bun:test";
import { $ } from "bun";
import { existsSync } from "node:fs";
import { rm } from "node:fs/promises";
import { join } from "node:path";
import { Engine, type StartAgent } from "../src/tasks/engine.ts";
import { TaskStore } from "../src/tasks/store.ts";
import { defaultWorkflow } from "../src/config/workflow.ts";
import { createRouter, createServer, OrchestratorLink, serveMcp } from "../src/mcp/server.ts";
import { callTool, specMarkdown } from "./fixtures/stage.ts";
import { parseWaivers } from "../src/tasks/results/spec.ts";
import { projectMemoryPath } from "../src/memory.ts";
import { skipOriginCheck } from "./fixtures/origin.ts";
import { withStages } from "./fixtures/lifecycle.ts";
import { tempDir } from "./temp.ts";

skipOriginCheck();

const servers: { stop(): void }[] = [];
afterAll(() => {
  for (const s of servers) s.stop();
});

async function setup() {
  const repo = tempDir();
  // Git's background maintenance would still be changing .git while a test deletes it.
  await $`git init -q -b main && git config maintenance.auto false && git config user.email t@t && git config user.name t && echo hi > README.md && git add . && git commit -qm init`.cwd(
    repo,
  );
  const store = new TaskStore(repo);
  const updates: string[] = [];
  const cards: string[] = [];
  /** What the orchestrator dealt with, as "<task> <text>". */
  const answered: string[] = [];
  /** Lines in task threads, as "<task> <stage>: <text>". */
  const lines: string[] = [];
  const specCard = async (id: string) => {
    for (let i = 0; i < 200 && !cards.some((c) => c.startsWith(id + "-spec-")); i++) await Bun.sleep(25);
    return cards.findLast((c) => c.startsWith(id + "-spec-"))!;
  };
  const noAgents: StartAgent = async (o) => ({
    async prompt(_t: string) {
      await callTool(o, "submit_spec", { markdown: specMarkdown(["src/a.ts"], "SPEC") });
      o.onEvent({ kind: "done", stopReason: "end_turn" });
    },
    async cancel() {},
    close() {},
  });
  const engine = new Engine(
    repo,
    withStages(defaultWorkflow),
    store,
    noAgents,
    {
      task: () => {},
      card: (c) => cards.push(c.id),
      feed: () => {},
      notice: () => {},
      update: (u, wake, id) => updates.push(`${wake ? "[wake] " : ""}${id ?? "-"}: ${u}`),
      answered: (id, t) => answered.push(id + " " + t),
      thread: (id, t, stage) => lines.push(`${id} ${stage}: ${t}`),
    },
    { worker: "", reviewer: "" },
  );
  const server = createServer(engine, store);
  servers.push(serveMcp(engine, store));
  let id = 0;
  const rpc = async (method: string, params: object = {}) =>
    (await server.respond({ id: ++id, method, params })) as any;
  return { engine, server, rpc, updates, answered, lines, specCard, store };
}
const args = { title: "Add a", brief: "Make a", owned: ["src/a.ts"], summary: "Adds a" };

test("create_task answers at once with the task's ID, and Orbit queues the news without waking it when the task stops", async () => {
  const { engine, rpc, updates, specCard } = await setup();
  const r = await rpc("tools/call", { name: "create_task", arguments: args });
  expect(r.result.resultType).toBeUndefined();
  expect(r.result.content[0].text).toBe(
    `Created T1. It's at spec, working. Added T1 to docs/ROADMAP.md under "Tasks". Orbit tells you when it stops.`,
  );
  expect(updates).toEqual([]);
  await engine.decide(await specCard("T1"), "reject");
  expect(updates).toEqual(["T1: The user rejected T1's spec. Ask what they want changed, then create a new task."]);
});

test("create_task takes small, and its description says the brief is the spec", async () => {
  const { rpc, specCard } = await setup();
  const tools = (await rpc("tools/list")).result.tools;
  const small = tools.find((t: any) => t.name === "create_task").inputSchema.properties.small;
  expect(small.type).toBe("boolean");
  expect(small.description).toMatch(/spec template/);
  expect(small.description).toMatch(/uses that brief as the spec/);
  const r = await rpc("tools/call", {
    name: "create_task",
    arguments: { ...args, brief: specMarkdown(["src/a.ts"], "BRIEF"), small: true },
  });
  expect(r.error).toBeUndefined();
  expect(await specCard("T1")).toContain("T1-spec-");
});

test("create_task takes skills, says who gets them, and refuses one that can't load without a roadmap line", async () => {
  const { rpc, store } = await setup();
  const tool = (await rpc("tools/list")).result.tools.find((t: any) => t.name === "create_task");
  expect(tool.description).toContain(
    "each goes to the worker alone, unless you name its roles, and then only those roles get it",
  );
  expect(tool.inputSchema.required).not.toContain("skills");
  expect(tool.inputSchema.properties.skills.items.required).toEqual(["name"]);
  expect(tool.inputSchema.properties.skills.items.properties.roles.items.enum).toEqual([
    "spec",
    "report",
    "worker",
    "reviewer",
  ]);
  const bad = await rpc("tools/call", {
    name: "create_task",
    arguments: { ...args, skills: [{ name: "tools:lint" }] },
  });
  expect(bad.result.isError).toBe(true);
  expect(bad.result.content[0].text).toContain('"tools:lint"');
  expect(await store.list()).toEqual([]);
  expect(existsSync(join(store.repo, "docs/ROADMAP.md"))).toBe(false);
  await Bun.write(join(store.repo, ".claude/skills/pdf/SKILL.md"), "x");
  const ok = await rpc("tools/call", {
    name: "create_task",
    arguments: { ...args, skills: [{ name: "pdf" }, { name: "pdf", roles: ["reviewer"] }] },
  });
  expect(ok.result.content[0].text).toContain("Created T1");
  expect((await store.load("T1"))!.skills).toEqual([{ name: "pdf", roles: ["worker", "reviewer"] }]);
});

test("server/discover offers no tasks extension, and tools load up front", async () => {
  const { rpc } = await setup();
  expect((await rpc("server/discover")).result.capabilities.extensions).toBeUndefined();
  const tools = (await rpc("tools/list")).result.tools;
  expect(tools.map((t: any) => t.name)).toEqual([
    "create_task",
    "start_helper",
    "stop_helper",
    "send_back",
    "approve_spec",
    "revise_spec",
    "review_spec",
    "add_owned_paths",
    "overrule",
    "waive",
    "ask_user",
    "update_config",
    "propose_model",
    "list_saved_prompts",
    "propose_saved_prompt",
    "propose_saved_prompt_time",
    "write_files",
    "close_question",
    "update_memory",
    "prioritise",
    "drop_task",
    "recreate_task",
    "update_roadmap",
    "list_tasks",
    "knowledge_search",
    "knowledge_read",
    "knowledge_add",
    "docs_search",
    "docs_read",
  ]);
  expect(tools[0]._meta["anthropic/alwaysLoad"]).toBe(true);
});

test("a project save keeps .orbit/memory.md out of git, and also works outside a git repo", async () => {
  const git = await setup(),
    plain = await setup();
  await rm(join(plain.store.repo, ".git"), { recursive: true });
  expect(existsSync(join(plain.store.repo, ".git"))).toBe(false);
  await Bun.write(join(git.store.repo, ".git/info/exclude"), "");
  for (const { rpc, store } of [git, plain]) {
    const r = await rpc("tools/call", { name: "update_memory", arguments: { add: "Use tabs" } });
    expect(r.result.content[0].text).toContain("Remembered for this project: Use tabs");
    expect(await Bun.file(projectMemoryPath(store.repo)).text()).toBe("- Use tabs\n");
  }
  expect(await $`git status --porcelain -uall`.cwd(git.store.repo).text()).not.toContain(".orbit/memory.md");
});

test("bad arguments say what's wrong, and a failing tool says why in its result", async () => {
  const { rpc } = await setup();
  expect((await rpc("tools/call", { name: "create_task", arguments: { title: "x" } })).error.message).toBe(
    "missing argument: brief",
  );
  const r = await rpc("tools/call", { name: "send_back", arguments: { id: "T9", note: "n" } });
  expect(r.result.isError).toBe(true);
  expect(r.result.content[0].text).toContain("There's no task T9");
  const bad = await rpc("tools/call", { name: "create_task", arguments: { ...args, after: ["T9"] } });
  expect(bad.result.isError).toBe(true);
  expect(bad.result.content[0].text).toContain("There's no task T9");
});

const task = (id: string, o: object = {}) =>
  ({ id, title: "Task " + id, stage: "build", status: "working", owned: ["src/" + id + ".ts"], ...o }) as any;
const call = async (rpc: any, name: string, a: object = {}, meta: object = {}) =>
  await rpc("tools/call", { name, arguments: a, ...meta });

test("list_tasks says when there are none, then lists each task with its dependencies, PR and note", async () => {
  const { rpc, store } = await setup();
  expect((await call(rpc, "list_tasks")).result.content[0].text).toBe("No tasks yet.");
  await store.save(task("T1", { status: "done", pr: "http://pr/1" }));
  await store.save(task("T2", { status: "blocked", after: ["T1"], note: "Review failed" }));
  const open =
    "T2 Task T2: build, blocked, after T1 - Review failed Moves: send_back, add_owned_paths, ask_user, waive, prioritise, drop_task, recreate_task. Send-backs left: 2.";
  expect((await call(rpc, "list_tasks", { all: true })).result.content[0].text).toBe(
    "T1 Task T1: build, done, PR http://pr/1\n" + open,
  );
  const left = "Left out 1 done or dropped task. Call list_tasks with all: true to see it.";
  expect((await call(rpc, "list_tasks")).result.content[0].text).toBe(open + "\n" + left);
  expect((await call(rpc, "list_tasks", { all: false })).result.content[0].text).toBe(open + "\n" + left);
});

test("list_tasks names a task with its PR number, and keeps the PR's URL and plain IDs after `after`", async () => {
  const { rpc, store } = await setup();
  const pr = "https://github.com/o/r/pull/";
  await store.save(task("T1", { status: "done", pr: pr + 440 }));
  await store.save(task("T2", { after: ["T1"], pr: pr + 441 }));
  await store.save(task("T3", { after: ["T2"] }));
  const lines = (await call(rpc, "list_tasks", { all: true })).result.content[0].text.split("\n");
  expect(lines[0]).toBe(`T1 (#440) Task T1: build, done, PR ${pr}440`);
  expect(lines[1]).toStartWith(`T2 (#441) Task T2: build, working, after T1, PR ${pr}441`);
  expect(lines[2]).toStartWith("T3 Task T3: build, working, after T2");
});

test("list_tasks with only done and dropped tasks says there are no open ones", async () => {
  const { rpc, store } = await setup();
  await store.save(task("T1", { status: "done" }));
  await store.save(task("T2", { status: "dropped" }));
  expect((await call(rpc, "list_tasks")).result.content[0].text).toBe(
    "No open tasks.\nLeft out 2 done or dropped tasks. Call list_tasks with all: true to see them.",
  );
  expect((await call(rpc, "list_tasks", { all: true })).result.content[0].text).toBe(
    "T1 Task T1: build, done\nT2 Task T2: build, dropped",
  );
});

test("drop_task drops a task, and says why it can't when it is gone or already over", async () => {
  const { rpc, store } = await setup();
  await store.save(task("T1", { status: "blocked" }));
  await store.save(task("T2", { status: "done" }));
  expect((await call(rpc, "drop_task", { id: "T1", reason: "user said so" })).result.content[0].text).toBe(
    "Dropped T1.",
  );
  expect((await store.load("T1"))!.status).toBe("dropped");
  const again = (await call(rpc, "drop_task", { id: "T2", reason: "x" })).result;
  expect(again.isError).toBe(true);
  expect(again.content[0].text).toBe("T2 is already done.");
  expect((await call(rpc, "drop_task", { id: "T9", reason: "x" })).result.content[0].text).toContain(
    "There's no task T9",
  );
});

test("send_back refuses a task that can't go back, and sends a stopped one back with its note", async () => {
  const { rpc, store } = await setup();
  await store.save(task("T1", { stage: "spec", status: "needs-you" }));
  await store.save(task("T2", { status: "working" }));
  await store.save(task("T3", { status: "blocked" }));
  await store.save(task("T4", { status: "working", owned: ["src/T3.ts"] }));
  const err = async (id: string) => (await call(rpc, "send_back", { id, note: "n" })).result.content[0].text;
  expect(await err("T9")).toContain("There's no task T9");
  expect(await err("T1")).toContain("hasn't started yet");
  expect(await err("T2")).toContain("is working, so there's nothing to send back");
  const ok = await call(rpc, "send_back", { id: "T3", note: "Fix the tests" });
  expect(ok.result.content[0].text).toBe("Sent T3 back. Orbit tells you when it stops.");
  expect(store.nextJob("T3")).toEqual({ job: { note: "Fix the tests" } });
  expect((await store.load("T3"))!.status).not.toBe("blocked");
  // Once it has gone back it is moving, so a second send_back is refused.
  const followed = await call(rpc, "send_back", { id: "T3", note: "again" });
  expect(followed.result.content[0].text).toContain("so there's nothing to send back");
});

test("add_owned_paths widens a blocked task's paths, and refuses anything else without changing it", async () => {
  const { rpc, store, answered } = await setup();
  await store.save(task("T1", { status: "blocked", note: "Needs b" }));
  await store.save(task("T2", { status: "working" }));
  await store.save(task("T3", { status: "needs-you", stage: "spec" }));
  const add = async (a: object) =>
    (await call(rpc, "add_owned_paths", { id: "T1", paths: ["src/b.ts"], reason: "It needs b", ...a })).result;
  const refused = async (a: object, why: string) => {
    const r = await add(a);
    expect(r.isError).toBe(true);
    expect(r.content[0].text).toContain(why);
  };
  await refused({ id: "T9" }, "There's no task T9");
  await refused({ id: "T2" }, "T2 is working");
  await refused({ id: "T3" }, "T3 is needs-you");
  await refused({ paths: [] }, "at least one path");
  await refused({ paths: [" "] }, "at least one path");
  await refused({ paths: ["src/b.ts", "/tmp/file"] }, "not /tmp/file.");
  await refused({ paths: ["../file"] }, "not ../file.");
  await refused({ paths: ["src/../../file"] }, "not src/../../file.");
  await refused({ reason: "  " }, "needs a written reason");
  expect((await store.load("T1"))!.owned).toEqual(["src/T1.ts"]);
  expect((await store.load("T2"))!.owned).toEqual(["src/T2.ts"]);
  expect(answered).toEqual([]);

  const ok = await add({ paths: ["src/b.ts", "src/T1.ts", "./docs/", "src/b.ts"] });
  expect(ok.isError).toBeUndefined();
  expect(ok.content[0].text).toBe(
    "T1 now owns: src/T1.ts, src/b.ts, docs/. It keeps its status: send_back it next so its worker carries on.",
  );
  expect(await store.load("T1")).toMatchObject({
    owned: ["src/T1.ts", "src/b.ts", "docs/"],
    status: "blocked",
    note: "Needs b",
  });
  expect(answered).toEqual(["T1 added owned paths src/b.ts, docs/: It needs b"]);
  const events = await Bun.file(join(store.repo, ".orbit/state/tasks/T1/events.jsonl")).text();
  const choice = events
    .trim()
    .split("\n")
    .map((l) => JSON.parse(l))
    .find((e) => e.type === "choice");
  expect(choice).toMatchObject({ move: "add_owned_paths", text: "It needs b", paths: ["src/b.ts", "docs/"] });
});

test("add_owned_paths widens a task waiting on the user, which keeps its status and its message", async () => {
  const { rpc, store, answered, lines } = await setup();
  await store.save(task("T1", { stage: "review", status: "needs-you", note: "Reviewers still want changes" }));
  const r = (await call(rpc, "add_owned_paths", { id: "T1", paths: ["src/b.ts"], reason: "It needs b" })).result;
  expect(r.isError).toBeUndefined();
  expect(r.content[0].text).toBe(
    "T1 now owns: src/T1.ts, src/b.ts. It keeps its status: send_back it next so its worker carries on.",
  );
  expect(await store.load("T1")).toMatchObject({
    owned: ["src/T1.ts", "src/b.ts"],
    status: "needs-you",
    note: "Reviewers still want changes",
  });
  expect(answered).toEqual([]);
  expect(lines).toEqual(["T1 review: The orchestrator added owned paths src/b.ts: It needs b"]);
});

test("list_tasks ends each open task with its moves and send-backs left, and send_back is refused at the cap", async () => {
  const { rpc, store } = await setup();
  await store.save(task("T1", { status: "blocked", sentBack: 1 }));
  await store.save(task("T2", { stage: "review", status: "needs-you" }));
  await store.save(task("T3"));
  await store.save(task("T4", { status: "blocked", sentBack: 2 }));
  expect((await call(rpc, "list_tasks")).result.content[0].text.split("\n")).toEqual([
    "T1 Task T1: build, blocked Moves: send_back, add_owned_paths, ask_user, waive, prioritise, drop_task, recreate_task. Send-backs left: 1.",
    "T2 Task T2: review, needs-you Moves: send_back, add_owned_paths, overrule, ask_user, waive, prioritise, drop_task, recreate_task. Send-backs left: 2.",
    "T3 Task T3: build, working Moves: waive, prioritise, drop_task, recreate_task. Send-backs left: 2.",
    "T4 Task T4: build, blocked Moves: add_owned_paths, ask_user, waive, prioritise, drop_task, recreate_task. Send-backs left: 0.",
  ]);
  const refused = (await call(rpc, "send_back", { id: "T4", note: "n" })).result;
  expect(refused.isError).toBe(true);
  expect(refused.content[0].text).toBe(
    "T4 has been sent back 2 times. Ask the user to retry it in its thread, or drop it.",
  );
});

test("waive records the criterion on the spec, and refuses what it can't waive", async () => {
  const { rpc, store, lines, answered } = await setup();
  await store.save(task("T1", { stage: "merge", status: "needs-you" }));
  await store.write("T1", "spec.md", "# T\n\n## Acceptance criteria\n1. a");
  await store.save(task("T2", { stage: "spec", status: "needs-you" }));
  await store.save(task("T3", { status: "done" }));
  await store.save(task("T4", { status: "dropped" }));
  const waive = async (a: object) =>
    (await call(rpc, "waive", { id: "T1", criterion: "1. a", reason: "Not worth it", ...a })).result;
  for (const [a, why] of [
    [{ id: "T9" }, "There's no task T9"],
    [{ id: "T2" }, "still at spec"],
    [{ id: "T3" }, "already done"],
    [{ id: "T4" }, "already dropped"],
    [{ criterion: " " }, "needs the criterion"],
    [{ reason: "" }, "needs a written reason"],
  ] as const) {
    const r = await waive(a);
    expect(r.isError).toBe(true);
    expect(r.content[0].text).toContain(why);
  }
  expect((await call(rpc, "waive", { id: "T1", criterion: "x" })).error.message).toBe("missing argument: reason");
  expect(await store.read("T1", "spec.md")).not.toContain("Waived");
  expect(lines).toEqual([]);

  // Two at once keep both.
  const [ok] = await Promise.all([waive({}), waive({ criterion: "2. b", reason: "Done\nelsewhere" })]);
  expect(ok.content[0].text).toBe("Recorded the waiver on T1. It's still at merge, needs-you.");
  const spec = (await store.read("T1", "spec.md"))!;
  expect(spec.match(/## Waived criteria/g)).toHaveLength(1);
  expect(parseWaivers(spec)).toEqual([
    { criterion: "1. a", reason: "Not worth it" },
    { criterion: "2. b", reason: "Done elsewhere" },
  ]);
  expect(await store.load("T1")).toMatchObject({ stage: "merge", status: "needs-you" });
  // The lines go under the task's own stage, merge, not build.
  expect(lines).toEqual([
    'T1 merge: The orchestrator waived "1. a": Not worth it',
    'T1 merge: The orchestrator waived "2. b": Done\nelsewhere',
  ]);
  // A waiting message keeps its choices.
  expect(answered).toEqual([]);
  const events = (await store.read("T1", "events.jsonl"))!
    .trim()
    .split("\n")
    .map((l) => JSON.parse(l));
  expect(events.filter((e) => e.type === "choice")).toMatchObject([
    { move: "waive", text: "Not worth it", criterion: "1. a" },
    { move: "waive", criterion: "2. b" },
  ]);
});

test("overrule records a reviewer's overrule, and refuses a task that isn't waiting at review", async () => {
  const { rpc, store } = await setup();
  // With no worktree, the overrule's PR step would run git where `bun test` was started.
  await store.save(task("T1", { stage: "review", status: "needs-you", worktree: store.repo }));
  await store.write(
    "T1",
    "review.json",
    JSON.stringify([{ reviewer: "claude", verdict: "changes", risk: "low", summary: "s", findings: [] }]),
  );
  await store.save(task("T2", { status: "working" }));
  expect(
    (await call(rpc, "overrule", { task: "T2", reviewer: "claude", reason: "x" })).result.content[0].text,
  ).toContain("only a task whose reviewers still want changes");
  const ok = await call(rpc, "overrule", { task: "T1", reviewer: "claude", reason: "Wrong about tabs" });
  expect(ok.result.content[0].text).toContain("Overruled claude on T1");
  expect((await store.load("T1"))!.overruled).toBe("claude overruled: Wrong about tabs");
});

test("create_task needs at least one owned path", async () => {
  const { rpc } = await setup();
  expect((await call(rpc, "create_task", { ...args, owned: [] })).error).toEqual({
    code: -32602,
    message: "owned needs at least one path.",
  });
});

test("the server checks arguments, and names the protocol and methods it knows", async () => {
  const { rpc, server } = await setup();
  expect((await call(rpc, "nope")).error.message).toBe("unknown tool: nope");
  expect((await call(rpc, "list_tasks", { extra: "x" })).error.message).toBe("unknown argument: extra");
  expect((await call(rpc, "create_task", { ...args, owned: "src/a.ts" })).error.message).toBe(
    "owned must be an array of strings",
  );
  expect((await call(rpc, "create_task", { ...args, owned: [1] })).error.message).toBe(
    "owned must be an array of strings",
  );
  expect((await call(rpc, "create_task", { ...args, title: 5 })).error.message).toBe("title must be a string");
  expect((await rpc("tools/call", { name: "list_tasks", arguments: [] })).error.message).toBe(
    "arguments must be an object",
  );
  expect((await rpc("tools/call", { name: "list_tasks", arguments: "x" })).error.message).toBe(
    "arguments must be an object",
  );
  expect((await rpc("tools/call", { name: "list_tasks" })).result.content[0].text).toBe("No tasks yet.");
  expect((await rpc("initialize", { protocolVersion: "2025-06-18" })).result.protocolVersion).toBe("2025-06-18");
  expect((await rpc("initialize", { protocolVersion: "1999-01-01" })).result.protocolVersion).toBe("2025-11-25");
  expect((await rpc("ping")).result).toEqual({});
  expect((await rpc("bogus")).error).toEqual({ code: -32601, message: "method not found: bogus" });
  expect(await server.respond({ method: "notifications/initialized" })).toBeUndefined();
  expect(await server.respond({ id: null, method: "ping" })).toBeUndefined();
  expect((await server.respond({ id: 1 })) as any).toMatchObject({ error: { code: -32601 } });
});

test("MCP tasks are gone: tasks/get and follow_task are unknown", async () => {
  const { rpc } = await setup();
  expect((await rpc("tasks/get", { taskId: "x" })).error).toEqual({
    code: -32601,
    message: "method not found: tasks/get",
  });
  expect((await call(rpc, "follow_task", { id: "T1" })).error.message).toBe("unknown tool: follow_task");
});

test("serveMcp answers POSTs over HTTP, and refuses other methods and bad JSON", async () => {
  const { engine, store } = await setup();
  const { link, stop } = serveMcp(engine, store);
  const { url } = link.open();
  try {
    const post = (body: string) => fetch(url, { method: "POST", body });
    const ok = await post(JSON.stringify({ jsonrpc: "2.0", id: 1, method: "ping" }));
    expect(await ok.json()).toEqual({ jsonrpc: "2.0", id: 1, result: {} });
    expect((await post(JSON.stringify({ jsonrpc: "2.0", method: "notifications/initialized" }))).status).toBe(202);
    const bad = await post("{nope");
    expect(bad.status).toBe(400);
    expect(((await bad.json()) as any).error.code).toBe(-32700);
    const get = await fetch(url);
    expect(get.status).toBe(405);
    expect(get.headers.get("Allow")).toBe("POST");
  } finally {
    stop();
  }
});

test("the router picks the tools by path, and answers 404 for an unknown stage token, with no HTTP", async () => {
  const { engine, store } = await setup();
  const link = new OrchestratorLink();
  link.base = "http://unused";
  const router = createRouter(engine, store, link);
  const mcp = new URL(link.open().url).pathname;
  const list = async (path: string) =>
    ((await router.handle(path, { id: 1, method: "tools/list" })).body as any).result.tools.map((t: any) => t.name);
  const knowledge = ["knowledge_search", "knowledge_read", "knowledge_add"];
  expect(await list("/knowledge")).toEqual(knowledge);
  expect(await list(mcp)).toContain("create_task");
  expect(await list(mcp)).toEqual(expect.arrayContaining(["docs_search", "docs_read"]));
  expect(await list(mcp)).toContain("update_config");
  expect(await list("/knowledge")).not.toContain("update_config");
  expect(await list(mcp)).toContain("write_files");
  expect(await list("/knowledge")).not.toContain("write_files");
  expect(await list(mcp)).toContain("update_memory");
  expect(await list("/knowledge")).not.toContain("update_memory");
  for (const path of ["/mcp", "/anything"])
    expect((await router.handle(path, { id: 1, method: "tools/list" })).status).toBe(404);

  engine.stages.base = "http://unused";
  const grant = engine.stages.open("T1", "implement", "s1");
  const staged = await list(`/stage/${grant.token}`);
  expect(staged).toContain("submit_build");
  const build = (
    (await router.handle(`/stage/${grant.token}`, { id: 2, method: "tools/list" })).body as any
  ).result.tools.find((t: any) => t.name === "submit_build");
  expect(build.inputSchema.properties.walkthrough).toMatchObject({
    type: "array",
    items: {
      type: "object",
      required: ["title", "why", "refs"],
      properties: {
        title: { type: "string" },
        why: { type: "string" },
        refs: { type: "array", items: { type: "string" } },
      },
    },
  });
  expect(build.inputSchema.properties.prDescription).toMatchObject({
    type: "string",
    description: expect.stringContaining("Tick a checkbox only when it's true and you did that thing."),
  });
  expect(build.inputSchema.required).toEqual(["summary"]);
  expect(staged).not.toContain("create_task");
  expect(staged).not.toContain("docs_search");
  expect(staged).not.toContain("docs_read");
  expect(staged).not.toContain("update_config");
  expect(staged).not.toContain("write_files");
  expect(staged).not.toContain("update_memory");

  engine.stages.revoke(grant.token);
  expect(await router.handle(`/stage/${grant.token}`, { id: 7, method: "ping" })).toEqual({
    status: 404,
    body: {
      jsonrpc: "2.0",
      id: 7,
      error: { code: -32001, message: "This stage link isn't open. Its session is over, or the link is wrong." },
    },
  });
  expect(await router.handle(mcp, { method: "notifications/initialized" })).toEqual({ status: 202 });
});

test("recreate_task names the copy and the tasks now waiting on it", async () => {
  const { rpc, store } = await setup();
  await store.save(task("T1", { status: "blocked" }));
  await store.write("T1", "brief.md", "Do it.");
  await store.save(task("T2", { status: "queued", after: ["T1"] }));
  const text = (await call(rpc, "recreate_task", { id: "T1", reason: "fresh start" })).result.content[0].text;
  expect(text).toStartWith("Recreated T1 as T3. T2 now waits on T3.");
  expect((await store.load("T1"))!.status).toBe("dropped");
  const done = (await call(rpc, "recreate_task", { id: "T3", reason: "x", title: "New", after: [] })).result;
  expect(done.isError).toBeUndefined();
  expect((await store.load("T4"))!.title).toBe("New");
});

test("update_roadmap keeps Orbit's status lines for done and dropped tasks", async () => {
  const { rpc, store } = await setup();
  const base = { stage: "merge" as const, owned: [] };
  await store.save({ ...base, id: "T1", title: "One", status: "done", pr: "https://github.com/o/r/pull/7" });
  await store.save({ ...base, id: "T2", title: "Two", status: "dropped", note: "Not needed" });
  const md = "# Roadmap\n\n## Plan\n\n- **T1 - One.** Do it.\n- **T2 - Two.** Do it.\n- **T3 - Three.** Later.";
  const r = await rpc("tools/call", { name: "update_roadmap", arguments: { markdown: md } });
  expect(r.result.isError).toBeFalsy();
  const text = await Bun.file(join(store.repo, "docs/ROADMAP.md")).text();
  expect(text).toBe(
    "# Roadmap\n\n## Plan\n\n- **T3 - Three.** Later.\n\n## Done\n\n- **T1 - One.** PR #7.\n- **T2 - Two.** Dropped: Not needed.\n",
  );
});

test("close_question closes the plan question and leaves a waiting config change unwritten", async () => {
  const { rpc, store } = await setup();
  const call = async (name: string, args: object) => (await rpc("tools/call", { name, arguments: args })).result;
  const tool = (await rpc("tools/list")).result.tools.find((t: any) => t.name === "close_question");
  expect(tool.inputSchema.required).toEqual(["reason"]);

  const none = await call("close_question", { reason: "Stale." });
  expect(none.isError).toBe(true);
  expect(none.content[0].text).toContain("no open plan question");

  expect((await call("update_config", { file: ".orbit/config.json", content: "{}\n" })).isError).toBeUndefined();
  const closed = await call("close_question", { reason: "You asked for something else." });
  expect(closed.content[0].text).toBe("Closed the plan question. Orbit left .orbit/config.json as it was.");
  expect(store.planQuestion()).toBeUndefined();
  expect(await Bun.file(join(store.repo, ".orbit/state/config-change.json")).exists()).toBe(false);
  expect(await Bun.file(join(store.repo, ".orbit/config.json")).exists()).toBe(false);

  expect((await call("update_config", { file: ".orbit/config.json", content: "{}\n" })).isError).toBeUndefined();
  await call("close_question", { reason: "Again." });
  expect((await call("ask_user", { question: "One PR or two?", options: ["one", "two"] })).isError).toBeUndefined();
});

test("ask_user with no id opens one plan question, and with an id asks about that task", async () => {
  const { rpc, store } = await setup();
  const ask = async (extra: object) =>
    (
      await rpc("tools/call", {
        name: "ask_user",
        arguments: { question: "One PR or two?", options: ["one", "two"], ...extra },
      })
    ).result;
  const schema = (await rpc("tools/list")).result.tools.find((t: any) => t.name === "ask_user");
  expect(schema.inputSchema.required).toEqual(["question", "options"]);
  expect(schema.description).not.toContain("Needs you");
  expect(schema.description).toContain("shows the question, options and recommendation in the chat");
  // The question is short, and the reply above it holds the rest.
  for (const text of [schema.description, schema.inputSchema.properties.question.description]) {
    expect(text).toContain("a line or two");
    expect(text).toMatch(/background, terms and reasoning go in your reply, which the user reads first/i);
  }

  const missing = await ask({ id: "T9" });
  expect(missing.isError).toBe(true);
  expect(missing.content[0].text).toContain("There's no task T9");
  expect(store.planQuestion()).toBeUndefined();

  const asked = await ask({});
  expect(asked.isError).toBeUndefined();
  expect(asked.content[0].text).not.toContain("Needs you");
  expect(asked.content[0].text).toContain("show in the chat, so don't repeat them");
  expect(asked.content[0].text).toContain(
    "Background, terms and reasoning go in your reply, which the user reads first",
  );
  expect(store.planQuestion()!.text).toBe("One PR or two?\na) one\nb) two");

  const again = await ask({ question: "And the name?" });
  expect(again.isError).toBe(true);
  expect(again.content[0].text).toContain("One PR or two?");

  expect(again.content[0].text).toContain("close_question");

  // A task's own question isn't held up by the plan's.
  await store.save({ id: "T1", title: "a", stage: "build", status: "blocked", owned: ["src"] });
  expect((await ask({ id: "T1" })).content[0].text).toBe(
    "Asked the user in T1's thread. In the chat, say only that T1 needs an answer there.",
  );
  expect((await store.load("T1"))!.question?.text).toBe("One PR or two?\na) one\nb) two");
});

const roadmapOf = (store: TaskStore) => Bun.file(join(store.repo, "docs/ROADMAP.md")).text();

test("create_task makes the roadmap, then adds each line to its section", async () => {
  const { rpc, store } = await setup();
  await call(rpc, "create_task", args);
  expect(await roadmapOf(store)).toBe("# Roadmap\n\n## Tasks\n\n- **T1 - Add a.** Adds a.\n");
  const r = await call(rpc, "create_task", { ...args, title: "Add b.", summary: "Adds b.", section: "Chat input" });
  expect(r.result.content[0].text).toContain('Added T2 to docs/ROADMAP.md under "Chat input".');
  await call(rpc, "create_task", { ...args, title: "Add c", summary: "Adds c" });
  expect(await roadmapOf(store)).toBe(
    "# Roadmap\n\n## Tasks\n\n- **T1 - Add a.** Adds a.\n- **T3 - Add c.** Adds c.\n\n## Chat input\n\n- **T2 - Add b.** Adds b.\n",
  );
});

test("create_task calls made together each keep their line", async () => {
  const { rpc, store } = await setup();
  await Promise.all([call(rpc, "create_task", args), call(rpc, "create_task", args)]);
  expect((await roadmapOf(store)).match(/^- \*\*T/gm)).toHaveLength(2);
});

test("create_task without a summary is refused, and creates no task", async () => {
  const { rpc, store } = await setup();
  const { summary: _, ...bare } = args;
  expect((await call(rpc, "create_task", bare)).error).toEqual({ code: -32602, message: "missing argument: summary" });
  expect((await call(rpc, "create_task", { ...args, summary: "  " })).error.code).toBe(-32602);
  expect(await store.list()).toEqual([]);
  expect(await Bun.file(join(store.repo, "docs/ROADMAP.md")).exists()).toBe(false);
});

test("create_task says the task exists when the roadmap can't be written", async () => {
  const { rpc, store } = await setup();
  await Bun.write(join(store.repo, "docs"), "a file where the folder goes");
  const r = (await call(rpc, "create_task", args)).result;
  expect(r.isError).toBe(true);
  expect(r.content[0].text).toStartWith("Created T1, but couldn't add its line to docs/ROADMAP.md:");
  expect(await store.load("T1")).toBeDefined();
});

test("recreate_task gives the copy the old task's line, and moves the old one to Done", async () => {
  const { rpc, store } = await setup();
  await store.save(task("T1", { status: "blocked" }));
  await store.write("T1", "brief.md", "Do it.");
  await Bun.write(
    join(store.repo, "docs/ROADMAP.md"),
    "# Roadmap\n\n## Chat input\n\n- **T1 - Task T1.** Does it.\n- Keep\n",
  );
  const text = (await call(rpc, "recreate_task", { id: "T1", reason: "fresh start" })).result.content[0].text;
  expect(text).toContain('Added T2 to docs/ROADMAP.md under "Chat input".');
  expect(await roadmapOf(store)).toBe(
    "# Roadmap\n\n## Chat input\n\n- **T2 - Task T1.** Does it.\n- Keep\n\n## Done\n\n- **T1 - Task T1.** Dropped: The orchestrator dropped it: recreated as T2: fresh start.\n",
  );
});

test("recreate_task adds a line when the old task has none in the plan", async () => {
  const { rpc, store } = await setup();
  await store.save(task("T1", { status: "blocked" }));
  await store.write("T1", "brief.md", "Do it.");
  await call(rpc, "recreate_task", { id: "T1", reason: "x", summary: "Does it again", section: "Chat input" });
  expect(await roadmapOf(store)).toStartWith(
    "# Roadmap\n\n## Chat input\n\n- **T2 - Task T1.** Does it again.\n\n## Done\n\n- **T1 - Task T1.** Dropped: ",
  );
});

test("recreate_task with a new title puts it on the copy's roadmap line", async () => {
  const { rpc, store } = await setup();
  await store.save(task("T1", { status: "blocked" }));
  await store.write("T1", "brief.md", "Do it.");
  await Bun.write(join(store.repo, "docs/ROADMAP.md"), "# Roadmap\n\n## Chat input\n\n- **T1 - Task T1.** Does it.\n");
  await call(rpc, "recreate_task", { id: "T1", reason: "x", title: "Better" });
  expect(await roadmapOf(store)).toStartWith(
    "# Roadmap\n\n## Chat input\n\n- **T2 - Better.** Does it.\n\n## Done\n\n- **T1 - Task T1.** Dropped: ",
  );
});

test("create_task's reviewSpec and review_spec save the request, and false or nothing saves none", async () => {
  const { rpc, store, specCard } = await setup();
  await call(rpc, "create_task", { ...args, reviewSpec: true });
  await call(rpc, "create_task", { ...args, reviewSpec: false });
  await call(rpc, "create_task", args);
  expect((await store.load("T1"))!.reviewSpec).toBe(true);
  // advance is approve here, so reviewSpec: false still leaves the spec with the user.
  for (const id of ["T2", "T3"]) {
    await specCard(id);
    expect(await store.load(id)).toMatchObject({ stage: "spec", status: "needs-you" });
    expect((await store.load(id))!.reviewSpec).toBeUndefined();
  }
  expect((await call(rpc, "review_spec", { id: "T2" })).result.content[0].text).toBe(
    "T2's spec is waiting for the user to approve it in its thread.",
  );
  expect((await store.load("T2"))!.reviewSpec).toBe(true);
  expect((await call(rpc, "create_task", { ...args, reviewSpec: "yes" })).error.message).toBe(
    "reviewSpec must be true or false",
  );
});

test("review_spec on a task past spec, done, dropped or missing says so and changes nothing", async () => {
  const { rpc, store } = await setup();
  await store.save({ id: "T1", title: "a", stage: "build", status: "queued", owned: ["src/a.ts"] });
  await store.save({ id: "T2", title: "b", stage: "merge", status: "done", owned: ["src/b.ts"] });
  await store.save({ id: "T3", title: "c", stage: "spec", status: "dropped", owned: ["src/c.ts"] });
  const before = await store.list();
  for (const [id, why] of [
    ["T1", "past its spec"],
    ["T2", "T2 is done"],
    ["T3", "T3 is dropped"],
    ["T9", "There's no task T9"],
  ] as const) {
    const r = (await call(rpc, "review_spec", { id })).result;
    expect(r.isError).toBe(true);
    expect(r.content[0].text).toContain(why);
  }
  expect(await store.list()).toEqual(before);
});

const PLAN =
  "# Roadmap\n\n## Plan\n\n- **T1 - One.** Do it.\n- **T2 - Two.** Do it.\n- three\n\n## Backlog\n\n- four\n";

/** A repo with PLAN as its roadmap, T1 working and T2 done. */
async function setupPlan() {
  const { rpc, store } = await setup();
  await store.save(task("T1"));
  await store.save(task("T2", { status: "done" }));
  await Bun.write(join(store.repo, "docs/ROADMAP.md"), PLAN);
  const update = async (sent: object) => (await call(rpc, "update_roadmap", sent)).result;
  return { rpc, store, update };
}

test("update_roadmap makes several changes in one call and says what they were", async () => {
  const { store, update } = await setupPlan();
  const r = await update({
    changes: [
      { action: "add", section: "Backlog", item: "- five" },
      { action: "change", section: "Plan", find: "three", item: "- 3" },
      { action: "remove", section: "Plan", find: "T2" },
    ],
  });
  expect(r.isError).toBeUndefined();
  expect(r.content[0].text).toBe(
    'Updated docs/ROADMAP.md. Added "five" to "Backlog". Changed "three" in "Plan". Removed "**T2 - Two.** Do it." from "Plan".',
  );
  expect(await roadmapOf(store)).toBe(
    "# Roadmap\n\n## Plan\n\n- **T1 - One.** Do it.\n- 3\n\n## Backlog\n\n- four\n- five\n",
  );
});

test("update_roadmap writes nothing when one change is refused", async () => {
  const { store, update } = await setupPlan();
  const good = { action: "add", section: "Plan", item: "- x" };
  for (const [bad, why] of [
    [{ action: "remove", section: "Plan", find: "nowhere" }, "in no item"],
    [{ action: "remove", section: "Plan", find: "One" }, "T1 is still open"],
    [{ action: "add", section: "done", item: "- x" }, 'Orbit keeps "## Done" itself'],
    ["add a line", "action must be"],
  ] as const) {
    const r = await update({ changes: [good, bad] });
    expect(r.isError).toBe(true);
    expect(r.content[0].text).toStartWith("Change 2 of 2 was refused: ");
    expect(r.content[0].text).toContain(why);
    expect(await roadmapOf(store)).toBe(PLAN);
  }
});

test("update_roadmap takes markdown or changes, never both or neither", async () => {
  const { store, update } = await setupPlan();
  const changes = [{ action: "add", section: "Plan", item: "- x" }];
  for (const [sent, why] of [
    [{ markdown: "# New", changes }, "not both"],
    [{}, "Send markdown or changes"],
    [{ changes: [] }, "at least one"],
    [{ changes: "add" }, "at least one"],
  ] as const) {
    const r = await update(sent);
    expect(r.isError).toBe(true);
    expect(r.content[0].text).toContain(why);
  }
  expect(await roadmapOf(store)).toBe(PLAN);
});

test("roadmap changes made at once, and a task created meanwhile, all land", async () => {
  const { rpc, store, update } = await setupPlan();
  const add = (item: string) => update({ changes: [{ action: "add", section: "Backlog", item }] });
  await Promise.all([add("- five"), call(rpc, "create_task", args), add("- six")]);
  const text = await roadmapOf(store);
  for (const line of ["- four", "- five", "- six", "- **T3 - Add a.** Adds a."]) expect(text).toContain(`${line}\n`);
});
