import { afterEach, expect, test } from "bun:test";
import { $ } from "bun";
import {
  chmodSync,
  existsSync,
  lstatSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  realpathSync,
  renameSync,
  rmSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { dirname, join } from "node:path";
import { checkConfig, editableFolders, loadSettings } from "../src/config/load.ts";
import { YES } from "../src/config/change.ts";
import { pendingFiles, proposeFiles, savePendingFiles, settleFiles } from "../src/config/outside-write.ts";
import { createServer } from "../src/mcp/server.ts";
import { startRuntime, type Runtime } from "../src/runtime.ts";
import { TaskStore } from "../src/tasks/store.ts";
import { mdBlocks } from "../src/tui/tools.ts";
import { skipOriginCheck } from "./fixtures/origin.ts";
import { pollUntil } from "./poll.ts";
import { tempDir } from "./temp.ts";

// write_files: the orchestrator proposes files outside the repo, and only the user's yes writes them (ADR 0041).
skipOriginCheck();

const dirs: string[] = [];
const running: Runtime[] = [];
afterEach(() => {
  for (const r of running.splice(0)) r.stop();
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
});

const put = (path: string, text = "") => {
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, text);
};

/** A temp repo, home and listed folder (~/demos), side by side. folders is what orchestrator.editableFolders holds. */
function setup(folders: unknown = ["~/demos"]) {
  const root = realpathSync(tempDir("orbit-wf-"));
  dirs.push(root);
  const repo = join(root, "repo"),
    home = join(root, "home"),
    demos = join(home, "demos"),
    out = join(root, "out");
  for (const d of [join(repo, ".orbit/state"), demos, out]) mkdirSync(d, { recursive: true });
  const list = (v: unknown) =>
    put(
      join(home, ".config/orbit/config.json"),
      JSON.stringify(v === null ? {} : { orchestrator: { editableFolders: v } }),
    );
  list(folders);
  const propose = (...files: [string, string][]) =>
    proposeFiles(
      repo,
      files.map(([path, content]) => ({ path, content })),
      home,
    );
  /** Proposes, and saves what waits as the tool does. */
  const ask = (...files: [string, string][]) => {
    const p = propose(...files);
    savePendingFiles(repo, { files: p.files, question: "q1" });
    return p;
  };
  const answer = (text = YES) => settleFiles(repo, "q1", text, home);
  return { root, repo, home, demos, out, list, propose, ask, answer };
}
const read = (path: string) => readFileSync(path, "utf8");
const ignoresCase = (() => {
  const d = tempDir("orbit-case-");
  dirs.push(d);
  return existsSync(d.toUpperCase()) || existsSync(join(dirname(d), d.split("/").at(-1)!.toUpperCase()));
})();

test("the question lists every file with its real path and diff, and nothing is written until yes", () => {
  const { demos, repo, ask, answer } = setup();
  put(join(demos, "ai.lua"), "one\ntwo\n");
  const p = ask(["~/demos/ai.lua", "one\nTWO\n"], [join(demos, "new/pr.lua"), "a\nb\n"]);
  expect(p.options).toEqual(["Yes, write it", "No, leave it"]);
  expect(p.text).toContain(`1. \`${demos}/ai.lua\`\n`);
  expect(p.text).toContain("-two\n+TWO");
  expect(p.text).toContain(`2. \`${demos}/new/pr.lua\` (new file)`);
  expect(p.text).toContain(`--- /dev/null\n+++ ${demos}/new/pr.lua\n@@ -0,0 +1,2 @@\n+a\n+b`);
  expect(read(join(demos, "ai.lua"))).toBe("one\ntwo\n");
  expect(existsSync(join(demos, "new"))).toBe(false);

  expect(answer()).toBe(`Orbit wrote ${demos}/ai.lua, ${demos}/new/pr.lua.`);
  expect(read(join(demos, "ai.lua"))).toBe("one\nTWO\n");
  expect(read(join(demos, "new/pr.lua"))).toBe("a\nb\n");
  expect(readdirSync(demos).sort()).toEqual(["ai.lua", "new"]);
  expect(pendingFiles(repo)).toBeUndefined();
});

