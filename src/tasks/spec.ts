const headingOf = (line: string) => /^#{1,6}\s+(.+?)\s*#*\s*$/.exec(line.trim())?.[1]?.trim();
const norm = (s: string) => s.toLowerCase().replace(/\s+/g, " ").trim();

/** The headings a spec template asks for. A heading with a placeholder in it, like "# <Task title>", is the spec's own title, so it isn't one. */
export function requiredHeadings(template: string): string[] {
  const all = template.split("\n").map(headingOf).filter((h): h is string => !!h && !/[<>]/.test(h));
  return [...new Set(all)];
}

/**
 * What's wrong with a submitted spec, in plain words the spec agent can act on. Empty when it's fine: every heading
 * the template names is there, and "Owned paths" has at least one backticked path.
 */
export function checkSpec(markdown: string, template: string): string[] {
  const problems: string[] = [];
  const have = new Set(markdown.split("\n").map(headingOf).filter((h): h is string => !!h).map(norm));
  const missing = requiredHeadings(template).filter((h) => norm(h) !== "owned paths" && !have.has(norm(h)));
  if (missing.length) problems.push(`These headings from the spec template are missing: ${missing.map((h) => `"${h}"`).join(", ")}. Keep every heading the template has.`);
  if (!parseOwnedPaths(markdown)) problems.push('"Owned paths" needs at least one path in backticks, one per bullet, like: - `src/status.ts`');
  return problems;
}

/**
 * The paths a spec says the worker owns: the backticked path or glob on each bullet under its "Owned paths" heading.
 * Returns undefined when the section is missing or holds no backticked path.
 */
export function parseOwnedPaths(spec: string): string[] | undefined {
  const lines = spec.split("\n");
  const start = lines.findIndex((l) => /^#{1,6}\s*owned paths\s*$/i.test(l.trim()));
  if (start < 0) return undefined;
  const paths: string[] = [];
  for (const line of lines.slice(start + 1)) {
    if (/^#{1,6}\s/.test(line)) break;
    const m = /^\s*(?:[-*]|\d+\.)\s+`([^`]+)`/.exec(line);
    const p = m?.[1]?.trim().replace(/^\.\//, "").replace(/(\/\*\*)?\/*$/, "");
    if (p && !p.startsWith("<") && !paths.includes(p)) paths.push(p);
  }
  return paths.length ? paths : undefined;
}
