// How a repo's CONTRIBUTING.md reaches the orchestrator, spec agent, worker and reviewers, and its AGENTS.md the reviewers.
import { afterAll, expect, test } from "bun:test";
import { $ } from "bun";
import { mkdirSync } from "node:fs";
import { join } from "node:path";
import { defaultSettings } from "../src/config/load.ts";
import { defaultWorkflow } from "../src/config/workflow.ts";
import { agentsRule, contributingRule, findContributing } from "../src/contributing.ts";
import { serveMcp } from "../src/mcp/server.ts";
import { fillOrchestratorPrompt } from "../src/runtime.ts";
import type { Forge } from "../src/merge/forge.ts";
import { Engine, type StartAgent } from "../src/tasks/engine.ts";
import { TaskStore } from "../src/tasks/store.ts";
import { skipOriginCheck } from "./fixtures/origin.ts";
import { callTool, ownedFrom, specMarkdown, verdictArgs } from "./fixtures/stage.ts";
import { withStages } from "./fixtures/lifecycle.ts";
import { tempDir } from "./temp.ts";

skipOriginCheck();

const servers: { stop(): void }[] = [];
afterAll(() => {
  for (const s of servers) s.stop();
});

const TEXT = "Every change needs a haiku.";
const refuse = async () => {
  throw new Error("The tests' forge is offline.");
};
const offline: Forge = { open: refuse, view: refuse, required: refuse, merge: refuse, close: refuse };

async function folder(files: string[]) {
  const dir = tempDir("orbit-contrib-");
  for (const f of files) await Bun.write(join(dir, f), TEXT);
  return dir;
}

/** Runs one task through its reviews. Returns each role's instructions, and everything its agents were sent. */
async function run(files: string[]) {
  const repo = await folder(["README.md", ...files]);
  await $`git init -q -b main && git config user.email t@t && git config user.name t && git add . && git commit -qm init`.cwd(
    repo,
  );
  const got: Record<string, string> = {};
  const prompts: string[] = [];
  const reviewed = Promise.withResolvers<void>();
  const agents: StartAgent = async (o) => {
    const role = o.instructions!.match(/^You are a (spec agent|worker|reviewer)/)![1]!;
    got[role] = o.instructions!;
    return {
      async prompt(text: string) {
        prompts.push(text);
        if (role === "spec agent") await callTool(o, "submit_spec", { markdown: specMarkdown(ownedFrom(text)) });
        else if (role === "reviewer") {
          await callTool(o, "submit_verdict", verdictArgs());
          reviewed.resolve();
        } else {
          await Bun.write(join(o.cwd, "a.txt"), "x");
          await callTool(o, "submit_build", { summary: "Done." });
        }
        o.onEvent({ kind: "done", stopReason: "end_turn" });
      },
      async cancel() {},
      close() {},
    };
  };
  const store = new TaskStore(repo);
  const engine = new Engine(
    repo,
    withStages({ ...defaultWorkflow, spec: { ...defaultWorkflow.spec, advance: "auto" } }),
    store,
    agents,
    { task: () => {}, card: () => {}, feed: () => {}, notice: () => {} },
    { worker: "You are a worker", reviewer: "You are a reviewer", spec: "You are a spec agent" },
    undefined,
    offline,
  );
  servers.push(serveMcp(engine, store));
  await engine.createTask({ title: "Add a", brief: "Make a", owned: ["a.txt"] });
  await reviewed.promise;
  return { spec: got["spec agent"]!, worker: got.worker!, reviewer: got.reviewer!, prompts };
}

const orchestrator = async (cwd: string) => {
  const text = await Bun.file(new URL("../prompts/orchestrator.md", import.meta.url)).text();
  return fillOrchestratorPrompt(text, cwd, defaultWorkflow, defaultSettings);
};
const WINS = "Where it clashes with Orbit's own rules, Orbit's rules win.";

test("looks in .github, then the root, then docs", async () => {
  const all = [".github/CONTRIBUTING.md", "CONTRIBUTING.md", "docs/CONTRIBUTING.md"];
  for (let i = 0; i < all.length; i++) {
    expect(findContributing(await folder(all.slice(i)))).toBe(all[i]!);
    expect(findContributing(await folder([all[i]!]))).toBe(all[i]!);
  }
});

