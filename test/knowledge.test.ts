import { expect, test } from "bun:test";
import { join } from "node:path";
import { Knowledge } from "../src/knowledge.ts";
import { createRouter, createServer, OrchestratorLink } from "../src/mcp/server.ts";
import { TaskStore } from "../src/tasks/store.ts";
import type { Engine } from "../src/tasks/engine.ts";
import { Stages } from "../src/tasks/results/stage-tools.ts";
import { tempDir } from "./temp.ts";

const fresh = async () => {
  const repo = tempDir();
  return { repo, k: new Knowledge(repo) };
};

test("a note is a markdown file that can be listed, searched and read", async () => {
  const { repo, k } = await fresh();
  const name = await k.add({
    kind: "finding",
    title: "Tests need the dev server",
    body: "Run `bun dev` first or src/api.test.ts hangs.",
    by: "T1",
  });
  expect(name).toBe("finding-tests-need-the-dev-server.md");
  expect(await Bun.file(join(repo, ".orbit/state/knowledge", name)).text()).toContain(
    "# Tests need the dev server\n\n- Kind: finding\n- By: T1",
  );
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
  expect(await new Knowledge("/nonexistent-orbit").list()).toEqual([]);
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
  const names = async (scope: "all" | "knowledge") =>
    (await (await server(scope)).rpc("tools/list")).result.tools.map((t: any) => t.name);
  expect(await names("knowledge")).toEqual(["knowledge_search", "knowledge_read", "knowledge_add"]);
  expect(await names("all")).toEqual(
    expect.arrayContaining(["create_task", "list_tasks", "knowledge_search", "knowledge_add"]),
  );
});

test("knowledge_add, search and read work through MCP, and bad input says why", async () => {
  const { rpc } = await server("knowledge");
  expect(
    (await call(rpc, "knowledge_add", { kind: "decision", title: "Use tabs", body: "Tabs, not spaces.", task: "T2" }))
      .result.content[0].text,
  ).toBe("Saved as decision-use-tabs.md.");
  expect((await call(rpc, "knowledge_search", { query: "tabs" })).result.content[0].text).toContain(
    "decision-use-tabs.md (decision): Use tabs",
  );
  expect((await call(rpc, "knowledge_read", { name: "decision-use-tabs.md" })).result.content[0].text).toContain(
    "Tabs, not spaces.",
  );
  expect((await call(rpc, "knowledge_read", {})).result.content[0].text).toContain("decision-use-tabs.md");
  expect((await call(rpc, "knowledge_read", { name: "nope" })).result.content[0].text).toContain(
    "There's no note nope",
  );
  expect((await call(rpc, "knowledge_search", { query: "zzz" })).result.content[0].text).toBe("Nothing found.");
  expect((await call(rpc, "knowledge_add", { kind: "gossip", title: "x", body: "y" })).error.message).toContain(
    "kind must be one of",
  );
  expect((await call(rpc, "create_task", { title: "x", brief: "y", owned: [] })).error.message).toContain(
    "unknown tool",
  );
});

test("knowledge_read returns the saving-knowledge skill on every route, in a repo without it, and doesn't list it as a note", async () => {
  const { repo, k } = await fresh();
  const stages = new Stages();
  stages.base = "http://unused";
  const link = new OrchestratorLink();
  link.base = "http://unused";
  const router = createRouter({ stages } as unknown as Engine, new TaskStore(repo), link);
  const grant = stages.open("T1", "implement", "s1");
  const file = await Bun.file(new URL("../prompts/skills/saving-knowledge/SKILL.md", import.meta.url)).text();
  expect(file).toMatch(/^---\nname: saving-knowledge\ndescription: .+\n---\n/);
  await k.add({ kind: "finding", title: "Saving knowledge", body: "A real note." });
  for (const path of [new URL(link.open().url).pathname, `/stage/${grant.token}`, "/knowledge"]) {
    const read = async (args: object) =>
      (
        (
          await router.handle(path, {
            id: 1,
            method: "tools/call",
            params: { name: "knowledge_read", arguments: args },
          })
        ).body as any
      ).result.content[0].text as string;
    const body = await read({ name: "saving-knowledge" });
    expect(body).toStartWith("# Saving knowledge\n");
    expect(file).toEndWith(body);
    expect(body).not.toContain("description:");
    expect(body.length).toBeLessThan(3000);
    for (const place of [
      "`knowledge_add`",
      "level `project`",
      "level `global`",
      "Nowhere",
      "If you don't have `update_memory`",
    ])
      expect(body).toContain(place);
    expect(await read({})).toBe("finding-saving-knowledge.md (finding): Saving knowledge");
    expect(await read({ name: "finding-saving-knowledge" })).toContain("A real note.");
  }
});

test("knowledge_add and update_memory say to read saving-knowledge before the first save", async () => {
  const tools = (await (await server("all")).rpc("tools/list")).result.tools;
  for (const name of ["knowledge_add", "update_memory"])
    expect(tools.find((t: any) => t.name === name).description).toContain(
      "Before you first save in a session, read saving-knowledge with knowledge_read",
    );
});
