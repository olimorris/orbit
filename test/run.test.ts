import { afterEach, expect, test } from "bun:test";
import { $ } from "bun";
import { existsSync, readdirSync, readFileSync, writeFileSync, mkdirSync } from "node:fs";
import { realpath } from "node:fs/promises";
import { join } from "node:path";
import type { SessionOptions } from "../src/acp/session.ts";
import { runCommand, type Run } from "../src/commands/run.ts";
import { halt } from "../src/halt/state.ts";
import { stopLog } from "../src/log.ts";
import type { Forge, PrInfo } from "../src/merge/forge.ts";
import type { StartAgent } from "../src/tasks/engine.ts";
import { TaskStore } from "../src/tasks/store.ts";
import { callTool, rpc, verdictArgs } from "./fixtures/stage.ts";
import { tempDir } from "./temp.ts";

afterEach(() => stopLog());

const WORKFLOW = `workflows:
  pr:
    target: pr
    steps:
      - name: context
        kind: report
        model: small
        instructions:
          skills: [code-map]
      - name: security
        kind: review
        reviewers:
          - { agent: codex }
          - { agent: claude, model: opus }
      - name: notes
        kind: report
`;

/** A checkout whose origin has PR #7: one commit on top of main, at refs/pull/7/head. */
async function setup(workflow = WORKFLOW, config: object = {}) {
  const root = await realpath(tempDir());
  const origin = join(root, "origin.git"),
    repo = join(root, "repo"),
    home = join(root, "home");
  await $`git init -q --bare -b main ${origin}`.quiet();
  await $`git init -q -b main ${repo}`.quiet();
  mkdirSync(join(repo, ".orbit"), { recursive: true });
  writeFileSync(join(repo, ".orbit/workflow.yaml"), workflow);
  writeFileSync(join(repo, ".orbit/config.json"), JSON.stringify(config));
  writeFileSync(join(repo, ".gitignore"), ".orbit/state/\n");
  writeFileSync(join(repo, "a.txt"), "one\n");
  await $`git config user.email t@t && git config user.name t && git add . && git commit -qm init && git remote add origin ${origin} && git push -q origin main`
    .cwd(repo)
    .quiet();
  await $`git checkout -q -b feature && echo two-from-the-pr > a.txt && git commit -qam change && git push -q origin feature:refs/pull/7/head`
    .cwd(repo)
    .quiet();
  const sha = (await $`git rev-parse HEAD`.cwd(repo).quiet().text()).trim();
  await $`git checkout -q main && git branch -qD feature`.cwd(repo).quiet();
  const pr: PrInfo = {
    number: 7,
    url: "https://github.com/o/r/pull/7",
    title: "Change a",
    sha,
    base: "main",
    fork: false,
  };
  return { repo, home, pr };
}

type Ctx = Awaited<ReturnType<typeof setup>>;
type Turn = { o: SessionOptions; prompt: string; n: number };

const handIn = async ({ o }: Turn) => {
  if (o.role === "review") await callTool(o, "submit_verdict", verdictArgs());
  else await callTool(o, "submit_report", { report: `report by ${o.model ?? o.agent}` });
};

/** Fake agents that do what `act` says on each prompt. Records every session, prompt and close. */
function agents(act: (t: Turn) => Promise<void> = handIn) {
  const sessions: SessionOptions[] = [];
  const prompts: string[] = [];
  let closed = 0;
  const start: StartAgent = async (o) => {
    sessions.push(o);
    let n = 0,
      shut: (e: Error) => void;
    const dead = new Promise<never>((_, reject) => {
      shut = reject;
    });
    dead.catch(() => {});
    return {
      async prompt(prompt) {
        prompts.push(prompt);
        await Promise.race([act({ o, prompt, n: n++ }), dead]);
        o.onEvent({ kind: "tokens", input: 10, output: 5, cacheRead: 100, cacheWrite: 0 });
      },
      async cancel() {},
      close() {
        closed++;
        shut(new Error("closed"));
      },
    };
  };
  return { start, sessions, prompts, closed: () => closed };
}

async function go(
  ctx: Ctx,
  fake = agents(),
  args = ["pr", "7"],
  pr: Partial<PrInfo> | null = {},
  extra: Parameters<typeof runCommand>[2] = {},
) {
  const out: string[] = [],
    err: string[] = [],
    asked: string[] = [];
  const forge = {
    info: async (_: string, target: string) => {
      asked.push(target);
      return pr ? { ...ctx.pr, ...pr } : undefined;
    },
  } as unknown as Forge;
  const code = await runCommand(ctx.repo, args, {
    forge,
    start: fake.start,
    home: ctx.home,
    out: (t) => out.push(t),
    err: (t) => err.push(t),
    ...extra,
  });
  return { code, out: out.join("\n"), err: err.join("\n"), asked };
}

