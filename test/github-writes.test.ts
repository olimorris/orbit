// A sandboxed session reads GitHub and changes nothing there (ADR 0076). The rules are judged by srt's own code, with the
// policy and the callback a session gets. Nothing here reaches the network or needs macOS.
import { afterEach, expect, onTestFinished, test } from "bun:test";
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { judgeConnection, refusalOfRequest } from "@anthropic-ai/sandbox-runtime/dist/sandbox/network-rules.js";
import { SandboxRuntimeConfigSchema } from "@anthropic-ai/sandbox-runtime/dist/sandbox/sandbox-config.js";
import { useAddedAgents } from "../src/agents/registry.ts";
import { sandboxLine } from "../src/acp/capability.ts";
import { killAgents, probeAgent, startAgent, type AgentEvent, type SessionOptions } from "../src/acp/session.ts";
import { addedGuard } from "../src/agents/added.ts";
import { reachesGitHub } from "../src/sandbox/github.ts";
import { isQuery, onlyReads } from "../src/sandbox/github-query.mjs";
import { REGISTRIES } from "../src/sandbox/access.ts";
import { sandboxed } from "../src/sandbox/sandbox.ts";
import { checkSandbox } from "../src/sandbox/systems.ts";
import { policyFor } from "./fixtures/policy.ts";
import { flushLog, initLog, stopLog } from "../src/log.ts";
import { onMachine } from "./fixtures/srt.ts";
import { pollUntil } from "./poll.ts";

afterEach(() => {
  killAgents();
  useAddedAgents([]);
});

const temp = () => {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), "orbit-github-")));
  onTestFinished(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
};
const REFUSED = "Orbit lets this session read GitHub, not change it";
const networkFor = (sites: string[] | "any", githubClosed = false) =>
  policyFor({
    needs: { sites: ["model.example"] },
    sites,
    ...(githubClosed ? { githubClosed: "x" } : {}),
    cwd: "/code/app",
  }).network;
const open = networkFor("any");
const refusal = (url: string, init: RequestInit = {}, network = open) =>
  refusalOfRequest(
    { ...network, ruleCallbacks: { holds: (_when: unknown, request: Request) => onlyReads(request) } } as never,
    new Request(url, init),
    {} as never,
  );
const JSON_TYPE = { "content-type": "application/json" };
const graphql = (body: unknown, headers: Record<string, string> = JSON_TYPE, url = "https://api.github.com/graphql") =>
  refusal(url, {
    method: "POST",
    headers,
    body: typeof body === "string" || body instanceof Uint8Array ? (body as string) : JSON.stringify(body),
  });

test("every write to GitHub is refused, whatever the address", async () => {
  const repo = "https://api.github.com/repos/_orbit_/check";
  for (const [method, url] of [
    ["POST", `${repo}/issues/1/comments`],
    ["PUT", `${repo}/pulls/1/merge`],
    ["PATCH", `${repo}/issues/1`],
    ["DELETE", `${repo}/git/refs/heads/a`],
    ["POST", "https://api.github.com/gists"],
    ["POST", "https://gist.github.com/_orbit_"],
    ["POST", "https://uploads.github.com/repos/_orbit_/check/releases/1/assets?name=a"],
    ["POST", "https://github.com/_orbit_/check/git-receive-pack"],
    ["POST", "https://github.com/_orbit_/check.git/git-receive-pack"],
    ["POST", "https://github.com/_orbit_/check/info/lfs/objects/batch"],
    ["POST", "https://github.com/a/b/c/git-upload-pack"],
    ["PUT", "https://ghcr.io/v2/a/b/manifests/latest"],
    ["POST", "https://api.githubcopilot.com/mcp/"],
    ["POST", "https://API.GitHub.com/graphql/x"],
    ["POST", "http://api.github.com/gists"],
    ["POST", "https://api.github.com:8443/gists"],
  ] as const)
    expect([method, url, await refusal(url, { method })]).toEqual([method, url, REFUSED]);
});

test("a GET that asks to be a write, or carries a body, is refused", async () => {
  for (const headers of [
    { "X-HTTP-Method-Override": "PUT" },
    { "X-HTTP-Method": "PUT" },
    { "X-Method-Override": "DELETE" },
    { "content-length": "3" },
    { "transfer-encoding": "chunked" },
  ] as Record<string, string>[])
    expect([headers, await refusal("https://api.github.com/repos/_orbit_/check/pulls/1/merge", { headers })]).toEqual([
      headers,
      REFUSED,
    ]);
});