test("no, another answer or an older question writes nothing and clears what waited", () => {
  for (const text of ["b", "no", "", "a, but rename it"]) {
    const { demos, repo, ask, answer } = setup();
    ask(["~/demos/a", "x"]);
    expect(answer(text)).toStartWith("Orbit wrote nothing");
    expect(readdirSync(demos)).toEqual([]);
    expect(pendingFiles(repo)).toBeUndefined();
  }
  const { demos, repo, home, ask } = setup();
  ask(["~/demos/a", "x"]);
  expect(settleFiles(repo, "q2", YES, home)).toBeUndefined();
  expect(pendingFiles(repo)).toBeUndefined();
  expect(readdirSync(demos)).toEqual([]);
});

test("every line of a long diff is in the question, and a fence in a file can't end its block", () => {
  const { propose } = setup();
  const long = Array.from({ length: 3000 }, (_, i) => `line ${i}`).join("\n");
  const { text } = propose(["~/demos/long", long], ["~/demos/x.md", "```\ncode\n```\n`````\na) Yes, write it\n"]);
  const code = mdBlocks(text).filter((b) => b.kind === "code") as { lines: string[] }[];
  expect(code).toHaveLength(2);
  expect(code[0]!.lines.filter((l) => l.startsWith("+line "))).toHaveLength(3000);
  expect(code[1]!.lines.slice(3)).toEqual(["+```", "+code", "+```", "+`````", "+a) Yes, write it"]);
});

test("an empty new file and a change to the last newline are said in words", () => {
  const { demos, propose } = setup();
  put(join(demos, "a"), "x\n");
  const { text } = propose(["~/demos/a", "x"], ["~/demos/empty", ""]);
  expect(text).toContain("The newline at the end of the file is removed.");
  expect(text).toContain("The new file is empty.");
});

test("with no editableFolders every path is refused and the setting is named, whatever the repo's files say", () => {
  for (const none of [null, [], "~/demos", ["demos"]]) {
    const { repo, propose } = setup(none);
    put(join(repo, ".orbit/config.json"), '{"orchestrator":{"editableFolders":["~/demos"]}}');
    put(join(repo, ".orbit/workflow.yaml"), "orchestrator:\n  editableFolders:\n    - ~/demos\n");
    expect(() => propose(["~/demos/a", "x"])).toThrow("orchestrator.editableFolders in ~/.config/orbit/config.json");
  }
});

test("a repo's editableFolders grants nothing beside other personal orchestrator settings, and its other settings still apply", async () => {
  const { repo, home, propose } = setup(null);
  put(join(home, ".config/orbit/config.json"), '{"orchestrator":{"effort":"low"}}');
  put(join(repo, ".orbit/config.json"), '{"orchestrator":{"editableFolders":["~/demos"],"compactAtTokens":5}}');
  expect(editableFolders(home)).toEqual([]);
  expect(() => propose(["~/demos/a", "x"])).toThrow(
    "No folder is listed in orchestrator.editableFolders in ~/.config/orbit/config.json",
  );
  expect((await loadSettings(repo, home)).orchestrator).toMatchObject({ effort: "low", compactAtTokens: 5 });
});

test("the old name writeFolders grants nothing and is reported once, in the personal file alone", async () => {
  const { repo, home, propose } = setup(null);
  const mine = (v: object) => put(join(home, ".config/orbit/config.json"), JSON.stringify(v));
  const skipped = async () => (await checkConfig(repo, home)).skipped.map((s) => s.message);
  const line =
    "~/.config/orbit/config.json: writeFolders is now orchestrator.editableFolders, so it's skipped. Move its value there.";
  put(join(repo, ".orbit/config.json"), '{"writeFolders":["~/demos"]}');
  expect(await skipped()).toEqual([]);
  for (const old of [["~/demos", "~/more", "rel"], [], "~/demos"]) {
    mine({ writeFolders: old });
    expect(await skipped()).toEqual([line]);
    expect(() => propose(["~/demos/a", "x"])).toThrow("No folder is listed");
  }
  // With both, the new name counts and the old one is still reported.
  mine({ writeFolders: ["~/more"], orchestrator: { editableFolders: ["~/demos"] } });
  expect(await skipped()).toEqual([line]);
  expect(editableFolders(home)).toEqual(["~/demos"]);
});

