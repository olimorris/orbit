/**
 * Claude Code plugins a stage session turns on (ADR 0053): whether each one can be, and the skills it brings. A plugin
 * loads whole, so its hooks run too. One that could answer for Orbit's guard is refused here, before the agent starts.
 */

import { existsSync, readdirSync, readFileSync, realpathSync, statSync } from "node:fs";
import { homedir } from "node:os";
import { basename, join, resolve } from "node:path";
import { within } from "../guard/scratch.ts";

/** Runs a command and returns whether it passed and what it printed. */
export type PluginExec = (cmd: string[], cwd: string) => Promise<{ ok: boolean; out: string }>;

/** A plugin that can be turned on. name: what goes before the colon in its skills. skills: every skill and command it has, as `plugin:folder`. */
export type Plugin = { id: string; name: string; skills: string[] };
/** What Orbit found for each plugin asked about. A plugin is in one list or the other. */
export type PluginCheck = { plugins: Plugin[]; problems: { id: string; why: string }[] };

type Listed = { id?: string; projectPath?: string; installPath?: string; readFromFolder?: string; notes?: string[] };
type Json = Record<string, unknown>;

const LIST_TIMEOUT_MS = 20_000;

const run: PluginExec = async (cmd, cwd) => {
  const p = Bun.spawn(cmd, {
    cwd,
    stdin: "ignore",
    stdout: "pipe",
    stderr: "ignore",
    timeout: LIST_TIMEOUT_MS,
    env: process.env,
  });
  const out = await new Response(p.stdout).text();
  return { ok: (await p.exited) === 0, out };
};

const real = (p: string) => {
  try {
    return realpathSync(p);
  } catch {
    return resolve(p);
  }
};
const isDir = (p: string) => {
  try {
    return statSync(p).isDirectory();
  } catch {
    return false;
  }
};
const isMap = (v: unknown): v is Json => !!v && typeof v === "object" && !Array.isArray(v);
const listOf = (v: unknown): unknown[] => (Array.isArray(v) ? v : v === undefined || v === null ? [] : [v]);
const entries = (dir: string) => {
  try {
    return readdirSync(dir).sort();
  } catch {
    return [];
  }
};
const idName = (id: string) => id.split("@")[0]!;

/** The JSON in a file, or undefined when there's no such file. Throws when it can't be read. */
function readJson(file: string): unknown {
  if (!existsSync(file)) return undefined;
  try {
    return JSON.parse(readFileSync(file, "utf8"));
  } catch {
    throw new Error(`Orbit can't read ${file}, so it can't tell what the plugin's hooks do`);
  }
}

/** Whether a value has a PermissionRequest key at any depth. */
const answersRequests = (v: unknown): boolean =>
  Array.isArray(v)
    ? v.some(answersRequests)
    : isMap(v) && Object.entries(v).some(([k, x]) => k === "PermissionRequest" || answersRequests(x));