test("reads of GitHub go through, and so does anything to another site", async () => {
  for (const [method, url] of [
    ["GET", "https://github.com/cli/cli/issues/1"],
    ["GET", "https://api.github.com/repos/cli/cli/issues/1"],
    ["HEAD", "https://github.com/cli/cli"],
    ["GET", "https://raw.githubusercontent.com/cli/cli/trunk/README.md"],
    ["GET", "https://github.com/cli/cli/info/refs?service=git-upload-pack"],
    ["POST", "https://github.com/cli/cli.git/git-upload-pack"],
    ["POST", "https://github.com/cli/cli/git-upload-pack"],
    ["POST", "https://api.githubcopilot.com/chat/completions"],
    ["POST", "https://example.com/graphql"],
    ["DELETE", "https://notgithub.com/a"],
    ["POST", "https://github.com.example.com/a"],
  ] as const)
    expect([method, url, await refusal(url, { method })]).toEqual([method, url, undefined]);
});

test("a GraphQL request goes through only when it's readable and purely a query", async () => {
  const query = 'query($n: Int = 1) { repository(owner: "cli", name: "cli") { issue(number: $n) { title } } }';
  for (const body of [
    { query },
    { query, variables: { n: 1, body: "mutation { x }" }, operationName: null },
    { query: 'query{a(b:"mutation{x}")}' },
  ])
    expect([body, await graphql(body)]).toEqual([body, undefined]);
  expect(await graphql({ query }, { "content-type": "application/json; charset=utf-8" })).toBeUndefined();
  const mutation = "mutation{x}";
  const refused: [string, unknown, Record<string, string>?, string?][] = [
    ["a mutation", { query: mutation }],
    ["one beside a query", { query: `query{a} ${mutation}` }],
    ["one chosen by name", { query: `query A{a} mutation B{x}`, operationName: "B" }],
    ["a batch", [{ query }]],
    ["no query", { variables: {} }],
    ["a query that isn't text", { query: [query] }],
    ["what isn't JSON", "{"],
    ["nothing", ""],
    ["the query given twice", `{"query":${JSON.stringify(mutation)},"query":"query{a}"}`],
    ["the query given twice, once escaped", `{"\\u0071uery":${JSON.stringify(mutation)},"query":"query{a}"}`],
    ["a key it doesn't know", { query, _method: "delete" }],
    [
      "a form",
      { query: "query{a}", variables: { a: `&query=${mutation}` } },
      { "content-type": "application/x-www-form-urlencoded" },
    ],
    ["no type", { query }, {}],
    ["another charset", { query }, { "content-type": "application/json; charset=utf-7" }],
    ["a packed body", { query }, { ...JSON_TYPE, "content-encoding": "gzip" }],
    ["another method", { query }, { ...JSON_TYPE, "x-http-method-override": "PUT" }],
    ["a query in the address too", { query }, JSON_TYPE, `https://api.github.com/graphql?query=${mutation}`],
    [
      "bytes that aren't UTF-8",
      new Uint8Array([...new TextEncoder().encode('{"query":"query{a}","operationName":"'), 0xff, 0x22, 0x7d]),
    ],
    ["more than it reads", { query, variables: { a: "a".repeat(300_000) } }],
  ];
  for (const [what, body, headers, url] of refused)
    expect([what, await graphql(body, headers, url)]).toEqual([what, REFUSED]);
  // With no callback to ask, srt refuses the request.
  expect(
    await refusalOfRequest(
      open as never,
      new Request("https://api.github.com/graphql", {
        method: "POST",
        headers: JSON_TYPE,
        body: JSON.stringify({ query }),
      }),
      {} as never,
    ),
  ).toBeDefined();
});

test("a document is a query only when every operation in it is", () => {
  for (const yes of [
    "{a}",
    "query{a}",
    "query Q{a}",
    "query A{a} query B{b}",
    "fragment F on Issue{title} query{a{...F}}",
    "query{a{...on User{b}}}",
    "# mutation{x}\nquery{a}",
    'query{a(b:"mutation{x}")}',
    'query{a(b:"\\"} mutation{x}")}',
    "query{mutation:a}",
    "query{__schema{mutationType{name}}}",
    "query($a:I={b:{c:1}})@d(e:[1.5e3,-2]){a(b:$a,c:true)}",
    ' , query{a(b:"")}\n',
  ])
    expect([yes, isQuery(yes)]).toEqual([yes, true]);
  for (const no of [
    "",
    "   ",
    "mutation{x}",
    "mutation M{x}",
    "subscription{x}",
    "{a}mutation{x}",
    "query{a}\nmutation{x}",
    "fragment F on Issue{a}",
    "fragment F on Issue{a} mutation{x}",
    "MUTATION{x}",
    "#\rmutation{x}",
    "query{a} # b\nmutation{x}",
    'query{a(b:"")} mutation{x}',
    'query{a(b:"\\\\")} mutation{x} #"',
    "query mutation{x}",
    "query",
    "query{a",
    "query{a}}",
    "type A{a:B}",
    // Where another reader could see something else.
    'query{a(b:"""mutation{x}""")}',
    'query{a(b:"x\ny")}',
    'query{a(b:"x',
    'query{a(b:"\\q")}',
    "query{a} #\u2028mutation{x}",
    "query{a} #\u0085mutation{x}",
    "query{a}\u0000",
    "\ufeffquery{a}",
    "query{a;}",
  ])
    expect([no, isQuery(no)]).toEqual([no, false]);
});

