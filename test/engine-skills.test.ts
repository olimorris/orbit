// The MCP servers and skills each stage's session gets.
import { startAgent, type SessionOptions } from "../src/acp/session.ts";
import { expect, onTestFinished, test } from "bun:test";
import { $ } from "bun";
import { join } from "node:path";
import { Engine, type Card, type StartAgent } from "../src/tasks/engine.ts";
import { TaskStore } from "../src/tasks/store.ts";
import { defaultWorkflow } from "../src/config/workflow.ts";
import { callTool, verdictArgs } from "./fixtures/stage.ts";
import { withStages } from "./fixtures/lifecycle.ts";
import { pluginShelf, skillMd } from "./fixtures/plugins.ts";
import { setUpEngine, until, offline, serve, tempRepo, fakeAgents, harness, stepHarness } from "./fixtures/engine.ts";

setUpEngine();

test("each stage session gets Orbit's server plus the user's MCP servers for its role", async () => {
  const repo = await tempRepo();
  const seen = new Map<string, string[]>();
  const inner = fakeAgents({ write: ["src/a.ts"] });
  const agents: StartAgent = async (o) => {
    seen.set(
      o.role!,
      (o.mcp ?? []).map((s) => s.name),
    );
    return inner(o);
  };
  const cards: Card[] = [];
  const store = new TaskStore(repo);
  const engine = new Engine(
    repo,
    withStages({ ...defaultWorkflow }),
    store,
    agents,
    { task: () => {}, card: (c) => cards.push(c), brief: () => {}, feed: () => {}, notice: () => {} },
    { worker: "You are a worker", reviewer: "You are a reviewer", spec: "You are a spec agent" },
    {
      workers: 3,
      mcpServers: [
        { name: "all", url: "http://all" },
        { name: "build", url: "http://build", roles: ["worker"] },
        { name: "look", command: "look", roles: ["spec", "reviewer"] },
        { name: "boss", url: "http://boss", roles: ["orchestrator"] },
      ],
    },
    offline,
  );
  serve(engine, store);
  await engine.createTask({ title: "Add a", brief: "x", owned: ["src"] });
  await until(() => cards.some((c) => c.id.includes("-spec-")));
  await engine.decide(cards.find((c) => c.id.includes("-spec-"))!.id, "approve");
  await until(() => seen.has("review"));
  expect(seen.get("spec")).toEqual(["orbit", "all", "look"]);
  expect(seen.get("implement")).toEqual(["orbit", "all", "build"]);
  expect(seen.get("review")).toEqual(["orbit", "all", "look"]);
});

test("each stage session gets the skills its role is given, plus the ones its stage's instructions name", async () => {
  const repo = await tempRepo();
  const inner = fakeAgents({ write: ["a.txt"] });
  const skills = new Map<string, unknown>();
  const agents: StartAgent = async (o) => {
    if (!skills.has(o.role ?? "?")) skills.set(o.role ?? "?", o.skills);
    return inner(o);
  };
  const h = harness(repo, agents, 3, undefined, { instructions: "Use these skills: grill." });
  h.engine.skillRules = () => [
    { name: "typescript-magician", roles: ["worker"] },
    { name: "code-review", roles: ["reviewer"] },
    { name: "everywhere" },
  ];
  const t = await h.engine.createTask({ title: "Add a", brief: "Make a", owned: ["a.txt"] });
  await h.engine.decide(await h.specCard(t.id), "approve");
  await h.reach(t.id, "done");
  // The spec agent: the entry with no roles, and the stage's own skill. Never a skill meant for another role.
  expect(skills.get("spec")).toEqual(["everywhere", "grill"]);
  expect(skills.get("implement")).toEqual(["typescript-magician", "everywhere"]);
  expect(skills.get("review")).toEqual(["code-review", "everywhere"]);
});