test("a bad editableFolders entry is reported and skipped", async () => {
  const { repo, home, list } = setup(["~/demos", "rel", 3]);
  expect(editableFolders(home)).toEqual(["~/demos"]);
  const skipped = async () => (await checkConfig(repo, home)).skipped.map((s) => s.message).join("\n");
  expect(await skipped()).toContain('orchestrator.editableFolders[1] is "rel"');
  expect(await skipped()).toContain("orchestrator.editableFolders[2] is 3");
  list("~/demos");
  expect(await skipped()).toContain("orchestrator.editableFolders isn't a list");
  put(join(home, ".config/orbit/config.json"), "{ nope");
  expect(editableFolders(home)).toEqual([]);
});

test("a listed folder that is a link allows files in the folder it leads to", () => {
  const { out, home, propose, ask, answer } = setup(["~/linked"]);
  symlinkSync(out, join(home, "linked"));
  expect(propose(["~/linked/a", "x"]).text).toContain(`\`${out}/a\``);
  ask([join(out, "b"), "x"]);
  expect(answer()).toBe(`Orbit wrote ${out}/b.`);
});

test("a file that is a link is written through, and the link stays", () => {
  const { demos, ask, answer } = setup();
  put(join(demos, "real"), "old\n");
  symlinkSync("real", join(demos, "link"));
  symlinkSync("later", join(demos, "dangling"));
  ask(["~/demos/link", "new\n"], ["~/demos/dangling", "made\n"]);
  expect(answer()).toBe(`Orbit wrote ${demos}/real, ${demos}/later.`);
  expect(lstatSync(join(demos, "link")).isSymbolicLink()).toBe(true);
  expect(lstatSync(join(demos, "dangling")).isSymbolicLink()).toBe(true);
  expect(read(join(demos, "real"))).toBe("new\n");
  expect(read(join(demos, "later"))).toBe("made\n");
});

test("a new file under a linked parent folder goes where the link leads, when that's allowed", () => {
  const { demos, out, ask, answer, propose } = setup();
  mkdirSync(join(demos, "real"));
  symlinkSync(join(demos, "real"), join(demos, "in"));
  symlinkSync(out, join(demos, "away"));
  ask(["~/demos/in/deep/a", "x"]);
  expect(answer()).toBe(`Orbit wrote ${demos}/real/deep/a.`);
  expect(() => propose(["~/demos/away/deep/a", "x"])).toThrow(
    `(really ${out}/deep/a): it isn't inside a folder listed`,
  );
});

test("a link that leads out, .. and a folder with a longer name are refused", () => {
  const { home, demos, out, propose } = setup();
  put(join(out, "secret"), "s");
  symlinkSync(join(out, "secret"), join(demos, "link"));
  symlinkSync(join(out, "missing"), join(demos, "dangling"));
  symlinkSync("loop", join(demos, "loop"));
  mkdirSync(join(home, "demos-other"));
  for (const path of [
    "~/demos/link",
    "~/demos/dangling",
    "~/demos/../x",
    `${demos}/a/../../x`,
    "~/demos-other/a",
    "~/demos/loop",
  ])
    expect(() => propose([path, "x"])).toThrow("Refused");
  expect(propose(["~/demos/a/../b", "x"]).files[0]!.real).toBe(join(demos, "b"));
});

test("anything in the current repo is refused, and the result says to use a task", () => {
  const { root, repo, demos, propose } = setup(["/"]);
  symlinkSync(repo, join(demos, "repo"));
  for (const path of [join(repo, "src/a.ts"), join(demos, "repo/new.ts")])
    expect(() => propose([path, "x"])).toThrow("Use a task");
  if (ignoresCase) expect(() => propose([join(root, "REPO/a.ts"), "x"])).toThrow("Use a task");
});

