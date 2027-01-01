import { expect, test } from "bun:test";
import { $ } from "bun";
import { join } from "node:path";
import {
  checkConfig,
  editorCommand,
  instructionSkills,
  loadModelRules,
  loadSettings,
  loadWorkflow,
  modelSkills,
  modelSkillsLine,
  skillsFor,
  taskSkills,
  tuiDownloadParsers,
  tuiThreads,
  tuiNotify,
  tuiIcons,
  tuiKeys,
  neverClash,
} from "../src/config/load.ts";
import { defaultWorkflow } from "../src/config/workflow.ts";
import { DEFAULT_ICONS } from "../src/tui/icons.ts";
import { testGlobs } from "../src/config/autonomy.ts";
import { lifecycleProblems, namedLifecycleProblems } from "../src/config/lifecycle.ts";
import { startRuntime } from "../src/runtime.ts";
import { tempDir } from "./temp.ts";

// Short: orbit serve refuses a long unix socket path.
const temp = () => tempDir("rc-");
async function setup(files: { workflow?: string; team?: object; mine?: object } = {}) {
  const repo = await temp(),
    home = await temp();
  await $`git init -q -b main`.cwd(repo);
  await $`git remote add origin https://github.com/owner/repo.git`.cwd(repo);
  if (files.workflow) await Bun.write(join(repo, ".orbit/workflow.yaml"), files.workflow);
  if (files.team) await Bun.write(join(repo, ".orbit/config.json"), JSON.stringify(files.team));
  if (files.mine) await Bun.write(join(home, ".config/orbit/config.json"), JSON.stringify(files.mine));
  return { repo, home };
}
test("Orbit doesn't start with a value that must be a list, or an unknown top-level key", async () => {
  for (const [workflow, message] of [
    ["stages:\n  review:\n    reviewers: { agent: codex }\n", "stages.review.reviewers must be a list"],
    [
      "stages:\n  build:\n    implement:\n      instructions: { skills: pdf }\n",
      "stages.build.implement.instructions.skills must be a list",
    ],
    ["done:\n  checks: bun run test\n", "done.checks must be a list"],
    ["stagess: {}\n", "has the unknown top-level key stagess"],
  ] as const) {
    const { repo, home } = await setup({ workflow });
    await expect(startRuntime({ cwd: repo, demo: false, home })).rejects.toThrow(`.orbit/workflow.yaml: ${message}`);
  }
});

test("foundIssues defaults to roadmap, the personal config wins, and a bad value counts as roadmap", async () => {
  const [repo, home] = await Promise.all([temp(), temp()]);
  expect((await loadSettings(repo, home)).orchestrator.foundIssues).toBe("roadmap");
  await Bun.write(join(repo, ".orbit/config.json"), JSON.stringify({ orchestrator: { foundIssues: "task" } }));
  expect((await loadSettings(repo, home)).orchestrator.foundIssues).toBe("task");
  await Bun.write(join(home, ".config/orbit/config.json"), JSON.stringify({ orchestrator: { foundIssues: "ask" } }));
  expect((await loadSettings(repo, home)).orchestrator.foundIssues).toBe("ask");
  await Bun.write(join(home, ".config/orbit/config.json"), JSON.stringify({ orchestrator: { foundIssues: "nope" } }));
  expect((await loadSettings(repo, home)).orchestrator.foundIssues).toBe("roadmap");
});

test("reviewNits defaults to roadmap, the personal config wins, and a bad value counts as roadmap", async () => {
  const [repo, home] = await Promise.all([temp(), temp()]);
  expect((await loadSettings(repo, home)).orchestrator.reviewNits).toBe("roadmap");
  await Bun.write(join(repo, ".orbit/config.json"), JSON.stringify({ orchestrator: { reviewNits: "task" } }));
  expect((await loadSettings(repo, home)).orchestrator.reviewNits).toBe("task");
  await Bun.write(join(home, ".config/orbit/config.json"), JSON.stringify({ orchestrator: { reviewNits: "ignore" } }));
  expect((await loadSettings(repo, home)).orchestrator.reviewNits).toBe("ignore");
  await Bun.write(join(home, ".config/orbit/config.json"), JSON.stringify({ orchestrator: { reviewNits: "nope" } }));
  expect((await loadSettings(repo, home)).orchestrator.reviewNits).toBe("roadmap");
});

test("adr is unset by default, and your own config overrides the team's", async () => {
  const [repo, home] = await Promise.all([temp(), temp()]);
  expect((await loadSettings(repo, home)).adr).toBeUndefined();
  await Bun.write(join(repo, ".orbit/config.json"), JSON.stringify({ adr: "docs/adr/" }));
  expect((await loadSettings(repo, home)).adr).toBe("docs/adr/");
  await Bun.write(join(home, ".config/orbit/config.json"), JSON.stringify({ adr: "" }));
  expect((await loadSettings(repo, home)).adr).toBe("docs/adr/");
  await Bun.write(join(home, ".config/orbit/config.json"), JSON.stringify({ adr: "decisions/" }));
  expect((await loadSettings(repo, home)).adr).toBe("decisions/");
});

test("roadmap defaults to docs/ROADMAP.md, and your own config overrides the team's", async () => {
  const [repo, home] = await Promise.all([temp(), temp()]);
  expect((await loadSettings(repo, home)).roadmap).toBe("docs/ROADMAP.md");
  await Bun.write(join(repo, ".orbit/config.json"), JSON.stringify({ roadmap: "plans/road.md" }));
  expect((await loadSettings(repo, home)).roadmap).toBe("plans/road.md");
  await Bun.write(join(home, ".config/orbit/config.json"), JSON.stringify({ roadmap: "mine.md" }));
  expect((await loadSettings(repo, home)).roadmap).toBe("mine.md");
});

test("checks get 15 minutes by default, your own config overrides the team's, and a bad value is ignored", async () => {
  const [repo, home] = await Promise.all([temp(), temp()]);
  expect((await loadSettings(repo, home)).checks.timeoutMinutes).toBe(15);
  await Bun.write(join(repo, ".orbit/config.json"), JSON.stringify({ checks: { timeoutMinutes: 30 } }));
  expect((await loadSettings(repo, home)).checks.timeoutMinutes).toBe(30);
  await Bun.write(join(home, ".config/orbit/config.json"), JSON.stringify({ checks: { timeoutMinutes: 5 } }));
  expect((await loadSettings(repo, home)).checks.timeoutMinutes).toBe(5);
  await Bun.write(join(home, ".config/orbit/config.json"), JSON.stringify({ checks: { timeoutMinutes: "soon" } }));
  expect((await loadSettings(repo, home)).checks.timeoutMinutes).toBe(30);
});

test("checks run one at a time by default, your own config overrides the team's, and a bad value is ignored", async () => {
  const [repo, home] = await Promise.all([temp(), temp()]);
  const concurrency = async () => (await loadSettings(repo, home)).checks.concurrency;
  expect(await concurrency()).toBe(1);
  await Bun.write(join(repo, ".orbit/config.json"), JSON.stringify({ checks: { concurrency: 3 } }));
  expect(await concurrency()).toBe(3);
  await Bun.write(join(home, ".config/orbit/config.json"), JSON.stringify({ checks: { concurrency: 2 } }));
  expect(await concurrency()).toBe(2);
  for (const bad of ["two", 0, -1, 1.5]) {
    await Bun.write(join(home, ".config/orbit/config.json"), JSON.stringify({ checks: { concurrency: bad } }));
    expect(await concurrency()).toBe(3);
  }
  await Bun.write(join(repo, ".orbit/config.json"), JSON.stringify({ checks: { concurrency: 0 } }));
  expect(await concurrency()).toBe(1);
});

test("keepAwake is on by default, your own config overrides the team's, and a bad value is ignored", async () => {
  const [repo, home] = await Promise.all([temp(), temp()]);
  expect((await loadSettings(repo, home)).keepAwake).toBe(true);
  await Bun.write(join(repo, ".orbit/config.json"), JSON.stringify({ keepAwake: "no" }));
  expect((await loadSettings(repo, home)).keepAwake).toBe(true);
  await Bun.write(join(repo, ".orbit/config.json"), JSON.stringify({ keepAwake: false }));
  expect((await loadSettings(repo, home)).keepAwake).toBe(false);
  await Bun.write(join(home, ".config/orbit/config.json"), JSON.stringify({ keepAwake: true }));
  expect((await loadSettings(repo, home)).keepAwake).toBe(true);
});

test("workers.startOverlappingTasks is on by default, your own config overrides the team's, and a bad value is ignored", async () => {
  const [repo, home] = await Promise.all([temp(), temp()]);
  const [team, mine] = [join(repo, ".orbit/config.json"), join(home, ".config/orbit/config.json")];
  const workers = async () => (await loadSettings(repo, home)).workers;
  expect(await workers()).toEqual({ max: 3, startOverlappingTasks: true });
  await Bun.write(team, JSON.stringify({ workers: { max: 5, startOverlappingTasks: "no" } }));
  expect(await workers()).toEqual({ max: 5, startOverlappingTasks: true });
  await Bun.write(team, JSON.stringify({ workers: { startOverlappingTasks: false } }));
  expect(await workers()).toEqual({ max: 3, startOverlappingTasks: false });
  await Bun.write(mine, JSON.stringify({ workers: { startOverlappingTasks: 1 } }));
  expect((await workers()).startOverlappingTasks).toBe(false);
  await Bun.write(mine, JSON.stringify({ workers: { startOverlappingTasks: true } }));
  expect((await workers()).startOverlappingTasks).toBe(true);
});