test("with no skills entries a stage session gets no skills", async () => {
  const repo = await tempRepo();
  const inner = fakeAgents({ write: ["a.txt"] });
  const seen: unknown[] = [];
  const agents: StartAgent = async (o) => {
    seen.push(o.skills);
    return inner(o);
  };
  const h = harness(repo, agents);
  h.engine.skillRules = () => [];
  const t = await h.engine.createTask({ title: "Add a", brief: "Make a", owned: ["a.txt"] });
  await h.engine.decide(await h.specCard(t.id), "approve");
  await h.reach(t.id, "done");
  expect(seen.length).toBeGreaterThan(2);
  for (const s of seen) expect(s).toEqual([]);
});

/** A repo with these skills in its .claude/skills. */
async function skilledRepo(...names: string[]) {
  const repo = await tempRepo();
  for (const n of names) await Bun.write(join(repo, ".claude/skills", n, "SKILL.md"), `---\nname: ${n}\n---\n`);
  return repo;
}
/** Agents that record what each role's first session started with. */
function recorded(inner = fakeAgents({ write: ["a.txt"] })) {
  const seen = new Map<string, { skills: unknown; instructions: string }>();
  const agents: StartAgent = async (o) => {
    if (!seen.has(o.role!)) seen.set(o.role!, { skills: o.skills, instructions: o.instructions ?? "" });
    return inner(o);
  };
  return { seen, agents };
}

test("a task's skills reach only its named roles, on top of the config's and with no duplicates", async () => {
  const repo = await skilledRepo("pdf", "house", "code-review");
  const { seen, agents } = recorded();
  const h = harness(repo, agents);
  h.engine.skillRules = () => [{ name: "house" }];
  const t = await h.engine.createTask({
    title: "Add a",
    brief: "x",
    owned: ["a.txt"],
    skills: [{ name: "pdf" }, { name: "house", roles: ["worker"] }, { name: "code-review", roles: ["reviewer"] }],
  });
  await h.engine.decide(await h.specCard(t.id), "approve");
  await h.reach(t.id, "done");
  expect(seen.get("spec")).toEqual({ skills: ["house"], instructions: "You are a spec agent" });
  expect(seen.get("implement")!.skills).toEqual(["house", "pdf"]);
  expect(seen.get("implement")!.instructions).toEndWith("\n\nUse these skills: pdf, house.");
  expect(seen.get("review")).toEqual({
    skills: ["house", "code-review"],
    instructions: "You are a reviewer\n\nUse these skills: code-review.",
  });

  // Another task gets what the config gives and nothing more.
  seen.clear();
  const other = await h.engine.createTask({ title: "Add b", brief: "x", owned: ["a.txt"] });
  expect((await h.store.load(other.id))!).not.toHaveProperty("skills");
  await h.engine.decide(await h.specCard(other.id), "approve");
  await h.reach(other.id, "done");
  expect([...seen.keys()].sort()).toEqual(["implement", "review", "spec"]);
  for (const s of seen.values()) {
    expect(s.skills).toEqual(["house"]);
    expect(s.instructions).not.toContain("Use these skills:");
  }
});

test("a task's skills for the spec and report roles reach the spec agent, research and design", async () => {
  const repo = await skilledRepo("map");
  const instructions: string[] = [];
  const h = stepHarness(
    repo,
    { research: { agent: "claude", checks: [] }, design: { agent: "claude", checks: [] } },
    [],
    undefined,
    undefined,
    undefined,
    instructions,
  );
  await h.engine.createTask({
    title: "Add a",
    brief: "x",
    owned: ["a.txt"],
    skills: [{ name: "map", roles: ["spec", "report"] }],
  });
  await until(() => instructions.some((i) => i.includes("You are a reviewer")));
  const has = (who: string) =>
    instructions.filter((i) => i.includes(who)).map((i) => i.includes("Use these skills: map."));
  expect(has("You are a spec agent")).toEqual([true]);
  expect(has("researching")).toEqual([true]);
  expect(has("designing")).toEqual([true]);
  expect(has("You are a worker")).toEqual([false]);
  expect(has("You are a reviewer")).not.toContain(true);
});

