import { join } from "node:path";

/**
 * Says a task's owned paths in the sandbox's own words. `srt` reads some patterns differently from `isOwned` (owned.ts), so
 * none is passed on as written. What this gives never opens a file that `isOwned` refuses, apart from one whose name
 * differs only in case. Where the two can't be made equal it opens less, and the agent's edit is refused.
 */

/** One path, whatever it's called. srt reads a plain string with a `*` or a `[` in it as a pattern. */
export type Exactly = { path: string; literal: true };

export type OwnedPolicy = {
  /** What srt's allowWrite takes. */
  write: (string | Exactly)[];
  /** Regular expressions for the folders an owned file can be in. Only a new folder may be made there, never a file (new-folders.mjs). */
  folders: string[];
};

/** More patterns than this from one with braces isn't opened. macOS refuses a policy that's too long. */
const MOST_BRANCHES = 64;

/**
 * Names srt never lets a command write in the folder it starts in, or in any folder below. They set up programs that run
 * later, outside the sandbox. `.git` is Orbit's own: a worktree's is a file that says where its repo is.
 */
export const ALWAYS_SHUT = [
  ".gitconfig", ".gitmodules", ".bashrc", ".bash_profile", ".zshrc", ".zprofile", ".profile", ".ripgreprc", ".mcp.json",
  ".vscode", ".idea", ".claude/commands", ".claude/agents", ".git",
];