test("a bad workers.max in either config file gives the default of 3 and is reported", async () => {
  const [repo, home] = await Promise.all([temp(), temp()]);
  const [team, mine] = [join(repo, ".orbit/config.json"), join(home, ".config/orbit/config.json")];
  const max = async () => (await loadSettings(repo, home)).workers.max;
  const skipped = async () => (await checkConfig(repo, home)).skipped.map((p) => p.message);
  const message = (file: string, bad: unknown) =>
    `${file}: workers.max is ${JSON.stringify(bad)}. It must be a whole number of 1 or more, so the default 3 applies.`;
  for (const bad of ["four", "4", 0, -1, 1.5, true, [], {}]) {
    for (const [path, shown] of [
      [team, ".orbit/config.json"],
      [mine, "~/.config/orbit/config.json"],
    ] as const) {
      await Bun.write(team, "{}");
      await Bun.write(mine, "{}");
      await Bun.write(path, JSON.stringify({ workers: { max: bad } }));
      expect(await max()).toBe(3);
      expect(await skipped()).toEqual([message(shown, bad)]);
    }
  }
  // A bad value in the file that wins doesn't hand over to the other file's.
  await Bun.write(team, JSON.stringify({ workers: { max: 5 } }));
  await Bun.write(mine, JSON.stringify({ workers: { max: "four" } }));
  expect(await max()).toBe(3);
  await Bun.write(mine, JSON.stringify({ workers: { max: 1 } }));
  expect(await max()).toBe(1);
  expect(await skipped()).toEqual([]);
  // null counts as unset, so the other file's value holds.
  await Bun.write(mine, JSON.stringify({ workers: { max: null } }));
  expect(await max()).toBe(5);
  expect(await skipped()).toEqual([]);
});

test("a bad stages.spec.advance stops Orbit launching", async () => {
  const [repo, home] = await Promise.all([temp(), temp()]);
  const lifecycle = async (spec: object) => {
    await Bun.write(join(repo, ".orbit/workflow.yaml"), JSON.stringify({ stages: { spec } }));
    return (await checkConfig(repo, home)).lifecycle.map((p) => p.message);
  };
  for (const bad of ["never", "", "Auto", true, 0, ["auto"], {}])
    expect(await lifecycle({ advance: bad }), JSON.stringify(bad)).toEqual([
      '.orbit/workflow.yaml: stage "spec": advance must be auto, approve or delegate.',
    ]);
  for (const fine of [{}, { advance: null }, { advance: "auto" }, { advance: "approve" }, { advance: "delegate" }])
    expect(await lifecycle(fine)).toEqual([]);
});

for (const key of ["maxAcrossRepos", "maxAcrossReposWhenQuiet"] as const) {
  test(`workers.${key} is read from your own config only, and a bad value counts as unset and is reported`, async () => {
    const [repo, home] = await Promise.all([temp(), temp()]);
    const [team, mine] = [join(repo, ".orbit/config.json"), join(home, ".config/orbit/config.json")];
    const max = async () => (await loadSettings(repo, home)).workers[key];
    const skipped = async () => (await checkConfig(repo, home)).skipped.map((p) => p.message);
    expect(await max()).toBeUndefined();
    await Bun.write(team, JSON.stringify({ workers: { [key]: 2 } }));
    expect(await max()).toBeUndefined();
    await Bun.write(mine, JSON.stringify({ workers: { [key]: 4 } }));
    expect(await max()).toBe(4);
    expect(await skipped()).toEqual([]);
    for (const bad of [0, -1, 1.5, "4", true, []]) {
      await Bun.write(mine, JSON.stringify({ workers: { [key]: bad } }));
      expect(await max()).toBeUndefined();
      expect(await skipped()).toEqual([
        `~/.config/orbit/config.json: workers.${key} is ${JSON.stringify(bad)}. It must be a whole number above 0, so it's skipped.`,
      ]);
    }
  });
}

test("holdNewWorkWhenMachineBusy is off by default, read from your own config only, and a bad value is off and reported", async () => {
  const [repo, home] = await Promise.all([temp(), temp()]);
  const [team, mine] = [join(repo, ".orbit/config.json"), join(home, ".config/orbit/config.json")];
  const on = async () => (await loadSettings(repo, home)).holdNewWorkWhenMachineBusy;
  const skipped = async () => (await checkConfig(repo, home)).skipped.map((p) => p.message);
  expect(await on()).toBe(false);
  await Bun.write(team, JSON.stringify({ holdNewWorkWhenMachineBusy: true }));
  expect(await on()).toBe(false);
  for (const value of [true, false]) {
    await Bun.write(mine, JSON.stringify({ holdNewWorkWhenMachineBusy: value }));
    expect(await on()).toBe(value);
    expect(await skipped()).toEqual([]);
  }
  for (const bad of ["true", 1, []]) {
    await Bun.write(mine, JSON.stringify({ holdNewWorkWhenMachineBusy: bad }));
    expect(await on()).toBe(false);
    expect(await skipped()).toEqual([
      `~/.config/orbit/config.json: holdNewWorkWhenMachineBusy is ${JSON.stringify(bad)}. It must be true or false, so it's off.`,
    ]);
  }
});

const refs = async (repo: string, home: string) => {
  const w = await loadWorkflow(repo, home);
  const all = [
    (await loadSettings(repo, home)).orchestrator,
    w.spec,
    w.research,
    w.design,
    w.implement,
    w.implement.escalate,
    ...w.reviewers,
  ];
  return all.flatMap((r) => (r ? [[r.agent, r.model]] : []));
};

test("with no config files, every role is Claude with no model", async () => {
  const { repo, home } = await setup();
  expect(await refs(repo, home)).toEqual(Array(5).fill(["claude", undefined]));
});

test("defaultAgent picks the agent for every role that names none, and the personal file wins", async () => {
  const bare = await setup({ mine: { defaultAgent: "codex" } });
  expect(await refs(bare.repo, bare.home)).toEqual(Array(5).fill(["codex", undefined]));
  const workflow = "stages:\n  build:\n    research: {}\n    design: {}\n    implement:\n      escalate: {}\n";
  const full = await setup({ workflow, team: { defaultAgent: "codex" } });
  expect(await refs(full.repo, full.home)).toEqual(Array(8).fill(["codex", undefined]));
  const both = await setup({ team: { defaultAgent: "codex" }, mine: { defaultAgent: "claude" } });
  expect(await refs(both.repo, both.home)).toEqual(Array(5).fill(["claude", undefined]));
});

const unknown: [string, { workflow?: string; team?: object; mine?: object }, string, string][] = [
  ["spec", { workflow: "stages:\n  spec:\n    agent: aider\n" }, ".orbit/workflow.yaml", "spec"],
  [
    "research",
    { workflow: "stages:\n  build:\n    research:\n      agent: aider\n" },
    ".orbit/workflow.yaml",
    "research",
  ],
  ["design", { workflow: "stages:\n  build:\n    design:\n      agent: aider\n" }, ".orbit/workflow.yaml", "design"],
  [
    "implement",
    { workflow: "stages:\n  build:\n    implement:\n      agent: aider\n" },
    ".orbit/workflow.yaml",
    "implement",
  ],
  [
    "escalate",
    { workflow: "stages:\n  build:\n    implement:\n      escalate:\n        agent: aider\n" },
    ".orbit/workflow.yaml",
    "implement.escalate",
  ],
  [
    "reviewer",
    { workflow: "stages:\n  review:\n    reviewers:\n      - agent: claude\n      - agent: aider\n" },
    ".orbit/workflow.yaml",
    "reviewer 2",
  ],
  [
    "review fallback",
    { workflow: "stages:\n  review:\n    fallback:\n      agent: aider\n" },
    ".orbit/workflow.yaml",
    "review.fallback",
  ],
  [
    "team orchestrator",
    { team: { orchestrator: { agent: "aider" } }, mine: { orchestrator: { agent: "claude" } } },
    ".orbit/config.json",
    "orchestrator",
  ],
  [
    "team helper",
    { team: { helper: { agent: "aider" } }, mine: { helper: { agent: "claude" } } },
    ".orbit/config.json",
    "helper",
  ],
  [
    "personal orchestrator",
    { mine: { orchestrator: { agent: "aider" } } },
    "~/.config/orbit/config.json",
    "orchestrator",
  ],
  ["defaultAgent", { team: { defaultAgent: "aider" } }, ".orbit/config.json", "defaultAgent"],
];
for (const [name, files, file, role] of unknown) {
  test(`an unknown agent stops the launch: ${name}`, async () => {
    const { repo, home } = await setup(files);
    await expect(startRuntime({ cwd: repo, demo: false, home })).rejects.toThrow(
      `${file}: ${role} names the agent "aider"`,
    );
  });
}

