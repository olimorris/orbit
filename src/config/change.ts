import { randomUUID } from "node:crypto";
import {
  chmodSync,
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  renameSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { homedir, tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { parse } from "yaml";
import { isMap } from "./lifecycle.ts";
import { oldNames } from "./renamed.ts";
import { FILES, liveIn, orchestratorsIn, reachOrchestrator } from "./settings.ts";
import { isFullFolder, isListed } from "./sandbox-settings.ts";
import { checkConfig } from "./load.ts";

/**
 * A config change (ADR 0034): a config file the user said yes to. The orchestrator proposes the whole new
 * file, or text to replace in it (ADR 0042), Orbit's code checks it with the loaders' own checks, the user answers a plan question holding the diff, and only
 * a yes writes it. The pending change is saved in .orbit/state/config-change.json, so a reload or restart keeps it.
 * outside-write.ts shares the replacing, the diff, the fence, the options and the write for files outside the repo.
 */

/** The only files the orchestrator can change. */
export const CONFIG_FILES = [FILES.workflow, FILES.team, FILES.mine] as const;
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
    return CONFIG_FILES.includes(p?.file) && typeof p.content === "string" && typeof p.question === "string"
      ? p
      : undefined;
  } catch {
    return undefined;
  }
}

export const savePendingChange = (repo: string, change: PendingChange | undefined) =>
  savePending(pendingFile(repo), change);

/** Saves what waits on the user's answer as JSON, or with none, clears it. */
export function savePending(file: string, pending: object | undefined) {
  if (!pending) return rmSync(file, { force: true });
  replaceFile(file, JSON.stringify(pending, null, 2) + "\n");
}

/**
 * Writes a whole file beside `target` and renames it over it, so a failed write leaves the old one. target is a real
 * path: a link there would be replaced. mode is the permissions to keep, such as a script's executable bit.
 */
export function replaceFile(target: string, content: string, mode?: number) {
  mkdirSync(dirname(target), { recursive: true });
  const tmp = `${target}.${randomUUID().slice(0, 8)}.tmp`;
  try {
    writeFileSync(tmp, content, { flag: "wx", ...(mode === undefined ? {} : { mode }) });
    // The umask may have taken bits off the mode above.
    if (mode !== undefined) chmodSync(tmp, mode);
    renameSync(tmp, target);
  } catch (e) {
    rmSync(tmp, { force: true });
    throw e;
  }
}

/** Whether an answer picks the option that writes. */
export function isYes(answer: string): boolean {
  const a = answer.trim().toLowerCase();
  return /^a\)(\s|$)/.test(a) || a === "a" || a === "yes" || a === YES.toLowerCase();
}

/** Where a config file is on disk. */
export const configPath = (repo: string, file: ConfigFile, home = homedir()) =>
  file.startsWith("~/") ? join(home, file.slice(2)) : join(repo, file);

const read = (path: string) => (existsSync(path) ? readFileSync(path, "utf8") : undefined);

