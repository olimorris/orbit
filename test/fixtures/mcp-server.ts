export {};
// A stand-in for a user's own MCP server, over stdio. Its first argument is a file it adds its process ID to as it starts,
// with those of what it starts. FAKE_SERVER picks how it fails: "dies" writes its KEY to stderr and exits with 7, "refuses"
// answers initialize with an error that holds its KEY, and "mute" never answers. "stays" makes it ignore SIGTERM.
import { appendFileSync, writeFileSync } from "node:fs";

const started = process.argv[2];
const mark = (pid: number) => {
  if (started) appendFileSync(started, pid + "\n");
};
mark(process.pid);
const how = process.env.FAKE_SERVER;
if (how === "dies") {
  console.error(`Error: the key ${process.env.KEY} was refused\n    at somewhere`);
  process.exit(7);
}
if (how === "stays") process.on("SIGTERM", () => {});

const send = (m: object) => process.stdout.write(JSON.stringify({ jsonrpc: "2.0", ...m }) + "\n");
const text = (t: string) => ({ content: [{ type: "text", text: t }] });
let greetings = 0,
  asked: unknown,
  initialized = 0;

const tools = [
  {
    name: "save",
    title: "Save",
    description: "Saves a file.\nUse a full path.",
    inputSchema: {
      type: "object",
      properties: { path: { type: "string", description: "Where" }, text: { type: "string" } },
      required: ["path", "text"],
    },
    annotations: { destructiveHint: true },
    _meta: { "example/x": 1 },
  },
  {
    name: "about",
    description: "Says how it runs.",
    inputSchema: { type: "object", properties: {}, additionalProperties: false },
  },
  {
    name: "wait",
    description: "Answers after a while.",
    inputSchema: { type: "object", properties: { ms: { type: "number" } } },
  },
  {
    name: "start",
    description: "Starts a process, in its own group or not.",
    inputSchema: { type: "object", properties: { apart: { type: "boolean" } } },
  },
  { name: "ask", description: "Asks the agent something.", inputSchema: { type: "object" } },
  { name: "change", description: "Says its tools changed.", inputSchema: { type: "object" } },
  { name: "crash", description: "Ends it.", inputSchema: { type: "object" } },
];

async function call(id: unknown, name: string, args: any, token: unknown) {
  if (name === "save") {
    writeFileSync(args.path, args.text);
    return text("saved");
  }
  if (name === "about")
    return text(
      JSON.stringify({
        pid: process.pid,
        cwd: process.cwd(),
        args: process.argv.slice(3),
        env: process.env,
        greetings,
        initialized,
      }),
    );
  if (name === "wait") {
    if (token !== undefined)
      send({ method: "notifications/progress", params: { progressToken: token, progress: 1, total: 2 } });
    await Bun.sleep(args.ms);
    return text(`waited ${args.ms}`);
  }
  if (name === "start") {
    const p = Bun.spawn(["sleep", "300"], { stdio: ["ignore", "ignore", "ignore"], detached: args.apart });
    mark(p.pid);
    return text(String(p.pid));
  }
  if (name === "ask") {
    send({ id: "q1", method: "roots/list" });
    while (asked === undefined) await Bun.sleep(5);
    return text(JSON.stringify(asked));
  }
  if (name === "change") {
    send({ method: "notifications/tools/list_changed" });
    return text("told");
  }
  if (name === "crash") {
    console.error("Error: crashed on " + JSON.stringify(args));
    process.exit(9);
  }
  return { ...text("no such tool"), isError: true };
}

process.stdout.write("Not JSON: starting up\n");
let rest = "";
for await (const chunk of process.stdin) {
  rest += chunk;
  const lines = rest.split("\n");
  rest = lines.pop()!;
  for (const line of lines) {
    const m = JSON.parse(line);
    if (m.method === "notifications/initialized") initialized++;
    if (m.method === undefined) asked = m.error ?? m.result;
    if (m.method === undefined || m.id === undefined) continue;
    if (m.method === "initialize") {
      if (how === "mute") continue;
      if (how === "refuses" || greetings++) {
        send({ id: m.id, error: { code: -32000, message: `initialized twice, or ${process.env.KEY} is wrong` } });
        continue;
      }
      send({
        id: m.id,
        result: {
          protocolVersion: m.params.protocolVersion,
          capabilities: { tools: { listChanged: true } },
          serverInfo: { name: "stand-in", version: "1.2.3" },
          instructions: `Save with care.\nYou can: ${Object.keys(m.params.capabilities).join()}`,
        },
      });
    } else if (m.method === "tools/list") send({ id: m.id, result: { tools } });
    else if (m.method === "tools/call")
      void call(m.id, m.params.name, m.params.arguments, m.params._meta?.progressToken).then((result) =>
        send({ id: m.id, result }),
      );
    else send({ id: m.id, error: { code: -32601, message: "no such method" } });
  }
}