test("orbit and orbit serve exit 1 with one plain line for an unknown agent", async () => {
  const { repo, home } = await setup({ workflow: "stages:\n  spec:\n    agent: aider\n" });
  const cli = join(import.meta.dir, "../src/cli.ts");
  for (const args of [[], ["serve"]]) {
    const r = await $`${process.execPath} ${cli} ${args}`
      .cwd(repo)
      .env({ ...process.env, HOME: home })
      .quiet()
      .nothrow();
    expect(r.exitCode).toBe(1);
    expect(r.stderr.toString().trim()).toBe(
      '.orbit/workflow.yaml: spec names the agent "aider". Orbit runs claude, codex, gemini or antigravity.',
    );
  }
});

test("a badly shaped entry is a chat notice at launch, and Orbit runs without it", async () => {
  const { repo, home } = await setup({
    workflow:
      "hooks:\n  postMerge: 3\n  taskDone: [a, 1]\nstages:\n  review:\n    maxReviews: 0\nsharedDocs: docs\ndone:\n  docsToKeepCurrent: README.md\n",
    team: { orchestrator: { mcpServers: [{ url: "http://nameless" }, { name: "empty" }] } },
    mine: { orchestrator: { mcpServers: [{ name: "orbit", url: "http://x" }] } },
  });
  const rt = await startRuntime({
    cwd: repo,
    demo: false,
    home,
    agents: { orchestrator: async () => ({ async prompt() {}, async cancel() {}, close() {} }) },
  });
  try {
    await rt.ready;
    const bad = rt.model.state.items.flatMap((i) => (i.kind === "notice" && i.tone === "bad" ? [i.text] : []));
    const wanted = [
      ".orbit/workflow.yaml: hooks.postMerge",
      ".orbit/workflow.yaml: hooks.taskDone",
      ".orbit/workflow.yaml: stages.review.maxReviews",
      ".orbit/workflow.yaml: sharedDocs",
      ".orbit/workflow.yaml: done.docsToKeepCurrent",
      ".orbit/config.json: orchestrator.mcpServers[0]",
      ".orbit/config.json: orchestrator.mcpServers[1]",
      "~/.config/orbit/config.json: orchestrator.mcpServers[0]",
    ];
    expect(bad).toHaveLength(wanted.length);
    wanted.forEach((start, i) => expect(bad[i]).toStartWith(start));
    expect(bad[0]).toContain("falls back to its default");
  } finally {
    rt.stop();
  }
  const w = await loadWorkflow(repo, home);
  expect(w).toMatchObject({ maxReviews: 3, sharedDocs: defaultWorkflow.sharedDocs, done: { docsToKeepCurrent: [] } });
  expect(w.hooks.postMerge).toBeUndefined();
  expect((await loadSettings(repo, home)).orchestrator.mcpServers).toBeUndefined();
  expect((await checkConfig(repo, home)).unknownAgents).toEqual([]);
});

test("tui.threads is read from the personal config only: unset or anything but full is quiet", async () => {
  expect(await tuiThreads((await setup()).home)).toBe("quiet");
  expect(await tuiThreads((await setup({ mine: { tui: { threads: "full" } } })).home)).toBe("full");
  expect(await tuiThreads((await setup({ mine: { tui: { threads: "quiet" } } })).home)).toBe("quiet");
  expect(await tuiThreads((await setup({ mine: { tui: { threads: "loud" } } })).home)).toBe("quiet");
  // The team file is never read for it.
  expect(await tuiThreads((await setup({ team: { tui: { threads: "full" } } })).home)).toBe("quiet");
});

test("tui.notify is on unless the personal config says false, and the team file is never read", async () => {
  expect(tuiNotify((await setup()).home)).toBe(true);
  expect(tuiNotify((await setup({ mine: { tui: { notify: false } } })).home)).toBe(false);
  expect(tuiNotify((await setup({ mine: { tui: { notify: true } } })).home)).toBe(true);
  expect(tuiNotify((await setup({ mine: { tui: { notify: "no" } } })).home)).toBe(true);
  expect(tuiNotify((await setup({ team: { tui: { notify: false } } })).home)).toBe(true);
  const bad = await setup();
  await Bun.write(join(bad.home, ".config/orbit/config.json"), "{ nope");
  expect(tuiNotify(bad.home)).toBe(true);
});

test("tui.downloadParsers is off unless the personal config says true, and the team file is never read", async () => {
  expect(tuiDownloadParsers((await setup()).home)).toBe(false);
  expect(tuiDownloadParsers((await setup({ mine: { tui: { downloadParsers: true } } })).home)).toBe(true);
  for (const downloadParsers of [false, "true", 1, null, ["python"], { python: "https://example.com" }])
    expect(tuiDownloadParsers((await setup({ mine: { tui: { downloadParsers } } })).home)).toBe(false);
  expect(tuiDownloadParsers((await setup({ team: { tui: { downloadParsers: true } } })).home)).toBe(false);
  const bad = await setup();
  await Bun.write(join(bad.home, ".config/orbit/config.json"), "{ nope");
  expect(tuiDownloadParsers(bad.home)).toBe(false);
});

test("editor is read from the personal config only, as text or a list, and $EDITOR stands in", async () => {
  const mine = async (editor: unknown) => editorCommand((await setup({ mine: { editor } })).home, "vi -e");
  expect(await mine("nvim")).toEqual(["nvim"]);
  expect(await mine(" tmux  split-window -h nvim ")).toEqual(["tmux", "split-window", "-h", "nvim"]);
  expect(await mine(["my editor", "a b"])).toEqual(["my editor", "a b"]);
  for (const bad of ["", " ", [], [""], ["nvim", 1], 3, { command: "nvim" }])
    expect(await mine(bad), JSON.stringify(bad)).toEqual(["vi", "-e"]);
  const team = await setup({ team: { editor: "code" } });
  expect(editorCommand(team.home, "vi")).toEqual(["vi"]);
  expect(editorCommand(team.home, "")).toBeUndefined();
  const bad = await setup({ mine: { editor: 3 } });
  expect((await checkConfig(bad.repo, bad.home)).skipped.map((p) => p.message)).toEqual([
    "~/.config/orbit/config.json: editor is 3. It must be a command, as text or a list of text, so $EDITOR is used.",
  ]);
});

test("tui.icons sets each icon alone, from the personal config only", async () => {
  expect(tuiIcons((await setup()).home)).toEqual({});
  for (const name of Object.keys(DEFAULT_ICONS))
    expect(tuiIcons((await setup({ mine: { tui: { icons: { [name]: "🔔" } } } })).home)).toEqual({ [name]: "🔔" });
  const team = await setup({ team: { tui: { icons: { link: "x", nope: "y" } } } });
  expect(tuiIcons(team.home)).toEqual({});
  expect((await checkConfig(team.repo, team.home)).skipped).toEqual([]);
  // An empty string is a value too: it's zero cells wide, so it's reported and not used.
  expect(tuiIcons((await setup({ mine: { tui: { icons: { link: "" } } } })).home)).toEqual({});
});

test("a bad tui.icons entry is reported by file, key and what's allowed, and the good ones are kept", async () => {
  const r = await setup({
    mine: {
      tui: { icons: { link: "→", needsYou: "🔔", nope: "x", blocked: "abc", working: 3, queued: "", done: "a\n" } },
    },
  });
  expect(tuiIcons(r.home)).toEqual({ link: "→", needsYou: "🔔" });
  const found = await checkConfig(r.repo, r.home);
  expect(found.lifecycle).toEqual([]);
  const skipped = found.skipped.map((p) => p.message);
  expect(skipped).toHaveLength(5);
  ["nope", "blocked", "working", "queued", "done"].forEach((key, i) =>
    expect(skipped[i]).toStartWith(`~/.config/orbit/config.json: tui.icons.${key} `),
  );
  expect(skipped[0]).toContain("link, needsYou, blocked, working, queued, done, dropped");
  expect(skipped[1]).toContain("one or two cells wide");
  for (const icons of ["🔔", ["x"], 1]) {
    const bad = await setup({ mine: { tui: { icons } } });
    expect(tuiIcons(bad.home)).toEqual({});
    const [message, ...rest] = (await checkConfig(bad.repo, bad.home)).skipped.map((p) => p.message);
    expect(rest).toEqual([]);
    expect(message).toStartWith("~/.config/orbit/config.json: tui.icons is ");
    expect(message).toContain("must be an object");
  }
});

test("tui.keys is read from the personal config only, and each bad entry is reported by file, entry and fault", async () => {
  expect(tuiKeys((await setup()).home)).toEqual({});
  const team = await setup({ team: { tui: { keys: { openWalkthrough: "p", nope: "x" } } } });
  expect(tuiKeys(team.home)).toEqual({});
  expect((await checkConfig(team.repo, team.home)).skipped).toEqual([]);
  const r = await setup({
    mine: { tui: { keys: { openWalkthrough: "p", nope: "x", toggleQuiet: "enter", toggleTools: "z", openCost: "l" } } },
  });
  expect(tuiKeys(r.home)).toEqual({ openWalkthrough: "p" });
  const found = await checkConfig(r.repo, r.home);
  expect(found.lifecycle).toEqual([]);
  const skipped = found.skipped.map((p) => p.message);
  expect(skipped).toHaveLength(4);
  ["nope", "toggleQuiet", "toggleTools", "openCost"].forEach((key, i) =>
    expect(skipped[i]).toStartWith(`~/.config/orbit/config.json: tui.keys.${key} `),
  );
  const bad = await setup({ mine: { tui: { keys: ["s"] } } });
  expect(tuiKeys(bad.home)).toEqual({});
  expect((await checkConfig(bad.repo, bad.home)).skipped.map((p) => p.message)).toEqual([
    '~/.config/orbit/config.json: tui.keys is ["s"]. It must be an object of action names and keys, so the default keys are used.',
  ]);
});