/** What's wrong with `content` as `file`, in plain lines. Empty when Orbit can launch with it. Warnings Orbit runs past aren't here. */
async function check(
  repo: string,
  file: ConfigFile,
  content: string,
  home: string,
): Promise<{ errors: string[]; skipped: string[] }> {
  let parsed: unknown;
  try {
    parsed = file.endsWith(".yaml") ? parse(content) : JSON.parse(content);
  } catch (e) {
    return {
      errors: [`${file} doesn't parse: ${e instanceof Error ? e.message.split("\n")[0] : String(e)}`],
      skipped: [],
    };
  }
  if (parsed !== null && parsed !== undefined && (typeof parsed !== "object" || Array.isArray(parsed)))
    return {
      errors: [`${file} must be a map of settings, not ${Array.isArray(parsed) ? "a list" : "a single value"}.`],
      skipped: [],
    };
  if (file.endsWith(".json") && (parsed === null || parsed === undefined))
    return { errors: [`${file} must be a JSON object.`], skipped: [] };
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
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

type Op = { op: " " | "-" | "+"; line: string };

/** Past this many cells the table would take too much memory, so the changed part shows as all removed, then all added. */
const MOST_CELLS = 25_000_000;

/** The kept, removed and added lines between two texts, by their longest common subsequence. */
function changedLines(a: string[], b: string[]): Op[] {
  if (!a.length || !b.length || a.length * b.length > MOST_CELLS)
    return [...a.map((line): Op => ({ op: "-", line })), ...b.map((line): Op => ({ op: "+", line }))];
  const lcs: number[][] = Array.from({ length: a.length + 1 }, () => new Array(b.length + 1).fill(0));
  for (let i = a.length - 1; i >= 0; i--)
    for (let j = b.length - 1; j >= 0; j--)
      lcs[i]![j] = a[i] === b[j] ? lcs[i + 1]![j + 1]! + 1 : Math.max(lcs[i + 1]![j]!, lcs[i]![j + 1]!);
  const ops: Op[] = [];
  let i = 0,
    j = 0;
  while (i < a.length || j < b.length) {
    if (i < a.length && j < b.length && a[i] === b[j]) {
      ops.push({ op: " ", line: a[i]! });
      i++;
      j++;
    }
    // On a tie take the removal first, so each changed run shows its "-" lines before its "+" lines.
    else if (i < a.length && (j === b.length || lcs[i + 1]![j]! >= lcs[i]![j + 1]!))
      ops.push({ op: "-", line: a[i++]! });
    else ops.push({ op: "+", line: b[j++]! });
  }
  return ops;
}

/** A unified diff of `before` against `after`, with 3 lines of context. Empty when they're the same. */
export function unifiedDiff(before: string, after: string, from = "current", to = "proposed"): string {
  const a = before === "" ? [] : before.replace(/\n$/, "").split("\n");
  const b = after === "" ? [] : after.replace(/\n$/, "").split("\n");
  // The table below grows with both sides, so the lines they share at each end stay out of it.
  let head = 0,
    tail = 0;
  while (head < a.length && head < b.length && a[head] === b[head]) head++;
  while (tail < a.length - head && tail < b.length - head && a[a.length - 1 - tail] === b[b.length - 1 - tail]) tail++;
  const ops: Op[] = [
    ...a.slice(0, head).map((line): Op => ({ op: " ", line })),
    ...changedLines(a.slice(head, a.length - tail), b.slice(head, b.length - tail)),
    ...a.slice(a.length - tail).map((line): Op => ({ op: " ", line })),
  ];
  if (!ops.some((o) => o.op !== " ")) return "";
  const CONTEXT = 3;
  const keep = ops.map(
    (o, n) => o.op !== " " || ops.slice(Math.max(0, n - CONTEXT), n + CONTEXT + 1).some((x) => x.op !== " "),
  );
  const out = [`--- ${from}`, `+++ ${to}`];
  let n = 0,
    oldAt = 1,
    newAt = 1;
  while (n < ops.length) {
    if (!keep[n]) {
      if (ops[n]!.op !== "+") oldAt++;
      if (ops[n]!.op !== "-") newAt++;
      n++;
      continue;
    }
    let end = n;
    while (end < ops.length && keep[end]) end++;
    const hunk = ops.slice(n, end);
    const oldN = hunk.filter((o) => o.op !== "+").length;
    const newN = hunk.filter((o) => o.op !== "-").length;
    out.push(`@@ -${oldN ? oldAt : oldAt - 1},${oldN} +${newN ? newAt : newAt - 1},${newN} @@`);
    for (const o of hunk) out.push(o.op + o.line);
    oldAt += oldN;
    newAt += newN;
    n = end;
  }
  return out.join("\n");
}

/** A diff as a code block. Its fence is longer than any backtick run in the diff, so a fence inside a file can't close it early. */
export function fenced(diff: string): string {
  const longest = (diff.match(/`+/g) ?? []).reduce((n, run) => Math.max(n, run.length), 0);
  const fence = "`".repeat(Math.max(3, longest + 1));
  return `${fence}diff\n${diff.replace(/\n+$/, "")}\n${fence}`;
}

/** What's wrong with how a file's change was sent, or undefined when it's one of content and replacements, well formed. */
export function changeProblem(content: unknown, replacements: unknown): string | undefined {
  const sent = (v: unknown) => v !== undefined && v !== null;
  if (sent(content) === sent(replacements))
    return `send content or replacements, ${sent(content) ? "not both" : "one of the two"}.`;
  if (sent(content)) return typeof content === "string" ? undefined : "content must be the whole new file, as text.";
  const ok = (r: any) => typeof r?.find === "string" && r.find !== "" && typeof r.replace === "string";
  return Array.isArray(replacements) && replacements.length && replacements.every(ok)
    ? undefined
    : "replacements must be a list of at least one { find, replace }, both text, with find not empty.";
}

/**
 * The whole new content of `file`, from what changeProblem passed. Replacements go in list order, each into the result
 * of the one before, and each find must be there exactly once. before is the file's text, or null when there's none.
 */
export function newContent(file: string, before: string | null, content: unknown, replacements: unknown): string {
  if (typeof content === "string") return content;
  if (before === null)
    throw new Error(`${file} doesn't exist, so there's nothing to replace in it. Send content, the whole new file.`);
  const list = replacements as { find: string; replace: string }[];
  return list.reduce((text, { find, replace }, i) => {
    const at = text.indexOf(find);
    const which = `${file}: replacement ${i + 1} of ${list.length}`;
    const after = i ? " after the replacements before it" : "";
    if (at < 0)
      throw new Error(
        `${which} failed: its find is missing from the file${after}. Read the file and copy the text exactly.`,
      );
    if (text.indexOf(find, at + 1) >= 0)
      throw new Error(
        `${which} failed: its find is repeated in the file${after}. Send a longer find that's there once.`,
      );
    // Sliced, not String.replace, which would read $& or $1 in the new text as a pattern.
    return text.slice(0, at) + replace + text.slice(at + find.length);
  }, before);
}

/** A file's bytes as text, byte order mark and all. Throws on bytes a write couldn't keep. */
export function utf8(bytes: Uint8Array): string {
  try {
    return new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(bytes);
  } catch {
    throw new Error("it isn't UTF-8 text, so a diff can't show it");
  }
}

/** What Orbit asks the user: the question text and its yes/no options. Throws with the reason when the change can't be proposed. */
export async function proposeChange(
  repo: string,
  file: unknown,
  sent: { content?: unknown; replacements?: unknown },
  home = homedir(),
): Promise<{ file: ConfigFile; content: string; text: string; options: string[] }> {
  if (!CONFIG_FILES.includes(file as ConfigFile))
    throw new Error(`file must be one of ${CONFIG_FILES.join(", ")}. Orbit changes no other file.`);
  const target = file as ConfigFile;
  const wrong = changeProblem(sent.content, sent.replacements);
  if (wrong) throw new Error(`${target}: ${wrong}`);
  const path = configPath(repo, target, home);
  let now: string | undefined;
  // Replacements keep the rest of the file, so it must survive being read as text.
  try {
    now = sent.replacements && existsSync(path) ? utf8(readFileSync(path)) : read(path);
  } catch (e) {
    throw new Error(`${target}: ${e instanceof Error ? e.message : String(e)}.`);
  }
  const content = newContent(target, now ?? null, sent.content, sent.replacements);
  const before = now ?? "";
  const { errors, skipped } = await check(repo, target, content, home);
  if (errors.length)
    throw new Error(
      `Refused: Orbit couldn't launch with this ${target}. Nothing was asked and nothing changed.\n${errors.map((e) => `- ${e}`).join("\n")}\nFix it and call update_config again.`,
    );
  const diff = unifiedDiff(before, content, before === "" ? "/dev/null" : target, target);
  if (!diff) throw new Error(`Nothing to change: ${target} already holds that content.`);
  const lines = [`Change ${target}?`, "", fenced(diff)];
  if (skipped.length) lines.push("", "Orbit would skip these when it reads the file:", ...skipped.map((s) => `- ${s}`));
  return { file: target, content, text: lines.join("\n"), options: [YES, NO] };
}

/** A config with each setting inside a block that has a timing of its own as a key of its own, by its full name. */
function splitLive(file: ConfigFile, config: Record<string, unknown>): Record<string, unknown> {
  const out = { ...config };
  for (const name of [...liveIn(file), ...orchestratorsIn(file)]) {
    const [block, key] = name.split(".");
    if (!key || !isMap(out[block!])) continue;
    const { [key]: value, ...rest } = out[block!] as Record<string, unknown>;
    delete out[block!];
    if (Object.keys(rest).length) out[block!] = rest;
    out[name] = value;
  }
  return out;
}

/** Settings Orbit reads again as it runs: the simple ones the table says so of, and two that aren't in it. */
const isLive = (file: ConfigFile, key: string) =>
  (file !== FILES.workflow && (key === "autonomy" || key === "budget")) || (liveIn(file) as string[]).includes(key);

/** Settings Orbit reads each time it starts a stage agent's session, from either config.json. */
const isPerSession = (file: ConfigFile, key: string) =>
  file !== ".orbit/workflow.yaml" && (key === "skills" || key === "modelSkills" || key === "plugins");

/** The skills entries that name the orchestrator, as text to compare. Its skills are read at start, not at each session. */
const orchestratorSkills = (skills: unknown) =>
  JSON.stringify(
    Array.isArray(skills) ? skills.filter((e) => Array.isArray(e?.roles) && e.roles.includes("orchestrator")) : [],
  );

/** What Orbit did with an answer, as a line for the chat and the orchestrator. reload: the part of a written change that needs a reload, as the line names it. */
export type Settled = { text: string; reload?: string };

/** When a change takes effect, from the keys that differ. text covers what needs no reload, and what a reload alone doesn't bring to the orchestrator. A simple setting's timing is in settings.ts. The timings follow docs/guide/configuration.md. */
export function takesEffect(file: ConfigFile, before: string | undefined, after: string): Settled {
  const load = (t: string | undefined): Record<string, unknown> => {
    try {
      const v = file.endsWith(".yaml") ? parse(t ?? "") : JSON.parse(t ?? "{}");
      return v && typeof v === "object" ? v : {};
    } catch {
      return {};
    }
  };
  const [a, b] = [load(before), load(after)].map((c) => splitLive(file, c)) as [
    Record<string, unknown>,
    Record<string, unknown>,
  ];
  // An old name does nothing, so taking it out while moving its value needs no reload.
  const old = oldNames(file, "", a).map((r) => r.old);
  const dead = (k: string) => old.includes(k) && !(k in b);
  const changed = [...new Set([...Object.keys(a), ...Object.keys(b)])].filter(
    (k) => !dead(k) && JSON.stringify(a[k]) !== JSON.stringify(b[k]),
  );
  const live = changed.filter((k) => isLive(file, k));
  const perSession = changed.filter((k) => isPerSession(file, k));
  const later = changed.length > live.length + perSession.length;
  // The orchestrator's session carries on through a reload, so what it started with stays until its next one.
  const outlived = changed.filter((k) =>
    ([...orchestratorsIn(file), ...reachOrchestrator(file)] as string[]).includes(k),
  );
  const next = outlived.length
    ? [
        `For the orchestrator, ${outlived.join(" and ")} count${outlived.length === 1 ? "s" : ""} from its next session, because this one carries on through a reload. Type /new after the reload, or /restart.`,
      ]
    : [];
  const forOrchestrator =
    perSession.includes("skills") && orchestratorSkills(a.skills) !== orchestratorSkills(b.skills);
  if (!perSession.length && !later) return { text: "It takes effect now: Orbit reads this setting again as it runs." };
  if (!perSession.length && !live.length) return { text: next.join(" "), reload: "it" };
  const take = (keys: string[]) => `${keys.join(" and ")} take${keys.length === 1 ? "s" : ""} effect`;
  const nextSession = "when the next stage agent session starts.";
  const text = [
    ...(live.length ? [`${take(live)} now.`] : []),
    ...(perSession.length
      ? [live.length || later ? `${take(perSession)} ${nextSession}` : `It takes effect ${nextSession}`]
      : []),
    ...next,
  ].join(" ");
  const reload = [
    ...(forOrchestrator ? ["the orchestrator's part of skills"] : []),
    ...(later ? ["the rest"] : []),
  ].join(" and ");
  return { text, ...(reload ? { reload } : {}) };
}

/**
 * The user answered the plan question `question`. A yes writes the pending change, if it belongs to that question. Any
 * other answer, or a change left by an older question, writes nothing. The change is cleared either way.
 * Returns what it did, or undefined when no change was waiting on this question.
 */
export function settleChange(repo: string, question: string, answer: string, home = homedir()): Settled | undefined {
  const pending = pendingChange(repo);
  if (!pending) return undefined;
  savePendingChange(repo, undefined);
  if (pending.question !== question) return undefined;
  if (!isYes(answer)) return { text: `Orbit left ${pending.file} as it was.` };
  const path = configPath(repo, pending.file, home);
  try {
    const before = read(path);
    // A symlinked config: write the file it points to, so the link stays.
    let target = path;
    try {
      target = realpathSync(path);
    } catch {
      /* missing, or a dangling link: write the path itself */
    }
    replaceFile(target, pending.content);
    const { text, reload } = takesEffect(pending.file, before, pending.content);
    return { text: [`Orbit wrote ${pending.file}.`, text].filter(Boolean).join(" "), ...(reload ? { reload } : {}) };
  } catch (e) {
    return {
      text: `Orbit couldn't write ${pending.file}: ${e instanceof Error ? e.message : String(e)}. It's unchanged.`,
    };
  }
}

/** Where each member of a JSON object or list starts and ends in its text. at: the opening bracket. The text must parse. */
function membersOf(text: string, at: number): { start: number; end: number }[] {
  const out: { start: number; end: number }[] = [];
  let depth = 1,
    start = -1,
    end = -1;
  for (let i = at + 1; ; i++) {
    const c = text[i]!;
    if (/\s/.test(c)) continue;
    if (c === "]" || c === "}") depth--;
    if (!depth || (depth === 1 && c === ",")) {
      if (start >= 0) out.push({ start, end });
      if (!depth) return out;
      start = -1;
      continue;
    }
    if (start < 0) start = i;
    if (c === "[" || c === "{") depth++;
    if (c === '"') while (text[++i] !== '"') if (text[i] === "\\") i++;
    end = i + 1;
  }
}

/** The text with a member put last in the object or list that opens at `at`, laid out as the ones before it are. */
function withMember(text: string, at: number, member: string, first: (inside: string) => string): string {
  const all = membersOf(text, at),
    last = all.at(-1);
  if (last) {
    const between = all[1] ? text.slice(all[0]!.end, all[1].start) : "," + (text.slice(at + 1, all[0]!.start) || " ");
    return text.slice(0, last.end) + between + member + text.slice(last.end);
  }
  const close = at + 1 + /^\s*/.exec(text.slice(at + 1))![0].length;
  return text.slice(0, at + 1) + first(member) + text.slice(close);
}

const WORKER_LIST = "reposWithoutWorkerSandbox";

/**
 * The user said yes to turning the sandbox off for this repo's workers: adds the repo to the setting in the personal
 * config, and changes nothing else in the file, its layout included. A repo that's listed already is left as it is.
 * Throws with why when it can't, having written nothing.
 */
export function takeOutWorkers(repo: string, home = homedir()) {
  const path = configPath(repo, FILES.mine, home);
  let target = path,
    before: string | undefined;
  if (lstatSync(path, { throwIfNoEntry: false })) {
    // A symlinked config: write the file it points to, so the link stays. One that points nowhere throws here.
    target = realpathSync(path);
    before = utf8(readFileSync(target));
  }
  const entry = JSON.stringify(repo),
    member = `${JSON.stringify(WORKER_LIST)}: [${entry}]`;
  if (before === undefined || !before.trim()) return replaceFile(target, `{\n  ${member}\n}\n`);
  const config: unknown = JSON.parse(before);
  if (!isMap(config)) throw new Error("it isn't a JSON object");
  const list = config[WORKER_LIST];
  if (list !== undefined && !Array.isArray(list)) throw new Error(`${WORKER_LIST} in it isn't a list`);
  // As the setting is read: an entry that isn't a full path counts for nothing.
  if (Array.isArray(list) && isListed(repo, list.filter(isFullFolder), home)) return;
  const top = before.indexOf("{");
  let after: string;
  if (!list) after = withMember(before, top, member, (m) => `\n  ${m}\n`);
  else {
    // JSON takes the last of two members with one name.
    const at = membersOf(before, top).findLast(({ start, end }) =>
      Object.hasOwn(JSON.parse(`{${before.slice(start, end)}}`), WORKER_LIST),
    )!;
    const colon = before.indexOf(":", at.start + /^"(?:[^"\\]|\\.)*"/.exec(before.slice(at.start))![0].length);
    after = withMember(before, before.indexOf("[", colon), entry, (m) => m);
  }
  // Read back before it's written, so a slip here never costs the user a setting.
  if (
    !Bun.deepEquals(JSON.parse(after), { ...config, [WORKER_LIST]: [...((list as unknown[] | undefined) ?? []), repo] })
  )
    throw new Error("Orbit couldn't add the repo to it safely");
  replaceFile(target, after, statSync(target).mode & 0o777);
}
