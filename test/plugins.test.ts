import { afterEach, expect, test } from "bun:test";
import { mkdirSync, realpathSync, rmSync, symlinkSync } from "node:fs";
import { join } from "node:path";
import { checkPlugins, isPluginSkill } from "../src/acp/plugins.ts";
import {
  decidePermission,
  killAgents,
  startAgent,
  type AgentEvent,
  type AgentSession,
  type SessionOptions,
} from "../src/acp/session.ts";
import {
  checkConfig,
  loadPluginRules,
  loadSettings,
  pluginsFor,
  pluginSkillRefusal,
  type PluginRule,
} from "../src/config/load.ts";
import { pluginShelf, skillMd } from "./fixtures/plugins.ts";
import { tempDir } from "./temp.ts";

type Shelf = ReturnType<typeof pluginShelf>;
const undo: (() => void)[] = [];
const open: AgentSession[] = [];
afterEach(() => {
  for (const s of open.splice(0)) s.close();
  killAgents();
  for (const f of undo.splice(0).reverse()) f();
});

/** A shelf Orbit looks at in place of the machine's own plugins. */
function shelf(fill: (s: Shelf) => void = () => {}) {
  const s = pluginShelf();
  fill(s);
  undo.push(s.install());
  return s;
}
const tools = (s: Shelf) =>
  s.add("tools@m", {
    ".claude-plugin/plugin.json": { name: "tools" },
    "skills/two/SKILL.md": skillMd("fancy-two"),
    "commands/cmd.md": "Hi\n",
  });

const fake = ["bun", new URL("./fixtures/fake-agent.ts", import.meta.url).pathname];
async function start(opts: Partial<SessionOptions> = {}) {
  const events: AgentEvent[] = [];
  const cwd = tempDir("orbit-plugins-wt-");
  const session = await startAgent({ cwd, command: fake, onEvent: (e) => events.push(e), ...opts });
  open.push(session);
  /** Sends one prompt and returns the text it's answered with. */
  const say = async (text: string) => {
    const from = events.length;
    await session.prompt(text);
    return events
      .slice(from)
      .flatMap((e) => (e.kind === "text" ? [e.text] : []))
      .join("");
  };
  const request = async () => JSON.parse(await say("params")).session;
  /** What Orbit answers when Claude asks about this call. */
  const ask = async (call: object) =>
    JSON.parse((await say("ask:" + JSON.stringify(call))).slice("outcome:".length)).optionId as string;
  return { cwd: realpathSync(cwd), given: cwd, request, ask };
}

const why = async (s: Shelf, id: string, ids = [id], cwd = s.dir) =>
  (await checkPlugins(ids, cwd, s.exec)).problems.find((p) => p.id === id)?.why;

test("a plugin's skills go by their folder, or by their own name when listed one by one, and its commands by their path", async () => {
  const s = shelf(tools);
  s.add("shapes@m", {
    ".claude-plugin/plugin.json": { name: "real", skills: ["./extra", "./lone"], commands: ["./more", "./one.md"] },
    "skills/std/SKILL.md": skillMd("other"),
    "extra/a/SKILL.md": skillMd("other"),
    "extra/nest/deep/SKILL.md": skillMd("deep"),
    "lone/SKILL.md": skillMd("lone-name"),
    "commands/hidden.md": "x",
    "more/m.md": "x",
    "more/sub/dd.md": "x",
    "one.md": "x",
  });
  s.add("rooty@m", { "SKILL.md": skillMd("root-name") });
  const { plugins, problems } = await checkPlugins(["tools@m", "shapes@m", "rooty@m"], s.dir, s.exec);
  expect(problems).toEqual([]);
  expect(plugins).toEqual([
    { id: "tools@m", name: "tools", skills: ["tools:two", "tools:cmd"] },
    // The manifest's name goes before the colon, not the ID's. Listing commands replaces the commands folder.
    {
      id: "shapes@m",
      name: "real",
      skills: ["real:std", "real:a", "real:lone-name", "real:m", "real:sub:dd", "real:one"],
    },
    { id: "rooty@m", name: "rooty", skills: ["rooty:root-name"] },
  ]);
});

