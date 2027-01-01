import { afterAll, expect, test } from "bun:test";
import { $ } from "bun";
import { join } from "node:path";
import { Engine, type Card, type StartAgent } from "../src/tasks/engine.ts";
import { TaskStore, type Task } from "../src/tasks/store.ts";
import { defaultSpecTemplate } from "../src/config/load.ts";
import { defaultWorkflow } from "../src/config/workflow.ts";
import { serveMcp } from "../src/mcp/server.ts";
import { checkSpec, requiredHeadings } from "../src/tasks/results/spec.ts";
import { Stages, validate, type StageRole } from "../src/tasks/results/stage-tools.ts";
import { createModel } from "../src/tui/model.ts";
import { formatThread } from "../src/commands/remote.ts";
import { taskStatus } from "../src/tasks/thread.ts";
import { callTool, ownedFrom, rpc, specMarkdown, verdictArgs } from "./fixtures/stage.ts";
import { skipOriginCheck } from "./fixtures/origin.ts";
import { withStages } from "./fixtures/lifecycle.ts";
import { initRepo } from "./repo.ts";
import { tempDir } from "./temp.ts";

skipOriginCheck();

const servers: { stop(): void }[] = [];
afterAll(() => {
  for (const s of servers) s.stop();
});

async function tempRepo() {
  const dir = tempDir();
  await initRepo(dir);
  return dir;
}
const until = async (f: () => boolean) => {
  for (let i = 0; i < 200 && !f(); i++) await Bun.sleep(25);
  expect(f()).toBe(true);
};

// The MCP server and a grant for each role, with no agents at all: the calls come from the test.
async function server() {
  const repo = await tempRepo();
  const store = new TaskStore(repo);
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
  const mcp = serveMcp(engine, store);
  servers.push(mcp);
  const open = (role: StageRole, task = "T1") => {
    const grant = engine.stages.open(task, role, role, { template: defaultSpecTemplate });
    grant.expect();
    return grant;
  };
  return { engine, mcp, open };
}
const names = (r: any) => r.result.tools.map((t: any) => t.name);

test("each stage's tool hands in its work, and report_blocked says why it can't", async () => {
  const { open } = await server();
  const cases: [StageRole, string, object, object][] = [
    ["spec", "submit_spec", { markdown: specMarkdown(["src/a.ts"]) }, { markdown: specMarkdown(["src/a.ts"]).trim() }],
    ["research", "submit_report", { report: "src/a.ts:1 does x" }, { report: "src/a.ts:1 does x" }],
    ["design", "submit_report", { report: "Change a.ts, then test" }, { report: "Change a.ts, then test" }],
    ["implement", "submit_build", { summary: "Done" }, { summary: "Done" }],
    ["review", "submit_verdict", verdictArgs("changes"), verdictArgs("changes")],
  ];
  for (const [role, tool, args, value] of cases) {
    const grant = open(role);
    const r = await callTool({ mcp: [{ name: "orbit", url: grant.url }] }, tool, args);
    expect(r).toMatchObject({ isError: false });
    expect(r.text).toContain("Received");
    expect(grant.take()).toEqual({ kind: "submitted", tool, value } as any);
    // Taking it ends the turn: another call now is refused.
    expect((await callTool({ mcp: [{ name: "orbit", url: grant.url }] }, tool, args)).text).toContain("isn't waiting");
  }
  for (const role of ["spec", "research", "design", "implement", "review"] as const) {
    const grant = open(role);
    const r = await callTool({ mcp: [{ name: "orbit", url: grant.url }] }, "report_blocked", {
      reason: "Need src/b.ts",
    });
    expect(r.isError).toBe(false);
    expect(grant.take()).toEqual({ kind: "blocked", reason: "Need src/b.ts" });
  }
});

test("a worker can say the sandbox stopped it, in a field of its own, and no other role's word for it counts", async () => {
  const { open } = await server();
  const report = async (role: StageRole, args: object) => {
    const grant = open(role);
    const r = await callTool({ mcp: [{ name: "orbit", url: grant.url }] }, "report_blocked", {
      reason: "Needs Docker",
      ...args,
    });
    return r.isError ? r.text : grant.take();
  };
  const plain = { kind: "blocked", reason: "Needs Docker" };
  expect(await report("implement", { stoppedBySandbox: true })).toEqual({ ...plain, stoppedBySandbox: true } as any);
  expect(await report("implement", { stoppedBySandbox: false })).toEqual(plain as any);
  expect(await report("implement", { stoppedBySandbox: "yes" })).toContain("stoppedBySandbox");
  for (const role of ["spec", "research", "design", "review"] as const)
    expect(await report(role, { stoppedBySandbox: true })).toEqual(plain as any);
});