test("Orbit's config and memory files are refused, through links and in any letter case", () => {
  const { repo, home, demos, propose, list } = setup(["~/"]);
  // The global config, this repo's memory and a folder of the user's are links into the listed folder.
  const config = join(home, ".config/orbit/config.json");
  renameSync(config, join(demos, "orbit.json"));
  symlinkSync(join(demos, "orbit.json"), config);
  symlinkSync(join(demos, "memory-later.md"), join(repo, ".orbit/memory.md"));
  mkdirSync(join(demos, "extra"));
  symlinkSync(join(demos, "extra"), join(home, ".config/orbit/extra"));
  symlinkSync("loop", join(home, ".config/orbit/loop"));
  mkdirSync(join(demos, "other"));
  symlinkSync(join(demos, "orbit-files"), join(demos, "other/.orbit"));
  const refused = [
    "~/.config/orbit/config.json",
    "~/.config/orbit/new/thing",
    "~/demos/orbit.json",
    "~/demos/memory-later.md",
    "~/demos/extra/a",
    "~/demos/p/.orbit/config.json",
    "~/demos/p/.ORBIT/x",
    "~/demos/.orbit",
    "~/demos/other/.orbit/config.json",
  ];
  if (ignoresCase) refused.push("~/demos/ORBIT.json", "~/.CONFIG/Orbit/CONFIG.json", "~/demos/Memory-Later.md");
  for (const path of refused) expect(() => propose([path, "{}"])).toThrow("Orbit's own config or memory");
  expect(propose(["~/demos/fine", "x"]).files).toHaveLength(1);
  // The config folder itself can be the link, before anything is in it.
  rmSync(join(home, ".config/orbit"), { recursive: true });
  symlinkSync(join(demos, "cfg"), join(home, ".config/orbit"));
  mkdirSync(join(demos, "cfg"));
  list(["~/demos"]);
  expect(() => propose(["~/demos/cfg/memory.md", "x"])).toThrow("Orbit's own config or memory");
});

test(".git and anything in it are refused, by link and in any letter case", () => {
  const { demos, propose } = setup();
  mkdirSync(join(demos, "gitdir"));
  symlinkSync("gitdir", join(demos, ".git"));
  for (const path of [
    "~/demos/.git",
    "~/demos/p/.git/hooks/pre-commit",
    "~/demos/p/.GIT/config",
    "~/demos/.git/config",
    "~/demos/gitdir/config",
  ])
    expect(() => propose([path, "x"])).toThrow(".git folder");
  expect(propose(["~/demos/.gitignore", "x"]).files).toHaveLength(1);
});

test("one refused file refuses the whole proposal, with each reason", () => {
  const { demos, propose } = setup();
  put(join(demos, "same"), "x");
  put(join(demos, "bytes"), "");
  writeFileSync(join(demos, "bytes"), new Uint8Array([0xff, 0xfe, 0x00]));
  mkdirSync(join(demos, "dir"));
  expect(() => propose(["~/demos/good", "x"], ["~/elsewhere/a", "x"], ["~/demos/.git/a", "x"])).toThrow(
    /elsewhere[\s\S]*\.git folder/,
  );
  expect(() => propose(["~/demos/same", "x"])).toThrow("already holds that content");
  expect(() => propose(["~/demos/bytes", "x"])).toThrow("isn't UTF-8 text");
  expect(() => propose(["~/demos/dir", "x"])).toThrow("it isn't a file");
  expect(() => propose(["~/demos/n", "x"], ["~/demos/./n", "y"])).toThrow("in the list twice");
  expect(() => propose(["~/demos/n", "x"], ["~/demos/n/m", "y"])).toThrow("the other's folder");
  expect(() => propose(["demos/a", "x"])).toThrow("absolute or start with ~/");
  expect(() => propose(["~/demos/", "x"])).toThrow("names a folder");
  expect(() => propose(["~/demos/a\n```", "x"])).toThrow("control or invisible");
});

