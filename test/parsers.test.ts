import { createHash } from "node:crypto";
import { existsSync } from "node:fs";
import { readdir, readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { expect, onTestFinished, test } from "bun:test";
import { pathToFiletype, TreeSitterClient } from "@opentui/core";
import { flushLog, initLog, stopLog } from "../src/log.ts";
import { createParsers, grammars, type Grammar, type Highlighter } from "../src/tui/parsers.ts";
import { tempDir } from "./temp.ts";

const sum = (s: string) => createHash("sha256").update(s).digest("hex");
const list: Record<string, Grammar> = {
  lua: { repo: "o/tree-sitter-lua", tag: "v1", wasm: sum("wasm"), highlights: sum("query") },
};
const files = { ".wasm": "wasm", ".scm": "query" };

/** Parsers in a new folder, with a fake network and a fake client, and what each was asked. */
async function setup(
  o: { dir?: string; serve?: Record<string, string | number>; list?: Record<string, Grammar> } = {},
) {
  const dir = o.dir ?? join(tempDir("orbit-parsers-"), "_assets");
  const urls: string[] = [];
  const added: Parameters<Highlighter["addFiletypeParser"]>[0][] = [];
  const get = (async (url: string) => {
    urls.push(url);
    const body = Object.entries(o.serve ?? files).find(([end]) => url.endsWith(end))![1];
    return typeof body === "number" ? new Response("no", { status: body }) : new Response(body);
  }) as unknown as typeof fetch;
  const client: Highlighter = {
    initialize: async () => {},
    addFiletypeParser: (p) => void added.push(p),
    highlightOnce: async () => ({}),
  };
  return {
    dir,
    urls,
    added,
    client,
    parsers: createParsers(dir, { list: o.list ?? list, fetch: get, client: () => client }),
  };
}
const kept = async (dir: string) =>
  (await readdir(dir, { recursive: true, withFileTypes: true }))
    .filter((f) => f.isFile())
    .map((f) => f.name)
    .sort();

test("the list has the 12 languages, each pinned to a tag and two checksums, under names OpenTUI gives", () => {
  expect(Object.keys(grammars).sort()).toEqual([
    "bash",
    "c",
    "css",
    "go",
    "html",
    "java",
    "json",
    "lua",
    "python",
    "ruby",
    "rust",
    "yaml",
  ]);
  for (const g of Object.values(grammars)) {
    expect(g.repo).toMatch(/^(tree-sitter|tree-sitter-grammars)\/tree-sitter-[a-z]+$/);
    expect(g.tag).toMatch(/^v\d+\.\d+\.\d+$/);
    for (const s of [g.wasm, g.highlights]) expect(s).toMatch(/^[0-9a-f]{64}$/);
  }
  for (const [path, type] of [
    ["a.sh", "bash"],
    ["a.zsh", "bash"],
    ["a.h", "c"],
    ["a.yml", "yaml"],
    ["a.py", "python"],
    ["a.rs", "rust"],
    ["a.rb", "ruby"],
  ] as const)
    expect(pathToFiletype(path)).toBe(type);
});

test("a language's two files come from its release's tag, are kept and reach the client", async () => {
  const t = await setup();
  expect(await t.parsers("lua")).toBe(t.client);
  expect(t.urls.sort()).toEqual([
    "https://github.com/o/tree-sitter-lua/releases/download/v1/tree-sitter-lua.wasm",
    "https://raw.githubusercontent.com/o/tree-sitter-lua/v1/queries/highlights.scm",
  ]);
  const folder = join(t.dir, "tree-sitter-lua-v1");
  expect(t.added).toEqual([
    {
      filetype: "lua",
      wasm: join(folder, "tree-sitter-lua.wasm"),
      queries: { highlights: [join(folder, "highlights.scm")] },
    },
  ]);
  // No half-written file is left behind.
  expect(await kept(t.dir)).toEqual(["highlights.scm", "tree-sitter-lua.wasm"]);
});

test("diffs that need a language at once share one download, and a later start makes no request", async () => {
  const t = await setup();
  await Promise.all([t.parsers("lua"), t.parsers("lua"), t.parsers("lua")]);
  await t.parsers("lua");
  expect(t.urls).toHaveLength(2);
  expect(t.added).toHaveLength(1);
  const next = await setup({ dir: t.dir });
  expect(await next.parsers("lua")).toBe(next.client);
  expect(next.urls).toEqual([]);
  expect(next.added).toEqual(t.added);
});

test("a language that isn't in the list makes no request and writes nothing", async () => {
  const t = await setup();
  for (const type of ["perl", "toString", "__proto__"]) expect(await t.parsers(type)).toBeUndefined();
  expect(t.urls).toEqual([]);
  expect(existsSync(t.dir)).toBe(false);
});

for (const [what, serve] of [
  ["parser", { ".wasm": "other", ".scm": "query" }],
  ["query", { ".wasm": "wasm", ".scm": "other" }],
] as const) {
  test(`a ${what} with the wrong checksum is neither kept nor used`, async () => {
    const t = await setup({ serve });
    expect(await t.parsers("lua")).toBeUndefined();
    expect(t.added).toEqual([]);
    // Only the file that matched is there.
    expect(await kept(t.dir)).toEqual([what === "parser" ? "highlights.scm" : "tree-sitter-lua.wasm"]);
  });
}

test("a kept file that no longer matches its checksum is downloaded again before it's used", async () => {
  const t = await setup();
  await t.parsers("lua");
  const wasm = join(t.dir, "tree-sitter-lua-v1/tree-sitter-lua.wasm");
  await writeFile(wasm, "changed");
  const next = await setup({ dir: t.dir });
  expect(await next.parsers("lua")).toBe(next.client);
  expect(next.urls).toEqual(["https://github.com/o/tree-sitter-lua/releases/download/v1/tree-sitter-lua.wasm"]);
  expect(await readFile(wasm, "utf8")).toBe("wasm");
});

test("a failed download is logged, isn't tried again until the next start, and then is", async () => {
  const t = await setup({ serve: { ".wasm": 404, ".scm": "query" } });
  const file = join(t.dir, "../log.jsonl");
  initLog(t.dir, {}, file);
  onTestFinished(stopLog);
  expect(await t.parsers("lua")).toBeUndefined();
  const asked = t.urls.length;
  expect(await t.parsers("lua")).toBeUndefined();
  expect(t.urls).toHaveLength(asked);
  flushLog();
  const lines = (await readFile(file, "utf8"))
    .trim()
    .split("\n")
    .map((l) => JSON.parse(l))
    .filter((l) => l.event === "parser_failed");
  expect(lines).toHaveLength(1);
  expect(lines[0]).toMatchObject({ src: "tui", filetype: "lua" });
  expect(lines[0].error).toContain("404");
  const next = await setup({ dir: t.dir });
  expect(await next.parsers("lua")).toBe(next.client);
});

test("Python's word operators are moved to the keyword group, by a query of Orbit's own after the grammar's", async () => {
  const extraQuery = grammars.python!.extraQuery!;
  for (const word of ["and", "or", "not", "in", "is", "is not", "not in"]) expect(extraQuery).toContain(`"${word}"`);
  expect(extraQuery).toEndWith("@keyword.operator\n");
  const t = await setup({ list: { python: { ...list.lua!, extraQuery } } });
  await t.parsers("python");
  const queries = t.added[0]!.queries.highlights;
  expect(await Promise.all(queries.map((q) => readFile(q, "utf8")))).toEqual(["query", extraQuery]);
});

test("the group from a query of Orbit's own comes last, so it wins", async () => {
  // JavaScript's parser, which OpenTUI ships, stands in for a downloaded one. It tags = as @operator.
  const assets = join(import.meta.resolve("@opentui/core").replace("file://", ""), "../assets/javascript");
  const wasm = await readFile(join(assets, "tree-sitter-javascript.wasm")),
    query = await readFile(join(assets, "highlights.scm"));
  const hash = (b: Uint8Array) => createHash("sha256").update(b).digest("hex");
  const root = tempDir("orbit-parsers-");
  const client = new TreeSitterClient({ dataPath: join(root, "data") });
  onTestFinished(() => client.destroy());
  const parsers = createParsers(join(root, "_assets"), {
    list: {
      python: {
        repo: "o/tree-sitter-python",
        tag: "v1",
        wasm: hash(wasm),
        highlights: hash(query),
        extraQuery: `"=" @keyword.operator`,
      },
    },
    fetch: (async (url: string) => new Response(url.endsWith(".wasm") ? wasm : query)) as unknown as typeof fetch,
    client: () => client,
  });
  const r = await (await parsers("python"))!.highlightOnce("a = 1", "python");
  expect(r.highlights!.filter(([from]) => from === 2).map((h) => h[2])).toEqual(["operator", "keyword.operator"]);
});