test("on an agent that gets skills as text, one named in any of the four places is in its prompt once", async () => {
  const names = ["from-config", "from-stage", "from-model", "from-task"];
  const repo = await committedSkills(
    Object.fromEntries(names.map((n) => [n, `name: ${n}\ndescription: TEXT-OF-${n}`])),
  );
  const { seen, agents } = recorded();
  // The worker's worktree goes once the task is done, so its prompt is read as the session starts.
  let prompt = "";
  const reading: StartAgent = async (o) => {
    if (o.role === "implement") prompt = await systemPromptOf(o);
    return agents(o);
  };
  const h = harness(repo, reading, 3, undefined, {}, offline, [], {
    implement: { agent: "codex", model: "gpt-5", instructions: "Use these skills: from-stage." },
  });
  h.engine.skillRules = () => [{ name: "from-config", roles: ["worker"] }];
  h.engine.modelRules = () => [{ agent: "codex", model: "gpt-5", skills: ["from-model"] }];
  const t = await h.engine.createTask({
    title: "Add a",
    brief: "x",
    owned: ["a.txt"],
    skills: [{ name: "from-task" }],
  });
  await h.engine.decide(await h.specCard(t.id), "approve");
  await h.reach(t.id, "done");
  expect(seen.get("implement")!.skills).toEqual(["from-config", "from-stage", "from-task", "from-model"]);
  for (const name of names) {
    expect(prompt).toContain(`<skill name="${name}"`);
    expect(prompt.split(`TEXT-OF-${name}`)).toHaveLength(2);
  }
});

/** The system prompt an agent's process gets when a session starts with these options. */
async function systemPromptOf(o: SessionOptions): Promise<string> {
  let said = "";
  const session = await startAgent({
    ...o,
    mcp: [],
    model: undefined,
    command: ["bun", new URL("./fixtures/fake-agent.ts", import.meta.url).pathname],
    env: { ...o.env, FAKE_MODES: "agent,read-only,workspace-write" },
    onEvent: (e) => {
      if (e.kind === "text") said += e.text;
    },
  });
  await session.prompt("params");
  await until(() => said.includes("env"));
  session.close();
  return JSON.parse(said).session.systemPrompt.content[0].text;
}

test("a skill the agent can't load is refused, and no task is created", async () => {
  const repo = await skilledRepo("pdf");
  const h = harness(repo, fakeAgents({ write: ["a.txt"] }), 3, undefined, {}, offline, [], {
    implement: { agent: "codex" },
    reviewers: [{ agent: "codex" }],
    reviewFallback: { agent: "claude" },
  });
  const refused = (name: string, roles?: string[]) =>
    h.engine
      .createTask({
        title: "Add a",
        brief: "x",
        owned: ["a.txt"],
        skills: [{ name: "pdf" }, { name, ...(roles ? { roles } : {}) }],
      })
      .then(
        () => "",
        (e: Error) => e.message,
      );
  // A plugin's skill, whichever agent runs the role, and with no stage for it.
  h.engine.pluginRules = () => [];
  h.engine.pluginExec = async () => ({ ok: true, out: "[]" });
  expect(await refused("tools:lint")).toMatch(
    /"tools:lint" can't be given to the worker: it comes from a plugin.*No task was created.*create the task without it/,
  );
  expect(await refused("tools:lint", ["report"])).toContain("it comes from a plugin");
  const missing = await refused("no-such-skill", ["worker", "reviewer"]);
  expect(missing).toContain("\"no-such-skill\" can't be given to the worker or reviewer: it isn't in");
  expect(missing).toContain(join(repo, ".claude/skills"));
  // Each of these runs on one agent alone: Claude, then Codex.
  expect(await refused("no-such-skill", ["spec"])).toContain("it isn't in");
  expect(await refused("no-such-skill", ["worker"])).toContain("it isn't in");
  expect(await refused("pdf", ["orchestrator"])).toContain('names "orchestrator"');
  expect(await h.store.list()).toEqual([]);
  expect(h.briefs).toEqual([]);
});