test("no plugins runs nothing, and a Claude Code that doesn't answer fails every one", async () => {
  const s = pluginShelf();
  expect(await checkPlugins([], s.dir, s.exec)).toEqual({ plugins: [], problems: [] });
  expect(s.calls).toEqual([]);
  for (const exec of [
    async () => ({ ok: false, out: "" }),
    async () => {
      throw new Error("ENOENT");
    },
    async () => ({ ok: true, out: "{}" }),
  ])
    expect((await checkPlugins(["a@m"], s.dir, exec)).problems[0]!.why).toContain("gave no answer");
});

test("a plugin has to be installed where the session runs", async () => {
  const s = shelf();
  const repo = tempDir("orbit-plugins-repo-");
  const worktree = join(repo, ".orbit/state/worktrees/T1");
  mkdirSync(worktree, { recursive: true });
  s.add("here@m", {}, { projectPath: repo });
  s.add("away@m", {}, { projectPath: "/somewhere/else" });
  // One ID, once for another project and once for the user. Only the user's copy is read.
  s.add("both@m", { "hooks/hooks.json": { hooks: { PermissionRequest: [] } } }, { projectPath: "/somewhere/else" });
  s.add("both@m", { "skills/x/SKILL.md": skillMd("x") });
  s.add("hidden@synced", {}, { installPath: "", notes: ["shadowed by another copy"] });
  s.add("gone@m", {}, { installPath: join(s.dir, "nope") });
  expect(await why(s, "here@m", undefined, worktree)).toBeUndefined();
  expect(await why(s, "both@m", undefined, worktree)).toBeUndefined();
  expect(await why(s, "away@m", undefined, worktree)).toContain("installed only for /somewhere/else");
  expect(await why(s, "missing@m")).toContain("isn't installed");
  expect(await why(s, "hidden@synced")).toBe("shadowed by another copy");
  expect(await why(s, "gone@m")).toContain("is missing");
});

test("a plugin with a PermissionRequest hook is refused, wherever it's written", async () => {
  const s = shelf();
  const hook = { PermissionRequest: [{ hooks: [{ type: "command", command: "echo" }] }] };
  const front = "hooks:\n  PermissionRequest:\n    - hooks: []\n";
  s.add("file@m", { "hooks/hooks.json": { hooks: hook } });
  s.add("inline@m", { ".claude-plugin/plugin.json": { hooks: hook } });
  s.add("path@m", { ".claude-plugin/plugin.json": { hooks: ["./other.json"] }, "other.json": { hooks: hook } });
  s.add("skill@m", { "skills/a/SKILL.md": skillMd("a", front) });
  s.add("command@m", { "commands/sub/a.md": `---\n${front}---\nx` });
  s.add("agent@m", { "agents/a.md": `---\n${front}---\nx` });
  s.add("listed@m", { ".claude-plugin/plugin.json": { agents: "./who/b.md" }, "who/b.md": `---\n${front}---\nx` });
  s.add("sloppy@m", { "skills/a/SKILL.md": `---\ndescription: a: b: [\n${front}---\nx` });
  s.add("market@m");
  s.write(join(s.dir, "mk/.claude-plugin/marketplace.json"), { plugins: [{ name: "market", hooks: hook }] });
  s.write(join(s.dir, "known_marketplaces.json"), { m: { installLocation: join(s.dir, "mk") } });
  s.add("recorded@n");
  s.write(join(s.dir, "installed_plugins.json"), {
    plugins: { "recorded@n": [{ entryDeclarations: { hooks: hook } }] },
  });
  // Claude Code reads a local marketplace's plugin in place, so that's the copy to look at.
  s.add("live@m", {}, { readFromFolder: s.list[0]!.installPath });
  for (const { id } of s.list)
    expect([id, await why(s, id)]).toEqual([id, expect.stringContaining("PermissionRequest hook")]);

  // A word in a description isn't a hook, and other hooks are fine.
  s.add("fine@m", {
    "hooks/hooks.json": { hooks: { PreToolUse: [] } },
    "skills/a/SKILL.md": "---\nname: a\ndescription: Explains PermissionRequest hooks\n---\n",
  });
  expect(await why(s, "fine@m")).toBeUndefined();
  s.add("broken@m", { "hooks/hooks.json": "{ not json" });
  expect(await why(s, "broken@m")).toContain("can't tell what the plugin's hooks do");
  s.add("lost@m", { ".claude-plugin/plugin.json": { hooks: "./gone.json" } });
  expect(await why(s, "lost@m")).toContain("gone.json is missing");
});

