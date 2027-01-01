// The settings with new names (ADR 0063): the old name is never read, and Orbit always says the new one.
import { afterAll, expect, test } from "bun:test";
import { rm } from "node:fs/promises";
import { join } from "node:path";
import { stringify } from "yaml";
import { proposeChange, takesEffect } from "../src/config/change.ts";
import { RENAMED } from "../src/config/renamed.ts";
import { checkConfig, loadSettings, loadWorkflow, pruneTasksAfterDays, type Settings } from "../src/config/load.ts";
import { type Workflow } from "../src/config/workflow.ts";
import { doctor } from "../src/commands/doctor.ts";
import { mergeGate, type GateInput } from "../src/merge/gate.ts";
import { startRuntime } from "../src/runtime.ts";
import { Engine } from "../src/tasks/engine.ts";
import { lifecycleOf, TaskStore } from "../src/tasks/store.ts";
import { initRepo, offline } from "./repo.ts";
import { tempDir } from "./temp.ts";

const made: string[] = [];
afterAll(async () => {
  for (const d of made) await rm(d, { recursive: true, force: true });
});
const temp = async () => {
  const d = tempDir("rn-");
  made.push(d);
  return d;
};

const WORKFLOW = ".orbit/workflow.yaml",
  TEAM = ".orbit/config.json",
  MINE = "~/.config/orbit/config.json";
type File = typeof WORKFLOW | typeof TEAM | typeof MINE;
const textOf = (file: File, config: object) => (file === WORKFLOW ? stringify(config) : JSON.stringify(config));

async function setup(file: File, config: object, git = false) {
  const repo = await temp(),
    home = await temp();
  if (git) await initRepo(repo);
  await Bun.write(file === MINE ? join(home, ".config/orbit/config.json") : join(repo, file), textOf(file, config));
  return { repo, home };
}

/** { a: { b: value } } for "a.b". */
const at = (path: string, value: unknown): any => path.split(".").reduceRight<unknown>((v, k) => ({ [k]: v }), value);
type Loaded = { s: Settings; w: Workflow; home: string };
type Case = {
  files: File[];
  old: string;
  now: string;
  stops: boolean;
  value: unknown;
  read: (l: Loaded) => unknown;
  /** The whole file with a key and value in the setting's place. Unset, the key is a path from the top. */
  wrap?: (key: string, value: unknown) => object;
  /** The message without the file. Unset, it's the two paths. */
  says?: string;
  /** What read gives for the value, when it isn't the value. */
  gives?: unknown;
};
const both: File[] = [TEAM, MINE],
  mine: File[] = [MINE],
  yaml: File[] = [WORKFLOW];

const proof = { command: "t {file}", testFiles: ["a"], exemptCommitTypes: ["docs"] };
const proofWith = (now: string) => (key: string, value: unknown) => {
  const { [now as keyof typeof proof]: _, ...rest } = proof;
  return { proof: { ...rest, [key]: value } };
};
const stages = (kind: string) => (key: string, value: unknown) =>
  ["spec", "build", "merge"].map((k) => ({ kind: k, ...(k === kind ? { [key]: value } : {}) }));
const written = (kind: string) => (key: string, value: unknown) => ({ lifecycle: stages(kind)(key, value) });
const named = (kind: string) => (key: string, value: unknown) => ({
  defaultLifecycle: "fix",
  lifecycles: { fix: { when: "A fix.", stages: stages(kind)(key, value) } },
});
const steps = [{ kind: "report" }];

