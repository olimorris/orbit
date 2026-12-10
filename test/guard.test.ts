import { expect, test } from "bun:test";
import { calls, forbiddenCommand } from "../src/guard/commands.ts";
import { guardSettings, preToolUse } from "../src/guard/owned.ts";
import { decidePermission } from "../src/acp/session.ts";

const agent = (c: string) => forbiddenCommand(c, "agent", "/repo/wt");
const boss = (c: string) => forbiddenCommand(c, "orchestrator", "/repo");

test("no session merges, pushes, pulls, commits or approves, however the command is written", () => {
  for (const c of [
    "git push", "git push origin main", "git -C /repo push", "git pull --ff-only", "git commit -m x", "git merge main", "git rebase main",
    "gh pr merge 3 --squash", "gh pr merge", "gh pr review 3 --approve", "gh pr ready 3", "gh pr create --fill",
    "cd x && git push", "echo hi; gh pr merge 1", "true || git pull", "git add . && git commit -m x",
    "sudo git push", "FOO=1 git push", "env GIT_X=1 git push", "bash -c 'git push'", "sh -c \"gh pr merge 2\"", "echo $(git pull)", 'echo "$(gh pr merge 1)"', "xargs git push",
    "gh api -X PUT repos/o/r/pulls/3/merge", "gh api repos/o/r/pulls/3/merge", "gh api repos/o/r/pulls/3/reviews -f event=APPROVE", "gh api --method POST repos/o/r/issues -f title=x",
  ]) expect(agent(c), c).toBeTruthy();
});

test("text that only mentions these commands still runs", () => {
  for (const c of [
    "git status", "git log --oneline", "git diff main...HEAD", "git add -A", "gh pr view 3", "gh pr checks 3", "gh api repos/o/r/pulls/3",
    "git log --grep='git push'", 'echo "run gh pr merge later"', "echo 'git pull' > notes.txt", "grep -rn 'git commit' src", "bun test", "ls -la && cat README.md",
  ]) expect(agent(c), c).toBeUndefined();
});

test("a worker stays in its own worktree", () => {
  expect(agent("git -C /somewhere/else status")).toContain("own worktree");
  expect(agent("git --git-dir=/x/.git log")).toContain("own worktree");
  expect(agent("git switch main")).toContain("blocked");
  expect(agent("rm -rf /repo/src")).toContain("outside your worktree");
  expect(agent("rm -rf ../other")).toContain("outside your worktree");
  expect(agent("echo x > /repo/README.md")).toContain("outside your worktree");
  expect(agent("cp a.ts ~/a.ts")).toContain("outside your worktree");
  expect(agent("mv a.ts src/b.ts")).toBeUndefined();
  expect(agent("echo x > src/a.ts")).toBeUndefined();
  expect(agent("echo x > /tmp/scratch.txt")).toBeUndefined();
  expect(agent("bun test 2>&1 > /dev/null")).toBeUndefined();
});

test("the orchestrator reads the repo and changes nothing", () => {
  for (const c of ["git status", "git log -5", "git diff", "git branch", "git branch -a", "git worktree list", "gh pr view 3", "gh pr list", "gh pr diff 3", "gh api repos/o/r/pulls", "ls", "cat ROADMAP.md", "bun test", "mkdir -p /tmp/x"])
    expect(boss(c), c).toBeUndefined();
  for (const c of ["git add .", "git checkout main", "git reset --hard", "git stash", "git branch -D x", "git branch new", "git worktree add ../x", "git push", "git pull", "gh pr merge 3", "gh pr comment 3", "gh issue create", "gh repo delete x", "rm ROADMAP.md", "echo x > ROADMAP.md", "sed -i s/a/b/ ROADMAP.md", "touch a", "mv a b"])
    expect(boss(c), c).toBeTruthy();
});

test("the scan reads quotes, separators and substitutions", () => {
  expect(calls("a b; c 'd e' && f \"g h\" | i")).toEqual([["a", "b"], ["c", "d e"], ["f", "g h"], ["i"]]);
  expect(calls("echo x > out.txt")).toEqual([["echo", "x", ">", "out.txt"]]);
  expect(calls("echo $(git push)").some((c) => c[0] === "git")).toBe(true);
  expect(calls("echo '$(git push)'").some((c) => c[0] === "git")).toBe(false);
});

test("the hook denies a Bash command with the reason, and still guards edits", () => {
  const out = JSON.parse(preToolUse({ cwd: "/repo/wt", tool_name: "Bash", tool_input: { command: "gh pr merge 3" } }, ["src"]));
  expect(out.hookSpecificOutput.permissionDecision).toBe("deny");
  expect(out.hookSpecificOutput.permissionDecisionReason).toContain("Ratchet's own code");
  expect(preToolUse({ cwd: "/repo/wt", tool_name: "Bash", tool_input: { command: "bun test" } }, ["src"])).toBe("");
  expect(preToolUse({ cwd: "/repo/wt", tool_name: "Edit", tool_input: { file_path: "docs/a.md" } }, ["src"])).toContain("deny");
});

test("the orchestrator may write ROADMAP.md and no other file", () => {
  const edit = (file: string) => preToolUse({ cwd: "/repo", tool_name: "Write", tool_input: { file_path: file } }, ["ROADMAP.md"], "orchestrator");
  expect(edit("ROADMAP.md")).toBe("");
  expect(edit("src/a.ts")).toContain("deny");
  expect(preToolUse({ cwd: "/repo", tool_name: "Bash", tool_input: { command: "git commit -am x" } }, ["ROADMAP.md"], "orchestrator")).toContain("deny");
});

test("guardSettings runs the hook with the runtime Ratchet runs on", () => {
  expect(guardSettings(["src"]).hooks.PreToolUse[0]!.hooks[0]!.command.startsWith(JSON.stringify(process.execPath) + " ")).toBe(true);
});

test("guardSettings hooks Bash too, and passes the orchestrator role", () => {
  const hook = (s: ReturnType<typeof guardSettings>) => s.hooks.PreToolUse[0]!;
  expect(hook(guardSettings(["src"])).matcher).toContain("Bash");
  expect(hook(guardSettings(["src"])).hooks[0]!.command).not.toContain("--role");
  expect(hook(guardSettings(["ROADMAP.md"], "orchestrator")).hooks[0]!.command).toContain("--role orchestrator");
});

test("a permission request to run a forbidden command is denied, whatever the session may do", () => {
  const options = [{ kind: "allow_once", optionId: "yes" }, { kind: "reject_once", optionId: "no" }];
  const ask = (command: string) => decidePermission({ subject: { type: "tool_call", toolCall: { kind: "execute", rawInput: { command } } }, options }, false, { role: "agent", cwd: "/repo/wt" });
  expect(ask("git push")).toEqual({ outcome: { outcome: "selected", optionId: "no" } });
  expect(ask("bun test")).toEqual({ outcome: { outcome: "selected", optionId: "yes" } });
});

test("an edit outside the owned paths is allowed when it matches owned.autoWiden, and denied when it doesn't", () => {
  const owned = ["src", "test/**"];
  const edit = (file_path: string) => preToolUse({ cwd: "/repo/wt", tool_name: "Edit", tool_input: { file_path } }, owned);
  expect(edit("/repo/wt/test/a.test.ts")).toBe("");
  expect(JSON.parse(edit("/repo/wt/docs/a.md")).hookSpecificOutput.permissionDecision).toBe("deny");
});
