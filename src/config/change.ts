import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { parse } from "yaml";
import { checkConfig } from "./workflow.ts";

/**
 * The orchestrator's one write (ADR 0034): a config file the user said yes to. The orchestrator proposes the whole new
 * file, Orbit's code checks it with the loaders' own checks, the user answers a plan question holding the diff, and only
 * a yes writes it. The pending change is saved in .orbit/state/config-change.json, so a reload or restart keeps it.
 */

/** The only files the orchestrator can change. */
export const CONFIG_FILES = [".orbit/workflow.yaml", ".orbit/config.json", "~/.config/orbit/config.json"] as const;
export type ConfigFile = (typeof CONFIG_FILES)[number];

/** A proposed change waiting for the user's answer. question is the id of the plan question that asks about it. */
export type PendingChange = { file: ConfigFile; content: string; question: string };

/** The option that writes the change. Any other answer leaves the file alone. */
export const YES = "Yes, write it";
export const NO = "No, leave it";

const pendingFile = (repo: string) => join(repo, ".orbit/state/config-change.json");

/** The saved change, or undefined for none or a file that can't be read. */
export function pendingChange(repo: string): PendingChange | undefined {
  try {
    const p = JSON.parse(readFileSync(pendingFile(repo), "utf8"));
    return CONFIG_FILES.includes(p?.file) && typeof p.content === "string" && typeof p.question === "string" ? p : undefined;
  } catch { return undefined; }
}

export function savePendingChange(repo: string, change: PendingChange | undefined) {
  const file = pendingFile(repo);
  if (!change) return rmSync(file, { force: true });
  mkdirSync(dirname(file), { recursive: true });
  const tmp = `${file}.${process.pid}.tmp`;
  writeFileSync(tmp, JSON.stringify(change, null, 2) + "\n");
  renameSync(tmp, file);
}

/** Where a config file is on disk. */
export const configPath = (repo: string, file: ConfigFile, home = homedir()) => (file.startsWith("~/") ? join(home, file.slice(2)) : join(repo, file));

const read = (path: string) => (existsSync(path) ? readFileSync(path, "utf8") : undefined);

/** What's wrong with `content` as `file`, in plain lines. Empty when Orbit can launch with it. Warnings Orbit runs past aren't here. */
async function check(repo: string, file: ConfigFile, content: string, home: string): Promise<{ errors: string[]; skipped: string[] }> {
  let parsed: unknown;
  try { parsed = file.endsWith(".yaml") ? parse(content) : JSON.parse(content); }
  catch (e) { return { errors: [`${file} doesn't parse: ${e instanceof Error ? e.message.split("\n")[0] : String(e)}`], skipped: [] }; }
  if (parsed !== null && parsed !== undefined && (typeof parsed !== "object" || Array.isArray(parsed)))
    return { errors: [`${file} must be a map of settings, not ${Array.isArray(parsed) ? "a list" : "a single value"}.`], skipped: [] };
  if (file.endsWith(".json") && (parsed === null || parsed === undefined)) return { errors: [`${file} must be a JSON object.`], skipped: [] };
  // checkConfig reads files, so give it copies with the proposal in place of the target.
  const dir = mkdtempSync(join(tmpdir(), "orbit-config-"));
  try {
    const fakeRepo = join(dir, "repo");
    const fakeHome = join(dir, "home");
    for (const f of CONFIG_FILES) {
      const body = f === file ? content : read(configPath(repo, f, home));
      if (body === undefined) continue;
      const to = configPath(fakeRepo, f, fakeHome);
      mkdirSync(dirname(to), { recursive: true });
      writeFileSync(to, body);
    }
    const found = await checkConfig(fakeRepo, fakeHome);
    const mine = (p: { file: string }) => p.file === file;
    return {
      errors: [...found.unknownAgents, ...found.lifecycle].filter(mine).map((p) => p.message),
      skipped: found.skipped.filter(mine).map((p) => p.message),
    };
  } finally { rmSync(dir, { recursive: true, force: true }); }
}

/** A unified diff of `before` against `after`, with 3 lines of context. Empty when they're the same. */
export function unifiedDiff(before: string, after: string, from = "current", to = "proposed"): string {
  const a = before === "" ? [] : before.replace(/\n$/, "").split("\n");
  const b = after === "" ? [] : after.replace(/\n$/, "").split("\n");
  // Longest common subsequence, by lines.
  const lcs: number[][] = Array.from({ length: a.length + 1 }, () => new Array(b.length + 1).fill(0));
  for (let i = a.length - 1; i >= 0; i--) for (let j = b.length - 1; j >= 0; j--)
    lcs[i]![j] = a[i] === b[j] ? lcs[i + 1]![j + 1]! + 1 : Math.max(lcs[i + 1]![j]!, lcs[i]![j + 1]!);
  const ops: { op: " " | "-" | "+"; line: string }[] = [];
  let i = 0, j = 0;
  while (i < a.length || j < b.length) {
    if (i < a.length && j < b.length && a[i] === b[j]) { ops.push({ op: " ", line: a[i]! }); i++; j++; }
    // On a tie take the removal first, so each changed run shows its "-" lines before its "+" lines.
    else if (i < a.length && (j === b.length || lcs[i + 1]![j]! >= lcs[i]![j + 1]!)) ops.push({ op: "-", line: a[i++]! });
    else ops.push({ op: "+", line: b[j++]! });
  }
  if (!ops.some((o) => o.op !== " ")) return "";
  const CONTEXT = 3;
  const keep = ops.map((o, n) => o.op !== " " || ops.slice(Math.max(0, n - CONTEXT), n + CONTEXT + 1).some((x) => x.op !== " "));
  const out = [`--- ${from}`, `+++ ${to}`];
  let n = 0, oldAt = 1, newAt = 1;
  while (n < ops.length) {
    if (!keep[n]) { if (ops[n]!.op !== "+") oldAt++; if (ops[n]!.op !== "-") newAt++; n++; continue; }
    let end = n;
    while (end < ops.length && keep[end]) end++;
    const hunk = ops.slice(n, end);
    const oldN = hunk.filter((o) => o.op !== "+").length;
    const newN = hunk.filter((o) => o.op !== "-").length;
    out.push(`@@ -${oldN ? oldAt : oldAt - 1},${oldN} +${newN ? newAt : newAt - 1},${newN} @@`);
    for (const o of hunk) out.push(o.op + o.line);
    oldAt += oldN; newAt += newN;
    n = end;
  }
  return out.join("\n");
}

