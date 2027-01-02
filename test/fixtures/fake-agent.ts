export {};
// A tiny ACP v1 agent for session tests, like the packaged adapters: it advertises a system prompt and session/resume, and
// sends each model call's tokens in a token_usage update when the client asks for them. fake-agent-v1.ts is like `agy`.
// It speaks newline-delimited JSON-RPC on stdio. session/prompt answers when its turn ends. The prompt text picks what it does.
const send = (m: object) => process.stdout.write(JSON.stringify({ jsonrpc: "2.0", ...m }) + "\n");
const update = (sessionId: string, u: object) => send({ method: "session/update", params: { sessionId, update: u } });
/** The model calls of an ordinary turn. As ACP has it, inputTokens includes the cached tokens and outputTokens the thinking. */
const usage = [
  { inputTokens: 56, outputTokens: 3, totalTokens: 59, cachedReadTokens: 45, cachedWriteTokens: 7, thoughtTokens: 3 },
  { inputTokens: 61, outputTokens: 2, totalTokens: 63, cachedReadTokens: 55, cachedWriteTokens: 0, thoughtTokens: 0 },
];
const noSystemPrompt = process.env.FAKE_NO_SYSTEM_PROMPT === "1";
// FAKE_IMAGES=1 advertises promptCapabilities.image. The "blocks" prompt says the content blocks the last prompt held.
const takesImages = process.env.FAKE_IMAGES === "1";
const refuseSystemPrompt = process.env.FAKE_REFUSE_SYSTEM_PROMPT === "1";
// FAKE_NO_HTTP=1 takes no HTTP MCP servers.
const takesHttp = process.env.FAKE_NO_HTTP !== "1";
// FAKE_HANG_INIT=1 never answers initialize. FAKE_DIE_INIT=<text> writes it to stderr and exits instead of answering.
const hangInit = process.env.FAKE_HANG_INIT === "1";
const dieInit = process.env.FAKE_DIE_INIT;
// FAKE_NO_RESUME=1 doesn't advertise session/resume. FAKE_LOAD=1 advertises session/load, which replays a history before it
// answers. FAKE_RESUME_FAIL=<text> answers either with that error.
const noResume = process.env.FAKE_NO_RESUME === "1";
const canLoad = process.env.FAKE_LOAD === "1";
const resumeFail = process.env.FAKE_RESUME_FAIL;
let nextId = 1000;
/** Whether the client asked for token_usage. */
let countsTokens = false;
/** The method that opened the session, and its params. The "params" prompt says them. */
let opened: string | undefined;
let sessionParams: unknown;
let lastBlocks: unknown;
// FAKE_MODES lists the values of the "mode" option (none at all when empty), FAKE_EFFORT_ID names an effort option, FAKE_EFFORT_CATEGORY its category and FAKE_EFFORTS its values.
const modes = (process.env.FAKE_MODES ?? "auto").split(",").filter(Boolean);
const effortOptionId = process.env.FAKE_EFFORT_ID;
const efforts = (process.env.FAKE_EFFORTS ?? "low,medium,high").split(",").filter(Boolean);
const current: Record<string, string> = {
  model: "fake-small",
  mode: modes[0] ?? "",
  ...(effortOptionId ? { [effortOptionId]: efforts[0]! } : {}),
};
/** Every session/set_config_option that was accepted, in order. The "config" prompt says them. */
const setCalls: { configId: string; value: string }[] = [];
const select = (id: string, name: string, category: string | undefined, values: string[]) => ({
  id,
  name,
  ...(category ? { category } : {}),
  type: "select",
  currentValue: current[id],
  options: values.map((value) => ({ value, name: value })),
});
const configOptions = () => [
  select("model", "Model", "model", ["fake-small", "fake-large"]),
  ...(modes.length ? [select("mode", "Mode", "mode", modes)] : []),
  ...(effortOptionId ? [select(effortOptionId, "Effort", process.env.FAKE_EFFORT_CATEGORY, efforts)] : []),
];
const valid: Record<string, string[]> = {
  model: ["fake-small", "fake-large"],
  mode: modes,
  ...(effortOptionId ? { [effortOptionId]: efforts } : {}),
};

const commands = (names: string) =>
  names
    .split(",")
    .filter(Boolean)
    .map((name) => ({ name, description: "does " + name }));

