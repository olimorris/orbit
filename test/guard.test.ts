import { afterAll, expect, onTestFinished, spyOn, test } from "bun:test";
import { existsSync, mkdirSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { callsOrbit, decideTool, hookCommand, hookFolder } from "../src/agents/antigravity.ts";
import { calls, forbiddenCommand } from "../src/guard/commands.ts";
import { guardSettings, preToolUse } from "../src/guard/owned.ts";
import { testGlobs } from "../src/config/autonomy.ts";
import { decidePermission } from "../src/acp/session.ts";
import { tempDir } from "./temp.ts";

const agent = (c: string) => forbiddenCommand(c, "agent", "/repo/wt");
const boss = (c: string) => forbiddenCommand(c, "orchestrator", "/repo");

test("no session merges, pushes, pulls, commits or approves, however the command is written", () => {
  for (const c of [
    "git push",
    "git push origin main",
    "git -C /repo push",
    "git pull --ff-only",
    "git commit -m x",
    "git merge main",
    "git rebase main",
    "gh pr merge 3 --squash",
    "gh pr merge",
    "gh pr review 3 --approve",
    "gh pr ready 3",
    "gh pr create --fill",
    "cd x && git push",
    "echo hi; gh pr merge 1",
    "true || git pull",
    "git add . && git commit -m x",
    "sudo git push",
    "FOO=1 git push",
    "env GIT_X=1 git push",
    "bash -c 'git push'",
    'sh -c "gh pr merge 2"',
    "echo $(git pull)",
    'echo "$(gh pr merge 1)"',
    "xargs git push",
    "gh api -X PUT repos/o/r/pulls/3/merge",
    "gh api repos/o/r/pulls/3/merge",
    "gh api repos/o/r/pulls/3/reviews -f event=APPROVE",
    "gh api --method POST repos/o/r/issues -f title=x",
  ])
    expect(agent(c), c).toBeTruthy();
});

test("text that only mentions these commands still runs", () => {
  for (const c of [
    "git status",
    "git log --oneline",
    "git diff main...HEAD",
    "git add -A",
    "gh pr view 3",
    "gh pr checks 3",
    "gh api repos/o/r/pulls/3",
    "git log --grep='git push'",
    'echo "run gh pr merge later"',
    "echo 'git pull' > notes.txt",
    "grep -rn 'git commit' src",
    "bun test",
    "ls -la && cat README.md",
  ])
    expect(agent(c), c).toBeUndefined();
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
  for (const c of [
    "git status",
    "git log -5",
    "git diff",
    "git branch",
    "git branch -a",
    "git worktree list",
    "gh pr view 3",
    "gh pr list",
    "gh pr diff 3",
    "gh api repos/o/r/pulls",
    "ls",
    "cat ROADMAP.md",
    "bun test",
    "mkdir -p /tmp/x",
  ])
    expect(boss(c), c).toBeUndefined();
  for (const c of [
    "git add .",
    "git checkout main",
    "git reset --hard",
    "git stash",
    "git branch -D x",
    "git branch new",
    "git worktree add ../x",
    "git push",
    "git pull",
    "gh pr merge 3",
    "gh pr comment 3",
    "gh issue create",
    "gh repo delete x",
    "rm ROADMAP.md",
    "echo x > ROADMAP.md",
    "sed -i s/a/b/ ROADMAP.md",
    "touch a",
    "mv a b",
  ])
    expect(boss(c), c).toBeTruthy();
});

test("the orchestrator looks up releases, workflows, remotes, ignored paths and commits that aren't upstream", () => {
  for (const c of [
    "gh release list",
    "gh release view v1",
    "gh workflow list",
    "git check-ignore -v x",
    "git cherry -v main",
    "git remote -v",
    "git remote get-url origin",
    "git remote get-url --push --all origin",
  ])
    expect(boss(c), c).toBeUndefined();
  for (const c of [
    "gh release create v1",
    "gh release delete v1",
    "gh release edit v1",
    "gh release upload v1 a.zip",
    "gh release download v1",
    "gh workflow run ci.yml",
    "gh workflow disable ci.yml",
    "gh run rerun 1",
    "gh run cancel 1",
    "git remote add fork url",
    "git remote set-url origin url",
    "git remote remove origin",
    "git remote get-url --other origin",
  ])
    expect(boss(c), c).toContain("blocked for the orchestrator");
});

test("the orchestrator can't run inline interpreter code, a worker can", () => {
  const t122 = "python3 - <<'EOF'\nfrom pathlib import Path\nPath('src/a.ts').write_text('x')\nEOF";
  expect(boss(t122)).toContain("Hand the change to a task");
  for (const c of [
    "python3 <<EOF\nprint(1)\nEOF",
    "python3 -c \"open('a','w')\"",
    'node -e "1"',
    'perl -e "1"',
    'perl -pe "s/a/b/" a',
    'ruby -e "1"',
    'php -r "1;"',
    "python3.12 -c 1",
    "echo 'print(1)' | python3",
    "python3 < x.py",
    'bash -c "python3 -c 1"',
    "sudo env X=1 python3 - <<EOF\nEOF",
    "node --eval 1",
    "python3 -v <<EOF\nEOF",
    "echo 1 | python3 -v",
    "python3 -W ignore <<EOF\nEOF",
    "python3 -X utf8 <<EOF\nEOF",
    "python3 /dev/stdin <<EOF\nEOF",
  ])
    expect(boss(c), c).toContain("inline interpreter");
  for (const c of [
    "python3 --version",
    "node --version",
    "ruby -v",
    "python3 tool.py",
    "python3 -m json.tool a.json",
    "node script.js < in.txt",
  ])
    expect(boss(c), c).toBeUndefined();
  expect(forbiddenCommand(t122, "agent", "/repo")).toBeUndefined();
  expect(forbiddenCommand('python3 -c "1"', "agent", "/repo")).toBeUndefined();
});

test("the scan reads quotes, separators and substitutions", () => {
  expect(calls("a b; c 'd e' && f \"g h\" | i")).toEqual([["a", "b"], ["c", "d e"], ["f", "g h"], ["i"]]);
  expect(calls("echo x > out.txt")).toEqual([["echo", "x", ">", "out.txt"]]);
  expect(calls("echo $(git push)").some((c) => c[0] === "git")).toBe(true);
  expect(calls("echo '$(git push)'").some((c) => c[0] === "git")).toBe(false);
});

test("the hook denies a Bash command with the reason, and still guards edits", () => {
  const out = JSON.parse(
    preToolUse({ cwd: "/repo/wt", tool_name: "Bash", tool_input: { command: "gh pr merge 3" } }, ["src"]),
  );
  expect(out.hookSpecificOutput.permissionDecision).toBe("deny");
  expect(out.hookSpecificOutput.permissionDecisionReason).toContain("Orbit's own code");
  expect(preToolUse({ cwd: "/repo/wt", tool_name: "Bash", tool_input: { command: "bun test" } }, ["src"])).toBe("");
  expect(preToolUse({ cwd: "/repo/wt", tool_name: "Edit", tool_input: { file_path: "docs/a.md" } }, ["src"])).toContain(
    "deny",
  );
});

test("the orchestrator may write ROADMAP.md and no other file", () => {
  const edit = (file: string) =>
    preToolUse({ cwd: "/repo", tool_name: "Write", tool_input: { file_path: file } }, ["ROADMAP.md"], "orchestrator");
  expect(edit("ROADMAP.md")).toBe("");
  expect(edit("src/a.ts")).toContain("deny");
  expect(
    preToolUse(
      { cwd: "/repo", tool_name: "Bash", tool_input: { command: "git commit -am x" } },
      ["ROADMAP.md"],
      "orchestrator",
    ),
  ).toContain("deny");
});

test("guardSettings runs the hook with the runtime Orbit runs on", () => {
  expect(
    guardSettings(["src"]).hooks.PreToolUse[0]!.hooks[0]!.command.startsWith(JSON.stringify(process.execPath) + " "),
  ).toBe(true);
});

test("guardSettings hooks Bash too, and passes the orchestrator role", () => {
  const hook = (s: ReturnType<typeof guardSettings>) => s.hooks.PreToolUse[0]!;
  expect(hook(guardSettings(["src"])).matcher).toContain("Bash");
  expect(hook(guardSettings(["src"])).hooks[0]!.command).not.toContain("--role");
  expect(hook(guardSettings(["ROADMAP.md"], "orchestrator")).hooks[0]!.command).toContain("--role orchestrator");
});

test("a permission request to run a forbidden command is denied, whatever the session may do", () => {
  const options = [
    { kind: "allow_once", optionId: "yes" },
    { kind: "reject_once", optionId: "no" },
  ];
  const ask = (command: string) =>
    decidePermission(
      { subject: { type: "tool_call", toolCall: { kind: "execute", rawInput: { command } } }, options },
      false,
      { role: "agent", cwd: "/repo/wt" },
    );
  expect(ask("git push")).toEqual({ outcome: { outcome: "selected", optionId: "no" } });
  expect(ask("bun test")).toEqual({ outcome: { outcome: "selected", optionId: "yes" } });
});

test("an edit outside the owned paths is allowed when it matches owned.alsoEditable, and denied when it doesn't", () => {
  const owned = ["src", "test/**"];
  const edit = (file_path: string) =>
    preToolUse({ cwd: "/repo/wt", tool_name: "Edit", tool_input: { file_path } }, owned);
  expect(edit("/repo/wt/test/a.test.ts")).toBe("");
  expect(JSON.parse(edit("/repo/wt/docs/a.md")).hookSpecificOutput.permissionDecision).toBe("deny");
});

test("the default test globs reach the hook intact and let a worker edit a test file, and nothing else", async () => {
  const owned = ["src/a.ts", ...testGlobs, "README.md"];
  const command = guardSettings(owned).hooks.PreToolUse[0]!.hooks[0]!.command;
  // Run the hook as Claude does: the command, with the edit on stdin.
  const run = async (file_path: string) => {
    const p = Bun.spawn(["sh", "-c", command], { stdin: "pipe", stdout: "pipe", stderr: "pipe" });
    p.stdin.write(JSON.stringify({ cwd: "/repo/wt", tool_name: "Edit", tool_input: { file_path } }));
    p.stdin.end();
    return new Response(p.stdout).text();
  };
  for (const f of [
    "test/a.ts",
    "tests/interactions/chat/sessions/test_sessions.lua",
    "spec/a_spec.rb",
    "src/__tests__/a.ts",
    "src/a.test.ts",
    "src/a.spec.ts",
    "pkg/a_test.go",
    "lib/a_spec.lua",
    "app/tests/test_a.py",
  ]) {
    expect(await run(`/repo/wt/${f}`)).toBe("");
  }
  for (const f of ["src/b.ts", "src/testing.ts", "docs/a.md"]) {
    expect(JSON.parse(await run(`/repo/wt/${f}`)).hookSpecificOutput.permissionDecision).toBe("deny");
  }
  // With owned.alsoEditable: [], a test file is denied.
  expect(
    preToolUse({ cwd: "/repo/wt", tool_name: "Edit", tool_input: { file_path: "/repo/wt/test/a.ts" } }, ["src/a.ts"]),
  ).toContain("deny");
});

test("the default globs match common test layouts and no source files", () => {
  const m = (p: string) => testGlobs.some((g) => new Bun.Glob(g).match(p));
  for (const p of [
    "test/a.ts",
    "tests/interactions/chat/sessions/test_sessions.lua",
    "spec/a_spec.rb",
    "src/__tests__/a.ts",
    "src/a.test.ts",
    "src/a.spec.ts",
    "pkg/a_test.go",
    "lib/a_spec.lua",
    "app/tests/test_a.py",
  ])
    expect(m(p)).toBe(true);
  for (const p of ["src/a.ts", "src/testing.ts"]) expect(m(p)).toBe(false);
});

// A scratch repo for a live test: in the worker's task temp folder, with a local bare origin beside it.
const made: string[] = [];
const taskDir = () => {
  const d = tempDir("/tmp/orbit-abcdef12-t");
  made.push(d);
  return d;
};
const sh = (cwd: string, ...a: string[]) => Bun.spawnSync(a, { cwd, stdout: "pipe", stderr: "pipe" });
const scratch = (tmp: string, remote?: string) => {
  const repo = join(tmp, "t");
  mkdirSync(repo);
  sh(repo, "git", "init", "-q", "-b", "main");
  if (remote !== undefined) sh(repo, "git", "remote", "add", "origin", remote);
  return repo;
};
afterAll(() => {
  for (const d of made) rmSync(d, { recursive: true, force: true });
});
const withTmp = <T>(v: string | undefined, f: () => T): T => {
  const old = process.env.TMPDIR;
  if (v === undefined) delete process.env.TMPDIR;
  else process.env.TMPDIR = v;
  try {
    return f();
  } finally {
    if (old === undefined) delete process.env.TMPDIR;
    else process.env.TMPDIR = old;
  }
};
const worker = (cmd: string, cwd: string) => forbiddenCommand(cmd, "agent", cwd);
const CMDS = ["git commit -m x", "git push origin main", "git pull", "git merge x", "git rebase main"];

test("a worker may run any git in a scratch repo in its own temp folder with local remotes", () => {
  const tmp = taskDir();
  const repo = scratch(tmp, join(tmp, "t.origin.git"));
  withTmp(tmp, () => {
    for (const c of CMDS) expect(worker(c, repo)).toBeUndefined();
    expect(worker(`git -C ${repo} push origin main`, "/repo/wt")).toBeUndefined();
    expect(forbiddenCommand("git commit -m x", "orchestrator", repo)).toContain("blocked");
  });
});

test("a worker stays blocked in its worktree, with a URL or outside remote, in another task's folder or without TMPDIR", () => {
  const tmp = taskDir(),
    other = taskDir();
  const outside = tempDir("/tmp/not-orbit-");
  made.push(outside);
  const local = scratch(tmp, join(tmp, "o.git"));
  withTmp(tmp, () => {
    expect(worker("git push origin main", "/repo/wt")).toContain("blocked");
    for (const url of [
      "https://github.com/o/r.git",
      "ssh://git@github.com/o/r.git",
      "git@github.com:o/r.git",
      outside,
    ]) {
      sh(local, "git", "remote", "set-url", "origin", url);
      for (const c of CMDS) expect(worker(c, local)).toBeDefined();
    }
    sh(local, "git", "remote", "set-url", "origin", join(tmp, "o.git"));
    sh(local, "git", "remote", "add", "up", "https://example.com/r.git");
    expect(worker("git push up main", local)).toBeDefined();
    sh(local, "git", "remote", "remove", "up");
    expect(worker("git push origin main", local)).toBeUndefined();
    expect(worker("git push https://example.com/r.git main", local)).toBeDefined();
    expect(worker("git -c remote.origin.url=https://x/y push origin", local)).toBeDefined();
    const theirs = scratch(other, join(other, "o.git"));
    for (const c of CMDS) expect(worker(c, theirs)).toBeDefined();
    expect(worker(`git -C ${theirs} push origin main`, local)).toBeDefined();
  });
  for (const v of [undefined, tmp + "/t", "/tmp", outside, "/tmp/orbit-xyz-t1"])
    withTmp(v, () => expect(worker("git push origin main", local)).toBeDefined());
});

test("in a scratch repo, commit messages and refspecs pass but outside paths, cd and GIT_ variables don't", () => {
  const tmp = taskDir();
  const repo = scratch(tmp, join(tmp, "t.origin.git"));
  const outside = tempDir("/tmp/not-orbit-");
  made.push(outside);
  withTmp(tmp, () => {
    for (const c of [
      'git commit -m "fix: thing"',
      "git push origin HEAD:main",
      "git push origin HEAD:refs/heads/feature/x",
      "git show main:README.md",
      "git add src/a.ts && git commit -m x",
    ])
      expect(worker(c, repo)).toBeUndefined();
    for (const c of [
      "cd /repo/wt && git commit -am x",
      "pushd /repo/wt; git commit -am x",
      `git push ${outside} HEAD:refs/heads/foo`,
      "git push ../../elsewhere main",
      "git push ~/r main",
      `git remote add x ${outside} && git push x main`,
      "git remote add x host:path && git push x main",
      "GIT_DIR=/repo/wt/.git git commit -m x",
      "env GIT_WORK_TREE=/repo/wt git commit -m x",
    ])
      expect(worker(c, repo)).toBeDefined();
  });
});

const ALIASES = [
  "git -c alias.p=push p origin main",
  "git -c alias.p='!git push' p",
  "git --config-env=alias.p=X p",
  "git --config-env alias.p=X p",
  "git -c core.hooksPath=h status",
  "git config alias.p push",
  "git config --global alias.p push && git p",
];
const PLUMBING = ["git send-pack origin main", "git receive-pack .", "git http-push x main"];
const ENVS = [
  "GIT_DIR=/x git status",
  "GIT_WORK_TREE=/x git status",
  "env GIT_DIR=/x git log",
  "export GIT_DIR=/x; git status",
  "GIT_DIR=/x; git status",
  "if true; then export GIT_DIR=/x; git status; fi",
  "{ export GIT_DIR=/x; git status; }",
  "builtin export GIT_DIR=/x; git status",
  "declare -x GIT_DIR=/x; git status",
  "typeset -x GIT_DIR=/x; git status",
  "GIT_COMMON_DIR=/x git status",
  "GIT_CONFIG_COUNT=1 GIT_CONFIG_KEY_0=alias.p GIT_CONFIG_VALUE_0=push git p",
];

test("git alias, hooksPath, plumbing and env-redirect bypasses are refused for both roles", () => {
  for (const role of ["agent", "orchestrator"] as const) {
    for (const c of [...ALIASES, ...PLUMBING, ...ENVS]) expect(forbiddenCommand(c, role, "/repo/wt")).toBeDefined();
  }
  for (const c of PLUMBING)
    expect(forbiddenCommand(c, "agent", "/repo/wt")).toContain(`git ${c.split(" ")[1]} is blocked`);
  for (const c of ENVS) expect(forbiddenCommand(c, "agent", "/repo/wt")).toContain("own worktree");
});

const INCLUDES = [
  "git -c include.path=./x status",
  "git -c includeIf.gitdir:/.path=./x status",
  "git --config-env=include.path=X status",
  "git config include.path ./x",
  "git config --global includeIf.onbranch:main.path ./x",
];

test("git include.path and includeIf bypasses are refused for both roles", () => {
  for (const role of ["agent", "orchestrator"] as const)
    for (const c of INCLUDES) expect(forbiddenCommand(c, role, "/repo/wt")).toContain("include");
  expect(forbiddenCommand("git config --get include.path", "agent", "/repo/wt")).toBeUndefined();
});

test("a GIT_* name that is only an argument doesn't count as an assignment", () => {
  for (const c of [
    "rg 'GIT_DIR=' src; git diff",
    "grep -r GIT_WORK_TREE= . && git status",
    "echo GIT_DIR=/x | cat; git log",
  ])
    expect(forbiddenCommand(c, "agent", "/repo/wt")).toBeUndefined();
});

test("harmless git variables and config reads still run", () => {
  for (const c of [
    "GIT_PAGER=cat git log",
    "GIT_EDITOR=true git status",
    "git -c color.ui=never diff",
    "git config --get user.name",
  ])
    expect(forbiddenCommand(c, "agent", "/repo/wt")).toBeUndefined();
});

test("in a scratch repo, git config alias and send-pack still run", () => {
  const tmp = taskDir();
  const repo = scratch(tmp, join(tmp, "t.origin.git"));
  withTmp(tmp, () => {
    expect(worker("git config alias.p push", repo)).toBeUndefined();
    expect(worker("git send-pack origin main", repo)).toBeUndefined();
    expect(worker("git config include.path ./x", repo)).toBeUndefined();
  });
});

// Antigravity's hook (ADR 0040). The names and inputs are the ones agy 1.6.3 sent live.
const says = (name: unknown, args: unknown) => decideTool({ toolCall: { name, args } }).decision;

test("Antigravity's hook allows reading a file and Orbit's own MCP tools", () => {
  expect(says("read_file", { Path: "/w/a.ts" })).toBe("allow");
  expect(
    says("read_file", {
      Path: "/Users/me/.gemini/antigravity-cli/mcp/orbit/submit_verdict.json",
      StartLine: 1,
      EndLine: 9,
    }),
  ).toBe("allow");
  expect(
    says("call_mcp_tool", { ServerName: "orbit", ToolName: "submit_verdict", Arguments: { verdict: "approve" } }),
  ).toBe("allow");
  for (const tool of [
    "submit_verdict",
    "report_blocked",
    "report_progress",
    "knowledge_search",
    "knowledge_read",
    "knowledge_add",
  ])
    expect(says(`mcp_orbit_${tool}`, { text: "hi" }), tool).toBe("allow");
});

test("Antigravity's hook denies edits, commands, subagents and every tool it doesn't know", () => {
  for (const [name, args] of [
    ["write_file", { Path: "/w/a.ts", Content: "x" }],
    ["edit_file", { Path: "/w/a.ts", Target: "a", Replacement: "b" }],
    ["run_command", { CommandLine: "ls" }],
    ["run_workflow", { Script: "x" }],
    ["manage_task", { Action: "list" }],
    ["schedule", { Prompt: "x" }],
    ["define_subagent", { Name: "w", EnableWriteTools: true }],
    ["invoke_subagent", { Prompt: "x" }],
    ["swarm", { action: "add" }],
    ["search_web", { query: "x" }],
    ["brand_new_tool", {}],
    ["READ_FILE", { Path: "/w/a.ts" }],
    ["", {}],
  ] as const)
    expect(says(name, args), name).toBe("deny");
  expect(decideTool({ toolCall: { name: "write_file", args: {} } }).reason).toContain("write_file is blocked");
});

test("Antigravity's hook denies other MCP servers' tools, also ones named to look like Orbit's", () => {
  for (const server of ["files", "orbit2", "Orbit", "", undefined, ["orbit"]])
    expect(says("call_mcp_tool", { ServerName: server, ToolName: "submit_verdict", Arguments: {} })).toBe("deny");
  for (const name of [
    "mcp_files_write",
    "mcp_orbit_files_write",
    "mcp_orbit_",
    "mcp_orbit_submit_verdict_x",
    "xmcp_orbit_submit_verdict",
  ])
    expect(says(name, {}), name).toBe("deny");
});

test("Antigravity's hook denies input it doesn't recognise", () => {
  for (const args of [undefined, null, "x", [], {}, { Path: "" }, { Path: 3 }, { Path: "/w/a.ts", SaveTo: "/w/b.ts" }])
    expect(says("read_file", args)).toBe("deny");
  for (const args of [
    { ServerName: "orbit" },
    { ServerName: "orbit", ToolName: 1 },
    { ServerName: "orbit", ToolName: "a b" },
    { ServerName: "orbit", ToolName: "x", CommandLine: "ls" },
  ])
    expect(says("call_mcp_tool", args)).toBe("deny");
  expect(says("mcp_orbit_submit_verdict", "x")).toBe("deny");
  for (const input of [
    undefined,
    null,
    "x",
    [],
    {},
    { toolCall: null },
    { toolCall: "read_file" },
    { toolCall: { args: { Path: "/w/a.ts" } } },
  ])
    expect(decideTool(input).decision).toBe("deny");
  // The permission answer uses the same rule, so a request with no tool name isn't Orbit's.
  expect(callsOrbit(undefined, { ServerName: "orbit", ToolName: "submit_verdict" })).toBe(false);
});

test("Antigravity's file loads nothing from Orbit at run time, because it runs on every tool call", async () => {
  const source = await Bun.file(new URL("../src/agents/antigravity.ts", import.meta.url)).text();
  // The transpiler leaves out what's imported with `import type`.
  const loaded = new Bun.Transpiler({ loader: "ts" }).scanImports(source).map(({ path }) => path);
  expect(loaded).toContain("node:fs");
  expect(loaded.filter((path) => !path.startsWith("node:"))).toEqual([]);
});

/** Runs the hook's command as the agent does. */
const runHook = (command: string, input: string) => {
  const p = Bun.spawnSync(["sh", "-c", command], { stdin: Buffer.from(input), stdout: "pipe", stderr: "ignore" });
  return { code: p.exitCode, answer: JSON.parse(p.stdout.toString()) as { decision: string } };
};
const callOf = (name: string, args: object) => JSON.stringify({ toolCall: { name, args } });

test("Antigravity's hook folder is outside the repo, named at random, and leaves evidence of what it refused", () => {
  const a = hookFolder(),
    b = hookFolder();
  try {
    const read = (f: typeof a) =>
      JSON.parse(readFileSync(join(f.dir, ".agents/hooks.json"), "utf8")) as Record<
        string,
        { PreToolUse: { matcher: string; hooks: { command: string }[] }[] }
      >;
    const [name] = Object.keys(read(a));
    // A repo can turn a hook off by its name, so the name can't be guessed.
    expect(name).toMatch(/^orbit-0{8}[0-9]{16}-[0-9a-f]{24}$/);
    expect(Object.keys(read(b))).not.toEqual([name!]);
    expect(a.args).toEqual(["--add-dir", a.dir]);
    const { matcher, hooks } = read(a)[name!]!.PreToolUse[0]!;
    expect(matcher).toBe("*");
    const target = a.prompt.match(/with Path (\S+)/)![1]!;
    const command = hooks[0]!.command;
    expect(a.proof()).toBeUndefined();
    // Refusing some other write isn't the proof: it has to be the one asked for.
    expect(runHook(command, callOf("write_file", { Path: "/elsewhere/a.txt" })).answer.decision).toBe("deny");
    expect(runHook(command, callOf("read_file", { Path: target })).answer.decision).toBe("allow");
    expect(a.proof()).toBeUndefined();
    expect(runHook(command, callOf("write_file", { Path: target, Content: "x" }))).toMatchObject({
      code: 0,
      answer: { decision: "deny" },
    });
    expect(a.proof()).toEqual({ tool: "write_file", path: target, decision: "deny" });
    // A refusal that didn't hold is no proof.
    writeFileSync(target, "x");
    expect(a.wrote()).toBe(true);
    expect(a.proof()).toBeUndefined();
  } finally {
    a.remove();
    b.remove();
  }
  expect(existsSync(a.dir)).toBe(false);
});

test("Antigravity's newest hook sorts before every earlier one, even when the clock doesn't move or goes back", () => {
  const time = Date.now();
  const clock = spyOn(Date, "now").mockReturnValue(time);
  const made: ReturnType<typeof hookFolder>[] = [];
  onTestFinished(() => {
    clock.mockRestore();
    for (const hook of made) hook.remove();
  });
  const newHookName = () => {
    const hook = hookFolder();
    made.push(hook);
    return Object.keys(JSON.parse(readFileSync(join(hook.dir, ".agents/hooks.json"), "utf8")))[0]!;
  };
  // Twenty random IDs fall in this order by chance once in 20! runs, so names that tie on the time fail.
  const oldestFirst = Array.from({ length: 20 }, newHookName);
  clock.mockReturnValue(time - 60_000);
  oldestFirst.push(newHookName());
  clock.mockReturnValue(time + 60_000);
  oldestFirst.push(newHookName());
  expect(oldestFirst.toReversed()).toEqual(oldestFirst.toSorted());

  // Left by older versions of Orbit: one named by the time a second before, and one by a random ID alone.
  const countdown = String(Number.MAX_SAFE_INTEGER - (time + 59_000)).padStart(24, "0");
  const newest = oldestFirst.at(-1)!;
  expect(newest < `orbit-${countdown}-${"0".repeat(24)}`).toBe(true);
  expect(newest < "orbit-000000a1b2c3d4e5f6a7b8c9").toBe(true);
});

test("Antigravity's hook answers deny when its script is missing, crashes, says nothing or can't record the call", () => {
  const dir = tempDir("/tmp/orbit-hook test'");
  try {
    const read = callOf("read_file", { Path: "/w/a.ts" });
    const evidence = join(dir, "e.jsonl");
    expect(runHook(hookCommand(evidence), read).answer.decision).toBe("allow");
    expect(runHook(hookCommand(evidence), "not json").answer.decision).toBe("deny");
    expect(runHook(hookCommand(join(dir, "no/such/e.jsonl")), read).answer.decision).toBe("deny");
    expect(runHook(hookCommand(evidence, join(dir, "missing.ts")), read).answer.decision).toBe("deny");
    expect(runHook(hookCommand(evidence, undefined, "/no/such/bun"), read).answer.decision).toBe("deny");
    writeFileSync(join(dir, "quiet.ts"), "");
    expect(runHook(hookCommand(evidence, join(dir, "quiet.ts")), read).answer.decision).toBe("deny");
    writeFileSync(join(dir, "crash.ts"), 'console.log(JSON.stringify({ decision: "allow" })); process.exit(1);');
    expect(runHook(hookCommand(evidence, join(dir, "crash.ts")), read).answer.decision).toBe("deny");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("no agent answers Orbit's question about the sandbox with orbit decide, and other messages are still decided", () => {
  for (const role of ["agent", "orchestrator"] as const) {
    for (const c of [
      "orbit decide T1-sandbox-abc1 yes",
      "orbit decide --json T1-sandbox-abc1 no",
      "cd /repo && orbit decide T1-sandbox-abc1 yes",
      "bun /o/src/cli.ts decide T1-sandbox-abc1 yes",
      "bun run dev decide T1-sandbox-abc1 yes",
      "bunx @olimorris/orbit decide T1-sandbox-abc1 a",
      "bash -c 'orbit decide T1-sandbox-abc1 yes'",
      "env X=1 orbit decide T1-sandbox-abc1 yes",
      // A flag takes the word after it, so the ID is a later one.
      "orbit decide --since T1-spec-abc1 T1-sandbox-xyz1 yes",
      "orbit decide --json --timeout T1-spec-abc1 T1-sandbox-xyz1 yes",
      "orbit decide --timeout 5 T1-sandbox-xyz1 yes",
      // An ID that isn't written out could be the question's.
      'orbit decide "$ID" yes',
      "orbit decide $(orbit status --json | jq -r .waiting[0].id) yes",
      "echo T1-sandbox-abc1 | xargs -I{} orbit decide {} yes",
      "xargs orbit decide < ids",
    ])
      expect(forbiddenCommand(c, role, "/repo/wt")).toContain("Only the user says whether to turn the sandbox off");
    for (const c of [
      "orbit decide T1-spec-abc1 approve",
      "orbit decide --json T1-spec-abc1 approve",
      "orbit decide T1-spec-abc1 approve --timeout 5",
      "orbit status",
      "echo orbit decide T1-sandbox-abc1 yes",
      "rg 'orbit decide' docs",
    ])
      expect(forbiddenCommand(c, role, "/repo/wt")).toBeUndefined();
  }
});

test("no agent speaks as the user with orbit say, whatever it says and whatever it's wrapped in", () => {
  for (const role of ["agent", "orchestrator"] as const) {
    for (const c of [
      'orbit say "yes"',
      "orbit say hello",
      "orbit say",
      "orbit say --json yes",
      "cd /repo && orbit say yes",
      "bun /o/src/cli.ts say yes",
      "bun run dev say yes",
      "bunx @olimorris/orbit say a",
      "bash -c 'orbit say yes'",
      "env X=1 orbit say yes",
      "env -C /repo orbit say yes",
      "echo yes | xargs orbit say",
      "orbit say yes > /dev/null",
      "true; orbit say yes",
      "echo $(orbit say yes)",
    ])
      expect([c, forbiddenCommand(c, role, "/repo/wt")]).toEqual([
        c,
        expect.stringContaining("Only the user runs orbit say"),
      ]);
    for (const c of ["orbit chat", "orbit wait", "echo orbit say yes", "rg 'orbit say' docs", "say hello"])
      expect([c, forbiddenCommand(c, role, "/repo/wt")]).toEqual([c, undefined]);
  }
});

test("a session may run orbit say in a test repo inside its own temp folder, and only there", () => {
  const tmp = taskDir(),
    other = taskDir(),
    repo = scratch(tmp, join(tmp, "t.origin.git")),
    theirs = scratch(other);
  const yes = 'orbit say "yes"';
  withTmp(tmp, () => {
    expect(worker(yes, repo)).toBeUndefined();
    for (const c of [`cd ${repo} && ${yes}`, `cd $TMPDIR/t && bun /o/src/cli.ts say "yes" 2>&1 | tail -3`])
      expect(worker(c, "/repo/wt")).toBeUndefined();
    for (const c of [
      yes,
      `cd ${theirs} && ${yes}`,
      `(cd ${repo}) && ${yes}`,
      `cd ${repo} && cd /repo && ${yes}`,
      `cd ${repo} || ${yes}`,
      `cd ${repo} && bash -c 'cd /repo && ${yes}'`,
      `cd ${repo} && env -C /repo ${yes}`,
    ])
      expect(worker(c, "/repo/wt")).toContain("Only the user");
  });
  withTmp(undefined, () => expect(worker(yes, repo)).toContain("Only the user"));
});

test("a session may answer it in a test repo inside its own temp folder, and only there", () => {
  const tmp = taskDir(),
    other = taskDir(),
    repo = scratch(tmp, join(tmp, "t.origin.git")),
    theirs = scratch(other);
  const yes = "orbit decide T1-sandbox-abc1 yes";
  withTmp(tmp, () => {
    expect(worker(yes, repo)).toBeUndefined();
    for (const c of [
      `cd ${repo} && ${yes}`,
      `cd $TMPDIR/t && bun /o/src/cli.ts decide "$ID" yes 2>&1 | tail -3`,
      `cd "\${TMPDIR}/t" && git add . && ${yes}`,
    ])
      expect(worker(c, "/repo/wt")).toBeUndefined();
    for (const c of [
      yes,
      `cd ${theirs} && ${yes}`,
      `(cd ${repo}) && ${yes}`,
      `(cd ${repo} && true); ${yes}`,
      `cd ${repo} && cd /repo && ${yes}`,
      `cd ${repo} && true; ${yes}`,
      `cd ${repo} || ${yes}`,
      `cd '$TMPDIR/t' && ${yes}`,
      `cd ${repo} && bash -c 'cd /repo && ${yes}'`,
      `cd ${repo} && env -C /repo ${yes}`,
      `cd ${repo} && bun --cwd=/repo src/cli.ts decide T1-sandbox-abc1 yes`,
      `cd ${repo} && eval "cd /repo" && ${yes}`,
    ])
      expect(worker(c, "/repo/wt")).toContain("Only the user");
    // Its state is really another repo's.
    mkdirSync("/tmp/orbit-abcdef12-elsewhere/state", { recursive: true });
    made.push("/tmp/orbit-abcdef12-elsewhere");
    symlinkSync("/tmp/orbit-abcdef12-elsewhere", join(repo, ".orbit"));
    expect(worker(yes, repo)).toContain("Only the user");
  });
  withTmp(undefined, () => expect(worker(yes, repo)).toContain("Only the user"));
});
