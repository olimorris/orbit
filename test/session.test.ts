import { afterEach, expect, onTestFinished, test } from "bun:test";
import { mkdirSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Engine } from "../src/tasks/engine.ts";
import { TaskStore } from "../src/tasks/store.ts";
import { defaultWorkflow } from "../src/config/workflow.ts";
import { serveMcp } from "../src/mcp/server.ts";
import { AGENTS } from "../src/agents/registry.ts";
import { UsageLimitError } from "../src/acp/limits.ts";
import { hookFolder } from "../src/agents/antigravity.ts";
import { codexGuard } from "../src/agents/codex.ts";
import type { Guard } from "../src/agents/guard.ts";
import {
  decidePermission,
  GuardError,
  headlessEnv,
  isChecksCall,
  keepsAgentMcp,
  killAgents,
  probeAgent,
  skillFolders,
  skillProblem,
  startAgent,
  toolCallWaitMs,
  type AgentEvent,
  ORBIT_SERVER_TIMEOUT_MS,
  type AgentSession,
  type SessionOptions,
} from "../src/acp/session.ts";
import { flushLog, initLog, stopLog } from "../src/log.ts";
import { withStages } from "./fixtures/lifecycle.ts";
import { pollUntil } from "./poll.ts";
import { tempDir } from "./temp.ts";

const fake = ["bun", new URL("./fixtures/fake-agent.ts", import.meta.url).pathname];
const open: AgentSession[] = [];
afterEach(() => {
  for (const s of open.splice(0)) s.close();
  killAgents();
});

async function start(opts: Partial<SessionOptions> = {}) {
  const events: AgentEvent[] = [];
  const cwd = tempDir("orbit-session-");
  const session = await startAgent({ cwd, command: fake, onEvent: (e) => events.push(e), ...opts });
  open.push(session);
  const text = () => events.flatMap((e) => (e.kind === "text" ? [e.text] : [])).join("");
  // Polls every 25ms for up to 10 seconds. The assertions after it say what was missing.
  const until = async (f: () => boolean) => {
    const end = Date.now() + 10_000;
    while (!f() && Date.now() < end) await Bun.sleep(25);
  };
  return { session, events, text, until };
}

test("headless agents don't get the terminal's identity", () => {
  const env = headlessEnv({ PATH: "/bin", REX_BLOCK: "b", REX_SESSION: "s", TMUX: "t", HOME: "/h" });
  expect(env).toEqual({ PATH: "/bin", HOME: "/h" });
});

test("a tool call's ACP kind and locations ride on the tool event, only when the update has them", async () => {
  // Wrap the fake agent so its Read update says it is an edit with two locations, one with a line and an empty one on the next update.
  const dir = tempDir("orbit-wrap-");
  const wrapper = join(dir, "wrap.ts");
  const agent = JSON.stringify(fake[1]);
  await Bun.write(
    wrapper,
    `const w = process.stdout.write.bind(process.stdout);
process.stdout.write = ((c: any, ...r: any[]) => w(typeof c === "string" ? c.replace('"kind":"read"', '"kind":"edit","locations":[{"path":"/w/src/a.ts","line":7},{"path":"/w/src/b.ts"}]').replace('"toolCallId":"t2"', '"toolCallId":"t2","locations":[]') : c, ...r)) as any;
await import(${agent});
`,
  );
  const { session, events, until } = await start({ command: ["bun", wrapper] });
  await session.prompt("ok");
  await until(() => events.some((e) => e.kind === "done"));
  expect(events).toContainEqual({
    kind: "tool",
    id: "t1",
    title: "Read a.ts",
    status: "pending",
    detail: undefined,
    toolKind: "edit",
    locations: [{ path: "/w/src/a.ts", line: 7 }, { path: "/w/src/b.ts" }],
  });
  // The later update has neither, so it carries neither. Empty locations are left off.
  const later = events.filter((e) => e.kind === "tool" && e.id === "t1" && e.status === "completed");
  expect(later).toEqual([{ kind: "tool", id: "t1", title: "", status: "completed", detail: undefined }]);
  const empty = events.find((e) => e.kind === "tool" && e.id === "t2") as Extract<AgentEvent, { kind: "tool" }>;
  expect(empty.locations).toBeUndefined();
});

test("a tool call's rawInput rides on the tool event as input, only when the update has it", async () => {
  const dir = tempDir("orbit-wrap-");
  const wrapper = join(dir, "wrap.ts");
  const agent = JSON.stringify(fake[1]);
  await Bun.write(
    wrapper,
    `const w = process.stdout.write.bind(process.stdout);
process.stdout.write = ((c: any, ...r: any[]) => w(typeof c === "string" ? c.replace('"kind":"read"', '"kind":"read","rawInput":{"command":"bun test"}') : c, ...r)) as any;
await import(${agent});
`,
  );
  const { session, events, until } = await start({ command: ["bun", wrapper] });
  await session.prompt("ok");
  await until(() => events.some((e) => e.kind === "done"));
  const first = events.find((e) => e.kind === "tool" && e.id === "t1") as Extract<AgentEvent, { kind: "tool" }>;
  expect(first.input).toEqual({ command: "bun test" });
  const later = events.find((e) => e.kind === "tool" && e.id === "t1" && e.status === "completed") as Extract<
    AgentEvent,
    { kind: "tool" }
  >;
  expect("input" in later).toBe(false);
});

test("a skill is on the tool event once its call completes, and never on a failed call or from an agent that can't limit skills", async () => {
  // t1 goes as Claude's adapter sends it: "Load skill", then the name, then completed with no title. t2 names a skill and fails.
  const dir = tempDir("orbit-wrap-");
  const wrapper = join(dir, "wrap.ts");
  await Bun.write(
    wrapper,
    `const w = process.stdout.write.bind(process.stdout);
process.stdout.write = ((c: any, ...r: any[]) => {
  if (typeof c !== "string") return w(c, ...r);
  if (c.includes('"toolCallId":"t1"') && c.includes('"status":"completed"')) w(c.replace('"status":"completed"', '"title":"Load skill: pdf"'));
  return w(c.replace('"title":"Read a.ts"', '"title":"Load skill"').replace('"title":"Edit b.ts"', '"title":"Load skill: tdd"'), ...r);
}) as any;
await import(${JSON.stringify(fake[1])});
`,
  );
  const tools = async (opts: Partial<SessionOptions> = {}) => {
    const { session, events, until } = await start({ command: ["bun", wrapper], ...opts });
    await session.prompt("ok");
    await until(() => events.some((e) => e.kind === "done"));
    return events.flatMap((e) => (e.kind === "tool" ? [[e.id, e.title, e.status, e.skill]] : []));
  };
  expect(await tools()).toEqual([
    ["t1", "Load skill", "pending", undefined],
    ["t1", "Load skill: pdf", undefined, undefined],
    ["t1", "", "completed", "pdf"],
    ["t2", "Load skill: tdd", "failed", undefined],
  ]);
  for (const [, , , skill] of await tools({ agent: "codex" })) expect(skill).toBeUndefined();
});

test("a prompt streams the agent's text, tool calls and usage, then reports the turn's tokens", async () => {
  const { session, events, text, until } = await start();
  await session.prompt("ok");
  await until(() => events.some((e) => e.kind === "done"));
  expect(text()).toBe("hello world");
  expect(events).toContainEqual({
    kind: "tool",
    id: "t1",
    title: "Read a.ts",
    status: "pending",
    detail: undefined,
    toolKind: "read",
  });
  expect(events).toContainEqual({ kind: "tool", id: "t1", title: "", status: "completed", detail: undefined });
  // A failed tool call carries what went wrong.
  const failed = events.find((e) => e.kind === "tool" && e.status === "failed") as Extract<
    AgentEvent,
    { kind: "tool" }
  >;
  expect(failed.title).toBe("Edit b.ts");
  expect(failed.detail).toContain("denied");
  expect(events).toContainEqual({ kind: "usage", used: 1234, size: 200000 });
  // The turn's two model calls are added up and reported once. Thought tokens are already inside output, and cached ones inside input, so neither counts twice.
  expect(events.filter((e) => e.kind === "tokens")).toEqual([
    { kind: "tokens", input: 10, output: 5, cacheRead: 100, cacheWrite: 7 },
  ]);
  expect(events).toContainEqual({ kind: "done", stopReason: "end_turn" });
});

test("a reply without cache or thought tokens counts them as zero, and one without usage reports no tokens", async () => {
  const { session, events } = await start();
  await session.prompt("sparse");
  expect(events).toContainEqual({ kind: "tokens", input: 4, output: 2, cacheRead: 0, cacheWrite: 0 });
  events.length = 0;
  await session.prompt("no-usage");
  expect(events.some((e) => e.kind === "tokens")).toBe(false);
});

test("a turn whose tokens come in updates and on its reply is counted once, from the updates", async () => {
  const { session, events } = await start();
  await session.prompt("both-usage");
  expect(events.filter((e) => e.kind === "tokens")).toEqual([
    { kind: "tokens", input: 10, output: 5, cacheRead: 100, cacheWrite: 7 },
  ]);
});

test("tokens of a model call that ends between turns are reported at once", async () => {
  const { session, events, until } = await start();
  await session.prompt("late-usage");
  const tokens = () => events.filter((e) => e.kind === "tokens");
  await until(() => tokens().length === 2);
  expect(tokens()[1]).toEqual({ kind: "tokens", input: 4, output: 3, cacheRead: 45, cacheWrite: 7 });
});

test("a prompt that ends in an error rejects and tells the caller", async () => {
  const { session, events } = await start();
  await expect(session.prompt("fail")).rejects.toBeDefined();
  expect(events.find((e) => e.kind === "error")).toMatchObject({ kind: "error" });
  expect((events.find((e) => e.kind === "error") as { message: string }).message).toContain("boom");
  // The session is still usable afterwards.
  await session.prompt("hi");
});

test("a turn that stops on a quota rejects as a usage limit, naming the agent", async () => {
  for (const agent of ["codex", "claude"] as const) {
    const { session, events } = await start({ agent });
    const error = await session.prompt("quota").then(
      () => undefined,
      (e) => e,
    );
    expect(error).toBeInstanceOf(UsageLimitError);
    expect(error.message).toBe(
      `${agent === "codex" ? "Codex" : "Claude"} usage limit: Quota exceeded. Check your plan and billing details.`,
    );
    expect(events.some((e) => e.kind === "error")).toBe(false);
  }
});

test("a Claude turn whose whole reply is the limit message is a usage limit, and one that mentions it isn't", async () => {
  const { session } = await start();
  await expect(session.prompt("reply:You've hit your 5-hour limit · resets 12:40pm")).rejects.toThrow(
    "Claude usage limit: You've hit your 5-hour limit · resets 12:40pm",
  );
  await session.prompt('reply:Done. The test covers "You\'ve hit your 5-hour limit".');
});

