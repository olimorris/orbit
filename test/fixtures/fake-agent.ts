export {};
// A tiny ACP v2 agent for session tests. It speaks newline-delimited JSON-RPC on stdio the way the real adapters do:
// session/prompt answers at once with a messageId, and the turn's progress comes as state_update (running, then idle
// with the stop reason). Each model call's tokens come in a token_usage update. The prompt text picks what it does.
const send = (m: object) => process.stdout.write(JSON.stringify({ jsonrpc: "2.0", ...m }) + "\n");
const update = (sessionId: string, u: object) => send({ method: "session/update", params: { sessionId, update: u } });
/** The model calls of an ordinary turn. As ACP has it, inputTokens includes the cached tokens and outputTokens the thinking. */
const usage = [
  { inputTokens: 56, outputTokens: 3, totalTokens: 59, cachedReadTokens: 45, cachedWriteTokens: 7, thoughtTokens: 3 },
  { inputTokens: 61, outputTokens: 2, totalTokens: 63, cachedReadTokens: 55, cachedWriteTokens: 0, thoughtTokens: 0 },
];
const noSystemPrompt = process.env.FAKE_NO_SYSTEM_PROMPT === "1";
// FAKE_IMAGES=1 advertises capabilities.session.prompt.image. The "blocks" prompt says the content blocks the last prompt held.
const takesImages = process.env.FAKE_IMAGES === "1";
const refuseSystemPrompt = process.env.FAKE_REFUSE_SYSTEM_PROMPT === "1";
// FAKE_MCP lists the MCP transports capabilities.session.mcp advertises (both by default, none when empty).
const mcpTransports = (process.env.FAKE_MCP ?? "http,stdio").split(",").filter(Boolean);
// FAKE_HANG_INIT=1 never answers initialize. FAKE_DIE_INIT=<text> writes it to stderr and exits instead of answering.
const hangInit = process.env.FAKE_HANG_INIT === "1";
const dieInit = process.env.FAKE_DIE_INIT;
// FAKE_NO_SESSION=1 advertises no session capabilities, so the agent can't resume. FAKE_RESUME_FAIL=<text> answers session/resume with that error.
const noSession = process.env.FAKE_NO_SESSION === "1";
const resumeFail = process.env.FAKE_RESUME_FAIL;
let nextId = 1000;
let nextMessage = 1;
let sessionParams: unknown;
let lastBlocks: unknown;
// FAKE_MODES lists the values of the "mode" option (none at all when empty), FAKE_EFFORT_ID names an effort option and FAKE_EFFORTS its values.
const modes = (process.env.FAKE_MODES ?? "auto").split(",").filter(Boolean);
const effortId = process.env.FAKE_EFFORT_ID;
const efforts = (process.env.FAKE_EFFORTS ?? "low,medium,high").split(",").filter(Boolean);
const current: Record<string, string> = {
  model: "fake-small",
  mode: modes[0] ?? "",
  ...(effortId ? { [effortId]: efforts[0]! } : {}),
};
/** Every session/set_config_option that was accepted, in order. The "config" prompt says them. */
const setCalls: { configId: string; value: string }[] = [];
const select = (configId: string, name: string, category: string | undefined, values: string[]) => ({
  configId,
  name,
  ...(category ? { category } : {}),
  type: "select",
  currentValue: current[configId],
  options: values.map((value) => ({ value, name: value })),
});
const configOptions = () => [
  select("model", "Model", "model", ["fake-small", "fake-large"]),
  ...(modes.length ? [select("mode", "Mode", "mode", modes)] : []),
  ...(effortId ? [select(effortId, "Effort", undefined, efforts)] : []),
];
const valid: Record<string, string[]> = {
  model: ["fake-small", "fake-large"],
  mode: modes,
  ...(effortId ? { [effortId]: efforts } : {}),
};

const commands = (names: string) =>
  names
    .split(",")
    .filter(Boolean)
    .map((name) => ({ type: "command", name, description: "does " + name }));

