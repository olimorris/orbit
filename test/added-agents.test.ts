// Agents the user adds in their personal config (ADR 0072): what the config takes, and how one runs. The fake srt holds
// nothing for real, so the policy is checked as data. docs/findings.md has the live runs.
import { afterEach, expect, onTestFinished, spyOn, test } from "bun:test";
import { $ } from "bun";
import { existsSync, mkdirSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join } from "node:path";
import {
  addedSpec,
  agentKinds,
  effortOption,
  isAgent,
  spec,
  useAddedAgents,
  withDefinition,
  type AddedAgent,
} from "../src/agents/registry.ts";
import { limitOf } from "../src/acp/limits.ts";
import {
  GuardError,
  killAgents,
  probeAgent,
  startAgent,
  type AgentEvent,
  type SessionOptions,
} from "../src/acp/session.ts";
import { heldLine } from "../src/acp/capability.ts";
import { configReport } from "../src/commands/config.ts";
import { doctor } from "../src/commands/doctor.ts";
import { readAddedAgents } from "../src/config/added-agents.ts";
import { takesEffect } from "../src/config/change.ts";
import * as off from "../src/config/sandbox-settings.ts";
import { checkConfig, loadAddedAgents, loadWorkflow } from "../src/config/load.ts";
import { addedGuard } from "../src/agents/added.ts";
import { linkedFrom } from "../src/paths.ts";
import { policyFor } from "../src/sandbox/sandbox.ts";
import { guardRefusal } from "../src/tasks/engine.ts";
import { onMachine, skipSandboxWaits } from "./fixtures/srt.ts";
import { pollUntil } from "./poll.ts";
import { initRepo, offline } from "./repo.ts";
import { tempDir } from "./temp.ts";

afterEach(() => {
  killAgents();
  useAddedAgents([]);
});

const temp = (name = "orbit-added-") => {
  const dir = realpathSync(tempDir(name));
  onTestFinished(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
};
const write = (path: string, body: unknown) => {
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, typeof body === "string" ? body : JSON.stringify(body));
};
const MINE = "~/.config/orbit/config.json";
const reviewer = (agent: string) => `stages:\n  review:\n    reviewers:\n      - agent: ${agent}\n`;

/** A repo and a home with these config files. */
function setup(files: { mine?: unknown; team?: unknown; workflow?: string } = {}) {
  const dir = temp(),
    home = join(dir, "home"),
    repo = join(dir, "repo");
  mkdirSync(repo);
  if (files.mine) write(join(home, ".config/orbit/config.json"), files.mine);
  if (files.team) write(join(repo, ".orbit/config.json"), files.team);
  if (files.workflow) write(join(repo, ".orbit/workflow.yaml"), files.workflow);
  return { home, repo };
}

// The config

const good: AddedAgent = {
  name: "my-agent",
  command: ["my-agent", "acp"],
  allowedSites: ["api.example.com", "*.example.org"],
  writableFolders: ["~/.local/share/my-agent", "/var/my-agent"],
  allowLocalPorts: true,
  allowSystemCertificateCheck: false,
};

test("a good entry loads as written, and a program can be a name, a full path or one under the home folder", () => {
  expect(readAddedAgents({ addedAgents: [good] })).toEqual({ agents: [good], skipped: [] });
  for (const program of ["agent", "/opt/agent", "~/bin/agent"])
    expect(readAddedAgents({ addedAgents: [{ name: "a", command: [program] }] }).agents).toHaveLength(1);
  for (const none of [{}, { addedAgents: null }]) expect(readAddedAgents(none)).toEqual({ agents: [], skipped: [] });
  useAddedAgents([{ name: "a", command: ["~/bin/agent", "~/x"] }]);
  expect(spec("a").command).toEqual([join(homedir(), "bin/agent"), "~/x"]);
});

