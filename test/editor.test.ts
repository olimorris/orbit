import { afterEach, expect, test } from "bun:test";
import { $ } from "bun";
import {
  chmodSync,
  existsSync,
  mkdirSync,
  readFileSync,
  realpathSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { join } from "node:path";
import { stopLog } from "../src/log.ts";
import {
  changesIn,
  createEditor,
  editorArgs,
  NO_EDITOR,
  quickfixScript,
  READ_ONLY,
  runsBeside,
  terminalWrites,
} from "../src/tui/editor.ts";
import { pollUntil } from "./poll.ts";
import { tempDir } from "./temp.ts";

afterEach(() => stopLog());

const ODD = `né "w" it's x.txt`;

/** A worktree whose task changed files in a commit and since: changed, deleted, new, oddly named, linked and untracked ones. */
async function worktree() {
  const root = realpathSync(tempDir("orbit-ed-"));
  const wt = join(root, "wt");
  mkdirSync(wt);
  const lines = Array.from({ length: 20 }, (_, i) => `line ${i + 1}`);
  const put = (name: string, text: string) => writeFileSync(join(wt, name), text);
  await $`git init -q -b main && git config user.email t@t && git config user.name t`.cwd(wt).quiet();
  put("a.txt", lines.join("\n") + "\n");
  put("gone.txt", "x\n");
  put("same.txt", "x\n");
  put("link.txt", "x\n");
  put("later.txt", "x\n");
  await $`git add . && git commit -qm base`.cwd(wt).quiet();
  const base = (await $`git rev-parse HEAD`.cwd(wt).quiet().text()).trim();
  // A line added at the top, line 10 changed and line 15 removed.
  put("a.txt", ["first", ...lines.slice(0, 9), "TEN", ...lines.slice(10, 14), ...lines.slice(15)].join("\n") + "\n");
  rmSync(join(wt, "gone.txt"));
  rmSync(join(wt, "link.txt"));
  symlinkSync("same.txt", join(wt, "link.txt"));
  put(ODD, "diff --git a/x b/x\n@@ -1 +7 @@\n");
  put("empty.txt", "");
  await $`git add -A && git commit -qm work`.cwd(wt).quiet();
  rmSync(join(wt, "later.txt"));
  put("ünew file.txt", "x\n");
  return { root, wt, base, task: { id: "T1", worktree: wt, base } };
}
const CHANGED = ["a.txt", "empty.txt", "link.txt", ODD, "ünew file.txt"];

/** An editor that writes its folder and arguments to a file, a line each, then does `then`. */
function fake(root: string, name = "my-editor", then = "") {
  const path = join(root, name),
    out = join(root, name + ".out");
  writeFileSync(
    path,
    `#!/bin/sh\n{ pwd; for a in "$@"; do printf '%s\\n' "$a"; done; } > '${out}.part'\nmv '${out}.part' '${out}'\n${then}\n`,
  );
  chmodSync(path, 0o755);
  const read = () => {
    const [cwd, ...args] = readFileSync(out, "utf8").trimEnd().split("\n");
    return { cwd, args };
  };
  return { path, read, started: () => existsSync(out) };
}

/** An editor controller on a renderer that records what it's told. */
function controller(command: string[] | undefined, more: Partial<Parameters<typeof createEditor>[0]> = {}) {
  const calls: string[] = [],
    hints: string[] = [];
  const editor = createEditor({
    renderer: {
      suspend: async () => {
        calls.push("suspend");
      },
      resume: async () => {
        calls.push("resume");
      },
    },
    command: () => command,
    hint: (t) => {
      calls.push("hint");
      hints.push(t);
    },
    ...more,
  });
  return { editor, calls, hints };
}

test("changesIn lists every changed file still there, and an entry for each hunk and each new file", async () => {
  const { wt, base } = await worktree();
  const { files, entries } = await changesIn(wt, base);
  expect(files.toSorted()).toEqual(CHANGED.toSorted());
  expect(entries.filter((e) => e.path === "a.txt").map((e) => e.line)).toEqual([1, 11, 16]);
  // "line 15" went, so its entry is on the line now in its place.
  expect(readFileSync(join(wt, "a.txt"), "utf8").split("\n")[15]).toBe("line 16");
  for (const path of CHANGED.slice(1))
    expect(
      entries.filter((e) => e.path === path),
      path,
    ).toEqual([{ path, line: 1 }]);
});

test("your git diff settings don't change what's found", async () => {
  const { wt, base } = await worktree();
  const plain = await changesIn(wt, base);
  await $`git config diff.noprefix true && git config color.ui always && git config diff.interHunkContext 50 && git config diff.context 9 && git config diff.renames copies`
    .cwd(wt)
    .quiet();
  expect(await changesIn(wt, base)).toEqual(plain);
});

test("a terminal editor gets each file as its own argument, in the worktree, between suspend and resume", async () => {
  const { root, wt, task } = await worktree();
  const f = fake(root);
  const { editor, calls, hints } = controller([f.path, "--flag"]);
  await editor.open(task);
  const { cwd, args } = f.read();
  expect(realpathSync(cwd!)).toBe(wt);
  expect(args[0]).toBe("--flag");
  expect(args.slice(1).toSorted()).toEqual(CHANGED.map((n) => join(wt, n)).toSorted());
  expect(calls).toEqual(["suspend", "resume", "hint"]);
  expect(hints).toEqual([READ_ONLY]);
  expect(editor.busy).toBe(false);
});

test("the screen is held until the editor closes, and only one opens at a time", async () => {
  const { root, task } = await worktree();
  const f = fake(root, "my-editor", `while [ ! -e '${root}/go' ]; do sleep 0.02; done`);
  const { editor, calls } = controller([f.path], { onBack: () => writes.back() });
  const sent: string[] = [];
  const writes = terminalWrites({
    held: () => editor.hasScreen,
    status: (s) => sent.push(s.state),
    bytes: (b) => sent.push(b),
  });
  writes.status({ state: "idle" });
  const done = editor.open(task);
  await pollUntil(() => f.started());
  let idle = false;
  void editor.idle().then(() => {
    idle = true;
  });
  await editor.open(task);
  writes.status({ state: "working" });
  writes.bytes("ping");
  await Bun.sleep(20);
  expect([idle, editor.busy, editor.hasScreen]).toEqual([false, true, true]);
  expect(calls).toEqual(["suspend"]);
  expect(sent).toEqual(["idle"]);
  writeFileSync(join(root, "go"), "");
  await done;
  await editor.idle();
  writes.bytes("pong");
  expect(sent).toEqual(["idle", "working", "pong"]);
});

test("an editor that can't start, or fails, resumes Orbit and says so", async () => {
  const { root, task } = await worktree();
  const missing = controller([join(root, "nope")]);
  await missing.editor.open(task);
  expect(missing.calls).toEqual(["suspend", "resume", "hint"]);
  expect(missing.hints[0]).toStartWith(`Couldn't start ${join(root, "nope")}`);
  const failing = controller([fake(root, "bad", "exit 3").path]);
  await failing.editor.open(task);
  expect(failing.calls).toEqual(["suspend", "resume", "hint"]);
  expect(failing.hints).toEqual([`bad exited with 3. ${READ_ONLY}`]);
});

test("a window editor starts with the folder and the files, in a session of its own, and never suspends", async () => {
  const { root, wt, task } = await worktree();
  const f = fake(
    root,
    "code",
    `ps -o pgid= -p $$ > '${root}/pgid'; [ -t 0 ] && touch '${root}/tty'; echo $$ > '${root}/pid'`,
  );
  const { editor, calls, hints } = controller([f.path, "--new-window"]);
  await editor.open(task);
  expect(calls).toEqual(["hint"]);
  expect(hints).toEqual([READ_ONLY]);
  await pollUntil(() => existsSync(join(root, "pid")) && readFileSync(join(root, "pid"), "utf8") !== "");
  const { cwd, args } = f.read();
  expect(realpathSync(cwd!)).toBe(wt);
  expect(args.slice(0, 2)).toEqual(["--new-window", wt]);
  expect(args.slice(2).toSorted()).toEqual(CHANGED.map((n) => join(wt, n)).toSorted());
  expect(readFileSync(join(root, "pgid"), "utf8").trim()).toBe(readFileSync(join(root, "pid"), "utf8").trim());
  expect(existsSync(join(root, "tty"))).toBe(false);
  // tmux with no session, say.
  const bad = controller([fake(root, "tmux", "exit 1").path]);
  await bad.editor.open(task);
  await pollUntil(() => bad.hints.length === 2);
  expect(bad.hints[1]).toStartWith("tmux exited with 1");
});

test("Neovim opens read-only with a quickfix entry per change, from a script outside the worktree that doesn't stay", async () => {
  const { root, wt, base, task } = await worktree();
  const f = fake(root, "nvim", `cp "$3" '${root}/script'`);
  await controller([f.path]).editor.open(task);
  const { args } = f.read();
  expect([args[0], args[1], args[3]]).toEqual(["-R", "-S", "--"]);
  expect(args[2]!.startsWith(wt)).toBe(false);
  expect(existsSync(args[2]!)).toBe(false);
  const { files, entries } = await changesIn(wt, base);
  expect(args.slice(4)).toEqual(files.map((p) => join(wt, p)));
  expect(readFileSync(join(root, "script"), "utf8")).toBe(quickfixScript(wt, "T1 changes", entries));
});

// A machine with no Neovim, such as CI, still checks what it's given, in the test above.
test.skipIf(!Bun.which("nvim"))(
  "the quickfix script loads in Neovim, where :cnext steps through the changes",
  async () => {
    const { root, wt, base } = await worktree();
    const { files, entries } = await changesIn(wt, base);
    const script = join(root, "q.vim");
    writeFileSync(script, quickfixScript(wt, "it's", entries));
    const step = `lua local q=vim.fn.getqflist({title=1,items=1}) io.write(q.title..'|'..#q.items..'|'..vim.fn.expand('%:t')..'|'..vim.fn.line('.')..'|'..tostring(vim.bo.readonly)..'\\n')`;
    const all = editorArgs([Bun.which("nvim")!, "--headless", "-u", "NONE", "-i", "NONE"], {
      folder: wt,
      files: files.map((p) => join(wt, p)),
      script,
    });
    // Neovim takes at most 10 commands, so one does the stepping.
    const steps = join(root, "steps.vim");
    writeFileSync(steps, entries.flatMap((_, i) => [...(i ? ["silent cnext"] : []), step]).join("\n") + "\nqa!\n");
    all.splice(all.indexOf("--"), 0, "-S", steps);
    // Neovim leaves a folder of its own in TMPDIR.
    const p = Bun.spawnSync(all, { env: { ...process.env, TMPDIR: root } });
    expect(
      p.stdout
        .toString()
        .split("\n")
        .filter((l) => l.startsWith("it's|")),
    ).toEqual(entries.map((e) => `it's|${entries.length}|${e.path}|${e.line}|true`));
    expect(existsSync(script)).toBe(false);
  },
);

test("one place opens only that file at its line, with no quickfix list", async () => {
  const { root, wt, task } = await worktree();
  const f = fake(root, "nvim");
  await controller([f.path]).editor.open(task, { path: ODD, line: 2 });
  expect(f.read().args).toEqual(["-R", "+2", "--", join(wt, ODD)]);
  await controller([f.path]).editor.open(task, { path: "a.txt" });
  expect(f.read().args).toEqual(["-R", "--", join(wt, "a.txt")]);
  const gone = controller([f.path]);
  await gone.editor.open(task, { path: "gone.txt", line: 1 });
  expect(gone.hints).toEqual(["T1 no longer has gone.txt, so there's nothing to open"]);
  expect(gone.calls).toEqual(["hint"]);
});

test("the editor named anywhere decides the arguments, and the first word who gets the screen", () => {
  const o = { folder: "/w", files: ["/w/a b.ts"], line: 7 };
  expect(editorArgs(["tmux", "split-window", "-h", "nvim"], o)).toEqual([
    "tmux",
    "split-window",
    "-h",
    "nvim",
    "-R",
    "+7",
    "--",
    "/w/a b.ts",
  ]);
  expect(editorArgs(["code", "--wait"], o)).toEqual(["code", "--wait", "/w", "--goto", "/w/a b.ts:7"]);
  expect(editorArgs(["code"], { ...o, line: undefined })).toEqual(["code", "/w", "/w/a b.ts"]);
  expect(editorArgs(["zed"], o)).toEqual(["zed", "/w", "/w/a b.ts:7"]);
  expect(editorArgs(["vim"], o)).toEqual(["vim", "+7", "/w/a b.ts"]);
  expect(editorArgs(["unknown"], o)).toEqual(["unknown", "/w/a b.ts"]);
  expect(editorArgs(["tmux", "split-window", "unknown"], { ...o, files: ["/w/a;"] }).at(-1)).toBe("/w/a\\;");
  expect(
    [["code"], ["/usr/local/bin/zed"], ["subl"], ["tmux", "split-window", "nvim"], ["nvim"], ["unknown"]].map(
      runsBeside,
    ),
  ).toEqual([true, true, true, true, false, false]);
});

test("no editor, no worktree or nothing changed is one line, and nothing starts", async () => {
  const { root, wt, base, task } = await worktree();
  const f = fake(root);
  const says = async (command: string[] | undefined, t: object, more = {}) => {
    const c = controller(command, more);
    await c.editor.open({ ...task, ...t });
    expect(c.calls).toEqual(["hint"]);
    expect(f.started()).toBe(false);
    return c.hints[0];
  };
  expect(await says(undefined, {})).toBe(NO_EDITOR);
  expect(await says([f.path], { worktree: undefined })).toBe("T1 has no worktree, so there's nothing to open");
  expect(await says([f.path], { worktree: join(root, "nope") })).toBe("T1 has no worktree, so there's nothing to open");
  expect(await says([f.path], { base: "nope" })).toStartWith("Couldn't read what T1 changed");
  expect(await says([f.path], {}, { refuse: () => "Not now" })).toBe("Not now");
  await $`git clean -fdq && git reset -q --hard ${base}`.cwd(wt).quiet();
  expect(await says([f.path], {})).toBe("T1 has no changed file to open");
  rmSync(join(wt, "gone.txt"));
  expect(await says([f.path], {})).toBe("T1 has no changed file to open");
});

test("quitting closes a terminal editor, and leaves the renderer to the quit", async () => {
  const { root, task } = await worktree();
  const f = fake(root, "my-editor", "exec sleep 30");
  const { editor, calls } = controller([f.path]);
  const done = editor.open(task);
  await pollUntil(() => f.started());
  await editor.stop();
  await done;
  expect(calls).toEqual(["suspend"]);
});