test("owned.alsoEditable loads as a list of strings, defaults to the test globs, and a bad shape is skipped with a warning", async () => {
  expect(defaultWorkflow.owned.alsoEditable).toEqual(testGlobs);
  const good = await setup({ workflow: "owned:\n  alsoEditable: [test/**, README.md]\n" });
  expect((await loadWorkflow(good.repo, good.home)).owned.alsoEditable).toEqual(["test/**", "README.md"]);
  const none = await setup({ workflow: "done:\n  checks: []\n" });
  expect((await loadWorkflow(none.repo, none.home)).owned.alsoEditable).toEqual(testGlobs);
  const notList = await setup({ workflow: "owned:\n  alsoEditable: test\n" });
  expect((await loadWorkflow(notList.repo, notList.home)).owned.alsoEditable).toEqual([]);
  const mixed = await setup({ workflow: "owned:\n  alsoEditable: [test/**, 3]\n" });
  expect((await loadWorkflow(mixed.repo, mixed.home)).owned.alsoEditable).toEqual(["test/**"]);
  for (const [r, text] of [
    [notList, "isn't a list"],
    [mixed, "aren't text"],
  ] as const) {
    const skipped = (await checkConfig(r.repo, r.home)).skipped.map((p) => p.message);
    expect(skipped).toHaveLength(1);
    expect(skipped[0]).toStartWith(".orbit/workflow.yaml: owned.alsoEditable");
    expect(skipped[0]).toContain(text);
  }
  expect((await checkConfig(good.repo, good.home)).skipped).toEqual([]);
});

test("stages.review.fallback is one agent ref, and unset when the key is absent", async () => {
  expect(defaultWorkflow.reviewFallback).toBeUndefined();
  const none = await setup({ workflow: "stages:\n  review:\n    maxReviews: 2\n" });
  expect((await loadWorkflow(none.repo, none.home)).reviewFallback).toBeUndefined();
  const set = await setup({
    workflow: "stages:\n  review:\n    fallback:\n      agent: codex\n      model: gpt\n      effort: high\n",
  });
  expect((await loadWorkflow(set.repo, set.home)).reviewFallback).toEqual({
    agent: "codex",
    model: "gpt",
    effort: "high",
  });
});

test("done.docsToKeepCurrent is empty by default, keeps only text entries and adds to the paths that never clash", async () => {
  const unset = await setup();
  expect((await loadWorkflow(unset.repo, unset.home)).done.docsToKeepCurrent).toEqual([]);
  const { repo, home } = await setup({ workflow: "done:\n  docsToKeepCurrent: [README.md, 1]\n" });
  const w = await loadWorkflow(repo, home);
  expect(w.done.docsToKeepCurrent).toEqual(["README.md"]);
  expect(neverClash(w)).toEqual([...defaultWorkflow.sharedDocs, "README.md"]);
  expect((await checkConfig(repo, home)).skipped.map((p) => p.message)).toEqual([
    ".orbit/workflow.yaml: done.docsToKeepCurrent holds entries that aren't text, so they're skipped.",
  ]);
});

const kinds = async (repo: string, home: string) =>
  (await loadWorkflow(repo, home)).lifecycle.map((s) => [s.kind, s.name]);
const plain = [
  ["spec", "spec"],
  ["build", "build"],
  ["review", "review"],
  ["merge", "merge"],
];

test("with no workflow file, or none of research and design, the default list is spec, build, review, merge", async () => {
  const none = await setup();
  expect(await kinds(none.repo, none.home)).toEqual(plain);
  expect(await loadWorkflow(none.repo, none.home)).toMatchObject(JSON.parse(JSON.stringify(defaultWorkflow)));
  expect(defaultWorkflow.lifecycle.map((s) => [s.kind, s.name])).toEqual(plain);
  const some = await setup({ workflow: "stages:\n  review:\n    maxReviews: 2\nmerge:\n  maxRisk: low\n" });
  expect(await kinds(some.repo, some.home)).toEqual(plain);
  const w = await loadWorkflow(some.repo, some.home);
  expect(w).toMatchObject({ maxReviews: 2, merge: { maxRisk: "low" } });
  expect(w.lifecycle[2]).toMatchObject({ maxReviews: 2, reviewers: w.reviewers, advance: "auto", checks: [] });
  expect(w.lifecycle[3]).toMatchObject({ policy: { maxRisk: "low" } });
});

test("the default list carries what stages: sets, with research and design as report stages", async () => {
  const { repo, home } = await setup({
    workflow: `stages:
  spec: { advance: auto, checks: [a], instructions: Write it. }
  build:
    research: { model: opus, checks: [b] }
    design: { agent: codex }
    implement: { model: sonnet, instructions: Build it., escalate: { model: opus } }
  review: { reviewers: [{ agent: codex }], fallback: { agent: claude }, maxReviews: 2 }
  merge: { maxRisk: high }
`,
  });
  const w = await loadWorkflow(repo, home);
  expect(w.lifecycle).toEqual([
    { kind: "spec", name: "spec", ...w.spec },
    { kind: "report", name: "research", ...w.research!, advance: "auto" },
    { kind: "report", name: "design", ...w.design!, advance: "auto" },
    { kind: "build", name: "build", ...w.implement, checks: [], advance: "auto" },
    {
      kind: "review",
      name: "review",
      reviewers: w.reviewers,
      fallback: w.reviewFallback,
      maxReviews: 2,
      checks: [],
      advance: "auto",
    },
    { kind: "merge", name: "merge", policy: w.merge },
  ]);
  expect(w.lifecycle[0]).toMatchObject({ advance: "auto", checks: ["a"], instructions: "Write it." });
  expect(w.lifecycle[3]).toMatchObject({ model: "sonnet", escalate: { agent: "claude", model: "opus" } });
});

// ADR 0022's example.
const example = `done:
  checks: [bun run test, bun run typecheck]

lifecycle:
  - kind: spec
    advance: approve
  - name: threat-model
    kind: report
    agent: claude
    model: opus
    instructions:
      skills: [threat-modeling]
      prompt: List what this change could expose.
  - kind: build
    agent: claude
    model: sonnet
    escalate: { agent: claude, model: opus }
    instructions:
      rules:
        never: [Weaken or delete a test to make it pass]
    checks: [bun run lint]
  - name: security
    kind: review
    maxReviews: 2
    reviewers:
      - { agent: codex }
    instructions:
      skills: [security-review]
  - kind: review
    maxReviews: 3
    reviewers:
      - { agent: claude, model: opus }
    fallback: { agent: codex }
  - kind: merge
    maxRisk: low
    protect: [".github/**", ".orbit/**"]
    requiredChecks: [ci]
`;
test("a written lifecycle is read in order and passes the rules", async () => {
  const { repo, home } = await setup({ workflow: example });
  expect(await kinds(repo, home)).toEqual([
    ["spec", "spec"],
    ["report", "threat-model"],
    ["build", "build"],
    ["review", "security"],
    ["review", "review"],
    ["merge", "merge"],
  ]);
  const { lifecycle } = await loadWorkflow(repo, home);
  expect(lifecycle[0]).toMatchObject({ advance: "approve", agent: "claude" });
  expect(lifecycle[2]).toMatchObject({
    model: "sonnet",
    checks: ["bun run lint"],
    escalate: { model: "opus" },
    advance: "auto",
  });
  expect(lifecycle[4]).toMatchObject({ maxReviews: 3, fallback: { agent: "codex" } });
  expect(lifecycle[5]).toMatchObject({ policy: { maxRisk: "low", required: ["ci"] } });
  expect(await checkConfig(repo, home)).toEqual({ unknownAgents: [], lifecycle: [], skipped: [] });
  (await startRuntime({ cwd: repo, demo: false, home })).stop();
});

test("a written lifecycle sets the merge policy and the roles read outside the stage list", async () => {
  const { repo, home } = await setup({ workflow: example });
  const w = await loadWorkflow(repo, home);
  expect(w.merge).toMatchObject({ maxRisk: "low", required: ["ci"], protect: [".github/**", ".orbit/**"] });
  expect(w.implement).toMatchObject({ model: "sonnet", escalate: { model: "opus" } });
  expect(w.reviewers.map((r) => r.agent)).toEqual(["codex", "claude"]);
  expect(w.reviewFallback).toMatchObject({ agent: "codex" });
});