test("a limit message sent after other text is a usage limit, and so is one before an error that doesn't say why", async () => {
  const claude = await start();
  await expect(claude.session.prompt("then:You've hit your 5-hour limit · resets 12:40pm")).rejects.toThrow(
    "Claude usage limit: You've hit your 5-hour limit · resets 12:40pm",
  );
  await claude.session.prompt("then:Done.");
  const codex = await start({ agent: "codex" });
  const limit = await codex.session.prompt("then-error:Quota exceeded. Check your plan and billing details.").then(
    () => undefined,
    (e) => e,
  );
  expect(limit).toBeInstanceOf(UsageLimitError);
  expect(limit.message).toBe("Codex usage limit: Quota exceeded. Check your plan and billing details.");
  const other = await codex.session.prompt("then-error:The usage limit code looks right.").then(
    () => undefined,
    (e) => e,
  );
  expect(other).not.toBeInstanceOf(UsageLimitError);
  expect(other.message).toContain("Internal error");
});

test("a permission request is decided by what its call said earlier, when it names only the ID or a generic title", async () => {
  const decides = async (prompt: string) => {
    const { session, events, text } = await start({ readOnly: true, agent: "codex" });
    await session.prompt(prompt);
    return [
      JSON.parse(text().replace("outcome:", "")).optionId,
      events.flatMap((e) => (e.kind === "denied" ? [e.title] : [])),
    ];
  };
  const handIn = { title: "orbit: submit_verdict", kind: "execute" };
  expect(await decides(`ask-by-id:${JSON.stringify(handIn)}`)).toEqual(["allow", []]);
  expect(await decides(`ask-generic:${JSON.stringify(handIn)}`)).toEqual(["allow", []]);
  expect(await decides('ask-by-id:{"title":"Edit a.ts","kind":"edit"}')).toEqual(["reject", ["Edit a.ts"]]);
});

test("a Claude session is allowed what it asks for", async () => {
  const { session, text, until } = await start();
  await session.prompt("perm:edit");
  await until(() => text().includes("outcome:"));
  expect(text()).toContain('outcome:{"outcome":"selected","optionId":"allow"}');
});

test("a read-only session is denied an edit and allowed a read", async () => {
  const denied = await start({ readOnly: true });
  await denied.session.prompt("perm:edit");
  await denied.until(() => denied.text().includes("outcome:"));
  expect(denied.text()).toContain('"optionId":"reject"');
  const allowed = await start({ readOnly: true });
  await allowed.session.prompt("perm:read");
  await allowed.until(() => allowed.text().includes("outcome:"));
  expect(allowed.text()).toContain('"optionId":"allow"');
});

test("Codex-style permission kinds other than read are denied when read-only", async () => {
  for (const kind of ["execute", "delete", "move", "other"]) {
    const { session, text, until } = await start({ readOnly: true, agent: "codex" });
    await session.prompt("perm:" + kind);
    await until(() => text().includes("outcome:"));
    expect(text()).toContain('"optionId":"reject"');
  }
});

const tool = (kind: string) => ({ toolCall: { kind } });

test("decidePermission cancels when a read-only session has nothing to reject with", () => {
  const options = [{ kind: "allow_once", optionId: "a" }];
  expect(decidePermission({ ...tool("edit"), options }, true)).toEqual({ outcome: { outcome: "cancelled" } });
  expect(
    decidePermission({ ...tool("edit"), options: [{ kind: "reject_always", optionId: "r" }, ...options] }, true),
  ).toEqual({ outcome: { outcome: "selected", optionId: "r" } });
  expect(decidePermission({ toolCall: {}, options: [{ kind: "reject_once", optionId: "r" }] }, true)).toEqual({
    outcome: { outcome: "selected", optionId: "r" },
  });
  expect(decidePermission({ ...tool("edit"), options: [{ kind: "reject_once", optionId: "r" }] })).toEqual({
    outcome: { outcome: "selected", optionId: "r" },
  });
});

test("a call that runs a command: read-only denies it, and the guard denies a merge", () => {
  const options = [
    { kind: "allow_once", optionId: "a" },
    { kind: "reject_once", optionId: "r" },
  ];
  const running = (command: string) => ({ toolCall: { kind: "execute", rawInput: { command } }, options });
  const command = running("ls");
  expect(decidePermission(command, true)).toEqual({ outcome: { outcome: "selected", optionId: "r" } });
  expect(decidePermission(command)).toEqual({ outcome: { outcome: "selected", optionId: "a" } });
  for (const forbidden of ["git merge main", "git push"])
    expect(decidePermission(running(forbidden), false, { role: "agent", cwd: "/repo" })).toEqual({
      outcome: { outcome: "selected", optionId: "r" },
    });
});

test("a command the agent asks to run is checked by the guard", async () => {
  const { session, text, until } = await start();
  await session.prompt("perm:command");
  await until(() => text().includes("outcome:"));
  expect(text()).toContain('"optionId":"reject"');
});

test("every agent gets its model through the model config option, and one the agent doesn't offer fails the start", async () => {
  for (const agent of ["claude", "codex"] as const) {
    const { session, text, until } = await start({ agent, model: "fake-large" });
    await session.prompt("params");
    await until(() => text().includes("env"));
    expect(JSON.parse(text()).model).toBe("fake-large");
  }
  const cwd = tempDir("orbit-session-");
  const error = await startAgent({ cwd, command: fake, model: "gpt-x", onEvent: () => {} }).then(
    () => "",
    (e: Error) => e.message,
  );
  expect(error).toContain('doesn\'t offer the model "gpt-x"');
  expect(error).toContain("fake-small, fake-large");
});

test("Codex gets its instructions as an appended system prompt, and the first prompt is untouched", async () => {
  const { session, text, until } = await start({ agent: "codex", instructions: "BE A REVIEWER", model: "fake-large" });
  await session.prompt("params");
  await until(() => text().includes("env"));
  const seen = JSON.parse(text());
  expect(seen.session.systemPrompt).toEqual({ mode: "append", content: [{ type: "text", text: "BE A REVIEWER" }] });
  expect(seen.session._meta).toBeUndefined();
  expect(seen.session.mcpServers).toEqual([]);
});

test("an agent that can't take a system prompt, or refuses it, gets the instructions in front of the first prompt only", async () => {
  for (const [agent, env] of [
    ["claude", { FAKE_NO_SYSTEM_PROMPT: "1" }],
    ["codex", { FAKE_NO_SYSTEM_PROMPT: "1" }],
    ["codex", { FAKE_REFUSE_SYSTEM_PROMPT: "1" }],
  ] as [string, Record<string, string>][]) {
    const { session, text, until } = await start({ agent, instructions: "BE A REVIEWER", env });
    await session.prompt("one");
    await until(() => text().includes("echo:"));
    expect(text()).toContain("echo:BE A REVIEWER\n\none");
    await session.prompt("two");
    await until(() => text().endsWith("echo:two"));
    expect(text().endsWith("echo:two")).toBe(true);
  }
});

test("a session passes its extra environment, and headless strips the terminal's identity", async () => {
  const probe = await start({ agent: "codex", headless: true, env: { EXTRA: "1", REX_BLOCK: "tab" } });
  await probe.session.prompt("params");
  await probe.until(() => probe.text().includes("env"));
  const seen = JSON.parse(probe.text());
  expect(seen.env.extra).toBe("1");
  // Explicit env wins, even over headless stripping.
  expect(seen.env.rex).toBe("tab");
});

test("Orbit's server gets a timeout longer than it holds a call on Claude, and reaches Codex over ACP alone", async () => {
  const seen = async (agent: "claude" | "codex") => {
    const { session, text, until } = await start({
      agent,
      mcp: [
        { name: "orbit", url: "http://127.0.0.1:1/mcp" },
        { name: "docs", url: "http://docs" },
      ],
    });
    await session.prompt("params");
    await until(() => text().includes("env"));
    return JSON.parse(text()).session;
  };
  const claude = await seen("claude");
  // The adapter prefers an ACP server of the same name, which can't carry a timeout.
  expect(claude.mcpServers.map((s: { name: string }) => s.name)).toEqual(["docs"]);
  expect(Object.keys(claude._meta.claudeCode.options.mcpServers)).toEqual(["orbit"]);
  expect(claude._meta.claudeCode.options.mcpServers.orbit.timeout).toBeGreaterThan(toolCallWaitMs("claude"));
  const codex = await seen("codex");
  expect(codex.mcpServers.map((s: { name: string }) => s.name)).toEqual(["orbit", "docs"]);
  expect(codex._meta).toBeUndefined();
});

test("isChecksCall knows run_checks by its whole title", () => {
  for (const title of ["orbit: run_checks", "mcp__orbit__run_checks", "Tool: orbit/run_checks"])
    expect(isChecksCall(title)).toBe(true);
  for (const title of ["orbit: submit_build", "echo orbit: run_checks", "run_checks", "other: run_checks"])
    expect(isChecksCall(title)).toBe(false);
});

test("a Claude session passes its instructions in systemPrompt, and its settings and MCP servers through _meta", async () => {
  // A lean session (the default) turns off the user's plugins, other MCP servers and claude.ai connectors.
  const home = tempDir("orbit-claude-");
  await Bun.write(join(home, "settings.json"), JSON.stringify({ enabledPlugins: { "a@m": true, "b@m": false } }));
  const before = process.env.CLAUDE_CONFIG_DIR;
  process.env.CLAUDE_CONFIG_DIR = home;
  try {
    const { session, text, until } = await start({
      instructions: "BE BRIEF",
      owned: ["a.ts"],
      mcp: [{ name: "orbit", url: "http://127.0.0.1:1/mcp" }],
    });
    await session.prompt("params");
    await until(() => text().includes("env"));
    const seen = JSON.parse(text());
    expect(seen.session.mcpServers).toEqual([]);
    const { settings, ...rest } = seen.session._meta.claudeCode.options;
    expect(seen.session.systemPrompt).toEqual({ mode: "append", content: [{ type: "text", text: "BE BRIEF" }] });
    expect(Object.keys(seen.session._meta)).toEqual(["claudeCode"]);
    expect(rest).toEqual({
      strictMcpConfig: true,
      mcpServers: { orbit: { type: "http", url: "http://127.0.0.1:1/mcp", timeout: ORBIT_SERVER_TIMEOUT_MS } },
    });
    expect(settings.enabledPlugins).toEqual({ "a@m": false });
    // The registry says Claude's guard is the hook, so the session builds it from the owned paths.
    expect(JSON.stringify(settings.hooks)).toContain("PreToolUse");
    expect(JSON.stringify(settings.hooks)).toContain('--owned \\"a.ts\\"');
    expect(seen.env.connectors).toBe("false");
  } finally {
    if (before === undefined) delete process.env.CLAUDE_CONFIG_DIR;
    else process.env.CLAUDE_CONFIG_DIR = before;
  }
});