test("a plugin's skill reaches the roles its plugin is on for, from the config, a stage, a model and create_task", async () => {
  const repo = await tempRepo();
  const shelf = pluginShelf();
  onTestFinished(shelf.install());
  shelf.add(
    "tools@m",
    Object.fromEntries(["cfg", "stage", "model", "task"].map((n) => [`skills/${n}/SKILL.md`, skillMd(n)])),
  );
  const seen = new Map<string, SessionOptions>();
  const inner = fakeAgents({ write: ["a.txt"] });
  const agents: StartAgent = async (o) => {
    if (!seen.has(o.role!)) seen.set(o.role!, o);
    return inner(o);
  };
  const h = harness(repo, agents, 3, undefined, {}, offline, [], {
    implement: { agent: "claude", model: "haiku", instructions: "Use these skills: tools:stage." },
  });
  h.engine.skillRules = () => [{ name: "tools:cfg", roles: ["worker"] }];
  h.engine.modelRules = () => [{ agent: "claude", model: "haiku", skills: ["tools:model"] }];
  h.engine.pluginRules = () => [{ name: "tools@m", roles: ["worker"] }];
  const t = await h.engine.createTask({
    title: "Add a",
    brief: "x",
    owned: ["a.txt"],
    skills: [{ name: "tools:task" }],
  });
  await h.engine.decide(await h.specCard(t.id), "approve");
  await h.reach(t.id, "done");
  expect(seen.get("implement")).toMatchObject({
    plugins: ["tools@m"],
    skills: ["tools:cfg", "tools:stage", "tools:task", "tools:model"],
  });
  // Roles it isn't on for start with no word of it.
  for (const role of ["spec", "review"]) {
    expect(seen.get(role)!.skills).toEqual([]);
    expect("plugins" in seen.get(role)!).toBe(false);
  }
});

test("create_task refuses a plugin's skill whose plugin is off for a role that gets it, or that its agent can't load", async () => {
  const shelf = pluginShelf();
  onTestFinished(shelf.install());
  shelf.add("tools@m", { "skills/lint/SKILL.md": skillMd("lint") });
  const h = harness(await tempRepo(), fakeAgents({ write: ["a.txt"] }), 3, undefined, {}, offline, [], {
    reviewers: [{ agent: "codex" }],
  });
  h.engine.skillRules = () => [];
  h.engine.pluginRules = () => [{ name: "tools@m", roles: ["worker"] }];
  const refused = (name: string, roles: string[]) =>
    h.engine.createTask({ title: "Add a", brief: "x", owned: ["a.txt"], skills: [{ name, roles }] }).then(
      () => "",
      (e: Error) => e.message,
    );
  expect(await refused("tools:lint", ["worker", "spec"])).toContain(
    'can\'t be given to the spec: it comes from a plugin that\'s off for the spec. This entry in `plugins` in config.json turns it on: {"name":"tools@m","roles":["worker","spec"]}. No task was created.',
  );
  expect(await refused("tools:nope", ["worker"])).toContain("tools@m has no such skill. It has tools:lint");
  h.engine.pluginRules = () => [{ name: "tools@m" }];
  expect(await refused("tools:lint", ["reviewer"])).toContain("Codex can't load Claude Code plugins");
  expect(await h.store.list()).toEqual([]);
});

test("a session doesn't start when the config names a plugin's skill with its plugin off, and says which entry turns it on", async () => {
  const shelf = pluginShelf();
  onTestFinished(shelf.install());
  shelf.add("tools@m", { "skills/lint/SKILL.md": skillMd("lint") });
  const started: string[] = [];
  const inner = fakeAgents({ write: ["a.txt"] });
  const h = harness(await tempRepo(), async (o) => {
    started.push(o.role!);
    return inner(o);
  });
  h.engine.skillRules = () => [{ name: "tools:lint", roles: ["worker"] }];
  h.engine.pluginRules = () => [];
  const t = await h.engine.createTask({ title: "Add a", brief: "x", owned: ["a.txt"] });
  await h.engine.decide(await h.specCard(t.id), "approve");
  await h.reach(t.id, "blocked");
  expect(started).not.toContain("implement");
  expect(h.cards.map((c) => c.summary).join("\n")).toContain(
    'off for the worker. This entry in `plugins` in config.json turns it on: {"name":"tools@m","roles":["worker"]}',
  );
});

