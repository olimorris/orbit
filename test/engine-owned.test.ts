// Owned paths: edits outside them, widening them, and files renamed on main.
import { expect, spyOn, test } from "bun:test";
import { $ } from "bun";
import { realpathSync, statSync } from "node:fs";
import { join } from "node:path";
import { openOwned } from "../src/sandbox/linux/placeholders.ts";
import { type StartAgent } from "../src/tasks/engine.ts";
import { parseAddedPaths } from "../src/tasks/results/spec.ts";
import { type Task } from "../src/tasks/store.ts";
import { defaultWorkflow } from "../src/config/workflow.ts";
import * as sync from "../src/merge/sync.ts";
import type { Forge } from "../src/merge/forge.ts";
import { callTool, specMarkdown, verdictArgs } from "./fixtures/stage.ts";
import { githubOrigin } from "./fixtures/origin.ts";
import {
  setUpEngine,
  until,
  offline,
  tempRepo,
  fakeAgents,
  harness,
  done,
  noCommitAgents,
  approved,
} from "./fixtures/engine.ts";
import { tempDir } from "./temp.ts";

setUpEngine();

test("an edit outside owned paths goes back to the worker, then to you", async () => {
  const repo = await tempRepo();
  const h = harness(repo, fakeAgents({ write: ["src/a.ts", "docs/b.md"] }));
  await h.engine.createTask({ title: "Add a", brief: "x", owned: ["src"] });
  await h.engine.decide(await h.specCard("T1"), "approve");
  await until(() => h.cards.length === 2);
  // Put back and told once, then the second time it stops for you.
  expect(h.tasks.get("T1")?.status).toBe("blocked");
  expect(h.tasks.get("T1")?.note).toContain("outside its owned paths twice");
  expect(h.cards[1]!.summary).toContain("docs/b.md");
});

for (const agent of ["claude", "codex"] as const) {
  test(`owned.alsoEditable keeps a ${agent} worker's edit to a matching file, owns that exact file and says so`, async () => {
    const repo = await tempRepo();
    const thread: string[] = [];
    const workflow = { owned: { alsoEditable: ["test/**"] }, implement: { agent } };
    const h = harness(
      repo,
      fakeAgents({ write: ["src/a.ts", "test/b.test.ts"] }),
      3,
      undefined,
      {},
      offline,
      thread,
      workflow,
    );
    await h.engine.createTask({ title: "Add a", brief: "x", owned: ["src"] });
    await h.engine.decide(await h.specCard("T1"), "approve");
    await until(() => h.tasks.get("T1")?.status === "done");
    // Not put back, and no second turn or block.
    expect(h.tasks.get("T1")?.status).not.toBe("blocked");
    expect(h.tasks.get("T1")?.owned).toEqual(["src", "test/b.test.ts"]);
    expect(await $`git show orbit/t1-add-a:test/b.test.ts`.cwd(repo).text()).toBe("x\n");
    const lines = thread.filter((l) => l.includes("owned.alsoEditable"));
    expect(lines).toEqual(["T1: Orbit added test/b.test.ts to the task's owned paths: they match owned.alsoEditable."]);
    expect(await h.store.read("T1", "events.jsonl")).toContain('"type":"also_editable"');
  });
}