const spend = (id: string, calls: object[]) => {
  if (!countsTokens) return;
  for (const u of calls) update(id, { sessionUpdate: "token_usage", model: "fake-small", usage: u });
};
/** Answers the session's prompt, which ends its turn: with an error, or with the stop reason. */
const end = (
  sessionId: string,
  {
    stopReason = "end_turn",
    calls = [],
    error,
    ...reply
  }: { stopReason?: string; calls?: object[]; error?: object; [k: string]: unknown } = { calls: usage },
) => {
  spend(sessionId, calls);
  const id = prompts.get(sessionId);
  prompts.delete(sessionId);
  send({ id, ...(error ? { error } : { result: { stopReason, ...reply } }) });
};
const say = (id: string, text: string, messageId = "a1") =>
  update(id, { sessionUpdate: "agent_message_chunk", messageId, content: { type: "text", text } });

/** Asks permission for this tool call. The answer is said as text, and ends the turn. */
function ask(sessionId: string, toolCall: object) {
  const id = nextId++;
  permissions.set(id, sessionId);
  send({
    id,
    method: "session/request_permission",
    params: {
      sessionId,
      toolCall: { toolCallId: "p1", ...toolCall },
      options: [
        { optionId: "allow", name: "Allow", kind: "allow_once" },
        { optionId: "reject", name: "Reject", kind: "reject_once" },
      ],
    },
  });
}