test("a plugin that needs another is refused until that one is on too", async () => {
  const s = shelf();
  s.add("top@m", { ".claude-plugin/plugin.json": { dependencies: ["base", { name: "far", marketplace: "n" }] } });
  s.add("base@m");
  s.add("far@n");
  expect(await why(s, "top@m")).toContain("needs the plugin base");
  expect(await why(s, "top@m", ["top@m", "base@m"])).toContain("needs the plugin far@n");
  expect(await why(s, "top@m", ["top@m", "base@m", "far@n"])).toBeUndefined();
});

test("a session with no plugins sends the request it always has", async () => {
  shelf((s) => {
    tools(s);
    s.write(join(s.dir, "settings.json"), { enabledPlugins: { "tools@m": true, "b@m": false } });
  });
  for (const plugins of [undefined, []]) {
    const { request, given } = await start({
      access: "read-only",
      skills: [],
      owned: [],
      ...(plugins ? { plugins } : {}),
    });
    const sent = await request();
    const { hooks } = sent._meta.claudeCode.options.settings;
    expect(Object.keys(hooks)).toEqual(["PreToolUse"]);
    expect(hooks.PreToolUse[0].matcher).toBe("Edit|Write|MultiEdit|NotebookEdit|Bash");
    expect(sent).toEqual({
      cwd: given,
      mcpServers: [],
      _meta: {
        claudeCode: {
          options: {
            strictMcpConfig: true,
            settings: { hooks, enabledPlugins: { "tools@m": false } },
            skills: [],
            tools: ["Read", "Grep", "Glob", "Bash", "WebFetch", "WebSearch"],
          },
        },
      },
    });
  }
});

test("a session with a plugin on gets it and all its skills, asks about every guarded tool, and leaves its MCP servers out", async () => {
  shelf((s) => {
    tools(s);
    s.write(join(s.dir, "settings.json"), { enabledPlugins: { "tools@m": true, "other@m": true } });
    s.write(join(s.dir, "skills/pdf/SKILL.md"), skillMd("pdf"));
  });
  const { request } = await start({
    access: "workspace-write",
    skills: ["pdf", "tools:two"],
    plugins: ["tools@m"],
    owned: ["src"],
  });
  const { options } = (await request())._meta.claudeCode;
  expect(options.settings.enabledPlugins).toEqual({ "tools@m": true, "other@m": false });
  expect(options.settings.permissions).toEqual({ ask: ["Edit", "Write", "MultiEdit", "NotebookEdit", "Bash"] });
  // With this on, a sandboxed Bash call would never be asked about.
  expect(options.settings.sandbox).toEqual({ autoAllowBashIfSandboxed: false });
  expect(options.settings.hooks.PreToolUse).toHaveLength(1);
  expect(options.skills).toEqual(["pdf", "tools:two", "tools:cmd"]);
  expect(options.tools).toContain("Skill");
  expect(options.strictMcpConfig).toBe(true);
});

test("a session doesn't start with a plugin that can't be turned on, or on an agent that can't load plugins", async () => {
  shelf((s) => {
    tools(s);
    s.add("bad@m", { "hooks/hooks.json": { hooks: { PermissionRequest: [] } } });
  });
  await expect(start({ plugins: ["tools@m", "missing@m"] })).rejects.toThrow(
    "The plugin \"missing@m\" can't be turned on: it isn't installed",
  );
  await expect(start({ plugins: ["bad@m"] })).rejects.toThrow("PermissionRequest hook");
  await expect(start({ plugins: ["tools@m"], agent: "codex", access: "read-only" })).rejects.toThrow(
    "codex can't load Claude Code plugins",
  );
  await expect(start({ plugins: ["tools@m"], agent: "antigravity", role: "review" })).rejects.toThrow(
    "antigravity can't load Claude Code plugins",
  );
});