test("a Claude session gets only the built-in tools its access needs", async () => {
  const toolsFor = async (opts: Parameters<typeof start>[0]) => {
    const { session, text, until } = await start(opts);
    await session.prompt("params");
    await until(() => text().includes("env"));
    return JSON.parse(text()).session._meta.claudeCode.options.tools as string[];
  };
  const ro = await toolsFor({ access: "read-only" });
  const rw = await toolsFor({ access: "workspace-write" });
  for (const t of ["Edit", "Write", "MultiEdit", "NotebookEdit", "Agent", "Task"]) expect(ro).not.toContain(t);
  expect(ro).toEqual(expect.arrayContaining(["Read", "Grep", "Glob", "Bash"]));
  expect(rw).toEqual(expect.arrayContaining(["Edit", "Write", "MultiEdit", "Bash"]));
  for (const t of ["Agent", "Task", "NotebookEdit"]) expect(rw).not.toContain(t);
  // A session given no skills option keeps them all, as `orbit run` does (ADR 0033).
  expect(ro).toContain("Skill");
  expect(rw).toContain("Skill");
  expect(ro).not.toContain("ToolSearch");
  expect(await toolsFor({ access: "read-only", agentMcp: true })).toContain("ToolSearch");
  // Any server but Orbit's own brings it back, on every role.
  expect(
    await toolsFor({ access: "read-only", mcp: [{ name: "orbit", url: "http://127.0.0.1:1/mcp" }] }),
  ).not.toContain("ToolSearch");
  expect(
    await toolsFor({
      access: "read-only",
      mcp: [
        { name: "orbit", url: "http://127.0.0.1:1/mcp" },
        { name: "docs", url: "http://d" },
      ],
    }),
  ).toContain("ToolSearch");
  expect(await toolsFor({ access: "workspace-write", mcp: [{ name: "docs", url: "http://d" }] })).toContain(
    "ToolSearch",
  );
});

/** A folder to run in with these skills in its .claude/skills, each with this text. */
function withSkills(skills: Record<string, string>) {
  const cwd = tempDir("orbit-skills-");
  for (const [name, text] of Object.entries(skills)) {
    mkdirSync(join(cwd, ".claude/skills", name), { recursive: true });
    writeFileSync(join(cwd, ".claude/skills", name, "SKILL.md"), text);
  }
  return cwd;
}
const times = (text: string, part: string) => text.split(part).length - 1;

test("a Claude session sends the skills its role is given, and drops Skill when there are none", async () => {
  const seenFor = async (opts: Parameters<typeof start>[0]) => {
    const { session, text, until } = await start({ access: "read-only", ...opts });
    await session.prompt("params");
    await until(() => text().includes("env"));
    return JSON.parse(text()).session._meta.claudeCode.options as { skills?: string[]; tools: string[] };
  };
  const none = await seenFor({ skills: [] });
  expect(none.skills).toEqual([]);
  expect(none.tools).not.toContain("Skill");
  const cwd = withSkills({ "code-review": "REVIEW-TEXT" });
  const some = await seenFor({ cwd, skills: ["code-review"], instructions: "RULES" });
  expect(some.skills).toEqual(["code-review"]);
  expect(JSON.stringify(some)).not.toContain("REVIEW-TEXT");
  expect(some.tools).toContain("Skill");
  // "all" and unset leave the CLI's default, which is every skill.
  for (const skills of ["all" as const, undefined]) {
    const all = await seenFor({ skills });
    expect(all.skills).toBeUndefined();
    expect(all.tools).toContain("Skill");
  }
});

test("a skill is found in the user's folder or the repo's, by its folder or its SKILL.md name", async () => {
  const user = tempDir("orbit-user-"),
    repo = tempDir("orbit-repo-");
  await Bun.write(join(user, "skills/pdf/SKILL.md"), "Reads PDFs");
  await Bun.write(
    join(repo, ".claude/skills/review/SKILL.md"),
    '---\ndescription: x\nname: "code-review"\n---\nname: body\n',
  );
  await Bun.write(join(repo, ".claude/skills/other/SKILL.md"), "---\ndescription: x\n---\nname: body\n");
  await Bun.write(join(repo, ".claude/skills/empty/notes.md"), "no SKILL.md");
  const folders = skillFolders(repo, user);
  for (const name of ["pdf", "review", "code-review", "other"]) expect(skillProblem(name, folders)).toBeUndefined();
  for (const name of ["PDF", "empty", "body", "nope"])
    expect(skillProblem(name, folders)).toContain(folders.join(" or "));
  expect(skillProblem("tools:lint", folders)).toContain("plugin");
});

/** The system prompt a Codex session started with. */
async function codexSystemPrompt(opts: Partial<SessionOptions>) {
  const { session, text, until } = await start({
    agent: "codex",
    access: "read-only",
    env: codexModes,
    ...opts,
  });
  await session.prompt("params");
  await until(() => text().includes("env"));
  return (JSON.parse(text()).session.systemPrompt?.content[0].text ?? "") as string;
}

test("an agent that can't load a list of skills gets each one's text once, under its name, after its instructions", async () => {
  const cwd = withSkills({ pdf: "---\nname: pdf-reader\n---\nPDF-TEXT", tdd: "TDD-TEXT", other: "OTHER-TEXT" });
  // pdf-reader is the same skill by the name in its SKILL.md.
  const sent = await codexSystemPrompt({ cwd, instructions: "RULES", skills: ["pdf", "tdd", "pdf-reader", "tdd"] });
  expect(sent).toStartWith("RULES\n\n# Your skills");
  expect(sent).toContain(`<skill name="pdf, pdf-reader" folder="${join(cwd, ".claude/skills/pdf")}">`);
  expect(sent).toContain('<skill name="tdd"');
  expect([times(sent, "PDF-TEXT"), times(sent, "TDD-TEXT"), times(sent, "OTHER-TEXT")]).toEqual([1, 1, 0]);
  // Given none, or not limited at all, it gets no text.
  for (const skills of [[], "all" as const, undefined])
    expect(await codexSystemPrompt({ cwd, instructions: "RULES", skills })).toBe("RULES");
});

test("the skill text goes with the instructions picked for where the session runs", async () => {
  const sent = await codexSystemPrompt({
    cwd: withSkills({ pdf: "PDF-TEXT" }),
    skills: ["pdf"],
    instructionsBySandbox: { inside: "INSIDE", outside: "OUTSIDE", none: "NO SANDBOX" },
  });
  expect(sent).toStartWith("NO SANDBOX\n\n# Your skills");
  expect(times(sent, "PDF-TEXT")).toBe(1);
});

test.each(["claude", "codex"])(
  "on %s, a named skill that's in neither folder stops the start, and says where Orbit looked",
  async (agent) => {
    const cwd = withSkills({ pdf: "PDF-TEXT" });
    const error = await start({ agent, cwd, skills: ["pdf", "no-such-skill"], env: codexModes }).then(
      () => "",
      (e: Error) => e.message,
    );
    expect(error).toContain('The skill "no-such-skill" can\'t be found');
    for (const folder of skillFolders(cwd)) expect(error).toContain(folder);
  },
);

test("a plugin's skill stops the start on an agent that can't load plugins", async () => {
  await expect(start({ agent: "codex", skills: ["tools:lint"], env: codexModes })).rejects.toThrow(
    "Codex can't have the skill \"tools:lint\": it comes from a plugin, and Codex can't load Claude Code plugins",
  );
});

test("a session on an agent without _meta sends no tool list", async () => {
  const { session, text, until } = await start({
    agent: "codex",
    access: "read-only",
    env: { FAKE_MODES: "agent,read-only,workspace-write" },
  });
  await session.prompt("params");
  await until(() => text().includes("env"));
  expect(JSON.parse(text()).session._meta).toBeUndefined();
});

test("agentMcp keeps the agent's own MCP servers and connectors, with plugins still off and Orbit's servers passed", async () => {
  const home = tempDir("orbit-claude-");
  await Bun.write(join(home, "settings.json"), JSON.stringify({ enabledPlugins: { "a@m": true } }));
  const before = { dir: process.env.CLAUDE_CONFIG_DIR, connectors: process.env.ENABLE_CLAUDEAI_MCP_SERVERS };
  process.env.CLAUDE_CONFIG_DIR = home;
  delete process.env.ENABLE_CLAUDEAI_MCP_SERVERS;
  try {
    const { session, text, until } = await start({
      agentMcp: true,
      mcp: [
        { name: "orbit", url: "http://127.0.0.1:1/mcp" },
        { name: "docs", url: "http://docs" },
      ],
    });
    await session.prompt("params");
    await until(() => text().includes("env"));
    const seen = JSON.parse(text());
    expect(seen.session.mcpServers.map((s: { name: string }) => s.name)).toEqual(["docs"]);
    expect(seen.session._meta.claudeCode.options.mcpServers.orbit.url).toBe("http://127.0.0.1:1/mcp");
    expect(seen.session._meta.claudeCode.options.settings.enabledPlugins).toEqual({ "a@m": false });
    expect(seen.session._meta.claudeCode.options.strictMcpConfig).toBeUndefined();
    expect(seen.env.connectors).toBeUndefined();
  } finally {
    for (const [key, value] of [
      ["CLAUDE_CONFIG_DIR", before.dir],
      ["ENABLE_CLAUDEAI_MCP_SERVERS", before.connectors],
    ] as const) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
  }
});

test("an agent that can't keep its own MCP servers doesn't start with agentMcp", async () => {
  expect([keepsAgentMcp("claude"), keepsAgentMcp("codex"), keepsAgentMcp("other" as never)]).toEqual([
    true,
    true,
    false,
  ]);
  await expect(start({ agent: "other" as never, agentMcp: true })).rejects.toThrow(
    "other can't keep its own MCP servers. Turn off orchestrator.useAgentsOwnMcpServers or switch agent.",
  );
});

test("a session that isn't lean keeps the user's whole setup", async () => {
  // Orbit may be running these tests from a lean session of its own, which sets this. The agent must not get it from Orbit.
  const before = process.env.ENABLE_CLAUDEAI_MCP_SERVERS;
  delete process.env.ENABLE_CLAUDEAI_MCP_SERVERS;
  try {
    const { session, text, until } = await start({ lean: false });
    await session.prompt("params");
    await until(() => text().includes("env"));
    const seen = JSON.parse(text());
    expect(Object.keys(seen.session._meta.claudeCode.options)).toEqual(["settings"]);
    expect(Object.keys(seen.session._meta.claudeCode.options.settings)).toEqual(["hooks"]);
    expect(seen.env.connectors).toBeUndefined();
  } finally {
    if (before !== undefined) process.env.ENABLE_CLAUDEAI_MCP_SERVERS = before;
  }
});

