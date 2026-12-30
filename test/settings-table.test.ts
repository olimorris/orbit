import { expect, test } from "bun:test";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { configReport } from "../src/commands/config.ts";
import { takesEffect, type ConfigFile } from "../src/config/change.ts";
import { FILES, SETTINGS, settingNames, type Layer, type Setting, type SettingName } from "../src/config/settings.ts";
import {
  checkConfig,
  loadSettings,
  loadWorkflow,
  pruneTasksAfterDays,
  tuiDownloadParsers,
  tuiNotify,
  tuiThreads,
} from "../src/config/workflow.ts";

type Written = Partial<Record<Layer, object>>;

/** Runs `use` on a repo and a home folder holding these files. JSON is YAML too, so workflow.yaml is written as JSON. */
async function on<T>(files: Written, use: (repo: string, home: string) => Promise<T>): Promise<T> {
  const dir = await mkdtemp(join(tmpdir(), "orbit-settings-"));
  const home = join(dir, "home");
  try {
    for (const [layer, content] of Object.entries(files))
      await Bun.write(
        layer === "mine" ? join(home, ".config/orbit/config.json") : join(dir, FILES[layer as Layer]),
        JSON.stringify(content),
      );
    return await use(dir, home);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}
/** A config with one setting, by its full name. */
const only = (name: string, value: unknown): object =>
  name.split(".").reduceRight<any>((inner, key) => ({ [key]: inner }), value);
const skipped = (files: Written) =>
  on(files, async (repo, home) => {
    const found = await checkConfig(repo, home);
    expect([...found.lifecycle, ...found.unknownAgents]).toEqual([]);
    return found.skipped.map((p) => p.message);
  });
/** "value | source" of every row, by label. */
const report = (files: Written, editor = "") =>
  on(files, async (repo, home) => {
    const r = await configReport(repo, home, editor);
    if (!r.ok) throw new Error(r.error);
    return Object.fromEntries(
      r.groups.flatMap((g) => g.rows).map((row) => [row.label, `${row.value} | ${row.source}`]),
    );
  });
const label = (name: string) => (name === "keepAwake" ? "keep awake" : name);
const settings =
  <T>(pick: (s: Awaited<ReturnType<typeof loadSettings>>) => T) =>
  (repo: string, home: string) =>
    loadSettings(repo, home).then(pick);
const workflow =
  <T>(pick: (w: Awaited<ReturnType<typeof loadWorkflow>>) => T) =>
  (repo: string, home: string) =>
    loadWorkflow(repo, home).then(pick);

/** Each setting whose bad value used to say nothing: the warning after its name, the value then used and its source. */
const newlyReported: {
  name: SettingName;
  bad: unknown;
  says: string;
  used: unknown;
  load: (repo: string, home: string) => Promise<unknown>;
  row: string;
}[] = [
  {
    name: "checks.timeoutMinutes",
    bad: "soon",
    says: 'is "soon". It must be a number above 0, so it\'s skipped.',
    used: 15,
    load: settings((s) => s.checks.timeoutMinutes),
    row: "15 | the default",
  },
  {
    name: "checks.concurrency",
    bad: 1.5,
    says: "is 1.5. It must be a whole number above 0, so it's skipped.",
    used: 1,
    load: settings((s) => s.checks.concurrency),
    row: "1 | the default",
  },
  {
    name: "keepAwake",
    bad: "no",
    says: 'is "no". It must be true or false, so it\'s skipped.',
    used: true,
    load: settings((s) => s.keepAwake),
    row: "on | the default",
  },
  {
    name: "workers.startOverlappingTasks",
    bad: 1,
    says: "is 1. It must be true or false, so it's skipped.",
    used: true,
    load: settings((s) => s.workers.startOverlappingTasks),
    row: "on | the default",
  },
  {
    name: "orchestrator.foundIssues",
    bad: "nope",
    says: 'is "nope". It must be "ask", "roadmap" or "task", so it\'s "roadmap".',
    used: "roadmap",
    load: settings((s) => s.orchestrator.foundIssues),
    row: "roadmap | used for a bad value",
  },
  {
    name: "orchestrator.reviewNits",
    bad: 3,
    says: 'is 3. It must be "ignore", "roadmap" or "task", so it\'s "roadmap".',
    used: "roadmap",
    load: settings((s) => s.orchestrator.reviewNits),
    row: "roadmap | used for a bad value",
  },
  {
    name: "roadmap",
    bad: 4,
    says: "is 4. It must be a path, as text, so it's skipped.",
    used: "docs/ROADMAP.md",
    load: settings((s) => s.roadmap),
    row: "docs/ROADMAP.md | the default",
  },
  {
    name: "adr",
    bad: ["docs/adr"],
    says: 'is ["docs/adr"]. It must be a folder, as text, so it\'s skipped.',
    used: undefined,
    load: settings((s) => s.adr),
    row: "none | the default",
  },
  {
    name: "pruneTasksAfterDays",
    bad: -1,
    says: "is -1. It must be a whole number of 0 or more, so the default 30 applies.",
    used: 30,
    load: async (_, home) => pruneTasksAfterDays(home),
    row: "30 | the default",
  },
  {
    name: "tui.threads",
    bad: "loud",
    says: 'is "loud". It must be "full" or "quiet", so the default "quiet" applies.',
    used: "quiet",
    load: (_, home) => tuiThreads(home),
    row: "quiet | the default",
  },
  {
    name: "tui.notify",
    bad: "no",
    says: 'is "no". It must be true or false, so the default true applies.',
    used: true,
    load: async (_, home) => tuiNotify(home),
    row: "on | the default",
  },
  {
    name: "tui.downloadParsers",
    bad: "yes",
    says: 'is "yes". It must be true or false, so the default false applies.',
    used: false,
    load: async (_, home) => tuiDownloadParsers(home),
    row: "off | the default",
  },
  {
    name: "hooks.worktreeSetup",
    bad: ["a", 1],
    says: "isn't a command or a list of commands, so it's skipped.",
    used: undefined,
    load: workflow((w) => w.hooks.worktreeSetup),
    row: "none | the default",
  },
  {
    name: "done.criteria",
    bad: "be good",
    says: "isn't a list, so there are none.",
    used: [],
    load: workflow((w) => w.done.criteria),
    row: "none | the default",
  },
];

for (const { name, bad, says, used, load, row } of newlyReported) {
  const { files } = SETTINGS[name] as Setting<unknown>;
  test(`a bad ${name} is reported once, by file and key, and the report shows what's used instead`, async () => {
    for (const layer of files) {
      const wrong = { [layer]: only(name, bad) };
      expect(await skipped(wrong)).toEqual([`${FILES[layer]}: ${name} ${says}`]);
      expect(await on(wrong, load)).toEqual(used);
      expect((await report(wrong))[label(name)]).toBe(row);
    }
  });
}

test.each(["reposWithoutSandbox", "reposWithoutWorkerSandbox"] as const)(
  "a bad %s entry is skipped with a warning, and the good ones still count",
  async (name) => {
    const mine = { [name]: ["~/a", "b", 3] };
    const why = (n: number, v: string) =>
      `${FILES.mine}: ${name}[${n}] is ${v}. It must be a folder that is absolute or starts with ~/, so it's skipped.`;
    expect(await skipped({ mine })).toEqual([why(1, '"b"'), why(2, "3")]);
    expect(
      await on(
        { mine },
        settings((s) => s[name]),
      ),
    ).toEqual(["~/a"]);
    const wrong = { mine: { [name]: "~/a" } };
    expect(await skipped(wrong)).toEqual([`${FILES.mine}: ${name} isn't a list, so the sandbox stays on.`]);
    expect(
      await on(
        wrong,
        settings((s) => s[name]),
      ),
    ).toEqual([]);
    // The repo's own files never set it.
    expect(
      await on(
        { team: mine, workflow: mine },
        settings((s) => s[name]),
      ),
    ).toEqual([]);
  },
);

test("a bad allowedSitesForAllButWorkersAndReviewers never opens more than it names, and the repo's files can't set it", async () => {
  const name = "allowedSitesForAllButWorkersAndReviewers",
    used = settings((s) => s[name]);
  const why = (n: number, v: string) =>
    `${FILES.mine}: ${name}[${n}] is ${v}. It must be a host name like "docs.example.com" or "*.example.com", so it's skipped.`;
  const mine = only(name, ["docs.example.com", "https://a.example", "*", 3]);
  expect(await skipped({ mine })).toEqual([why(1, '"https://a.example"'), why(2, '"*"'), why(3, "3")]);
  expect(await on({ mine }, used)).toEqual(["docs.example.com"]);
  // Every site opens only when it's unset. A slip allows none.
  expect(await on({ mine: only(name, ["*"]) }, used)).toEqual([]);
  expect(await skipped({ mine: only(name, "docs.example.com") })).toEqual([
    `${FILES.mine}: ${name} isn't a list, so only each agent's own sites are allowed.`,
  ]);
  expect(await on({ mine: only(name, "docs.example.com") }, used)).toEqual([]);
  expect(await on({}, used)).toBeUndefined();
  expect(await on({ team: mine, workflow: mine }, used)).toBeUndefined();
  expect((await report({}))[name]).toBe("any | the default");
});

test("a bad orchestrator.sandboxAllows entry opens nothing and is reported, the good ones still count, and the repo's files can't set it", async () => {
  const name = "orchestrator.sandboxAllows",
    used = settings((s) => s.orchestrator.sandboxAllows),
    at = `${FILES.mine}: ${name}`;
  const mine = only(name, {
    writableFolders: ["~/notes", "notes", "~/a*"],
    unixSockets: ["/tmp/app.sock", 3],
    localPorts: [5432, 0, 70000, "80", 1.5],
    sites: ["a"],
  });
  const folder = "It must be a folder that is absolute or starts with ~/, with no wildcard, so it's skipped.",
    port = "It must be a port number from 1 to 65535, so it's skipped.";
  expect(await skipped({ mine })).toEqual([
    `${at}.writableFolders[1] is "notes". ${folder}`,
    `${at}.writableFolders[2] is "~/a*". ${folder}`,
    `${at}.unixSockets[1] is 3. It must be one socket's path that is absolute or starts with ~/, with no wildcard, so it's skipped.`,
    `${at}.localPorts[1] is 0. ${port}`,
    `${at}.localPorts[2] is 70000. ${port}`,
    `${at}.localPorts[3] is "80". ${port}`,
    `${at}.localPorts[4] is 1.5. ${port}`,
    `${at}.sites isn't a setting, so it's skipped. ${name} takes writableFolders, unixSockets and localPorts.`,
  ]);
  expect(await on({ mine }, used)).toEqual({
    writableFolders: ["~/notes"],
    unixSockets: ["/tmp/app.sock"],
    localPorts: [5432],
  });
  expect(await skipped({ mine: only(name, ["~/notes"]) })).toEqual([`${at} isn't an object, so it opens nothing.`]);
  expect(await on({ mine: only(name, ["~/notes"]) }, used)).toEqual({});
  expect(await skipped({ mine: only(name, { writableFolders: "~/notes" }) })).toEqual([
    `${at}.writableFolders isn't a list, so it opens nothing.`,
  ]);
  expect(await on({ team: mine, workflow: mine }, used)).toEqual({});
  expect((await report({}))[name]).toBe("nothing more | the default");
});

test("unset and null add no warning for any setting but workers.maxAcrossRepos, and neither does a personal-only one in the repo's file", async () => {
  expect(await skipped({})).toEqual([]);
  for (const name of settingNames) {
    const { files } = SETTINGS[name] as Setting<unknown>;
    const says =
      name === "workers.maxAcrossRepos"
        ? [`${FILES.mine}: workers.maxAcrossRepos is null. It must be a whole number above 0, so it's skipped.`]
        : [];
    for (const layer of files) expect(await skipped({ [layer]: only(name, null) }), name).toEqual(says);
    if (!files.includes("team")) expect(await skipped({ team: only(name, { bad: 1 }) }), name).toEqual([]);
  }
});

test("a bad personal value hands over to the repo's for some settings, and stops there for others", async () => {
  const both = (name: string, bad: unknown, good: unknown) => ({ mine: only(name, bad), team: only(name, good) });
  for (const [name, good, shown] of [
    ["orchestrator.compactAtTokens", 5, "5"],
    ["workers.startOverlappingTasks", false, "off"],
    ["checks.timeoutMinutes", 30, "30"],
    ["checks.concurrency", 4, "4"],
    ["keepAwake", false, "off"],
    ["roadmap", "r.md", "r.md"],
    ["adr", "adrs", "adrs"],
  ] as const)
    expect((await report(both(name, {}, good)))[label(name)], name).toBe(`${shown} | .orbit/config.json`);
  for (const [name, good, row] of [
    ["workers.max", 5, "3 | the default"],
    ["orchestrator.pickSkillsForTasks", true, "off | the default"],
    ["orchestrator.useAgentsOwnMcpServers", true, "off | the default"],
    ["orchestrator.foundIssues", "task", "roadmap | used for a bad value"],
    ["orchestrator.reviewNits", "task", "roadmap | used for a bad value"],
  ] as const)
    expect((await report(both(name, {}, good)))[name], name).toBe(row);
});

test("a null workers.maxAcrossRepos still counts as unset", async () => {
  expect(
    await on(
      { mine: only("workers.maxAcrossRepos", null) },
      settings((s) => s.workers.maxAcrossRepos),
    ),
  ).toBeUndefined();
});

test("a bad workers.max in the repo's file names the number Orbit uses", async () => {
  const says = (file: string, so: string) =>
    `${file}: workers.max is "four". It must be a whole number of 1 or more, so ${so}.`;
  const max = (team: unknown, mine: unknown) => ({ team: only("workers.max", team), mine: only("workers.max", mine) });
  expect(await skipped(max("four", 5))).toEqual([says(FILES.team, `the 5 in ${FILES.mine} applies`)]);
  expect(
    await on(
      max("four", 5),
      settings((s) => s.workers.max),
    ),
  ).toBe(5);
  expect(await skipped(max("four", null))).toEqual([says(FILES.team, "the default 3 applies")]);
  expect((await skipped(max("four", "four"))).sort()).toEqual(
    [says(FILES.team, "the default 3 applies"), says(FILES.mine, "the default 3 applies")].sort(),
  );
  // A bad personal value stops there, so the repo's good one isn't used.
  expect(await skipped(max(5, "four"))).toEqual([says(FILES.mine, "the default 3 applies")]);
});

test("a bad foundIssues or reviewNits is roadmap at every level, and an unset one is the level's", async () => {
  for (const [autonomy, found] of [
    ["hands-on", "ask"],
    ["balanced", "roadmap"],
    ["hands-off", "task"],
  ] as const) {
    const at = (orchestrator?: object) => report({ team: { autonomy, ...(orchestrator ? { orchestrator } : {}) } });
    expect((await at())["orchestrator.foundIssues"]).toBe(`${found} | autonomy ${autonomy}`);
    const bad = await at({ foundIssues: "x", reviewNits: "x" });
    expect(bad["orchestrator.foundIssues"]).toBe("roadmap | used for a bad value");
    expect(bad["orchestrator.reviewNits"]).toBe("roadmap | used for a bad value");
  }
});

test("a bad foundIssues in the repo's file doesn't claim roadmap when the personal value is used", async () => {
  const files = { team: only("orchestrator.foundIssues", "x"), mine: only("orchestrator.foundIssues", "task") };
  expect(await skipped(files)).toEqual([
    '.orbit/config.json: orchestrator.foundIssues is "x". It must be "ask", "roadmap" or "task", so it\'s skipped.',
  ]);
  expect((await report(files))["orchestrator.foundIssues"]).toBe("task | ~/.config/orbit/config.json");
});

test("done.criteria keeps its text entries and reports the rest", async () => {
  const files = { workflow: only("done.criteria", ["Has a test.", { "New behaviour": "is documented" }]) };
  expect(await skipped(files)).toEqual([
    ".orbit/workflow.yaml: done.criteria holds entries that aren't text, so they're skipped.",
  ]);
  expect(
    await on(
      files,
      workflow((w) => w.done.criteria),
    ),
  ).toEqual(["Has a test."]);
});

/** A good value for each setting that isn't its default, and how the report shows it. */
const good: Record<SettingName, [value: unknown, shown: string]> = {
  "orchestrator.compactAtTokens": [5000, "5000"],
  "orchestrator.foundIssues": ["ask", "ask"],
  "orchestrator.reviewNits": ["ignore", "ignore"],
  "orchestrator.pickSkillsForTasks": [true, "on"],
  "orchestrator.useAgentsOwnMcpServers": [true, "on"],
  "orchestrator.editableFolders": [["~/notes", "/srv"], "~/notes, /srv"],
  "orchestrator.sandboxAllows": [
    { writableFolders: ["~/notes", "/srv"], localPorts: [5432] },
    "writableFolders ~/notes, /srv; localPorts 5432",
  ],
  "workers.max": [7, "7"],
  "workers.startOverlappingTasks": [false, "off"],
  "workers.maxAcrossRepos": [4, "4"],
  "workers.maxAcrossReposWhenQuiet": [6, "6"],
  holdNewWorkWhenMachineBusy: [true, "on"],
  reposWithoutSandbox: [["~/Code/legacy-app"], "~/Code/legacy-app"],
  allowedSitesForAllButWorkersAndReviewers: [["docs.example.com", "*.github.com"], "docs.example.com, *.github.com"],
  reposWithoutWorkerSandbox: [["~/Code/ios-app"], "~/Code/ios-app"],
  "checks.timeoutMinutes": [2.5, "2.5"],
  "checks.concurrency": [2, "2"],
  keepAwake: [false, "off"],
  roadmap: ["plan.md", "plan.md"],
  adr: ["docs/adr/", "docs/adr/"],
  pruneTasksAfterDays: [0, "0"],
  "tui.threads": ["full", "full"],
  "tui.notify": [false, "off"],
  "tui.downloadParsers": [true, "on"],
  "tui.icons": [{ link: "→" }, "link →"],
  "tui.keys": [{ openWalkthrough: "p" }, "openWalkthrough p"],
  editor: ["nvim -p", "nvim -p"],
  "hooks.postMerge": [[], "none"],
  "hooks.taskDone": ["say done", "say done"],
  "hooks.taskBlocked": [["a", "b"], "a, b"],
  "hooks.worktreeSetup": ["bun install\ncp ../.env .\n", "bun install; cp ../.env ."],
  "done.checkRetries": [0, "0"],
  "done.criteria": [["Has a test."], "Has a test."],
  sharedDocs: [["A.md"], "A.md"],
  "done.docsToKeepCurrent": [["README.md"], "README.md"],
  "owned.alsoEditable": [["docs/**"], "docs/**"],
};

test("every setting in the table has a row, with the file that set it", async () => {
  const unset = await report({});
  for (const name of settingNames) {
    const { files, defaultFrom } = SETTINGS[name] as Setting<unknown>;
    const [value, shown] = good[name];
    expect(unset[label(name)], name).toEndWith(defaultFrom === "level" ? "| autonomy balanced" : "| the default");
    for (const layer of files)
      expect((await report({ [layer]: only(name, value) }))[label(name)], name).toBe(`${shown} | ${FILES[layer]}`);
    // A personal-only one in the repo's file changes nothing.
    if (!files.includes("team"))
      expect((await report({ team: only(name, value) }))[label(name)], name).toBe(unset[label(name)]!);
  }
});

test("editor shows $EDITOR when the personal file sets none, or a bad one", async () => {
  expect((await report({}, "vi -e")).editor).toBe("vi -e | $EDITOR");
  expect((await report({ mine: { editor: 3 } }, "vi")).editor).toBe("vi | $EDITOR");
  expect((await report({ mine: { editor: "nvim" } }, "vi")).editor).toBe("nvim | ~/.config/orbit/config.json");
  expect((await report({})).editor).toBe("none | the default");
});

test("the report shows the settings outside the table, instructions only as set", async () => {
  const none = await report({});
  for (const [row, shown] of Object.entries({
    defaultAgent: "claude",
    "orchestrator.instructions": "none",
    "done.checks": "none",
    "spec useBriefForSmallTasks": "on",
    workflows: "none",
    "spec checks": "none",
    "spec instructions": "none",
    "build checks": "none",
    "build instructions": "none",
    "review checks": "none",
    "review instructions": "none",
  }))
    expect(none[row], row).toBe(`${shown} | the default`);

  const set = await report({
    mine: { defaultAgent: "claude" },
    team: { defaultAgent: "codex", orchestrator: { instructions: "Secret words." } },
    workflow: {
      done: { checks: ["bun test"] },
      stages: {
        spec: { useBriefForSmallTasks: false, checks: ["lint"], instructions: "Secret words." },
        build: { research: { instructions: { prompt: "Look." }, checks: ["x"] }, implement: { instructions: "Go." } },
      },
      workflows: {
        audit: { target: "pr", steps: [{ kind: "report" }] },
        tidy: { target: "pr", steps: [{ kind: "review" }] },
      },
    },
  });
  expect(set).toMatchObject({
    defaultAgent: "claude | ~/.config/orbit/config.json",
    "orchestrator.instructions": "set | .orbit/config.json",
    "done.checks": "bun test | .orbit/workflow.yaml",
    "spec useBriefForSmallTasks": "off | .orbit/workflow.yaml",
    "spec checks": "lint | .orbit/workflow.yaml",
    "spec instructions": "set | .orbit/workflow.yaml",
    "research checks": "x | .orbit/workflow.yaml",
    "research instructions": "set | .orbit/workflow.yaml",
    "build instructions": "set | .orbit/workflow.yaml",
    "build checks": "none | the default",
    workflows: "audit, tidy | .orbit/workflow.yaml",
  });
  expect(JSON.stringify(set)).not.toContain("Secret");
});

test("the report shows the stages of a written lifecycle, and of every named one", async () => {
  const stages = [
    { kind: "spec", useBriefForSmallTasks: true },
    { kind: "build", name: "make", checks: [], instructions: "Go." },
    { kind: "review", checks: ["x"], maxReviews: 5 },
    { kind: "merge" },
  ];
  const one = await report({ workflow: { lifecycle: stages } });
  expect(one).toMatchObject({
    "spec useBriefForSmallTasks": "on | .orbit/workflow.yaml",
    "make checks": "none | .orbit/workflow.yaml",
    "make instructions": "set | .orbit/workflow.yaml",
    "review checks": "x | .orbit/workflow.yaml",
    "review instructions": "none | the default",
    "review.maxReviews": "5 | .orbit/workflow.yaml",
  });
  const named = await report({
    workflow: {
      defaultLifecycle: "fix",
      lifecycles: {
        fix: { when: "x", stages },
        big: { when: "y", stages: [{ kind: "spec" }, { kind: "build" }, { kind: "merge" }] },
      },
    },
  });
  expect(named).toMatchObject({
    "fix: make instructions": "set | .orbit/workflow.yaml",
    "big: spec useBriefForSmallTasks": "on | the default",
    "big: build checks": "none | the default",
  });
});

test("a bad or missing value outside the table doesn't show its file as the source", async () => {
  const r = await report({
    mine: {
      skills: [{ name: "pdf", roles: "worker" }],
      plugins: [{ name: "p@m", roles: 1 }],
      mcpServers: [{ name: "db" }],
    },
    team: { skills: [{ name: "pdf" }], plugins: [{ name: "p@m" }], mcpServers: [{ name: "db", url: "http://x" }] },
    workflow: {
      stages: { review: { maxReviews: 0 } },
      commits: { scopes: ["a"] },
      proof: { command: "t {file}", testFiles: ["t/**"] },
    },
  });
  expect(r).toMatchObject({
    "skill pdf": "every stage role | .orbit/config.json",
    "plugin p@m": "every stage role | .orbit/config.json",
    "MCP server db": "url, every role | .orbit/config.json",
    "review.maxReviews": "3 | the default",
    scopes: "a | .orbit/workflow.yaml",
    "proof.exemptCommitTypes": "none | the default",
  });
  expect(r.format).toEndWith("| the default");
});

test("takesEffect follows the table's timing for every setting", () => {
  for (const name of settingNames) {
    const { files, changeCounts } = SETTINGS[name] as Setting<unknown>;
    for (const layer of files) {
      const { text, reload } = takesEffect(
        FILES[layer] as ConfigFile,
        undefined,
        JSON.stringify(only(name, good[name][0])),
      );
      if (changeCounts === "now") expect(text, name).toStartWith("It takes effect now");
      if (changeCounts === "orchestrator")
        expect(text, name).toStartWith(`For the orchestrator, ${name} counts from its next session`);
      expect(reload, name).toBe(changeCounts === "now" ? undefined : "it");
    }
  }
  expect(settingNames.filter((name) => SETTINGS[name].changeCounts === "now")).toEqual([
    "orchestrator.editableFolders",
    "editor",
  ]);
});