test("owned.alsoEditable keeps a matching file the worker changes while resolving a rebase conflict", async () => {
  const repo = await tempRepo();
  // A clone stands in for GitHub, so main can move there during the build.
  const origin = tempDir("orbit-origin-");
  await $`git clone -q ${repo} ${origin}`.quiet();
  await $`git config user.email t@t && git config user.name t`.cwd(origin).quiet();
  await githubOrigin(repo, origin);
  const agents = fakeAgents({
    write: (prompt) => (prompt.includes("Orbit is rebasing") ? ["test/b.test.ts", "docs/c.md"] : ["README.md"]),
  });
  const conflicting: StartAgent = async (o) => {
    const s = await agents(o);
    return {
      ...s,
      prompt: async (text: string) => {
        if (text.includes("Orbit is rebasing")) await Bun.write(join(o.cwd, "README.md"), "both\n");
        else if (o.instructions?.includes("You are a worker"))
          await $`echo main > README.md && git commit -qam main`.cwd(origin).quiet();
        return s.prompt(text);
      },
    };
  };
  const thread: string[] = [];
  const forge: Forge = { ...offline, open: async () => "https://example.test/pr/1" };
  const h = harness(repo, conflicting, 3, undefined, { advance: "auto" }, forge, thread, {
    owned: { alsoEditable: ["test/**"] },
  });
  await h.engine.createTask({ title: "Add a", brief: "x", owned: ["README.md"] });
  await until(() => h.notices.some((n) => n.includes("draft PR opened")));
  expect(h.tasks.get("T1")?.owned).toEqual(["README.md", "test/b.test.ts"]);
  expect(await $`git show orbit/t1-add-a:test/b.test.ts`.cwd(repo).text()).toBe("x\n");
  expect((await $`git ls-tree -r --name-only orbit/t1-add-a`.cwd(repo).text()).split("\n")).not.toContain("docs/c.md");
  expect(thread.filter((l) => l.includes("owned.alsoEditable"))).toEqual([
    "T1: Orbit added test/b.test.ts to the task's owned paths: they match owned.alsoEditable.",
  ]);
  expect(await h.store.read("T1", "events.jsonl")).toContain('"type":"also_editable"');
});

test("at default settings a worker may change an existing test outside its owned paths", async () => {
  const repo = await tempRepo();
  const thread: string[] = [];
  const h = harness(
    repo,
    fakeAgents({ write: ["src/a.ts", "tests/interactions/test_a.lua"] }),
    3,
    undefined,
    {},
    offline,
    thread,
  );
  await h.engine.createTask({ title: "Add a", brief: "x", owned: ["src"] });
  await h.engine.decide(await h.specCard("T1"), "approve");
  await until(() => h.tasks.get("T1")?.status === "done");
  expect(h.tasks.get("T1")?.owned).toEqual(["src", "tests/interactions/test_a.lua"]);
  expect(thread.filter((l) => l.includes("owned.alsoEditable"))).toEqual([
    "T1: Orbit added tests/interactions/test_a.lua to the task's owned paths: they match owned.alsoEditable.",
  ]);
});

test("with owned.alsoEditable empty a test outside the owned paths is put back", async () => {
  const repo = await tempRepo();
  const h = harness(repo, fakeAgents({ write: ["src/a.ts", "test/b.test.ts"] }), 3, undefined, {}, offline, [], {
    owned: { alsoEditable: [] },
  });
  await h.engine.createTask({ title: "Add a", brief: "x", owned: ["src"] });
  await h.engine.decide(await h.specCard("T1"), "approve");
  await until(() => h.cards.length === 2);
  expect(h.tasks.get("T1")?.status).toBe("blocked");
  expect(h.tasks.get("T1")?.owned).toEqual(["src"]);
});

test("owned.alsoEditable leaves a file that matches nothing to be put back", async () => {
  const repo = await tempRepo();
  const h = harness(repo, fakeAgents({ write: ["src/a.ts", "docs/b.md"] }), 3, undefined, {}, offline, [], {
    owned: { alsoEditable: ["test/**"] },
  });
  await h.engine.createTask({ title: "Add a", brief: "x", owned: ["src"] });
  await h.engine.decide(await h.specCard("T1"), "approve");
  await until(() => h.cards.length === 2);
  expect(h.tasks.get("T1")?.status).toBe("blocked");
  expect(h.tasks.get("T1")?.owned).toEqual(["src"]);
});

test("owned paths overlap when one contains the other", async () => {
  const { overlaps } = await import("../src/tasks/engine.ts");
  expect(overlaps(["src"], ["src/a.ts"])).toBe(true);
  expect(overlaps(["src/a.ts"], ["./src/a.ts"])).toBe(true);
  expect(overlaps(["src/a"], ["src/ab"])).toBe(false);
  expect(overlaps(["docs/"], ["src"])).toBe(false);
});

