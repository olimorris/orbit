import { readdir } from "node:fs/promises";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

/**
 * Orbit's own user docs: README.md and docs/guide/*.md. Read from Orbit's install, relative to this file, never from
 * the user's repo. The orchestrator reads them through the docs_search and docs_read tools.
 */
/** The install root from a module URL, decoded: a path with a space has %20 in the URL. */
export const rootOf = (url: string) => fileURLToPath(new URL("..", url));
const root = rootOf(import.meta.url);
const guide = "docs/guide";

export type DocHit = { name: string; snippet: string };

/** Every doc's name, README.md first, then the guides by name. */
export async function listDocs(): Promise<string[]> {
  const guides = (await readdir(join(root, guide)).catch(() => [] as string[])).filter((f) => f.endsWith(".md")).sort();
  return ["README.md", ...guides.map((f) => `${guide}/${f}`)];
}

/** A doc's whole text by its name. Undefined for any name that isn't in the list, so a path like ../x never reads a file. */
export async function readDoc(name: string): Promise<string | undefined> {
  if (!(await listDocs()).includes(name)) return undefined;
  const f = Bun.file(join(root, name));
  return (await f.exists()) ? f.text() : undefined;
}

/** Docs that mention every word of the query, best first, each with the first line that matches. */
export async function searchDocs(query: string, max = 10): Promise<DocHit[]> {
  const terms = query.toLowerCase().split(/\s+/).filter(Boolean);
  if (!terms.length) return [];
  const hits: (DocHit & { score: number })[] = [];
  for (const name of await listDocs()) {
    const text = (await readDoc(name)) ?? "";
    const lower = text.toLowerCase();
    if (!terms.every((t) => lower.includes(t))) continue;
    const lines = text.split("\n");
    const line = lines.find((l) => terms.every((t) => l.toLowerCase().includes(t))) ?? lines.find((l) => terms.some((t) => l.toLowerCase().includes(t))) ?? name;
    const score = terms.reduce((n, t) => n + lower.split(t).length - 1, 0) + (terms.some((t) => name.toLowerCase().includes(t)) ? 5 : 0);
    hits.push({ name, snippet: line.trim().slice(0, 200), score });
  }
  return hits.sort((a, b) => b.score - a.score).slice(0, max).map(({ score: _s, ...h }) => h);
}
