import { expect, test } from "bun:test";
import { mkdtemp } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Knowledge } from "../src/knowledge.ts";
import { createServer } from "../src/mcp/server.ts";
import { TaskStore } from "../src/tasks/store.ts";
import type { Engine } from "../src/tasks/engine.ts";

const fresh = async () => { const repo = await mkdtemp(join(tmpdir(), "ratchet-")); return { repo, k: new Knowledge(repo) }; };

test("a note is a markdown file that can be listed, searched and read", async () => {
  const { repo, k } = await fresh();
  const name = await k.add({ kind: "finding", title: "Tests need the dev server", body: "Run `bun dev` first or src/api.test.ts hangs.", by: "T1" });
  expect(name).toBe("finding-tests-need-the-dev-server.md");
  expect(await Bun.file(join(repo, ".ratchet/state/knowledge", name)).text()).toContain("# Tests need the dev server\n\n- Kind: finding\n- By: T1");
  await k.add({ kind: "flaky-test", title: "Upload test", body: "Fails about one run in ten on CI." });
  expect((await k.list()).map((e) => e.kind).sort()).toEqual(["finding", "flaky-test"]);
  expect((await k.list("flaky-test")).map((e) => e.title)).toEqual(["Upload test"]);
  const hits = await k.search("dev server");
  expect(hits.map((h) => h.name)).toEqual([name]);
  expect(hits[0]!.snippet).toContain("src/api.test.ts");
  expect(await k.search("dev server", "decision")).toEqual([]);
  expect(await k.search("dev nonsense")).toEqual([]);
  expect(await k.read(name)).toContain("hangs");
});

test("a repeated title gets its own file, and reads can't leave the folder", async () => {
  const { k } = await fresh();
  const a = await k.add({ kind: "decision", title: "Use tabs", body: "a" });
  const b = await k.add({ kind: "decision", title: "Use tabs", body: "b" });
  expect([a, b]).toEqual(["decision-use-tabs.md", "decision-use-tabs-2.md"]);
  expect(await k.read("../task.json")).toBeUndefined();
  expect(await k.read("nope")).toBeUndefined();
  expect(await new Knowledge("/nonexistent-ratchet").list()).toEqual([]);
});

async function server(scope: "all" | "knowledge") {
  const { repo } = await fresh();
  const s = createServer({} as Engine, new TaskStore(repo), scope);
  let id = 0;
  const rpc = async (method: string, params: object = {}) => (await s.respond({ id: ++id, method, params })) as any;
  return { rpc, repo };
}
const call = (rpc: any, name: string, args: object) => rpc("tools/call", { name, arguments: args });

test("agents get only the knowledge tools, the orchestrator gets both", async () => {
  const names = async (scope: "all" | "knowledge") => (await (await server(scope)).rpc("tools/list")).result.tools.map((t: any) => t.name);
  expect(await names("knowledge")).toEqual(["knowledge_search", "knowledge_read", "knowledge_add"]);
  expect(await names("all")).toEqual(expect.arrayContaining(["create_task", "list_tasks", "knowledge_search", "knowledge_add"]));
});

test("knowledge_add, search and read work through MCP, and bad input says why", async () => {
  const { rpc } = await server("knowledge");
  expect((await call(rpc, "knowledge_add", { kind: "decision", title: "Use tabs", body: "Tabs, not spaces.", task: "T2" })).result.content[0].text).toBe("Saved as decision-use-tabs.md.");
  expect((await call(rpc, "knowledge_search", { query: "tabs" })).result.content[0].text).toContain("decision-use-tabs.md (decision): Use tabs");
  expect((await call(rpc, "knowledge_read", { name: "decision-use-tabs.md" })).result.content[0].text).toContain("Tabs, not spaces.");
  expect((await call(rpc, "knowledge_read", {})).result.content[0].text).toContain("decision-use-tabs.md");
  expect((await call(rpc, "knowledge_read", { name: "nope" })).result.content[0].text).toContain("There's no note nope");
  expect((await call(rpc, "knowledge_search", { query: "zzz" })).result.content[0].text).toBe("Nothing found.");
  expect((await call(rpc, "knowledge_add", { kind: "gossip", title: "x", body: "y" })).error.message).toContain("kind must be one of");
  expect((await call(rpc, "create_task", { title: "x", brief: "y", owned: [] })).error.message).toContain("unknown tool");
});