test("a task's skills are saved, so a new Orbit's sessions get them, and so does a recreated copy", async () => {
  const repo = await skilledRepo("pdf", "code-review");
  const skills = [{ name: "pdf" }, { name: "code-review", roles: ["reviewer", "worker"] }];
  const old = harness(repo, fakeAgents({ write: ["a.txt"] }));
  await old.engine.createTask({ title: "Add a", brief: "x", owned: ["a.txt"], skills });
  await old.specCard("T1");

  const { seen, agents } = recorded();
  const next = harness(repo, agents);
  next.engine.skillRules = () => [];
  await next.engine.resume();
  await next.engine.decide(await next.specCard("T1"), "approve");
  await next.reach("T1", "done");
  expect(seen.get("implement")!.skills).toEqual(["pdf", "code-review"]);
  expect(seen.get("review")!.skills).toEqual(["code-review"]);

  await next.engine.createTask({ title: "Add b", brief: "x", owned: ["b.txt"], skills });
  const { copy } = await next.engine.recreateTask("T2", "fresh start");
  expect((await next.store.load(copy.id))!.skills).toEqual([
    { name: "pdf", roles: ["worker"] },
    { name: "code-review", roles: ["reviewer", "worker"] },
  ]);
});

/** What each role's session started with, in a task run with every stage on this model. Only haiku has an entry for Claude. */
async function seenOn(model: string) {
  const { seen, agents } = recorded();
  const ref = { agent: "claude" as const, model };
  const h = harness(
    await skilledRepo("pdf", "house", "magic"),
    agents,
    3,
    undefined,
    { ...ref, instructions: "Use these skills: grill." },
    offline,
    [],
    { implement: ref, reviewers: [ref] },
  );
  h.engine.skillRules = () => [{ name: "house" }];
  h.engine.modelRules = () => [
    { agent: "claude", model: "haiku", skills: ["magic", "house"] },
    { agent: "codex", model: "opus", skills: ["other"] },
  ];
  const t = await h.engine.createTask({ title: "Add a", brief: "x", owned: ["a.txt"], skills: [{ name: "pdf" }] });
  await h.engine.decide(await h.specCard(t.id), "approve");
  await h.reach(t.id, "done");
  return seen;
}

test("every stage session on a model with an entry gets its skills on top of the rest", async () => {
  const seen = await seenOn("haiku");
  expect(seen.get("spec")!.skills).toEqual(["house", "grill", "magic"]);
  expect(seen.get("implement")!.skills).toEqual(["house", "pdf", "magic"]);
  expect(seen.get("review")!.skills).toEqual(["house", "magic"]);
  for (const s of seen.values()) {
    expect(s.instructions).toContain(
      "These skills come with your model: magic, house. Use each one when it fits the work.",
    );
    expect(s.instructions).toContain("aren't always needed");
  }
  expect(seen.get("implement")!.instructions).toContain("Use these skills: pdf.");
});

test("a stage session on a model with no entry gets nothing new", async () => {
  const seen = await seenOn("opus");
  expect(seen.get("spec")!.skills).toEqual(["house", "grill"]);
  expect(seen.get("implement")!.skills).toEqual(["house", "pdf"]);
  expect(seen.get("review")).toEqual({ skills: ["house"], instructions: "You are a reviewer" });
  for (const s of seen.values()) expect(s.instructions).not.toContain("come with your model");
});

test("research and design get their model's skills, and an escalated worker gets the new model's and not the old one's", async () => {
  const seen: { who: string; model?: string; skills: unknown }[] = [];
  const inner = fakeAgents({ write: ["a.txt"] });
  const agents: StartAgent = async (o) => {
    seen.push({ who: o.role!, model: o.model, skills: o.skills });
    if (o.role !== "research" && o.role !== "design") return inner(o);
    return {
      async prompt() {
        await callTool(o, "submit_report", { report: "NOTES" });
        o.onEvent({ kind: "done", stopReason: "end_turn" });
      },
      async cancel() {},
      close() {},
    };
  };
  const step = { agent: "claude" as const, model: "haiku", checks: [] };
  // The check never passes, so the first failure escalates.
  const h = harness(await tempRepo(), agents, 3, undefined, { advance: "auto" }, offline, [], {
    research: step,
    design: step,
    implement: { agent: "claude", model: "haiku", escalate: { agent: "claude", model: "opus" } },
    done: { checks: ["test ! -f a.txt"], criteria: [], docsToKeepCurrent: [] },
  });
  h.engine.skillRules = () => [];
  h.engine.modelRules = () => [
    { agent: "claude", model: "haiku", skills: ["small"] },
    { agent: "claude", model: "opus", skills: ["big"] },
  ];
  await h.engine.createTask({ title: "Add a", brief: "x", owned: ["a.txt"] });
  await until(() => seen.some((s) => s.model === "opus"));
  const of = (who: string) => seen.filter((s) => s.who === who).map((s) => [s.model, s.skills]);
  expect(of("research")).toEqual([["haiku", ["small"]]]);
  expect(of("design")).toEqual([["haiku", ["small"]]]);
  expect(of("implement")).toEqual([
    ["haiku", ["small"]],
    ["opus", ["big"]],
  ]);
});