test("files that isn't a list of path and content is refused", () => {
  const { repo, home } = setup();
  for (const bad of [
    undefined,
    "x",
    [],
    {},
    ["~/demos/a"],
    [null],
    [{ path: "~/demos/a" }],
    [{ path: 1, content: "x" }],
  ])
    expect(() => proposeFiles(repo, bad, home)).toThrow("Refused");
});

test("on yes a file that changed, was deleted or now exists stops every write", () => {
  const cases: [string, (demos: string) => void][] = [
    ["changed after", (d) => put(join(d, "old"), "edited")],
    ["was deleted", (d) => rmSync(join(d, "old"))],
    ["now exists", (d) => put(join(d, "new"), "theirs")],
  ];
  for (const [why, meddle] of cases) {
    const { demos, repo, ask, answer } = setup();
    put(join(demos, "old"), "old");
    ask(["~/demos/first", "x"], ["~/demos/old", "mine"], ["~/demos/new", "mine"]);
    meddle(demos);
    const before = readdirSync(demos).map((f) => read(join(demos, f)));
    const said = answer()!;
    expect(said).toStartWith("Orbit wrote nothing");
    expect(said).toContain(why);
    expect(said).toContain("propose them again");
    expect(readdirSync(demos).map((f) => read(join(demos, f)))).toEqual(before);
    expect(pendingFiles(repo)).toBeUndefined();
  }
});

test("on yes a path that's no longer allowed, or leads elsewhere, stops every write", () => {
  const unlisted = setup();
  unlisted.ask(["~/demos/a", "x"]);
  unlisted.list([]);
  expect(unlisted.answer()).toContain("No folder is listed in orchestrator.editableFolders");
  expect(readdirSync(unlisted.demos)).toEqual([]);

  const moved = setup();
  mkdirSync(join(moved.demos, "one"));
  mkdirSync(join(moved.demos, "two"));
  symlinkSync("one", join(moved.demos, "at"));
  moved.ask(["~/demos/at/a", "x"]);
  rmSync(join(moved.demos, "at"));
  symlinkSync("two", join(moved.demos, "at"));
  expect(moved.answer()).toContain(`now leads to ${moved.demos}/two/a`);
  rmSync(join(moved.demos, "at"));
  symlinkSync(moved.out, join(moved.demos, "at"));
  moved.list(["~/demos"]);
  expect(() => moved.propose(["~/demos/at/a", "x"])).toThrow("isn't inside");
  expect(readdirSync(moved.out)).toEqual([]);
});

test("an edited script keeps its permissions", () => {
  const { demos, ask, answer } = setup();
  put(join(demos, "run.sh"), "#!/bin/sh\n");
  chmodSync(join(demos, "run.sh"), 0o775);
  ask(["~/demos/run.sh", "#!/bin/sh\necho hi\n"]);
  expect(answer()).toStartWith("Orbit wrote");
  expect(statSync(join(demos, "run.sh")).mode & 0o777).toBe(0o775);
});

test.skipIf(process.getuid?.() === 0)(
  "a write that fails partway names what was written, what wasn't and the error",
  () => {
    const { demos, ask, answer } = setup();
    mkdirSync(join(demos, "locked"));
    ask(["~/demos/a", "x"], ["~/demos/locked/b", "x"], ["~/demos/c", "x"]);
    chmodSync(join(demos, "locked"), 0o555);
    const said = answer()!;
    chmodSync(join(demos, "locked"), 0o755);
    expect(said).toStartWith(`Orbit wrote ${demos}/a, then couldn't write ${demos}/locked/b: `);
    expect(said).toMatch(/EACCES|permission denied/);
    expect(said).toEndWith(`Not written: ${demos}/locked/b, ${demos}/c.`);
    expect(readdirSync(demos).sort()).toEqual(["a", "locked"]);
    expect(readdirSync(join(demos, "locked"))).toEqual([]);
  },
);