test("widened owned paths reach a new worker session, the old one closes, and an edit in them is committed", async () => {
  const repo = await tempRepo();
  const workers: { guard: string; closed: boolean; prompts: string[] }[] = [];
  const base = fakeAgents({ write: [] });
  const agents: StartAgent = async (o) => {
    if (!o.instructions?.includes("You are a worker")) return base(o);
    const w = { guard: JSON.stringify(o.owned), closed: false, prompts: [] as string[] };
    const first = workers.push(w) === 1;
    return {
      async prompt(text: string) {
        w.prompts.push(text);
        if (first) await callTool(o, "report_blocked", { reason: "I need src/b.ts" });
        else {
          await $`mkdir -p ${join(o.cwd, "src")} && echo x >> ${join(o.cwd, "src/a.ts")} && echo x >> ${join(o.cwd, "src/b.ts")}`;
          await callTool(o, "submit_build", { summary: "Done." });
        }
        o.onEvent({ kind: "done", stopReason: "end_turn" });
      },
      async cancel() {},
      close() {
        w.closed = true;
      },
    };
  };
  const h = harness(repo, agents, 3, undefined, {}, offline, [], { owned: { alsoEditable: [] } });
  await h.engine.createTask({ title: "a", brief: "a", owned: ["src/a.ts"] });
  await h.engine.decide(await h.specCard("T1"), "approve");
  await h.reach("T1", "blocked");
  expect(workers[0]!.closed).toBe(false);
  await h.engine.addOwnedPaths("T1", ["src/b.ts"], "The change spans both");
  expect(workers[0]!.closed).toBe(true);
  await h.engine.sendBack("T1", "Carry on");
  await until(() => done(h, "T1"));
  expect(workers.length).toBe(2);
  expect(workers[1]!.guard).toContain('["src/a.ts","src/b.ts"]');
  expect(workers[1]!.prompts[0]).toContain("You own: src/a.ts, src/b.ts");
  expect(workers[1]!.prompts.length).toBe(1);
  const branch = h.tasks.get("T1")!.branch!;
  expect(await $`git show --name-only --format= ${branch}`.cwd(repo).text()).toContain("src/b.ts");
});

/** A blocked task that owns these paths, and what adding more to it saves and says. */
async function blockedOwning(owned: string[]) {
  const h = harness(await tempRepo(), fakeAgents({ write: [] }));
  await h.store.save({ id: "T1", title: "a", stage: "build", status: "blocked", owned });
  await h.store.write("T1", "spec.md", "## Owned paths\n- `new`\n");
  const add = async (...paths: string[]) => {
    await h.engine.addOwnedPaths("T1", paths, "It's a folder");
    return (await h.store.load("T1"))!.owned;
  };
  const added = async () => parseAddedPaths((await h.store.read("T1", "spec.md"))!).map((a) => a.path);
  return { add, added, answered: h.answered };
}

for (const written of ["new/", "new/**"])
  test(`adding ${written} to a task that owns new makes it a folder in the sandbox`, async () => {
    const task = await blockedOwning(["new"]);
    const owned = await task.add(written);
    expect(owned).toEqual(["new", "new/"]);
    expect(await task.added()).toEqual(["new/"]);
    const dir = realpathSync(tempDir("orbit-added-"));
    const open = openOwned(dir, owned);
    expect(statSync(join(dir, "new")).isDirectory()).toBe(true);
    expect(open.paths).toEqual([join(dir, "new")]);
    open.close();
  });

for (const owned of ["new/", "new/**"])
  test(`adding any form of a folder a task owns as ${owned} adds nothing`, async () => {
    const task = await blockedOwning([owned]);
    for (const written of ["new", "new/", "new/**"]) {
      expect(await task.add(written)).toEqual([owned]);
      expect(task.answered.at(-1)).toContain("no new owned paths, it already had them");
    }
    expect(await task.added()).toEqual([]);
  });

test("adding two forms of one new folder adds it once, as a folder", async () => {
  const task = await blockedOwning(["a.ts"]);
  expect(await task.add("new", "new/**")).toEqual(["a.ts", "new/"]);
});