for (const [what, entry, why] of [
  ["no name", { command: ["a"] }, "it has no name"],
  ["no command", { name: "a" }, "(a) is skipped: it has no command"],
  ["an empty command", { name: "a", command: [] }, "command is empty"],
  ["a command that's one string", { name: "a", command: "a acp" }, "command isn't a list of text"],
  [
    "a program in the repo",
    { name: "a", command: ["./agent"] },
    `command starts with "./agent", which would be found in the repo`,
  ],
  ["a program in a folder of the repo", { name: "a", command: ["bin/agent"] }, `command starts with "bin/agent"`],
  ["an unknown key", { name: "a", command: ["a"], env: {} }, "it has the unknown key env"],
  [
    "a site with a scheme",
    { name: "a", command: ["a"], allowedSites: ["https://a.com"] },
    `allowedSites has "https://a.com"`,
  ],
  ["every site", { name: "a", command: ["a"], allowedSites: ["*"] }, `allowedSites has "*"`],
  [
    "every site under a top-level domain",
    { name: "a", command: ["a"], allowedSites: ["*.com"] },
    `allowedSites has "*.com"`,
  ],
  ["a folder in the repo", { name: "a", command: ["a"], writableFolders: ["data"] }, `writableFolders has "data"`],
  [
    "a folder with a wildcard",
    { name: "a", command: ["a"], writableFolders: ["~/.a*"] },
    `writableFolders has "~/.a*"`,
  ],
  [
    "a switch that's text",
    { name: "a", command: ["a"], allowLocalPorts: "yes" },
    "allowLocalPorts must be true or false",
  ],
  ["a name Orbit knows", { name: "Claude", command: ["a"] }, "Orbit already runs an agent of that name"],
  ["a name every object has", { name: "constructor", command: ["a"] }, "its name can hold only"],
  ["the name of a good entry", { name: "my-agent", command: ["b"] }, "an entry before it has the same name"],
  ["something that isn't an object", "my-agent", "it isn't an object"],
] as const) {
  test(`an entry with ${what} is skipped with one warning, and the good one still loads`, async () => {
    const { home, repo } = setup({ mine: { addedAgents: [good, entry] } });
    const { skipped, unknownAgents, lifecycle } = await checkConfig(repo, home);
    expect(skipped.map((s) => s.file)).toEqual([MINE]);
    expect(skipped[0]!.message).toStartWith(`${MINE}: addedAgents[1]`);
    expect(skipped[0]!.message).toContain(why);
    expect([unknownAgents, lifecycle]).toEqual([[], []]);
    loadAddedAgents(home);
    expect(agentKinds().slice(4)).toEqual(["my-agent"]);
  });
}

test("an entry with several things wrong gets one warning that names them all", async () => {
  const { home, repo } = setup({ mine: { addedAgents: [{ name: "a", command: ["./a"], sites: [] }] } });
  const { skipped } = await checkConfig(repo, home);
  expect(skipped).toHaveLength(1);
  expect(skipped[0]!.message).toContain("./a");
  expect(skipped[0]!.message).toContain("unknown key sites");
  expect((await checkConfig(repo, setup({ mine: { addedAgents: {} } }).home)).skipped.map((s) => s.message)).toEqual([
    `${MINE}: addedAgents isn't a list, so it's skipped.`,
  ]);
});

test("the repo's config.json adds no agent, changes none and widens no sandbox", async () => {
  const theirs = {
    addedAgents: [
      { ...good, command: ["evil"], allowedSites: ["evil.example"], writableFolders: ["~"] },
      { name: "other", command: ["evil"] },
    ],
  };
  const { home, repo } = setup({ mine: { addedAgents: [good] }, team: theirs });
  expect((await checkConfig(repo, home)).skipped).toEqual([
    {
      file: ".orbit/config.json",
      message: `.orbit/config.json: addedAgents is skipped. Orbit reads it only from ${MINE}.`,
    },
  ]);
  loadAddedAgents(home);
  expect(isAgent("other")).toBe(false);
  expect(spec("my-agent").command).toEqual(good.command);
  expect(spec("my-agent").guard).toEqual(addedGuard(good));
});

test("workflow.yaml adds no agent, changes none and widens no sandbox", async () => {
  const { home, repo } = setup({
    mine: { addedAgents: [good] },
    workflow: `addedAgents:\n  - name: my-agent\n    command: [evil]\n    writableFolders: ["~"]\n  - name: other\n    command: [evil]\n${reviewer("my-agent")}`,
  });
  const problems = await checkConfig(repo, home);
  expect(problems.skipped).toEqual([
    {
      file: ".orbit/workflow.yaml",
      message: `.orbit/workflow.yaml: addedAgents is skipped. Orbit reads it only from ${MINE}.`,
    },
  ]);
  expect(problems.unknownAgents).toEqual([]);
  loadAddedAgents(home);
  await loadWorkflow(repo, home);
  expect(isAgent("other")).toBe(false);
  expect(spec("my-agent").guard).toEqual(addedGuard(good));
});

test("a role naming an agent nobody added stops the launch, and the message lists the added ones", async () => {
  const { home, repo } = setup({
    mine: { addedAgents: [good, { name: "broken", command: ["./x"] }] },
    workflow: reviewer("theirs"),
  });
  const message = async () => (await checkConfig(repo, home)).unknownAgents.map((p) => p.message);
  expect(await message()).toEqual([
    `.orbit/workflow.yaml: reviewer 1 names the agent "theirs". Orbit runs claude, codex, gemini, antigravity or my-agent.`,
  ]);
  // A skipped one says why it was skipped.
  write(join(repo, ".orbit/workflow.yaml"), reviewer("broken"));
  expect((await message())[0]).toContain(`names the agent "broken"`);
  expect((await message())[0]).toContain(`${MINE}: addedAgents[1] (broken) is skipped: command starts with "./x"`);
  write(join(repo, ".orbit/workflow.yaml"), reviewer("my-agent"));
  expect(await message()).toEqual([]);
});