test("a connection that can't be seen into never opens, so ssh and a name that leads to GitHub's address don't either", async () => {
  // srt's proxy refuses what it can't read before any rule is asked. Without that, a name such as `140-82-121-6.nip.io` gets a script to GitHub's API unseen.
  expect(open).toMatchObject({
    tlsTerminate: {},
    refuseOpaqueTunnels: true,
    requireHostMatch: true,
    deniedDomains: ["*:22", "ssh.github.com"],
  });
  // Leaving a site out of HTTPS opening would refuse it, and would never do for GitHub.
  expect(open.tlsTerminate).toEqual({});
  for (const [host, sight] of [
    ["api.github.com", "tunnel"],
    ["github.com", "tunnel"],
    ["api.github.com", "unread"],
  ] as const)
    expect(typeof (await judgeConnection(open as never, host, 443, sight))).toBe("string");
  expect(await judgeConnection(open as never, "api.github.com", 443, "read")).toBeUndefined();
});

test("a session gets the block when it can reach GitHub, by any site or by name, whichever agent has it", () => {
  for (const sites of [
    "any",
    ["github.com"],
    ["api.github.com"],
    ["*.github.com"],
    ["API.GitHub.com"],
    ["raw.githubusercontent.com"],
    ["ghcr.io"],
    ["api.githubcopilot.com"],
    ["a.example", "gist.github.com"],
  ] as const) {
    const network = networkFor(sites as string[] | "any");
    expect([sites, network.denyWrite, network.tlsTerminate]).toEqual([sites, open.denyWrite, {}]);
  }
  for (const sites of [[], ["example.com", "*.example.com"], ["notgithub.com"], ["github.com.example.com"]]) {
    expect([sites, reachesGitHub(sites)]).toEqual([sites, false]);
    expect(networkFor(sites)).toEqual({
      allowedDomains: ["model.example", ...sites],
      deniedDomains: [],
      allowLocalPorts: [],
    });
  }
  // An added agent's own sites count the same.
  const needs = addedGuard({ name: "a", command: ["a"], allowedSites: ["api.github.com"] }).sandbox!;
  expect(policyFor({ needs, cwd: "/code/app" }).network).toMatchObject({
    allowedDomains: ["api.github.com"],
    denyWrite: open.denyWrite,
  });
  // A worker's too. With no such site, it has the registries and no rule.
  const build = { owned: ["src/**"] };
  expect(policyFor({ needs, build, cwd: "/code/app" }).network).toMatchObject({
    allowedDomains: ["api.github.com", ...REGISTRIES],
    denyWrite: open.denyWrite,
  });
  expect(policyFor({ needs: { sites: ["model.example"] }, build, cwd: "/code/app" }).network).toEqual({
    allowedDomains: ["model.example", ...REGISTRIES],
    deniedDomains: [],
    allowLocalPorts: [],
    allowLocalBinding: true,
    allowUnixSockets: ["/t/tmp"],
  });
  // srt takes each policy as it's written, and would refuse to start on one it didn't.
  for (const policy of [
    policyFor({ needs, cwd: "/code/app", hideKeys: true }),
    policyFor({ needs, githubClosed: "x", cwd: "/code/app" }),
  ])
    expect(SandboxRuntimeConfigSchema.safeParse(policy).error).toBeUndefined();
});