test("a worker can name the paths it couldn't write, and no other role's count", async () => {
  const { open } = await server();
  const report = async (role: StageRole, paths: unknown) => {
    const grant = open(role);
    const r = await callTool({ mcp: [{ name: "orbit", url: grant.url }] }, "report_blocked", {
      reason: "Stuck",
      paths,
    });
    return r.isError ? r.text : grant.take();
  };
  const plain = { kind: "blocked", reason: "Stuck" };
  expect(await report("implement", ["docs/api"])).toEqual({ ...plain, paths: ["docs/api"] } as any);
  expect(await report("implement", [])).toEqual(plain as any);
  expect(await report("implement", "docs/api")).toContain("paths must be an array of strings");
  for (const role of ["spec", "research", "design", "review"] as const)
    expect(await report(role, ["docs/api"])).toEqual(plain as any);
});

test("a bad submission is refused with what to fix, and the retry counts", async () => {
  const { open } = await server();
  const report = open("research");
  const empty = await callTool({ mcp: [{ name: "orbit", url: report.url }] }, "submit_report", { report: "  " });
  expect(empty.isError).toBe(true);
  expect(empty.text).toContain("report can't be empty");
  const verdict = open("review");
  const o = { mcp: [{ name: "orbit", url: verdict.url }] };
  const refused = async (args: object) => {
    const r = await callTool(o, "submit_verdict", args);
    expect(r.isError).toBe(true);
    return r.text;
  };
  expect(await refused(verdictArgs("changes", { findings: [] }))).toContain(
    'a verdict of "changes" needs at least one finding',
  );
  expect(await refused(verdictArgs("maybe" as any))).toContain('verdict must be "approve" or "changes"');
  expect(await refused(verdictArgs("approve", { risk: "none" }))).toContain('risk must be "low", "medium" or "high"');
  expect(await refused(verdictArgs("approve", { summary: "  " }))).toContain("summary can't be empty");
  expect(await refused(verdictArgs("approve", { findings: ["ok", ""] }))).toContain(
    "findings.1: a finding can't be empty",
  );
  expect(await refused({ verdict: "approve", risk: "low", summary: "s" })).toContain("missing argument: findings");
  expect(await refused({ ...verdictArgs(), extra: 1 })).toContain("unknown argument: extra");
  expect(await refused({ ...verdictArgs(), findings: "one" })).toContain("findings must be an array of strings");
  // None of those counted.
  expect(verdict.take()).toBeUndefined();
  verdict.expect();
  expect((await callTool(o, "submit_verdict", verdictArgs("approve"))).isError).toBe(false);
  expect(verdict.take()).toMatchObject({ kind: "submitted", tool: "submit_verdict" });

  const spec = open("spec");
  const so = { mcp: [{ name: "orbit", url: spec.url }] };
  const bad = await callTool(so, "submit_spec", { markdown: "# T\n\n## What to build\nx\n" });
  expect(bad.isError).toBe(true);
  expect(bad.text).toContain('"Acceptance criteria", "Out of scope"');
  expect(bad.text).toContain('"Owned paths" needs at least one path in backticks');
  expect((await callTool(so, "submit_spec", { markdown: specMarkdown(["src/a.ts"]) })).isError).toBe(false);
  expect(spec.take()).toMatchObject({ kind: "submitted", tool: "submit_spec" });
});

test("only a worker can call run_checks, which isn't a hand-in", async () => {
  const { open, engine } = await server();
  const asked: string[] = [];
  engine.stages.onChecks = async (task) => {
    asked.push(task);
    return "`true` passed:\n";
  };
  for (const role of ["spec", "research", "design", "review"] as const) {
    const r = await callTool({ mcp: [{ name: "orbit", url: open(role).url }] }, "run_checks", {});
    expect(r.isError).toBe(true);
    expect(r.text).toContain("run_checks isn't a tool for this session");
  }
  expect(asked).toEqual([]);
  const worker = open("implement");
  const o = { mcp: [{ name: "orbit", url: worker.url }] };
  expect(await callTool(o, "run_checks", {})).toEqual({ isError: false, text: "`true` passed:\n" });
  expect(asked).toEqual(["T1"]);
  const listed = (await rpc(worker.url, "tools/list")).result.tools.find((t: any) => t.name === "run_checks");
  expect(listed.inputSchema).toEqual({ type: "object", properties: {}, required: [] });
  expect(listed.description).toContain(
    "instead of running the checks or the whole test suite yourself, even when the repo's own instructions say to",
  );
  expect(listed.description).toContain("one test file");
  expect((await callTool(o, "run_checks", { command: "ls" })).text).toContain("unknown argument: command");
  // Nothing was handed in.
  expect(worker.take()).toBeUndefined();
});

