// Only the orchestrator's own session can call its tools (ADR 0066).
import { afterAll, expect, test } from "bun:test";
import { mkdtemp } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { serveMcp } from "../src/mcp/server.ts";
import { startRuntime } from "../src/runtime.ts";
import type { SessionMeta } from "../src/supervisor/wire.ts";
import type { Engine } from "../src/tasks/engine.ts";
import { Stages } from "../src/tasks/stages.ts";
import { TaskStore } from "../src/tasks/store.ts";
import { supervisor, until } from "./fixtures/orchestrator.ts";
import { initRepo } from "./repo.ts";

const servers: { stop(): void }[] = [];
afterAll(() => { for (const s of servers) s.stop(); });

async function serve() {
  const repo = await mkdtemp(join(tmpdir(), "orbit-link-"));
  const stages = new Stages();
  const mcp = serveMcp({ stages } as unknown as Engine, new TaskStore(repo));
  servers.push(mcp);
  return { mcp, stages, base: new URL(mcp.agentUrl).origin };
}
const post = async (url: string, method: string, params: object = {}) => {
  const res = await fetch(url, { method: "POST", body: JSON.stringify({ jsonrpc: "2.0", id: 1, method, params }) });
  return { status: res.status, body: (await res.json()) as any };
};

test("a plain POST to /mcp with no token reaches no orchestrator tool", async () => {
  const { base } = await serve();
  for (const path of ["/mcp", "/anything"]) {
    const listed = await post(base + path, "tools/list");
    expect(listed.body.result?.tools.map((t: any) => t.name) ?? []).toEqual([]);
    const called = await post(base + path, "tools/call", { name: "list_tasks", arguments: {} });
    expect(called.body.result).toBeUndefined();
    expect([listed.status, called.status]).toEqual([404, 404]);
  }
});

test("only the open token reaches the tools: a wrong, replaced or closed one, or a stage agent's, is refused", async () => {
  const { mcp, stages, base } = await serve();
  const first = mcp.link.open();
  expect(first.token).toMatch(/^[0-9a-f]{48}$/);
  expect((await post(first.url, "tools/list")).body.result.tools.map((t: any) => t.name)).toContain("create_task");
  const second = mcp.link.open();
  expect(second.token).not.toBe(first.token);
  const grant = stages.open("T1", "implement", "worker");
  const refused = async (url: string) => {
    for (const [method, params] of [["tools/list", {}], ["tools/call", { name: "list_tasks", arguments: {} }]] as const) {
      const r = await post(url, method, params);
      expect([url, r.status, r.body.result]).toEqual([url, 404, undefined]);
    }
  };
  for (const path of ["/mcp", "/mcp/", "/mcp/wrong", `/mcp/${grant.token}`, `/stage/${second.token}`, "/", `/mcp/${second.token}/x`]) await refused(base + path);
  await refused(first.url);
  // A kept session's token opens the same link again.
  expect(mcp.link.open(second.token)).toEqual(second);
  expect((await post(second.url, "tools/list")).status).toBe(200);
  mcp.link.close();
  await refused(second.url);
});

test("/new gives the new session its own link, kept in its meta, and shuts the old one", async () => {
  const dir = await mkdtemp(join(tmpdir(), "orbit-link-"));
  await initRepo(dir);
  const sup = supervisor();
  // No MCP listener in this supervisor, so the runtime serves its own.
  const r = await startRuntime({ cwd: dir, demo: false, home: dir, supervisor: sup.client });
  servers.push(r);
  await r.ready;
  const link = (i: number) => {
    const o = sup.starts[i] as (typeof sup.starts)[number] & { meta: SessionMeta };
    const url = o.mcp!.find((s) => s.name === "orbit")!.url!;
    expect(o.meta.orchestrator!.token).toBe(url.split("/mcp/")[1]!);
    return url;
  };
  const names = async (url: string) => (await post(url, "tools/list")).body.result?.tools.map((t: any) => t.name);
  const first = link(0);
  expect(await names(first)).toContain("create_task");
  r.newCommand();
  await until(() => sup.starts.length === 2);
  await r.ready;
  const second = link(1);
  expect(second).not.toBe(first);
  expect(await names(second)).toContain("create_task");
  expect((await post(first, "tools/call", { name: "list_tasks", arguments: {} })).status).toBe(404);
});