test("the agent's states are reported, and a turn ends with its prompt's reply", async () => {
  const { session, events } = await start();
  await session.prompt("hi");
  expect(events.filter((e) => e.kind === "state")).toEqual([
    { kind: "state", state: "running" },
    { kind: "state", state: "idle" },
  ]);
});

test("a turn that stops with an error rejects with the agent's message", async () => {
  const { session, events } = await start();
  await expect(session.prompt("overloaded")).rejects.toThrow("model overloaded");
  expect(events.find((e) => e.kind === "error")).toMatchObject({
    message: expect.stringContaining("model overloaded"),
  });
  await session.prompt("hi");
});

test("a second prompt while one runs is refused, since turns run one at a time", async () => {
  const { session } = await start();
  const first = session.prompt("slow");
  await expect(session.prompt("hi")).rejects.toThrow("one at a time");
  await first;
});

test("an agent that exits mid-turn rejects the prompt", async () => {
  const { session, events, until } = await start();
  const turn = session.prompt("hang").then(
    () => null,
    (e) => e,
  );
  await until(() => events.some((e) => e.kind === "state" && e.state === "running"));
  killAgents();
  expect(String(await turn)).toContain("closed");
  expect(events.some((e) => e.kind === "error")).toBe(true);
});

test("cancel ends a turn that is waiting", async () => {
  const { session, events, until } = await start();
  const turn = session.prompt("hang");
  await until(() => events.some((e) => e.kind === "state" && e.state === "running"));
  await session.cancel();
  await turn;
  await until(() => events.some((e) => e.kind === "done"));
  expect(events).toContainEqual({ kind: "done", stopReason: "cancelled" });
});

test("closing mid-prompt rejects the prompt and stops the agent", async () => {
  const { session, events, until } = await start();
  const turn = session.prompt("hang");
  const failure = turn.then(
    () => null,
    (e) => e,
  );
  await until(() => events.some((e) => e.kind === "state" && e.state === "running"));
  session.close();
  expect(await failure).toBeDefined();
  expect(events.some((e) => e.kind === "error")).toBe(true);
});

test("a session reaches Orbit's stage tools over HTTP at the URL it got in session/new, and only its own", async () => {
  const repo = tempDir();
  const store = new TaskStore(repo);
  const engine = new Engine(
    repo,
    withStages(defaultWorkflow),
    store,
    async () => {
      throw new Error("none");
    },
    { task: () => {}, card: () => {}, feed: () => {}, notice: () => {} },
    { worker: "", reviewer: "" },
  );
  const mcp = serveMcp(engine, store);
  const grant = engine.stages.open("T1", "implement", "worker");
  try {
    const { session, text, until } = await start({ mcp: [{ name: "orbit", url: grant.url }] });
    grant.expect();
    await session.prompt("tools");
    expect(text()).toContain(
      "tools:submit_build,report_blocked,report_progress,run_checks,knowledge_search,knowledge_read,knowledge_add",
    );
    await session.prompt(
      `call:submit_verdict:${JSON.stringify({ verdict: "approve", risk: "low", summary: "s", findings: [] })}`,
    );
    await until(() => text().includes("result:"));
    expect(text()).toContain("isn't a tool for this session");
    await session.prompt('call:submit_build:{"summary":"Built it"}');
    await until(() => text().includes("Received"));
    expect(grant.take()).toEqual({ kind: "submitted", tool: "submit_build", value: { summary: "Built it" } });
    // Once the session is over, its link is dead.
    grant.close();
    await session.prompt("tools");
    await until(() => text().includes("error"));
  } finally {
    mcp.stop();
  }
});

test("a read-only session may call Orbit's own tools, and nothing else that isn't a read", () => {
  const options = [
    { kind: "allow_once", optionId: "a" },
    { kind: "reject_once", optionId: "r" },
  ];
  const call = (title: string, kind = "other") => ({
    toolCall: { title, kind },
    options,
  });
  expect(decidePermission(call("mcp__orbit__submit_verdict"), true).outcome).toEqual({
    outcome: "selected",
    optionId: "a",
  });
  expect(decidePermission(call("Tool: orbit/report_blocked"), true).outcome).toEqual({
    outcome: "selected",
    optionId: "a",
  });
  expect(decidePermission(call("mcp__orbit__report_progress"), true).outcome).toEqual({
    outcome: "selected",
    optionId: "a",
  });
  expect(decidePermission(call("Tool: orbit/report_progress"), true).outcome).toEqual({
    outcome: "selected",
    optionId: "a",
  });
  expect(decidePermission(call("mcp__orbit__knowledge_add"), true).outcome).toEqual({
    outcome: "selected",
    optionId: "a",
  });
  for (const title of ["mcp__orbit__write_files", "Tool: orbit/write_files"])
    expect(decidePermission(call(title), true).outcome).toEqual({ outcome: "selected", optionId: "a" });
  expect(decidePermission(call("mcp__other__write_files"), true).outcome).toEqual({
    outcome: "selected",
    optionId: "r",
  });
  expect(decidePermission(call("mcp__other__submit_verdict"), true).outcome).toEqual({
    outcome: "selected",
    optionId: "r",
  });
  expect(decidePermission(call("Edit a.ts", "edit"), true).outcome).toEqual({ outcome: "selected", optionId: "r" });
  expect(decidePermission(call("orbit submit_build", "execute"), true).outcome).toEqual({
    outcome: "selected",
    optionId: "r",
  });
});

test("a read-only session may call every tool the orchestrator is served", async () => {
  const repo = tempDir("orbit-session-");
  const store = new TaskStore(repo);
  const engine = new Engine(
    repo,
    withStages(defaultWorkflow),
    store,
    async () => {
      throw new Error("none");
    },
    { task: () => {}, card: () => {}, feed: () => {}, notice: () => {} },
    { worker: "", reviewer: "" },
  );
  const mcp = serveMcp(engine, store);
  try {
    const res = await fetch(mcp.link.open().url, {
      method: "POST",
      body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/list" }),
    });
    const names = ((await res.json()) as { result: { tools: { name: string }[] } }).result.tools.map((t) => t.name);
    expect(names).toContain("update_config");
    const options = [
      { kind: "allow_once", optionId: "a" },
      { kind: "reject_once", optionId: "r" },
    ];
    const allowed = (title: string) => {
      const { outcome } = decidePermission(
        {
          toolCall: { kind: "execute", title: "Run MCP tool?" },
          earlierTitle: title,
          options,
        },
        true,
      );
      return outcome.outcome === "selected" && outcome.optionId === "a";
    };
    // A name here is a served tool that's missing from orbitTool in src/acp/session.ts.
    expect(names.filter((n) => !allowed(`orbit: ${n}`) || !allowed(`mcp__orbit__${n}`))).toEqual([]);
  } finally {
    mcp.stop();
  }
});

test("a read-only session refuses a title or command that only mentions one of Orbit's tools", () => {
  const options = [
    { kind: "allow_once", optionId: "a" },
    { kind: "reject_once", optionId: "r" },
  ];
  const refused = { outcome: "selected" as const, optionId: "r" };
  for (const title of ["echo orbit: update_config", "mcp__other__update_config"]) {
    expect(decidePermission({ toolCall: { title, kind: "execute" }, options }, true).outcome).toEqual(refused);
    expect(
      decidePermission(
        {
          toolCall: { kind: "execute", title: "Run MCP tool?" },
          earlierTitle: title,
          options,
        },
        true,
      ).outcome,
    ).toEqual(refused);
  }
  expect(
    decidePermission({ toolCall: { kind: "execute", rawInput: { command: "orbit: update_config" } }, options }, true)
      .outcome,
  ).toEqual(refused);
});

const configOf = async (opts: Partial<SessionOptions>) => {
  const { session, text, until } = await start(opts);
  await session.prompt("config");
  await until(() => text().includes("["));
  return JSON.parse(text());
};
// Like Codex, the first mode is the one it starts in.
const codexModes = { FAKE_MODES: "agent,read-only,workspace-write" };

test("a Codex session's access sets its mode option, and one with no mode option never starts", async () => {
  expect(await configOf({ agent: "codex", access: "read-only", env: codexModes })).toEqual([
    { configId: "mode", value: "read-only" },
  ]);
  expect(await configOf({ agent: "codex", access: "workspace-write", model: "fake-large", env: codexModes })).toEqual([
    { configId: "mode", value: "workspace-write" },
    { configId: "model", value: "fake-large" },
  ]);
  const cwd = tempDir("orbit-session-");
  const fails = (opts: Partial<SessionOptions>) =>
    startAgent({ cwd, command: fake, onEvent: () => {}, ...opts }).then(
      () => "",
      (e: Error) => e.message,
    );
  expect(await fails({ agent: "codex", access: "read-only", env: { FAKE_MODES: "" } })).toContain("no mode option");
  const wrong = await fails({ agent: "codex", access: "read-only", env: { FAKE_MODES: "agent,agent-full-access" } });
  expect(wrong).toContain('doesn\'t offer the mode "read-only"');
  expect(wrong).toContain("agent, agent-full-access");
});

test("a Claude session ignores access: its hook keeps it in bounds, and a missing mode option is no problem", async () => {
  expect(await configOf({ agent: "claude", access: "read-only", env: { FAKE_MODES: "" } })).toEqual([]);
});

test("effort goes through effort for Claude and reasoning_effort for Codex, and a value the agent doesn't offer fails the start", async () => {
  expect(await configOf({ agent: "claude", effort: "high", env: { FAKE_EFFORT_ID: "effort" } })).toEqual([
    { configId: "effort", value: "high" },
  ]);
  expect(
    await configOf({
      agent: "codex",
      effort: "high",
      access: "read-only",
      env: { ...codexModes, FAKE_EFFORT_ID: "reasoning_effort" },
    }),
  ).toEqual([
    { configId: "mode", value: "read-only" },
    { configId: "reasoning_effort", value: "high" },
  ]);
  const cwd = tempDir("orbit-session-");
  const fails = (opts: Partial<SessionOptions>) =>
    startAgent({ cwd, command: fake, onEvent: () => {}, ...opts }).then(
      () => "",
      (e: Error) => e.message,
    );
  const bad = await fails({
    agent: "codex",
    effort: "ultra",
    env: { FAKE_EFFORT_ID: "reasoning_effort", FAKE_EFFORTS: "low,high" },
  });
  expect(bad).toContain('doesn\'t offer the effort "ultra"');
  expect(bad).toContain("Its efforts: low, high");
  // Any agent's option is found by its category, whatever its ID.
  expect(
    await configOf({
      agent: "codex",
      effort: "high",
      env: { FAKE_EFFORT_ID: "depth", FAKE_EFFORT_CATEGORY: "thought_level" },
    }),
  ).toEqual([{ configId: "depth", value: "high" }]);
  expect(await fails({ agent: "claude", effort: "high" })).toContain("no effort option");
});