test("an unknown agent in a written lifecycle stops launch, and a bad maxReviews is skipped with a warning", async () => {
  const { repo, home } = await setup({
    workflow:
      "lifecycle:\n  - { kind: spec, agent: aider }\n  - { kind: build, escalate: { agent: gpt } }\n  - { kind: review, maxReviews: 0, reviewers: [{ agent: grok }] }\n  - kind: merge\n",
  });
  const found = await checkConfig(repo, home);
  expect(found.unknownAgents.map((p) => p.agent)).toEqual(["aider", "gpt", "grok"]);
  expect(found.skipped.map((p) => p.message)).toEqual([
    ".orbit/workflow.yaml: lifecycle.review.maxReviews isn't a whole number above 0, so it's 3.",
  ]);
  await expect(startRuntime({ cwd: repo, demo: false, home })).rejects.toThrow(
    `lifecycle.spec names the agent "aider"`,
  );
});

test("orbit and orbit serve exit 1 with one plain line for a broken lifecycle", async () => {
  const { repo, home } = await setup({ workflow: "lifecycle:\n  - kind: spec\n  - kind: merge\n" });
  const cli = join(import.meta.dir, "../src/cli.ts");
  for (const args of [[], ["serve"]]) {
    const r = await $`${process.execPath} ${cli} ${args}`
      .cwd(repo)
      .env({ ...process.env, HOME: home })
      .quiet()
      .nothrow();
    expect(r.exitCode).toBe(1);
    expect(r.stderr.toString().trim()).toBe(
      ".orbit/workflow.yaml: lifecycle has no build stage: there must be at least one.",
    );
  }
});

test("lifecycle: with stages: or a top-level merge: names both keys", async () => {
  for (const [key, block] of [
    ["stages", "stages:\n  spec: {}\n"],
    ["merge", "merge:\n  maxRisk: low\n"],
  ] as const) {
    const { repo, home } = await setup({ workflow: example + block });
    expect((await checkConfig(repo, home)).lifecycle.map((p) => p.message)).toEqual([
      `.orbit/workflow.yaml: has both lifecycle: and ${key}:. Keep only one.`,
    ]);
  }
});

const spec = { kind: "spec" },
  build = { kind: "build" },
  review = { kind: "review" },
  merge = { kind: "merge" };
const report = (name: string) => ({ kind: "report", name });
const nameRule = "name must be a short lowercase word";
const specRule = "there must be exactly one spec stage, and it comes first.";
const mergeRule = "there must be exactly one merge stage, and it comes last.";
const broken: [string, unknown, string[]][] = [
  ["not a list", "spec", ["lifecycle: must be a list of stages."]],
  ["empty value", null, ["lifecycle: must be a list of stages."]],
  ["unknown kind", [spec, { kind: "deploy", name: "ship" }, build, merge], [`stage "ship": kind must be`]],
  ["no kind or name", [spec, {}, build, merge], ["stage 2: kind must be"]],
  ["duplicate name", [spec, build, build, merge], [`stage "build": name must be unique, and stages 2 and 3`]],
  ["plan", [spec, report("plan"), build, merge], [`stage "plan": name can't be plan.`]],
  ["capitals", [spec, report("Notes"), build, merge], [`stage "Notes": ${nameRule}`]],
  ["leading digit", [spec, report("1st"), build, merge], [`stage "1st": ${nameRule}`]],
  ["too long", [spec, report("a".repeat(21)), build, merge], [nameRule]],
  ["name not text", [spec, { kind: "report", name: 3 }, build, merge], [`stage 2: ${nameRule}`]],
  [
    "escalate off build",
    [{ ...spec, escalate: {} }, build, merge],
    [`stage "spec": a spec stage doesn't take escalate.`],
  ],
  [
    "reviewers off review",
    [spec, { ...build, reviewers: [], maxReviews: 1 }, merge],
    [`stage "build": a build stage doesn't take reviewers, maxReviews.`],
  ],
  [
    "agent on merge",
    [spec, build, { ...merge, agent: "claude", advance: "auto" }],
    [`stage "merge": a merge stage doesn't take agent, advance.`],
  ],
  [
    "merge key elsewhere",
    [spec, { ...build, maxRisk: "low" }, merge],
    [`stage "build": a build stage doesn't take maxRisk.`],
  ],
  [
    "skills on review",
    [spec, build, { ...review, skills: ["x"] }, merge],
    [`lifecycle stage "review": put skills under instructions.`],
  ],
  [
    "instruction keys on spec, report and build",
    [{ ...spec, rules: "x" }, { ...report("notes"), prompt: "x" }, { ...build, skills: [], rules: "x" }, merge],
    [
      `lifecycle stage "spec": put rules under instructions.`,
      `lifecycle stage "notes": put prompt under instructions.`,
      `lifecycle stage "build": put skills, rules under instructions.`,
    ],
  ],
  [
    "an instruction key beside another unknown one",
    [spec, { ...build, maxRisk: "low", prompt: "x" }, merge],
    [`stage "build": put prompt under instructions.`, `stage "build": a build stage doesn't take maxRisk.`],
  ],
  [
    "instruction keys on merge",
    [spec, build, { ...merge, skills: [], agent: "claude" }],
    [`stage "merge": a merge stage doesn't take skills, agent.`],
  ],
  [
    "report named after a task file",
    [spec, report("brief"), build, merge],
    [`stage "brief": a report stage can't be named brief`],
  ],
  ["advance", [spec, { ...build, advance: "never" }, merge], [`stage "build": advance must be auto or approve.`]],
  ["no spec", [build, merge], [`no spec stage: ${specRule}`]],
  ["two specs", [spec, { ...spec, name: "again" }, build, merge], [`stage "again": ${specRule}`]],
  ["spec not first", [build, spec, merge], [`stage "spec": ${specRule}`]],
  ["no build", [spec, merge], ["no build stage"]],
  ["no merge", [spec, build], [`no merge stage: ${mergeRule}`]],
  ["two merges", [spec, build, merge, { ...merge, name: "again" }], [`stage "again": ${mergeRule}`]],
  ["merge not last", [spec, build, merge, report("notes")], [`stage "merge": ${mergeRule}`]],
  [
    "build after the last review",
    [spec, build, review, { ...build, name: "more" }, merge],
    [`stage "more": no build stage may come after the last review stage.`],
  ],
  [
    "nine stages",
    [spec, build, ...["a", "b", "c", "d", "e", "f"].map(report), merge],
    [`stage "merge": there can be at most 8 stages.`],
  ],
];
for (const [name, list, wanted] of broken) {
  test(`a lifecycle rule: ${name}`, () => {
    const got = lifecycleProblems(list);
    expect(got).toHaveLength(wanted.length);
    wanted.forEach((w, i) => expect(got[i]).toContain(w));
  });
}

test("a misplaced instruction key under lifecycles: names the lifecycle too", () => {
  const stages = [spec, build, { ...review, skills: ["x"] }, merge];
  expect(namedLifecycleProblems({ feature: { when: "New behaviour.", stages } }, "feature")).toEqual([
    `lifecycle "feature" stage "review": put skills under instructions.`,
  ]);
});

test("a lifecycle may have 8 stages, no review, and agent settings on a review stage", () => {
  expect(lifecycleProblems([spec, build, ...["a", "b", "c", "d", "e"].map(report), merge])).toEqual([]);
  expect(lifecycleProblems([spec, build, merge])).toEqual([]);
  expect(lifecycleProblems([spec, build, { ...review, agent: "codex", model: "x", effort: "low" }, merge])).toEqual([]);
});

test("a broken lifecycle is reported and never swapped for the default list", async () => {
  const { repo, home } = await setup({ workflow: "lifecycle:\n  - kind: build\n" });
  expect(await kinds(repo, home)).toEqual([["build", "build"]]);
  const messages = (await checkConfig(repo, home)).lifecycle.map((p) => p.message);
  expect(messages).toHaveLength(2);
  await expect(startRuntime({ cwd: repo, demo: false, home })).rejects.toThrow(messages.join(" "));
});

test("done.checkRetries defaults to 1, keeps 0, and a bad value is skipped with a warning", async () => {
  const load = async (done: string) => {
    const { repo, home } = await setup({ workflow: `done:\n  checks: []\n${done}` });
    return {
      retries: (await loadWorkflow(repo, home)).done.checkRetries,
      skipped: (await checkConfig(repo, home)).skipped.map((p) => p.message),
    };
  };
  expect(await load("")).toEqual({ retries: 1, skipped: [] });
  expect(await load("  checkRetries: 0\n")).toEqual({ retries: 0, skipped: [] });
  expect(await load("  checkRetries: 3\n")).toEqual({ retries: 3, skipped: [] });
  expect(await load("  checkRetries: -1\n")).toEqual({
    retries: 1,
    skipped: [".orbit/workflow.yaml: done.checkRetries isn't a whole number, 0 or above, so it's 1."],
  });
});

// ADR 0022's named workflow.
const named = `workflows:
  pr:
    target: pr
    post: comment
    steps:
      - name: context
        kind: report
        instructions:
          skills: [code-map]
      - kind: report
        model: opus
        effort: high
        checks: [bun run lint]
      - name: security
        kind: review
        maxReviews: 1
        reviewers:
          - { agent: codex }
        fallback: { agent: claude }
        instructions:
          skills: [security-review]
  quiet:
    target: pr
    steps:
      - kind: review
`;