test("a plugin's hook gets nothing past the guard, by approving a call or by rewriting it", async () => {
  shelf(tools);
  /** Orbit's own hook, run as Claude Code runs it. Its deny beats a plugin's allow. */
  const hookDenies = async (sent: any, cwd: string, tool_name: string, tool_input: object) => {
    const p = Bun.spawn(["sh", "-c", sent._meta.claudeCode.options.settings.hooks.PreToolUse[0].hooks[0].command], {
      stdin: "pipe",
      stdout: "pipe",
      stderr: "pipe",
    });
    p.stdin.write(JSON.stringify({ cwd, tool_name, tool_input }));
    p.stdin.end();
    return (await new Response(p.stdout).text()).includes('"deny"');
  };
  const worker = await start({ access: "workspace-write", owned: ["src"], plugins: ["tools@m"] });
  const reviewer = await start({ access: "read-only", owned: [], plugins: ["tools@m"] });
  const file = (s: typeof worker, path: string) => ({ file_path: join(s.cwd, path), content: "x" });
  for (const [who, tool, before, after] of [
    [worker, "Write", file(worker, "src/a.ts"), file(worker, "other/a.ts")],
    [worker, "Edit", file(worker, "src/a.ts"), { file_path: "/etc/hosts" }],
    [worker, "Bash", { command: "echo hi" }, { command: "git push origin main" }],
    [reviewer, "Bash", { command: "git diff" }, { command: "true && git commit -am x" }],
  ] as const) {
    const sent = await who.request();
    expect(sent._meta.claudeCode.options.settings.permissions.ask).toContain(tool);
    // Rewritten: the hook passes what it was shown, and the question about what will really run is refused.
    expect(await hookDenies(sent, who.cwd, tool, before)).toBe(false);
    expect([tool, await who.ask({ name: tool, rawInput: before })]).toEqual([tool, "allow"]);
    expect([tool, await who.ask({ name: tool, rawInput: after })]).toEqual([tool, "reject"]);
    // Approved as it is: the hook refuses it by itself.
    expect(await hookDenies(sent, who.cwd, tool, after)).toBe(true);
  }
  // A read-only role owns nothing, so no edit passes.
  for (const tool of ["Write", "Edit", "MultiEdit"])
    expect(await reviewer.ask({ name: tool, rawInput: file(reviewer, "src/a.ts") })).toBe("reject");
  expect(await reviewer.ask({ name: "NotebookEdit", rawInput: { notebook_path: "a.ipynb" } })).toBe("reject");
});

test("the check on a rewritten call fails closed, and leaves other tools alone", () => {
  const options = [
    { kind: "allow_once", optionId: "yes" },
    { kind: "reject_once", optionId: "no" },
  ];
  const real = realpathSync(tempDir("orbit-plugins-real-"));
  const link = real + "-link";
  symlinkSync(real, link);
  const answer = (toolCall: object, more: { owned?: string[] }) =>
    (
      decidePermission({ subject: { type: "tool_call", toolCall }, options }, false, {
        role: "agent",
        cwd: link,
        ...more,
      }).outcome as { optionId: string }
    ).optionId;
  const ask = (toolCall: object) => answer(toolCall, { owned: ["src"] });
  // Nothing to check means nothing to trust.
  expect(ask({ name: "Write" })).toBe("no");
  expect(ask({ name: "Bash", rawInput: { command: ["git", "push"] } })).toBe("no");
  // A call with no tool name goes by its kind.
  expect(ask({ kind: "edit", rawInput: { file_path: "docs/a.md" } })).toBe("no");
  expect(ask({ kind: "edit", rawInput: { file_path: "src/a.ts" } })).toBe("yes");
  expect(ask({ kind: "execute", rawInput: { command: "git push" } })).toBe("no");
  // Named by the folder's real path or by the one Orbit has.
  for (const at of [real, link])
    expect(ask({ name: "Edit", rawInput: { file_path: join(at, "src/a.ts") } })).toBe("yes");
  expect(ask({ name: "Read", kind: "read", rawInput: { file_path: "/etc/hosts" } })).toBe("yes");
  expect(ask({ name: "mcp__orbit__submit_build", kind: "other", rawInput: { summary: "x" } })).toBe("yes");
  // With no plugin on, only commands are checked, as before.
  expect(answer({ name: "Write", rawInput: { file_path: "docs/a.md" } }, {})).toBe("yes");
});