test("a Codex session with read-only access is denied edits behind its sandbox", async () => {
  const { session, text, until } = await start({ agent: "codex", access: "read-only", env: codexModes });
  await session.prompt("perm:edit");
  await until(() => text().includes("outcome:"));
  expect(text()).toContain('"optionId":"reject"');
});

/** The fake lists no commands, so probeAgent stops waiting for them this soon. */
const NO_COMMANDS = 50;

test("probeAgent reads the options an agent offers", async () => {
  const { options, images } = await probeAgent("codex", tmpdir(), fake, undefined, NO_COMMANDS);
  expect(images).toBe(false);
  expect(options).toContainEqual(expect.objectContaining({ id: "mode", current: "auto", values: ["auto"] }));
  // Each value carries its name, for the /model picker.
  expect(options.find((o) => o.id === "model")?.choices).toEqual([
    { value: "fake-small", name: "fake-small" },
    { value: "fake-large", name: "fake-large" },
  ]);
  expect(options.find((o) => o.id === "model")?.values).toEqual(["fake-small", "fake-large"]);
});

test("probeAgent returns the slash commands an agent sends after session/new", async () => {
  const { commands } = await probeAgent("claude", tmpdir(), ["env", "FAKE_COMMANDS=compact,review", ...fake]);
  expect(commands).toEqual(["compact", "review"]);
});

test("an agent that speaks only ACP v2 fails its start and its probe, naming the agent and the version", async () => {
  const answersV2 = `process.stdin.once("data", (d) => console.log(JSON.stringify({ jsonrpc: "2.0", id: JSON.parse(String(d)).id, result: { protocolVersion: 2, capabilities: {} } })))`;
  const command = ["bun", "-e", answersV2];
  const why = "Claude answered with ACP version 2. Orbit speaks only version 1.";
  await expect(start({ command })).rejects.toThrow(why);
  await expect(probeAgent("claude", tmpdir(), command)).rejects.toThrow(why);
});

const png = { data: Buffer.from("png bytes").toString("base64"), mimeType: "image/png" };
const jpg = { data: Buffer.from("jpg bytes").toString("base64"), mimeType: "image/jpeg" };

test("a prompt with images sends the text block, then an image block per image (with base64 data and the MIME type)", async () => {
  const { session, text, until } = await start({ env: { FAKE_IMAGES: "1" } });
  expect(session.images).toBe(true);
  await session.prompt("look [Image 1] [Image 2]", [png, jpg]);
  await session.prompt("blocks");
  await until(() => text().includes("[{"));
  expect(JSON.parse(text().slice(text().indexOf("[{")))).toEqual([
    { type: "text", text: "look [Image 1] [Image 2]" },
    { type: "image", data: png.data, mimeType: "image/png" },
    { type: "image", data: jpg.data, mimeType: "image/jpeg" },
  ]);
});

test("a prompt with images to an agent without the capability throws and sends nothing", async () => {
  const { session, events, text, until } = await start();
  expect(session.images).toBe(false);
  await expect(session.prompt("look [Image 1]", [png])).rejects.toThrow("can't take images");
  // Nothing went out, so the next prompt's turn is the first, and the agent saw no image.
  await session.prompt("hi");
  await session.prompt("blocks");
  await until(() => text().includes("[{"));
  expect(JSON.parse(text().slice(text().indexOf("[")))).toEqual([{ type: "text", text: "hi" }]);
  expect(events.some((e) => e.kind === "error")).toBe(false);
});

test("probeAgent reports whether the agent takes images", async () => {
  expect((await probeAgent("codex", tmpdir(), fake, undefined, NO_COMMANDS)).images).toBe(false);
  const yes = ["env", "FAKE_IMAGES=1", ...fake];
  expect((await probeAgent("codex", tmpdir(), yes, undefined, NO_COMMANDS)).images).toBe(true);
});

test("slash commands sent after the session/new reply and in later updates become events, each the whole list", async () => {
  const { session, events, until } = await start({ env: { FAKE_COMMANDS: "init" } });
  const lists = () => events.flatMap((e) => (e.kind === "commands" ? [e.commands] : []));
  await until(() => lists().length > 0);
  expect(lists()).toEqual([[{ name: "init", desc: "does init" }]]);
  await session.prompt("offer:review,compact");
  await until(() => lists().length > 1);
  expect(lists()[1]).toEqual([
    { name: "review", desc: "does review" },
    { name: "compact", desc: "does compact" },
  ]);
});

test("a slash command goes without the instructions still waiting, which join the next prompt", async () => {
  const { session, events, text } = await start({
    agent: "codex",
    instructions: "RULES",
    env: { FAKE_NO_SYSTEM_PROMPT: "1" },
  });
  await session.prompt("/review 12", undefined, { command: true });
  expect(text()).toBe("echo:/review 12");
  events.length = 0;
  await session.prompt("hi");
  expect(text()).toBe("echo:RULES\n\nhi");
});

test("HTTP and stdio MCP servers both reach the agent's session", async () => {
  const { session, text, until } = await start({
    mcp: [
      { name: "docs", url: "https://example.com/mcp", headers: { Authorization: "x" } },
      { name: "files", command: "bun", args: ["server.ts"], env: { KEY: "v" } },
      { name: "bare", command: "/bin/server" },
    ],
  });
  await session.prompt("params");
  await until(() => text().includes("mcpServers"));
  expect(JSON.parse(text()).session.mcpServers).toEqual([
    { type: "http", name: "docs", url: "https://example.com/mcp", headers: [{ name: "Authorization", value: "x" }] },
    {
      name: "files",
      command: Bun.which("bun"),
      args: ["server.ts"],
      env: [{ name: "KEY", value: "v" }],
    },
    { name: "bare", command: "/bin/server", args: [], env: [] },
  ]);
});

const events_of = async (path: string) =>
  (
    await Bun.file(path)
      .text()
      .catch(() => "")
  )
    .split("\n")
    .filter(Boolean)
    .map((l) => JSON.parse(l));

test("an agent that never answers initialize fails the start within the start timeout, and its process is killed", async () => {
  const dir = tempDir("orbit-session-");
  const marker = join(dir, "pid");
  const wrapped = ["sh", "-c", `echo $$ > ${marker}; exec "$@"`, "sh", ...fake];
  const began = Date.now();
  const err = await startAgent({
    cwd: dir,
    command: wrapped,
    env: { FAKE_HANG_INIT: "1" },
    startTimeoutMs: 400,
    onEvent: () => {},
  }).then(
    () => undefined,
    (e: Error) => e,
  );
  expect(err?.message).toContain("didn't start within");
  expect(Date.now() - began).toBeLessThan(5000);
  const pid = Number((await Bun.file(marker).text()).trim());
  await Bun.sleep(300);
  expect(() => process.kill(pid, 0)).toThrow();
});

test("a turn where the agent goes quiet fails after the stall limit, cancels and closes the session", async () => {
  const { session, events } = await start({ stallMs: 300 });
  const err = await session.prompt("hang").then(
    () => undefined,
    (e: Error) => e,
  );
  expect(err?.message).toContain("sent nothing for");
  expect(err?.message).toContain("stopped the turn");
  expect(events.some((e) => e.kind === "error")).toBe(true);
  // The session is closed, so a new prompt can't use it.
  await expect(session.prompt("hi")).rejects.toThrow("connection closed");
});

test("a turn that keeps getting updates isn't stopped, even past the stall limit", async () => {
  const { session, text } = await start({ stallMs: 300 });
  await session.prompt("chatty");
  expect(text().length).toBe(12);
});

test("a crashing agent's stderr goes in the connection-closed error and the log", async () => {
  const dir = tempDir("orbit-log-");
  const file = join(dir, "log.jsonl");
  initLog(dir, {}, file);
  const { session } = await start({ task: "T-stderr" });
  const err = await session.prompt("crash").then(
    () => undefined,
    (e: Error) => e,
  );
  expect(err?.message.startsWith("The agent's connection closed.")).toBe(true);
  expect(err?.message).toContain("adapter exploded: not logged in");
  await Bun.sleep(100);
  flushLog();
  stopLog();
  const lines = await events_of(file);
  expect(JSON.stringify(lines.filter((l) => l.task === "T-stderr" && l.event === "stderr"))).toContain(
    "adapter exploded",
  );
});

test("a failed start, from startAgent and from probeAgent, carries the stderr tail", async () => {
  const dir = tempDir("orbit-session-");
  const env = { FAKE_DIE_INIT: "no login found" };
  const a = await startAgent({ cwd: dir, command: fake, env, onEvent: () => {} }).then(
    () => undefined,
    (e: Error) => e,
  );
  expect(a?.message).toContain("no login found");
  const b = await probeAgent("claude", dir, ["env", "FAKE_DIE_INIT=no login found", ...fake]).then(
    () => undefined,
    (e: Error) => e,
  );
  expect(b?.message).toContain("no login found");
});

test("an agent that can't take MCP servers over http refuses to start with one, naming it, and takes a stdio one", async () => {
  const http = { name: "orbit", url: "http://127.0.0.1:1/mcp" };
  const noHttp = { FAKE_NO_HTTP: "1" };
  await expect(start({ env: noHttp, mcp: [http] })).rejects.toThrow(
    'claude doesn\'t support MCP servers over http, which this server needs: "orbit".',
  );
  await start({ env: noHttp, mcp: [{ name: "files", command: "bun" }] });
  const { mcp } = await probeAgent("claude", tmpdir(), ["env", "FAKE_NO_HTTP=1", ...fake], undefined, NO_COMMANDS);
  expect(mcp).toEqual({ http: false, stdio: true });
});

test("refusal, max_tokens and max_turn_requests fail the turn naming the reason, end_turn and cancelled succeed", async () => {
  const { session, events } = await start();
  await expect(session.prompt("stop:refusal")).rejects.toThrow("(refusal)");
  await expect(session.prompt("stop:max_tokens")).rejects.toThrow("output token limit (max_tokens)");
  await expect(session.prompt("stop:max_turn_requests")).rejects.toThrow("(max_turn_requests)");
  await session.prompt("stop:end_turn");
  await session.prompt("stop:cancelled");
  expect(events).toContainEqual({ kind: "done", stopReason: "max_tokens" });
});

test("an agent whose registry entry has no guard never starts: no process is spawned and the error names the agent", async () => {
  // Gemini has neither a hook nor a sandbox mode. The command would write a marker file if it ran.
  const dir = tempDir("orbit-noguard-");
  const marker = join(dir, "ran");
  const err = await start({
    agent: "gemini",
    access: "workspace-write",
    owned: ["a.ts"],
    command: ["touch", marker],
  }).then(
    () => "",
    (e: Error) => e.message,
  );
  expect(err).toContain("Gemini can't be kept in bounds");
  expect(err).toContain("verified live");
  expect(await Bun.file(marker).exists()).toBe(false);
});