const running = (id: string) => update(id, { sessionUpdate: "state_update", state: "running", background: [] });
const spend = (id: string, calls: object[]) => {
  for (const u of calls) update(id, { sessionUpdate: "token_usage", model: "fake-small", usage: u });
};
const idle = (
  id: string,
  { usage: calls = [], ...end }: { usage?: object[]; [k: string]: unknown } = { stopReason: "end_turn", usage },
) => {
  spend(id, calls);
  update(id, { sessionUpdate: "state_update", state: "idle", background: [], ...end });
};
const say = (id: string, text: string, messageId = "a1") =>
  update(id, { sessionUpdate: "agent_message_chunk", messageId, content: { type: "text", text } });

/** What a prompt does after the agent has accepted it: the echo, the response, then the turn. */
async function prompt(rpcId: number, sessionId: string, text: string) {
  const messageId = "m" + nextMessage++;
  // An idle that carries an error, with no update before it and no echo of the prompt.
  if (text === "error-bare") {
    send({ id: rpcId, result: { messageId } });
    return idle(sessionId, { stopReason: "error", error: { code: -32000, message: "no good" } });
  }
  // An idle left over from an earlier turn arrives first. The prompt's own message, and its real turn, come later.
  if (text === "stale") {
    send({ id: rpcId, result: { messageId } });
    running(sessionId);
    idle(sessionId, { stopReason: "end_turn" });
    return setTimeout(() => {
      update(sessionId, { sessionUpdate: "user_message", messageId, content: [{ type: "text", text }] });
      running(sessionId);
      say(sessionId, "real");
      idle(sessionId);
    }, 300);
  }
  if (text === "fail") return send({ id: rpcId, error: { code: -32000, message: "boom" } });
  update(sessionId, { sessionUpdate: "user_message", messageId, content: [{ type: "text", text }] });
  // An idle that arrives before the response to the prompt that started the turn.
  if (text === "early") {
    running(sessionId);
    say(sessionId, "early");
    idle(sessionId);
    return send({ id: rpcId, result: { messageId } });
  }
  send({ id: rpcId, result: { messageId } });
  running(sessionId);
  if (text.startsWith("perm:")) {
    const kind = text.slice(5);
    const pid = nextId++;
    permissions.set(pid, sessionId);
    update(sessionId, { sessionUpdate: "state_update", state: "requires_action", background: [] });
    return send({
      id: pid,
      method: "session/request_permission",
      params: {
        sessionId,
        title: "Do " + kind,
        subject:
          kind === "command"
            ? { type: "command", command: "git merge x", cwd: process.cwd() }
            : { type: "tool_call", toolCall: { toolCallId: "p1", title: "Do " + kind, kind } },
        options: [
          { optionId: "allow", name: "Allow", kind: "allow_once" },
          { optionId: "reject", name: "Reject", kind: "reject_once" },
        ],
      },
    });
  }
  // "ask-by-id:<json>" reports a tool call, then asks for permission naming only its ID.
  if (text.startsWith("ask-by-id:")) {
    const pid = nextId++;
    permissions.set(pid, sessionId);
    update(sessionId, {
      sessionUpdate: "tool_call_update",
      toolCallId: "p1",
      status: "pending",
      ...JSON.parse(text.slice(10)),
    });
    return send({
      id: pid,
      method: "session/request_permission",
      params: {
        sessionId,
        title: "Use a tool",
        subject: { type: "tool_call", toolCall: { toolCallId: "p1" } },
        options: [
          { optionId: "allow", name: "Allow", kind: "allow_once" },
          { optionId: "reject", name: "Reject", kind: "reject_once" },
        ],
      },
    });
  }
  // "ask:<json>" asks for permission for this tool call, as Claude does with the input a plugin's hook has rewritten.
  if (text.startsWith("ask:")) {
    const pid = nextId++;
    permissions.set(pid, sessionId);
    return send({
      id: pid,
      method: "session/request_permission",
      params: {
        sessionId,
        title: "Use a tool",
        subject: {
          type: "tool_call",
          toolCall: { toolCallId: "p1", title: "Use a tool", ...JSON.parse(text.slice(4)) },
        },
        options: [
          { optionId: "allow", name: "Allow", kind: "allow_once" },
          { optionId: "reject", name: "Reject", kind: "reject_once" },
        ],
      },
    });
  }
  // "call:<tool>:<json arguments>" calls a tool on the first MCP server the session was given, over HTTP, and says the result. "tools" says the names it lists.
  if (text.startsWith("call:") || text === "tools") {
    // Like the Claude adapter, it also takes servers from the request's _meta options.
    const given = sessionParams as
      | {
          mcpServers?: { url: string }[];
          _meta?: { claudeCode?: { options?: { mcpServers?: Record<string, { url: string }> } } };
        }
      | undefined;
    const url = (given?.mcpServers?.[0] ?? Object.values(given?._meta?.claudeCode?.options?.mcpServers ?? {})[0])?.url;
    const rpc = async (method: string, params: object) =>
      (await (
        await fetch(url!, { method: "POST", body: JSON.stringify({ jsonrpc: "2.0", id: 1, method, params }) })
      ).json()) as any;
    if (text === "tools") {
      const r = await rpc("tools/list", {});
      say(
        sessionId,
        r.error ? "error:" + r.error.message : "tools:" + r.result.tools.map((t: any) => t.name).join(","),
      );
    } else {
      const [, name, json] = /^call:(\w+):(.*)$/s.exec(text)!;
      const r = await rpc("tools/call", { name, arguments: JSON.parse(json!) });
      say(sessionId, "result:" + JSON.stringify(r.result ?? r.error));
    }
    return idle(sessionId);
  }
  if (text === "hang") return;
  // "crash" writes to stderr and exits. "chatty" keeps sending text for a while, then ends. "stop:<reason>" ends the turn with that stop reason.
  if (text === "crash") {
    process.stderr.write("adapter exploded: not logged in\n");
    return process.exit(1);
  }
  if (text === "chatty") {
    let n = 0;
    const t = setInterval(() => {
      say(sessionId, ".");
      if (++n === 12) {
        clearInterval(t);
        idle(sessionId);
      }
    }, 50);
    return;
  }
  if (text.startsWith("stop:")) return idle(sessionId, { stopReason: text.slice(5) });
  if (text === "quota")
    return idle(sessionId, {
      stopReason: "error",
      error: { code: -32000, message: "Quota exceeded. Check your plan and billing details." },
    });
  if (text.startsWith("reply:")) {
    say(sessionId, text.slice(6));
    return idle(sessionId);
  }
  // "then:<text>" says the text as a second message. "then-error:<text>" does too, then stops with an error that doesn't say why.
  if (text.startsWith("then")) {
    say(sessionId, "I'll start with the tests.");
    say(sessionId, text.slice(text.indexOf(":") + 1), "a2");
    return idle(
      sessionId,
      text.startsWith("then-error:")
        ? { stopReason: "error", error: { code: -32603, message: "Internal error" } }
        : undefined,
    );
  }
  if (text === "fail-idle")
    return idle(sessionId, { stopReason: "error", error: { code: -32000, message: "model overloaded" } });
  if (text === "ok" || text === "no-usage" || text === "no-reason") {
    say(sessionId, "hello ");
    say(sessionId, "world");
    update(sessionId, {
      sessionUpdate: "tool_call_update",
      toolCallId: "t1",
      title: "Read a.ts",
      kind: "read",
      status: "pending",
    });
    update(sessionId, { sessionUpdate: "tool_call_update", toolCallId: "t1", status: "completed" });
    update(sessionId, {
      sessionUpdate: "tool_call_update",
      toolCallId: "t2",
      title: "Edit b.ts",
      status: "failed",
      rawOutput: { error: "denied" },
    });
    update(sessionId, { sessionUpdate: "usage_update", used: 1234, size: 200000 });
    update(sessionId, { sessionUpdate: "plan_update", plan: { type: "items", planId: "p", entries: [] } });
    return idle(
      sessionId,
      text === "ok" ? { stopReason: "end_turn", usage } : text === "no-reason" ? { usage } : { stopReason: "end_turn" },
    );
  }
  // "offer:a,b" replaces the session's slash commands.
  if (text.startsWith("offer:")) {
    update(sessionId, { sessionUpdate: "available_commands_update", availableCommands: commands(text.slice(6)) });
    return idle(sessionId);
  }
  if (text === "sparse")
    return idle(sessionId, { stopReason: "end_turn", usage: [{ inputTokens: 4, outputTokens: 2, totalTokens: 6 }] });
  // A model call that ends after the turn did, such as a background task's.
  if (text === "late-usage") {
    idle(sessionId);
    return setTimeout(() => spend(sessionId, [usage[0]!]), 20);
  }
  // A turn that ends, then a second idle that only repeats the snapshot.
  if (text === "repeat") {
    say(sessionId, "first");
    idle(sessionId);
    return setTimeout(() => idle(sessionId), 20);
  }
  if (text === "slow") {
    say(sessionId, "slow ");
    return setTimeout(() => {
      say(sessionId, "done");
      idle(sessionId);
    }, 300);
  }
  if (text === "blocks") say(sessionId, JSON.stringify(lastBlocks));
  else if (text === "config") say(sessionId, JSON.stringify(setCalls));
  else if (text === "params")
    say(
      sessionId,
      JSON.stringify({
        session: sessionParams,
        model: current.model,
        env: {
          rex: process.env.REX_BLOCK,
          extra: process.env.EXTRA,
          connectors: process.env.ENABLE_CLAUDEAI_MCP_SERVERS,
        },
      }),
    );
  else say(sessionId, "echo:" + text);
  idle(sessionId);
}

