import { afterAll, expect, test } from "bun:test";
import { $ } from "bun";
import { existsSync, readFileSync } from "node:fs";
import { mkdir, readdir, rm } from "node:fs/promises";
import { join } from "node:path";
import { Engine, type Card, type StartAgent } from "../src/tasks/engine.ts";
import { TaskStore, type Task } from "../src/tasks/store.ts";
import { defaultWorkflow } from "../src/config/workflow.ts";
import { serveMcp } from "../src/mcp/server.ts";
import { validate, type StageEvent } from "../src/tasks/results/stage-tools.ts";
import { NO_SHOTS, isTuiTask, readShots, saveShots } from "../src/tasks/results/shots.ts";
import { githubSlug, shotsSection, withShotsSection, SHOTS_BRANCH } from "../src/merge/shots.ts";
import { callTool, ownedFrom, specMarkdown, verdictArgs } from "./fixtures/stage.ts";
import { skipOriginCheck } from "./fixtures/origin.ts";
import { withStages } from "./fixtures/lifecycle.ts";
import { initRepo, initWithOrigin } from "./repo.ts";
import { tempDir } from "./temp.ts";

skipOriginCheck();

const dirs: string[] = [];
afterAll(async () => {
  for (const d of dirs) await rm(d, { recursive: true, force: true });
  for (const s of servers) s.stop();
});
const servers: { stop(): void }[] = [];
const tmp = async (name = "orbit-shots-") => {
  const d = tempDir(name);
  dirs.push(d);
  return d;
};
const until = async (f: () => boolean) => {
  const end = Date.now() + 25_000;
  while (!f() && Date.now() < end) await Bun.sleep(25);
  expect(f()).toBe(true);
};

/** A PNG on disk with a sidecar, as `bun run shot --name ... --out ...` leaves them. */
async function shot(dir: string, file: string, meta?: object) {
  const path = join(dir, file);
  await Bun.write(path, new Uint8Array([0x89, 0x50, 0x4e, 0x47, ...Buffer.from(file)]));
  if (meta) await Bun.write(path + ".json", JSON.stringify(meta));
  return path;
}

test("submit_build takes a screenshots array, and names a path that is missing, not a PNG or not absolute", async () => {
  const dir = await tmp();
  const ok = await shot(dir, "a.png", { name: "a", size: "80x24" });
  await Bun.write(join(dir, "notes.txt"), "x");
  expect(validate("submit_build", { summary: "Done.", screenshots: [ok] })).toMatchObject({ ok: true });
  expect(validate("submit_build", { summary: "Done." })).toMatchObject({ ok: true });
  const missing = join(dir, "gone.png");
  const a = validate("submit_build", { summary: "Done.", screenshots: [ok, missing] });
  expect(a).toMatchObject({ ok: false });
  expect((a as { error: string }).error).toContain(missing);
  const b = validate("submit_build", { summary: "Done.", screenshots: [join(dir, "notes.txt")] });
  expect((b as { error: string }).error).toContain(join(dir, "notes.txt"));
  expect(
    (validate("submit_build", { summary: "Done.", screenshots: ["rel.png"] }) as { error: string }).error,
  ).toContain("rel.png");
});

test("saveShots copies each PNG with its sidecar, replaces earlier ones, and names a shot with no sidecar by its file", async () => {
  const dir = await tmp();
  const to = join(await tmp(), "shots");
  const a = await shot(dir, "a.png", { name: "thread folded", size: "130x36" });
  const b = await shot(dir, "b.png");
  const got = saveShots(to, [a, b]);
  expect(got.map(({ name, size }) => ({ name, size }))).toEqual([
    { name: "thread folded", size: "130x36" },
    { name: "b", size: undefined },
  ]);
  expect(got.map((s) => s.path)).toEqual([join(to, "a.png"), join(to, "b.png")]);
  expect(JSON.parse(readFileSync(join(to, "a.png.json"), "utf8"))).toEqual({ name: "thread folded", size: "130x36" });
  expect(readShots(to)).toEqual(got);
  saveShots(to, [a]);
  expect((await readdir(to)).sort()).toEqual(["a.png", "a.png.json"]);
});

test("a TUI task owns a path under src/tui", () => {
  expect(isTuiTask({ owned: ["README.md", "src/tui/thread.tsx"] })).toBe(true);
  expect(isTuiTask({ owned: ["src/tui"] })).toBe(true);
  expect(isTuiTask({ owned: ["src/tuiish.ts", "test"] })).toBe(false);
});

