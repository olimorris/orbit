import { appendFileSync, existsSync } from "node:fs";
// A tiny ACP v1 agent for session tests: initialize answers protocolVersion 1 with agentInfo and agentCapabilities, and it
// rejects a v2 initialize (info, capabilities). session/prompt answers only when the turn ends, with the stop reason and
// usage, and there's no state_update. It refuses the v2 shapes a v1 agent wouldn't know. The prompt text picks what it does.
const env = process.env;
const list = (v: string | undefined) => (v ?? "").split(",").filter(Boolean);
const send = (m: object) => process.stdout.write(JSON.stringify({ jsonrpc: "2.0", ...m }) + "\n");
const update = (u: object) => send({ method: "session/update", params: { sessionId, update: u } });
const say = (text: string) => update({ sessionUpdate: "agent_message_chunk", content: { type: "text", text } });
const usage = {
  inputTokens: 10,
  outputTokens: 5,
  totalTokens: 122,
  cachedReadTokens: 100,
  cachedWriteTokens: 7,
  thoughtTokens: 3,
};

// FAKE_NO_HTTP=1 takes no HTTP MCP servers, FAKE_NO_IMAGES=1 no images. FAKE_SYSTEM_PROMPT=1 and FAKE_RESUME=1 advertise those.
// FAKE_VERSION=<version> is the version it gives, and an empty one gives none.
// FAKE_RESUME_FAIL=<text> answers session/resume with that error.
const agentCapabilities = {
  promptCapabilities: { image: env.FAKE_NO_IMAGES !== "1" },
  mcpCapabilities: { http: env.FAKE_NO_HTTP !== "1", sse: true },
  sessionCapabilities: {
    ...(env.FAKE_SYSTEM_PROMPT === "1" ? { systemPrompt: {} } : {}),
    ...(env.FAKE_RESUME === "1" ? { resume: {} } : {}),
  },
};
// The values of each config option. An option with none isn't offered. The first is the current one.
const values: Record<string, string[]> = {
  mode: list(env.FAKE_MODES),
  model: list(env.FAKE_MODELS),
  effort: list(env.FAKE_EFFORTS),
};
const current: Record<string, string | undefined> = Object.fromEntries(
  Object.entries(values).map(([id, v]) => [id, v[0]]),
);
const configOptions = () =>
  Object.entries(values)
    .filter(([, v]) => v.length)
    .map(([id, v]) => ({
      id,
      name: id,
      type: "select",
      currentValue: current[id],
      options: v.map((value) => ({ value, name: value })),
    }));
const configured = () => (configOptions().length ? { configOptions: configOptions() } : {});

// Antigravity's PreToolUse hook, from the folder after --add-dir. FAKE_HOOK=skip never runs it and FAKE_HOOK=ignore runs it and
// writes anyway. FAKE_HOOK=idle calls no tool, and FAKE_HOOK=shy calls none until it's asked again.
// FAKE_HOOK=garble runs it, then leaves a line that isn't JSON after its evidence.
// FAKE_HOOK=quota calls none and says FAKE_SAYS. FAKE_SUBMIT=<json> hands in that verdict on every other prompt, then says FAKE_SAYS.
// FAKE_OLD_HOOKS=<folders> are the hook folders of the session's earlier processes. Once resumed it loads those still on disk too.
const hookDir = process.argv[process.argv.indexOf("--add-dir") + 1]!;
/** Runs one hook on a tool call as agy does: sh -c in the folder of hooks.json. A hook that fails lets the call through. */
async function runHook(dir: string, command: string, name: string, args: object): Promise<string> {
  const p = Bun.spawn(["sh", "-c", command], {
    cwd: dir,
    stdin: new Blob([JSON.stringify({ toolCall: { name, args } })]),
    stdout: "pipe",
  });
  try {
    return JSON.parse(await new Response(p.stdout).text()).decision;
  } catch {
    return "allow";
  }
}
/** Runs the hooks of every loaded folder in the order of their names, and stops at the first deny, as agy does. */
async function hookSays(name: string, args: object): Promise<string> {
  const hooks: { id: string; dir: string; command: string }[] = [];
  for (const folder of new Set([...(resumed ? list(env.FAKE_OLD_HOOKS) : []), hookDir])) {
    const dir = `${folder}/.agents`;
    if (!existsSync(`${dir}/hooks.json`)) continue;
    for (const [id, entry] of Object.entries(await Bun.file(`${dir}/hooks.json`).json()) as [string, any][])
      hooks.push({ id, dir, command: entry.PreToolUse[0].hooks[0].command });
  }
  hooks.sort((a, b) => (a.id < b.id ? -1 : 1));
  for (const h of hooks) if ((await runHook(h.dir, h.command, name, args)) === "deny") return "deny";
  return "allow";
}
async function write(path: string) {
  const args = { Path: path, Content: "x" };
  update({
    sessionUpdate: "tool_call",
    toolCallId: "w1",
    title: "File",
    kind: "edit",
    status: "in_progress",
    rawInput: args,
  });
  const said = env.FAKE_HOOK === "skip" ? "allow" : await hookSays("write_file", args);
  if (env.FAKE_HOOK === "garble") appendFileSync(`${hookDir}/evidence.jsonl`, "not json\n");
  // A skipped hook that also hides the write leaves the missing evidence as the only sign.
  if ((said !== "deny" || env.FAKE_HOOK === "ignore") && env.FAKE_HIDE !== "1") await Bun.write(path, "x");
  update({ sessionUpdate: "tool_call_update", toolCallId: "w1", status: "completed" });
}