const cases: Case[] = [
  {
    files: both,
    old: "budget.task",
    now: "budget.tokensPerTask",
    stops: true,
    value: 5,
    read: (l) => l.s.budget.tokensPerTask,
  },
  {
    files: both,
    old: "budget.run",
    now: "budget.totalTokens",
    stops: true,
    value: 5,
    read: (l) => l.s.budget.totalTokens,
  },
  {
    files: both,
    old: "checks.minutes",
    now: "checks.timeoutMinutes",
    stops: false,
    value: 4,
    read: (l) => l.s.checks.timeoutMinutes,
  },
  {
    files: mine,
    old: "workers.maxWhenQuiet",
    now: "workers.maxAcrossReposWhenQuiet",
    stops: false,
    value: 9,
    read: (l) => l.s.workers.maxAcrossReposWhenQuiet,
  },
  {
    files: mine,
    old: "holdWhenBusy",
    now: "holdNewWorkWhenMachineBusy",
    stops: false,
    value: true,
    read: (l) => l.s.holdNewWorkWhenMachineBusy,
  },
  {
    files: both,
    old: "models",
    now: "modelSkills",
    stops: false,
    value: [{ agent: "claude", model: "haiku", skills: ["pdf"] }],
    read: (l) => l.s.modelSkills,
  },
  {
    files: both,
    old: "orchestrator.useRelevantSkills",
    now: "orchestrator.pickSkillsForTasks",
    stops: false,
    value: true,
    read: (l) => l.s.orchestrator.pickSkillsForTasks,
  },
  {
    files: both,
    old: "orchestrator.agentMcpServers",
    now: "orchestrator.useAgentsOwnMcpServers",
    stops: false,
    value: true,
    read: (l) => l.s.orchestrator.useAgentsOwnMcpServers,
  },
  {
    files: both,
    old: "orchestrator.compactAt",
    now: "orchestrator.compactAtTokens",
    stops: false,
    value: 7,
    read: (l) => l.s.orchestrator.compactAtTokens,
  },
  {
    files: both,
    old: "workers.sharePaths",
    now: "workers.startOverlappingTasks",
    stops: false,
    value: false,
    read: (l) => l.s.workers.startOverlappingTasks,
  },
  {
    files: mine,
    old: "pruneAfterDays",
    now: "pruneTasksAfterDays",
    stops: false,
    value: 3,
    read: (l) => pruneTasksAfterDays(l.home),
  },
  {
    files: yaml,
    old: "on",
    now: "target",
    stops: true,
    value: "pr",
    wrap: (key, value) => ({ workflows: { check: { [key]: value, steps } } }),
    says: 'workflow "check": on is now target',
    read: () => undefined,
    gives: undefined,
  },
  {
    files: yaml,
    old: "proof.test",
    now: "proof.command",
    stops: true,
    value: "t {file}",
    wrap: (key, value) => proofWith("command")(key.split(".")[1]!, value),
    read: (l) => l.w.proof?.command,
  },
  {
    files: yaml,
    old: "proof.tests",
    now: "proof.testFiles",
    stops: true,
    value: ["b"],
    wrap: (key, value) => proofWith("testFiles")(key.split(".")[1]!, value),
    read: (l) => l.w.proof?.testFiles,
  },
  {
    files: yaml,
    old: "proof.exempt",
    now: "proof.exemptCommitTypes",
    stops: true,
    value: ["chore"],
    wrap: (key, value) => proofWith("exemptCommitTypes")(key.split(".")[1]!, value),
    read: (l) => l.w.proof?.exemptCommitTypes,
  },
  { files: yaml, old: "shared", now: "sharedDocs", stops: false, value: ["API.md"], read: (l) => l.w.sharedDocs },
  {
    files: yaml,
    old: "done.docs",
    now: "done.docsToKeepCurrent",
    stops: false,
    value: ["API.md"],
    read: (l) => l.w.done.docsToKeepCurrent,
  },
  {
    files: yaml,
    old: "stages.spec.smallTasks",
    now: "stages.spec.useBriefForSmallTasks",
    stops: false,
    value: false,
    read: (l) => l.w.spec.smallTasks,
  },
  {
    files: yaml,
    old: "smallTasks",
    now: "useBriefForSmallTasks",
    stops: true,
    value: false,
    wrap: written("spec"),
    says: 'lifecycle stage "spec": smallTasks is now useBriefForSmallTasks',
    read: (l) => l.w.spec.smallTasks,
  },
  {
    files: yaml,
    old: "smallTasks",
    now: "useBriefForSmallTasks",
    stops: true,
    value: false,
    wrap: named("spec"),
    says: 'lifecycle "fix" stage "spec": smallTasks is now useBriefForSmallTasks',
    read: (l) => l.w.spec.smallTasks,
  },
  ...(
    [
      ["required", "requiredChecks", ["ci"], "required"],
      ["cooldown", "cooldownMinutes", 6, "cooldown"],
    ] as const
  ).flatMap(([old, now, value, field]): Case[] => {
    const read = (l: Loaded) => l.w.merge[field];
    return [
      ...["stages.merge", "merge"].map((under) => ({
        files: yaml,
        old: `${under}.${old}`,
        now: `${under}.${now}`,
        stops: true,
        value,
        read,
      })),
      {
        files: yaml,
        old,
        now,
        stops: true,
        value,
        wrap: written("merge"),
        says: `lifecycle stage "merge": ${old} is now ${now}`,
        read,
      },
      {
        files: yaml,
        old,
        now,
        stops: true,
        value,
        wrap: named("merge"),
        says: `lifecycle "fix" stage "merge": ${old} is now ${now}`,
        read,
      },
    ];
  }),
];
const build = (c: Case, key: string) => (c.wrap ?? at)(key, c.value);
const load = async (repo: string, home: string): Promise<Loaded> => ({
  s: await loadSettings(repo, home),
  w: await loadWorkflow(repo, home),
  home,
});
const lineFor = (c: Case, file: File) =>
  `${file}: ${c.says ?? `${c.old} is now ${c.now}`}${c.stops ? "." : ", so it's skipped. Move its value there."}`;
