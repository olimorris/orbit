import { afterEach, expect, onTestFinished, spyOn, test } from "bun:test";
import { $ } from "bun";
import { chmod, rm, stat, writeFile } from "node:fs/promises";
import * as fs from "node:fs/promises";
import { getPriority, platform } from "node:os";
import { basename, dirname, join } from "node:path";
import { chmodSync, mkdirSync, readdirSync, renameSync, writeFileSync } from "node:fs";
import { initLog, stopLog } from "../src/log.ts";
import { deleteTrackingRef, reason } from "../src/tasks/git.ts";
import {
  ignoreOrbitFiles,
  commitPartProblem,
  plain,
  taskMessage,
  addWorktree,
  changedFiles,
  commitFiles,
  commitMessage,
  diff,
  dirtyFiles,
  freeBranch,
  hasRemote,
  headAndDirty,
  remoteHead,
  sameCommit,
  sitsOn,
  defaultBranch,
  headSha,
  openPr,
  originProblem,
  rebaseAbort,
  rebaseOnto,
  rebasing,
  removeWorktree,
  runCheck,
  setCheckSlots,
  slug,
  stopChecks,
} from "../src/tasks/git.ts";
import { makeTaskTmp, removeTaskTmp } from "../src/tasks/git.ts";
import { pollUntil } from "./poll.ts";
import { midOperation, restoreStash, stashTracked, worktreeTree } from "../src/tasks/git.ts";
import { initBare, initRepo, initWithOrigin } from "./repo.ts";
import { tempDir } from "./temp.ts";

// Every test works in a repo made under the temp dir, never in Orbit's own.
async function repo(commit = true) {
  const dir = tempDir("orbit-git-");
  if (commit) await initRepo(dir);
  else await $`git init -q -b main && git config user.email t@t && git config user.name t`.cwd(dir).quiet();
  return dir;
}
const path = process.env.PATH;
afterEach(() => {
  process.env.PATH = path;
});

test("slugs and conventional commit messages", () => {
  expect(slug("  Add a --json flag!! ")).toBe("add-a-json-flag");
  expect(slug("x".repeat(60))).toHaveLength(40);
  expect(commitMessage("Add truncate(s, n)")).toBe("feat: add truncate(s, n)");
  expect(commitMessage("Fix the crash")).toBe("fix: fix the crash");
  expect(commitMessage("Rename a to b")).toBe("refactor: rename a to b");
  expect(commitMessage("Test the parser")).toBe("test: test the parser");
  expect(commitMessage("Document the CLI")).toBe("docs: document the CLI");
  expect(commitMessage("README: show the config")).toBe("docs: README: show the config");
  expect(commitMessage("TUI shows the model")).toBe("feat: TUI shows the model");
  expect(commitMessage("OpenTUI layout for reviews")).toBe("feat: OpenTUI layout for reviews");
  expect(commitMessage("fix(core)!: stop it")).toBe("fix(core)!: stop it");
});

test("a series prefix is dropped from the subject", () => {
  expect(commitMessage("Lifecycles 5: turn on lifecycles")).toBe("feat: turn on lifecycles");
});

test("a format renders all five placeholders and drops empty ones with their brackets", () => {
  const f = { format: "[{id}] {type}({scope}): {subject} - {title}", types: ["feat"], scopes: [] };
  expect(commitMessage("Series 2: Add x", f, { type: "feat", scope: "tui", id: "T9" })).toBe(
    "[T9] feat(tui): add x - Series 2: Add x",
  );
  expect(commitMessage("Add x", f, { type: "feat" })).toBe("feat: add x - Add x");
  const c = { format: "{type}({scope}): {subject}", types: ["feat"], scopes: [] };
  expect(commitMessage("Add x", c, { type: "feat" })).toBe("feat: add x");
  expect(commitMessage("Add x", c, { type: "fix", scope: "tui" })).toBe("fix(tui): add x");
});

test("a task's message uses its type and scope, else the word rules", () => {
  const c = { format: "{type}({scope}): {subject}", types: ["chore", "fix"], scopes: ["tui"] };
  expect(taskMessage({ id: "T1", title: "Fix a", type: "chore", scope: "tui" }, c)).toBe("chore(tui): fix a");
  expect(taskMessage({ id: "T1", title: "Fix a" }, c)).toBe("fix: fix a");
  expect(taskMessage({ id: "T1", title: "Add a" }, c)).toBe("chore: add a");
  expect(commitPartProblem(c, { type: "feat" })).toContain("Allowed types: chore, fix");
  expect(commitPartProblem(c, { scope: "x" })).toContain("Allowed scopes: tui");
  expect(commitPartProblem({ ...c, scopes: [] }, { scope: "x" })).toBeUndefined();
});

test("commitMessage in the plain format is the title unchanged", () => {
  expect(commitMessage("Add truncate(s, n)", plain)).toBe("Add truncate(s, n)");
});

test("a task whose branch name is taken, here or on origin, gets the next free one", async () => {
  const origin = await repo();
  await $`git branch orbit/t1-task-a`.cwd(origin).quiet();
  const dir = tempDir("orbit-git-");
  await $`git clone -q ${origin} ${dir} && git -C ${dir} config user.email t@t && git -C ${dir} config user.name t`.quiet();
  // An old run's branch: on origin only.
  expect((await addWorktree(dir, "T1", "Task A")).branch).toBe("orbit/t1-task-a-2");
  // A name nobody has is used as it is.
  expect((await addWorktree(dir, "T2", "Task A")).branch).toBe("orbit/t2-task-a");
});

test("tasks starting and finishing at once in one repo each get their own worktree and branch", async () => {
  const origin = await repo();
  const dir = tempDir("orbit-git-");
  await $`git clone -q ${origin} ${dir}`.quiet();
  const ids = Array.from({ length: 8 }, (_, i) => `T${i + 1}`);
  const made = await Promise.all(ids.map((id) => addWorktree(dir, id, "Task")));
  expect(made.map((w) => w.branch)).toEqual(ids.map((id) => `orbit/${id.toLowerCase()}-task`));
  for (const w of made) expect((await $`git branch --show-current`.cwd(w.path).quiet().text()).trim()).toBe(w.branch);
  // Removals and adds share the queue, and a failed command doesn't hold up or skip the ones behind it.
  const [bad, ...rest] = await Promise.all<Promise<boolean>[]>([
    removeWorktree(dir, join(dir, "nowhere")),
    ...made.map((w) => removeWorktree(dir, w.path)),
    addWorktree(dir, "T9", "Task", ["no-such-ref"]).then(
      () => false,
      () => true,
    ),
    addWorktree(dir, "T10", "Task").then(() => true),
  ]);
  expect(bad).toBe(false);
  expect(rest).toEqual(Array(10).fill(true));
});

