// A task's owned paths as the sandbox reads them, against isOwned. srt's own pattern reader says what it would allow.
import { expect, test } from "bun:test";
import { join } from "node:path";
import { globToRegex } from "@anthropic-ai/sandbox-runtime/dist/sandbox/glob-pattern.js";
import { DANGEROUS_FILES, getDangerousDirectories } from "@anthropic-ai/sandbox-runtime/dist/sandbox/sandbox-utils.js";
import { wrapCommandWithSandboxMacOS } from "@anthropic-ai/sandbox-runtime/dist/sandbox/macos-sandbox-utils.js";
import { testGlobs } from "../src/config/autonomy.ts";
// @ts-expect-error A node preload in plain JavaScript, with no types.
import { withFolders } from "../src/sandbox/new-folders.mjs";
import { isOwned } from "../src/guard/owned.ts";
import { cantOpen, ownedPolicy } from "../src/sandbox/owned-policy.ts";
import { ALWAYS_SHUT } from "../src/sandbox/srt.ts";

// Small letters, because `opens` makes each path small as macOS does.
const cwd = "/code/app/.orbit/state/worktrees/t1";
/** Whether the policy opens a file. macOS makes both the path and the pattern small on a disk that ignores case. */
function opens(owned: string[]) {
  const rules = ownedPolicy(cwd, owned).write.map((w) =>
    typeof w === "string" ? new RegExp(globToRegex(w)) : w.path.toLowerCase(),
  );
  return (file: string) => {
    const at = join(cwd, file).toLowerCase();
    return rules.some((r) => (typeof r === "string" ? at === r || at.startsWith(r + "/") : r.test(at)));
  };
}
const makes = (owned: string[]) => {
  const all = ownedPolicy(cwd, owned).folders.map((f) => new RegExp(f));
  return (dir: string) => all.some((r) => r.test(join(cwd, dir)));
};
const pick = (owned: string[], files: string[]) => files.filter(opens(owned));

const files = [
  "src",
  "src/a.ts",
  "src/b.ts",
  "src/_x.ts",
  "src/app",
  "src/app/x.ts",
  "src/app/deep/y.ts",
  "src/apple.ts",
  "src/a/x.ts",
  "src/b/x.ts",
  "src/c/x.ts",
  "src/a/n/x.ts",
  "lib/a.ts",
  "lib/x/a.ts",
  "lib/x/a.js",
  "docs/a.md",
  "docs/n/a.md",
  "app/[slug]/page.tsx",
  "app/s/page.tsx",
  "app/slug/page.tsx",
  "app/[slug]/other.tsx",
  "__tests__/a.ts",
  "x/__tests__/a/b.ts",
  "x/other.ts",
  "a.test.ts",
  "x/y/a.test.ts",
  "test/a",
  "tests.ts",
  "package.json",
  "{a}.ts",
  ".env",
  ".git/config",
  "é.ts",
];

test("every pattern opens just what isOwned allows", () => {
  const patterns = [
    "src/app",
    "src/app/",
    "src/a.ts",
    "app/[slug]/page.tsx",
    "app/[slug]/*.tsx",
    "{a}.ts",
    "src/**",
    "src/**/*.ts",
    "lib/**/*.ts",
    "docs/*.md",
    "**",
    "*",
    "**/*",
    "*.ts",
    "src/{a,b}/*.ts",
    "{src/{a,c},lib}/**",
    "src/[!a]*.ts",
    "src/[^a]*.ts",
    "src/[ab]/*.ts",
    "src/[a-b]*.ts",
    "s**c/a.ts",
    "src/a**",
    "*{a,*}",
    "?rc/*.ts",
    "\\{a\\}*",
    // Nothing: no real path looks like these.
    "./src/app",
    "./src/*",
    "../*",
    "/src/*",
    "src//*",
    "src/*/",
    "",
    ...testGlobs,
  ];
  for (const p of patterns)
    expect([p, pick([p], files)]).toEqual([
      p,
      files.filter((f) => isOwned(cwd, f, [p])).filter((f) => p !== "?rc/*.ts" || !f.startsWith("é")),
    ]);
});

