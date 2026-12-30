import { mkdir, readdir } from "node:fs/promises";
import { join } from "node:path";
import { log } from "./log.ts";

/**
 * What's known about the repo, as plain markdown files in .orbit/state/knowledge/: research notes, findings,
 * decisions and flaky tests. Every agent reads and adds to it through Orbit's MCP server.
 */
export const KINDS = ["research", "finding", "decision", "flaky-test"] as const;
export type Kind = (typeof KINDS)[number];
export type Entry = { name: string; kind: Kind; title: string; by?: string; added: string };
export type Hit = Entry & { snippet: string };

const slug = (s: string) =>
  s
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-|-$/g, "")
    .slice(0, 50) || "note";
export const isKind = (k: unknown): k is Kind => (KINDS as readonly string[]).includes(k as string);

function parse(name: string, text: string): Entry | undefined {
  const field = (f: string) => text.match(new RegExp(`^- ${f}: (.+)$`, "m"))?.[1]?.trim();
  const kind = field("Kind");
  if (!isKind(kind)) return undefined;
  return {
    name,
    kind,
    title: text.match(/^# (.+)$/m)?.[1]?.trim() ?? name,
    by: field("By"),
    added: field("Added") ?? "",
  };
}

export class Knowledge {
  readonly dir: string;
  constructor(repo: string) {
    this.dir = join(repo, ".orbit/state/knowledge");
  }

  /** Saves a note as <kind>-<title>.md and returns its name. A title already used gets a number. */
  async add(n: { kind: Kind; title: string; body: string; by?: string }): Promise<string> {
    await mkdir(this.dir, { recursive: true });
    const base = `${n.kind}-${slug(n.title)}`;
    let name = base + ".md";
    for (let i = 2; await Bun.file(join(this.dir, name)).exists(); i++) name = `${base}-${i}.md`;
    const head = [
      `# ${n.title.trim()}`,
      "",
      `- Kind: ${n.kind}`,
      ...(n.by ? [`- By: ${n.by}`] : []),
      `- Added: ${new Date().toISOString()}`,
    ];
    await Bun.write(join(this.dir, name), head.join("\n") + "\n\n" + n.body.trim() + "\n");
    log("mcp", "knowledge_add", { name, kind: n.kind, title: n.title, chars: n.body.length }, n.by);
    return name;
  }

  /** Every note, newest first, optionally of one kind. */
  async list(kind?: Kind): Promise<Entry[]> {
    const names = (await readdir(this.dir).catch(() => [] as string[])).filter((f) => f.endsWith(".md"));
    const entries = await Promise.all(names.map(async (f) => parse(f, await Bun.file(join(this.dir, f)).text())));
    return entries
      .filter((e): e is Entry => !!e && (!kind || e.kind === kind))
      .sort((a, b) => b.added.localeCompare(a.added) || a.name.localeCompare(b.name));
  }

  /** A note's whole text. Takes the name with or without .md. Undefined when there's none. */
  async read(name: string): Promise<string | undefined> {
    const file = name.endsWith(".md") ? name : name + ".md";
    if (!/^[\w.-]+$/.test(file) || file.includes("..")) return undefined;
    const f = Bun.file(join(this.dir, file));
    return (await f.exists()) ? f.text() : undefined;
  }

  /** Notes that mention every word of the query, best first, each with the first line that matches. */
  async search(query: string, kind?: Kind, max = 10): Promise<Hit[]> {
    const terms = query.toLowerCase().split(/\s+/).filter(Boolean);
    if (!terms.length) return [];
    const hits: (Hit & { score: number })[] = [];
    for (const e of await this.list(kind)) {
      const text = (await this.read(e.name)) ?? "";
      const lower = text.toLowerCase();
      if (!terms.every((t) => lower.includes(t))) continue;
      const line =
        text
          .split("\n")
          .find((l) => !l.startsWith("#") && !l.startsWith("- ") && terms.some((t) => l.toLowerCase().includes(t))) ??
        e.title;
      const score =
        terms.reduce((n, t) => n + lower.split(t).length - 1, 0) +
        (terms.some((t) => e.title.toLowerCase().includes(t)) ? 5 : 0);
      hits.push({ ...e, snippet: line.trim().slice(0, 200), score });
    }
    return hits
      .sort((a, b) => b.score - a.score)
      .slice(0, max)
      .map(({ score: _s, ...h }) => h);
  }
}