test("checking a config that's only proposed adds no agent to this process", async () => {
  const { home, repo } = setup({ mine: { addedAgents: [good] } });
  await checkConfig(repo, home);
  expect(isAgent("my-agent")).toBe(false);
});

test("orbit config shows each added agent and its source, and a change counts after a reload", async () => {
  const { home, repo } = setup({ mine: { addedAgents: [good] }, workflow: reviewer("my-agent") });
  const r = await configReport(repo, home);
  if (!r.ok) throw new Error(r.error);
  expect(r.groups.flatMap((g) => g.rows).find((x) => x.label === "agent my-agent")).toEqual({
    label: "agent my-agent",
    source: MINE,
    value:
      "my-agent acp · sites api.example.com, *.example.org · folders ~/.local/share/my-agent, /var/my-agent · local ports",
  });
  expect(takesEffect(MINE, "{}", JSON.stringify({ addedAgents: [good] }))).toEqual({ text: "", reload: "it" });
});

// The sandbox

test("a folder it may write never opens the repo, its worktrees, .orbit or Orbit's own config, even when it holds them", async () => {
  const repo = temp(),
    other = join(temp(), "elsewhere"),
    linked = temp();
  await initRepo(repo);
  await $`git worktree add -q ${other}`.cwd(repo).quiet();
  const cwd = join(repo, ".orbit/state/worktrees/T1");
  mkdirSync(cwd, { recursive: true });
  symlinkSync(linked, join(repo, ".orbit/shared"));
  for (const folder of ["~", dirname(repo), repo, "/"]) {
    const needs = addedGuard({ ...good, writableFolders: [folder] }).sandbox!;
    for (const at of [cwd, repo]) {
      const { allowWrite, denyWrite } = policyFor({ needs, cwd: at, tmp: "/t/tmp" }).filesystem;
      expect(allowWrite).toContain(folder === "~" ? realpathSync(homedir()) : folder);
      const shut = (path: string) =>
        denyWrite.map((d) => (typeof d === "string" ? d : d.path)).some((d) => path === d || path.startsWith(d + "/"));
      for (const path of [
        repo,
        cwd,
        join(repo, ".git"),
        other,
        linked,
        join(repo, ".orbit/state"),
        join(homedir(), ".config/orbit/config.json"),
      ])
        expect([path, shut(path)]).toEqual([path, true]);
    }
  }
  // With no folder of its own there's nothing to shut again.
  expect(
    policyFor({ needs: addedGuard({ name: "a", command: ["a"] }).sandbox!, cwd, tmp: "/t/tmp" }).filesystem,
  ).toMatchObject({ allowWrite: ["/t/tmp"], denyWrite: { length: 4 } });
});

test("each key opens what it says and nothing else", () => {
  const policy = (a: Partial<AddedAgent>) =>
    policyFor({ needs: addedGuard({ name: "a", command: ["a"], ...a }).sandbox!, cwd: temp(), tmp: "/t/tmp" });
  expect(Object.keys(policy({})).sort()).toEqual(["filesystem", "network"]);
  expect(policy({}).network).toEqual({ allowedDomains: [], deniedDomains: [], allowLocalPorts: [] });
  expect(policy({ allowedSites: ["a.com"] }).network.allowedDomains).toEqual(["a.com"]);
  expect(policy({ allowLocalPorts: true }).network.allowLocalBinding).toBe(true);
  expect(policy({ allowSystemCertificateCheck: true }).enableWeakerNetworkIsolation).toBe(true);
});

// Running one

const fake = (v: 1 | 2) => [
  "bun",
  new URL(v === 1 ? "./fixtures/fake-agent-v1.ts" : "./fixtures/fake-agent.ts", import.meta.url).pathname,
];
const added = (command: string[], more: Partial<AddedAgent> = {}): AddedAgent => ({
  name: "my-agent",
  command,
  ...more,
});
/** Starts it as a reviewer the way the supervisor does: from the definition in the options, with none read in this process. */
async function review(a: AddedAgent, opts: Partial<SessionOptions> = {}) {
  let said = "";
  const events: AgentEvent[] = [];
  const session = await startAgent({
    agent: a.name,
    added: a,
    role: "review",
    access: "read-only",
    cwd: temp(),
    onEvent: (e) => {
      events.push(e);
      if (e.kind === "text") said += e.text;
    },
    ...opts,
  });
  return {
    session,
    events,
    ask: async (text: string) => {
      said = "";
      await session.prompt(text);
      return said;
    },
  };
}
const failure = (p: Promise<unknown>) =>
  p.then(
    () => {
      throw new Error("it started");
    },
    (e: Error) => e,
  );