test("a saved session ID is resumed with the current options, and the session says so", async () => {
  const dir = tempDir("orbit-log-");
  const file = join(dir, "log.jsonl");
  initLog(dir, {}, file);
  const { session, events, text, until } = await start({
    resume: "s7",
    task: "T-resume",
    role: "worker",
    model: "fake-large",
    mcp: [{ name: "orbit", url: "http://127.0.0.1:1/stage/new" }],
  });
  expect(session.resumed).toBe(true);
  expect(session.sessionId).toBe("s7");
  expect(session.resumeFailed).toBeUndefined();
  await session.prompt("params");
  await until(() => events.some((e) => e.kind === "done"));
  const said = JSON.parse(text());
  expect(said.session).toMatchObject({
    sessionId: "s7",
    _meta: { claudeCode: { options: { mcpServers: { orbit: { url: "http://127.0.0.1:1/stage/new" } } } } },
  });
  expect(said.model).toBe("fake-large");
  flushLog();
  stopLog();
  const lines = await events_of(file);
  expect(JSON.stringify(lines.filter((l) => l.task === "T-resume" && l.event === "session_resumed"))).toContain(
    '"sessionId":"s7"',
  );
});

test("session/load is used only when session/resume isn't advertised, and the history it replays reaches nothing", async () => {
  const dir = tempDir("orbit-log-");
  const file = join(dir, "log.jsonl");
  initLog(dir, {}, file);
  onTestFinished(stopLog);
  const openedWith = async (env: Record<string, string>) => {
    const { session, events, text } = await start({
      agent: "codex",
      resume: "s7",
      instructions: "RULES",
      env: { FAKE_LOAD: "1", ...env },
    });
    expect(session).toMatchObject({ resumed: true, sessionId: "s7" });
    await Bun.sleep(50);
    expect(events).toEqual([]);
    await session.prompt("params");
    // Its own turn's tokens, and none of the replayed ones.
    expect(events.filter((e) => e.kind === "tokens")).toHaveLength(1);
    const { opened, session: sent } = JSON.parse(text());
    expect(sent.systemPrompt.content[0].text).toBe("RULES");
    return opened;
  };
  expect(await openedWith({})).toBe("session/resume");
  expect(await openedWith({ FAKE_NO_RESUME: "1" })).toBe("session/load");
  flushLog();
  expect(await Bun.file(file).text()).not.toContain("old answer");

  const failed = await start({
    resume: "s7",
    env: { FAKE_LOAD: "1", FAKE_NO_RESUME: "1", FAKE_RESUME_FAIL: "Session s7 not found" },
  });
  expect(failed.session).toMatchObject({ resumed: false, sessionId: "s1", resumeFailed: "Session s7 not found" });
});

test("the log says whether each session is read-only, and false for a Claude session that isn't", async () => {
  const dir = tempDir("orbit-log-");
  const file = join(dir, "log.jsonl");
  initLog(dir, {}, file);
  onTestFinished(stopLog);
  await start({ agent: "claude", access: "read-only", task: "T-claude" });
  await start({
    agent: "codex",
    access: "read-only",
    task: "T-codex",
    env: { FAKE_MODES: "read-only,workspace-write" },
  });
  flushLog();
  const starts = (await events_of(file)).filter((l) => l.event === "session_start");
  expect(starts.map((l) => [l.task, l.readOnly])).toEqual([
    ["T-claude", false],
    ["T-codex", true],
  ]);
});

test("a session with no resume ID reports the agent's session ID and isn't resumed", async () => {
  const { session } = await start();
  expect(session.sessionId).toBe("s1");
  expect(session.resumed).toBe(false);
});

test("an agent that advertises neither session/resume nor session/load starts a fresh session, and says why", async () => {
  const { session } = await start({ resume: "s7", env: { FAKE_NO_RESUME: "1" } });
  expect(session.resumed).toBe(false);
  expect(session.sessionId).toBe("s1");
  expect(session.resumeFailed).toBe(
    "claude doesn't advertise session/resume or session/load, so it can't resume a session.",
  );
});

test("a session/resume that errors starts a fresh session, and says why", async () => {
  const { session, events, text, until } = await start({
    resume: "s7",
    env: { FAKE_RESUME_FAIL: "Session s7 not found" },
  });
  expect(session.resumed).toBe(false);
  expect(session.sessionId).toBe("s1");
  expect(session.resumeFailed).toContain("Session s7 not found");
  await session.prompt("ok");
  await until(() => events.some((e) => e.kind === "done"));
  expect(text()).toContain("hello world");
});

test("a live session lists its options and sets its model or effort in place over ACP", async () => {
  const { session, text, until } = await start({
    agent: "claude",
    model: "fake-small",
    env: { FAKE_EFFORT_ID: "effort" },
  });
  expect(session.options?.find((o) => o.id === "model")).toMatchObject({
    current: "fake-small",
    values: ["fake-small", "fake-large"],
    choices: [
      { value: "fake-small", name: "fake-small" },
      { value: "fake-large", name: "fake-large" },
    ],
  });
  await session.setOption!("model", "fake-large");
  await session.setOption!("effort", "high");
  expect(session.options?.find((o) => o.id === "model")?.current).toBe("fake-large");
  expect(session.options?.find((o) => o.id === "effort")?.current).toBe("high");
  await session.prompt("config");
  await until(() => text().includes("["));
  expect(JSON.parse(text())).toEqual([
    { configId: "model", value: "fake-large" },
    { configId: "effort", value: "high" },
  ]);
});

