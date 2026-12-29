import { AGENTS, agentNames, type AddedAgent } from "../acp/agents.ts";
import { isMap } from "./lifecycle.ts";

/**
 * Reads `addedAgents`, the ACP agents a user adds (ADR 0072). Only the personal config may hold it: a cloned repo that could
 * name a command, or the sites and folders its sandbox opens, would run code of its own on your machine.
 */
export const ADDED_AGENTS = "addedAgents";

const KEYS = ["name", "command", "allowedSites", "writableFolders", "allowLocalPorts", "allowSystemCertificateCheck"] as const;

const filled = (v: unknown): v is string => typeof v === "string" && v !== "";
const NAME = /^[A-Za-z0-9][\w.-]*$/;
/** A host name, or every host under one: `*.example.com`. srt takes no scheme, port or path. */
const SITE = /^(?:\*\.)?[a-z0-9](?:[a-z0-9-]*[a-z0-9])?(?:\.[a-z0-9](?:[a-z0-9-]*[a-z0-9])?)*$/i;
const isSite = (s: string) => SITE.test(s) && (!s.startsWith("*.") || s.split(".").length > 2);
const isFull = (path: string) => path.startsWith("/") || path.startsWith("~/");

const taken = new Set(agentNames.flatMap((n) => [n, AGENTS[n].label.toLowerCase()]));

/** What's wrong with one entry, each as a clause. used: the names of the good entries before it. */
function problemsOf(e: Record<string, unknown>, used: Set<string>): string[] {
  const out: string[] = [];
  const has = (key: string) => e[key] !== undefined && e[key] !== null;
  const texts = (key: string): string[] | undefined => {
    const v = e[key];
    if (Array.isArray(v) && v.every((x): x is string => typeof x === "string" && x.trim() !== "")) return v;
    out.push(`${key} isn't a list of text`);
    return undefined;
  };
  const { name } = e;
  if (!filled(name)) out.push("it has no name");
  else if (!NAME.test(name) || name in Object.prototype) out.push("its name can hold only letters, numbers, dots, dashes and underscores, and must start with a letter or number");
  else if (taken.has(name.toLowerCase())) out.push("Orbit already runs an agent of that name");
  else if (used.has(name.toLowerCase())) out.push("an entry before it has the same name");

  if (!has("command")) out.push("it has no command");
  else {
    const command = texts("command");
    if (command && !command.length) out.push("command is empty");
    else if (command?.[0]!.includes("/") && !isFull(command[0]!)) out.push(`command starts with ${JSON.stringify(command[0])}, which would be found in the repo. Use a name on your PATH, or a path that starts with / or ~/`);
  }
  if (has("allowedSites")) {
    const bad = texts("allowedSites")?.filter((s) => !isSite(s)) ?? [];
    if (bad.length) out.push(`allowedSites has ${bad.map((s) => JSON.stringify(s)).join(", ")}, which must be a host name like "api.example.com"`);
  }
  if (has("writableFolders")) {
    const bad = texts("writableFolders")?.filter((f) => !(f === "~" || isFull(f)) || /[*?[\]]/.test(f)) ?? [];
    if (bad.length) out.push(`writableFolders has ${bad.map((f) => JSON.stringify(f)).join(", ")}, which must be a path that starts with / or ~/, with no wildcard`);
  }
  for (const key of ["allowLocalPorts", "allowSystemCertificateCheck"]) if (has(key) && typeof e[key] !== "boolean") out.push(`${key} must be true or false`);
  const unknown = Object.keys(e).filter((k) => !(KEYS as readonly string[]).includes(k));
  if (unknown.length) out.push(`it has the unknown key ${unknown.join(", ")}. The keys are ${KEYS.join(", ")}`);
  return out;
}

/** The good entries of the personal config's `addedAgents`, and one line for each entry that's left out. */
export function readAddedAgents(mine: any): { agents: AddedAgent[]; skipped: { name?: string; message: string }[] } {
  const list = mine?.[ADDED_AGENTS];
  if (list === undefined || list === null) return { agents: [], skipped: [] };
  if (!Array.isArray(list)) return { agents: [], skipped: [{ message: `${ADDED_AGENTS} isn't a list, so it's skipped.` }] };
  const agents: AddedAgent[] = [], skipped: { name?: string; message: string }[] = [];
  const used = new Set<string>();
  list.forEach((e: unknown, i) => {
    const entry = isMap(e) ? (e as Record<string, unknown>) : undefined;
    const problems = entry ? problemsOf(entry, used) : ["it isn't an object"];
    const name = filled(entry?.name) ? entry.name : undefined;
    if (!entry || !name || problems.length) return void skipped.push({ name, message: `${ADDED_AGENTS}[${i}]${name ? ` (${name})` : ""} is skipped: ${problems.join(". Also, ")}.` });
    used.add(name.toLowerCase());
    // A key written as null is one left out.
    agents.push(Object.fromEntries(Object.entries(entry).filter(([, v]) => v !== null && v !== undefined)) as AddedAgent);
  });
  return { agents, skipped };
}