test("a valid workflows: block loads each workflow with its steps in order, and launches", async () => {
  const { repo, home } = await setup({ workflow: named });
  const { workflows } = await loadWorkflow(repo, home);
  expect(Object.keys(workflows)).toEqual(["pr", "quiet"]);
  expect(workflows.pr).toEqual({
    target: "pr",
    post: "comment",
    steps: [
      { kind: "report", name: "context", agent: "claude", instructions: "Use these skills: code-map.", checks: [] },
      { kind: "report", name: "report", agent: "claude", model: "opus", effort: "high", checks: ["bun run lint"] },
      {
        kind: "review",
        name: "security",
        reviewers: [{ agent: "codex" }],
        fallback: { agent: "claude" },
        maxReviews: 1,
        instructions: "Use these skills: security-review.",
        checks: [],
      },
    ],
  });
  expect(workflows.quiet!.post).toBeUndefined();
  expect(workflows.quiet!.steps).toMatchObject([
    { kind: "review", name: "review", reviewers: defaultWorkflow.reviewers, maxReviews: defaultWorkflow.maxReviews },
  ]);
  expect(await checkConfig(repo, home)).toEqual({ unknownAgents: [], lifecycle: [], skipped: [] });
  const rt = await startRuntime({
    cwd: repo,
    demo: false,
    home,
    agents: { orchestrator: async () => ({ async prompt() {}, async cancel() {}, close() {} }) },
  });
  try {
    await rt.ready;
  } finally {
    rt.stop();
  }
});

test("with no workflows: block there are no workflows", async () => {
  expect(defaultWorkflow.workflows).toEqual({});
  for (const files of [{}, { workflow: "done:\n  checks: []\n" }]) {
    const { repo, home } = await setup(files);
    expect((await loadWorkflow(repo, home)).workflows).toEqual({});
    expect((await checkConfig(repo, home)).lifecycle).toEqual([]);
  }
});

const onlyRead = "a named workflow edits and merges nothing, so only report and review steps are allowed.";
const oneStep = "steps must be a list with at least one step.";
const steps = (list: string) => `workflows:\n  pr:\n    target: pr\n    steps: ${list}\n`;
const badWorkflows: [string, string, string][] = [
  ["build step", steps("[{ kind: build, name: fix }]"), `workflow "pr" step "fix": ${onlyRead}`],
  ["merge step", steps("[{ kind: merge }]"), `workflow "pr" step "merge": ${onlyRead}`],
  ["not a map", "workflows: [pr]\n", "workflows: must be a map of name to workflow."],
  ["no target", "workflows:\n  pr:\n    steps: [{ kind: report }]\n", `workflow "pr": target must be pr.`],
  [
    "bad target",
    "workflows:\n  pr:\n    target: push\n    steps: [{ kind: report }]\n",
    `workflow "pr": target must be pr.`,
  ],
  ["bad post", steps("[{ kind: report }]") + "    post: approve\n", `workflow "pr": post must be comment, or unset.`],
  ["no steps", "workflows:\n  pr:\n    target: pr\n", `workflow "pr": ${oneStep}`],
  ["empty steps", steps("[]"), `workflow "pr": ${oneStep}`],
  ["unknown kind", steps("[{ kind: spec }]"), `workflow "pr" step "spec": kind must be report or review.`],
  ["no kind or name", steps("[{}]"), `workflow "pr" step 1: kind must be report or review.`],
  [
    "duplicate name",
    steps("[{ kind: report }, { kind: review, name: report }]"),
    `workflow "pr" step "report": step names must be unique within a workflow.`,
  ],
];
for (const [name, workflow, message] of badWorkflows) {
  test(`a workflow rule stops the launch: ${name}`, async () => {
    const { repo, home } = await setup({ workflow });
    const line = `.orbit/workflow.yaml: ${message}`;
    expect((await checkConfig(repo, home)).lifecycle.map((p) => p.message)).toEqual([line]);
    await expect(startRuntime({ cwd: repo, demo: false, home })).rejects.toThrow(line);
  });
}

test("orbit and orbit serve exit 1 with one plain line for a build or merge step", async () => {
  const cli = join(import.meta.dir, "../src/cli.ts");
  for (const kind of ["build", "merge"]) {
    const { repo, home } = await setup({ workflow: steps(`[{ kind: ${kind} }]`) });
    for (const args of [[], ["serve"]]) {
      const r = await $`${process.execPath} ${cli} ${args}`
        .cwd(repo)
        .env({ ...process.env, HOME: home })
        .quiet()
        .nothrow();
      expect(r.exitCode).toBe(1);
      expect(r.stderr.toString().trim()).toBe(`.orbit/workflow.yaml: workflow "pr" step "${kind}": ${onlyRead}`);
    }
  }
});

test("an unknown agent in a workflow stops the launch, naming the workflow and step", async () => {
  for (const [list, role] of [
    ["[{ name: context, kind: report, agent: aider }]", "workflows.pr.context"],
    ["[{ name: security, kind: review, reviewers: [{ agent: aider }] }]", "workflows.pr.security reviewer 1"],
    ["[{ kind: review, fallback: { agent: aider } }]", "workflows.pr.review fallback"],
  ] as const) {
    const { repo, home } = await setup({ workflow: steps(list) });
    await expect(startRuntime({ cwd: repo, demo: false, home })).rejects.toThrow(
      `.orbit/workflow.yaml: ${role} names the agent "aider"`,
    );
  }
});

const three = [{ kind: "spec" }, { kind: "build" }, { kind: "merge" }];
const good = { when: "A fix.", stages: three };
const nameBroken =
  "name must be a short lowercase word: letters, digits and dashes, starting with a letter, at most 20 characters.";

/** checkConfig's lifecycle messages without the file, for a workflow.yaml written as an object. JSON is YAML. */
const lifecycleMessages = async (workflow: object) => {
  const { repo, home } = await setup({ workflow: JSON.stringify(workflow) });
  return (await checkConfig(repo, home)).lifecycle.map((p) => p.message.replace(".orbit/workflow.yaml: ", ""));
};
const noDefault = "defaultLifecycle is missing. Name one of the lifecycles.";
const noMap = "lifecycles: must be a map of name to lifecycle, with at least one.";

test("lifecycles: that breaks no rule has no problems, so orbit launches", async () => {
  const { repo, home } = await setup({
    workflow: JSON.stringify({ defaultLifecycle: "bugfix", lifecycles: { bugfix: good } }),
  });
  expect(await checkConfig(repo, home)).toEqual({ unknownAgents: [], lifecycle: [], skipped: [] });
});

test("lifecycles: and defaultLifecycle report every refusal in ADR 0025", async () => {
  const named = (lifecycles: unknown, defaultLifecycle: unknown = "bugfix") => ({ defaultLifecycle, lifecycles });
  const cases: [object, string[]][] = [
    ...(["lifecycle", "stages", "merge"] as const).map((key): [object, string[]] => [
      { ...named({ bugfix: good }), [key]: key === "lifecycle" ? three : {} },
      [`has both lifecycles: and ${key}:. Keep only one.`],
    ]),
    [{ lifecycles: { bugfix: good } }, [noDefault]],
    [named({ bugfix: good }, "feature"), [`defaultLifecycle names "feature", and there's no lifecycle by that name.`]],
    [{ defaultLifecycle: "bugfix" }, ["defaultLifecycle is written without lifecycles:."]],
    [{ lifecycles: {} }, [noMap, noDefault]],
    [{ lifecycles: null }, [noMap, noDefault]],
    [{ lifecycles: [good] }, [noMap, noDefault]],
    [named({ Bug: good }, "Bug"), [`lifecycle "Bug": ${nameBroken}`]],
    [named({ ["a".repeat(21)]: good }, "a".repeat(21)), [`lifecycle "${"a".repeat(21)}": ${nameBroken}`]],
    [named({ plan: good }, "plan"), [`lifecycle "plan": name can't be plan.`]],
    [named({ bugfix: { stages: three } }), [`lifecycle "bugfix": when must say what the lifecycle is for.`]],
    [
      named({ bugfix: { when: "  ", stages: three } }),
      [`lifecycle "bugfix": when must say what the lifecycle is for.`],
    ],
    [named({ bugfix: { when: 3, stages: three } }), [`lifecycle "bugfix": when must say what the lifecycle is for.`]],
    [named({ bugfix: { when: "A fix." } }), [`lifecycle "bugfix": has no stages.`]],
    [
      named({ bugfix: { ...good, autonomy: "balanced" } }),
      [`lifecycle "bugfix": a lifecycle takes when and stages, not autonomy.`],
    ],
    [named({ bugfix: { when: "A fix.", stages: {} } }), [`lifecycle "bugfix": stages must be a list of stages.`]],
  ];
  for (const [workflow, expected] of cases) expect(await lifecycleMessages(workflow)).toEqual(expected);
});