test("the modelSkills entries are read from the config each time a session starts", async () => {
  const repo = await tempRepo();
  const { seen, agents } = recorded();
  const ref = { agent: "claude" as const, model: "a-model-only-this-test-names" };
  const h = harness(repo, agents, 3, undefined, ref, offline, [], { implement: ref });
  h.engine.skillRules = () => [];
  const write = (skills: string[]) =>
    Bun.write(join(repo, ".orbit/config.json"), JSON.stringify({ modelSkills: [{ ...ref, skills }] }));
  await write(["one"]);
  await h.engine.createTask({ title: "Add a", brief: "x", owned: ["a.txt"] });
  const card = await h.specCard("T1");
  await write(["two"]);
  await h.engine.decide(card, "approve");
  await until(() => seen.has("implement"));
  expect(seen.get("spec")!.skills).toEqual(["one"]);
  expect(seen.get("implement")!.skills).toEqual(["two"]);
});

test("a model's skills reach only the sessions on that model, on an agent that gets them as text too", async () => {
  const { seen, agents } = recorded();
  const h = harness(await tempRepo(), agents, 3, undefined, { advance: "auto" }, offline, [], {
    implement: { agent: "codex", model: "gpt-5" },
    reviewers: [{ agent: "codex", model: "gpt-6" }],
  });
  h.engine.skillRules = () => [];
  h.engine.modelRules = () => [{ agent: "codex", model: "gpt-5", skills: ["pdf"] }];
  await h.engine.createTask({ title: "Add a", brief: "x", owned: ["a.txt"] });
  await until(() => seen.has("review"));
  expect(seen.get("implement")!.skills).toEqual(["pdf"]);
  expect(seen.get("review")!.skills).toEqual([]);
});

/** A repo with these skills committed, so a worker's worktree has them. Each is a folder and its SKILL.md's frontmatter. */
async function committedSkills(skills: Record<string, string>) {
  const repo = await tempRepo();
  for (const [folder, front] of Object.entries(skills))
    await Bun.write(join(repo, ".claude/skills", folder, "SKILL.md"), `---\n${front}\n---\nBody\n`);
  // Forced, since your own global gitignore may leave .claude out.
  await $`git add -f . && git commit -qm skills`.cwd(repo);
  return repo;
}
/** Agents whose worker opens these skills, a list for each of its turns, and whose reviewer's prompts are kept. */
function skillAgents(
  turns: string[][],
  prompts: string[],
  verdict: (n: number) => "approve" | "changes" = () => "approve",
  write: (model?: string) => string[] = () => ["a.txt"],
): StartAgent {
  return async (o) => {
    const session = await fakeAgents({ write: write(o.model) })(o);
    return {
      ...session,
      async prompt(text: string) {
        if (o.role === "implement")
          for (const skill of turns.shift() ?? [])
            o.onEvent({ kind: "tool", id: skill, title: "", status: "completed", skill });
        if (o.role !== "review") return session.prompt(text);
        prompts.push(text);
        await callTool(o, "submit_verdict", verdictArgs(verdict(prompts.length)));
        o.onEvent({ kind: "done", stopReason: "end_turn" });
      },
    };
  };
}
const haiku = { agent: "claude" as const, model: "haiku" };
const oneReviewer = { reviewers: [{ agent: "claude" as const }] };
const SKILLS_HEADING = "\n\n## Skills that came with the worker's model\n";
/** The section on the worker's skills, which ends where the next heading starts. */
const skillsSection = (prompt: string) => {
  const at = prompt.indexOf(SKILLS_HEADING);
  return at < 0 ? undefined : prompt.slice(at, prompt.indexOf("\n\n## ", at + 5));
};