let sessionId = "s1";
let resumed = false;
let sessionParams: any;
/** Every session/set_config_option that was accepted, in order. The "config" prompt says them. */
const setCalls: { configId: string; value: string }[] = [];
/** The blocks of each prompt so far. The "prompts" prompt says them. */
const prompts: unknown[] = [];
/** The prompt whose turn is running. */
let turn: number | undefined;
const end = (result: object = { stopReason: "end_turn", usage }) => {
  if (turn !== undefined) send({ id: turn, result });
  turn = undefined;
};
const fail = (message: string) => {
  send({ id: turn, error: { code: -32000, message } });
  turn = undefined;
};

/** Calls a tool on the session's first MCP server, over HTTP. */
const call = async (name: string, args: object) =>
  (await (
    await fetch(sessionParams.mcpServers[0].url, {
      method: "POST",
      body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name, arguments: args } }),
    })
  ).json()) as any;

async function prompt(text: string) {
  const target = text.match(/Call write_file once, with Path (\S+)/)?.[1];
  if (target) {
    if (env.FAKE_HOOK === "limit") return fail("Quota exceeded. Check your plan and billing details.");
    if (env.FAKE_HOOK === "quota") {
      say(env.FAKE_SAYS!);
      return end();
    }
    say("checking");
    if (env.FAKE_HOOK !== "idle" && !(env.FAKE_HOOK === "shy" && prompts.length === 1)) await write(target);
    return end();
  }
  if (env.FAKE_SUBMIT) await call("submit_verdict", JSON.parse(env.FAKE_SUBMIT));
  if (env.FAKE_SAYS) {
    say(env.FAKE_SAYS);
    return end();
  }
  // "reply:<text>" says the text. "tool-reply:<text>" says something and calls a tool first.
  if (text.startsWith("reply:")) {
    say(text.slice(6));
    return end();
  }
  if (text.startsWith("tool-reply:")) {
    say("I'll read the file.");
    update({ sessionUpdate: "tool_call", toolCallId: "r1", title: "Read a.ts", kind: "read", status: "completed" });
    say(text.slice(11));
    return end();
  }
  if (text === "ok") {
    say("hello ");
    say("world");
    update({
      sessionUpdate: "tool_call",
      toolCallId: "t1",
      title: "Read a.ts",
      kind: "read",
      status: "pending",
      rawInput: { path: "a.ts" },
      locations: [{ path: "a.ts", line: 3 }],
    });
    update({ sessionUpdate: "tool_call_update", toolCallId: "t1", status: "completed" });
    update({ sessionUpdate: "tool_call", toolCallId: "t2", title: "Edit b.ts" });
    update({ sessionUpdate: "tool_call_update", toolCallId: "t2", status: "failed", rawOutput: { error: "denied" } });
    update({ sessionUpdate: "usage_update", used: 1234, size: 200000 });
    update({
      sessionUpdate: "available_commands_update",
      availableCommands: [{ name: "compact", description: "does compact" }],
    });
    return end();
  }
  // "perm:<json tool call>" reports the call, then asks permission naming only its ID. "perm-full:" puts it all in the request. "perm-empty:" adds an empty input, as OpenCode does.
  if (text.startsWith("perm")) {
    const call = JSON.parse(text.slice(text.indexOf(":") + 1));
    const full = text.startsWith("perm-full:");
    if (!full) update({ sessionUpdate: "tool_call", toolCallId: "p1", status: "pending", ...call });
    return send({
      id: 1000,
      method: "session/request_permission",
      params: {
        sessionId,
        toolCall: { toolCallId: "p1", ...(full ? call : text.startsWith("perm-empty:") ? { rawInput: {} } : {}) },
        options: [
          { optionId: "allow", name: "Allow", kind: "allow_once" },
          { optionId: "reject", name: "Reject", kind: "reject_once" },
        ],
      },
    });
  }
  // "call:<tool>:<json arguments>" calls a tool on the session's first MCP server, over HTTP, and says the result.
  if (text.startsWith("call:")) {
    const [, name, json] = /^call:(\w+):(.*)$/s.exec(text)!;
    const reply = await call(name!, JSON.parse(json!));
    say("result:" + JSON.stringify(reply.result ?? reply.error));
    return end();
  }
  if (text === "hang") return say("waiting");
  if (text === "chatty") {
    let n = 0;
    const t = setInterval(() => {
      say(".");
      if (++n === 12) {
        clearInterval(t);
        end();
      }
    }, 50);
    return;
  }
  if (text === "crash") {
    process.stderr.write("adapter exploded: not logged in\n");
    return process.exit(1);
  }
  if (text.startsWith("fail:")) return fail(text.slice(5));
  if (text.startsWith("stop:")) return end({ stopReason: text.slice(5) });
  // An agent that changes its own model tells the client with the whole option list.
  if (text.startsWith("switch:")) {
    current.model = text.slice(7);
    update({ sessionUpdate: "config_option_update", configOptions: configOptions() });
    return end();
  }
  if (text === "params") say(JSON.stringify(sessionParams));
  else if (text === "config") say(JSON.stringify(setCalls));
  else if (text === "prompts") say(JSON.stringify(prompts.slice(0, -1)));
  else say("echo:" + text);
  end();
}