const runsDir = (ctx: Ctx) => join(ctx.repo, ".orbit/state/runs");
const files = (ctx: Ctx) => (existsSync(runsDir(ctx)) ? readdirSync(runsDir(ctx)).sort() : []);
const saved = (ctx: Ctx, i = 0): Run => JSON.parse(readFileSync(join(runsDir(ctx), files(ctx)[i]!), "utf8"));
const worktrees = async (ctx: Ctx) =>
  (await $`git worktree list --porcelain`.cwd(ctx.repo).quiet().text())
    .split("\n")
    .filter((l) => l.startsWith("worktree "));
const state = async (ctx: Ctx) =>
  await $`git symbolic-ref --short HEAD && git rev-parse HEAD && git status --porcelain --untracked-files=all -- . ':!.orbit/state'`
    .cwd(ctx.repo)
    .quiet()
    .text();

test("steps run in order, read-only in the checkout, each with the diff and the earlier results", async () => {
  const ctx = await setup();
  const before = await state(ctx);
  let worktree = "",
    head = "",
    tools: string[] = [];
  const fake = agents(async (t) => {
    worktree = t.prompt.match(/checked out at (.*?)\. Read/)?.[1] ?? worktree;
    head ||= readFileSync(join(worktree, "a.txt"), "utf8");
    if (t.o.role === "report" && !tools.length)
      tools = (await rpc((t.o.mcp![0] as { url: string }).url, "tools/list")).result.tools.map(
        (x: { name: string }) => x.name,
      );
    await handIn(t);
  });
  const r = await go(ctx, fake);

  expect(r.code).toBe(0);
  expect(fake.sessions.map((s) => s.role)).toEqual(["report", "review", "review", "report"]);
  for (const s of fake.sessions) expect(s).toMatchObject({ cwd: ctx.repo, readOnly: true, access: "read-only" });
  expect(fake.sessions[0]).toMatchObject({ agent: "claude", model: "small" });
  expect(fake.sessions[1]).toMatchObject({ agent: "codex" });
  expect(tools).toEqual(["submit_report", "report_blocked", "report_progress"]);

  const [first, second, third, last] = fake.prompts as [string, string, string, string];
  for (const p of fake.prompts)
    for (const part of ["PR #7: Change a", ctx.pr.url, worktree, "+two-from-the-pr"]) expect(p).toContain(part);
  expect(first).toContain("Use these skills: code-map.");
  expect(first).not.toContain("report by small");
  expect(second).toContain("report by small");
  expect(third).toContain("report by small");
  expect(last).toContain("codex: approve, low risk. ok");

  expect(worktree.startsWith(ctx.repo)).toBe(false);
  expect(head).toBe("two-from-the-pr\n");
  expect(existsSync(worktree)).toBe(false);
  expect(await worktrees(ctx)).toHaveLength(1);
  expect(await state(ctx)).toBe(before);
  expect(fake.closed()).toBe(4);

  expect(r.out).toContain("context  report done");
  expect(r.out).toContain("security review approve (low risk)");
  expect(r.out).toContain("## context\nreport by small");
  expect(r.out).toContain(`Saved to .orbit/state/runs/${files(ctx)[0]}`);
  expect(r.err).toContain(`Fetching PR #7 (${ctx.pr.sha.slice(0, 7)})...`);
  expect(r.out).not.toContain("Fetching");

  const run = saved(ctx);
  expect(run).toMatchObject({
    workflow: "pr",
    pr: { number: 7, url: ctx.pr.url, headSha: ctx.pr.sha },
    outcome: "approved",
    exitCode: 0,
  });
  expect(run.startedAt && run.endedAt).toBeTruthy();
  expect(run.steps[0]).toMatchObject({
    name: "context",
    kind: "report",
    agent: "claude",
    model: "small",
    report: "report by small",
    outcome: "done",
    tokens: { input: 10, output: 5 },
  });
  expect(run.steps[1]).toMatchObject({
    name: "security",
    kind: "review",
    outcome: "approve",
    tokens: { input: 20, output: 10 },
  });
  expect(run.steps[1]!.reviewers![1]).toEqual({
    reviewer: "claude/opus",
    agent: "claude",
    model: "opus",
    verdict: "approve",
    risk: "low",
    summary: "ok",
    findings: [],
  });

  // The next run keeps the first one's file, and both count toward the run budget.
  expect(await new TaskStore(ctx.repo).lifetimeTokens()).toBe(60);
  await go(ctx);
  expect(files(ctx)).toHaveLength(2);
  expect(await new TaskStore(ctx.repo).lifetimeTokens()).toBe(120);
});