const permissions = new Map<number, string>();
const prompts = new Map<string, number>();

async function handle(m: any) {
  if (m.method === undefined) {
    // A reply to one of our requests: the permission outcome. Report it as text, then end the turn.
    const sessionId = permissions.get(m.id);
    if (sessionId) {
      permissions.delete(m.id);
      say(sessionId, "outcome:" + JSON.stringify(m.result?.outcome));
      idle(sessionId);
    }
    return;
  }
  if (m.method === "initialize") {
    if (hangInit) return;
    if (dieInit) {
      process.stderr.write(dieInit + "\n");
      process.exit(1);
    }
    return send({
      id: m.id,
      result: {
        protocolVersion: 2,
        info: { name: "fake-agent", version: "0" },
        capabilities: noSession
          ? {}
          : {
              session: {
                mcp: Object.fromEntries(mcpTransports.map((t) => [t, {}])),
                prompt: takesImages ? { image: {} } : {},
                ...(noSystemPrompt ? {} : { systemPrompt: {} }),
              },
            },
        authMethods: [],
      },
    });
  }
  if (m.method === "session/new") {
    if (m.params.systemPrompt && refuseSystemPrompt)
      return send({ id: m.id, error: { code: -32602, message: "systemPrompt isn't supported" } });
    sessionParams = m.params;
    // FAKE_COMMANDS lists the slash commands the session/new reply carries.
    return send({
      id: m.id,
      result: {
        sessionId: "s1",
        configOptions: configOptions(),
        ...(process.env.FAKE_COMMANDS ? { availableCommands: commands(process.env.FAKE_COMMANDS) } : {}),
      },
    });
  }
  if (m.method === "session/resume") {
    if (resumeFail) return send({ id: m.id, error: { code: -32602, message: resumeFail } });
    sessionParams = m.params;
    return send({ id: m.id, result: { configOptions: configOptions() } });
  }
  if (m.method === "session/set_config_option") {
    const { configId, value } = m.params;
    if (!valid[configId]?.includes(value))
      return send({ id: m.id, error: { code: -32602, message: "Invalid params" } });
    current[configId] = value;
    setCalls.push({ configId, value });
    return send({ id: m.id, result: { configOptions: configOptions() } });
  }
  if (m.method === "session/cancel") {
    if (prompts.has(m.params.sessionId)) idle(m.params.sessionId, { stopReason: "cancelled" });
    return;
  }
  if (m.method === "session/prompt") {
    const text = m.params.prompt.map((p: any) => p.text ?? "").join("");
    if (text !== "blocks") lastBlocks = m.params.prompt;
    prompts.set(m.params.sessionId, m.id);
    return prompt(m.id, m.params.sessionId, text);
  }
  if (m.id !== undefined) send({ id: m.id, error: { code: -32601, message: "no such method" } });
}

let buf = "";
for await (const chunk of Bun.stdin.stream()) {
  buf += new TextDecoder().decode(chunk);
  let i;
  while ((i = buf.indexOf("\n")) >= 0) {
    const line = buf.slice(0, i);
    buf = buf.slice(i + 1);
    if (line.trim()) void handle(JSON.parse(line));
  }
}