/** A Markdown file's name in its frontmatter, and whether a hook there answers permission requests. */
function frontmatter(file: string): { name?: string; answers: boolean } {
  let text = "";
  try {
    text = /^\uFEFF?---\r?\n([\s\S]*?)\r?\n---/.exec(readFileSync(file, "utf8"))?.[1] ?? "";
  } catch {}
  try {
    const data: unknown = Bun.YAML.parse(text);
    if (!isMap(data)) return { answers: false };
    return {
      ...(typeof data.name === "string" && data.name ? { name: data.name } : {}),
      answers: answersRequests(data.hooks),
    };
  } catch {
    // Claude Code forgives YAML this parser doesn't, so a hook in frontmatter that doesn't parse still counts.
    const name = /^name:[ \t]*(.*?)[ \t\r]*$/m.exec(text)?.[1]?.replace(/^(["'])(.*)\1$/, "$2");
    return { ...(name ? { name } : {}), answers: /PermissionRequest["']?\s*:/.test(text) };
  }
}

/** Every .md file under a folder, each with its name as Claude Code lists it: `sub/deep.md` is `sub:deep`. */
function markdown(dir: string, prefix = ""): { name: string; file: string }[] {
  return entries(dir).flatMap((e) => {
    const at = join(dir, e);
    if (isDir(at)) return markdown(at, `${prefix}${e}:`);
    return e.endsWith(".md") ? [{ name: prefix + e.slice(0, -3), file: at }] : [];
  });
}

/** Where Claude Code keeps its record of plugins and marketplaces. */
const pluginsDir = () =>
  process.env.CLAUDE_CODE_PLUGIN_CACHE_DIR ||
  join(process.env.CLAUDE_CONFIG_DIR || join(homedir(), ".claude"), "plugins");

/** What the plugin's marketplace entry declares. Hooks and skills can be written there and nowhere in the plugin's own folder. */
function marketplaceEntries(id: string): Json[] {
  const found: unknown[] = [];
  const installed = readJson(join(pluginsDir(), "installed_plugins.json"));
  if (isMap(installed) && isMap(installed.plugins))
    for (const e of listOf(installed.plugins[id])) if (isMap(e)) found.push(e.entryDeclarations);
  const known = readJson(join(pluginsDir(), "known_marketplaces.json"));
  const market = isMap(known) ? known[id.slice(id.indexOf("@") + 1)] : undefined;
  const at = isMap(market) && typeof market.installLocation === "string" ? market.installLocation : undefined;
  if (at) {
    const list = readJson(isDir(at) ? join(at, ".claude-plugin/marketplace.json") : at);
    if (isMap(list)) found.push(...listOf(list.plugins).filter((p) => isMap(p) && p.name === idName(id)));
  }
  return found.filter(isMap);
}

/** One plugin's folder, read as Claude Code reads it. Throws, saying why, when the plugin can't be turned on. */
function readPlugin(id: string, root: string, on: string[]): Plugin {
  const raw = readJson(join(root, ".claude-plugin/plugin.json"));
  const manifest = isMap(raw) ? raw : {};
  const declared = [manifest, ...marketplaceEntries(id)];
  const name = typeof manifest.name === "string" ? manifest.name : idName(id);
  const at = (p: string) => resolve(root, p.replace("${CLAUDE_PLUGIN_ROOT}", "."));
  const all = (key: string) => declared.flatMap((d) => listOf(d[key]));
  const paths = (key: string) => all(key).filter((p): p is string => typeof p === "string");

  const skills = new Set<string>();
  const docs: string[] = [];
  /** Adds the skill in this folder. Listed by its own path, it goes by the name in its SKILL.md. In a folder of skills, by its folder's. */
  const skill = (dir: string, called?: string) => {
    const file = join(dir, "SKILL.md");
    if (!existsSync(file)) return false;
    skills.add(called ?? frontmatter(file).name ?? basename(dir));
    docs.push(file);
    return true;
  };
  const folder = (dir: string) => {
    for (const e of entries(dir)) skill(join(dir, e), e);
  };
  folder(join(root, "skills"));
  for (const p of paths("skills")) if (!skill(at(p))) folder(at(p));
  if (!skills.size) skill(root);

  const command = (called: string, file?: string) => {
    skills.add(called);
    if (file) docs.push(file);
  };
  const commands = all("commands");
  // A manifest that lists commands replaces the default folder.
  for (const c of commands.length ? commands : ["commands"]) {
    if (isMap(c))
      for (const [called, x] of Object.entries(c))
        command(called, isMap(x) && typeof x.source === "string" ? at(x.source) : undefined);
    else if (typeof c !== "string") continue;
    else if (isDir(at(c))) for (const m of markdown(at(c))) command(m.name, m.file);
    else if (existsSync(at(c))) command(basename(c, ".md"), at(c));
  }
  for (const p of ["agents", ...paths("agents")])
    docs.push(...(isDir(at(p)) ? markdown(at(p)).map((m) => m.file) : [at(p)]));

  const hooks = [
    readJson(join(root, "hooks/hooks.json")),
    ...all("hooks").map((h) => {
      if (typeof h !== "string") return h;
      if (!existsSync(at(h))) throw new Error(`its hooks file ${h} is missing, so Orbit can't tell what its hooks do`);
      return readJson(at(h));
    }),
  ];
  if (hooks.some(answersRequests) || docs.some((f) => frontmatter(f).answers))
    throw new Error(
      "it has a PermissionRequest hook, which can approve a tool call before Orbit's guard has checked it",
    );

  // Claude Code leaves out a plugin whose dependency is off, and says nothing.
  for (const d of listOf(manifest.dependencies)) {
    const needs =
      typeof d === "string"
        ? d
        : isMap(d) && typeof d.name === "string"
          ? d.name + (typeof d.marketplace === "string" ? `@${d.marketplace}` : "")
          : undefined;
    if (needs && !on.some((o) => o === needs || idName(o) === needs))
      throw new Error(`it needs the plugin ${needs}, which isn't on for the same roles. Add that to \`plugins\` too`);
  }
  return { id, name, skills: [...skills].map((s) => `${name}:${s}`) };
}

/** Every plugin Claude Code has, or undefined when it can't say. */
async function listPlugins(cwd: string, exec: PluginExec): Promise<Listed[] | undefined> {
  try {
    // The adapter runs CLAUDE_CODE_EXECUTABLE when it's set. Its bundled copy reads the same plugins as the one on PATH.
    const got = await exec([process.env.CLAUDE_CODE_EXECUTABLE || "claude", "plugin", "list", "--json"], cwd);
    const all: unknown = JSON.parse(got.out);
    return got.ok && Array.isArray(all) ? all.filter(isMap) : undefined;
  } catch {
    return undefined;
  }
}

/** The ID of the plugin a `plugin:skill` name comes from, to show the user. A made-up marketplace when Claude Code has no such plugin. */
export async function pluginIdOf(skill: string, cwd: string, exec: PluginExec = run): Promise<string> {
  const name = skill.split(":")[0]!;
  return (
    (await listPlugins(cwd, exec))?.find((p) => p.id && idName(p.id) === name && (p.readFromFolder || p.installPath))
      ?.id ?? `${name}@<marketplace>`
  );
}

/**
 * Whether Claude Code can turn on each of these plugins in a session that runs in cwd, and the skills of the ones it can.
 * Claude Code ignores an ID it doesn't have, so Orbit has to look. With no plugins it runs nothing.
 */
export async function checkPlugins(ids: string[], cwd: string, exec: PluginExec = run): Promise<PluginCheck> {
  if (!ids.length) return { plugins: [], problems: [] };
  const listed = await listPlugins(cwd, exec);
  if (!listed)
    return {
      plugins: [],
      problems: ids.map((id) => ({
        id,
        why: "`claude plugin list --json` gave no answer, so Orbit can't check it. Put an up-to-date `claude` on your PATH",
      })),
    };
  const plugins: Plugin[] = [];
  const problems: PluginCheck["problems"] = [];
  const here = real(cwd);
  for (const id of new Set(ids)) {
    const fail = (why: string) => problems.push({ id, why });
    const mine = listed.filter((p) => p.id === id);
    // One ID can be installed for the user and again for a project. Any copy left here could be the one that loads.
    const usable = mine.filter((p) => !p.projectPath || within(real(p.projectPath), here));
    // A marketplace that's a local folder is read in place, not from the installed copy.
    const roots = [...new Set(usable.map((p) => p.readFromFolder || p.installPath || "").filter(Boolean))];
    const gone = roots.find((r) => !isDir(r));
    if (!mine.length) fail("it isn't installed. `claude plugin list` shows the IDs you have");
    else if (!usable.length)
      fail(
        `it's installed only for ${mine.map((p) => p.projectPath).join(" and ")}. Install it for your user, or for this repo`,
      );
    else if (!roots.length)
      fail(
        usable.flatMap((p) => p.notes ?? [])[0] ?? "Claude Code gives no folder for it, so Orbit can't check its hooks",
      );
    else if (gone) fail(`its folder ${gone} is missing. Install it again`);
    else
      try {
        const read = roots.map((r) => readPlugin(id, r, ids));
        plugins.push({ id, name: read[0]!.name, skills: [...new Set(read.flatMap((p) => p.skills))] });
      } catch (e) {
        fail(e instanceof Error ? e.message : String(e));
      }
  }
  return { plugins, problems };
}

/** Each problem as a sentence of its own. */
export const pluginProblems = (problems: PluginCheck["problems"]) =>
  problems.map((p) => `The plugin "${p.id}" can't be turned on: ${p.why}.`).join(" ");

/** Whether a skill's name is a plugin's: `plugin:skill`. One in a repo's subfolder has a path before the colon. */
export const isPluginSkill = (name: string) => /^[^/:]+:./.test(name);

/** Why a session with these plugins on can't use a plugin's skill: `off` when its plugin isn't one of them, or it has no such skill. */
export function pluginSkillProblem(name: string, on: Plugin[]): { off: boolean; why: string } | undefined {
  const from = on.filter((p) => name.startsWith(p.name + ":"));
  if (!from.length) return { off: true, why: "its plugin isn't on" };
  if (from.some((p) => p.skills.includes(name))) return undefined;
  return { off: false, why: `${from[0]!.id} has no such skill. It has ${from[0]!.skills.join(", ") || "none"}` };
}
