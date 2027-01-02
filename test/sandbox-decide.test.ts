// What src/sandbox/decide.ts decides for each role, a check and a probe (ADR 0094), with a fake srt. Then that doctor, the chat's
// warning and the sessions agree where they once didn't.
import { afterEach, expect, onTestFinished, spyOn, test } from "bun:test";
import { mkdirSync, readFileSync, realpathSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { spec, useAddedAgents, type AddedAgent, type AgentKind } from "../src/agents/registry.ts";
import { sandboxLine } from "../src/acp/capability.ts";
import { headlessEnv } from "../src/acp/session.ts";
import { doctor } from "../src/commands/doctor.ts";
import * as settings from "../src/config/sandbox-settings.ts";
import {
  decideSandbox,
  decideSandboxes,
  sandboxState,
  settingsForRole,
  type SandboxQuestion,
} from "../src/sandbox/decide.ts";
import * as sandbox from "../src/sandbox/sandbox.ts";
import * as systems from "../src/sandbox/systems.ts";
import { onMachine, skipSandboxWaits } from "./fixtures/srt.ts";
import { initRepo, offline } from "./repo.ts";
import { tempDir } from "./temp.ts";

afterEach(() => useAddedAgents([]));

const added: AddedAgent = { name: "my-agent", command: ["my-agent"], allowedSites: ["api.example.com"] };
const CLAUDE = ["api.anthropic.com"];
const DOCS = "docs.example.com";
const UNTESTED = "it hasn't been tested on this system yet";
const inList = (list: settings.SandboxList) => `this repo is in ${list} in ~/.config/orbit/config.json`;

/** Puts the repo in these lists, and allows these sites, for a caller that leaves the settings out. */
function personalConfig(listedIn: settings.SandboxList[], allowedSites: string[] | "any") {
  const lists = spyOn(settings, "listedNow").mockImplementation((_repo, list) => listedIn.includes(list!));
  const sites = spyOn(settings, "allowedSitesNow").mockReturnValue(allowedSites);
  onTestFinished(() => {
    lists.mockRestore();
    sites.mockRestore();
  });
}

/** Counts what tries srt, and what each was given. */
function watchChecks() {
  const checks = spyOn(systems, "checkSandbox");
  onTestFinished(() => checks.mockRestore());
  return checks;
}

type Row = {
  starts: string;
  agent?: AgentKind;
  listedIn?: settings.SandboxList[];
  allowed?: string[];
  platform?: "darwin" | "none";
  sites?: string[] | "any";
  outside?: { reason: string; why: string };
};
const both: settings.SandboxList[] = ["reposWithoutSandbox", "reposWithoutWorkerSandbox"];
const off = (list: settings.SandboxList) => ({
  reason: "off",
  why: inList(list),
  fix: "Take the repo off that list, or use another agent here.",
});
const LOOK_UP = ["orchestrator", "spec", "research", "design", "report", "helper"];

const rows: Row[] = [
  ...LOOK_UP.flatMap((starts): Row[] => [
    { starts, sites: "any" },
    { starts, allowed: [DOCS], sites: [...CLAUDE, DOCS] },
    { starts, listedIn: ["reposWithoutWorkerSandbox"], sites: "any" },
    { starts, listedIn: ["reposWithoutSandbox"], outside: off("reposWithoutSandbox") },
  ]),
  { starts: "review", sites: CLAUDE },
  { starts: "review", allowed: [DOCS], sites: CLAUDE },
  { starts: "review", listedIn: ["reposWithoutWorkerSandbox"], sites: CLAUDE },
  { starts: "review", listedIn: ["reposWithoutSandbox"], outside: off("reposWithoutSandbox") },
  { starts: "implement", sites: CLAUDE },
  { starts: "implement", allowed: [DOCS], sites: CLAUDE },
  { starts: "implement", listedIn: ["reposWithoutSandbox"], sites: CLAUDE },
  { starts: "implement", listedIn: ["reposWithoutWorkerSandbox"], outside: off("reposWithoutWorkerSandbox") },
  { starts: "check", sites: [] },
  { starts: "check", allowed: [DOCS], sites: [] },
  { starts: "check", listedIn: ["reposWithoutSandbox"], sites: [] },
  { starts: "check", listedIn: ["reposWithoutWorkerSandbox"], outside: off("reposWithoutWorkerSandbox") },
  // Its own lock holds it, so a probe never needs the sandbox.
  { starts: "probe", outside: { reason: "role", why: "a probe of this agent is never sandboxed" } },
  { starts: "probe", agent: "my-agent", sites: ["api.example.com"] },
  { starts: "probe", agent: "my-agent", allowed: [DOCS], sites: ["api.example.com"] },
  { starts: "probe", agent: "my-agent", listedIn: ["reposWithoutSandbox"], outside: off("reposWithoutSandbox") },
  { starts: "probe", agent: "my-agent", listedIn: ["reposWithoutWorkerSandbox"], sites: ["api.example.com"] },
  { starts: "review", agent: "my-agent", sites: ["api.example.com"] },
  { starts: "review", agent: "my-agent", listedIn: ["reposWithoutSandbox"], outside: off("reposWithoutSandbox") },
  // No sandbox settings comes before every other reason.
  ...["orchestrator", "review", "implement"].map(
    (starts): Row => ({
      starts,
      agent: "codex",
      listedIn: both,
      platform: "none",
      outside: { reason: "agent", why: "Orbit has no sandbox settings for Codex" },
    }),
  ),
  // An untested system comes before the user's own choice.
  ...["orchestrator", "review", "implement", "check"].flatMap((starts): Row[] => [
    { starts, platform: "none", outside: { reason: "platform", why: UNTESTED } },
    { starts, platform: "none", listedIn: both, outside: { reason: "platform", why: UNTESTED } },
  ]),
  { starts: "probe", agent: "my-agent", platform: "none", outside: { reason: "platform", why: UNTESTED } },
  { starts: "no such role", outside: { reason: "role", why: "a session with this role is never sandboxed" } },
  { starts: "constructor", outside: { reason: "role", why: "a session with this role is never sandboxed" } },
];

function question({ starts, agent = "claude" }: Row): SandboxQuestion {
  const cwd = "/code/app";
  if (starts === "check") return { kind: "check", cwd };
  if (starts === "probe") return { kind: "probe", agent: spec(agent), cwd };
  return { kind: "session", role: starts, agent: spec(agent), cwd };
}

const rowName = ({ starts, agent = "claude", listedIn = [], allowed, platform = "darwin" }: Row) =>
  `${starts} on ${agent}, in ${listedIn.join(" and ") || "no list"}, allowed ${allowed ?? "any site"}, on ${platform}`;

test.each(rows.map((row) => [rowName(row), row] as const))("%s", async (_name, row) => {
  useAddedAgents([added]);
  onMachine(row.platform ?? "darwin", "installed");
  skipSandboxWaits();
  personalConfig(row.listedIn ?? [], row.allowed ?? "any");
  const decision = await decideSandbox(question(row), process.env);
  if (row.outside) expect(decision).toEqual({ works: false, ...row.outside } as typeof decision);
  else expect(decision).toEqual({ works: true, sites: row.sites! });
});

test("settings a caller passes win over the personal config", async () => {
  onMachine("darwin", "installed");
  personalConfig(both, [DOCS]);
  const asked = { kind: "session", role: "spec", agent: spec("claude"), cwd: "/code/app" } as const;
  expect(await decideSandbox({ ...asked, withoutSandbox: false, allowedSites: [] }, process.env)).toMatchObject({
    works: true,
    sites: CLAUDE,
  });
});

test("each role's start gets the list it goes by, and the sites only when it can reach them", () => {
  const repo = {
    isListed: { reposWithoutSandbox: true, reposWithoutWorkerSandbox: false },
    allowedSites: [DOCS],
  };
  for (const role of LOOK_UP)
    expect([role, settingsForRole(role, repo)]).toEqual([role, { withoutSandbox: true, allowedSites: [DOCS] }]);
  expect(settingsForRole("review", repo)).toEqual({ withoutSandbox: true });
  expect(settingsForRole("implement", repo)).toEqual({ withoutSandbox: false });
  expect(settingsForRole(undefined, repo)).toEqual({});
});

test("several decisions share one try of srt, and none is made when nothing would be inside", async () => {
  onMachine("darwin", "installed");
  const checks = watchChecks();
  const ask = (role: string, withoutSandbox: boolean): SandboxQuestion => ({
    kind: "session",
    role,
    agent: spec("claude"),
    withoutSandbox,
    allowedSites: [DOCS],
  });
  const tried = () => checks.mock.calls.filter(([, offBecause]) => !offBecause).map(([, , sites]) => sites);
  const decisions = await decideSandboxes([ask("spec", false), ask("review", false), ask("implement", true)], {});
  expect(decisions.map(sandboxState)).toEqual(["inside", "inside", "outside"]);
  expect(tried()).toEqual([[...CLAUDE, DOCS]]);
  checks.mockClear();
  await decideSandboxes([ask("spec", true), ask("implement", true)], {});
  expect(tried()).toEqual([]);
});

test("when GitHub has to be shut, only what would reach it says so, and any site becomes the agent's own", async () => {
  onMachine("darwin", "installed");
  const ask = (role: string, allowedSites: string[] | "any"): SandboxQuestion => ({
    kind: "session",
    role,
    agent: spec("claude"),
    withoutSandbox: false,
    allowedSites,
  });
  const env = { ...process.env, FAKE_SRT: "writes" };
  const githubClosed = "srt didn't refuse a write to GitHub";
  const [any, list, review] = await decideSandboxes(
    [ask("spec", "any"), ask("spec", ["github.com"]), ask("review", "any")],
    env,
  );
  expect(any).toMatchObject({ githubClosed, sites: CLAUDE, onlyOwnSites: true });
  expect(list).toMatchObject({ githubClosed, sites: [...CLAUDE, "github.com"] });
  expect(list).not.toHaveProperty("onlyOwnSites");
  expect(review).not.toHaveProperty("githubClosed");
});

test("only decide.ts calls checkSandbox", async () => {
  const root = new URL("../src/", import.meta.url).pathname;
  const callers = [...new Bun.Glob("**/*.ts").scanSync(root)].filter((path) =>
    /(?<!function )\bcheckSandbox\(/.test(readFileSync(join(root, path), "utf8")),
  );
  expect(callers).toEqual(["sandbox/decide.ts"]);
});

// Where doctor and the chat once disagreed with the session

/** What doctor reports for a repo with this personal config. The real home's config says something else. */
async function doctorReports(config: Record<string, unknown>, workflow?: string) {
  const dir = realpathSync(tempDir("orbit-decide-")),
    home = join(dir, "home"),
    repo = join(dir, "repo");
  const write = (path: string, text: string) => {
    mkdirSync(dirname(path), { recursive: true });
    writeFileSync(path, text);
  };
  mkdirSync(repo);
  await initRepo(repo);
  write(join(home, ".config/orbit/config.json"), JSON.stringify(config));
  if (workflow) write(join(repo, ".orbit/workflow.yaml"), workflow);
  return doctor(repo, undefined, undefined, offline, home);
}

/** Sets a variable that names the user's terminal, which no headless session starts with. */
function inTerminal() {
  const before = process.env.TMUX;
  process.env.TMUX = "/tmp/tmux-1/default";
  onTestFinished(() => {
    if (before === undefined) delete process.env.TMUX;
    else process.env.TMUX = before;
  });
}

test("doctor checks with the environment a headless session starts from, for its own line and an added agent's", async () => {
  onMachine("darwin", "installed");
  inTerminal();
  const checks = watchChecks();
  await doctorReports({ addedAgents: [added] }, "stages:\n  review:\n    reviewers:\n      - agent: my-agent\n");
  expect(checks.mock.calls.length).toBe(2);
  for (const [env] of checks.mock.calls) expect(env).toEqual(headlessEnv());
});

test("doctor checks the sites in the config it was given, not those in the real home", async () => {
  onMachine("darwin", "installed");
  personalConfig([], ["elsewhere.example.com"]);
  const checks = watchChecks();
  await doctorReports({ allowedSitesForAllButWorkersAndReviewers: [DOCS] });
  expect(checks.mock.calls.map(([, , sites]) => sites)).toEqual([[...CLAUDE, DOCS]]);
});

test("on an untested system, doctor gives a listed repo the session's reason", async () => {
  onMachine("none", "installed");
  const line = (offBothLists: boolean) =>
    sandboxLine([{ role: "spec", agent: "claude" }], offBothLists, "any", {
      workers: ["claude"],
      off: offBothLists,
    });
  const session = await decideSandbox(
    { kind: "session", role: "spec", agent: spec("claude"), withoutSandbox: true },
    headlessEnv(),
  );
  expect(session).toEqual({ works: false, reason: "platform", why: UNTESTED });
  expect(await line(true)).toEqual({
    ok: true,
    label: "Sandbox",
    detail: `off · ${UNTESTED}, so Claude's spec sessions are held only by their own locks, and Claude workers and checks run outside it, the workers held only by their own locks`,
  });
  expect(await line(true)).toEqual(await line(false));
});