test("where srt reads a pattern its own way, the policy still means what isOwned does", () => {
  // srt drops the last /** and then matches the folder alone.
  expect(pick(["**/__tests__/**"], files)).toEqual(["__tests__/a.ts", "x/__tests__/a/b.ts"]);
  // It reads braces as text, and `!` as one of the letters.
  expect(pick(["src/{a,b}/*.ts"], files)).toEqual(["src/a/x.ts", "src/b/x.ts"]);
  expect(pick(["src/[!a]*.ts"], files)).toEqual(["src/b.ts", "src/_x.ts"]);
  // With no `*`, brackets are a name.
  expect(pick(["app/[slug]/page.tsx"], files)).toEqual(["app/[slug]/page.tsx"]);
  // Case alone can differ.
  expect(opens(["src/app"])("SRC/APP/x")).toBe(true);
  expect(opens(["docs/*.md"])("docs/A.MD")).toBe(true);
  // A repo's own folder can have a pattern's characters in its name.
  expect(
    ownedPolicy("/code/[a]*", ["src/*.ts"]).write.map((w) =>
      new RegExp(globToRegex(w as string)).test("/code/[a]*/src/x.ts"),
    ),
  ).toEqual([true]);
  expect(
    ownedPolicy("/code/[a]*", ["src/*.ts"]).write.map((w) =>
      new RegExp(globToRegex(w as string)).test("/code/ab/src/x.ts"),
    ),
  ).toEqual([false]);
});