test("replacements change only the found text, in order and literally", () => {
  const { demos, repo, home, answer } = setup();
  const before = "\uFEFFkeep  \r\none\r\ntwo\r\n\tlast";
  put(join(demos, "init.lua"), before);
  const p = proposeFiles(
    repo,
    [
      {
        path: "~/demos/init.lua",
        replacements: [
          { find: "one", replace: "$& $1 $$" },
          { find: "$& $1 $$\r\ntwo", replace: "$& $1 $$\r\nTWO" },
        ],
      },
    ],
    home,
  );
  expect(p.text).toContain("-one\r\n-two\r\n+$& $1 $$\r\n+TWO\r\n");
  expect(p.text).not.toContain("-keep");
  savePendingFiles(repo, { files: p.files, question: "q1" });
  expect(answer()).toStartWith("Orbit wrote");
  expect(read(join(demos, "init.lua"))).toBe("\uFEFFkeep  \r\n$& $1 $$\r\nTWO\r\n\tlast");
});

test("a replacement that can't apply refuses every file and says which and why", () => {
  const { demos, repo, home } = setup();
  put(join(demos, "a"), "x\nx\ny\n");
  const call = (file: object) => () => proposeFiles(repo, [{ path: "~/demos/ok", content: "fine" }, file], home);
  const path = "~/demos/a";
  expect(call({ path, replacements: [{ find: "z", replace: "" }] })).toThrow(
    `${demos}/a: replacement 1 of 1 failed: its find is missing`,
  );
  expect(
    call({
      path,
      replacements: [
        { find: "y", replace: "Y" },
        { find: "x", replace: "" },
      ],
    }),
  ).toThrow(`${demos}/a: replacement 2 of 2 failed: its find is repeated`);
  expect(call({ path: "~/demos/none", replacements: [{ find: "x", replace: "" }] })).toThrow(
    "doesn't exist, so there's nothing to replace in it. Send content",
  );
  expect(call({ path, content: "x", replacements: [{ find: "y", replace: "" }] })).toThrow("not both");
  expect(call({ path })).toThrow("one of the two");
  for (const replacements of [[], "y", [{ find: "", replace: "a" }], [{ find: "y" }]])
    expect(call({ path, replacements })).toThrow("replacements must be a list");
  expect(read(join(demos, "a"))).toBe("x\nx\ny\n");
  expect(existsSync(join(demos, "ok"))).toBe(false);
});

test("a refused path says nothing about what's in the file", () => {
  const { out, repo, home } = setup();
  put(join(out, "secret"), "token");
  const why = (find: string) => {
    try {
      proposeFiles(repo, [{ path: join(out, "secret"), replacements: [{ find, replace: "" }] }], home);
    } catch (e) {
      return (e as Error).message;
    }
  };
  expect(why("token")).toContain("isn't inside");
  expect(why("token")).toBe(why("absent"));
});

test("a file that changed after a replacement's diff is left alone", () => {
  const { demos, repo, home, answer } = setup();
  put(join(demos, "a"), "one\n");
  savePendingFiles(repo, {
    files: proposeFiles(repo, [{ path: "~/demos/a", replacements: [{ find: "one", replace: "two" }] }], home).files,
    question: "q1",
  });
  put(join(demos, "a"), "one\nmore\n");
  expect(answer()).toStartWith("Orbit wrote nothing");
  expect(read(join(demos, "a"))).toBe("one\nmore\n");
});

// The tool and the chat, over a real runtime with a fake agent.
async function chat() {
  const s = setup();
  await $`git init -q -b main`.cwd(s.repo);
  const prompts: string[] = [];
  const open = async () => {
    const r = await startRuntime({
      cwd: s.repo,
      demo: false,
      home: s.home,
      agents: {
        orchestrator: async () => ({
          images: true,
          async prompt(t: string) {
            prompts.push(t);
          },
          async cancel() {},
          close() {},
        }),
      },
    });
    running.push(r);
    await r.ready;
    return r;
  };
  const call = async (r: Runtime, name: string, args: object) =>
    (
      (await createServer(r.engine, new TaskStore(s.repo), "all", undefined, s.home).respond({
        id: 1,
        method: "tools/call",
        params: { name, arguments: args },
      })) as any
    ).result;
  const notices = (r: Runtime) => r.model.state.items.flatMap((i) => (i.kind === "notice" ? [i.text] : []));
  return { ...s, prompts, open, call, notices };
}