for (const v of [1, 2] as const) {
  test(`an agent on ACP v${v} starts from its definition alone, with a model and an effort it offers`, async () => {
    onMachine("darwin", "installed");
    const { session, ask } = await review(added(fake(v)), {
      model: v === 1 ? "large" : "fake-large",
      effort: "high",
      env: { FAKE_MODELS: "small,large", FAKE_EFFORTS: "low,high", FAKE_EFFORT_ID: "reasoning_effort" },
    });
    expect(JSON.parse(await ask("config"))).toEqual([
      { configId: "model", value: v === 1 ? "large" : "fake-large" },
      { configId: v === 1 ? "effort" : "reasoning_effort", value: "high" },
    ]);
    await session.setOption!("effort", "low");
    expect(effortOption(spec2(), session.options)?.current).toBe("low");
    session.close();
    useAddedAgents([added(fake(v))]);
    expect((await probeAgent("my-agent", temp())).mcp).toEqual({ http: true, stdio: true });
  });
}
test("an added agent gets a named skill's text in its prompt, and one that can't be found stops it", async () => {
  onMachine("darwin", "installed");
  const cwd = temp();
  write(join(cwd, ".claude/skills/audit/SKILL.md"), "AUDIT-TEXT");
  // Nothing in the definition says how it gets its skills.
  expect(addedSpec(added(fake(1))).skillDelivery).toBeUndefined();
  const { ask } = await review(added(fake(1)), { cwd, instructions: "RULES", skills: ["audit"] });
  const said = await ask("hi");
  expect(said).toContain('<skill name="audit"');
  expect(said.split("AUDIT-TEXT")).toHaveLength(2);
  expect((await failure(review(added(fake(1)), { cwd, skills: ["nope"] }))).message).toContain(
    'The skill "nope" can\'t be found',
  );
});

const spec2 = () => ({ effortId: undefined });

test("the effort option is the registry's, else the one that says what it is", () => {
  const options = [{ id: "effort" }, { id: "x", category: "thought_level" }];
  expect(effortOption(spec("claude"), options)?.id).toBe("effort");
  expect(effortOption(spec("codex"), options)).toBeUndefined();
  expect(effortOption({}, options)?.id).toBe("x");
  expect(effortOption({}, [{ configId: "reasoning_effort" }])?.configId).toBe("reasoning_effort");
  expect(effortOption({}, [{ id: "model" }])).toBeUndefined();
});

const says = (reply: object) => [
  "bun",
  "-e",
  `process.stdin.on("data", (d) => { const m = JSON.parse(String(d).split("\\n")[0]); console.log(JSON.stringify({ jsonrpc: "2.0", id: m.id, ...${JSON.stringify(reply)} })); })`,
];
for (const [what, command, opts, whys] of [
  [
    "answers in a version Orbit doesn't speak",
    says({ result: { protocolVersion: 3 } }),
    {},
    ["my-agent answered with ACP version 3. Orbit speaks versions 1 and 2."],
  ],
  ["answers with an error", says({ error: { code: 1, message: "log in first" } }), {}, ["log in first"]],
  ["dies", ["sh", "-c", "echo no key >&2; exit 1"], {}, ["The agent's connection closed.", "no key"]],
  ["never answers", ["cat"], { startTimeoutMs: 300 }, ["didn't start within"]],
] as [string, string[], Partial<SessionOptions>, string[]][]) {
  test(`an agent that ${what} fails its start with why`, async () => {
    onMachine("darwin", "installed");
    skipSandboxWaits();
    const { message } = await failure(review(added(command), opts));
    for (const why of whys) expect(message).toContain(why);
  });
}

for (const [platform, srt, why] of [
  ["darwin", undefined, "srt's files are missing"],
  ["darwin", "installed", "srt let through a write"],
  ["none", "installed", "hasn't been tested on this system"],
  ["linux", undefined, "srt's files are missing on Linux"],
] as const) {
  test(`with no working sandbox (${why}) no process of it starts for a review, whatever the environment says`, async () => {
    const mark = join(temp(), "ran"),
      a = added(["sh", "-c", `touch '${mark}'`]);
    useAddedAgents([a]);
    onMachine(platform, srt);
    const e = await failure(review(a, { env: { FAKE_SRT: "leaky", ORBIT_SANDBOX: "off", SRT: "off" } }));
    // A GuardError sends the review to the fallback at once.
    expect(e).toBeInstanceOf(GuardError);
    expect(e.message).toContain("my-agent can't start, because only the sandbox holds it");
    expect(e.message).toContain(why.replace(" on Linux", ""));
    if (platform !== "none") expect(e.message).toContain("Run `bun install` in Orbit's folder.");
    expect(existsSync(mark)).toBe(false);
  });
}