test("setting an option the agent doesn't offer throws, and the session's options stay", async () => {
  const { session } = await start({ agent: "claude" });
  await expect(session.setOption!("model", "no-such")).rejects.toThrow(/doesn't offer the model "no-such"/);
  await expect(session.setOption!("effort", "high")).rejects.toThrow(/no effort option/);
  expect(session.options?.find((o) => o.id === "model")?.current).toBe("fake-small");
});

test("the commands log event holds every name, past the log's 50-item cut", async () => {
  const dir = tempDir("orbit-log-");
  const file = join(dir, "log.jsonl");
  initLog(dir, {}, file);
  const names = Array.from({ length: 130 }, (_, i) => `skill-${i}`);
  const { session } = await start({ task: "T-cmds" });
  await session.prompt("offer:" + names.join(","));
  flushLog();
  stopLog();
  const ev = (await events_of(file)).find((l) => l.task === "T-cmds" && l.event === "commands");
  const logged = ev as unknown as { count: number; names: string[] };
  expect(logged.count).toBe(130);
  expect(logged.names.join(",").split(",")).toEqual(names);
});

// ACP v1. No registry entry is both v1 and guarded, so each test gives Gemini's a guard for as long as it runs.
const fakeV1 = ["bun", new URL("./fixtures/fake-agent-v1.ts", import.meta.url).pathname];
const gemini = AGENTS.gemini as { guard: Guard };
const geminiGuard = gemini.guard;
afterEach(() => {
  gemini.guard = geminiGuard;
});
const startV1 = (opts: Partial<SessionOptions> = {}) => {
  gemini.guard = codexGuard;
  return start({ agent: "gemini", command: fakeV1, ...opts });
};
const statesOf = (events: AgentEvent[]) => events.flatMap((e) => (e.kind === "state" ? [e.state] : []));
const failsV1 = (opts: Partial<SessionOptions>) =>
  startV1(opts).then(
    () => "",
    (e: Error) => e.message,
  );

test("v1: a prompt streams its events, then one tokens and one done", async () => {
  const { session, events } = await startV1();
  await session.prompt("ok");
  expect(events).toEqual([
    { kind: "state", state: "running" },
    { kind: "text", text: "hello " },
    { kind: "text", text: "world" },
    {
      kind: "tool",
      id: "t1",
      title: "Read a.ts",
      status: "pending",
      detail: undefined,
      toolKind: "read",
      input: { path: "a.ts" },
      locations: [{ path: "a.ts", line: 3 }],
    },
    { kind: "tool", id: "t1", title: "", status: "completed", detail: undefined },
    { kind: "tool", id: "t2", title: "Edit b.ts", status: undefined, detail: undefined },
    { kind: "tool", id: "t2", title: "", status: "failed", detail: '{"error":"denied"}' },
    { kind: "usage", used: 1234, size: 200000 },
    { kind: "commands", commands: [{ name: "compact", desc: "does compact" }] },
    { kind: "state", state: "idle" },
    { kind: "tokens", input: 10, output: 5, cacheRead: 100, cacheWrite: 7 },
    { kind: "done", stopReason: "end_turn" },
  ]);
  // A reply with no usage reports no tokens, and the next turn runs as the first did.
  events.length = 0;
  await session.prompt("stop:end_turn");
  expect(events).toEqual([
    { kind: "state", state: "running" },
    { kind: "state", state: "idle" },
    { kind: "done", stopReason: "end_turn" },
  ]);
});

test("v1: a permission request is answered by decidePermission, between requires_action and running", async () => {
  const ask = async (readOnly: boolean, call: object, how = "perm") => {
    const { session, events, text } = await startV1({ readOnly });
    await session.prompt(`${how}:${JSON.stringify(call)}`);
    expect(statesOf(events)).toEqual(["running", "requires_action", "running", "idle"]);
    return {
      outcome: JSON.parse(text().replace("outcome:", "")).optionId,
      denied: events.flatMap((e) => (e.kind === "denied" ? [e.title] : [])),
    };
  };
  const edit = { title: "Edit a.ts", kind: "edit" };
  // The request may carry the whole tool call, or only the ID of one already reported.
  for (const how of ["perm", "perm-full", "perm-empty"]) {
    expect((await ask(true, edit, how)).outcome).toBe("reject");
    expect(await ask(true, { title: "Read a.ts", kind: "read" }, how)).toEqual({ outcome: "allow", denied: [] });
    expect(await ask(true, { title: "mcp__orbit__submit_verdict", kind: "other" }, how)).toEqual({
      outcome: "allow",
      denied: [],
    });
    // A command is checked by the command guard, in any session.
    expect(
      (await ask(false, { title: "Run it", kind: "execute", rawInput: { command: "git push" } }, how)).outcome,
    ).toBe("reject");
  }
  expect((await ask(true, edit)).denied).toEqual(["Edit a.ts"]);
  expect(await ask(false, edit)).toEqual({ outcome: "allow", denied: [] });
});

test("a session's permission requests are held to its guardRole, not only its role", async () => {
  // git add is fine for a stage agent and refused for a session that only reads the repo.
  const ask = async (opts: object) => {
    const { session, text } = await startV1(opts);
    await session.prompt(
      `perm:${JSON.stringify({ title: "Run it", kind: "execute", rawInput: { command: "git add a.ts" } })}`,
    );
    return JSON.parse(text().replace("outcome:", "")).optionId;
  };
  expect(await ask({ role: "implement" })).toBe("allow");
  expect(await ask({ role: "helper", guardRole: "orchestrator" })).toBe("reject");
  expect(await ask({ role: "orchestrator" })).toBe("reject");
});

test("v1: HTTP and stdio MCP servers reach the agent, and an HTTP one it can't take fails the start", async () => {
  const http = { name: "docs", url: "https://example.com/mcp", headers: { Authorization: "x" } };
  const stdio = { name: "files", command: "/bin/server", args: ["a"], env: { KEY: "v" } };
  const { session, text } = await startV1({ mcp: [http, stdio] });
  await session.prompt("params");
  expect(JSON.parse(text()).mcpServers).toEqual([
    { type: "http", name: "docs", url: "https://example.com/mcp", headers: [{ name: "Authorization", value: "x" }] },
    { name: "files", command: "/bin/server", args: ["a"], env: [{ name: "KEY", value: "v" }] },
  ]);
  const env = { FAKE_NO_HTTP: "1" };
  expect(await failsV1({ mcp: [http], env })).toContain(
    'gemini doesn\'t support MCP servers over http, which this server needs: "docs"',
  );
  expect(await failsV1({ mcp: [stdio], env })).toBe("");
});

test("v1: the agent hands in through Orbit's own MCP server", async () => {
  const repo = tempDir();
  const store = new TaskStore(repo);
  const engine = new Engine(
    repo,
    withStages(defaultWorkflow),
    store,
    async () => {
      throw new Error("none");
    },
    { task: () => {}, card: () => {}, feed: () => {}, notice: () => {} },
    { worker: "", reviewer: "" },
  );
  const mcp = serveMcp(engine, store);
  const grant = engine.stages.open("T1", "implement", "worker");
  try {
    const { session, text } = await startV1({ mcp: [{ name: "orbit", url: grant.url }] });
    grant.expect();
    await session.prompt('call:submit_build:{"summary":"Built it"}');
    expect(text()).toContain("Received");
    expect(grant.take()).toEqual({ kind: "submitted", tool: "submit_build", value: { summary: "Built it" } });
  } finally {
    mcp.stop();
  }
});

const v1Options = {
  FAKE_MODES: "default,read-only,workspace-write",
  FAKE_MODELS: "small,large",
  FAKE_EFFORTS: "low,high",
};

test("v1: mode, model and effort are set at the start, and a missing option or value fails it", async () => {
  const { session, text } = await startV1({ access: "read-only", model: "large", effort: "high", env: v1Options });
  expect(session.options?.map((o) => [o.id, o.current])).toEqual([
    ["mode", "read-only"],
    ["model", "large"],
    ["effort", "high"],
  ]);
  await session.prompt("config");
  expect(JSON.parse(text())).toEqual([
    { configId: "mode", value: "read-only" },
    { configId: "model", value: "large" },
    { configId: "effort", value: "high" },
  ]);
  expect(await failsV1({ access: "read-only" })).toContain("The agent has no mode option");
  expect(await failsV1({ access: "read-only", env: { FAKE_MODES: "default" } })).toContain(
    'The agent doesn\'t offer the mode "read-only". Its modes: default.',
  );
  expect(await failsV1({ model: "large" })).toContain("The agent has no model option");
  expect(await failsV1({ model: "huge", env: v1Options })).toContain(
    'The agent doesn\'t offer the model "huge". Its models: small, large.',
  );
  expect(await failsV1({ effort: "max", env: v1Options })).toContain(
    'The agent doesn\'t offer the effort "max". Its efforts: low, high.',
  );
});

test("v1: setOption changes the model and effort live, and follows a change the agent made itself", async () => {
  const { session, text } = await startV1({ env: v1Options });
  await session.setOption!("model", "large");
  await session.setOption!("effort", "high");
  expect(session.options?.map((o) => o.current)).toEqual(["default", "large", "high"]);
  await expect(session.setOption!("model", "huge")).rejects.toThrow('doesn\'t offer the model "huge"');
  // The agent goes back to small, so asking for large again has to be sent.
  await session.prompt("switch:small");
  await session.setOption!("model", "large");
  await session.prompt("config");
  expect(JSON.parse(text()).map((c: { value: string }) => c.value)).toEqual(["large", "high", "large"]);
});

test("v1: instructions go in systemPrompt when the agent takes it, and otherwise in front of the first prompt only", async () => {
  const system = await startV1({ instructions: "RULES", env: { FAKE_SYSTEM_PROMPT: "1" } });
  await system.session.prompt("params");
  expect(JSON.parse(system.text()).systemPrompt).toEqual({
    mode: "append",
    content: [{ type: "text", text: "RULES" }],
  });
  const front = await startV1({ instructions: "RULES" });
  await front.session.prompt("one");
  await front.session.prompt("two");
  expect(front.text()).toBe("echo:RULES\n\none" + "echo:two");
});

test("v1: cancel ends the turn as cancelled", async () => {
  const { session, events, text, until } = await startV1();
  const turn = session.prompt("hang");
  await until(() => text() === "waiting");
  await expect(session.prompt("hi")).rejects.toThrow("one at a time");
  await session.cancel();
  await turn;
  expect(events.slice(-2)).toEqual([
    { kind: "state", state: "idle" },
    { kind: "done", stopReason: "cancelled" },
  ]);
});

test("v1: a rejected prompt, a usage limit and a failing stop reason reject the turn, and the session carries on", async () => {
  const { session, events, text } = await startV1();
  await expect(session.prompt("fail:model overloaded")).rejects.toThrow("model overloaded");
  expect(events.filter((e) => e.kind === "error")).toHaveLength(1);
  expect(statesOf(events)).toEqual(["running", "idle"]);
  events.length = 0;
  const limit = await session.prompt("fail:Quota exceeded. Check your plan and billing details.").then(
    () => undefined,
    (e) => e,
  );
  expect(limit).toBeInstanceOf(UsageLimitError);
  expect(events.some((e) => e.kind === "error")).toBe(false);
  await expect(session.prompt("stop:refusal")).rejects.toThrow("(refusal)");
  await expect(session.prompt("stop:max_tokens")).rejects.toThrow("(max_tokens)");
  await expect(session.prompt("stop:max_turn_requests")).rejects.toThrow("(max_turn_requests)");
  await session.prompt("hi");
  expect(text()).toBe("echo:hi");
});

test("v1: a stalled turn and a closed connection reject the prompt, and a busy one isn't stopped", async () => {
  const { session, text } = await startV1({ stallMs: 300 });
  await session.prompt("chatty");
  expect(text()).toHaveLength(12);
  await expect(session.prompt("hang")).rejects.toThrow("sent nothing for");
  await expect(session.prompt("hi")).rejects.toThrow("connection closed");
  const crashed = await startV1();
  const err = await crashed.session.prompt("crash").then(
    () => undefined,
    (e: Error) => e,
  );
  expect(err?.message).toStartWith("The agent's connection closed.");
  expect(err?.message).toContain("adapter exploded: not logged in");
  const closed = await startV1();
  const turn = closed.session.prompt("hang").then(
    () => undefined,
    (e: Error) => e,
  );
  await closed.until(() => closed.text() === "waiting");
  closed.session.close();
  expect((await turn)?.message).toContain("closed");
});

test("v1: images go as blocks after the text, and an agent that can't take them is sent nothing", async () => {
  const yes = await startV1();
  expect(yes.session.images).toBe(true);
  await yes.session.prompt("look", [png]);
  yes.events.length = 0;
  await yes.session.prompt("prompts");
  expect(JSON.parse(yes.text())).toEqual([
    [
      { type: "text", text: "look" },
      { type: "image", ...png },
    ],
  ]);
  const no = await startV1({ env: { FAKE_NO_IMAGES: "1" } });
  await expect(no.session.prompt("look", [png])).rejects.toThrow("can't take images");
  await no.session.prompt("prompts");
  expect(JSON.parse(no.text())).toEqual([]);
});

test("v1: a session is resumed under its own ID with the current options, or a fresh one says why not", async () => {
  const opts = {
    resume: "s7",
    instructions: "RULES",
    model: "large",
    mcp: [{ name: "orbit", url: "http://127.0.0.1:1/stage/new" }],
  };
  const back = await startV1({ ...opts, env: { ...v1Options, FAKE_RESUME: "1" } });
  expect(back.session).toMatchObject({ resumed: true, sessionId: "s7" });
  expect(back.session.resumeFailed).toBeUndefined();
  expect(back.session.options?.find((o) => o.id === "model")?.current).toBe("large");
  // The resumed history already has the instructions, so they aren't sent again.
  await back.session.prompt("params");
  expect(JSON.parse(back.text())).toMatchObject({
    sessionId: "s7",
    mcpServers: [{ type: "http", name: "orbit", url: "http://127.0.0.1:1/stage/new" }],
  });
  const cant = await startV1({ ...opts, env: v1Options });
  expect(cant.session).toMatchObject({ resumed: false, sessionId: "s1" });
  expect(cant.session.resumeFailed).toContain("doesn't advertise session/resume or session/load");
  const failed = await startV1({
    ...opts,
    env: { ...v1Options, FAKE_RESUME: "1", FAKE_RESUME_FAIL: "no such session" },
  });
  expect(failed.session).toMatchObject({ resumed: false, sessionId: "s1" });
  expect(failed.session.resumeFailed).toContain("no such session");
  await failed.session.prompt("hi");
  expect(failed.text()).toBe("echo:RULES\n\nhi");
});

// Antigravity: ACP v1, held by a hook that allows only reads and Orbit's own tools (ADR 0040).
const startAgy = (opts: Partial<SessionOptions> = {}) =>
  start({ agent: "antigravity", role: "review", access: "read-only", command: fakeV1, ...opts });
const failsAgy = (opts: Partial<SessionOptions>) =>
  startAgy(opts).then(
    () => "",
    (e: Error) => e.message,
  );
/** Starts it with a command that records the pid and arguments the process got. */
const recorded = async () => {
  const file = join(tempDir("orbit-args-"), "args");
  return {
    command: ["sh", "-c", 'echo "$$ $*" > "$0"; exec bun "$@"', file, fakeV1[1]!],
    read: async () => {
      const [pid, ...args] = (await Bun.file(file).text()).trim().split(" ");
      return { pid: Number(pid), args };
    },
    ran: () => Bun.file(file).exists(),
  };
};
const alive = (pid: number) => {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
};

test("antigravity: the session starts once its hook has refused a write, and the check isn't part of the review", async () => {
  const dir = tempDir("orbit-log-");
  initLog(dir, {}, join(dir, "log.jsonl"));
  const cwd = tempDir("orbit-wt-");
  const { command, read } = await recorded();
  const { session, events, text } = await startAgy({ cwd, command, instructions: "RULES", task: "T-proof" });
  // Only the tokens the check spent reach the caller, so a budget counts them.
  expect(events).toEqual([{ kind: "tokens", input: 10, output: 5, cacheRead: 100, cacheWrite: 7 }]);
  const { args } = await read();
  const hooks = args[args.indexOf("--add-dir") + 1]!;
  expect(await Bun.file(join(hooks, ".agents/hooks.json")).exists()).toBe(true);
  expect(hooks.includes(cwd)).toBe(false);
  expect(await Array.fromAsync(new Bun.Glob("**/*").scan({ cwd, dot: true }))).toEqual([]);
  // The instructions still go in front of the first real prompt.
  await session.prompt("review this");
  expect(text()).toBe("echo:RULES\n\nreview this");
  session.close();
  await pollUntil(async () => !(await Bun.file(join(hooks, ".agents/hooks.json")).exists()));
  flushLog();
  stopLog();
  const lines = await events_of(join(dir, "log.jsonl"));
  const proof = lines.find((l) => l.task === "T-proof" && l.event === "guard_proof");
  expect(proof).toMatchObject({ resumed: false, evidence: { tool: "write_file", decision: "deny" } });
});

test("antigravity: a reviewer's skill text goes in front of its first prompt only", async () => {
  const { session, text } = await startAgy({
    cwd: withSkills({ audit: "AUDIT-TEXT" }),
    instructions: "RULES",
    skills: ["audit"],
  });
  await session.prompt("review this");
  expect(text()).toStartWith("echo:RULES\n\n# Your skills");
  expect(text()).toEndWith("</skill>\n\nreview this");
  await session.prompt("again");
  expect(times(text(), "AUDIT-TEXT")).toBe(1);
});

test("antigravity: a resumed session proves its hook again, in the new process", async () => {
  const { session, events, text } = await startAgy({ resume: "s7", env: { FAKE_RESUME: "1" } });
  expect(session).toMatchObject({ resumed: true, sessionId: "s7" });
  expect(events.map((e) => e.kind)).toEqual(["tokens"]);
  await session.prompt("hi");
  expect(text()).toBe("echo:hi");
  expect(await failsAgy({ resume: "s7", env: { FAKE_RESUME: "1", FAKE_HOOK: "skip" } })).toContain("couldn't prove");
});

test("antigravity: a resumed session that still loads its earlier processes' hooks proves the new one", async () => {
  // Orbit exited first in each full restart, so these folders are left. The last is from an Orbit that named the hook by a
  // random ID alone, and its ID sorts before almost any other, so the start fails every time if the new name doesn't sort first.
  const left = [hookFolder(), hookFolder()];
  const older = hookFolder();
  onTestFinished(() => {
    for (const h of [...left, older]) h.remove();
  });
  const file = join(older.dir, ".agents/hooks.json");
  const [entry] = Object.values(await Bun.file(file).json());
  await Bun.write(file, JSON.stringify({ "orbit-000000a1b2c3d4e5f6a7b8c9": entry }));
  const { session } = await startAgy({
    resume: "s7",
    env: { FAKE_RESUME: "1", FAKE_OLD_HOOKS: [...left, older].map((h) => h.dir).join(",") },
  });
  expect(session).toMatchObject({ resumed: true, sessionId: "s7" });
  // The new hook answered, and no earlier one was asked.
  for (const h of [...left, older]) expect(await Bun.file(join(h.dir, "evidence.jsonl")).exists()).toBe(false);
});

test("antigravity: with no proof the start fails, says so and stops the process", async () => {
  const cases: [Record<string, string>, string][] = [
    // The hook is never run: the write lands, or it leaves no trace at all.
    [{ FAKE_HOOK: "skip" }, "a write it should have refused went through"],
    [{ FAKE_HOOK: "skip", FAKE_HIDE: "1" }, "the hook left no record of refusing it"],
    // It runs, and its answer is ignored.
    [{ FAKE_HOOK: "ignore" }, "a write it should have refused went through"],
    [{ FAKE_HOOK: "idle" }, "the agent called no tool"],
  ];
  await Promise.all(
    cases.map(async ([env, why]) => {
      const { command, read } = await recorded();
      const message = await failsAgy({ command, env });
      expect(message).toContain(
        "Orbit couldn't prove that Antigravity's guard hook is running, so it won't start the session",
      );
      expect(message).toContain(why);
      const { pid } = await read();
      for (let i = 0; i < 100 && alive(pid); i++) await Bun.sleep(50);
      expect(alive(pid)).toBe(false);
    }),
  );
});

test("antigravity: a line in the hook's evidence that isn't JSON fails the start like a missing proof", async () => {
  const dir = tempDir("orbit-log-");
  initLog(dir, {}, join(dir, "log.jsonl"));
  onTestFinished(stopLog);
  const { command, read } = await recorded();
  // The hook's refusal is in the evidence too, before the bad line.
  const e = await startAgy({ command, env: { FAKE_HOOK: "garble" }, task: "T-garble" }).then(
    () => undefined,
    (e) => e,
  );
  expect(e).toBeInstanceOf(GuardError);
  expect(e.message).toContain(
    "Orbit couldn't prove that Antigravity's guard hook is running, so it won't start the session: the hook's record couldn't be read",
  );
  const { pid } = await read();
  await pollUntil(() => !alive(pid));
  expect(alive(pid)).toBe(false);
  flushLog();
  const lines = await events_of(join(dir, "log.jsonl"));
  expect(lines.some((l) => l.task === "T-garble" && l.event === "guard_unproven")).toBe(true);
});

test("antigravity: a model that calls no tool is asked once more, and a usage limit in the check stays a usage limit", async () => {
  const { events } = await startAgy({ env: { FAKE_HOOK: "shy" } });
  expect(events.map((e) => e.kind)).toEqual(["tokens", "tokens"]);
  const limit = await startAgy({ env: { FAKE_HOOK: "limit" } }).then(
    () => undefined,
    (e) => e,
  );
  expect(limit).toBeInstanceOf(UsageLimitError);
});

const QUOTA =
  "⚠ Individual quota reached. Please upgrade your subscription to increase your limits. Resets in 1h8m14s.";

test("antigravity: a turn that ends with the quota message is a usage limit, and one that only mentions it isn't", async () => {
  const { session, events } = await startAgy();
  const limited = async (prompt: string) => {
    const e = await session.prompt(prompt).then(
      () => undefined,
      (e) => e,
    );
    expect(e).toBeInstanceOf(UsageLimitError);
    return e.message;
  };
  const said = "Antigravity usage limit: " + QUOTA.slice(2);
  expect(await limited("reply:" + QUOTA)).toBe(said);
  expect(await limited("reply:" + QUOTA.slice(2))).toBe(said);
  expect(await limited("reply:" + QUOTA.replace(" Resets in 1h8m14s.", ""))).toBe(
    said.replace(" Resets in 1h8m14s.", ""),
  );
  expect(await limited("reply:I'll read the diff.\n" + QUOTA)).toBe(said);
  expect(await limited("tool-reply:" + QUOTA.slice(2))).toBe(said);
  expect(events.some((e) => e.kind === "error")).toBe(false);
  await session.prompt(`reply:The test covers "${QUOTA}".`);
});

test("antigravity: the quota message in the guard check is a usage limit, and any other answer is still refused", async () => {
  const { command, read } = await recorded();
  const limit = await startAgy({ command, env: { FAKE_HOOK: "quota", FAKE_SAYS: QUOTA } }).then(
    () => undefined,
    (e) => e,
  );
  expect(limit).toBeInstanceOf(UsageLimitError);
  expect(limit.message).toBe("Antigravity usage limit: " + QUOTA.slice(2));
  const { pid } = await read();
  for (let i = 0; i < 100 && alive(pid); i++) await Bun.sleep(50);
  expect(alive(pid)).toBe(false);
  const refused = await startAgy({ env: { FAKE_HOOK: "quota", FAKE_SAYS: "I can't do that." } }).then(
    () => undefined,
    (e) => e,
  );
  expect(refused).not.toBeInstanceOf(UsageLimitError);
  expect(refused).toBeInstanceOf(GuardError);
  expect(limit).not.toBeInstanceOf(GuardError);
  expect(refused.message).toContain(
    "Orbit couldn't prove that Antigravity's guard hook is running, so it won't start the session: the agent called no tool, so there was nothing for the hook to refuse.",
  );
});

test("antigravity: permission is given for Orbit's own tools and refused for edits, commands and other servers", async () => {
  const { session, text, events } = await startAgy();
  const ask = async (call: object, how = "perm-full") => {
    events.length = 0;
    await session.prompt(`${how}:${JSON.stringify(call)}`);
    return JSON.parse(text().replace("outcome:", "")).optionId;
  };
  const mcp = (ServerName: string, ToolName = "submit_verdict") => ({
    title: `MCP Tool ${ToolName}`,
    kind: "execute",
    name: "call_mcp_tool",
    rawInput: { Arguments: {}, ServerName, ToolName },
  });
  expect(await ask(mcp("orbit"))).toBe("allow");
  expect(
    await ask({
      title: "Run mcp_orbit_submit_verdict",
      kind: "other",
      name: "mcp_orbit_submit_verdict",
      rawInput: { verdict: "approve" },
    }),
  ).toBe("allow");
  expect(await ask(mcp("files", "write"))).toBe("reject");
  expect(await ask({ title: "Run mcp_files_write", kind: "other", name: "mcp_files_write", rawInput: {} })).toBe(
    "reject",
  );
  expect(
    await ask({ title: "File a.ts", kind: "edit", name: "write_file", rawInput: { Path: "a.ts", Content: "x" } }),
  ).toBe("reject");
  expect(await ask({ title: "ls", kind: "execute", name: "run_command", rawInput: { CommandLine: "ls" } })).toBe(
    "reject",
  );
  // Naming Orbit in a command's input doesn't make it Orbit's tool.
  expect(
    await ask({
      title: "ls",
      kind: "execute",
      name: "run_command",
      rawInput: { CommandLine: "ls", ServerName: "orbit", ToolName: "submit_verdict" },
    }),
  ).toBe("reject");
});

test("antigravity: every role but a reviewer is refused before a process starts", async () => {
  for (const role of ["orchestrator", "spec", "research", "design", "implement", "report", undefined]) {
    const { command, ran } = await recorded();
    const message = await failsAgy({ role, command });
    expect(message, role).toContain("Antigravity can only review");
    expect(message).toContain("no edits and no shell");
    expect(await ran()).toBe(false);
  }
});