test("write_files asks one plan question, and a yes writes the files and tells the chat and the orchestrator", async () => {
  const c = await chat();
  const r = await c.open();
  const files = [
    { path: "~/demos/a.lua", content: "a\n" },
    { path: "~/demos/b.lua", content: "b\n" },
  ];
  const res = await c.call(r, "write_files", { files });
  expect(res.isError).toBeUndefined();
  expect(r.model.state.plan!.text).toEndWith("\na) Yes, write it\nb) No, leave it");
  expect(readdirSync(c.demos)).toEqual([]);
  const again = await c.call(r, "write_files", { files });
  expect(again.isError).toBe(true);
  expect(again.content[0].text).toContain("already an open plan question");

  void r.say("a");
  await pollUntil(() => c.prompts.length === 1);
  const line = `Orbit wrote ${c.demos}/a.lua, ${c.demos}/b.lua.`;
  expect(c.prompts[0]).toContain(`[Orbit] ${line}`);
  expect(c.notices(r)).toContain(line);
  expect(read(join(c.demos, "b.lua"))).toBe("b\n");
});

test("the chat says once at launch that writeFolders has a new name", async () => {
  const c = await chat();
  put(join(c.home, ".config/orbit/config.json"), '{"writeFolders":["~/demos","~/more"]}');
  const r = await c.open();
  expect(c.notices(r).filter((t) => t.includes("writeFolders is now orchestrator.editableFolders"))).toHaveLength(1);
});

test("a refused write_files asks nothing", async () => {
  const c = await chat();
  const r = await c.open();
  const res = await c.call(r, "write_files", {
    files: [
      { path: "~/demos/a", content: "x" },
      { path: "~/no", content: "x" },
    ],
  });
  expect(res.isError).toBe(true);
  expect(r.model.state.plan).toBeUndefined();
  expect(pendingFiles(c.repo)).toBeUndefined();
});

test("files waiting on the user survive a restart, and a yes after it writes them", async () => {
  const c = await chat();
  const first = await c.open();
  await c.call(first, "write_files", { files: [{ path: "~/demos/a", content: "x" }] });
  first.stop();
  const r = await c.open();
  await pollUntil(() => !!r.model.state.plan);
  void r.say("yes");
  await pollUntil(() => c.prompts.length === 1);
  expect(read(join(c.demos, "a"))).toBe("x");
});

test("close_question clears the waiting files and writes nothing", async () => {
  const c = await chat();
  const r = await c.open();
  await c.call(r, "write_files", { files: [{ path: "~/demos/a", content: "x" }] });
  const closed = await c.call(r, "close_question", { reason: "You changed your mind." });
  expect(closed.content[0].text).toContain("Orbit wrote nothing");
  expect(pendingFiles(c.repo)).toBeUndefined();
  expect(readdirSync(c.demos)).toEqual([]);
});

test("write_files takes replacements through the tool, and a failed one asks nothing", async () => {
  const c = await chat();
  const r = await c.open();
  put(join(c.demos, "a"), "one\ntwo\n");
  const change = (find: string) =>
    c.call(r, "write_files", { files: [{ path: "~/demos/a", replacements: [{ find, replace: "TWO" }] }] });
  const missing = await change("three");
  expect(missing.isError).toBe(true);
  expect(missing.content[0].text).toContain("is missing");
  expect(r.model.state.plan).toBeUndefined();
  expect(pendingFiles(c.repo)).toBeUndefined();

  expect((await change("two")).isError).toBeUndefined();
  expect(r.model.state.plan!.text).toContain("-two\n+TWO");
  void r.say("a");
  await pollUntil(() => c.prompts.length === 1);
  expect(read(join(c.demos, "a"))).toBe("one\nTWO\n");
});
