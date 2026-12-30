import { afterEach, expect, test } from "bun:test";
import { serveSupervisorMcp, type McpCall } from "../src/supervisor/mcp.ts";

const servers: { stop(): void }[] = [];
afterEach(() => {
  for (const s of servers.splice(0)) s.stop();
});

function setup(holdMs?: number) {
  const mcp = serveSupervisorMcp({ holdMs });
  servers.push(mcp);
  mcp.open("/mcp");
  const post = (id: number | undefined, method = "tools/call", path = "/mcp") =>
    fetch(mcp.url + path, { method: "POST", body: JSON.stringify({ jsonrpc: "2.0", id, method }) });
  /** A client that keeps what it's sent. */
  const client = () => {
    const calls: McpCall[] = [];
    mcp.attach((c) => calls.push(c));
    return calls;
  };
  return { mcp, post, client };
}

async function until(check: () => boolean) {
  for (let i = 0; i < 200 && !check(); i++) await Bun.sleep(5);
  expect(check()).toBe(true);
}

/** Posts calls one at a time and waits for each to arrive, so their order is known. None should be delivered yet. */
async function hold(post: ReturnType<typeof setup>["post"], ids: number[]) {
  const responses: Promise<Response>[] = [];
  for (const id of ids) {
    responses.push(post(id));
    await Bun.sleep(20);
  }
  return responses;
}

const result = (id: number) => ({ jsonrpc: "2.0", id, result: { n: id } });
const failed = (id: number, text: string) => ({
  jsonrpc: "2.0",
  id,
  result: { content: [{ type: "text", text }], isError: true },
});

test("an unopened or closed path gets 404, with or without a client", async () => {
  const { mcp, post, client } = setup();
  const denied = async (path: string) => {
    const r = await post(3, "ping", path);
    expect(r.status).toBe(404);
    expect(await r.json()).toMatchObject({ id: 3, error: { code: -32001 } });
  };
  await denied("/stage/nope");
  client();
  mcp.ready();
  await denied("/stage/nope");
  mcp.open("/stage/a");
  mcp.close("/stage/a");
  await denied("/stage/a");
});

test("closing a path answers its held calls with 404", async () => {
  const { mcp, post, client } = setup();
  const [response] = await hold(post, [1]);
  mcp.close("/mcp");
  expect((await response!).status).toBe(404);
  const calls = client();
  mcp.ready();
  expect(calls).toEqual([]);
});

test("non-POST gets 405 and bad JSON gets 400", async () => {
  const { mcp } = setup();
  const get = await fetch(mcp.url + "/mcp");
  expect(get.status).toBe(405);
  expect(get.headers.get("Allow")).toBe("POST");
  const bad = await fetch(mcp.url + "/mcp", { method: "POST", body: "{nope" });
  expect(bad.status).toBe(400);
  expect(await bad.json()).toMatchObject({ error: { code: -32700 } });
});

test("a call goes to a ready client as mcp.call, and its reply answers the request", async () => {
  const { mcp, post, client } = setup();
  const calls = client();
  mcp.ready();
  const response = post(1);
  await until(() => calls.length === 1);
  expect(calls[0]).toEqual({
    kind: "mcp.call",
    id: expect.any(String),
    path: "/mcp",
    message: { jsonrpc: "2.0", id: 1, method: "tools/call" },
  });
  mcp.reply(calls[0]!.id, result(1));
  expect(await (await response).json()).toEqual(result(1));

  const empty = post(2);
  await until(() => calls.length === 2);
  mcp.reply(calls[1]!.id);
  expect((await empty).status).toBe(202);
});

test("a notification gets 202 and isn't forwarded", async () => {
  const { mcp, post, client } = setup();
  const calls = client();
  mcp.ready();
  expect((await post(undefined, "notifications/initialized")).status).toBe(202);
  expect(calls).toEqual([]);
});

test("calls are held with no client, before ready and after reloading, then delivered in order", async () => {
  const { mcp, post, client } = setup();
  const answer = async (calls: McpCall[], responses: Promise<Response>[], ids: number[]) => {
    // On a busy machine the last post can reach the server after ready, when it's delivered at once.
    await until(() => calls.length >= ids.length);
    expect(calls.map((c) => (c.message as { id: number }).id)).toEqual(ids);
    for (const c of calls) mcp.reply(c.id, result((c.message as { id: number }).id));
    expect(await Promise.all(responses.map(async (r) => (await r).json()))).toEqual(ids.map(result));
    calls.length = 0;
  };

  const early = await hold(post, [1]);
  const calls = client();
  early.push(...(await hold(post, [2, 3])));
  expect(calls).toEqual([]);
  mcp.ready();
  await answer(calls, early, [1, 2, 3]);

  mcp.reloading();
  const late = await hold(post, [4, 5]);
  expect(calls).toEqual([]);
  mcp.ready();
  await answer(calls, late, [4, 5]);
});

test("a held call times out, as a tool result for tools/call and an error for anything else", async () => {
  const { mcp, post, client } = setup(50);
  const call = await post(1);
  expect(await call.json()).toEqual(failed(1, "Orbit is reloading. Nothing happened. Call this again."));
  const list = (await (await post(2, "tools/list")).json()) as { result?: unknown; error?: { code: number } };
  expect(list.result).toBeUndefined();
  expect(list.error?.code).toBe(-32000);
  const calls = client();
  mcp.ready();
  expect(calls).toEqual([]);
});

test("detaching fails delivered calls at once, never redelivers them, and keeps the URL", async () => {
  const { mcp, post, client } = setup();
  const url = mcp.url;
  const first = client();
  mcp.ready();
  const call = post(1);
  await until(() => first.length === 1);
  const list = post(2, "tools/list");
  await until(() => first.length === 2);
  // A reload still lets the old client answer what it has, so these wait for the detach.
  mcp.reloading();
  mcp.detach();
  expect(await (await call).json()).toEqual(
    failed(1, "Orbit restarted during this call. It may or may not have happened. Check before you call it again."),
  );
  expect(await (await list).json()).toMatchObject({ id: 2, error: { code: -32000 } });

  const next = client();
  mcp.ready();
  expect(next).toEqual([]);
  expect(mcp.url).toBe(url);
  const again = post(3);
  await until(() => next.length === 1);
  mcp.reply(next[0]!.id, result(3));
  expect(await (await again).json()).toEqual(result(3));
});
