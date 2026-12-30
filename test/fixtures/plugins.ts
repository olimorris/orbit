import { chmodSync, mkdirSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import type { PluginExec } from "../../src/acp/plugins.ts";
import { tempDir } from "../temp.ts";

/** One plugin as `claude plugin list --json` gives it. */
export type Entry = {
  id: string;
  scope?: string;
  projectPath?: string;
  installPath?: string;
  readFromFolder?: string;
  notes?: string[];
};

/** A folder of made-up plugins. add writes one's files, given as { path: text or JSON }, and returns its list entry. */
export function pluginShelf() {
  const dir = tempDir("orbit-plugins-");
  const list: Entry[] = [];
  const write = (file: string, body: unknown) => {
    mkdirSync(dirname(file), { recursive: true });
    writeFileSync(file, typeof body === "string" ? body : JSON.stringify(body));
  };
  const add = (id: string, files: Record<string, unknown> = {}, more: Partial<Entry> = {}) => {
    const root = join(dir, `${list.length}-${id}`);
    mkdirSync(root, { recursive: true });
    for (const [path, body] of Object.entries(files)) write(join(root, path), body);
    const entry = { id, scope: "user", installPath: root, ...more };
    list.push(entry);
    write(join(dir, "list.json"), list);
    return entry;
  };
  const calls: string[][] = [];
  const exec: PluginExec = async (cmd) => {
    calls.push(cmd);
    return { ok: true, out: JSON.stringify(list) };
  };
  /** Points Orbit at this shelf in place of the machine's own Claude Code. Returns what puts it back. */
  const install = () => {
    const bin = join(dir, "claude");
    writeFileSync(bin, `#!/bin/sh\ncat '${join(dir, "list.json")}'\n`);
    chmodSync(bin, 0o755);
    const set = { CLAUDE_CODE_EXECUTABLE: bin, CLAUDE_CODE_PLUGIN_CACHE_DIR: dir, CLAUDE_CONFIG_DIR: dir };
    const before = Object.keys(set).map((k) => [k, process.env[k]] as const);
    Object.assign(process.env, set);
    return () => {
      for (const [k, v] of before)
        if (v === undefined) delete process.env[k];
        else process.env[k] = v;
    };
  };
  return { dir, list, add, write, exec, calls, install };
}

export const skillMd = (name: string, extra = "") => `---\nname: ${name}\ndescription: d\n${extra}---\nBody\n`;