test("a changes verdict carries on to the later steps and exits 3", async () => {
  const ctx = await setup();
  const fake = agents(async (t) => {
    if (t.o.agent === "codex") await callTool(t.o, "submit_verdict", verdictArgs("changes", { risk: "medium" }));
    else await handIn(t);
  });
  const r = await go(ctx, fake, ["pr", "https://github.com/o/r/pull/7"]);
  expect(r.code).toBe(3);
  expect(r.asked).toEqual(["https://github.com/o/r/pull/7"]);
  expect(fake.sessions).toHaveLength(4);
  expect(r.out).toContain("security review changes (medium risk)");
  expect(r.out).toContain("- src/a.ts:1 fix it");
  expect(saved(ctx)).toMatchObject({ outcome: "changes", exitCode: 3 });
});

test("a step with no hand-in gets one reminder, then the run stops", async () => {
  const ctx = await setup();
  const fake = agents(async () => {});
  const r = await go(ctx, fake);
  expect(r.code).toBe(1);
  expect(fake.sessions).toHaveLength(1);
  expect(fake.prompts[1]).toBe("You ended without calling submit_report. Call it now.");
  expect(fake.prompts).toHaveLength(2);
  expect(r.err).toContain(`Step "context" didn't finish: context ended its turn without calling submit_report`);
  expect(saved(ctx)).toMatchObject({
    outcome: "failed",
    exitCode: 1,
    steps: [{ name: "context", outcome: "failed", tokens: { input: 20 } }],
  });
  expect(await worktrees(ctx)).toHaveLength(1);
  expect(fake.closed()).toBe(1);
});

test("report_blocked stops the run with the reason", async () => {
  const ctx = await setup();
  const fake = agents(async (t) => {
    if (t.o.role === "report") return handIn(t);
    await callTool(t.o, "report_blocked", { reason: "Can't see the code" });
  });
  const r = await go(ctx, fake);
  expect(r.code).toBe(1);
  expect(r.err).toContain(`Step "security" didn't finish: security reviewer codex can't go on: Can't see the code`);
  expect(saved(ctx).steps.map((s) => s.outcome)).toEqual(["done", "failed"]);
});

test("checks run in the PR's worktree, and a failing one stops the run with its output", async () => {
  const ctx = await setup(`workflows:
  pr:
    target: pr
    steps:
      - name: first
        kind: report
        checks: [grep two-from-the-pr a.txt]
      - name: second
        kind: report
        checks: ["echo boom-output; exit 1"]
      - name: third
        kind: report
`);
  const fake = agents();
  const r = await go(ctx, fake);
  expect(r.code).toBe(1);
  expect(fake.sessions).toHaveLength(2);
  expect(r.out).toContain("boom-output");
  expect(saved(ctx).steps[0]).toMatchObject({
    outcome: "done",
    checks: [{ command: "grep two-from-the-pr a.txt", ok: true }],
  });
  expect(saved(ctx).steps[1]).toMatchObject({ outcome: "failed", checks: [{ ok: false }] });
  expect(await worktrees(ctx)).toHaveLength(1);
});

test("a fork's PR is refused when a step has checks, and runs when none has", async () => {
  const checked = await setup(`workflows:
  pr:
    target: pr
    steps:
      - kind: report
        checks: [exit 0]
`);
  const fake = agents();
  const r = await go(checked, fake, ["pr", "7"], { fork: true });
  expect(r.code).toBe(1);
  expect(r.err).toBe(`PR #7 is from a fork and "pr" has checks. Orbit won't run a fork's code.`);
  expect(fake.sessions).toHaveLength(0);
  expect(files(checked)).toEqual([]);

  expect((await go(await setup(), agents(), ["pr", "7"], { fork: true })).code).toBe(0);
});