test("a failed git command's error names the command and git's reason, not the hints", () => {
  const out =
    "To https://github.com/o/r.git\n ! [rejected]        a -> a (non-fast-forward)\nerror: failed to push some refs\nhint: use git pull\n";
  expect(reason(out)).toBe("! [rejected]        a -> a (non-fast-forward)");
  expect(reason("fatal: no remote\n")).toBe("fatal: no remote");
  expect(reason("")).toBe("no output");
});

test("a repo with no commits has no head and can't get a worktree", async () => {
  const dir = await repo(false);
  expect(await headSha(dir)).toBeUndefined();
  await expect(addWorktree(dir, "T1", "A")).rejects.toThrow("no commits yet");
});

test("a worktree starts from HEAD, or from the first branch with the others merged in", async () => {
  const dir = await repo();
  const a = await addWorktree(dir, "T1", "Task A");
  expect(a.branch).toBe("orbit/t1-task-a");
  expect(a.base).toBe((await headSha(dir)) as string);
  // State stays out of git, and asking twice doesn't repeat the exclude line.
  expect((await $`git status --porcelain`.cwd(dir).text()).trim()).toBe("");
  await writeFile(join(a.path, "a.txt"), "a");
  await commitFiles(a.path, ["a.txt"], "feat: a");
  const b = await addWorktree(dir, "T2", "Task B");
  await writeFile(join(b.path, "b.txt"), "b");
  await commitFiles(b.path, ["b.txt"], "feat: b");
  const c = await addWorktree(dir, "T3", "Task C", [a.branch, b.branch]);
  expect(await Bun.file(join(c.path, "a.txt")).exists()).toBe(true);
  expect(await Bun.file(join(c.path, "b.txt")).exists()).toBe(true);
  expect(c.base).toBe((await headSha(c.path)) as string);
  expect((await Bun.file(join(dir, ".git/info/exclude")).text()).match(/\.orbit\/state\//g)).toHaveLength(1);
  expect((await Bun.file(join(dir, ".git/info/exclude")).text()).match(/\.orbit\/config\.json/g)).toHaveLength(1);
});

test("ignoreOrbitFiles adds each line once and keeps existing ones", async () => {
  const dir = await repo();
  const path = join(dir, ".git/info/exclude");
  await writeFile(path, "mine\n.orbit/state/");
  expect(await ignoreOrbitFiles(dir)).toBe(true);
  expect(await ignoreOrbitFiles(dir)).toBe(true);
  expect((await Bun.file(path).text()).split("\n").filter(Boolean)).toEqual([
    "mine",
    ".orbit/state/",
    ".orbit/config.json",
    ".orbit/memory.md",
  ]);
});

test("branches that conflict stop the worktree, and the merge is aborted", async () => {
  const dir = await repo();
  const a = await addWorktree(dir, "T1", "A");
  const b = await addWorktree(dir, "T2", "B");
  await writeFile(join(a.path, "README.md"), "from a");
  await commitFiles(a.path, ["README.md"], "feat: a");
  await writeFile(join(b.path, "README.md"), "from b");
  await commitFiles(b.path, ["README.md"], "feat: b");
  await expect(addWorktree(dir, "T3", "C", [a.branch, b.branch])).rejects.toThrow(
    `conflict: ${a.branch} and ${b.branch}`,
  );
  expect((await $`git status --porcelain`.cwd(join(dir, ".orbit/state/worktrees/T3")).text()).trim()).toBe("");
});

test("rebasing is true while a rebase is stopped, and false once it's aborted", async () => {
  const dir = await repo();
  await $`git checkout -qb side && echo side > README.md && git commit -qam side`.cwd(dir).quiet();
  await $`git checkout -q main && echo main > README.md && git commit -qam main && git checkout -q side`
    .cwd(dir)
    .quiet();
  expect(await rebasing(dir)).toBe(false);
  expect((await rebaseOnto(dir, "main", "main~1")).conflicts).toEqual(["README.md"]);
  expect(await rebasing(dir)).toBe(true);
  await rebaseAbort(dir);
  expect(await rebasing(dir)).toBe(false);
});

test("a git command that fails is logged and still throws", async () => {
  const dir = await repo();
  const file = join(dir, "log.jsonl");
  await addWorktree(dir, "T1", "A");
  initLog(dir, {}, file);
  try {
    await expect(addWorktree(dir, "T1", "A")).rejects.toThrow(/worktree/);
  } finally {
    stopLog();
  }
  const failed = (await Bun.file(file).text())
    .trim()
    .split("\n")
    .map((l) => JSON.parse(l))
    .filter((l) => l.src === "git" && l.event === "cmd" && l.cwd === dir && l.exit !== 0);
  expect(failed.length).toBeGreaterThan(0);
  expect(failed[0].cmd).toContain("worktree");
});

test("changed and dirty files, commits and diffs", async () => {
  const dir = await repo();
  const w = await addWorktree(dir, "T1", "A");
  expect(await commitFiles(w.path, [], "feat: none")).toBe(false);
  await writeFile(join(w.path, "a.txt"), "a");
  await $`mkdir -p sub`.cwd(w.path);
  await writeFile(join(w.path, "sub/b.txt"), "b");
  expect((await dirtyFiles(w.path)).sort()).toEqual(["a.txt", "sub/b.txt"]);
  expect(await commitFiles(w.path, ["a.txt"], "feat: a")).toBe(true);
  // Naming a file with nothing to commit makes no commit.
  expect(await commitFiles(w.path, ["a.txt"], "feat: again")).toBe(false);
  // A new file in a new folder is listed by name, so it's checked against owned paths as itself.
  expect((await changedFiles(w.path, w.base)).sort()).toEqual(["a.txt", "sub/b.txt"]);
  expect(await diff(w.path, w.base)).toContain("+a");
});

/** headAndDirty's answer, once it's checked to be what the two calls it stands for say. */
async function looked(dir: string) {
  const got = await headAndDirty(dir);
  expect(got.head).toBe(await headSha(dir));
  expect([...got.dirty].sort()).toEqual((await dirtyFiles(dir)).sort());
  return { head: got.head, dirty: [...got.dirty].sort() };
}

test("headAndDirty reads a rename as both paths, a new file in a new folder by name, and paths with spaces", async () => {
  const dir = await repo();
  await writeFile(join(dir, "old name.txt"), "one\ntwo\nthree\nfour\n");
  await writeFile(join(dir, "gone.txt"), "bye");
  await $`git add -A && git commit -qm more`.cwd(dir).quiet();
  const head = await headSha(dir);
  expect(await looked(dir)).toEqual({ head, dirty: [] });
  await $`git mv ${"old name.txt"} ${"new  name.txt"} && git rm -q gone.txt`.cwd(dir).quiet();
  await writeFile(join(dir, "README.md"), "changed");
  mkdirSync(join(dir, "new folder/deep"), { recursive: true });
  await writeFile(join(dir, "new folder/deep/a b.txt"), "a");
  await writeFile(join(dir, "# branch.oid 123"), "not a header");
  await writeFile(join(dir, "2 lines\nlong.txt"), "a newline in a name");
  expect(await looked(dir)).toEqual({
    head,
    dirty: [
      "# branch.oid 123",
      "2 lines\nlong.txt",
      "README.md",
      "gone.txt",
      "new  name.txt",
      "new folder/deep/a b.txt",
      "old name.txt",
    ],
  });
});

test("headAndDirty in a repo with no commits has files and no head", async () => {
  const dir = await repo(false);
  expect(await looked(dir)).toEqual({ head: undefined, dirty: [] });
  await writeFile(join(dir, "a b.txt"), "a");
  await writeFile(join(dir, "staged.txt"), "a");
  await $`git add staged.txt`.cwd(dir).quiet();
  expect(await looked(dir)).toEqual({ head: undefined, dirty: ["a b.txt", "staged.txt"] });
});

test("headAndDirty lists a conflicted file while a rebase is stopped, with the commit it stopped on", async () => {
  const dir = await repo();
  await $`git checkout -qb side && echo side > README.md && git commit -qam side`.cwd(dir).quiet();
  await $`git checkout -q main && echo main > README.md && git commit -qam main && git checkout -q side`
    .cwd(dir)
    .quiet();
  await rebaseOnto(dir, "main", "main~1");
  expect(await looked(dir)).toEqual({
    head: (await $`git rev-parse main`.cwd(dir).text()).trim(),
    dirty: ["README.md"],
  });
});

test("remoteHead gives origin's commit, nothing for a branch it lacks, and undefined with no remote or an unreachable one", async () => {
  expect(await remoteHead(await repo(), "main")).toBeUndefined();
  const dir = tempDir("orbit-git-"),
    origin = tempDir("orbit-git-");
  await initWithOrigin(dir, origin);
  expect(await remoteHead(dir, "main")).toBe((await headSha(dir))!);
  expect(await remoteHead(dir, "other")).toBe("");
  await $`git remote set-url origin /nowhere/at/all`.cwd(dir).quiet();
  expect(await remoteHead(dir, "main")).toBeUndefined();
});

test("a branch name is taken by a local branch or the copy of origin's, not by a branch under it", async () => {
  const dir = await repo();
  await $`git branch b/more && git branch c && git update-ref refs/remotes/origin/c-2 HEAD`.cwd(dir).quiet();
  expect(await freeBranch(dir, "a", false)).toBe("a");
  expect(await freeBranch(dir, "b", false)).toBe("b");
  expect(await freeBranch(dir, "c", false)).toBe("c-3");
});

test("sameCommit compares two refs as they are now, and throws when one is missing", async () => {
  const dir = await repo();
  await $`git branch side`.cwd(dir).quiet();
  expect(await sameCommit(dir, "HEAD", "refs/heads/side")).toBe(true);
  await $`git commit -q --allow-empty -m more`.cwd(dir).quiet();
  expect(await sameCommit(dir, "HEAD", "refs/heads/side")).toBe(false);
  await expect(sameCommit(dir, "HEAD", "refs/heads/none")).rejects.toThrow();
});

test("a branch sits on a commit only when it has all of it and no merge since, which is when a rebase onto it does nothing", async () => {
  const dir = await repo();
  await $`git checkout -qb side`.cwd(dir).quiet();
  /** What sitsOn says, once it's checked against what a real rebase then does. */
  const sits = async () => {
    const before = await headSha(dir),
      said = await sitsOn(dir, "main");
    await rebaseOnto(dir, "main", "main");
    expect((await headSha(dir)) === before).toBe(said);
    return said;
  };
  expect(await sits()).toBe(true);
  await $`echo a > a.txt && git add . && git commit -qm a`.cwd(dir).quiet();
  expect(await sits()).toBe(true);
  // A merge since: git would flatten it.
  await $`git checkout -qb other main && echo b > b.txt && git add . && git commit -qm b && git checkout -q side && git merge -q --no-edit other`
    .cwd(dir)
    .quiet();
  expect(await sits()).toBe(false);
  // main moved on.
  await $`git checkout -q main && echo c > c.txt && git add . && git commit -qm c && git checkout -q side`
    .cwd(dir)
    .quiet();
  expect(await sits()).toBe(false);
  expect(await sitsOn(dir, "none")).toBe(false);
});

test("a repo that's gone, or replaced by another's worktree, isn't taken for the one that was there", async () => {
  const dir = await repo(),
    other = await repo();
  expect(await ignoreOrbitFiles(dir)).toBe(true);
  await rm(join(dir, ".git"), { recursive: true });
  expect(await ignoreOrbitFiles(dir)).toBe(false);
  await rm(dir, { recursive: true });
  await $`git worktree add -q --detach ${dir}`.cwd(other).quiet();
  expect(await ignoreOrbitFiles(dir)).toBe(true);
  expect(await Bun.file(join(other, ".git/info/exclude")).text()).toContain(".orbit/state/");
});

test("runCheck reports success and failure with the output's tail", async () => {
  const dir = await repo();
  expect(await runCheck(dir, "echo fine")).toEqual({ ok: true, output: "fine\n" });
  const bad = await runCheck(dir, "echo nope >&2; exit 3");
  expect(bad.ok).toBe(false);
  expect(bad.output).toContain("nope");
  expect((await runCheck(dir, "yes x | head -c 9000")).output).toHaveLength(4000);
});

const alive = (pid: number) => {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
};

test("a check that runs past its time is stopped with all it started, and fails saying so", async () => {
  const dir = await repo();
  // The time runs out when the test says so, once the shell has started its child, however long that takes.
  const real = setTimeout;
  let runOut: (() => void) | undefined;
  const timers = spyOn(globalThis, "setTimeout").mockImplementation(((f: () => void, ms?: number) => {
    if (ms !== 0.05 * 60_000) return real(f, ms);
    runOut = f;
    return real(() => {}, 0);
  }) as typeof setTimeout);
  let r: Awaited<ReturnType<typeof runCheck>>;
  try {
    const run = runCheck(dir, "echo started; sleep 30 & echo $! > child; wait", undefined, 0.05);
    await pollUntil(async () =>
      (
        await Bun.file(join(dir, "child"))
          .text()
          .catch(() => "")
      ).endsWith("\n"),
    );
    runOut!();
    r = await run;
  } finally {
    timers.mockRestore();
  }
  expect(r.ok).toBe(false);
  expect(r.output).toContain("started");
  expect(r.output).toContain("Timed out after 0.05 minutes, so Orbit stopped it.");
  const child = Number(await Bun.file(join(dir, "child")).text());
  await pollUntil(() => !alive(child));
});

test("a check runs in a session of its own, and a passing one leaves nothing running", async () => {
  const dir = await repo();
  const r = await runCheck(dir, "sleep 30 & echo $! > child; ps -o pgid= -p $$; echo $$");
  expect(r.ok).toBe(true);
  const [pgid, pid] = r.output.trim().split(/\s+/);
  expect(pgid).toBe(pid);
  await Bun.sleep(50);
  expect(alive(Number(await Bun.file(join(dir, "child")).text()))).toBe(false);
});

/** Marks its start and end in a file, so a test can see which checks overlapped. */
const marked = (name: string) => `echo "+${name}" >> order; sleep 0.2; echo "-${name}" >> order`;
const order = async (dir: string) => (await Bun.file(join(dir, "order")).text()).trim().split("\n");
const mostAtOnce = (lines: string[]) =>
  lines.reduce(
    (a, l) => {
      const now = a.now + (l[0] === "+" ? 1 : -1);
      return { now, most: Math.max(a.most, now) };
    },
    { now: 0, most: 0 },
  ).most;

test("with one check slot, checks from different tasks run one after the other, in the order they asked", async () => {
  const dir = await repo();
  setCheckSlots(1);
  await Promise.all([
    runCheck(dir, marked("a"), "T1"),
    runCheck(dir, marked("b"), "T2"),
    runCheck(dir, marked("c"), "T3"),
  ]);
  expect(await order(dir)).toEqual(["+a", "-a", "+b", "-b", "+c", "-c"]);
});

test("at most as many checks as there are slots run at once", async () => {
  const dir = await repo();
  setCheckSlots(2);
  try {
    await Promise.all(["a", "b", "c", "d", "e"].map((n) => runCheck(dir, marked(n))));
    expect(mostAtOnce(await order(dir))).toBe(2);
  } finally {
    setCheckSlots(1);
  }
});

test("a slot is freed after a pass, a fail, a timeout and a check that can't start", async () => {
  const dir = await repo();
  setCheckSlots(1);
  expect((await runCheck(dir, "true")).ok).toBe(true);
  expect((await runCheck(dir, "false")).ok).toBe(false);
  expect((await runCheck(dir, "sleep 30", undefined, 0.005)).output).toContain("Timed out");
  await expect(runCheck(join(dir, "gone"), "true")).rejects.toThrow();
  expect((await runCheck(dir, "echo free")).output).toBe("free\n");
});

test("a check's time starts when it gets its slot, not while it waits", async () => {
  const dir = await repo();
  setCheckSlots(1);
  // 0.05 minutes is 3 seconds. The second check waits longer than that, then runs well within it.
  const first = runCheck(dir, "sleep 3.5");
  const second = runCheck(dir, "sleep 0.2; echo done", undefined, 0.05);
  expect((await first).ok).toBe(true);
  expect(await second).toEqual({ ok: true, output: "done\n" });
});

test("only a check that waits for a slot logs that it waits", async () => {
  const dir = await repo();
  const file = join(dir, "log.jsonl");
  setCheckSlots(1);
  initLog(dir, {}, file);
  try {
    await Promise.all([runCheck(dir, "sleep 0.1", "T1"), runCheck(dir, "true", "T2")]);
  } finally {
    stopLog();
  }
  const waits = (await Bun.file(file).text())
    .trim()
    .split("\n")
    .map((l) => JSON.parse(l))
    .filter((l) => l.src === "check" && l.event === "wait");
  expect(waits).toMatchObject([{ task: "T2", command: "true", cwd: dir }]);
});

test("a check runs at a lower priority than Orbit", async () => {
  const dir = await repo();
  const r = await runCheck(dir, "ps -o nice= -p $$");
  expect(Number(r.output)).toBe(Math.min(getPriority() + 10, platform() === "darwin" ? 20 : 19));
});

test("stopChecks kills every running check, and a waiting one never starts", async () => {
  const dir = await repo();
  setCheckSlots(2);
  try {
    const running = [runCheck(dir, "sleep 30"), runCheck(dir, "sleep 30")];
    void runCheck(dir, "touch started");
    await Bun.sleep(100);
    stopChecks();
    expect((await Promise.all(running)).map((r) => r.ok)).toEqual([false, false]);
    expect((await runCheck(dir, "true")).ok).toBe(true);
    expect(await Bun.file(join(dir, "started")).exists()).toBe(false);
  } finally {
    setCheckSlots(1);
  }
});

test("a stopped check is killed with all it started, a waiting one never starts, and none starts after", async () => {
  const dir = await repo();
  setCheckSlots(1);
  const stop = new AbortController();
  const reason = new Error("reloading");
  const running = runCheck(dir, "sleep 30 & echo $! > child; wait", undefined, undefined, stop.signal);
  const waiting = runCheck(dir, "touch waited", undefined, undefined, stop.signal);
  const results = Promise.allSettled([running, waiting]);
  while (!(await Bun.file(join(dir, "child")).exists()) || !(await Bun.file(join(dir, "child")).text()))
    await Bun.sleep(20);
  stop.abort(reason);
  expect(await results).toEqual([
    { status: "rejected", reason },
    { status: "rejected", reason },
  ]);
  await Bun.sleep(50);
  expect(alive(Number(await Bun.file(join(dir, "child")).text()))).toBe(false);
  await expect(runCheck(dir, "touch after", undefined, undefined, stop.signal)).rejects.toBe(reason);
  expect((await runCheck(dir, "echo free")).output).toBe("free\n");
  expect(await Bun.file(join(dir, "waited")).exists()).toBe(false);
  expect(await Bun.file(join(dir, "after")).exists()).toBe(false);
});

test("removeWorktree leaves one with uncommitted changes, and removes a clean one", async () => {
  const dir = await repo();
  const w = await addWorktree(dir, "T1", "A");
  await writeFile(join(w.path, "tracked.txt"), "x");
  await $`git add tracked.txt`.cwd(w.path).quiet();
  expect(await removeWorktree(dir, w.path)).toBe(false);
  await $`git reset -q`.cwd(w.path).quiet();
  await $`rm tracked.txt`.cwd(w.path).quiet();
  expect(await removeWorktree(dir, w.path)).toBe(true);
});

test("deleting a tracking ref removes that one only, and one already gone is fine", async () => {
  const dir = await repo();
  for (const b of ["orbit/t1-a", "orbit/shots"])
    await $`git update-ref ${"refs/remotes/origin/" + b} HEAD`.cwd(dir).quiet();
  expect(await deleteTrackingRef(dir, "orbit/t1-a")).toEqual({ ok: true });
  expect(await deleteTrackingRef(dir, "orbit/t1-a")).toEqual({ ok: true });
  expect((await $`git branch -r`.cwd(dir).text()).trim()).toBe("origin/orbit/shots");
});

test("a new task starts from the base branch on origin, and the local branch and checkout stay put", async () => {
  const dir = await repo();
  const local = (await headSha(dir))!;
  const remote = tempDir("orbit-remote-");
  await $`git branch -m trunk && git clone -q --bare ${dir} ${remote} && git remote add origin ${remote}`
    .cwd(dir)
    .quiet();
  // Someone else's merge: origin moves on, and this repo hasn't fetched it.
  const ahead = (
    await $`git -c user.name=t -c user.email=t@t commit-tree -p trunk -m ahead ${"trunk^{tree}"}`.cwd(remote).text()
  ).trim();
  await $`git update-ref refs/heads/trunk ${ahead}`.cwd(remote).quiet();
  // The user is on a branch of their own.
  await $`git checkout -qb mine`.cwd(dir).quiet();

  const w = await addWorktree(dir, "T1", "A");
  expect(w.base).toBe(ahead);
  expect(await headSha(w.path)).toBe(ahead);
  expect((await $`git rev-parse origin/trunk`.cwd(dir).text()).trim()).toBe(ahead);
  expect((await $`git rev-parse trunk`.cwd(dir).text()).trim()).toBe(local);
  expect(await headSha(dir)).toBe(local);
  expect((await $`git branch --show-current`.cwd(dir).text()).trim()).toBe("mine");
  expect((await $`git config --get branch.${w.branch}.merge`.cwd(dir).nothrow().quiet()).exitCode).not.toBe(0);
});

test("with no remote, or an origin that can't be reached, a task starts from local HEAD and the log says why", async () => {
  const dir = await repo();
  const file = join(dir, ".orbit/state/log.jsonl");
  initLog(dir, {}, file);
  try {
    const alone = await addWorktree(dir, "T1", "A");
    expect(alone.base).toBe((await headSha(dir))!);
    expect(alone.missed).toBeUndefined();
    await $`git remote add origin ${join(dir, "nowhere")}`.cwd(dir).quiet();
    // Set at clone time, so the default branch is still known with origin out of reach.
    await $`git symbolic-ref refs/remotes/origin/HEAD refs/remotes/origin/main`.cwd(dir).quiet();
    const cut = await addWorktree(dir, "T2", "B");
    expect(cut.base).toBe((await headSha(dir))!);
    expect(cut.missed).toEqual({ base: "main", from: "main" });
  } finally {
    stopLog();
  }
  const lines = (await Bun.file(file).text())
    .trim()
    .split("\n")
    .map((l) => JSON.parse(l));
  const fallbacks = lines.filter((l) => l.event === "base_fallback");
  expect(fallbacks.map((l) => l.why)).toEqual(["no remote", "fetch failed"]);
  expect(fallbacks[1].branch).toBe("main");
});

test("stashTracked leaves untracked files, and restoreStash finds its own entry under newer ones", async () => {
  const dir = await repo();
  expect(await stashTracked(dir, "nothing")).toEqual({ sha: undefined });
  await $`echo mine >> README.md && echo u > untracked`.cwd(dir).quiet();
  const { sha } = await stashTracked(dir, "orbit: one");
  expect(await Bun.file(join(dir, "untracked")).exists()).toBe(true);
  await $`echo theirs >> README.md && git stash push -qm theirs`.cwd(dir).quiet();
  await $`git checkout -q README.md`.cwd(dir).quiet();
  expect(await restoreStash(dir, sha!)).toEqual({});
  expect(await Bun.file(join(dir, "README.md")).text()).toBe("hi\nmine\n");
  const left = await $`git stash list`.cwd(dir).text();
  expect(left).toContain("theirs");
  expect(left).not.toContain("orbit: one");
});

test("restoreStash keeps the changes when only the staged patch no longer fits", async () => {
  const dir = await repo();
  await $`seq 1 9 > f && git add f && git commit -qm f`.cwd(dir).quiet();
  await $`sed s/^4$/mine/ f > t && mv t f && git add f`.cwd(dir).quiet();
  const { sha } = await stashTracked(dir, "orbit: near");
  await $`sed s/^6$/theirs/ f > t && mv t f && git commit -qam near`.cwd(dir).quiet();
  expect(await restoreStash(dir, sha!)).toEqual({});
  expect(await Bun.file(join(dir, "f")).text()).toBe("1\n2\n3\nmine\n5\ntheirs\n7\n8\n9\n");
  // Still staged.
  expect(await $`git status --porcelain`.cwd(dir).text()).toBe("M  f\n");
  expect(await $`git stash list`.cwd(dir).text()).toBe("");
});

test("midOperation sees a merge you haven't finished", async () => {
  const dir = await repo();
  expect(await midOperation(dir)).toBe(false);
  await $`git checkout -qb side && echo s > s && git add s && git commit -qm s && git checkout -q main && git merge -q --no-ff --no-commit side`
    .cwd(dir)
    .quiet();
  expect(await midOperation(dir)).toBe(true);
});

test("openPr pushes the branch and returns the PR url gh prints", async () => {
  const dir = await repo();
  const remote = tempDir("orbit-remote-");
  await initBare(remote);
  expect(await hasRemote(dir)).toBe(false);
  await $`git remote add origin ${remote}`.cwd(dir).quiet();
  expect(await hasRemote(dir)).toBe(true);
  const w = await addWorktree(dir, "T1", "A");
  // A stand-in gh that records its arguments and prints a PR url.
  const bin = tempDir("orbit-gh-");
  await writeFile(join(bin, "gh"), '#!/bin/sh\necho "$@" > "$0.args"\necho https://example.test/pr/1\n');
  await chmod(join(bin, "gh"), 0o755);
  process.env.PATH = bin + ":" + path;
  expect(await openPr(w.path, w.branch, "Title", "Body", "other")).toBe("https://example.test/pr/1");
  expect((await $`git branch --list ${w.branch}`.cwd(remote).text()).trim()).toContain(w.branch);
  expect(await Bun.file(join(bin, "gh.args")).text()).toContain("--base other");
  expect(await openPr(w.path, w.branch, "Title", "Body")).toBe("https://example.test/pr/1");
  expect(await Bun.file(join(bin, "gh.args")).text()).not.toContain("--base");
});

/** A stand-in gh that records each call, and refuses --draft with the given words. */
async function ghRefusing(words: string) {
  const bin = tempDir("orbit-gh-");
  await writeFile(
    join(bin, "gh"),
    `#!/bin/sh\necho "$@" >> "$0.args"\ncase "$*" in *--draft*) echo "${words}" >&2; exit 1;; esac\necho https://example.test/pr/2\n`,
  );
  await chmod(join(bin, "gh"), 0o755);
  process.env.PATH = `${bin}:${path}`;
  return async () => (await Bun.file(join(bin, "gh.args")).text()).split("\n").filter((l) => l.startsWith("pr create"));
}

async function pushable() {
  const dir = await repo();
  const remote = tempDir("orbit-remote-");
  await initBare(remote);
  await $`git remote add origin ${remote}`.cwd(dir).quiet();
  return dir;
}

test("openPr tries once more without --draft when GitHub refuses a draft, and logs both", async () => {
  const dir = await pushable();
  const calls = await ghRefusing(
    "pull request create failed: GraphQL: Draft pull requests are not supported in this repository. (createPullRequest)",
  );
  const file = join(dir, ".orbit/state/log.jsonl");
  initLog(dir, {}, file);
  try {
    expect(await openPr(dir, "main", "Title", "Body")).toBe("https://example.test/pr/2");
  } finally {
    stopLog();
  }
  const made = await calls();
  expect(made).toHaveLength(2);
  expect(made[1]).not.toContain("--draft");
  expect((await Bun.file(file).text()).split("\n").filter((l) => l.includes("gh pr create"))).toHaveLength(2);
});

test("openPr throws any other gh failure without a second try", async () => {
  const dir = await pushable();
  const calls = await ghRefusing("pull request create failed: a pull request already exists");
  await expect(openPr(dir, "main", "Title", "Body")).rejects.toThrow("already exists");
  expect(await calls()).toHaveLength(1);
});

test("the default branch comes from origin/HEAD or gh when origin can't be asked, and is never guessed", async () => {
  const dir = await repo();
  await $`git remote add origin ${join(dir, "nowhere")}`.cwd(dir).quiet();
  const bin = tempDir("orbit-gh-");
  const gh = async (script: string) => {
    await writeFile(join(bin, "gh"), `#!/bin/sh\n${script}\n`);
    await chmod(join(bin, "gh"), 0o755);
  };
  process.env.PATH = `${bin}:${path}`;
  await gh("exit 1");
  await expect(defaultBranch(dir)).rejects.toThrow("default branch");
  await gh("echo develop");
  expect(await defaultBranch(dir)).toBe("develop");
  await $`git symbolic-ref refs/remotes/origin/HEAD refs/remotes/origin/trunk`.cwd(dir).quiet();
  expect(await defaultBranch(dir)).toBe("trunk");
});

test("origin must exist and be on GitHub", async () => {
  const dir = await repo();
  expect((await originProblem(dir))?.problem).toContain("no remote named origin");
  await $`git remote add upstream https://github.com/o/r.git`.cwd(dir).quiet();
  expect((await originProblem(dir))?.fix).toContain("git remote add origin");
  await $`git remote add origin https://gitlab.com/o/r.git`.cwd(dir).quiet();
  for (const url of [
    "https://gitlab.com/o/r.git",
    "git@gitlab.com:o/r.git",
    "https://github.com.example.com/o/r",
    "/srv/github.com/r.git",
  ]) {
    await $`git remote set-url origin ${url}`.cwd(dir).quiet();
    expect((await originProblem(dir))?.problem).toContain("isn't on GitHub");
  }
  for (const url of ["https://github.com/o/r.git", "git@github.com:o/r.git", "ssh://git@github.com/o/r.git"]) {
    await $`git remote set-url origin ${url}`.cwd(dir).quiet();
    expect(await originProblem(dir)).toBeUndefined();
  }
});

test("worktreeTree counts untracked and edited files, not ignored ones or commits, and leaves the index alone", async () => {
  const dir = await repo();
  await $`echo '*.log' > .gitignore && echo kept > kept.log && git add .gitignore && git add -f kept.log && git commit -qm ignore`.cwd(
    dir,
  );
  const start = await worktreeTree(dir);
  await $`echo x > new.log`.cwd(dir);
  expect(await worktreeTree(dir)).toBe(start);
  await $`echo x > new.txt`.cwd(dir);
  const added = await worktreeTree(dir);
  expect(added).not.toBe(start);
  expect((await $`git status --porcelain`.cwd(dir).text()).trim()).toBe("?? new.txt");
  await $`git add new.txt && git commit -qm new`.cwd(dir);
  expect(await worktreeTree(dir)).toBe(added);
  // Tracked, though an ignore rule matches it.
  await $`echo changed > kept.log`.cwd(dir);
  expect(await worktreeTree(dir)).not.toBe(added);
});

test("a local origin counts only in a task temp folder, and only when it points inside that folder", async () => {
  const tmp = tempDir("/tmp/orbit-abcdef12-t");
  const elsewhere = tempDir("/tmp/not-orbit-");
  const dir = join(tmp, "t");
  await $`mkdir ${dir} && cd ${dir} && git init -q -b main && git remote add origin ${join(tmp, "t.origin.git")}`
    .cwd(tmp)
    .quiet();
  expect(await originProblem(dir)).toBeUndefined();
  await $`git remote set-url origin ${join(elsewhere, "o.git")}`.cwd(dir).quiet();
  expect((await originProblem(dir))?.problem).toContain("isn't on GitHub");
  const plain = join(elsewhere, "r");
  await $`mkdir ${plain} && cd ${plain} && git init -q -b main && git remote add origin ${join(elsewhere, "r.origin.git")}`
    .cwd(elsewhere)
    .quiet();
  expect((await originProblem(plain))?.problem).toContain("isn't on GitHub");
});

test("commitFiles commits staged and plain deletions, and leaves out files it wasn't given", async () => {
  const dir = await repo();
  await $`mkdir test && echo t > test/bench.test.ts && echo x > other.txt && echo y > gone.txt && git add . && git -c core.hooksPath=/dev/null commit -qm base`
    .cwd(dir)
    .quiet();
  // T231: moved, untracked and ignored.
  await $`mkdir bench && git mv test/bench.test.ts bench/bench.test.ts && git rm -r -q --cached bench && echo bench/ >> .gitignore`
    .cwd(dir)
    .quiet();
  await $`rm gone.txt && echo z > other.txt && git add other.txt`.cwd(dir).quiet();
  const files = (await dirtyFiles(dir)).filter((f) => f !== "gone.txt" && f !== "other.txt");
  expect(files.sort()).toEqual([".gitignore", "test/bench.test.ts"]);
  expect(await commitFiles(dir, files, "chore: untrack bench")).toBe(true);
  const changed = (await $`git show --name-status --format= HEAD`.cwd(dir).quiet().text()).trim().split("\n").sort();
  expect(changed).toEqual(["A\t.gitignore", "D\ttest/bench.test.ts"]);
  expect(await Bun.file(join(dir, "bench/bench.test.ts")).exists()).toBe(true);
  // The other staged file was unstaged, and the other deletion is still on disk only.
  expect((await $`git diff --cached --name-only`.cwd(dir).quiet().text()).trim()).toBe("");
  expect(await $`git status --porcelain`.cwd(dir).quiet().text()).toContain(" D gone.txt");
  // A plain `rm` deletion is committed when named.
  expect(await commitFiles(dir, ["gone.txt"], "chore: drop gone")).toBe(true);
  expect(await $`git show --name-status --format= HEAD`.cwd(dir).quiet().text()).toBe("D\tgone.txt\n");
});

test("commitFiles commits the deletions of an untracked, ignored folder given by name", async () => {
  const dir = await repo();
  await $`mkdir bench && echo a > bench/answers.ts && echo b > bench/run.ts && echo o > other.txt && git add . && git -c core.hooksPath=/dev/null commit -qm base`
    .cwd(dir)
    .quiet();
  await $`git rm -r -q --cached bench && echo bench/ >> .gitignore && echo z > other.txt && git add other.txt`
    .cwd(dir)
    .quiet();
  expect(await commitFiles(dir, ["bench", ".gitignore"], "chore: untrack bench")).toBe(true);
  const changed = (await $`git show --name-status --format= HEAD`.cwd(dir).quiet().text()).trim().split("\n").sort();
  expect(changed).toEqual(["A\t.gitignore", "D\tbench/answers.ts", "D\tbench/run.ts"]);
  expect(await Bun.file(join(dir, "bench/answers.ts")).exists()).toBe(true);
  expect(await Bun.file(join(dir, "bench/run.ts")).exists()).toBe(true);
  expect((await $`git diff --cached --name-only`.cwd(dir).quiet().text()).trim()).toBe("");
});

test("commitFiles counts a staged file under a listed folder as the task's, not a name prefix", async () => {
  const dir = await repo();
  await $`mkdir bench && echo a > bench/a.ts && echo n > benchmark.ts && git add . && git -c core.hooksPath=/dev/null commit -qm base`
    .cwd(dir)
    .quiet();
  await $`echo a2 > bench/a.ts && echo n2 > benchmark.ts && git add -A`.cwd(dir).quiet();
  expect(await commitFiles(dir, ["bench"], "feat: bench")).toBe(true);
  expect((await $`git show --name-status --format= HEAD`.cwd(dir).quiet().text()).trim()).toBe("M\tbench/a.ts");
  expect((await $`git diff --cached --name-only`.cwd(dir).quiet().text()).trim()).toBe("");
});

test("restoreStash puts back clean files, holds a clashing one, and the notice's command brings it back", async () => {
  const dir = await repo();
  await $`echo a > a && echo b > b && git add a b && git commit -qm ab`.cwd(dir).quiet();
  await $`echo mine >> a && echo mine >> b`.cwd(dir).quiet();
  const { sha } = await stashTracked(dir, "orbit: clash");
  await $`echo theirs >> b && git commit -qam theirs`.cwd(dir).quiet();
  const r = await restoreStash(dir, sha!);
  expect(r).toEqual({ kept: "stash@{0}", files: ["b"] });
  expect(await Bun.file(join(dir, "a")).text()).toBe("a\nmine\n");
  expect(await Bun.file(join(dir, "b")).text()).toBe("b\ntheirs\n");
  expect(await $`git status --porcelain`.cwd(dir).text()).toBe(" M a\n");
  await $`git diff stash@{0}^1 stash@{0} -- b | git apply --3way`.cwd(dir).quiet().nothrow();
  expect(await Bun.file(join(dir, "b")).text()).toContain("mine");
  expect(await Bun.file(join(dir, "a")).text()).toBe("a\nmine\n");
});

test("restoreStash keeps conflict markers in the roadmap only, and drops the stash when it was the only clash", async () => {
  const dir = await repo();
  await $`echo a > a && echo r > R.md && git add . && git commit -qm ar`.cwd(dir).quiet();
  await $`echo mine >> a && echo mine >> R.md && git add a`.cwd(dir).quiet();
  const { sha } = await stashTracked(dir, "orbit: road");
  await $`echo theirs >> R.md && git commit -qam theirs`.cwd(dir).quiet();
  expect(await restoreStash(dir, sha!, "./R.md")).toEqual({ marked: ["R.md"] });
  const road = await Bun.file(join(dir, "R.md")).text();
  expect(road).toContain("<<<<<<<");
  expect(road).toContain("mine");
  expect(road).toContain("theirs");
  expect(await Bun.file(join(dir, "a")).text()).toBe("a\nmine\n");
  // a stays staged.
  expect(await $`git status --porcelain`.cwd(dir).text()).toContain("M  a\n");
  expect(await $`git stash list`.cwd(dir).text()).toBe("");
});

test("restoreStash marks the roadmap and holds another clashing file", async () => {
  const dir = await repo();
  await $`echo a > a && echo r > R.md && git add . && git commit -qm ar`.cwd(dir).quiet();
  await $`echo mine >> a && echo mine >> R.md`.cwd(dir).quiet();
  const { sha } = await stashTracked(dir, "orbit: both");
  await $`echo theirs >> a && echo theirs >> R.md && git commit -qam theirs`.cwd(dir).quiet();
  expect(await restoreStash(dir, sha!, "R.md")).toEqual({ kept: "stash@{0}", files: ["a"], marked: ["R.md"] });
  expect(await Bun.file(join(dir, "R.md")).text()).toContain("<<<<<<<");
  expect(await Bun.file(join(dir, "a")).text()).toBe("a\ntheirs\n");
});

test("restoreStash keeps an edited file the incoming commit deleted on disk, unstaged and with its mode", async () => {
  const dir = await repo();
  await $`mkdir d && echo a > d/conf && chmod +x d/conf && echo b > b && git add . && git commit -qm ab`
    .cwd(dir)
    .quiet();
  await $`echo mine >> d/conf && echo mine >> b && git add d/conf`.cwd(dir).quiet();
  const { sha } = await stashTracked(dir, "orbit: gone");
  await $`git rm -q d/conf && git commit -qm gone`.cwd(dir).quiet();
  expect(await restoreStash(dir, sha!)).toEqual({});
  expect(await Bun.file(join(dir, "d/conf")).text()).toBe("a\nmine\n");
  expect((await stat(join(dir, "d/conf"))).mode & 0o111).not.toBe(0);
  expect(await Bun.file(join(dir, "b")).text()).toBe("b\nmine\n");
  expect(await $`git status --porcelain`.cwd(dir).text()).toBe(" M b\n?? d/\n");
  expect(await $`git stash list`.cwd(dir).text()).toBe("");
});

test("restoreStash keeps a deleted file on disk while another clashing file stays in the stash", async () => {
  const dir = await repo();
  await $`echo a > a && echo b > b && git add a b && git commit -qm ab`.cwd(dir).quiet();
  await $`echo mine >> a && echo mine >> b`.cwd(dir).quiet();
  const { sha } = await stashTracked(dir, "orbit: gone and clash");
  await $`git rm -q a && echo theirs >> b && git commit -qam theirs`.cwd(dir).quiet();
  expect(await restoreStash(dir, sha!)).toEqual({ kept: "stash@{0}", files: ["b"] });
  expect(await Bun.file(join(dir, "a")).text()).toBe("a\nmine\n");
  expect(await Bun.file(join(dir, "b")).text()).toBe("b\ntheirs\n");
  expect(await $`git status --porcelain`.cwd(dir).text()).toBe("?? a\n");
});

test("restoreStash puts edits to a renamed file under its new name when another file was deleted", async () => {
  const dir = await repo();
  await $`echo a > a && seq 1 9 > b && git add a b && git commit -qm ab`.cwd(dir).quiet();
  await $`echo mine >> a && sed s/^2$/mine/ b > t && mv t b`.cwd(dir).quiet();
  const { sha } = await stashTracked(dir, "orbit: moved");
  await $`git rm -q a && git mv b c && sed s/^8$/theirs/ c > t && mv t c && git commit -qam moved`.cwd(dir).quiet();
  expect(await restoreStash(dir, sha!)).toEqual({});
  expect(await Bun.file(join(dir, "a")).text()).toBe("a\nmine\n");
  expect(await Bun.file(join(dir, "c")).text()).toBe("1\nmine\n3\n4\n5\n6\n7\ntheirs\n9\n");
  expect(await $`git status --porcelain`.cwd(dir).text()).toBe(" M c\n?? a\n");
  expect(await $`git stash list`.cwd(dir).text()).toBe("");
});

test("restoreStash keeps the stash when a renamed file's edits clash", async () => {
  const dir = await repo();
  await $`echo a > a && seq 1 9 > b && git add a b && git commit -qm ab`.cwd(dir).quiet();
  await $`echo mine >> a && sed s/^2$/mine/ b > t && mv t b`.cwd(dir).quiet();
  const { sha } = await stashTracked(dir, "orbit: moved clash");
  await $`git rm -q a && git mv b c && sed s/^2$/theirs/ c > t && mv t c && git commit -qam moved`.cwd(dir).quiet();
  expect(await restoreStash(dir, sha!)).toEqual({ kept: "stash@{0}", files: ["b"] });
  expect(await Bun.file(join(dir, "a")).text()).toBe("a\nmine\n");
  expect(await Bun.file(join(dir, "c")).text()).toBe("1\ntheirs\n3\n4\n5\n6\n7\n8\n9\n");
  expect(await $`git show stash@{0}:b`.cwd(dir).text()).toContain("mine");
});

/** A scratch folder for a repo that only this test names. Whatever is left of it goes afterwards. */
async function scratch() {
  const dir = await repo(false);
  onTestFinished(() => removeTaskTmp(dir, "T1"));
  return { repo: dir, tmp: makeTaskTmp(dir, "T1") };
}
const renamed = (tmp: string) =>
  readdirSync(dirname(tmp))
    .filter((n) => n.startsWith(`${basename(tmp)}.old-`))
    .map((n) => join(dirname(tmp), n));

test("the event loop keeps running while a temp folder is deleted", async () => {
  const { repo, tmp } = await scratch();
  writeFileSync(join(tmp, "a"), "");
  // The delete is held until the loop has turned, so this never races it. A blocking delete never comes through here, so
  // the folder would be gone with no turn seen.
  const { rm: real } = fs,
    turns: string[][] = [];
  const held = spyOn(fs, "rm").mockImplementation(async (path, options) => {
    await new Promise<void>((turned) =>
      setImmediate(() => {
        turns.push(renamed(tmp));
        turned();
      }),
    );
    return real(path, options);
  });
  onTestFinished(() => {
    held.mockRestore();
  });
  await removeTaskTmp(repo, "T1");
  // The loop turned once during the delete, with the renamed folder still there.
  expect(turns).toEqual([[expect.stringContaining(`${basename(tmp)}.old-`)]]);
  expect(renamed(tmp)).toEqual([]);
});

test("a temp folder made while an earlier one is being deleted is left alone", async () => {
  const { repo, tmp } = await scratch();
  writeFileSync(join(tmp, "earlier"), "x");
  const removing = removeTaskTmp(repo, "T1");
  makeTaskTmp(repo, "T1");
  writeFileSync(join(tmp, "new"), "x");
  await removing;
  expect(readdirSync(tmp)).toEqual(["new"]);
  expect(renamed(tmp)).toEqual([]);
});

test("two deletes of one temp folder at once both succeed", async () => {
  const { repo, tmp } = await scratch();
  for (let i = 0; i < 500; i++) writeFileSync(join(tmp, String(i)), "");
  await Promise.all([removeTaskTmp(repo, "T1"), removeTaskTmp(repo, "T1")]);
  expect(renamed(tmp)).toEqual([]);
});

test("a temp folder delete that didn't finish is picked up by the next one", async () => {
  const { repo, tmp } = await scratch();
  renameSync(tmp, `${tmp}.old-left`);
  await removeTaskTmp(repo, "T1");
  expect(renamed(tmp)).toEqual([]);
});

test("a renamed temp folder that can't be deleted doesn't keep the others", async () => {
  const { repo, tmp } = await scratch();
  const stuck = `${tmp}.old-stuck`;
  // Folders are listed in no set order, so there are enough others for some to come after the stuck one.
  for (let i = 0; i < 20; i++) mkdirSync(`${tmp}.old-${i}`);
  mkdirSync(stuck);
  writeFileSync(join(stuck, "kept"), "x");
  chmodSync(stuck, 0o500);
  try {
    const e = await removeTaskTmp(repo, "T1").then(
      () => undefined,
      (e) => e,
    );
    expect(e).toBeInstanceOf(Error);
    expect(renamed(tmp)).toEqual([stuck]);
  } finally {
    chmodSync(stuck, 0o700);
  }
  await removeTaskTmp(repo, "T1");
  expect(renamed(tmp)).toEqual([]);
});