async function prompt(sessionId: string, text: string) {
  if (text === "fail") return end(sessionId, { error: { code: -32000, message: "boom" } });
  if (text.startsWith("perm:")) {
    const kind = text.slice(5);
    if (kind === "command")
      return ask(sessionId, { title: "git merge x", kind: "execute", rawInput: { command: "git merge x" } });
    return ask(sessionId, { title: "Do " + kind, kind });
  }
  // "ask-by-id:<json>" reports a tool call, then asks for permission naming only its ID.
  if (text.startsWith("ask-by-id:")) {
    update(sessionId, {
      sessionUpdate: "tool_call",
      toolCallId: "p1",
      status: "pending",
      ...JSON.parse(text.slice(10)),
    });
    return ask(sessionId, {});
  }
  // "ask-generic:<json>" does too, under a title that doesn't name the tool, as Codex asks for an MCP tool.
  if (text.startsWith("ask-generic:")) {
    update(sessionId, { sessionUpdate: "tool_call", toolCallId: "p1", ...JSON.parse(text.slice(12)) });
    return ask(sessionId, { title: "Run MCP tool?", kind: "execute" });
  }
  // "ask:<json>" asks for permission for this tool call, as Claude does with the input a plugin's hook has rewritten.
  if (text.startsWith("ask:")) return ask(sessionId, { title: "Use a tool", ...JSON.parse(text.slice(4)) });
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
    return end(sessionId);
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
        end(sessionId);
      }
    }, 50);
    return;
  }
  if (text.startsWith("stop:")) return end(sessionId, { stopReason: text.slice(5) });
  if (text === "quota")
    return end(sessionId, {
      error: { code: -32000, message: "Quota exceeded. Check your plan and billing details." },
    });
  if (text.startsWith("reply:")) {
    say(sessionId, text.slice(6));
    return end(sessionId);
  }
  // "then:<text>" says the text as a second message. "then-error:<text>" does too, then stops with an error that doesn't say why.
  if (text.startsWith("then")) {
    say(sessionId, "I'll start with the tests.");
    say(sessionId, text.slice(text.indexOf(":") + 1), "a2");
    return end(
      sessionId,
      text.startsWith("then-error:") ? { error: { code: -32603, message: "Internal error" } } : undefined,
    );
  }
  if (text === "overloaded") return end(sessionId, { error: { code: -32000, message: "model overloaded" } });
  if (text === "ok" || text === "no-usage") {
    say(sessionId, "hello ");
    say(sessionId, "world");
    update(sessionId, {
      sessionUpdate: "tool_call",
      toolCallId: "t1",
      title: "Read a.ts",
      kind: "read",
      status: "pending",
    });
    update(sessionId, { sessionUpdate: "tool_call_update", toolCallId: "t1", status: "completed" });
    update(sessionId, {
      sessionUpdate: "tool_call",
      toolCallId: "t2",
      title: "Edit b.ts",
      status: "failed",
      rawOutput: { error: "denied" },
    });
    update(sessionId, { sessionUpdate: "usage_update", used: 1234, size: 200000 });
    update(sessionId, { sessionUpdate: "plan", entries: [] });
    return end(sessionId, text === "ok" ? { calls: usage } : {});
  }
  // "offer:a,b" replaces the session's slash commands.
  if (text.startsWith("offer:")) {
    update(sessionId, { sessionUpdate: "available_commands_update", availableCommands: commands(text.slice(6)) });
    return end(sessionId);
  }
  if (text === "sparse") return end(sessionId, { calls: [{ inputTokens: 4, outputTokens: 2, totalTokens: 6 }] });
  // The counts of one turn twice: in updates, and on the reply as agents sent them before token_usage.
  if (text === "both-usage")
    return end(sessionId, {
      calls: usage,
      usage: { inputTokens: 10, outputTokens: 5, totalTokens: 122, cachedReadTokens: 100, cachedWriteTokens: 7 },
    });
  // A model call that ends after the turn did, such as a background task's.
  if (text === "late-usage") {
    end(sessionId);
    return setTimeout(() => spend(sessionId, [usage[0]!]), 20);
  }
  if (text === "slow") {
    say(sessionId, "slow ");
    return setTimeout(() => {
      say(sessionId, "done");
      end(sessionId);
    }, 300);
  }
  if (text === "blocks") say(sessionId, JSON.stringify(lastBlocks));
  else if (text === "config") say(sessionId, JSON.stringify(setCalls));
  else if (text === "params")
    say(
      sessionId,
      JSON.stringify({
        opened,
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
  end(sessionId);
}

const permissions = new Map<number, string>();
const prompts = new Map<string, number>();

/** An earlier turn's history, as session/load sends it. */
function replay(id: string) {
  update(id, { sessionUpdate: "user_message_chunk", content: { type: "text", text: "old question" } });
  say(id, "old answer");
  update(id, { sessionUpdate: "tool_call", toolCallId: "old", title: "Old call", kind: "read", status: "pending" });
  update(id, { sessionUpdate: "tool_call_update", toolCallId: "old", status: "completed" });
  update(id, { sessionUpdate: "usage_update", used: 999, size: 200000 });
  spend(id, usage);
}

async function handle(m: any) {
  if (m.method === undefined) {
    // A reply to one of our requests: the permission outcome. Report it as text, then end the turn.
    const sessionId = permissions.get(m.id);
    if (sessionId) {
      permissions.delete(m.id);
      say(sessionId, "outcome:" + JSON.stringify(m.result?.outcome));
      end(sessionId);
    }
    return;
  }
  if (m.method === "initialize") {
    if (hangInit) return;
    if (dieInit) {
      process.stderr.write(dieInit + "\n");
      process.exit(1);
    }
    const { protocolVersion, clientInfo, clientCapabilities } = m.params;
    if (protocolVersion !== 1 || !clientInfo)
      return send({ id: m.id, error: { code: -32602, message: "expected a v1 initialize" } });
    countsTokens = !!clientCapabilities?.session?.tokenUsage;
    return send({
      id: m.id,
      result: {
        protocolVersion: 1,
        agentInfo: { name: "fake-agent", version: "0" },
        agentCapabilities: {
          loadSession: canLoad,
          promptCapabilities: { image: takesImages },
          mcpCapabilities: { http: takesHttp },
          sessionCapabilities: {
            ...(noResume ? {} : { resume: {} }),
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
    opened = m.method;
    sessionParams = m.params;
    send({ id: m.id, result: { sessionId: "s1", configOptions: configOptions() } });
    // FAKE_COMMANDS lists the slash commands it offers, which come after the reply.
    if (process.env.FAKE_COMMANDS)
      update("s1", {
        sessionUpdate: "available_commands_update",
        availableCommands: commands(process.env.FAKE_COMMANDS),
      });
    return;
  }
  if (m.method === "session/resume" || m.method === "session/load") {
    if (resumeFail) return send({ id: m.id, error: { code: -32602, message: resumeFail } });
    opened = m.method;
    sessionParams = m.params;
    if (m.method === "session/load") replay(m.params.sessionId);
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
    if (prompts.has(m.params.sessionId)) end(m.params.sessionId, { stopReason: "cancelled" });
    return;
  }
  if (m.method === "session/prompt") {
    const text = m.params.prompt.map((p: any) => p.text ?? "").join("");
    if (text !== "blocks") lastBlocks = m.params.prompt;
    prompts.set(m.params.sessionId, m.id);
    return prompt(m.params.sessionId, text);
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
