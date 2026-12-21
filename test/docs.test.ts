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