const isGlob = (p: string) => p.includes("*");
const inRegex = (text: string) => text.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
/** Text as srt's patterns spell it. A wildcard in brackets stands for itself. */
const inGlob = (text: string) => text.replace(/[[*?]/g, "[$&]");
/** Every segment of a path isOwned sees is a real name, so a pattern with one of these matches nothing. */
const isName = (segment: string) => segment !== "" && segment !== "." && segment !== "..";

/** The end of the set that starts at this `[`, or -1 when nothing closes it. A `]` that comes first is one of its characters. */
function setEnd(p: string, at: number): number {
  let i = at + 1;
  if (p[i] === "!" || p[i] === "^") i++;
  for (let first = true; i < p.length; i++, first = false) {
    if (p[i] === "\\") i++;
    else if (p[i] === "]" && !first) return i;
  }
  return -1;
}

/** Marks where a brace was, so a `*` on each side of one never reads as a `**`. */
const SEAM = "\0";

/** A pattern with its braces written out, one for each branch. Undefined when there are too many. */
function branches(p: string): string[] | undefined {
  for (let i = 0; i < p.length; i++) {
    if (p[i] === "\\") { i++; continue; }
    if (p[i] === "[") { const end = setEnd(p, i); if (end > 0) i = end; continue; }
    if (p[i] !== "{") continue;
    const parts: string[] = [];
    let depth = 0, from = i + 1, end = -1;
    for (let j = i; j < p.length && end < 0; j++) {
      if (p[j] === "\\") j++;
      else if (p[j] === "[") { const close = setEnd(p, j); if (close > 0) j = close; }
      else if (p[j] === "{") depth++;
      else if (p[j] === "}" && --depth === 0) { parts.push(p.slice(from, j)); end = j; }
      else if (p[j] === "," && depth === 1) { parts.push(p.slice(from, j)); from = j + 1; }
    }
    if (end < 0) continue;
    const all: string[] = [];
    for (const part of parts) {
      const more = branches(p.slice(0, i) + SEAM + part + SEAM + p.slice(end + 1));
      if (!more || (all.push(...more), all.length > MOST_BRANCHES)) return undefined;
    }
    return all;
  }
  return [p];
}

/**
 * A set of characters as srt and macOS both read it. srt has no "not", so one is written as all the others. macOS folds
 * case in a set, and turns a range that starts or ends on a capital into another one. So letters are written small, and
 * no range ends on a capital. One character matches one byte there, so only plain ASCII is ever in a set.
 */
function setOf(body: string): string | undefined {
  const not = body[0] === "!" || body[0] === "^";
  const said = new Set<number>();
  for (let i = not ? 1 : 0; i < body.length; i++) {
    if (body[i] === "\\") i++;
    const from = body.charCodeAt(i);
    let to = from;
    if (body[i + 1] === "-" && i + 2 < body.length) { i += body[i + 2] === "\\" ? 3 : 2; to = body.charCodeAt(i); }
    for (let c = from; c <= to && c < 128; c++) said.add(c);
  }
  const small = (c: number) => (c >= 65 && c <= 90 ? c + 32 : c);
  const folded = new Set([...said].map(small));
  const has = (c: number) => c !== 47 && (c >= 65 && c <= 90 ? undefined : folded.has(c) !== not);
  const runs: [number, number][] = [];
  for (let c = 32, open = -1; c <= 127; c++) {
    // Capitals join the characters on both sides of them and never end a run: macOS has made them small by then.
    const on = c < 127 && has(c);
    if (on === undefined) continue;
    if (on && open < 0) open = c;
    if (on || open < 0) continue;
    runs.push([open, c - 1 >= 65 && c - 1 <= 90 ? 64 : c - 1]);
    open = -1;
  }
  let text = "";
  for (let [from, to] of runs) {
    // srt ends a set at its first `]`, so that one can only be inside a range.
    if (from === 93) from++;
    if (to === 93) to--;
    if (from > to) continue;
    const range = to - from > 1 ? `${String.fromCharCode(from)}-${String.fromCharCode(to)}` : [...new Set([from, to])].map((c) => String.fromCharCode(c)).join("");
    // A `-` on its own comes first, or it would make a range of its neighbours.
    text = range === "-" ? range + text : text + range;
  }
  return text === "" ? undefined : `[${text}]`;
}

/** One segment of a pattern, for srt and as a regular expression. Undefined when it can match nothing. */
function segment(s: string): { glob: string; regex: string } | undefined {
  let glob = "", regex = "";
  let star = false;
  const literal = (text: string) => { star = false; glob += inGlob(text); regex += inRegex(text); };
  for (let i = 0; i < s.length; i++) {
    const c = s[i]!;
    if (c === SEAM) continue;
    if (c === "\\" && i + 1 < s.length) literal(s[++i]!);
    else if (c === "*") { if (!star) { glob += "*"; regex += "[^/]*"; } star = true; }
    else if (c === "?") { star = false; glob += "?"; regex += "[^/]"; }
    else if (c === "[" && setEnd(s, i) > 0) {
      const end = setEnd(s, i), set = setOf(s.slice(i + 1, end));
      if (!set) return undefined;
      star = false;
      glob += set;
      regex += `[${set.slice(1, -1).replace(/[\\^[]/g, "\\$&")}]`;
      i = end;
    } else literal(c);
  }
  return { glob, regex };
}

/** The segments of a pattern with no braces. A `/` inside a set isn't one that splits it. */
function split(p: string): string[] {
  const parts = [""];
  for (let i = 0; i < p.length; i++) {
    const end = p[i] === "[" ? setEnd(p, i) : p[i] === "\\" ? Math.min(i + 1, p.length - 1) : i;
    if (end > i) { parts[parts.length - 1] += p.slice(i, end + 1); i = end; }
    else if (p[i] === "/") parts.push("");
    else parts[parts.length - 1] += p[i]!;
  }
  return parts;
}

/** The owned paths as a policy for this folder, which is given by its real path. */
export function ownedPolicy(cwd: string, owned: string[]): OwnedPolicy {
  const write = new Map<string, string | Exactly>(), folders = new Set<string>();
  const root = inRegex(cwd);
  for (const p of owned) {
    if (!isGlob(p)) {
      const names = p.replace(/\/+$/, "").split("/");
      if (!names.every(isName)) continue;
      const path = join(cwd, ...names);
      write.set(`=${path}`, { path, literal: true });
      names.slice(0, -1).forEach((_, i) => folders.add(`^${root}/${names.slice(0, i + 1).map(inRegex).join("/")}$`));
      continue;
    }
    if (p.startsWith("!")) continue;
    for (const branch of branches(p) ?? []) {
      const names = split(branch).map((n) => n.replace(/^\0+|\0+$/g, ""));
      const parts = names.map((n) => (n === "**" ? n : isName(n) ? segment(n) : undefined));
      if (parts.includes(undefined)) continue;
      const known = parts as ("**" | { glob: string; regex: string })[];
      // srt drops a `/**` at the end, and then matches the folder alone. `/**/*` is everything in it.
      const glob = [...known.map((n) => (n === "**" ? n : n.glob)), ...(known.at(-1) === "**" ? ["*"] : [])].join("/");
      write.set(glob, `${inGlob(cwd)}/${glob}`);
      let before = `^${root}/`;
      for (const n of known.slice(0, -1)) {
        if (n === "**") { folders.add(`${before}.*$`); before += "(.*/)?"; }
        else { folders.add(`${before}${n.regex}$`); before += `${n.regex}/`; }
      }
    }
  }
  return { write: [...write.values()], folders: [...folders] };
}

/** The owned paths the sandbox can't open: a name it always shuts, or a pattern it has no words for. */
export function cantOpen(owned: string[]): string[] {
  const shut = ALWAYS_SHUT.map((n) => `/${n}/`);
  return owned.filter((p) => {
    if (isGlob(p) && (p.startsWith("!") || !branches(p))) return true;
    const path = `/${p.toLowerCase()}/`;
    return shut.some((n) => path.includes(n));
  });
}