test("each named lifecycle's stages follow the rules of lifecycle:, and each message names the lifecycle", async () => {
  for (const [, stages, expected] of broken) {
    const named = lifecycleProblems(stages, "bugfix");
    expect(named).toEqual(
      lifecycleProblems(stages).map((m) =>
        m.replace(/^lifecycle/, 'lifecycle "bugfix"').replace(": must be a list", ": stages must be a list"),
      ),
    );
    expect(named.length).toBe(expected.length);
  }
  const messages = await lifecycleMessages({
    defaultLifecycle: "bugfix",
    lifecycles: {
      bugfix: {
        when: "A fix.",
        stages: [{ kind: "spec" }, { kind: "build" }, { kind: "review", advance: "later" }, { kind: "merge" }],
      },
      feature: { when: "New.", stages: [{ kind: "build" }, { kind: "merge" }] },
    },
  });
  expect(messages).toEqual([
    `lifecycle "bugfix" stage "review": advance must be auto or approve.`,
    `lifecycle "feature" has no spec stage: there must be exactly one spec stage, and it comes first.`,
  ]);
});

test("an unknown agent or a bad maxReviews anywhere in a named lifecycle is reported", async () => {
  const stages = [
    { kind: "spec", agent: "aider" },
    { kind: "report", name: "design", agent: "llama" },
    { kind: "build", escalate: { agent: "gpt" } },
    { kind: "review", maxReviews: 0, reviewers: [{ agent: "grok" }], fallback: { agent: "qwen" } },
    { kind: "merge" },
  ];
  const { repo, home } = await setup({
    workflow: JSON.stringify({
      defaultLifecycle: "feature",
      lifecycles: { feature: good, bugfix: { when: "A fix.", stages } },
    }),
  });
  const found = await checkConfig(repo, home);
  expect(
    found.unknownAgents.map((p) => p.message.split(" names the agent ")[0]!.replace(".orbit/workflow.yaml: ", "")),
  ).toEqual([
    "lifecycles.bugfix.spec",
    "lifecycles.bugfix.design",
    "lifecycles.bugfix.build escalate",
    "lifecycles.bugfix.review reviewer 1",
    "lifecycles.bugfix.review fallback",
  ]);
  expect(found.skipped.map((p) => p.message)).toEqual([
    ".orbit/workflow.yaml: lifecycles.bugfix.review.maxReviews isn't a whole number above 0, so it's 3.",
  ]);
});

test("a workflow that writes only the old owned key ignores it and keeps the default owned.alsoEditable", async () => {
  const old = await setup({ workflow: "owned:\n  auto" + "Widen: [test/**]\n" });
  expect((await loadWorkflow(old.repo, old.home)).owned.alsoEditable).toEqual(testGlobs);
});

test("a budget that isn't a number of 0 or more stops launch, naming the file and key", async () => {
  const bad: [string, object, string][] = [
    [
      "team",
      { budget: { tokensPerTask: "2M" } },
      `.orbit/config.json: budget.tokensPerTask is "2M". It must be a number of 0 or more.`,
    ],
    [
      "team",
      { budget: { tokensPerTask: -1 } },
      `.orbit/config.json: budget.tokensPerTask is -1. It must be a number of 0 or more.`,
    ],
    [
      "team",
      { budget: { totalTokens: -1 } },
      `.orbit/config.json: budget.totalTokens is -1. It must be a number of 0 or more.`,
    ],
    [
      "mine",
      { budget: { tokensPerTask: "2M" } },
      `~/.config/orbit/config.json: budget.tokensPerTask is "2M". It must be a number of 0 or more.`,
    ],
    [
      "mine",
      { budget: { totalTokens: -1 } },
      `~/.config/orbit/config.json: budget.totalTokens is -1. It must be a number of 0 or more.`,
    ],
    [
      "team",
      { budget: 5 },
      `.orbit/config.json: budget is 5. It must be an object with tokensPerTask and totalTokens, each a number of 0 or more.`,
    ],
  ];
  for (const [who, cfg, message] of bad) {
    const { repo, home } = await setup({ [who === "team" ? "team" : "mine"]: cfg });
    expect((await checkConfig(repo, home)).lifecycle.map((p) => p.message)).toEqual([message]);
  }
  for (const budget of [{ tokensPerTask: 2000000 }, { tokensPerTask: 0, totalTokens: 5 }, undefined]) {
    const { repo, home } = await setup({ team: budget ? { budget } : {} });
    expect((await checkConfig(repo, home)).lifecycle).toEqual([]);
  }
});

test("a personal budget layers over the team's", async () => {
  const { repo, home } = await setup({
    team: { budget: { tokensPerTask: 1, totalTokens: 2 } },
    mine: { budget: { tokensPerTask: 3 } },
  });
  expect((await loadSettings(repo, home)).budget).toEqual({ tokensPerTask: 3, totalTokens: 2 });
});

test("orchestrator.pickSkillsForTasks is off by default, loads from either file with the personal one winning, and a bad value is off and skipped", async () => {
  const at = async (files: { team?: object; mine?: object }) => {
    const { repo, home } = await setup(files);
    return {
      on: (await loadSettings(repo, home)).orchestrator.pickSkillsForTasks ?? false,
      skipped: (await checkConfig(repo, home)).skipped.map((p) => p.message),
    };
  };
  const set = (pickSkillsForTasks: unknown) => ({ orchestrator: { pickSkillsForTasks } });
  expect(await at({})).toEqual({ on: false, skipped: [] });
  expect(await at({ team: set(true) })).toEqual({ on: true, skipped: [] });
  expect(await at({ mine: set(true) })).toEqual({ on: true, skipped: [] });
  expect(await at({ team: set(true), mine: set(false) })).toEqual({ on: false, skipped: [] });
  expect(await at({ team: set(false), mine: set(true) })).toEqual({ on: true, skipped: [] });
  expect(await at({ mine: set("yes") })).toEqual({
    on: false,
    skipped: ["~/.config/orbit/config.json: orchestrator.pickSkillsForTasks isn't true or false, so it's off."],
  });
});

test("orchestrator.compactAtTokens loads from either file with the personal one winning, 0 is off, and a bad value is skipped", async () => {
  const at = async (files: { team?: object; mine?: object }) => {
    const { repo, home } = await setup(files);
    return {
      value: (await loadSettings(repo, home)).orchestrator.compactAtTokens,
      skipped: (await checkConfig(repo, home)).skipped,
    };
  };
  expect(await at({})).toEqual({ value: 120000, skipped: [] });
  expect((await at({ team: { orchestrator: { compactAtTokens: 50000 } } })).value).toBe(50000);
  expect(
    (await at({ team: { orchestrator: { compactAtTokens: 50000 } }, mine: { orchestrator: { compactAtTokens: 0 } } }))
      .value,
  ).toBe(0);
  for (const bad of [-1, 1.5, "20k"]) {
    const got = await at({ mine: { orchestrator: { compactAtTokens: bad } } });
    expect(got.value).toBe(120000);
    expect(got.skipped.map((p) => p.message)).toEqual([
      `~/.config/orbit/config.json: orchestrator.compactAtTokens is ${JSON.stringify(bad)}. It must be a whole number of 0 or more, so the default 120000 applies.`,
    ]);
  }
});

test("skills merge by name across the two config files, the personal one winning, and the orchestrator keeps all by default", async () => {
  const { repo, home } = await setup({
    team: {
      skills: [{ name: "code-review", roles: ["reviewer"] }, { name: "grilling" }, { name: "pdf", roles: ["worker"] }],
    },
    mine: {
      skills: [
        { name: "code-review", roles: ["worker", "reviewer"] },
        { name: "tdd", roles: ["orchestrator"] },
      ],
    },
  });
  const rules = (await loadSettings(repo, home)).skills!;
  expect(rules).toEqual([
    { name: "code-review", roles: ["worker", "reviewer"] },
    { name: "grilling" },
    { name: "pdf", roles: ["worker"] },
    { name: "tdd", roles: ["orchestrator"] },
  ]);
  expect(skillsFor(rules, "worker")).toEqual(["code-review", "grilling", "pdf"]);
  expect(skillsFor(rules, "spec")).toEqual(["grilling"]);
  expect(skillsFor(rules, "report", ["extra", "grilling"])).toEqual(["grilling", "extra"]);
  // An entry that names the orchestrator limits it to those. An entry with no roles doesn't.
  expect(skillsFor(rules, "orchestrator")).toEqual(["tdd"]);
  expect(skillsFor([{ name: "grilling" }], "orchestrator")).toBe("all");
  expect(skillsFor(undefined, "orchestrator")).toBe("all");
  expect(skillsFor(undefined, "worker")).toEqual([]);
  const bare = await setup();
  expect((await loadSettings(bare.repo, bare.home)).skills).toBeUndefined();
});

test("a skills entry with no name or roles that isn't a list is skipped, and an unknown role is reported and ignored", async () => {
  const { repo, home } = await setup({
    team: {
      skills: [
        { roles: ["worker"] },
        { name: "a", roles: "worker" },
        { name: "b", roles: ["worker", "boss"] },
        { name: "c" },
      ],
    },
    mine: { skills: "grilling" },
  });
  expect((await loadSettings(repo, home)).skills).toEqual([{ name: "b", roles: ["worker"] }, { name: "c" }]);
  const said = (await checkConfig(repo, home)).skipped.map((s) => s.message);
  expect(said).toHaveLength(4);
  expect(said[0]).toContain(".orbit/config.json: skills[0] is skipped: it has no name");
  expect(said[1]).toContain("skills[1] (a) is skipped: roles isn't a list");
  expect(said[2]).toContain('skills[2] (b) names "boss"');
  expect(said[3]).toContain("~/.config/orbit/config.json: skills isn't a list");
});

