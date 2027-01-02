// The contract that describes an agent as plain data (ADR 0095), and the shipped agents written in it.
import { expect, test } from "bun:test";
import { z } from "zod";
import { agentEntry, agentFrom, type AgentEntry } from "../src/agents/contract.ts";
import { shippedEntries } from "../src/agents/entries/index.ts";

const shipped: [string, AgentEntry][] = Object.entries(shippedEntries);

/** What the parser says is wrong, each as "where: message". */
function problemsWith(entry: unknown): string[] {
  const { error } = agentEntry.safeParse(entry);
  return (error?.issues ?? []).map(({ path, message }) => `${path.join(".")}: ${message}`);
}

test("the label defaults to the name, and a tool call to 50 seconds", () => {
  expect(agentFrom("made-up", { command: ["made-up"] })).toEqual({
    name: "made-up",
    label: "made-up",
    command: ["made-up"],
    toolCallSeconds: 50,
  });
  expect(agentFrom("made-up", { command: ["made-up"], label: "Made Up", toolCallSeconds: 90 })).toMatchObject({
    label: "Made Up",
    toolCallSeconds: 90,
  });
});

test.each(shipped)("the shipped entry for %s is plain data that parses to itself", (_name, entry) => {
  const parsed = agentEntry.parse(JSON.parse(JSON.stringify(entry)));
  expect(parsed).toStrictEqual(entry);
});

test("takes an agent Orbit has never heard of, with every field", () => {
  const madeUp: AgentEntry = {
    command: ["made-up", "--acp"],
    label: "Made Up",
    package: "@example/made-up-acp",
    env: { MADE_UP_QUIET: "1" },
    home: ["/opt/made-up", "~/.made-up", { env: "MADE_UP_HOME", else: "~/.config/made-up" }],
    sites: ["api.example.com", "*.example.org"],
    needs: { localPorts: true, systemCertificates: true, terminal: true },
    login: { help: "Run `made-up login`.", env: ["MADE_UP_KEY"], method: "key" },
    session: { options: { mode: "quiet" }, meta: { madeUp: { list: [1, "two", null, false] } } },
    toolCallSeconds: 0.5,
    limitMessages: ["out of (?:credits|tokens)"],
  };
  expect(agentEntry.parse(madeUp)).toStrictEqual(madeUp);
});

test("takes the OpenCode values that worked live (docs/findings.md, T375)", () => {
  const openCode: AgentEntry = {
    command: ["opencode", "acp"],
    env: { OPENCODE_DISABLE_PROJECT_CONFIG: "1" },
    home: ["~/.local/share/opencode", "~/.local/state/opencode", "~/.cache/opencode"],
    sites: ["api.anthropic.com", "models.opencode.ai"],
    needs: { localPorts: true },
  };
  expect(agentEntry.parse(openCode)).toStrictEqual(openCode);
});

test("refuses an unknown key and names it, at every depth", () => {
  const command = ["made-up"];
  expect(problemsWith({ command, skills: [] })).toEqual([': Unrecognized key: "skills"']);
  expect(problemsWith({ command, needs: { network: true } })).toEqual(['needs: Unrecognized key: "network"']);
  expect(problemsWith({ command, home: [{ env: "MADE_UP_HOME", else: "~/.made-up", create: true }] })).toEqual([
    'home.0: Unrecognized key: "create"',
  ]);
});

test("refuses an entry with no command", () => {
  expect(problemsWith({})).toEqual([expect.stringMatching(/^command: /)]);
  expect(problemsWith({ command: [] })).toEqual([expect.stringMatching(/^command: /)]);
});

test.each(["made-up", "./made-up", "~", "~/.made-up/*", "/opt/made-?p", "/opt/[m]ade-up"])(
  "refuses %s as a home folder",
  (path) => {
    const problem = "must be a path that starts with / or ~/, with no wildcard";
    expect(problemsWith({ command: ["made-up"], home: [path] })).toEqual([`home.0: ${problem}`]);
    expect(problemsWith({ command: ["made-up"], home: [{ env: "MADE_UP_HOME", else: path }] })).toEqual([
      `home.0.else: ${problem}`,
    ]);
  },
);

test.each(["https://api.example.com", "api.example.com/v1", "api.example.com:443", ""])(
  "refuses %p as a site",
  (site) => {
    expect(problemsWith({ command: ["made-up"], sites: [site] })).toEqual([
      'sites.0: must be a host name like "api.example.com"',
    ]);
  },
);

test("refuses a limit message that isn't a regular expression", () => {
  expect(problemsWith({ command: ["made-up"], limitMessages: ["limit ("] })).toEqual([
    "limitMessages.0: must be a valid regular expression",
  ]);
});

test("no field or shipped entry names an operating system, or a path that only one has", () => {
  const systems = /mac ?os|darwin|osx|linux|windows|win32|ubuntu/i;
  const systemPaths = /\/Library\b|\/Users\/|\/home\/|\/proc\/|\/Applications\/|\/opt\/homebrew|AppData|[A-Z]:\\/;
  const fields = JSON.stringify(z.toJSONSchema(agentEntry, { io: "input" }));
  for (const written of [fields, JSON.stringify(shipped)]) {
    expect(written).not.toMatch(systems);
    expect(written).not.toMatch(systemPaths);
  }
});