test("reviewers are told which of the worker's model skills it opened, and a re-review shows the ones opened since", async () => {
  const repo = await committedSkills({
    "t280-one": "name: t280-one\ndescription: >-\n  Folds\n  lines",
    // Not valid YAML, but agents take it.
    "t280-two": "name: t280-two\ndescription: Use when: writing",
    // Opened by the name in its SKILL.md, and listed by its folder.
    "t280-three": "name: t280-alias\ndescription: Third",
  });
  const prompts: string[] = [];
  // Noted during the first review: the second one approves, and a finished task loses its worktree.
  let worktree = "";
  const verdict = (n: number) => {
    if (n > 1) return "approve";
    worktree = h.tasks.get("T1")!.worktree!;
    return "changes";
  };
  const h = harness(
    repo,
    skillAgents([["t280-one"], ["t280-alias"]], prompts, verdict),
    3,
    undefined,
    { advance: "auto" },
    offline,
    [],
    { implement: haiku, ...oneReviewer },
  );
  h.engine.skillRules = () => [{ name: "from-the-skills-list" }];
  h.engine.modelRules = () => [{ ...haiku, skills: ["t280-one", "t280-two", "t280-three", "t280-gone"] }];
  await h.engine.createTask({ title: "Add a", brief: "x", owned: ["a.txt"] });
  await until(() => prompts.length === 2);
  const file = (name: string) => join(worktree, ".claude/skills", name, "SKILL.md");
  const list = (three: string) => `
- \`t280-one\`: opened
  Description: Folds lines
  File: ${file("t280-one")}
- \`t280-two\`: not opened
  Description: Use when: writing
  File: ${file("t280-two")}
- \`t280-three\`: ${three}
  Description: Third
  File: ${file("t280-three")}
- \`t280-gone\`: not opened

`;
  expect(skillsSection(prompts[0]!)).toContain(list("not opened"));
  expect(skillsSection(prompts[1]!)).toContain(list("opened"));
  expect(prompts[1]).toStartWith("The worker changed the branch since your last verdict.");
  expect(prompts[0]!.indexOf(SKILLS_HEADING)).toBeLessThan(prompts[0]!.indexOf("## Diff"));
  expect(prompts[1]!.indexOf(SKILLS_HEADING)).toBeLessThan(
    prompts[1]!.indexOf("## What changed since your last review"),
  );
  for (const p of prompts) {
    expect(p).not.toContain("from-the-skills-list");
    for (const rule of [
      "skipping one isn't a fault by itself",
      "read its `SKILL.md` and judge the change against it",
      "You don't need the skill itself",
      "only when skipping it left a real problem in this change",
      "with file:line",
      "It isn't proof that the worker ignored it",
    ])
      expect(skillsSection(p)).toContain(rule);
  }
});

test("reviewers hear that a worker's model skills were in its prompt, and never that it didn't open them", async () => {
  const repo = await committedSkills({ "t461-one": "name: t461-one\ndescription: First" });
  const prompts: string[] = [];
  const codex = { agent: "codex" as const, model: "gpt-5" };
  const verdict = (n: number) => (n > 1 ? "approve" : "changes");
  const h = harness(repo, skillAgents([], prompts, verdict), 3, undefined, { advance: "auto" }, offline, [], {
    implement: codex,
    ...oneReviewer,
  });
  h.engine.skillRules = () => [];
  h.engine.modelRules = () => [{ ...codex, skills: ["t461-one"] }];
  await h.engine.createTask({ title: "Add a", brief: "x", owned: ["a.txt"] });
  await until(() => prompts.length === 2);
  for (const prompt of prompts) {
    const section = skillsSection(prompt)!;
    expect(section).toContain("- `t461-one`: in the worker's prompt\n  Description: First\n  File: ");
    expect(section).toContain("read its `SKILL.md` and judge the change against it");
    expect(section).not.toMatch(/not opened|skip/i);
  }
});