const fine = { unknownAgents: [], lifecycle: [], skipped: [] };

for (const c of cases)
  for (const file of c.files) {
    test(`${file}: ${c.says ?? `${c.old} is now ${c.now}`}`, async () => {
      const empty = await setup(file, {});
      const byDefault = c.read(await load(empty.repo, empty.home));
      const renamed = await setup(file, build(c, c.now));
      expect(await checkConfig(renamed.repo, renamed.home)).toEqual(fine);
      if (!("gives" in c)) expect(c.read(await load(renamed.repo, renamed.home))).toEqual(c.value);

      const old = await setup(file, build(c, c.old));
      const message = lineFor(c, file);
      // One problem alone, so a key under its old name isn't called missing or unknown too.
      expect(await checkConfig(old.repo, old.home)).toEqual({
        ...fine,
        [c.stops ? "lifecycle" : "skipped"]: [{ file, message }],
      });
      if (!("gives" in c)) expect(c.read(await load(old.repo, old.home))).toEqual(byDefault);
    });
  }

test("the table holds these 20 renames and writeFolders, and every place above is one of them", () => {
  expect(RENAMED).toHaveLength(21);
  const last = (path: string) => path.split(".").at(-1)!;
  const covered = new Set(cases.map((c) => `${last(c.old)} ${last(c.now)}`));
  expect(covered.size).toBe(20);
  expect(RENAMED.filter((r) => !covered.has(`${r.old} ${r.now}`)).map((r) => r.old)).toEqual(["writeFolders"]);
});

test("a personal-only setting's old name isn't reported in the repo's config.json, where it never worked", async () => {
  const { repo, home } = await setup(TEAM, {
    holdWhenBusy: true,
    pruneAfterDays: 3,
    writeFolders: ["~/a"],
    workers: { maxWhenQuiet: 9 },
  });
  expect(await checkConfig(repo, home)).toEqual(fine);
});

test("an old name beside the new one is still reported, and only the new one counts", async () => {
  const warned = await setup(MINE, { checks: { minutes: 2, timeoutMinutes: 8 } });
  expect((await checkConfig(warned.repo, warned.home)).skipped).toHaveLength(1);
  expect((await loadSettings(warned.repo, warned.home)).checks.timeoutMinutes).toBe(8);
  const stopped = await setup(WORKFLOW, { stages: { merge: { required: ["old"], requiredChecks: ["ci"] } } });
  expect((await checkConfig(stopped.repo, stopped.home)).lifecycle).toHaveLength(1);
  expect((await loadWorkflow(stopped.repo, stopped.home)).merge.required).toEqual(["ci"]);
});

test("an unknown key beside an old name is still an unknown key", async () => {
  const { repo, home } = await setup(WORKFLOW, {
    proof: { test: "t {file}", testFiles: ["a"], extra: 1 },
    lifecycle: [{ kind: "spec" }, { kind: "build" }, { kind: "merge", required: ["ci"], extra: 1 }],
  });
  expect((await checkConfig(repo, home)).lifecycle.map((p) => p.message)).toEqual([
    `${WORKFLOW}: lifecycle stage "merge": required is now requiredChecks.`,
    `${WORKFLOW}: lifecycle stage "merge": a merge stage doesn't take extra.`,
    `${WORKFLOW}: proof.test is now proof.command.`,
    `${WORKFLOW}: proof has the unknown key extra. It takes command, testFiles and exemptCommitTypes.`,
  ]);
});

test("shared: only warns, once, and isn't an unknown top-level key too", async () => {
  const { repo, home } = await setup(WORKFLOW, { shared: ["a.md"] });
  expect(await checkConfig(repo, home)).toEqual({
    unknownAgents: [],
    lifecycle: [],
    skipped: [
      { file: WORKFLOW, message: `${WORKFLOW}: shared is now sharedDocs, so it's skipped. Move its value there.` },
    ],
  });
});

const warning = {
  file: TEAM,
  old: { checks: { minutes: 2 } },
  line: `${TEAM}: checks.minutes is now checks.timeoutMinutes, so it's skipped. Move its value there.`,
} as const;
const stop = {
  file: TEAM,
  old: { budget: { task: 2 } },
  line: `${TEAM}: budget.task is now budget.tokensPerTask.`,
} as const;