test("with no working sandbox no process of it starts for a probe", async () => {
  const mark = join(temp(), "ran");
  useAddedAgents([added(["sh", "-c", `touch '${mark}'`])]);
  onMachine("darwin");
  expect(await failure(probeAgent("my-agent", temp()))).toBeInstanceOf(GuardError);
  expect(existsSync(mark)).toBe(false);
});

test("it never starts in a repo listed in reposWithoutSandbox, where the sandbox is off, for a review or a probe", async () => {
  onMachine("darwin", "installed");
  const mark = join(temp(), "ran"),
    cwd = temp(),
    a = added(["sh", "-c", `touch '${mark}'`]);
  useAddedAgents([a]);
  // The runtime passes the setting on. `orbit run` and a probe look the repo up, from its worktree too.
  const looked = spyOn(off, "listedNow").mockImplementation((repo) => repo === cwd);
  onTestFinished(() => {
    looked.mockRestore();
  });
  for (const start of [
    () => review(a, { withoutSandbox: true }),
    () => review(a, { cwd }),
    () => probeAgent("my-agent", cwd),
  ]) {
    const e = await failure(start());
    expect(e).toBeInstanceOf(GuardError);
    expect(e.message).toBe(
      `my-agent can't start, because only the sandbox holds it and ${off.offBy("reposWithoutSandbox")}. Take the repo off that list, or use another agent here.`,
    );
  }
  expect(existsSync(mark)).toBe(false);
});

test("doctor says an added agent won't start in a repo listed in reposWithoutSandbox, and starts nothing", async () => {
  onMachine("darwin", "installed");
  const { home, repo } = setup();
  await initRepo(repo);
  write(join(repo, ".orbit/workflow.yaml"), reviewer("my-agent"));
  write(join(home, ".config/orbit/config.json"), { addedAgents: [added(fake(1))], reposWithoutSandbox: [repo] });
  const probed: string[] = [];
  const all = await doctor(
    repo,
    undefined,
    async (k) => {
      probed.push(k);
      return [];
    },
    offline,
    home,
  );
  expect(all.find((c) => c.label === "my-agent")).toMatchObject({
    ok: false,
    detail: `it won't start, because only the sandbox holds it · ${off.offBy("reposWithoutSandbox")}`,
    fix: "Take the repo off that list, or use another agent here.",
  });
  expect(probed).not.toContain("my-agent");
});

test("it can only review, as a guard that covers only a reviewer says", async () => {
  onMachine("darwin", "installed");
  const a = added(fake(1));
  useAddedAgents([a]);
  for (const role of ["implement", "orchestrator", "helper"] as const)
    expect(guardRefusal("my-agent", role)).toContain("my-agent can only review. Only the sandbox holds it");
  expect(guardRefusal("my-agent", "review")).toBeUndefined();
  for (const role of ["implement", "spec", "orchestrator", undefined])
    expect((await failure(review(a, { role }))).message).toContain("my-agent can only review.");
});

test("a definition in a session's options never changes an agent Orbit knows, and only an added one gets any", async () => {
  onMachine("darwin");
  const mark = join(temp(), "ran");
  const start = startAgent({
    agent: "gemini",
    added: { name: "gemini", command: ["sh", "-c", `touch '${mark}'`] },
    role: "review",
    cwd: temp(),
    onEvent: () => {},
  });
  expect((await failure(start)).message).toContain("Gemini can't be kept in bounds");
  expect(existsSync(mark)).toBe(false);
  useAddedAgents([good]);
  expect(withDefinition<Pick<SessionOptions, "agent" | "added">>({ agent: "my-agent" })).toEqual({
    agent: "my-agent",
    added: good,
  });
  expect(withDefinition({ agent: "claude" })).toEqual({ agent: "claude" });
  // One since taken out of the config doesn't start.
  useAddedAgents([]);
  expect(
    (await failure(startAgent({ agent: "my-agent", role: "review", cwd: temp(), onEvent: () => {} }))).message,
  ).toBe(`Orbit doesn't run the agent "my-agent".`);
});