test("a bad command, workflow, PR or config is one line and starts no agent", async () => {
  const ctx = await setup();
  const fake = agents();
  const refused = async (args: string[], pr: Partial<PrInfo> | null = {}, c = ctx) => {
    const r = await go(c, fake, args, pr);
    expect(r.code).toBe(1);
    expect(r.out).toBe("");
    expect(r.err).not.toContain("\n");
    return r.err;
  };
  expect(await refused(["pr"])).toContain("Usage: orbit run");
  expect(await refused(["pr", "abc"])).toContain("isn't a PR number");
  expect(await refused(["nope", "7"])).toBe(`There's no workflow "nope" in .orbit/workflow.yaml. It defines: pr.`);
  const lifecycles = await setup(`${WORKFLOW}defaultLifecycle: bugfix
lifecycles:
  bugfix:
    when: A fix.
    stages: [{ kind: spec }, { kind: build }, { kind: merge }]
`);
  expect(await refused(["bugfix", "7"], {}, lifecycles)).toBe(
    `"bugfix" is a lifecycle, not a workflow. orbit run runs only the workflows: in .orbit/workflow.yaml. It defines: pr.`,
  );
  expect(await refused(["pr", "99"], null)).toContain("Couldn't read PR 99");
  const bad = await setup("workflows:\n  pr:\n    target: pr\n    steps:\n      - kind: build\n");
  expect(await refused(["pr", "7"], {}, bad)).toContain("only report and review steps");
  expect(await refused(["pr", "7"], {}, await setup("workflows: [\n"))).toStartWith(".orbit/workflow.yaml:");
  expect(fake.sessions).toHaveLength(0);
  expect(files(ctx)).toEqual([]);
});

test("a halted Orbit and a spent budget refuse the run, and a budget spent part way stops it", async () => {
  const halted = await setup();
  halt(halted.repo);
  const fake = agents();
  expect((await go(halted, fake)).err).toContain("Orbit is halted");
  expect(fake.sessions).toHaveLength(0);

  const ctx = await setup(WORKFLOW, { budget: { totalTokens: 10 } });
  const part = await go(ctx, fake);
  expect(part.code).toBe(1);
  expect(part.err).toContain("token budget (10) is spent");
  expect(fake.sessions).toHaveLength(1);
  expect(saved(ctx).steps.map((s) => s.name)).toEqual(["context"]);

  const again = await go(ctx, fake);
  expect(again.err).toContain("token budget (10) is spent");
  expect(fake.sessions).toHaveLength(1);
  expect(files(ctx)).toHaveLength(1);
});

test("an interrupt or a halt part way closes the session, removes the worktree and saves the run", async () => {
  for (const how of ["interrupt", "halt"] as const) {
    const ctx = await setup();
    const stop = new AbortController();
    const fake = agents(async () => {
      if (how === "interrupt") stop.abort("Interrupted.");
      else halt(ctx.repo);
      await new Promise(() => {});
    });
    const r = await go(ctx, fake, ["pr", "7"], {}, { signal: stop.signal, haltEvery: 20 });
    expect(r.code).toBe(1);
    expect(r.err).toContain(how === "interrupt" ? "Interrupted." : "Orbit was halted.");
    expect(fake.closed()).toBeGreaterThan(0);
    expect(await worktrees(ctx)).toHaveLength(1);
    expect(saved(ctx)).toMatchObject({
      outcome: "failed",
      exitCode: 1,
      steps: [{ name: "context", outcome: "failed" }],
    });
  }
});

test("a step that changes the checkout fails, and the file is left alone", async () => {
  const ctx = await setup();
  const fake = agents(async (t) => {
    writeFileSync(join(ctx.repo, "sneaky.txt"), "x");
    await handIn(t);
  });
  const r = await go(ctx, fake);
  expect(r.code).toBe(1);
  expect(r.err).toContain("sneaky.txt changed in your checkout");
  expect(existsSync(join(ctx.repo, "sneaky.txt"))).toBe(true);
});

test("a head gh reports that origin doesn't have stops the run before any agent", async () => {
  const ctx = await setup();
  const fake = agents();
  const r = await go(ctx, fake, ["pr", "7"], { sha: "0".repeat(40) });
  expect(r.code).toBe(1);
  expect(r.err).toContain("isn't the commit gh reports");
  expect(fake.sessions).toHaveLength(0);
});

const POSTING = WORKFLOW.replace("target: pr\n", "target: pr\n    post: comment\n");