/** Runs a task to done with a fake worker that hands in `screenshots`, and returns the thread results and the reviewer's first message. */
async function built(owned: string[], screenshots?: (dir: string) => Promise<string[]>) {
  const repo = await tmp("orbit-shots-repo-");
  await initRepo(repo);
  const reports: StageEvent[] = [];
  let reviewed = "";
  let builds = 0;
  /** The screenshots folder each role's session was given. */
  const folders = new Map<string, string | undefined>();
  const agents: StartAgent = async (o) => ({
    async prompt(text: string) {
      folders.set(o.role!, o.shotsFolder);
      if (o.instructions?.includes("You are a spec agent"))
        await callTool(o, "submit_spec", { markdown: specMarkdown(ownedFrom(text)) });
      else if (o.instructions?.includes("You are a reviewer")) {
        reviewed ||= text;
        await callTool(o, "submit_verdict", verdictArgs());
      } else {
        builds++;
        const file = join(o.cwd, owned[0]!, "a.ts");
        await mkdir(join(o.cwd, owned[0]!), { recursive: true });
        await Bun.write(file, "x\n");
        const shots = screenshots ? await screenshots(await tmp()) : undefined;
        await callTool(o, "submit_build", { summary: "Done.", ...(shots ? { screenshots: shots } : {}) });
      }
      o.onEvent({ kind: "done", stopReason: "end_turn" });
    },
    async cancel() {},
    close() {},
  });
  const cards: Card[] = [];
  const tasks = new Map<string, Task>();
  const store = new TaskStore(repo);
  const engine = new Engine(
    repo,
    withStages({ ...defaultWorkflow, reviewers: [{ agent: "claude" }] }),
    store,
    agents,
    {
      report: (_id, e) => reports.push(e),
      task: (t) => tasks.set(t.id, t),
      card: (c) => cards.push(c),
      feed: () => {},
      notice: () => {},
    },
    { worker: "You are a worker", reviewer: "You are a reviewer", spec: "You are a spec agent" },
    { workers: 1 },
    undefined as any,
  );
  servers.push(serveMcp(engine, store));
  await engine.createTask({ title: "Add a", brief: "x", owned });
  await until(() => cards.some((c) => c.id.includes("-spec-")));
  await engine.decide(cards.findLast((c) => c.id.includes("-spec-"))!.id, "approve");
  await until(() => tasks.get("T1")?.status === "done");
  return {
    repo,
    store,
    reports,
    reviewed,
    builds,
    folders,
    build: reports.find((r) => r.kind === "result" && r.role === "implement") as Extract<
      StageEvent,
      { kind: "result" }
    >,
  };
}

test("a build's screenshots are copied into the task's state folder, shown on its result, and listed for the reviewers", async () => {
  const r = await built(["src/tui"], async (dir) => [
    await shot(dir, "x.png", { name: "thread folded", size: "130x36" }),
    await shot(dir, "y.png"),
  ]);
  const folder = join(r.repo, ".orbit/state/tasks/T1/shots");
  expect((await readdir(folder)).sort()).toEqual(["x.png", "x.png.json", "y.png"]);
  expect(r.build.shots).toEqual([
    { name: "thread folded", size: "130x36", path: join(folder, "x.png") },
    { name: "y", path: join(folder, "y.png") },
  ]);
  expect(r.build.text).toBe("Done.");
  expect(r.reviewed).toContain(
    `## Screenshots\n- thread folded · 130x36: ${join(folder, "x.png")}\n- y: ${join(folder, "y.png")}\n\n## Diff`,
  );
  // Only the reviewer's session is given the folder, to open in its sandbox.
  expect(Object.fromEntries(r.folders)).toEqual({ spec: undefined, implement: undefined, review: folder });
});

test("a TUI task that hands in no screenshots says so, and its reviewers are told none came", async () => {
  const r = await built(["src/tui"]);
  expect(r.build.text).toBe(`Done.\n\n${NO_SHOTS}`);
  expect(r.build.shots).toBeUndefined();
  expect(r.reviewed).toContain("## Screenshots\nNone were handed in.\n\n## Diff");
});

test("a task that doesn't change the TUI gets no such line", async () => {
  const r = await built(["lib"]);
  expect(r.build.text).toBe("Done.");
  expect(existsSync(join(r.repo, ".orbit/state/tasks/T1/shots"))).toBe(false);
  expect(r.reviewed).toContain("## Screenshots\nNone were handed in.");
});

test("githubSlug reads owner/repo from GitHub remotes only", () => {
  for (const url of [
    "https://github.com/o/r.git",
    "git@github.com:o/r.git",
    "ssh://git@github.com/o/r",
    "https://github.com/o/r",
  ])
    expect(githubSlug(url)).toBe("o/r");
  expect(githubSlug("/tmp/origin.git")).toBeUndefined();
  expect(githubSlug("https://gitlab.com/o/r.git")).toBeUndefined();
});

/** A repo whose origin is a bare repo that passes for github.com/o/r, with one commit on main. */
async function repoWithOrigin() {
  const repo = await tmp("orbit-shots-w-");
  const bare = await tmp("orbit-shots-o-");
  await initWithOrigin(repo, bare);
  return { repo, bare };
}