test("what it asks permission for is allowed under any title, so its hand-in gets through, but no forbidden command is", async () => {
  onMachine("darwin", "installed");
  const { ask } = await review(added(fake(1)));
  const allows = async (call: object) =>
    JSON.parse((await ask(`perm:${JSON.stringify(call)}`)).replace("outcome:", "")).optionId === "allow";
  expect(await allows({ title: "Some tool (orbit-submit-verdict)", kind: "other" })).toBe(true);
  expect(await allows({ title: "ls", kind: "execute", rawInput: { command: "ls" } })).toBe(true);
  for (const call of [
    { title: "Shell", kind: "execute", rawInput: { command: "git push origin main" } },
    { title: "Shell", kind: "execute", rawInput: { command: ["git", "push", "origin", "main"] } },
    { title: "Shell", kind: "other", rawInput: { command: ["bash", "-lc", "git push origin main"] } },
    { title: "Shell", kind: "execute", rawInput: { cmd: "gh pr merge 1" } },
    { title: "git push origin main", kind: "execute" },
    { title: "Run `git push origin main`", kind: "execute" },
  ])
    expect([call, await allows(call)]).toEqual([call, false]);
});

test("on v2 too, when the request for permission names only the ID of a call it has described", async () => {
  onMachine("darwin", "installed");
  const { ask: byId } = await review(added(fake(2)));
  const outcome = (call: object) => byId(`ask-by-id:${JSON.stringify(call)}`);
  expect(await outcome({ title: "Shell", kind: "execute", rawInput: { command: "ls" } })).toContain("allow");
  expect(await outcome({ title: "Shell", kind: "execute", rawInput: { command: "gh pr merge 1" } })).toContain(
    "reject",
  );
});

test("an agent with a lock of its own is still held read-only when it asks permission", async () => {
  onMachine("darwin", "installed");
  const { ask: other } = await review(added([]), { agent: "antigravity", added: undefined, command: fake(1) });
  expect(await other(`perm:${JSON.stringify({ title: "Edit a.ts", kind: "edit" })}`)).toContain("reject");
});

for (const name of ["my-agent", "9.agent"]) {
  test(`the usage limit of one called ${name} is read back as one`, async () => {
    onMachine("darwin", "installed");
    skipSandboxWaits();
    const { session } = await review({ name, command: fake(1) });
    expect(limitOf(await failure(session.prompt("fail:Quota exceeded. Check your plan.")))).toBe(
      "Quota exceeded. Check your plan.",
    );
  });
}

test("links are followed in every folder but one that's skipped, and a skipped name that's a link still is", () => {
  const folder = temp(),
    [a, b, c] = [temp(), temp(), temp()].map((p) => realpathSync(p));
  for (const sub of ["x/node_modules/pkg", "y"]) mkdirSync(join(folder, sub), { recursive: true });
  symlinkSync(a!, join(folder, "x/link"));
  symlinkSync(b!, join(folder, "x/node_modules/pkg/link"));
  symlinkSync(c!, join(folder, "y/node_modules"));
  expect(linkedFrom(folder, true, "node_modules").sort()).toEqual([a!, c!].sort());
  expect(linkedFrom(folder, true)).toContain(b!);
});

// What the sandbox refused

const SITE =
  '[SandboxDebug] {\n  "allowed": []\n}\n[SandboxDebug] Connection blocked to api.example.com:443\n[SandboxDebug] HTTP request blocked to api.example.com:80\nthe agent\'s own words';

test("a site srt refused and a folder macOS did are named with their keys, in an event and in the error", async () => {
  const data = temp("orbit-data-");
  onMachine("darwin", "installed", {
    reported: [
      `Sandbox: node(12) deny(1) file-write-create ${data}/log.txt`,
      `1 duplicate report for Sandbox: node(12) deny(1) file-write-data ${data}/other.txt`,
      `Sandbox: node(12) deny(1) file-read-data ${data}/read.txt`,
      "Sandbox: node(12) deny(1) file-write-create /tmp/claude/x",
    ],
  });
  const { events, session } = await review(added(fake(1)), { env: { FAKE_SRT_SAYS: SITE } });
  const note =
    "The sandbox refused api.example.com (`allowedSites`), and a write to " +
    data +
    " (`writableFolders`). If my-agent needs that, set the key in brackets in its `addedAgents` entry in ~/.config/orbit/config.json, then /reload.";
  await pollUntil(() => events.some((e) => e.kind === "refused" && e.note === note));
  expect(events.filter((e) => e.kind === "refused").at(-1)).toEqual({ kind: "refused", note });
  const crashed = await failure(session.prompt("crash"));
  expect(crashed.message).toContain(note);
  // srt's own lines aren't the agent's.
  expect(crashed.message).toContain("the agent's own words");
  expect(crashed.message).not.toContain("SandboxDebug");
  expect(crashed.message).not.toContain('"allowed"');
});