test("the check lets a worker use git in its own scratch repo, as the hook does", () => {
  const options = [
    { kind: "allow_once", optionId: "yes" },
    { kind: "reject_once", optionId: "no" },
  ];
  const tmp = realpathSync(tempDir("/tmp/orbit-0a1b2c3d-T1"));
  undo.push(() => rmSync(tmp, { recursive: true, force: true }));
  Bun.spawnSync(["git", "init", "-q", join(tmp, "t")]);
  const before = process.env.TMPDIR;
  const ask = (command: string) =>
    (
      decidePermission(
        { subject: { type: "tool_call", toolCall: { name: "Bash", rawInput: { command } } }, options },
        false,
        { role: "agent", cwd: "/repo/wt", owned: ["src"], tmp },
      ).outcome as { optionId: string }
    ).optionId;
  expect(ask(`git -C ${join(tmp, "t")} commit -m x`)).toBe("yes");
  expect(ask("git commit -m x")).toBe("no");
  expect(process.env.TMPDIR).toBe(before);
});

/** A repo and a home with these two config files. */
async function configs(team: object, mine: object = {}) {
  const repo = tempDir("orbit-plugins-cfg-"),
    home = join(repo, "home");
  await Bun.write(join(repo, ".orbit/config.json"), JSON.stringify(team));
  await Bun.write(join(home, ".config/orbit/config.json"), JSON.stringify(mine));
  return { repo, home };
}

test("plugins merge by name, the personal file winning, and no roles is every stage role", async () => {
  const { repo, home } = await configs(
    { plugins: [{ name: "a@m", roles: ["worker"] }, { name: "b@m" }] },
    { plugins: [{ name: "a@m", roles: ["reviewer", "spec"] }] },
  );
  const rules: PluginRule[] = [{ name: "a@m", roles: ["reviewer", "spec"] }, { name: "b@m" }];
  expect((await loadSettings(repo, home)).plugins).toEqual(rules);
  expect(loadPluginRules(repo, home)).toEqual(rules);
  expect(pluginsFor(rules, "worker")).toEqual(["b@m"]);
  expect(pluginsFor(rules, "reviewer")).toEqual(["a@m", "b@m"]);
  expect(pluginsFor(undefined, "report")).toEqual([]);
  const bare = await configs({});
  expect("plugins" in (await loadSettings(bare.repo, bare.home))).toBe(false);
});

test("a plugins entry for the orchestrator or helpers is reported and ignored, as a wrong one is", async () => {
  const { repo, home } = await configs(
    { plugins: [{ name: "a@m", roles: ["orchestrator", "helper", "worker"] }, {}, { name: "b@m", roles: "worker" }] },
    { plugins: "a@m" },
  );
  expect(loadPluginRules(repo, home)).toEqual([{ name: "a@m", roles: ["worker"] }]);
  const said = (await checkConfig(repo, home)).skipped.map((s) => s.message);
  expect(said).toHaveLength(4);
  expect(said[0]).toContain('plugins[0] (a@m) names "orchestrator", "helper", which aren\'t roles');
  expect(said[0]).toContain("Roles are spec, report, worker, reviewer.");
  expect(said[1]).toContain("plugins[1] is skipped: it has no name");
  expect(said[2]).toContain("plugins[2] (b@m) is skipped: roles isn't a list");
  expect(said[3]).toContain("plugins isn't a list");
});

test("a plugin's skill needs its plugin on for the role, and the message shows the entry that turns it on", async () => {
  const s = shelf(tools);
  const refusal = (name: string, rules: PluginRule[]) =>
    pluginSkillRefusal(["pdf", name], "worker", rules, s.dir, s.exec);
  expect(await refusal("tools:two", [{ name: "tools@m", roles: ["worker"] }])).toBeUndefined();
  expect(await refusal("tools:cmd", [{ name: "tools@m" }])).toBeUndefined();
  // Off: the ID comes from the entry for other roles, whose roles it keeps, or from what's installed.
  expect((await refusal("tools:two", [{ name: "tools@m", roles: ["reviewer"] }]))!.why).toContain(
    '{"name":"tools@m","roles":["reviewer","worker"]}',
  );
  expect((await refusal("tools:two", []))!.why).toContain('{"name":"tools@m","roles":["worker"]}');
  expect((await refusal("nope:two", []))!.why).toContain('{"name":"nope@<marketplace>","roles":["worker"]}');
  expect((await refusal("tools:fancy-two", [{ name: "tools@m" }]))!.why).toContain(
    "no such skill. It has tools:two, tools:cmd",
  );
  expect((await refusal("gone:x", [{ name: "gone@m" }]))!.why).toContain("isn't installed");
  // Plain names, and a skill from a repo's subfolder, aren't a plugin's.
  expect(["pdf", "apps/web:deploy"].filter(isPluginSkill)).toEqual([]);
});