for (const [sites, files] of [
  ["any", 3],
  [["github.com"], 2],
  [["example.com"], 0],
] as const) {
  test(`the check passes when each kind of write is refused, with the files a session that reaches ${sites} loads`, async () => {
    onMachine("darwin", "installed");
    const env = { ...process.env },
      reached = sites as string[] | "any";
    expect(await checkSandbox(env, undefined, reached)).toEqual({ works: true });
    const box = sandboxed(["x"], env, { needs: { sites: [] }, sites: reached, cwd: temp(), lock: {} });
    onTestFinished(box.remove);
    // The session can never write what Orbit loads into srt.
    const { filesystem } = JSON.parse(readFileSync(box.command[box.command.indexOf("--settings") + 1]!, "utf8"));
    const held = filesystem.denyWrite.filter((rule: { path?: string }) => rule.path?.endsWith(".mjs"));
    expect([sites, held.length]).toEqual([sites, files]);
  });
}

test("the check fails when a write isn't refused, and only for a session that reaches GitHub", async () => {
  onMachine("darwin", "installed");
  const broken = await checkSandbox({ ...process.env, FAKE_SRT: "writes" }, undefined, ["github.com"]);
  expect(broken).toMatchObject({ works: true, githubClosed: "srt didn't refuse a write to GitHub" });
  // One that has nothing to do with GitHub isn't asked.
  expect(await checkSandbox({ ...process.env, FAKE_SRT: "writes" }, undefined, ["example.com"])).not.toHaveProperty(
    "githubClosed",
  );
});

/** Starts a session on a fake agent, and reads its policy and what its log says of the sandbox. */
async function started(opts: Partial<SessionOptions>, env: Record<string, string> = {}) {
  const dir = temp(),
    file = join(dir, "log.jsonl"),
    kept = join(dir, "policy.json"),
    events: AgentEvent[] = [];
  initLog(dir, {}, file);
  onTestFinished(stopLog);
  const cwd = join(temp(), ".orbit/state/worktrees/T1");
  mkdirSync(cwd, { recursive: true });
  const session = await startAgent({
    agent: "claude",
    access: "read-only",
    cwd,
    command: ["bun", new URL("./fixtures/fake-agent.ts", import.meta.url).pathname],
    onEvent: (e) => {
      events.push(e);
    },
    ...opts,
    env: { FAKE_SRT_KEEP: kept, ...env },
  });
  flushLog();
  const lines = readFileSync(file, "utf8")
    .split("\n")
    .filter(Boolean)
    .map((l) => JSON.parse(l));
  const line = lines.find((l) => l.event === "session_start");
  return { session, events, sandbox: line.sandbox, policy: JSON.parse(readFileSync(kept, "utf8")) };
}
const CLOSED = ["github.com", "*.github.com", "*.githubusercontent.com", "ghcr.io", "*.githubcopilot.com"];

const WRITES = "srt didn't refuse a write to GitHub";

test("when the block fails, a session that reaches any site starts in the sandbox with its agent's own sites", async () => {
  onMachine("darwin", "installed");
  const any = await started({ role: "research", allowedSites: "any" }, { FAKE_SRT: "writes" });
  any.session.close();
  expect(any.sandbox).toEqual({ on: true, onlyListedSites: WRITES });
  expect(any.policy.network).toMatchObject({ allowedDomains: ["api.anthropic.com"], deniedDomains: CLOSED });
  expect(any.policy).not.toHaveProperty("asks");
});

test("when the block fails, a session with a list of sites starts in the sandbox with GitHub shut", async () => {
  onMachine("darwin", "installed");
  const list = await started(
    { role: "helper", allowedSites: ["docs.example.com", "api.github.com"] },
    { FAKE_SRT: "writes" },
  );
  list.session.close();
  expect(list.sandbox).toEqual({ on: true, githubClosed: WRITES });
  // A denied site wins over an allowed one.
  expect(list.policy.network).toMatchObject({
    allowedDomains: ["api.anthropic.com", "docs.example.com", "api.github.com"],
    deniedDomains: CLOSED,
  });
});

test("when the block works, a session with GitHub in its list starts with the rules on and GitHub open", async () => {
  onMachine("darwin", "installed");
  const fine = await started({ role: "helper", allowedSites: ["api.github.com"] });
  fine.session.close();
  expect([fine.sandbox, fine.policy.judges, fine.policy.network.refuseOpaqueTunnels]).toEqual([
    { on: true },
    true,
    true,
  ]);
});

for (const sites of ["any", ["github.com"]] as const)
  test(`the callback failing to load shuts GitHub too, for a session that reaches ${sites}`, async () => {
    const { modules } = onMachine("darwin", "installed");
    // The manager is there, and has nothing to start it with.
    const index = join(modules, "@anthropic-ai/sandbox-runtime/dist/index.js");
    writeFileSync(index, "export const SandboxManager = {};\n");
    writeFileSync(
      join(modules, "@anthropic-ai/sandbox-runtime/dist/cli.js"),
      `globalThis.callbacks = {};\nawait import(${JSON.stringify(join(import.meta.dir, "fixtures/fake-srt.ts"))});\n`,
    );
    expect(await checkSandbox({ ...process.env }, undefined, sites as string[] | "any")).toMatchObject({
      works: true,
      githubClosed: expect.stringContaining("srt didn't run a write it should allow: "),
    });
  });

