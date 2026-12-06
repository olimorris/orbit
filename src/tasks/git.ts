import { $ } from "bun";
import { join } from "node:path";
import { log } from "../log.ts";
import { parseNumstat, type Change } from "../merge/gate.ts";

/** Awaits a git or gh command and logs it with its exit code. A command that throws is logged, then still throws. */
async function logged<T extends { exitCode: number; stderr?: unknown }>(cwd: string, cmd: string, p: PromiseLike<T>): Promise<T> {
  try {
    const r = await p;
    log("git", "cmd", { cmd, cwd, exit: r.exitCode });
    return r;
  } catch (e) {
    const stderr = String((e as { stderr?: unknown }).stderr ?? e);
    log("git", "cmd", { cmd, cwd, exit: (e as { exitCode?: number }).exitCode ?? -1, error: stderr.slice(-500) });
    throw new Error(`${cmd.split(" ").slice(0, 3).join(" ")} failed: ${reason(stderr)}`, { cause: e });
  }
}

/** The line of git or gh output that says what went wrong, without the hints. */
export function reason(output: string): string {
  const lines = output.split("\n").map((l) => l.trim()).filter((l) => l && !l.startsWith("hint:"));
  return lines.find((l) => l.startsWith("! ") || /^(error|fatal):/.test(l)) ?? lines.at(-1) ?? "no output";
}

export async function headSha(repo: string): Promise<string | undefined> {
  const r = await logged(repo, "git rev-parse HEAD", $`git rev-parse HEAD`.cwd(repo).quiet().nothrow());
  return r.exitCode === 0 ? r.text().trim() : undefined;
}

export function slug(s: string) {
  return s.toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-|-$/g, "").slice(0, 40);
}

/** Keeps .ratchet/state/ out of git without changing a committed file. */
async function ignoreState(repo: string) {
  const exclude = (await $`git rev-parse --git-path info/exclude`.cwd(repo).quiet().text()).trim();
  const path = exclude.startsWith("/") ? exclude : join(repo, exclude);
  const f = Bun.file(path);
  const text = (await f.exists()) ? await f.text() : "";
  if (!text.split("\n").includes(".ratchet/state/")) await Bun.write(path, text + (text && !text.endsWith("\n") ? "\n" : "") + ".ratchet/state/\n");
}

/** True when git has a branch of that name here or on origin. */
async function branchTaken(repo: string, name: string): Promise<boolean> {
  for (const ref of [`refs/heads/${name}`, `refs/remotes/origin/${name}`]) {
    if ((await $`git rev-parse --verify --quiet ${ref}`.cwd(repo).quiet().nothrow()).exitCode === 0) return true;
  }
  if (!(await hasRemote(repo))) return false;
  const r = await logged(repo, `git ls-remote --heads origin ${name}`, $`git ls-remote --heads origin ${name}`.cwd(repo).quiet().nothrow());
  return r.exitCode === 0 && r.stdout.toString().trim() !== "";
}

/**
 * The branch name, or the first free one with -2, -3 and so on. Task IDs start again at T1 in a fresh state folder,
 * so an old run's branch can still be on GitHub with other commits, and pushing to it is rejected.
 */
export async function freeBranch(repo: string, name: string): Promise<string> {
  for (let n = 1; ; n++) {
    const candidate = n === 1 ? name : `${name}-${n}`;
    if (!(await branchTaken(repo, candidate))) return candidate;
  }
}

/**
 * Creates the task's worktree and branch. It starts from the repo's HEAD, or from the branches of the tasks it
 * builds on: the first one, with the rest merged in. base is where the task's own work starts.
 */
export async function addWorktree(repo: string, id: string, title: string, from: string[] = []) {
  if (!(await headSha(repo))) throw new Error("The repo has no commits yet. Commit once, then try again.");
  await ignoreState(repo);
  const branch = await freeBranch(repo, `ratchet/${id.toLowerCase()}-${slug(title)}`);
  const path = join(repo, ".ratchet/state/worktrees", id);
  const start = from[0] ?? (await headSha(repo))!;
  await logged(repo, `git worktree add -b ${branch} ${path} ${start}`, $`git worktree add -b ${branch} ${path} ${start}`.cwd(repo).quiet());
  for (const other of from.slice(1)) {
    const m = await logged(path, `git merge --no-edit ${other}`, $`git merge --no-edit ${other}`.cwd(path).quiet().nothrow());
    if (m.exitCode !== 0) {
      await $`git merge --abort`.cwd(path).quiet().nothrow();
      throw new Error(`The branches this task builds on conflict: ${from[0]} and ${other}. Resolve that, then retry.`);
    }
  }
  return { branch, path, base: (await headSha(path))! };
}

/** Every file the branch changed since base, committed or not. */
export async function changedFiles(worktree: string, base: string): Promise<string[]> {
  const committed = (await $`git diff --name-only ${base}...HEAD`.cwd(worktree).quiet().text()).split("\n");
  const dirty = (await $`git status --porcelain`.cwd(worktree).quiet().text()).split("\n").map((l) => l.slice(3));
  return [...new Set([...committed, ...dirty].map((f) => f.trim()).filter(Boolean))];
}

/** Every file with changes not yet committed, untracked ones too. A rename lists both paths. */
export async function dirtyFiles(worktree: string): Promise<string[]> {
  const out = (await $`git status --porcelain -z -uall`.cwd(worktree).quiet().text()).split("\0");
  const files: string[] = [];
  for (let i = 0; i < out.length; i++) {
    const entry = out[i]!;
    if (entry.length < 4) continue;
    files.push(entry.slice(3));
    // A rename or copy is followed by the path it came from.
    if (/[RC]/.test(entry.slice(0, 2)) && out[i + 1]) files.push(out[++i]!);
  }
  return files;
}