/** A fake forge that records each comment, and what was saved when it came. Any other write throws, as it isn't there. */
function commenting(ctx: Ctx, error?: string) {
  const comments: { pr: string; body: string; saved: Run }[] = [];
  const forge: Pick<Forge, "info" | "comment"> = {
    info: async () => ctx.pr,
    comment: async (_, pr, body) => {
      comments.push({ pr, body, saved: saved(ctx) });
      return error;
    },
  };
  return { comments, forge: forge as Forge };
}

test("post: comment posts the printed result once, after it's saved, whatever the verdicts", async () => {
  for (const verdict of ["approve", "changes"] as const) {
    const ctx = await setup(POSTING);
    const { forge, comments } = commenting(ctx);
    const fake = agents(async (t) => {
      if (t.o.role === "review") await callTool(t.o, "submit_verdict", verdictArgs(verdict));
      else await handIn(t);
    });
    const r = await go(ctx, fake, ["pr", "7"], {}, { forge });
    expect(r.code).toBe(verdict === "approve" ? 0 : 3);
    expect(comments).toHaveLength(1);
    expect(comments[0]).toMatchObject({
      pr: ctx.pr.url,
      body: r.out,
      saved: { exitCode: r.code, steps: { length: 3 } },
    });
    expect(r.err).toContain("Posted the result on PR #7.");
  }
});

test("a run that fails at a step still posts it, and one with no step or a halt posts nothing", async () => {
  const failed = await setup(POSTING);
  const a = commenting(failed);
  const r = await go(
    failed,
    agents(async () => {}),
    ["pr", "7"],
    {},
    { forge: a.forge },
  );
  expect(r.code).toBe(1);
  expect(a.comments.map((c) => c.body)).toEqual([r.out]);

  const early = await setup(POSTING);
  const b = commenting({ ...early, pr: { ...early.pr, sha: "0".repeat(40) } });
  expect((await go(early, agents(), ["pr", "7"], {}, { forge: b.forge })).code).toBe(1);
  expect(b.comments).toEqual([]);

  const halted = await setup(POSTING);
  const c = commenting(halted);
  const h = await go(
    halted,
    agents(async () => {
      halt(halted.repo);
      await new Promise(() => {});
    }),
    ["pr", "7"],
    {},
    { forge: c.forge, haltEvery: 20 },
  );
  expect(h.code).toBe(1);
  expect(h.err).toContain("Couldn't post the result on PR #7: the run was stopped");
  expect(c.comments).toEqual([]);
});

test("without post, nothing is written to the forge", async () => {
  const ctx = await setup();
  const { forge, comments } = commenting(ctx);
  const r = await go(ctx, agents(), ["pr", "7"], {}, { forge });
  expect(r.code).toBe(0);
  expect(comments).toEqual([]);
  expect(r.err).not.toContain("post");
});

test("a comment that can't be posted says why, exits 1 and keeps the saved result", async () => {
  const ctx = await setup(POSTING);
  const { forge, comments } = commenting(ctx, "HTTP 403");
  const r = await go(ctx, agents(), ["pr", "7"], {}, { forge });
  expect(r.code).toBe(1);
  expect(comments).toHaveLength(1);
  expect(r.out).toContain("security review approve (low risk)");
  expect(r.err).toContain("Couldn't post the result on PR #7: HTTP 403");
  expect(saved(ctx)).toMatchObject({
    outcome: "approved",
    exitCode: 1,
    error: "Couldn't post the result on PR #7: HTTP 403",
    steps: { length: 3 },
  });
});

test("orbit --help lists run, and a missing argument exits 1 with one line", async () => {
  const cli = join(import.meta.dir, "../src/cli.ts");
  expect(await $`${process.execPath} ${cli} --help`.quiet().text()).toContain("orbit run <name> <PR number or URL>");
  const ctx = await setup();
  const r = await $`${process.execPath} ${cli} run pr`.cwd(ctx.repo).quiet().nothrow();
  expect(r.exitCode).toBe(1);
  expect(r.stderr.toString()).toBe("Usage: orbit run <name> <PR number or URL>\n");
});

test("a name that is both a workflow and a lifecycle runs the workflow", async () => {
  const ctx = await setup(`${WORKFLOW}defaultLifecycle: pr
lifecycles:
  pr:
    when: A fix.
    stages: [{ kind: spec }, { kind: build }, { kind: merge }]
`);
  const r = await go(ctx);
  expect(r.code).toBe(0);
  expect(r.err).not.toContain("is a lifecycle");
  expect(saved(ctx).workflow).toBe("pr");
});