/** A machine for doctor's line, with an added agent that reaches GitHub. fake: what its srt gets wrong. */
function doctorOn(fake?: string) {
  onMachine("darwin", "installed");
  const before = process.env.FAKE_SRT;
  onTestFinished(() => {
    if (before === undefined) delete process.env.FAKE_SRT;
    else process.env.FAKE_SRT = before;
  });
  if (fake) process.env.FAKE_SRT = fake;
  useAddedAgents([{ name: "my-agent", command: ["a"], allowedSites: ["api.github.com"] }]);
}
const helper = [{ role: "helper", agent: "claude" }] as const,
  reviewer = [{ role: "reviewer", agent: "my-agent" }] as const;
const fix = "Run `bun install` in Orbit's folder. Run `orbit doctor --all` to check again.";

test("doctor's line and the chat's warning say nothing of GitHub when the block works", async () => {
  doctorOn();
  expect(await sandboxLine([...helper], false, ["github.com"])).toMatchObject({ ok: true });
  expect(await sandboxLine([...reviewer])).toBeUndefined();
});

test("doctor's line says why GitHub is shut to a session that reaches any site", async () => {
  doctorOn("writes");
  expect(await sandboxLine([...helper])).toEqual({
    ok: "warn",
    label: "Sandbox",
    detail:
      "on · Claude's helper sessions run inside it, but none can open other sites or GitHub: srt didn't refuse a write to GitHub",
    fix,
  });
});

test("doctor's line says why GitHub is shut to a session with a list", async () => {
  doctorOn("writes");
  expect(await sandboxLine([...helper], false, ["github.com"])).toEqual({
    ok: "warn",
    label: "Sandbox",
    detail:
      "on · Claude's helper sessions run inside it, but none can open GitHub: srt didn't refuse a write to GitHub",
    fix,
  });
});

test("doctor's line says why GitHub is shut to an added agent", async () => {
  doctorOn("writes");
  expect(await sandboxLine([...reviewer])).toMatchObject({
    ok: "warn",
    detail:
      "on · my-agent's reviewer sessions run inside it, but none can open GitHub: srt didn't refuse a write to GitHub",
  });
});

test("doctor's line doesn't warn for a list without GitHub, or for Claude as a reviewer, which never needed it", async () => {
  doctorOn("writes");
  expect(await sandboxLine([...helper], false, ["example.com"])).toMatchObject({ ok: true });
  expect(await sandboxLine([{ role: "reviewer", agent: "claude" }])).toMatchObject({ ok: true });
});

const added = {
  name: "my-agent",
  command: ["bun", new URL("./fixtures/fake-agent-v1.ts", import.meta.url).pathname],
  allowedSites: ["api.github.com"],
};
const SHUT =
  "The sandbox can't stop writes to GitHub here, so my-agent can't open it: srt didn't refuse a write to GitHub. Run `bun install` in Orbit's folder.";

test("an added agent whose sites name GitHub starts with it shut when the block fails, and is told why, not to list the site", async () => {
  onMachine("darwin", "installed");
  const said =
    "[SandboxDebug] Connection blocked to api.github.com:443\n[SandboxDebug] Connection blocked to other.example:443";
  const { session, events, policy, sandbox } = await started(
    { agent: "my-agent", added, role: "review", command: undefined },
    { FAKE_SRT: "writes", FAKE_SRT_SAYS: said },
  );
  expect(sandbox).toEqual({ on: true, githubClosed: "srt didn't refuse a write to GitHub" });
  expect(policy.network.deniedDomains).toEqual(CLOSED);
  const note = () => events.flatMap((e) => (e.kind === "refused" ? [e.note] : [])).at(-1);
  await pollUntil(() => !!note()?.includes("other.example"));
  expect(note()).toStartWith(`${SHUT} The sandbox refused other.example (\`allowedSites\`).`);
  session.close();
});

test("a probe of an added agent whose sites name GitHub says why it's shut when the block fails", async () => {
  onMachine("darwin", "installed");
  useAddedAgents([added]);
  process.env.FAKE_SRT = "writes";
  try {
    expect((await probeAgent("my-agent", temp())).refused).toStartWith(SHUT);
  } finally {
    delete process.env.FAKE_SRT;
  }
});