test("matches the name in any letter case, and nothing else", async () => {
  expect(findContributing(await folder(["contributing.md"]))).toBe("contributing.md");
  expect(findContributing(await folder(["docs/Contributing.MD"]))).toBe("docs/Contributing.MD");
  const other = await folder(["CONTRIBUTING.txt", "CONTRIBUTING", "docs/guide/CONTRIBUTING.md"]);
  mkdirSync(join(other, "CONTRIBUTING.md"));
  expect(findContributing(other)).toBeUndefined();
  expect(findContributing(join(other, "missing"))).toBeUndefined();
});

test("the orchestrator is told the path, to read it before planning and to leave it out of briefs", async () => {
  const got = await orchestrator(await folder(["docs/CONTRIBUTING.md"]));
  expect(got).toContain("`docs/CONTRIBUTING.md`");
  expect(got).toContain("Read it before you plan. Don't sum it up in briefs");
  expect(got).toEndWith(WINS);
  expect(got).not.toContain(TEXT);
});

test("the spec agent, worker and reviewer are each told the path and their own points", async () => {
  const got = await run([".github/CONTRIBUTING.md", "CONTRIBUTING.md"]);
  for (const i of [got.spec, got.worker, got.reviewer]) {
    expect(i).toContain("`.github/CONTRIBUTING.md`");
    expect(i).toContain(WINS);
  }
  expect(got.spec).toContain("Read it before you write the spec.");
  expect(got.spec).toContain("such as a changelog, put that file in the owned paths");
  expect(got.worker).toContain("Read it before you build, and follow it.");
  expect(got.worker).toContain("don't commit, push or open a PR, and edit only your owned paths");
  expect(got.reviewer).toContain("Read it before you review, and check the change against it.");
  expect(got.reviewer).toContain("Don't ask for changes over steps Orbit does itself");
  for (const text of [got.spec, got.worker, got.reviewer, ...got.prompts]) expect(text).not.toContain(TEXT);
});

test("with no file, every role's instructions are unchanged", async () => {
  const { spec, worker, reviewer } = await run([]);
  expect({ spec, worker, reviewer }).toEqual({
    spec: "You are a spec agent",
    worker: "You are a worker",
    reviewer: "You are a reviewer",
  });
  const bare = await folder([]);
  expect(contributingRule("orchestrator", bare)).toBeUndefined();
  const without = await orchestrator(bare);
  expect(without).not.toContain("CONTRIBUTING");
  // The file adds its paragraph at the end and changes nothing before it.
  const withFile = await folder(["CONTRIBUTING.md"]);
  expect(await orchestrator(withFile)).toBe(`${without.trimEnd()}\n\n${contributingRule("orchestrator", withFile)}`);
});

test("a reviewer is told the path of the root AGENTS.md, and no other role is", async () => {
  const got = await run(["AGENTS.md"]);
  expect(got.reviewer).toContain("`AGENTS.md`");
  expect(got.reviewer).toContain("Read it before you review, and check the change against it.");
  expect(got.reviewer).toContain(
    "Don't ask for changes over steps Orbit does itself, such as commits and opening the PR.",
  );
  expect(got.reviewer).toEndWith(WINS);
  expect({ spec: got.spec, worker: got.worker }).toEqual({ spec: "You are a spec agent", worker: "You are a worker" });
  for (const text of [got.reviewer, ...got.prompts]) expect(text).not.toContain(TEXT);
  expect(await orchestrator(await folder(["AGENTS.md"]))).toBe(await orchestrator(await folder([])));
});

test("with no AGENTS.md at the root, there's no rule for it", async () => {
  expect(agentsRule(await folder([]))).toBeUndefined();
  expect(agentsRule(await folder(["src/AGENTS.md", ".github/AGENTS.md", "docs/AGENTS.md"]))).toBeUndefined();
});

test("with both files, a reviewer gets both rules and the other roles only CONTRIBUTING.md's", async () => {
  const got = await run(["AGENTS.md", "CONTRIBUTING.md"]);
  const cwd = await folder(["AGENTS.md", "CONTRIBUTING.md"]);
  expect(got.reviewer).toBe(["You are a reviewer", contributingRule("reviewer", cwd), agentsRule(cwd)].join("\n\n"));
  expect(got.spec).toBe(`You are a spec agent\n\n${contributingRule("spec", cwd)}`);
  expect(got.worker).toBe(`You are a worker\n\n${contributingRule("worker", cwd)}`);
});