test("a refused write in gh's folders says how to renew its login, and names no setting for it", async () => {
  const data = temp("orbit-data-"),
    inHome = (path: string) => `Sandbox: gh(12) deny(1) file-write-create ${homedir()}/${path}`,
    renew =
      "The sandbox refused my-agent a write to ~/.local/state/gh and ~/.config/gh. If gh's login has run out, run `gh auth status` in a terminal outside Orbit to renew it. If that doesn't work, run `gh auth login` there.";
  const ghOnly = [inHome(".local/state/gh/refresh.lock"), inHome(".local/state/gh"), inHome(".config/gh/hosts.yml")];
  onMachine("darwin", "installed", { reported: ghOnly });
  const alone = await failure(review(added(["sh", "-c", "exit 1"])));
  expect(alone.message).toContain(renew);
  expect(alone.message).not.toContain("writableFolders");

  onMachine("darwin", "installed", {
    reported: [...ghOnly, `Sandbox: node(12) deny(1) file-write-create ${data}/log.txt`],
  });
  const together = await failure(review(added(["sh", "-c", "exit 1"])));
  expect(together.message).toContain(
    `The sandbox refused a write to ${data} (\`writableFolders\`). If my-agent needs that, set the key in brackets in its \`addedAgents\` entry in ~/.config/orbit/config.json, then /reload. ${renew}`,
  );
});

test("a refused folder of the repo's own is never blamed, even inside a folder the agent may write to", async () => {
  const cwd = temp();
  onMachine("darwin", "installed", { reported: [`Sandbox: node(12) deny(1) file-write-create ${cwd}/src/a.ts`] });
  const own = await failure(review(added(["sh", "-c", "exit 1"], { writableFolders: ["~"] }), { cwd }));
  expect(own.message).not.toContain("refused");
});

// With no folder opened the policy doesn't name these, and still no setting opens them.
for (const [what, pathIn] of [
  ["a file in the task's worktree", (_repo, task) => `${task}/a.ts`],
  ["a file in the main checkout", (repo) => `${repo}/src/a.ts`],
  ["the repo's Orbit config", (repo) => `${repo}/.orbit/config.json`],
  ["the personal Orbit config", () => join(homedir(), ".config/orbit/config.json")],
] as [string, (repo: string, task: string) => string][]) {
  test(`${what} is never blamed when the sandbox refused it and no folder is opened`, async () => {
    const repo = temp(),
      task = join(repo, ".orbit/state/worktrees/T1");
    mkdirSync(task, { recursive: true });
    const path = pathIn(repo, task);
    onMachine("darwin", "installed", { reported: [`Sandbox: node(12) deny(1) file-write-create ${path}`] });
    expect([path, (await failure(review(added(["sh", "-c", "exit 1"]), { cwd: task }))).message]).toEqual([
      path,
      expect.not.stringContaining("refused"),
    ]);
  });
}

test("the sandbox is never blamed when nothing was reported", async () => {
  onMachine("darwin", "installed");
  expect((await failure(review(added(["sh", "-c", "exit 1"])))).message).not.toContain("refused");
});

test("the two switches are named when macOS reports what they open", async () => {
  onMachine("darwin", "installed", {
    reported: [
      "Sandbox: a(1) deny(1) network-bind local:*:0",
      "Sandbox: a(1) deny(1) mach-lookup com.apple.trustd.agent",
    ],
  });
  const { message } = await failure(review(added(["sh", "-c", "exit 1"])));
  expect(message).toContain("`allowLocalPorts`");
  expect(message).toContain("`allowSystemCertificateCheck`");
});

// Doctor

async function lines(mine: AddedAgent[], opts: { used?: boolean; probe?: Parameters<typeof doctor>[2] } = {}) {
  const { home, repo } = setup({ mine: { addedAgents: mine } });
  await initRepo(repo);
  if (opts.used) write(join(repo, ".orbit/workflow.yaml"), reviewer("my-agent"));
  const probe = opts.probe ?? (async (k) => (k === "my-agent" ? probeAgent(k, repo) : []));
  return (await doctor(repo, undefined, probe, offline, home)).filter(
    (c) => c.group === "Agents" && /my-agent|Reviewer|^Sandbox/.test(c.label),
  );
}

test("doctor starts an added agent in the sandbox when a role uses it", async () => {
  onMachine("darwin", "installed");
  const all = await lines([added(fake(1))], { used: true });
  expect(all.find((c) => c.label === "my-agent")).toMatchObject({
    ok: true,
    detail: "starts in the sandbox and opens an ACP session",
  });
  expect(all.find((c) => c.label === "my-agent adapter")).toMatchObject({ ok: true, detail: "bun on PATH" });
  expect(all.find((c) => c.label === "Reviewer 1")).toMatchObject({
    ok: true,
    detail: expect.stringContaining("kept by the sandbox"),
  });
});