test("a link works for one session only: wrong, closed or made-up tokens are refused", async () => {
  const { open, mcp, engine } = await server();
  const grant = open("implement");
  const ok = await rpc(grant.url, "tools/list");
  expect(names(ok)).toEqual([
    "submit_build",
    "report_blocked",
    "report_progress",
    "run_checks",
    "knowledge_search",
    "knowledge_read",
    "knowledge_add",
  ]);
  const wrong = await fetch(new URL("/stage/not-a-token", mcp.agentUrl), {
    method: "POST",
    body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/list" }),
  });
  expect(wrong.status).toBe(404);
  expect(((await wrong.json()) as any).error.message).toContain("isn't open");
  expect(grant.token).toMatch(/^[0-9a-f]{48}$/);
  grant.close();
  expect(
    (await fetch(grant.url, { method: "POST", body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/list" }) }))
      .status,
  ).toBe(404);
  expect(engine.stages.find(grant.token)).toBeUndefined();
  // Two sessions never share a token.
  expect(new Set([open("review").token, open("review").token]).size).toBe(2);
});

test("a stage sees only its own tools, and another stage's tool is refused with the right one named", async () => {
  const { open, mcp } = await server();
  const tools = async (role: StageRole) => names(await rpc(open(role).url, "tools/list"));
  const knowledge = ["knowledge_search", "knowledge_read", "knowledge_add"];
  expect(await tools("spec")).toEqual(["submit_spec", "report_blocked", "report_progress", ...knowledge]);
  expect(await tools("research")).toEqual(["submit_report", "report_blocked", "report_progress", ...knowledge]);
  expect(await tools("design")).toEqual(["submit_report", "report_blocked", "report_progress", ...knowledge]);
  expect(await tools("implement")).toEqual([
    "submit_build",
    "report_blocked",
    "report_progress",
    "run_checks",
    ...knowledge,
  ]);
  expect(await tools("review")).toEqual(["submit_verdict", "report_blocked", "report_progress", ...knowledge]);
  // Every tool carries alwaysLoad, so Claude Code doesn't defer its schema.
  const first = (await rpc(open("review").url, "tools/list")).result.tools[0];
  expect(first._meta["anthropic/alwaysLoad"]).toBe(true);
  expect(first.inputSchema.properties.verdict.enum).toEqual(["approve", "changes"]);

  const reviewer = open("review");
  const r = await callTool({ mcp: [{ name: "orbit", url: reviewer.url }] }, "submit_build", { summary: "x" });
  expect(r.isError).toBe(true);
  expect(r.text).toBe(
    "submit_build isn't a tool for this session. It's the review stage, so it finishes with submit_verdict.",
  );
  expect(reviewer.take()).toBeUndefined();
  // Every kind refuses every other kind's tool.
  const own: [StageRole, string][] = [
    ["spec", "submit_spec"],
    ["research", "submit_report"],
    ["design", "submit_report"],
    ["implement", "submit_build"],
    ["review", "submit_verdict"],
  ];
  for (const [role, tool] of own) {
    for (const other of ["submit_spec", "submit_report", "submit_build", "submit_verdict"].filter((t) => t !== tool)) {
      const grant = open(role);
      const refused = await callTool({ mcp: [{ name: "orbit", url: grant.url }] }, other, {});
      expect(refused).toMatchObject({
        isError: true,
        text: `${other} isn't a tool for this session. It's the ${role} stage, so it finishes with ${tool}.`,
      });
      expect(grant.take()).toBeUndefined();
    }
  }
  // Something that isn't an Orbit tool at all is an unknown tool.
  expect((await callTool({ mcp: [{ name: "orbit", url: reviewer.url }] }, "create_task", {})).text).toBe(
    "unknown tool: create_task",
  );
  // The orchestrator's URL has none of the stage tools.
  const { url } = mcp.link.open();
  const orchestrator = names(await rpc(url, "tools/list"));
  expect(orchestrator.filter((n: string) => n.startsWith("submit_") || n === "report_blocked")).toEqual([]);
  expect((await rpc(url, "tools/call", { name: "submit_spec", arguments: { markdown: "x" } })).error.message).toBe(
    "unknown tool: submit_spec",
  );
});

test("the spec check wants the template's headings and a backticked owned path", () => {
  expect(requiredHeadings(defaultSpecTemplate)).toEqual([
    "What to build",
    "Acceptance criteria",
    "Owned paths",
    "Out of scope",
  ]);
  expect(checkSpec(specMarkdown(["src/a.ts"]), defaultSpecTemplate)).toEqual([]);
  expect(
    checkSpec(specMarkdown(["src/a.ts"]).replace("## Out of scope", "## out  of scope"), defaultSpecTemplate),
  ).toEqual([]);
  expect(checkSpec("## Owned paths\n- `src/a.ts`", "no headings in this template")).toEqual([]);
  expect(checkSpec("# T\n", defaultSpecTemplate)).toHaveLength(2);
  expect(checkSpec(specMarkdown([]), defaultSpecTemplate)).toEqual([
    '"Owned paths" needs at least one path in backticks, one per bullet, like: - `src/status.ts`',
  ]);
  expect(validate("submit_build", { summary: "" }).ok).toBe(false);
  // A bad filled template is ignored later, never refused.
  for (const prDescription of ["## What\nx", "", 3])
    expect(validate("submit_build", { summary: "Done.", prDescription })).toEqual({
      ok: true,
      value: { summary: "Done.", prDescription },
    });
  expect(new Stages().find("x")).toBeUndefined();
  expect(() => new Stages().open("T1", "spec", "s")).toThrow("MCP server isn't running");
});

// The engine, with a worker that does what the test says each time it's prompted.
function harness(repo: string, agents: StartAgent, workflow = defaultWorkflow) {
  const cards: Card[] = [];
  const tasks = new Map<string, Task>();
  const updates: string[] = [];
  const store = new TaskStore(repo);
  const model = createModel();
  const saves: Promise<unknown>[] = [];
  model.onThread((id, e) => void saves.push(store.thread(id, e)));
  const engine = new Engine(
    repo,
    withStages({ ...workflow, spec: { ...workflow.spec, advance: "auto" } }),
    store,
    agents,
    {
      task: (t) => tasks.set(t.id, t),
      card: (c) => cards.push(c),
      feed: () => {},
      notice: () => {},
      update: (u) => updates.push(u),
      report: (id, e) => model.addThread(id, e),
    },
    { worker: "You are a worker", reviewer: "You are a reviewer", spec: "You are a spec agent" },
  );
  servers.push(serveMcp(engine, store));
  return { engine, store, cards, tasks, updates, saves };
}

type Script = {
  worker?: (n: number, o: Parameters<StartAgent>[0], text: string) => Promise<void>;
  reviewer?: (n: number, o: Parameters<StartAgent>[0]) => Promise<void>;
};
/** Spec agents always submit. Workers and reviewers do what the script says on their nth prompt (counting reminders). */
function scripted(s: Script, prompts: string[] = []): StartAgent {
  return async (o) => {
    let n = 0;
    return {
      async prompt(text: string) {
        prompts.push(text);
        if (o.instructions?.includes("You are a spec agent"))
          await callTool(o, "submit_spec", { markdown: specMarkdown(ownedFrom(text)) });
        else if (o.instructions?.includes("You are a reviewer"))
          await (
            s.reviewer ??
            (async () => {
              await callTool(o, "submit_verdict", verdictArgs());
            })
          )(n++, o);
        else
          await (
            s.worker ??
            (async () => {
              await callTool(o, "submit_build", { summary: "Done." });
            })
          )(n++, o, text);
        o.onEvent({ kind: "done", stopReason: "end_turn" });
      },
      async cancel() {},
      close() {},
    };
  };
}
const edit = (o: { cwd: string }) => $`echo x >> src.txt`.cwd(o.cwd).quiet();
const start = async (h: ReturnType<typeof harness>) => {
  await h.engine.createTask({ title: "Add a", brief: "Make a", owned: ["src.txt"] });
  await until(() => {
    const t = h.tasks.get("T1");
    return !!t && (!["plan", "spec"].includes(t.stage) || t.status === "blocked");
  });
};

test("the results are saved as files, and every session's link is closed when the task is done", async () => {
  const repo = await tempRepo();
  const h = harness(
    repo,
    scripted({
      worker: async (_n, o) => {
        await edit(o);
        await callTool(o, "submit_build", { summary: "Built it." });
      },
    }),
  );
  const urls: string[] = [];
  const open = h.engine.stages.open.bind(h.engine.stages);
  (h.engine.stages as any).open = (...a: any[]) => {
    const g = (open as any)(...a);
    urls.push(g.url);
    return g;
  };
  await start(h);
  await until(() => h.tasks.get("T1")?.status === "done");
  const closedGrant = urls[0];
  expect(await h.store.read("T1", "spec.md")).toContain("## Owned paths");
  expect(await h.store.read("T1", "build.md")).toBe("Built it.");
  const verdicts = JSON.parse((await h.store.read("T1", "review.json"))!);
  expect(verdicts).toHaveLength(defaultWorkflow.reviewers.length);
  expect(verdicts.every((v: any) => v.verdict === "approve" && v.risk === "low" && v.summary === "ok")).toBe(true);
  expect(closedGrant).toBeDefined();
  expect((await fetch(closedGrant!, { method: "POST", body: "{}" })).status).toBe(404);
});

test("a repo's pull request template is named in the build prompt, and the filled one is kept for the PR", async () => {
  const run = async (template: boolean) => {
    const repo = await tempRepo();
    if (template) {
      await Bun.write(`${repo}/.github/PULL_REQUEST_TEMPLATE.md`, "## What\n");
      await $`git add .github && git commit -qm template`.cwd(repo).quiet();
    }
    const prompts: string[] = [];
    const h = harness(
      repo,
      scripted(
        {
          worker: async (_n, o) => {
            await edit(o);
            await callTool(o, "submit_build", { summary: "Built it.", prDescription: "## What\nAdds a." });
          },
        },
        prompts,
      ),
    );
    await start(h);
    await until(() => h.tasks.get("T1")?.status === "done");
    expect(await h.store.read("T1", "pr-description.md")).toBe("## What\nAdds a.");
    return prompts.find((p) => p.endsWith("When you're done, call submit_build."))!;
  };
  const line =
    "\n\nThis repo has a pull request template: .github/PULL_REQUEST_TEMPLATE.md. Fill it in for your change and send the whole text as submit_build's prDescription. Keep its headings and their order. Tick a checkbox only when it's true and you did that thing. Leave anything only a person can confirm unticked.";
  const told = await run(true),
    plain = await run(false);
  expect(told).toContain(line);
  expect(told.replace(line, "")).toBe(plain);
});

test("in a repo with a pull request template, a worker sent back for failed checks or by the reviewers is asked for an updated prDescription", async () => {
  const run = async (template: boolean, how: "checks" | "review") => {
    const repo = await tempRepo();
    if (template) {
      await Bun.write(`${repo}/.github/PULL_REQUEST_TEMPLATE.md`, "## What\n");
      await $`git add .github && git ${"commit"} -qm template`.cwd(repo).quiet();
    }
    let reviews = 0;
    const prompts: string[] = [];
    const h = harness(
      repo,
      scripted(
        {
          worker: async (_n, o) => {
            await edit(o);
            await callTool(o, "submit_build", { summary: "Built it." });
          },
          reviewer: async (_n, o) => {
            await callTool(
              o,
              "submit_verdict",
              ++reviews === 1 && how === "review"
                ? { verdict: "changes", risk: "low", summary: "no", findings: ["fix it"] }
                : { verdict: "approve", risk: "low", summary: "ok", findings: [] },
            );
          },
        },
        prompts,
      ),
      how === "checks"
        ? {
            ...defaultWorkflow,
            done: { ...defaultWorkflow.done, checks: ["test ! -f src.txt || test $(grep -c x src.txt) -ge 2"] },
          }
        : undefined,
    );
    await start(h);
    await until(() => h.tasks.get("T1")?.status === "done");
    return prompts.find((p) =>
      p.includes(how === "checks" ? "Orbit's checks failed" : "The reviewers asked for changes"),
    )!;
  };
  for (const how of ["checks", "review"] as const) {
    expect(await run(true, how)).toContain("Send an updated prDescription with submit_build");
    expect(await run(false, how)).not.toContain("prDescription");
  }
});

test("in a repo with a pull request template, the orchestrator's send-back asks for an updated prDescription", async () => {
  for (const template of [true, false]) {
    const repo = await tempRepo();
    if (template) {
      await Bun.write(`${repo}/.github/PULL_REQUEST_TEMPLATE.md`, "## What\n");
      await $`git add .github && git ${"commit"} -qm template`.cwd(repo).quiet();
    }
    const prompts: string[] = [];
    const h = harness(
      repo,
      scripted(
        {
          worker: async (n, o) => {
            if (n === 0) return void (await callTool(o, "report_blocked", { reason: "Stuck." }));
            await edit(o);
            await callTool(o, "submit_build", { summary: "Built it." });
          },
        },
        prompts,
      ),
    );
    await start(h);
    await until(() => h.tasks.get("T1")?.status === "blocked");
    await h.engine.sendBack("T1", "Carry on");
    await until(() => h.tasks.get("T1")?.status === "done");
    const sent = prompts.find((p) => p.startsWith("The orchestrator sent your work back."))!;
    expect(sent).toEndWith("## From the orchestrator\nCarry on");
    expect(sent.includes("Send an updated prDescription with submit_build")).toBe(template);
  }
});

test("a worker that ends without calling submit_build gets one reminder in the same session, then the task goes on", async () => {
  const repo = await tempRepo();
  const prompts: string[] = [];
  const h = harness(
    repo,
    scripted(
      {
        worker: async (n, o) => {
          await edit(o);
          if (n === 1) await callTool(o, "submit_build", { summary: "Built it, late." });
        },
      },
      prompts,
    ),
  );
  await start(h);
  await until(() => h.tasks.get("T1")?.status === "done");
  expect(prompts.filter((p) => p === "You ended without calling submit_build. Call it now.")).toHaveLength(1);
  expect(await h.store.read("T1", "build.md")).toBe("Built it, late.");
});

test("a worker that still hasn't called submit_build after the reminder blocks the task, naming the tool", async () => {
  const repo = await tempRepo();
  const prompts: string[] = [];
  const h = harness(
    repo,
    scripted(
      {
        worker: async (_n, o) => {
          await edit(o);
          o.onEvent({ kind: "text", text: "All done, honest." });
        },
      },
      prompts,
    ),
  );
  await start(h);
  await until(() => h.tasks.get("T1")?.status === "blocked");
  const note = h.tasks.get("T1")!.note!;
  expect(note).toContain("The worker ended its turn without calling submit_build, even after a reminder.");
  expect(note).toContain('It said: "All done, honest."');
  expect(prompts.filter((p) => p.startsWith("You ended without calling"))).toHaveLength(1);
  expect(h.cards.at(-1)!.actions).toEqual(["retry", "drop"]);
  expect(h.updates.join()).toContain("blocked at build");
  // Nothing the worker said was taken for a result.
  expect(await h.store.read("T1", "build.md")).toBeUndefined();
});

test("a stage agent that calls report_blocked stops the task with its reason in the thread", async () => {
  const repo = await tempRepo();
  const h = harness(
    repo,
    scripted({
      worker: async (_n, o) => {
        await callTool(o, "report_blocked", { reason: "I need src/b.ts, which I don't own." });
      },
    }),
  );
  await start(h);
  await until(() => h.tasks.get("T1")?.status === "blocked");
  expect(h.tasks.get("T1")!.note).toBe("The worker can't go on: I need src/b.ts, which I don't own.");
  expect(h.cards.at(-1)!.summary).toContain("I need src/b.ts");
  expect(h.updates.join()).toContain("I need src/b.ts");
});

test("a reviewer's refused verdict can be fixed in the same turn, and a reviewer that never submits fails the review after its retry", async () => {
  const repo = await tempRepo();
  const fixed = harness(
    repo,
    scripted({
      worker: async (_n, o) => {
        await edit(o);
        await callTool(o, "submit_build", { summary: "ok" });
      },
      reviewer: async (_n, o) => {
        expect((await callTool(o, "submit_verdict", verdictArgs("changes", { findings: [] }))).isError).toBe(true);
        await callTool(o, "submit_verdict", verdictArgs("approve", { summary: "fixed" }));
      },
    }),
  );
  await start(fixed);
  await until(() => fixed.tasks.get("T1")?.status === "done");
  expect(JSON.parse((await fixed.store.read("T1", "review.json"))!)[0]).toMatchObject({
    verdict: "approve",
    summary: "fixed",
  });

  const sessions: number[] = [];
  const failing = harness(
    await tempRepo(),
    scripted({
      worker: async (_n, o) => {
        await edit(o);
        await callTool(o, "submit_build", { summary: "ok" });
      },
      reviewer: async (n, o) => {
        sessions.push(n);
        o.onEvent({ kind: "text", text: "Looks good to me." });
      },
    }),
  );
  await start(failing);
  await until(() => failing.tasks.get("T1")?.status === "blocked");
  expect(failing.tasks.get("T1")!.stage).toBe("review");
  expect(failing.tasks.get("T1")!.note).toContain("failed twice, so the task wasn't judged");
  expect(failing.tasks.get("T1")!.note).toContain(
    "ended its turn without calling submit_verdict, even after a reminder",
  );
  expect(failing.tasks.get("T1")!.note).toContain("Looks good to me.");
  // Each reviewer: two tries, each a prompt and a reminder. Work was never sent back.
  // The first reviewer to fail blocks the task while the other may still be trying, so wait for it, then give a ninth prompt a moment to show up.
  await until(() => sessions.length === 4 * 2);
  // Both reviewers' last prompts arrived: the run has settled.
  expect(failing.tasks.get("T1")!.status).toBe("blocked");
  await Bun.sleep(100);
  expect(sessions.length).toBe(4 * 2);
  expect(await failing.store.read("T1", "review.json")).toBeUndefined();
});

test("a reviewer that calls report_blocked has failed its review, not asked for changes", async () => {
  const repo = await tempRepo();
  const h = harness(
    repo,
    scripted({
      worker: async (_n, o) => {
        await edit(o);
        await callTool(o, "submit_build", { summary: "ok" });
      },
      reviewer: async (_n, o) => {
        await callTool(o, "report_blocked", { reason: "The diff is empty." });
      },
    }),
  );
  await start(h);
  await until(() => h.tasks.get("T1")?.status === "blocked");
  expect(h.tasks.get("T1")!.note).toContain('It reported it can\'t review: "The diff is empty."');
});

test("research and design hand in through their tools, and a missing hand-in after the reminder blocks the task", async () => {
  const repo = await tempRepo();
  const agents: StartAgent = async (o) => ({
    async prompt(text: string) {
      if (o.instructions?.includes("You are a spec agent"))
        await callTool(o, "submit_spec", { markdown: specMarkdown(ownedFrom(text)) });
      else if (o.instructions?.includes("researching")) await callTool(o, "submit_report", { report: "NOTES" });
      else if (o.instructions?.includes("designing"))
        o.onEvent({ kind: "text", text: "A fine design, in words only." });
      o.onEvent({ kind: "done", stopReason: "end_turn" });
    },
    async cancel() {},
    close() {},
  });
  const h = harness(repo, agents, {
    ...defaultWorkflow,
    research: { agent: "claude", checks: [] },
    design: { agent: "claude", checks: [] },
  });
  await start(h);
  await until(() => h.tasks.get("T1")?.status === "blocked");
  expect(await h.store.read("T1", "research.md")).toBe("NOTES");
  expect(await h.store.read("T1", "design.md")).toBeUndefined();
  expect(h.tasks.get("T1")!.note).toContain("The design agent ended its turn without calling submit_report");
});

test("hand-ins and progress lines go in the thread, and come back after a restart", async () => {
  const repo = await tempRepo();
  const replies: string[] = [];
  const h = harness(
    repo,
    scripted({
      worker: async (_n, o) => {
        await Bun.write(join(o.cwd, "src.txt"), "x");
        replies.push((await callTool(o, "report_progress", { text: "Running\n\n  the   tests" })).text);
        await callTool(o, "submit_build", { summary: "Built **it**." });
      },
      reviewer: async (_n, o) => {
        await callTool(
          o,
          "submit_verdict",
          verdictArgs("approve", {
            risk: "medium",
            summary: "Mostly fine.",
            findings: ["src.txt:1 first", "src.txt:2 second"],
          }),
        );
      },
    }),
  );
  await start(h);
  await until(() => h.tasks.get("T1")?.status === "done");
  await Promise.all(h.saves);

  const again = createModel();
  again.loadThreads(await h.store.threads());
  const events = again.state.threads["T1"]!;
  const results = events.filter((e) => e.kind === "result");
  expect(results).toHaveLength(2 + defaultWorkflow.reviewers.length);
  expect(results[0]).toMatchObject({ stage: "spec", role: "spec" });
  expect([...(results[0] as { owned: string[] }).owned]).toEqual(["src.txt"]);
  expect(results[1]).toMatchObject({ stage: "build", role: "implement", text: "Built **it**." });
  expect(results[2]).toMatchObject({
    stage: "review",
    role: "review",
    verdict: "approve",
    risk: "medium",
    text: "Mostly fine.\n\n- src.txt:1 first\n- src.txt:2 second",
  });
  expect(events.filter((e) => e.kind === "progress").map((e) => [e.stage, e.text])).toEqual([
    ["build", "Running the tests"],
  ]);
  expect(replies).toEqual(["Noted. Carry on."]);

  const printed = formatThread("T1", events);
  expect(printed).toContain("result (build): Built **it**.");
  expect(printed).toContain(`result (review, ${results[2]!.reviewer}): approve, medium risk\nMostly fine.`);
  expect(printed).toContain("progress (build): Running the tests");

  const task = h.tasks.get("T1")!;
  expect(taskStatus(task, events)).toBe(
    taskStatus(
      task,
      events.filter((e) => e.kind !== "result" && e.kind !== "progress"),
    ),
  );
});

test("report_progress leaves the hand-in as it was, and refuses empty text", async () => {
  const { open } = await server();
  const grant = open("implement");
  grant.submit("report_progress", { text: "Starting" });
  expect(grant.take()).toBeUndefined();
  grant.expect();
  grant.submit("submit_build", { summary: "Done." });
  grant.submit("report_progress", { text: "Tidying" });
  expect(grant.take()).toEqual({ kind: "submitted", tool: "submit_build", value: { summary: "Done." } });
  grant.expect();
  const refused = grant.submit("report_progress", { text: " \n " });
  expect(refused.ok ? "" : refused.error).toContain("text can't be empty");
});

test("submit_build takes foundIssues, and refuses an entry with no file or problem with a reason the worker can act on", () => {
  const sent = (foundIssues: unknown) => validate("submit_build", { summary: "Done.", foundIssues });
  expect(validate("submit_build", { summary: "Done." }).ok).toBe(true);
  expect(sent([]).ok).toBe(true);
  expect(sent([{ file: " src/a.ts ", problem: "It loses\n  the last line." }])).toEqual({
    ok: true,
    value: { summary: "Done.", foundIssues: [{ file: "src/a.ts", problem: "It loses the last line." }] },
  });
  const refusals: [unknown, string][] = [
    [[{ problem: "Broken." }], "foundIssues.0.file: file must be a string"],
    [[{ file: "a.ts", problem: "x" }, { file: "a.ts" }], "foundIssues.1.problem: problem must be a string"],
    [[{ file: " ", problem: "Broken." }], "foundIssues.0.file: file can't be empty"],
    [[{ file: "a.ts", problem: "" }], "foundIssues.0.problem: problem can't be empty"],
    [["src/a.ts is broken"], "foundIssues.0: each issue must be { file, problem }"],
    ["src/a.ts is broken", "foundIssues: foundIssues must be an array of { file, problem }"],
  ];
  for (const [foundIssues, why] of refusals) {
    const refused = sent(foundIssues);
    expect(!refused.ok && refused.error).toBe(
      `submit_build was refused:\n- ${why}\nFix it and call \`submit_build\` again.`,
    );
  }
});

test("a worker's foundIssues reach Orbit through its link, and the field's schema names both keys", async () => {
  const { engine, open } = await server();
  const grant = open("implement");
  const got: unknown[] = [];
  const record = engine.stages.onHandoff!;
  engine.stages.onHandoff = (g, handoff) => {
    record(g, handoff);
    got.push(handoff);
  };
  const o = { mcp: [{ name: "orbit", url: grant.url }] };
  const issue = { file: "src/a.ts", problem: "It loses the last line." };
  const refused = await callTool(o, "submit_build", { summary: "Done.", foundIssues: [{ file: "src/a.ts" }] });
  expect(refused.isError).toBe(true);
  expect(refused.text).toContain("foundIssues.0.problem");
  expect((await callTool(o, "submit_build", { summary: "Done.", foundIssues: [issue] })).isError).toBe(false);
  expect(got).toEqual([{ kind: "submitted", tool: "submit_build", value: { summary: "Done.", foundIssues: [issue] } }]);
  const build = (await rpc(grant.url, "tools/list")).result.tools.find((t: any) => t.name === "submit_build");
  expect(build.inputSchema.required).toEqual(["summary"]);
  expect(build.inputSchema.properties.foundIssues.items.required).toEqual(["file", "problem"]);
});