test("Orbit starts with a name that warns and says so in the chat, and doctor warns", async () => {
  const { repo, home } = await setup(warning.file, warning.old, true);
  const rt = await startRuntime({
    cwd: repo,
    demo: false,
    home,
    agents: { orchestrator: async () => ({ async prompt() {}, async cancel() {}, close() {} }) },
  });
  try {
    await rt.ready;
    expect(rt.model.state.items.filter((i) => i.kind === "notice" && i.text === warning.line)).toHaveLength(1);
  } finally {
    rt.stop();
  }
  expect(
    (await doctor(repo, undefined, async () => [], offline, home)).filter((c) => c.detail === warning.line),
  ).toMatchObject([{ ok: "warn", label: "Settings" }]);
});

test("Orbit refuses to start with a name that stops it, and doctor fails with the same message", async () => {
  const { repo, home } = await setup(stop.file, stop.old, true);
  await expect(startRuntime({ cwd: repo, demo: false, home })).rejects.toThrow(stop.line);
  expect(
    (await doctor(repo, undefined, async () => [], offline, home)).filter((c) => c.detail === stop.line),
  ).toMatchObject([{ ok: false, label: "Settings" }]);
});

test("update_config lists a name that warns in its question, and refuses one that stops launch", async () => {
  const repo = await temp(),
    home = await temp();
  const asked = await proposeChange(repo, warning.file, { content: textOf(warning.file, warning.old) }, home);
  expect(asked.text).toContain(`- ${warning.line}`);
  await expect(proposeChange(repo, stop.file, { content: textOf(stop.file, stop.old) }, home)).rejects.toThrow(
    stop.line,
  );
});

test("moving a value to its new name takes effect when the new name does", () => {
  const list = [{ agent: "claude", model: "haiku", skills: ["pdf"] }];
  for (const file of [TEAM, MINE] as const)
    expect(takesEffect(file, JSON.stringify({ models: list }), JSON.stringify({ modelSkills: list }))).toEqual({
      text: "It takes effect when the next stage agent session starts.",
    });
});

test("a task saved before the renames still follows smallTasks, required and cooldown in its stages", async () => {
  const repo = await temp(),
    home = await temp();
  await initRepo(repo);
  const run = { checks: [], advance: "approve", agent: "claude" };
  // As an older Orbit wrote it.
  await Bun.write(
    join(repo, ".orbit/state/tasks/T1/task.json"),
    JSON.stringify({
      id: "T1",
      title: "Old",
      stage: "merge",
      status: "working",
      owned: ["a"],
      step: "merge",
      lifecycle: [
        { kind: "spec", name: "spec", ...run, smallTasks: false },
        { kind: "build", name: "build", ...run },
        {
          kind: "merge",
          name: "merge",
          policy: {
            maxRisk: "high",
            protect: [],
            cooldown: 5,
            required: ["lint"],
            withoutChecks: false,
            withoutReview: false,
            checkRetries: 1,
          },
        },
      ],
    }),
  );
  const store = new TaskStore(repo);
  const task = (await store.load("T1"))!;
  const workflow = await loadWorkflow(repo, home);
  const engine = new Engine(
    repo,
    workflow,
    store,
    async () => {
      throw new Error("no agent runs here");
    },
    { task() {}, card() {}, feed() {}, notice() {} },
    { worker: "", reviewer: "", spec: "" },
  );
  // The stage createTask asks whether a small task's brief can be its spec.
  expect((engine as any).specStage(task).smallTasks).toBe(false);

  const last = lifecycleOf(task, workflow).at(-1)!;
  if (last.kind !== "merge") throw new Error("the last stage isn't merge");
  const now = 10 * 60_000;
  const gate = (over: Partial<GateInput>) =>
    mergeGate({
      merge: last.policy,
      risk: "low",
      reviewed: true,
      required: ["ci"],
      checks: [{ name: "lint", state: "pass" }],
      changes: [],
      merges: [],
      now,
      ...over,
    });
  expect(gate({})).toEqual({ verdict: "allow" });
  expect(gate({ checks: [{ name: "ci", state: "pass" }] })).toEqual({
    verdict: "hold",
    reasons: [{ why: "missing-checks", checks: ["lint"] }],
  });
  expect(gate({ merges: [now - 60_000] })).toEqual({
    verdict: "hold",
    reasons: [{ why: "cooldown", minutes: 5, waitMs: 4 * 60_000 }],
  });
});