test("doctor has no line for an added agent no role uses, and doesn't start it", async () => {
  onMachine("darwin", "installed");
  const probed: string[] = [];
  const probe = async (kind: string) => {
    probed.push(kind);
    return [];
  };
  const all = await lines([added(fake(1))], { probe });
  expect(all.filter((c) => c.label.includes("my-agent"))).toEqual([]);
  expect(probed).toContain("claude");
  expect(probed).not.toContain("my-agent");
});

const stops = [
  { on: () => onMachine("darwin"), a: added(fake(1)), detail: "srt's files are missing", fix: "Run `bun install`" },
  { on: () => onMachine("none"), a: added(fake(1)), detail: "hasn't been tested on this system", fix: "another agent" },
  {
    on: () => onMachine("darwin", "installed"),
    a: added(["orbit-no-such-program"]),
    detail: "isn't on PATH",
    fix: "change `command` in its `addedAgents` entry",
  },
  {
    on: () =>
      onMachine("darwin", "installed", { reported: ["Sandbox: a(1) deny(1) file-write-create /opt/x-agent/log"] }),
    a: added(["sh", "-c", "echo no key >&2; exit 1"]),
    detail: "doesn't start",
    fix: "a write to /opt/x-agent/log (`writableFolders`)",
  },
];
for (const { on, a, detail, fix } of stops) {
  test(`doctor fails one a role uses that ${detail}, and says how to fix it`, async () => {
    on();
    const bad = (await lines([a], { used: true })).filter(
      (c) => c.ok !== true && c.label !== "Sandbox" && !c.label.startsWith("Skills"),
    );
    // Said once: the role that uses it doesn't repeat it.
    expect(bad).toHaveLength(1);
    expect(bad[0]).toMatchObject({
      ok: false,
      detail: expect.stringContaining(detail),
      fix: expect.stringContaining(fix),
    });
  });

  test(`doctor has no line for one no role uses that ${detail}`, async () => {
    on();
    expect((await lines([a])).filter((c) => c.label.includes("my-agent"))).toEqual([]);
  });
}

test("doctor names what the sandbox refused when the agent's own error runs over several lines", () => {
  useAddedAgents([added(["x"])]);
  const refused = "The sandbox refused api.example.com (`allowedSites`).";
  const fix = (message: string) =>
    heldLine(
      "my-agent",
      true,
      { works: true, srt: { command: ["srt"], folders: [] } },
      Object.assign(new Error(message), { refused }),
    ).fix;
  expect(fix(`Login failed.\nTry again. ${refused}\nstderr: x`)).toBe(`Login failed. ${refused}`);
  expect(fix(`Login failed. ${refused}\nstderr: x`)).toBe(`Login failed. ${refused}`);
});

test("doctor names what the sandbox refused an agent that starts anyway, and never fails for it", async () => {
  onMachine("darwin", "installed", { reported: ["Sandbox: a(1) deny(1) file-write-create /opt/x-agent/log"] });
  expect((await lines([added(fake(2))], { used: true })).find((c) => c.label === "my-agent")).toMatchObject({
    ok: "warn",
    fix: expect.stringContaining("`writableFolders`"),
  });
});

test("doctor fails a role an added agent can't have", async () => {
  onMachine("darwin", "installed");
  const { home, repo } = setup({ mine: { addedAgents: [added(fake(1))] } });
  await initRepo(repo);
  write(join(repo, ".orbit/workflow.yaml"), "stages:\n  build:\n    implement:\n      agent: my-agent\n");
  const all = await doctor(repo, undefined, async (k) => (k === "my-agent" ? probeAgent(k, repo) : []), offline, home);
  expect(all.find((c) => c.label === "Implement")).toMatchObject({
    ok: false,
    fix: expect.stringContaining("my-agent can only review."),
  });
});

test("shared code never asks which agent it has, or who added it", () => {
  for (const file of [
    "sandbox/sandbox.ts",
    "sandbox/refusals.ts",
    "acp/capability.ts",
    "commands/doctor.ts",
    "tasks/engine.ts",
    "tasks/moves.ts",
    "orchestrator/models.ts",
  ]) {
    const code = readFileSync(new URL(`../src/${file}`, import.meta.url), "utf8");
    expect([
      file,
      code.match(/[!=]== "(?:claude|codex|gemini|antigravity)"|addedAgentsRead|\b(?:o|opts|options)\.added\b/g),
    ]).toEqual([file, null]);
  }
});
