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

/** Finds a search word where a word starts, whatever its ending: "change" finds "changing". A short word matches alone, or with an s. */
function wordPattern(term: string): RegExp {
  const stem = term.length > 3 ? term.replace(/(?<=...)(?:ing|ed|es|s|e)$/, "") : term;
  return new RegExp(`(?<!\\w)${stem.replace(/[^\w\s]/g, "\\$&")}${term.length > 3 ? "" : "s?(?!\\w)"}`, "g");
}

/**
 * How well each doc matches the terms, as BM25: a word that few docs have counts for more, so "a" counts for almost
 * nothing, and a long doc doesn't win by its length. The heading that matches best adds to it, since a page explains
 * what its headings name. More of a heading's words matching counts for more.
 */
function scores(texts: string[], terms: string[]): number[] {
  const patterns = terms.map(wordPattern);
  const counts = texts.map((t) => patterns.map((p) => t.match(p)?.length ?? 0));
  const rarity = terms.map((_, i) => {
    const having = counts.filter((c) => c[i]! > 0).length;
    return Math.log(1 + (texts.length - having + 0.5) / (having + 0.5));
  });
  const average = texts.reduce((n, t) => n + t.length, 0) / texts.length;
  return texts.map((text, d) => {
    const long = 1.2 * (0.25 + 0.75 * (text.length / average));
    const body = counts[d]!.reduce((sum, n, i) => sum + (rarity[i]! * n * 2.2) / (n + long), 0);
    const headings = (text.match(/^#+ .*$/gm) ?? []).map((h) => {
      const matched = patterns.map((p, i) => (h.match(p) ? rarity[i]! : 0));
      const share = matched.filter((n) => n > 0).length / (h.split(/\s+/).length - 1);
      return share * matched.reduce((a, b) => a + b, 0);
    });
    return body + 2 * Math.max(0, ...headings);
  });
}

/**
 * Docs that mention every word of the query, best first, each with the first line that matches. When no doc has every
 * word, the docs that have the most of them.
 */
export async function searchDocs(query: string, max = 50): Promise<DocHit[]> {
  const terms = [...new Set(query.toLowerCase().split(/\s+/).filter(Boolean))];
  const docs = await Promise.all((await listDocs()).map(async (name) => ({ name, text: (await readDoc(name)) ?? "" })));
  const score = scores(
    docs.map((d) => d.text.toLowerCase()),
    terms,
  );
  const hits: (DocHit & { found: number; score: number })[] = [];
  for (const [i, { name, text }] of docs.entries()) {
    const lower = text.toLowerCase();
    const found = terms.filter((t) => lower.includes(t)).length;
    if (!found) continue;
    const lines = text.split("\n");
    const line =
      lines.find((l) => terms.every((t) => l.toLowerCase().includes(t))) ??
      lines.find((l) => terms.some((t) => l.toLowerCase().includes(t))) ??
      name;
    hits.push({ name, snippet: line.trim().slice(0, 200), found, score: score[i]! });
  }
  const most = Math.max(...hits.map((h) => h.found));
  return hits
    .filter((h) => h.found === most)
    .sort((a, b) => b.score - a.score)
    .slice(0, max)
    .map(({ name, snippet }) => ({ name, snippet }));
}
