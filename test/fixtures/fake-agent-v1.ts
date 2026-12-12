export {};
// A tiny ACP v1 agent, like Gemini CLI 0.72: initialize answers protocolVersion 1 with agentInfo and agentCapabilities, and
// it rejects a v2 initialize (info, capabilities). session/new answers with a "mode" config option when FAKE_MODES is set.
const send = (m: object) => process.stdout.write(JSON.stringify({ jsonrpc: "2.0", ...m }) + "\n");
const modes = (process.env.FAKE_MODES ?? "").split(",").filter(Boolean);
let buf = "";
process.stdin.on("data", (d) => {
  buf += d;
  for (let i = buf.indexOf("\n"); i >= 0; i = buf.indexOf("\n")) {
    const m = JSON.parse(buf.slice(0, i)); buf = buf.slice(i + 1);
    if (m.method === "initialize") {
      if (m.params.protocolVersion !== 1 || m.params.info || m.params.capabilities) send({ id: m.id, error: { code: -32602, message: "expected a v1 initialize" } });
      else send({ id: m.id, result: { protocolVersion: 1, agentInfo: { name: "fake-v1", version: "1" }, agentCapabilities: { promptCapabilities: { image: true }, mcpCapabilities: { http: true, sse: true } } } });
    } else if (m.method === "session/new") {
      send({ id: m.id, result: { sessionId: "s1", ...(modes.length ? { configOptions: [{ id: "mode", name: "Mode", type: "select", currentValue: modes[0], options: modes.map((value) => ({ value, name: value })) }] } : {}) } });
    } else if (m.id !== undefined) send({ id: m.id, result: {} });
  }
});