test("paths added after the spec reach the first review and the re-review, with their reasons", async () => {
  const repo = await tempRepo();
  const prompts: string[] = [];
  let blocked = false;
  const inner = fakeAgents({ write: ["src/a.ts"] });
  const agents: StartAgent = async (o) => {
    const reviewer = o.instructions?.includes("You are a reviewer");
    if (!reviewer && !o.instructions?.includes("You are a worker")) return inner(o);
    const session = await inner(o);
    return {
      ...session,
      async prompt(text: string) {
        if (reviewer) {
          prompts.push(text);
          await callTool(o, "submit_verdict", verdictArgs(prompts.length === 1 ? "changes" : "approve"));
        } else if (!blocked) {
          blocked = true;
          await callTool(o, "report_blocked", { reason: "I need more files" });
        } else return session.prompt(text);
        o.onEvent({ kind: "done", stopReason: "end_turn" });
      },
    };
  };
  // One reviewer, so the second prompt is its re-review.
  const h = harness(repo, agents, 3, undefined, {}, offline, [], { reviewers: [{ agent: "claude" }] });
  await h.engine.createTask({ title: "a", brief: "a", owned: ["src/a.ts"] });
  await h.engine.decide(await h.specCard("T1"), "approve");
  await h.reach("T1", "blocked");
  await h.engine.addOwnedPaths("T1", ["a.ts"], "R");
  await h.engine.addOwnedPaths("T1", ["b.ts"], "S");
  const spec = await h.store.read("T1", "spec.md");
  expect(spec).toContain("## Added owned paths\n");
  expect(spec).toContain("- `a.ts`\n  Reason: R\n- `b.ts`\n  Reason: S");
  await h.engine.addOwnedPaths("T1", ["a.ts", "src/a.ts"], "Again");
  expect(await h.store.read("T1", "spec.md")).toBe(spec!);
  await h.engine.sendBack("T1", "Carry on");
  await until(() => prompts.length === 2);
  expect(prompts[1]).toStartWith("The worker changed the branch since your last verdict.");
  for (const prompt of prompts)
    expect(prompt).toContain(
      "## Added owned paths\nThe orchestrator added these to the task's owned paths. Don't count edits there as outside the spec.\n\n- `a.ts`\n  Reason: R\n- `b.ts`\n  Reason: S",
    );
  await until(() => done(h, "T1"));
});

test("changes outside owned paths are put back and never committed: the worker gets one prompt, then the task blocks", async () => {
  const repo = await tempRepo();
  const h = await approved(
    repo,
    noCommitAgents(["src/a.ts", "docs/b.md"], () => new Error("unused")),
  );
  await h.reach("T1", "blocked");
  expect(h.tasks.get("T1")?.note).toContain("docs/b.md");
  expect(await Bun.file(join(h.tasks.get("T1")!.worktree!, "docs/b.md")).exists()).toBe(false);
  expect(await $`git log --format=%s ${h.tasks.get("T1")!.branch!}`.cwd(repo).text()).not.toContain("feat:");
});

test("owned paths follow a file renamed on main, for open tasks only", async () => {
  const thread: string[] = [];
  const h = harness(await tempRepo(), fakeAgents({ write: [] }), 3, undefined, {}, offline, thread);
  const mk = (id: string, status: Task["status"], owned: string[]): Task => ({
    id,
    title: id,
    stage: "build",
    status,
    owned,
  });
  for (const t of [
    mk("T1", "blocked", ["SPEC.md", "src", "gone.md"]),
    mk("T2", "done", ["SPEC.md"]),
    mk("T3", "blocked", ["SPEC.md", "docs/SPEC.md"]),
    mk("T4", "dropped", ["SPEC.md"]),
  ])
    await h.store.save(t);
  const spy = spyOn(sync, "syncBase").mockResolvedValue({
    moved: true,
    files: [],
    renames: [{ from: "SPEC.md", to: "docs/SPEC.md" }],
  });
  try {
    await (h.engine as unknown as { postMerge(t: Task, base: string, sha: string): Promise<boolean> }).postMerge(
      mk("T9", "done", []),
      "main",
      "abc",
    );
  } finally {
    spy.mockRestore();
  }
  expect((await h.store.load("T1"))!.owned).toEqual(["docs/SPEC.md", "src", "gone.md"]);
  expect((await h.store.load("T2"))!.owned).toEqual(["SPEC.md"]);
  expect((await h.store.load("T3"))!.owned).toEqual(["docs/SPEC.md"]);
  expect((await h.store.load("T4"))!.owned).toEqual(["SPEC.md"]);
  expect(thread.filter((l) => l.includes("renamed on main"))).toEqual([
    "T1: Owned path SPEC.md is now docs/SPEC.md: it was renamed on main.",
    "T3: Owned path SPEC.md is now docs/SPEC.md: it was renamed on main.",
  ]);
});