/** What Orbit asks the user: the question text and its yes/no options. Throws with the reason when the change can't be proposed. */
export async function proposeChange(repo: string, file: unknown, content: unknown, home = homedir()): Promise<{ file: ConfigFile; content: string; text: string; options: string[] }> {
  if (!CONFIG_FILES.includes(file as ConfigFile)) throw new Error(`file must be one of ${CONFIG_FILES.join(", ")}. Orbit changes no other file.`);
  if (typeof content !== "string") throw new Error("content must be the whole new file, as text.");
  const target = file as ConfigFile;
  const before = read(configPath(repo, target, home)) ?? "";
  const { errors, skipped } = await check(repo, target, content, home);
  if (errors.length) throw new Error(`Refused: Orbit couldn't launch with this ${target}. Nothing was asked and nothing changed.\n${errors.map((e) => `- ${e}`).join("\n")}\nFix it and call update_config again.`);
  const diff = unifiedDiff(before, content, before === "" ? "/dev/null" : target, target);
  if (!diff) throw new Error(`Nothing to change: ${target} already holds that content.`);
  // The fence is longer than any backtick run in the diff, so a config holding a fence can't close it early.
  const fence = "`".repeat(Math.max(3, ...(diff.match(/`+/g) ?? []).map((r) => r.length + 1)));
  const lines = [`Change ${target}?`, "", fence + "diff", diff.replace(/\n+$/, ""), fence];
  if (skipped.length) lines.push("", "Orbit would skip these when it reads the file:", ...skipped.map((s) => `- ${s}`));
  return { file: target, content, text: lines.join("\n"), options: [YES, NO] };
}

const isLive = (file: ConfigFile, key: string) => file !== ".orbit/workflow.yaml" && (key === "autonomy" || key === "budget");

/** When a change takes effect, from the keys that differ. The wording follows docs/guide/configuration.md. */
export function takesEffect(file: ConfigFile, before: string | undefined, after: string): string {
  const load = (t: string | undefined): Record<string, unknown> => {
    try { const v = file.endsWith(".yaml") ? parse(t ?? "") : JSON.parse(t ?? "{}"); return v && typeof v === "object" ? v : {}; } catch { return {}; }
  };
  const a = load(before), b = load(after);
  const changed = [...new Set([...Object.keys(a), ...Object.keys(b)])].filter((k) => JSON.stringify(a[k]) !== JSON.stringify(b[k]));
  const live = changed.filter((k) => isLive(file, k));
  const later = changed.filter((k) => !isLive(file, k));
  if (!later.length) return "It takes effect now: Orbit reads this setting again as it runs.";
  if (!live.length) return "It takes effect after /reload or a restart.";
  return `${live.join(" and ")} take${live.length === 1 ? "s" : ""} effect now. The rest takes effect after /reload or a restart.`;
}

/**
 * The user answered the plan question `question`. A yes writes the pending change, if it belongs to that question. Any
 * other answer, or a change left by an older question, writes nothing. The change is cleared either way.
 * Returns the line for the chat and the orchestrator's turn, or undefined when no change was waiting on this question.
 */
export function settleChange(repo: string, question: string, answer: string, home = homedir()): string | undefined {
  const pending = pendingChange(repo);
  if (!pending) return undefined;
  savePendingChange(repo, undefined);
  if (pending.question !== question) return undefined;
  const a = answer.trim().toLowerCase();
  if (!/^a\)(\s|$)/.test(a) && a !== "a" && a !== "yes" && a !== YES.toLowerCase()) return `Orbit left ${pending.file} as it was.`;
  const path = configPath(repo, pending.file, home);
  try {
    const before = read(path);
    mkdirSync(dirname(path), { recursive: true });
    // A symlinked config: write the file it points to, so the link stays.
    let target = path;
    try { target = realpathSync(path); } catch { /* missing, or a dangling link: write the path itself */ }
    const tmp = `${target}.${process.pid}.tmp`;
    writeFileSync(tmp, pending.content);
    renameSync(tmp, target);
    return `Orbit wrote ${pending.file}. ${takesEffect(pending.file, before, pending.content)}`;
  } catch (e) {
    return `Orbit couldn't write ${pending.file}: ${e instanceof Error ? e.message : String(e)}. It's unchanged.`;
  }
}