test("modelSkills entries merge by agent and model, the personal one winning, and match the model exactly", async () => {
  const { repo, home } = await setup({
    team: {
      modelSkills: [
        { agent: "claude", model: "haiku", skills: ["team"] },
        { agent: "codex", model: "haiku", skills: ["codex"] },
        { agent: "claude", model: "sonnet", skills: ["off"] },
      ],
    },
    mine: {
      modelSkills: [
        { agent: "claude", model: "haiku", skills: ["mine", "mine", "tdd"] },
        { agent: "claude", model: "sonnet", skills: [] },
      ],
    },
  });
  const rules = loadModelRules(repo, home);
  expect((await loadSettings(repo, home)).modelSkills).toEqual(rules);
  expect(modelSkills(rules, { agent: "claude", model: "haiku" })).toEqual(["mine", "tdd"]);
  expect(modelSkills(rules, { agent: "codex", model: "haiku" })).toEqual(["codex"]);
  expect(modelSkills(rules, { agent: "claude", model: "sonnet" })).toEqual([]);
  for (const model of ["claude-haiku-5-5", "Haiku", undefined])
    expect(modelSkills(rules, { agent: "claude", model })).toEqual([]);
  // The orchestrator's skills come from the skills list alone.
  expect((await loadSettings(repo, home)).skills).toBeUndefined();
  // Both files are read on each call.
  await Bun.write(join(home, ".config/orbit/config.json"), "{}");
  expect(modelSkills(loadModelRules(repo, home), { agent: "claude", model: "haiku" })).toEqual(["team"]);
});

test("a bad modelSkills entry is skipped with a warning, and the rest count", async () => {
  const { repo, home } = await setup({
    team: {
      modelSkills: [
        { model: "haiku", skills: ["a"] },
        { agent: "aider", model: "m", skills: ["a"] },
        { agent: "claude", skills: ["a"] },
        { agent: "claude", model: "opus", skills: "a" },
        { agent: "claude", model: "haiku", skills: ["a", 3] },
      ],
    },
    mine: { modelSkills: {} },
  });
  expect(loadModelRules(repo, home)).toEqual([{ agent: "claude", model: "haiku", skills: ["a"] }]);
  expect((await checkConfig(repo, home)).skipped.map((s) => s.message)).toEqual([
    ".orbit/config.json: modelSkills[0] is skipped: it has no agent.",
    '.orbit/config.json: modelSkills[1] is skipped: Orbit doesn\'t run the agent "aider".',
    ".orbit/config.json: modelSkills[2] (claude) is skipped: it has no model.",
    ".orbit/config.json: modelSkills[3] (claude/opus) is skipped: skills isn't a list.",
    ".orbit/config.json: modelSkills[4] (claude/haiku) has skills that aren't names, so they're ignored.",
    "~/.config/orbit/config.json: modelSkills isn't a list, so it's skipped.",
  ]);
});

test("a task's skills go to the worker unless roles are named, and a name given twice is one entry", () => {
  expect(taskSkills(undefined)).toEqual([]);
  expect(
    taskSkills([
      { name: "pdf" },
      { name: "tdd", roles: [] },
      { name: "review", roles: ["reviewer"] },
      { name: "pdf", roles: ["reviewer", "worker"] },
    ]),
  ).toEqual([
    { name: "pdf", roles: ["worker", "reviewer"] },
    { name: "tdd", roles: ["worker"] },
    { name: "review", roles: ["reviewer"] },
  ]);
  const bad: [unknown, string][] = [
    ["pdf", "must be a list"],
    [["pdf"], "has no name"],
    [[{ name: " " }], "has no name"],
    [[{ name: "../pdf" }], "isn't one"],
    [[{ name: "a, b" }], "isn't one"],
    [[{ name: "pdf", roles: "worker" }], "aren't a list"],
    [[{ name: "pdf", roles: ["boss"] }], '"boss"'],
  ];
  for (const [raw, why] of bad) expect(() => taskSkills(raw)).toThrow(why);
});

test("a stage's instructions.skills reads back from its instructions text", async () => {
  expect(instructionSkills("Use these skills: grill, pdf.\nAlways: be brief")).toEqual(["grill", "pdf"]);
  expect(instructionSkills("Be brief.")).toEqual([]);
  expect(instructionSkills(undefined)).toEqual([]);
  // A model's skills have their own line, which isn't read as the stage's.
  expect(instructionSkills(modelSkillsLine(["pdf"]))).toEqual([]);
});

test("an unknown key under instructions.rules is left out of the prompt and reported, wherever instructions load", async () => {
  const bad = {
    skills: ["pdf"],
    rules: { always: ["Test it"], nevr: ["Weaken a test"], never: ["Push"] },
    prompt: "Be brief.",
  };
  const loaded = "Use these skills: pdf.\nAlways: Test it\nNever: Push\nBe brief.";
  const message = (file: string, at: string, key = "nevr") =>
    `${file}: ${at}.rules.${key} isn't a key Orbit knows, so it's skipped. The keys are always and never.`;
  const wf = ".orbit/workflow.yaml";

  const stages = await setup({
    workflow: JSON.stringify({
      stages: {
        spec: { instructions: bad },
        build: { research: { instructions: bad }, design: { instructions: bad }, implement: { instructions: bad } },
      },
    }),
  });
  const w = await loadWorkflow(stages.repo, stages.home);
  expect([w.spec, w.research, w.design, w.implement].map((s) => s?.instructions)).toEqual([
    loaded,
    loaded,
    loaded,
    loaded,
  ]);
  const found = await checkConfig(stages.repo, stages.home);
  expect(found.skipped.map((p) => p.message)).toEqual(
    ["spec", "build.research", "build.design", "build.implement"].map((at) => message(wf, `stages.${at}.instructions`)),
  );
  expect([found.lifecycle, found.unknownAgents]).toEqual([[], []]);

  const list = [{ kind: "spec", instructions: bad }, { kind: "build", instructions: bad }, { kind: "merge" }];
  const written = await setup({ workflow: JSON.stringify({ lifecycle: list }) });
  expect((await loadWorkflow(written.repo, written.home)).spec.instructions).toBe(loaded);
  expect((await checkConfig(written.repo, written.home)).skipped.map((p) => p.message)).toEqual([
    message(wf, "lifecycle.spec.instructions"),
    message(wf, "lifecycle.build.instructions"),
  ]);

  const named = await setup({
    workflow: JSON.stringify({
      lifecycles: { quick: { when: "small", stages: list } },
      defaultLifecycle: "quick",
      workflows: { pr: { target: "pr", steps: [{ kind: "review", instructions: bad }] } },
    }),
  });
  const loadedNamed = await loadWorkflow(named.repo, named.home);
  expect([
    loadedNamed.spec.instructions,
    (loadedNamed.workflows!.pr!.steps[0] as { instructions?: string }).instructions,
  ]).toEqual([loaded, loaded]);
  expect((await checkConfig(named.repo, named.home)).skipped.map((p) => p.message)).toEqual(
    ["lifecycles.quick.spec", "lifecycles.quick.build", "workflows.pr.review"].map((at) =>
      message(wf, `${at}.instructions`),
    ),
  );

  // Each unknown key gets its own entry, in either config.json.
  const team = await setup({ team: { orchestrator: { instructions: { rules: { nevr: ["a"], alway: ["b"] } } } } });
  expect((await loadSettings(team.repo, team.home)).orchestrator.instructions).toBeUndefined();
  expect((await checkConfig(team.repo, team.home)).skipped.map((p) => p.message)).toEqual(
    ["nevr", "alway"].map((k) => message(".orbit/config.json", "orchestrator.instructions", k)),
  );
  const mine = await setup({ mine: { orchestrator: { instructions: bad } } });
  expect((await loadSettings(mine.repo, mine.home)).orchestrator.instructions).toBe(loaded);
  expect((await checkConfig(mine.repo, mine.home)).skipped.map((p) => p.message)).toEqual([
    message("~/.config/orbit/config.json", "orchestrator.instructions"),
  ]);
});

test("instructions with only always and never, or plain text, load as written and report nothing", async () => {
  const { repo, home } = await setup({
    workflow: JSON.stringify({
      stages: {
        spec: { instructions: { rules: { never: ["Push"], always: ["Test it"] } } },
        build: { implement: { instructions: "Be brief." } },
      },
    }),
    team: { orchestrator: { instructions: { rules: { always: ["Ask"] } } } },
  });
  const w = await loadWorkflow(repo, home);
  expect([w.spec.instructions, w.implement.instructions]).toEqual(["Never: Push\nAlways: Test it", "Be brief."]);
  expect((await loadSettings(repo, home)).orchestrator.instructions).toBe("Always: Ask");
  expect((await checkConfig(repo, home)).skipped).toEqual([]);
});
