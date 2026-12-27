import { expect, test } from "bun:test";
import { mkdtemp } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createRouter } from "../src/mcp/server.ts";
import { TaskStore } from "../src/tasks/store.ts";
import { listDocs, readDoc, searchDocs } from "../src/docs.ts";

const guide = (f: string) => Bun.file(new URL(`../docs/guide/${f}`, import.meta.url)).text();

async function call(name: string, args: Record<string, unknown>) {
  const repo = await mkdtemp(join(tmpdir(), "orbit-docs-"));
  const router = createRouter({ stages: {} } as any, new TaskStore(repo));
  return (await router.handle("/mcp", { id: 1, method: "tools/call", params: { name, arguments: args } })).body as any;
}
const text = (r: any) => r.result.content[0].text as string;

test("docs_search finds a guide from a repo with no docs", async () => {
  const line = (await guide("configuration.md")).split("\n").find((l) => l.length > 40 && !l.startsWith("#") && !l.startsWith("|") && !l.startsWith("`"))!;
  const phrase = line.split(/\s+/).slice(0, 3).join(" ");
  const out = text(await call("docs_search", { query: phrase }));
  expect(out).toContain("docs/guide/configuration.md: ");
  expect(text(await call("docs_search", { query: "zzqxnonsense" }))).toBe("Nothing found.");
});

test("docs_read returns a doc, lists all with no name, and answers plainly for bad names", async () => {
  expect(text(await call("docs_read", { name: "docs/guide/merging.md" }))).toBe(await guide("merging.md"));
  const all = text(await call("docs_read", {})).split("\n");
  expect(all).toContain("README.md");
  expect(all).toContain("docs/guide/configuration.md");
  for (const name of ["nope.md", "../x", "../package.json", "docs/adr/0001.md"]) {
    const r = await call("docs_read", { name });
    expect(r.error).toBeUndefined();
    expect(text(r)).toContain("There's no doc");
  }
});

test("docs come from Orbit's install, not the working directory", async () => {
  const prev = process.cwd();
  process.chdir(await mkdtemp(join(tmpdir(), "orbit-cwd-")));
  try {
    expect(await listDocs()).toContain("README.md");
    expect(await readDoc("README.md")).toContain("Orbit");
    expect((await searchDocs("merge")).length).toBeGreaterThan(0);
  } finally { process.chdir(prev); }
});

test("the docs root is decoded, so an install path with a space still works", async () => {
  const { rootOf } = await import("../src/docs.ts");
  expect(rootOf("file:///Users/a%20b/orbit/src/docs.ts")).toBe("/Users/a b/orbit/");
});

/** Every doc with its text in lower case, as the search reads it. */
const lowerDocs = async () => Promise.all((await listDocs()).map(async (name) => ({ name, text: (await readDoc(name))!.toLowerCase() })));
const names = async (query: string) => (await searchDocs(query)).map((h) => h.name).sort();

test("a word in every doc finds every doc", async () => {
  expect(await names("orbit")).toEqual((await listDocs()).sort());
});

test("a doc with every word beats the docs with only some of them", async () => {
  const words = ["review", "fallback", "usage", "limit"];
  const docs = await lowerDocs();
  const full = docs.filter((d) => words.every((w) => d.text.includes(w))).map((d) => d.name).sort();
  const some = docs.filter((d) => words.some((w) => d.text.includes(w)));
  expect(full).toContain("docs/guide/agents.md");
  expect(some.length).toBeGreaterThan(full.length);
  expect(await names("review fallback usage limit")).toEqual(full);
});

test("words that are only in different docs find the docs with the most of them", async () => {
  // Words found by reading the guides, so a rewrite of one doesn't break the test.
  const docs = (await lowerDocs()).filter((d) => d.name.startsWith("docs/guide/"));
  const all = await lowerDocs();
  const own = docs.map((d) => ({ name: d.name, words: [...new Set(d.text.match(/[a-z]{6,}/g))].filter((w) => all.every((o) => o.name === d.name || !o.text.includes(w))) }));
  const [a, b] = own.filter((d) => d.words.length > 1);
  expect(await names(`${a!.words[0]} ${b!.words[0]}`)).toEqual([a!.name, b!.name].sort());
  expect(await names(`${b!.words[0]} ${a!.words[0]} ${a!.words[1]}`)).toEqual([a!.name]);
  expect(text(await call("docs_search", { query: "zzqxnonsense qqzznothing" }))).toBe("Nothing found.");
});