/**
 * Puts exactly these paths back as the last commit left them: tracked files are restored, files the commit doesn't
 * have are unstaged and deleted. Nothing else in the worktree is touched.
 */
export async function revertPaths(worktree: string, files: string[]): Promise<void> {
  if (!files.length) return;
  const inHead = new Set((await $`git ls-tree -r --name-only -z HEAD -- ${files}`.cwd(worktree).quiet().nothrow().text()).split("\0").filter(Boolean));
  const restore = files.filter((f) => inHead.has(f));
  const remove = files.filter((f) => !inHead.has(f));
  if (restore.length) await logged(worktree, "git checkout HEAD --", $`git checkout HEAD -- ${restore}`.cwd(worktree).quiet().nothrow());
  if (remove.length) {
    await $`git reset -q -- ${remove}`.cwd(worktree).quiet().nothrow();
    await logged(worktree, "git clean", $`git clean -fdq -- ${remove}`.cwd(worktree).quiet().nothrow());
  }
}

/** Where the branch is on origin: its commit, "" when it isn't there, or undefined when there's no remote or git can't reach it. */
export async function remoteHead(worktree: string, branch: string): Promise<string | undefined> {
  if (!(await hasRemote(worktree))) return undefined;
  const r = await logged(worktree, `git ls-remote --heads origin ${branch}`, $`git ls-remote --heads origin ${branch}`.cwd(worktree).quiet().nothrow());
  return r.exitCode === 0 ? r.stdout.toString().trim().split(/\s+/)[0] ?? "" : undefined;
}

/** Stages the given files and commits them. Returns whether a commit was made. */
export async function commitFiles(worktree: string, files: string[], message: string): Promise<boolean> {
  if (!files.length) return false;
  await logged(worktree, "git add", $`git add -- ${files}`.cwd(worktree).quiet());
  const staged = (await $`git diff --cached --name-only`.cwd(worktree).quiet().text()).trim();
  if (!staged) return false;
  await logged(worktree, `git commit -m ${message}`, $`git commit -q -m ${message}`.cwd(worktree).quiet());
  return true;
}

const KINDS = /^(feat|fix|chore|docs|refactor|test|perf|build|ci|style)(\([^)]*\))?!?:/i;
/** A conventional commit message from a task title: "Add truncate(s, n)" becomes "feat: add truncate(s, n)". */
export function commitMessage(title: string): string {
  const t = title.trim();
  if (KINDS.test(t)) return t;
  const kind = /^(fix|repair|resolve|correct|patch)\b/i.test(t) ? "fix"
    : /^(refactor|rename|move|extract|clean|simplify|restructure)\b/i.test(t) ? "refactor"
    : /^(test|cover)\b/i.test(t) ? "test"
    : /^(doc|document|readme)/i.test(t) ? "docs"
    : "feat";
  return `${kind}: ${t.charAt(0).toLowerCase()}${t.slice(1)}`;
}

export async function diff(worktree: string, base: string): Promise<string> {
  return $`git diff ${base}...HEAD`.cwd(worktree).quiet().text();
}

export async function runCheck(cwd: string, command: string, task?: string): Promise<{ ok: boolean; output: string }> {
  const r = await $`sh -c ${command}`.cwd(cwd).quiet().nothrow();
  const output = (r.stdout.toString() + r.stderr.toString()).slice(-4000);
  log("check", "run", { command, cwd, exit: r.exitCode, tail: output.trim().split("\n").slice(-10).join("\n") }, task);
  return { ok: r.exitCode === 0, output };
}

/**
 * Removes a finished task's worktree. The branch stays, since it holds the work.
 * Without --force, so a worktree with uncommitted changes is left alone rather than lost.
 */
export async function removeWorktree(repo: string, path: string): Promise<boolean> {
  const r = await logged(repo, `git worktree remove ${path}`, $`git worktree remove ${path}`.cwd(repo).quiet().nothrow());
  return r.exitCode === 0;
}

export async function hasRemote(cwd: string) {
  return (await $`git remote`.cwd(cwd).quiet().text()).trim() !== "";
}

/** Every file the branch changes against its base, with lines added plus removed. Undefined when git can't say. */
export async function prChanges(repo: string, base: string, branch: string): Promise<Change[] | undefined> {
  const r = await logged(repo, `git diff --numstat ${base}...${branch}`, $`git diff -z --numstat --no-renames --no-ext-diff --no-textconv ${base}...${branch}`.cwd(repo).quiet().nothrow());
  return r.exitCode === 0 ? parseNumstat(r.stdout.toString()) : undefined;
}

/** Pushes the branch and opens a draft PR with gh. Ratchet's code merges it once the gate allows. */
export async function openPr(worktree: string, branch: string, title: string, body: string, baseBranch?: string): Promise<string> {
  await logged(worktree, `git push -u origin ${branch}`, $`git push -u origin ${branch}`.cwd(worktree).quiet());
  const base = baseBranch ? ["--base", baseBranch] : [];
  // Squash-merge makes the PR title the commit subject, so it is the conventional message.
  const prTitle = commitMessage(title);
  const r = await logged(worktree, `gh pr create --draft --head ${branch} ${base.join(" ")} --title ${prTitle}`, $`gh pr create --draft --head ${branch} ${base} --title ${prTitle} --body ${body}`.cwd(worktree).quiet());
  return r.text().trim();
}