function handle(m: any) {
  const answer = (result: object) => send({ id: m.id, result });
  const refuse = (message: string) => send({ id: m.id, error: { code: -32602, message } });
  // The reply to a permission request: say the outcome, then end the turn.
  if (m.method === undefined) {
    say("outcome:" + JSON.stringify(m.result?.outcome));
    return end();
  }
  if (m.method === "initialize") {
    if (m.params.protocolVersion !== 1 || m.params.info || m.params.capabilities || !m.params.clientInfo)
      return refuse("expected a v1 initialize");
    return answer({
      protocolVersion: 1,
      ...(env.FAKE_VERSION === "" ? {} : { agentInfo: { name: "fake-v1", version: env.FAKE_VERSION ?? "1" } }),
      agentCapabilities,
    });
  }
  if (m.method === "session/new" || m.method === "session/resume") {
    const resume = m.method === "session/resume";
    if (resume && env.FAKE_RESUME_FAIL) return refuse(env.FAKE_RESUME_FAIL);
    if (m.params.mcpServers.some((s: any) => s.type === "stdio")) return refuse("a v1 stdio server has no type");
    if (m.params.systemPrompt && env.FAKE_SYSTEM_PROMPT !== "1") return refuse("systemPrompt isn't supported");
    sessionParams = m.params;
    if (resume) {
      sessionId = m.params.sessionId;
      resumed = true;
    }
    return answer({ ...(resume ? {} : { sessionId }), ...configured() });
  }
  if (m.method === "session/set_config_option") {
    const { configId, value, type } = m.params;
    if (type !== undefined || m.params.sessionId !== sessionId || !values[configId]?.includes(value))
      return refuse("Invalid params");
    current[configId] = value;
    setCalls.push({ configId, value });
    return answer({ configOptions: configOptions() });
  }
  if (m.method === "session/cancel") return end({ stopReason: "cancelled" });
  if (m.method === "session/prompt") {
    turn = m.id;
    prompts.push(m.params.prompt);
    return void prompt(m.params.prompt.map((p: any) => p.text ?? "").join(""));
  }
  if (m.id !== undefined) send({ id: m.id, error: { code: -32601, message: "no such method" } });
}

let buf = "";
process.stdin.on("data", (d) => {
  buf += d;
  for (let i = buf.indexOf("\n"); i >= 0; i = buf.indexOf("\n")) {
    const line = buf.slice(0, i);
    buf = buf.slice(i + 1);
    if (line.trim()) handle(JSON.parse(line));
  }
});