test("a set opens no character that isOwned refuses, whether or not case counts", () => {
  const ascii = Array.from({ length: 95 }, (_, i) => String.fromCharCode(32 + i)).filter((c) => c !== "/");
  /** The characters a set opens. Folding both sides is macOS, and folding neither is a disk where case counts. */
  const opened = (set: string, flags: string) => {
    const rules = ownedPolicy(cwd, [`src/${set}*.ts`]).write.map((w) => new RegExp(globToRegex(w as string), flags));
    return ascii.filter((c) => rules.some((r) => r.test(`${cwd}/src/${c}.ts`)));
  };
  const said = (set: string, c: string) =>
    [c.toLowerCase(), c.toUpperCase()].map((x) => isOwned(cwd, `src/${x}.ts`, [`src/${set}*.ts`]));
  const sets = [
    "[a,-]",
    "[+.-]",
    "[!a]",
    "[!A]",
    "[@[]",
    "[@Z[]",
    "[,-]",
    "[-a]",
    "[--/]",
    "[!-]",
    "[!,.]",
    "[^+.-]",
    "[!@[]",
    "[]^-]",
    "[!]]",
    "[ ~-]",
    "[\\\\-]",
    "[^_]",
    "[!^]",
    "[_^]",
  ];
  // Every pair and triple of the characters that mean something in a set or sit beside the capitals.
  const odd = ["-", "a", "z", "M", "@", "[", "`", ",", ".", "^", "_", "+", "0"];
  for (const x of odd)
    for (const y of odd)
      for (const z of ["", ...odd])
        for (const not of ["", "!"]) {
          // Not one that isOwned reads as a range, which the sets above and the next test have.
          if (y === "-" && z) continue;
          if (x !== "^") sets.push(`[${not}${x}${y}${z}]`);
        }
  for (const set of sets)
    for (const flags of ["", "i"]) {
      // A set that leaves a letter out leaves out both cases of it.
      const over = opened(set, flags).filter((c) => {
        const [low, up] = said(set, c);
        return /^\[[!^]/.test(set) ? !(low && up) : !(low || up);
      });
      expect([set, flags, over]).toEqual([set, flags, []]);
    }
  // And they aren't just shut.
  expect(opened("[a,-]", "i")).toEqual([",", "-", "A", "a"]);
  expect(opened("[+.-]", "")).toEqual(["+", "-", "."]);
  expect(opened("[!a]", "i")).toEqual(ascii.filter((c) => c.toLowerCase() !== "a"));
});

test("random patterns never open a file that isOwned refuses", () => {
  // The same patterns each time.
  let seed = 7;
  const of = <T>(list: T[]) => list[(seed = (seed * 1103515245 + 12345) % 2147483648) % list.length]!;
  const parts = [
    "a",
    "b",
    "*",
    "**",
    "?",
    "[a]",
    "[!a]",
    "[a-c]",
    "[^b-]",
    "[]a]",
    "[!0-9]",
    "[A-C]",
    "[!B]",
    "{a,b}",
    "{a,*}",
    "{a/b,**}",
    "\\*",
    "/",
    "/",
    "/",
    ".",
    "*.ts",
    "[slug]",
    "{b,[!a]}",
    "-",
    "@",
  ];
  const letters = ["a", "b", "c", "B", "/", "/", ".", "-", "x.ts", "*", "]", "[", "0", "@", "é", "_"];
  let both = 0;
  for (let n = 0; n < 4000; n++) {
    const p = Array.from({ length: 1 + (n % 6) }, () => of(parts)).join(""),
      open = opens([p]);
    for (let i = 0; i < 25; i++) {
      const f = Array.from({ length: 1 + (i % 5) }, () => of(letters))
        .join("")
        .replace(/\/+/g, "/")
        .replace(/^\/|\/$/g, "");
      // isOwned takes a name that starts with two dots for one outside the worktree.
      if (!f || f.startsWith("..") || f.split("/").includes(".") || f.split("/").includes("..") || !open(f)) continue;
      const allowed = [f, f.toLowerCase(), f.toUpperCase()].some(
        (x) => isOwned(cwd, x, [p]) || isOwned(cwd, x, [p.toLowerCase()]),
      );
      expect([p, f, allowed]).toEqual([p, f, true]);
      both++;
    }
  }
  expect(both).toBeGreaterThan(1000);
});

test("a new folder can be made only where an owned file could be", () => {
  const glob = makes(["lib/**/*.ts"]);
  expect(["lib", "lib/new", "lib/new/deep", "other", "src/lib"].filter(glob)).toEqual([
    "lib",
    "lib/new",
    "lib/new/deep",
  ]);
  expect(["x", "x/__tests__"].filter(makes(["**/__tests__/**"]))).toEqual(["x", "x/__tests__"]);
  // The folders on the way to an owned file that has none yet.
  expect(["app", "app/[id]", "app/i", "app/[id]/page.tsx", "docs"].filter(makes(["app/[id]/page.tsx"]))).toEqual([
    "app",
    "app/[id]",
  ]);
  expect(["src/a", "src/c"].filter(makes(["src/{a,b}/*.ts"]))).toEqual(["src/a"]);
  // The file itself isn't open: `lib/new` as a file isn't owned.
  expect(opens(["lib/**/*.ts"])("lib/new")).toBe(false);
});

test("the rule for new folders goes into the policy srt really writes, and fails closed when srt's changes", () => {
  const wrapped = wrapCommandWithSandboxMacOS({
    command: "true",
    needsNetworkRestriction: true,
    readConfig: { denyOnly: [] },
    writeConfig: { allowOnly: ["/it's/src"], denyWithinAllow: [] },
  } as never) as unknown as string;
  const rule = (command: string) =>
    Bun.spawnSync([
      "sh",
      "-c",
      `printf %s ${command.slice(command.indexOf("-p ") + 3, command.lastIndexOf(" -c true"))}`,
    ]).stdout.toString();
  const policy = rule(withFolders(wrapped, ["^/it's/lib/.*$"]));
  expect(policy).toContain(
    `\n; File write\n(allow file-write-create (require-all (vnode-type DIRECTORY) (require-any (regex "^/it's/lib/.*$"))))\n(allow file-write*`,
  );
  // What the policy shuts comes later, and the last rule wins.
  expect(policy.indexOf("vnode-type DIRECTORY")).toBeLessThan(policy.lastIndexOf("(deny file-write*"));
  expect(withFolders(wrapped, [])).toBe(wrapped);
  expect(withFolders("sandbox-exec -p 'something else'", ["^/x$"])).toBe("sandbox-exec -p 'something else'");
});

test("owned paths the sandbox never opens are named, and Orbit's list of those is srt's own", () => {
  expect(
    cantOpen([
      "src/**",
      ".vscode/",
      "pkg/.mcp.json",
      ".vscode/*.json",
      ".claude/commands/x.md",
      "!src/**",
      "**",
      ".claude/settings.json",
      "docs/vscode.md",
    ]),
  ).toEqual([".vscode/", "pkg/.mcp.json", ".vscode/*.json", ".claude/commands/x.md", "!src/**"]);
  expect([...ALWAYS_SHUT].sort()).toEqual([...DANGEROUS_FILES, ...getDangerousDirectories(), ".git"].sort());
});
