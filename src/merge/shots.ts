// A task's screenshots in its PR: pushed to the orbit/shots branch on origin, linked from the PR body.
import { $ } from "bun";
import { basename } from "node:path";
import { log, logError } from "../log.ts";
import { shotLabel, type Shot } from "../tasks/results/shots.ts";

/** The branch the screenshots live on. No task branch or main ever holds an image. */
export const SHOTS_BRANCH = "orbit/shots";

/** "owner/repo" from a GitHub remote URL, or undefined for any other remote. */
export function githubSlug(url: string): string | undefined {
  return /^(?:(?:https?|ssh|git):\/\/(?:[^/@]+@)?(?:ssh\.|www\.)?github\.com(?::\d+)?\/|(?:[^/@:]+@)?github\.com:)([^/]+\/[^/]+?)(?:\.git)?\/?$/i.exec(
    url.trim(),
  )?.[1];
}

async function git(cwd: string, args: string[], env: Record<string, string> = {}, input?: string) {
  const r = await $`git ${args} < ${Buffer.from(input ?? "")}`
    .cwd(cwd)
    .env({ ...process.env, ...env })
    .quiet()
    .nothrow();
  log("git", "cmd", { cmd: "git " + args.slice(0, 2).join(" "), cwd, exit: r.exitCode });
  return r;
}

const out = (r: { stdout: Buffer }) => r.stdout.toString().trim();

/**
 * Commits the task's PNGs under <task id>/ on orbit/shots and pushes it, with git plumbing: the worktree, the task
 * branch and main are untouched. Returns the new commit's sha, or why it failed.
 */
export async function pushShots(
  cwd: string,
  taskId: string,
  shots: Shot[],
): Promise<{ sha: string } | { error: string }> {
  const who: Record<string, string> =
    (await git(cwd, ["config", "user.email"])).exitCode === 0
      ? {}
      : {
          GIT_AUTHOR_NAME: "Orbit",
          GIT_AUTHOR_EMAIL: "orbit@localhost",
          GIT_COMMITTER_NAME: "Orbit",
          GIT_COMMITTER_EMAIL: "orbit@localhost",
        };
  for (let attempt = 0; attempt < 2; attempt++) {
    // The branch as origin has it, or nothing yet. FETCH_HEAD holds it, so no ref in the repo changes.
    const fetched = await git(cwd, ["fetch", "-q", "origin", `refs/heads/${SHOTS_BRANCH}`]);
    const parent = fetched.exitCode === 0 ? out(await git(cwd, ["rev-parse", "FETCH_HEAD"])) : undefined;
    const files: string[] = [];
    for (const s of shots) {
      const h = await git(cwd, ["hash-object", "-w", s.path]);
      if (h.exitCode !== 0) return { error: `couldn't read ${s.path}: ${h.stderr.toString().trim()}` };
      files.push(`100644 blob ${out(h)}\t${basename(s.path)}`);
    }
    const sub = await git(cwd, ["mktree"], {}, files.join("\n") + "\n");
    if (sub.exitCode !== 0) return { error: "mktree failed: " + sub.stderr.toString().trim() };
    // The other tasks' shots stay: the root keeps every entry but this task's folder.
    const rest = parent
      ? out(await git(cwd, ["ls-tree", parent]))
          .split("\n")
          .filter((l) => l && l.split("\t")[1] !== taskId)
      : [];
    const root = await git(cwd, ["mktree"], {}, [...rest, `040000 tree ${out(sub)}\t${taskId}`].join("\n") + "\n");
    if (root.exitCode !== 0) return { error: "mktree failed: " + root.stderr.toString().trim() };
    // The same shots as before need no new commit.
    if (parent && out(await git(cwd, ["rev-parse", parent + "^{tree}"])) === out(root)) return { sha: parent };
    const made = await git(
      cwd,
      ["commit-tree", out(root), ...(parent ? ["-p", parent] : []), "-m", `Screenshots for ${taskId}`],
      who,
    );
    if (made.exitCode !== 0) return { error: "commit-tree failed: " + made.stderr.toString().trim() };
    const sha = out(made);
    // No force: if someone pushed since the fetch, git refuses and the next round starts from their commit.
    const sent = await git(cwd, ["push", "-q", "origin", `${sha}:refs/heads/${SHOTS_BRANCH}`]);
    if (sent.exitCode === 0) return { sha };
    if (attempt) return { error: `couldn't push ${SHOTS_BRANCH}: ${sent.stderr.toString().trim()}` };
  }
  return { error: `couldn't push ${SHOTS_BRANCH}` };
}

/** A shot's name as image alt text: a newline is a space, and a backslash or `]` is escaped so it can't end the alt early. */
const altText = (label: string) => label.replace(/\s*[\r\n]+\s*/g, " ").replace(/[\\\]]/g, "\\$&");

/** `body` with its `## Screenshots` section replaced by `section`, or with it added at the end when there's none. The rest of the body is as it was. */
export function withShotsSection(body: string, section: string): string {
  const found = /(^|\n)## Screenshots[ \t]*(\n[\s\S]*?)?(?=\n## |$)/.exec(body);
  if (!found) return body.trimEnd() ? body.trimEnd() + "\n\n" + section : section;
  const start = found.index + found[1]!.length;
  // The blank lines that closed the old section stay, so the next heading keeps its gap.
  const gap = /\s*$/.exec(found[0])![0];
  return body.slice(0, start) + section + gap + body.slice(found.index + found[0].length);
}

/**
 * The PR body's Screenshots section, or "" with no shots. With a GitHub repo and a successful push each shot is an image,
 * linked by commit so it shows on a private repo. Otherwise the names are listed. A failed push is logged and never throws.
 */
export async function shotsSection(
  cwd: string,
  taskId: string,
  shots: Shot[],
  slug: string | undefined,
): Promise<string> {
  if (!shots.length) return "";
  const names = "## Screenshots\n\n" + shots.map((s) => "- " + shotLabel(s).replace(/\s*[\r\n]+\s*/g, " ")).join("\n");
  if (!slug) return names;
  try {
    const pushed = await pushShots(cwd, taskId, shots);
    if ("error" in pushed) {
      logError("git", "shots_push", new Error(pushed.error), taskId);
      return names;
    }
    return (
      "## Screenshots\n\n" +
      shots
        .map(
          (s) =>
            `![${altText(shotLabel(s))}](https://github.com/${slug}/blob/${pushed.sha}/${taskId}/${encodeURIComponent(basename(s.path))}?raw=true)`,
        )
        .join("\n\n")
    );
  } catch (e) {
    logError("git", "shots_push", e, taskId);
    return names;
  }
}