test("with no skills from models, both review prompts are the same as without the section", async () => {
  const run = async (model: string, extra: { skills?: { name: string }[] } = {}) => {
    const prompts: string[] = [];
    const h = harness(
      await committedSkills({ "t280-one": "name: t280-one" }),
      skillAgents([["t280-one"]], prompts, (n) => (n === 1 ? "changes" : "approve")),
      3,
      undefined,
      { advance: "auto" },
      offline,
      [],
      { implement: { agent: "claude", model }, ...oneReviewer },
    );
    h.engine.skillRules = () => [{ name: "t280-one", roles: ["worker"] }];
    h.engine.modelRules = () => [{ ...haiku, skills: ["t280-one"] }];
    await h.engine.createTask({ title: "Add a", brief: "x", owned: ["a.txt"], ...extra });
    await until(() => prompts.length === 2);
    return prompts;
  };
  const given = await run("haiku");
  // On this model the same skill comes from the skills list and the task, and the worker opens it.
  const plain = await run("opus", { skills: [{ name: "t280-one" }] });
  for (const [i, p] of plain.entries()) {
    expect(p).not.toContain("t280-one");
    expect(p).toBe(given[i]!.replace(skillsSection(given[i]!)!, ""));
  }
});

test.each([
  ["with its own skills lists those", ["t280-big", "t280-small"], ["`t280-big`: not opened", "`t280-small`: opened"]],
  ["with none has no section", [], undefined],
])("after an escalation, a model %s", async (_, big, listed) => {
  const prompts: string[] = [];
  // Only the escalated model writes the file the check needs. The check passes on the base commit, so it isn't excused.
  const agents = skillAgents([["t280-small"]], prompts, undefined, (model) =>
    model === "opus" ? ["a.txt", "b.txt"] : ["a.txt"],
  );
  const h = harness(await tempRepo(), agents, 3, undefined, { advance: "auto" }, offline, [], {
    implement: { ...haiku, escalate: { agent: "claude", model: "opus" } },
    ...oneReviewer,
    done: { checks: ["test ! -f a.txt || test -f b.txt"], criteria: [], docsToKeepCurrent: [] },
  });
  h.engine.skillRules = () => [];
  h.engine.modelRules = () => [
    { ...haiku, skills: ["t280-old", "t280-small"] },
    { agent: "claude", model: "opus", skills: big },
  ];
  await h.engine.createTask({ title: "Add a", brief: "x", owned: ["a.txt", "b.txt"] });
  await until(() => prompts.length === 1);
  const lines = skillsSection(prompts[0]!)
    ?.split("\n")
    .filter((l) => l.startsWith("- `"))
    .map((l) => l.slice(2));
  expect(lines).toEqual(listed);
});

test("the skills a worker opened are still known after a full restart", async () => {
  const repo = await tempRepo();
  const prompts: string[] = [];
  const working = skillAgents([["t280-one"]], prompts);
  // The reviewer fails until the restart, so the review runs again after it.
  const failing: StartAgent = async (o) =>
    o.role === "review"
      ? {
          async prompt() {
            throw new Error("no reviewer");
          },
          async cancel() {},
          close() {},
        }
      : working(o);
  const on = (agents: StartAgent) => {
    const h = harness(repo, agents, 3, undefined, { advance: "auto" }, offline, [], {
      implement: haiku,
      ...oneReviewer,
    });
    h.engine.skillRules = () => [];
    h.engine.modelRules = () => [{ ...haiku, skills: ["t280-one", "t280-two"] }];
    return h;
  };
  const h = on(failing);
  await h.engine.createTask({ title: "Add a", brief: "x", owned: ["a.txt"] });
  await h.reach("T1", "blocked");
  const next = on(working);
  await next.engine.resume();
  await next.engine.decide(next.cards.findLast((c) => c.taskId === "T1")!.id, "approve");
  await until(() => prompts.length === 1);
  expect(skillsSection(prompts[0]!)).toContain("- `t280-one`: opened\n- `t280-two`: not opened");
});