test("shots go to orbit/shots under the task's folder, other tasks' shots stay, and main and the worktree gain nothing", async () => {
  const { repo, bare } = await repoWithOrigin();
  const dir = await tmp();
  const t1 = saveShots(join(await tmp(), "shots"), [
    await shot(dir, "a.png", { name: "thread folded", size: "130x36" }),
  ]);
  const t2 = saveShots(join(await tmp(), "shots"), [await shot(dir, "b.png", { name: "dock", size: "80x24" })]);
  const body = await shotsSection(repo, "T1", t1, "o/r");
  const sha = (await $`git rev-parse refs/heads/${SHOTS_BRANCH}`.cwd(bare).text()).trim();
  expect(body).toBe(
    `## Screenshots\n\n![thread folded · 130x36](https://github.com/o/r/blob/${sha}/T1/a.png?raw=true)`,
  );
  expect((await $`git ls-tree -r --name-only ${sha}`.cwd(bare).text()).trim()).toBe("T1/a.png");
  await shotsSection(repo, "T2", t2, "o/r");
  expect((await $`git ls-tree -r --name-only ${SHOTS_BRANCH}`.cwd(bare).text()).trim().split("\n")).toEqual([
    "T1/a.png",
    "T2/b.png",
  ]);
  // The same shots again make no new commit.
  const before = (await $`git rev-parse ${SHOTS_BRANCH}`.cwd(bare).text()).trim();
  await shotsSection(repo, "T2", t2, "o/r");
  expect((await $`git rev-parse ${SHOTS_BRANCH}`.cwd(bare).text()).trim()).toBe(before);
  expect((await $`git ls-tree -r --name-only main`.cwd(bare).text()).trim()).toBe("README.md");
  expect((await $`git status --porcelain`.cwd(repo).text()).trim()).toBe("");
  expect((await $`git branch --list`.cwd(repo).text()).trim()).toBe("* main");
});

test("with no GitHub remote, or a push that fails, the body lists the names without images", async () => {
  const { repo } = await repoWithOrigin();
  const dir = await tmp();
  const shots = saveShots(join(await tmp(), "shots"), [
    await shot(dir, "a.png", { name: "thread folded", size: "130x36" }),
    await shot(dir, "b.png", { name: "dock" }),
  ]);
  const names = "## Screenshots\n\n- thread folded · 130x36\n- dock";
  expect(await shotsSection(repo, "T1", shots, undefined)).toBe(names);
  await $`git remote set-url --push origin ${join(await tmp(), "missing.git")}`.cwd(repo).quiet();
  expect(await shotsSection(repo, "T1", shots, "o/r")).toBe(names);
  expect(await shotsSection(repo, "T1", [], "o/r")).toBe("");
});

test("a shot named with ] and a newline is valid image markdown with the name intact as alt text", async () => {
  const { repo } = await repoWithOrigin();
  const dir = await tmp();
  const shots = saveShots(join(await tmp(), "shots"), [
    await shot(dir, "a.png", { name: "list[0]\nback\\slash]", size: "80x24" }),
  ]);
  const body = await shotsSection(repo, "T1", shots, "o/r");
  // One line, with the ] and the backslash escaped, so the alt text ends only at the real closing bracket.
  expect(body).toMatch(
    /^## Screenshots\n\n!\[list\[0\\\] back\\\\slash\\\] · 80x24\]\(https:\/\/github\.com\/o\/r\/blob\/[0-9a-f]+\/T1\/a\.png\?raw=true\)$/,
  );
  // The names list stays one line a shot too.
  expect(await shotsSection(repo, "T1", shots, undefined)).toBe("## Screenshots\n\n- list[0] back\\slash] · 80x24");
});

test("withShotsSection replaces only the Screenshots section, or adds one", () => {
  const section = "## Screenshots\n\nNEW";
  expect(withShotsSection("Intro\n\n## Screenshots\n\nOLD\n\n## Plan\nkeep", section)).toBe(
    "Intro\n\n## Screenshots\n\nNEW\n\n## Plan\nkeep",
  );
  expect(withShotsSection("Intro\n\n## Screenshots\n\nOLD", section)).toBe("Intro\n\n## Screenshots\n\nNEW");
  expect(withShotsSection("## Screenshots\nOLD\n## Plan", section)).toBe("## Screenshots\n\nNEW\n## Plan");
  expect(withShotsSection("Intro\n", section)).toBe("Intro\n\n## Screenshots\n\nNEW");
  expect(withShotsSection("", section)).toBe(section);
  // A heading that only starts with the word isn't the section.
  expect(withShotsSection("## Screenshots of old\ntext", section)).toBe("## Screenshots of old\ntext\n\n" + section);
});