test("a running task's own copy keeps the renamed owned path when it saves", async () => {
  const h = harness(await tempRepo(), fakeAgents({ write: [] }));
  const running: Task = { id: "T1", title: "T1", stage: "build", status: "working", owned: ["SPEC.md"] };
  await h.store.save({ ...running });
  const spy = spyOn(sync, "syncBase").mockResolvedValue({
    moved: true,
    files: [],
    renames: [{ from: "SPEC.md", to: "docs/SPEC.md" }],
  });
  try {
    await (h.engine as unknown as { postMerge(t: Task, base: string, sha: string): Promise<boolean> }).postMerge(
      { ...running, id: "T9", owned: [] },
      "main",
      "abc",
    );
  } finally {
    spy.mockRestore();
  }
  await h.engine.moves.change(running, { note: "going" });
  expect((await h.store.load("T1"))!.owned).toEqual(["docs/SPEC.md"]);
  expect(running.owned).toEqual(["docs/SPEC.md"]);
});

test("files outside the owned paths are a cause on the failure", async () => {
  const repo = await tempRepo();
  const h = harness(repo, fakeAgents({ write: ["src/a.ts", "docs/b.md"] }));
  await h.engine.createTask({ title: "Add a", brief: "x", owned: ["src"] });
  await h.engine.decide(await h.specCard("T1"), "approve");
  await until(() => h.cards.length === 2);
  const saved = (await h.store.load("T1"))!;
  expect(saved.failure?.cause).toContain("docs/b.md");
});

/** Runs a task to review with a spec that doesn't list README.md, and returns its owned paths and the reviewer's prompt. */
async function reviewedWith(docs: string[]) {
  const repo = await tempRepo();
  const inner = fakeAgents({ write: ["src/a.ts"] });
  let prompt = "";
  const agents: StartAgent = async (o) => {
    const s = await inner(o);
    const spec = o.instructions?.includes("You are a spec agent");
    const reviewer = o.instructions?.includes("You are a reviewer");
    return {
      ...s,
      async prompt(text: string) {
        if (reviewer) prompt = text;
        if (!spec) return s.prompt(text);
        await callTool(o, "submit_spec", { markdown: specMarkdown(["src"]) });
        o.onEvent({ kind: "done", stopReason: "end_turn" });
      },
    };
  };
  const h = harness(repo, agents);
  (h.engine as any).workflow = {
    ...defaultWorkflow,
    reviewers: [{ agent: "claude" }],
    done: { checks: [], criteria: [], docsToKeepCurrent: docs },
  };
  await h.engine.createTask({ title: "Add a", brief: "x", owned: ["lib"] });
  await h.engine.decide(await h.specCard("T1"), "approve");
  await until(() => h.tasks.get("T1")?.status === "done");
  return { owned: (await h.store.load("T1"))!.owned, prompt };
}

test("done.docsToKeepCurrent stays owned after the spec's paths replace the rough ones, and the reviewers check it", async () => {
  const { owned, prompt } = await reviewedWith(["README.md", "docs/API.md"]);
  expect(owned).toEqual(["src", "README.md", "docs/API.md"]);
  expect(prompt).toContain(
    "## Definition of done\n- The spec's acceptance criteria\n- Each of these docs must change in the same PR as any change it describes: README.md, docs/API.md.\n\n## Checks",
  );
});

test("with no done.docsToKeepCurrent, the owned paths and the review prompt are unchanged", async () => {
  const { owned, prompt } = await reviewedWith([]);
  expect(owned).toEqual(["src"]);
  expect(prompt).toContain("## Definition of done\n- The spec's acceptance criteria\n\n## Checks");
});
