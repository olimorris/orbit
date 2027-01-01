const headingOf = (line: string) => /^#{1,6}\s+(.+?)\s*#*\s*$/.exec(line.trim())?.[1]?.trim();
const norm = (s: string) => s.toLowerCase().replace(/\s+/g, " ").trim();

/** The headings a spec template asks for. A heading with a placeholder in it, like "# <Task title>", is the spec's own title, so it isn't one. */
export function requiredHeadings(template: string): string[] {
  const all = template
    .split("\n")
    .map(headingOf)
    .filter((h): h is string => !!h && !/[<>]/.test(h));
  return [...new Set(all)];
}

/**
 * What's wrong with a submitted spec, in plain words the spec agent can act on. Empty when it's fine: every heading
 * the template names is there, and "Owned paths" has at least one backticked path.
 */
export function checkSpec(markdown: string, template: string): string[] {
  const problems: string[] = [];
  const have = new Set(
    markdown
      .split("\n")
      .map(headingOf)
      .filter((h): h is string => !!h)
      .map(norm),
  );
  const missing = requiredHeadings(template).filter((h) => norm(h) !== "owned paths" && !have.has(norm(h)));
  if (missing.length)
    problems.push(
      `These headings from the spec template are missing: ${missing.map((h) => `"${h}"`).join(", ")}. Keep every heading the template has.`,
    );
  if (!parseOwnedPaths(markdown))
    problems.push('"Owned paths" needs at least one path in backticks, one per bullet, like: - `src/status.ts`');
  return problems;
}

/** What marks a path as a folder: a `/` or `/**` at its end, however often it's repeated. */
const FOLDER_MARK = /(\/(\*\*)?)+$/;

/** An owned path as the bare name, so `new`, `new/` and `new/**` read the same. */
export const withoutFolderMark = (path: string) => path.replace(FOLDER_MARK, "");

/**
 * An owned path as it's saved, or "" when it names nothing. A folder is saved as `new/`, because on Linux a new path
 * without the `/` is made as a file (ADR 0084). It isn't saved as `new/**`, because `isOwned` reads a path with a `*` as a
 * glob, and `[id]` in one is a set of characters. A path that has a `*` anyway keeps `/**`, as a glob ending in `/` matches nothing.
 */
function savedOwnedPath(written: string): string {
  const path = written.trim().replace(/^(\.\/)+/, "");
  const name = withoutFolderMark(path);
  const isMarked = name !== path;
  if (!isMarked || name === "" || name === "**") return name;
  return name.includes("*") ? `${name}/**` : `${name}/`;
}

/** Whether these owned paths hold this one already. A bare `new` doesn't hold `new/`, which says it's a folder. */
export function alreadyOwns(owned: string[], path: string): boolean {
  const asked = savedOwnedPath(path);
  const saved = owned.map(savedOwnedPath);
  return saved.includes(asked) || saved.includes(`${asked}/`);
}

/** Owned paths as they're saved, each once. A folder listed both as `new` and `new/` keeps its mark. */
export function savedOwnedPaths(written: string[]): string[] {
  const paths = [...new Set(written.map(savedOwnedPath).filter(Boolean))];
  return paths.filter((path) => !paths.includes(`${path}/`));
}

/**
 * The paths a spec says the worker owns: the backticked path or glob on each bullet under its "Owned paths" heading.
 * A folder keeps its mark, as `savedOwnedPath` says. Returns undefined when the section is missing or holds no backticked path.
 */
export function parseOwnedPaths(spec: string): string[] | undefined {
  const lines = spec.split("\n");
  const start = lines.findIndex((l) => /^#{1,6}\s*owned paths\s*$/i.test(l.trim()));
  if (start < 0) return undefined;
  const written: string[] = [];
  for (const line of lines.slice(start + 1)) {
    if (/^#{1,6}\s/.test(line)) break;
    const m = /^\s*(?:[-*]|\d+\.)\s+`([^`]+)`/.exec(line);
    const path = m?.[1]?.trim();
    if (path && !path.startsWith("<")) written.push(path);
  }
  const paths = savedOwnedPaths(written);
  return paths.length ? paths : undefined;
}

/** A criterion the orchestrator let a task skip, and why. */
export type Waiver = { criterion: string; reason: string };

const waivedAt = (lines: string[]) => lines.findIndex((l) => /^#{1,6}\s*waived criteria\s*$/i.test(l.trim()));
const addedAt = (lines: string[]) => lines.findIndex((l) => /^#{1,6}\s*added owned paths\s*$/i.test(l.trim()));
const oneLine = (s: string) => s.replace(/\s+/g, " ").trim();
/** Where the section that starts at `start` ends: the next heading, or the end. */
const sectionEnd = (lines: string[], start: number) => {
  const next = lines.findIndex((l, i) => i > start && /^#{1,6}\s/.test(l));
  return next < 0 ? lines.length : next;
};

/** The spec with these lines at the end of the section `at` finds, adding the section, with its opening lines, when it's missing. */
function addToSection(spec: string, at: (lines: string[]) => number, opening: string[], bullets: string[]): string {
  const lines = spec.trimEnd().split("\n");
  const start = at(lines);
  if (start < 0) return [spec.trimEnd(), "", ...opening, "", ...bullets, ""].join("\n").trimStart();
  let end = sectionEnd(lines, start);
  while (!lines[end - 1]!.trim()) end--;
  lines.splice(end, 0, ...bullets);
  return lines.join("\n") + "\n";
}

/** The spec with one more bullet under "Waived criteria", adding the section when it's missing. */
export function addWaiver(spec: string, { criterion, reason }: Waiver): string {
  return addToSection(
    spec,
    waivedAt,
    ["## Waived criteria", "The orchestrator waived these. Don't do this work or ask for it."],
    [`- ${oneLine(criterion)}`, `  Reason: ${oneLine(reason)}`],
  );
}

/** The waivers a spec records under "Waived criteria". */
export function parseWaivers(spec: string): Waiver[] {
  const lines = spec.split("\n");
  const start = waivedAt(lines);
  if (start < 0) return [];
  const waivers: Waiver[] = [];
  for (const line of lines.slice(start + 1, sectionEnd(lines, start))) {
    const criterion = /^- (.+)$/.exec(line)?.[1];
    const reason = /^  Reason: (.+)$/.exec(line)?.[1];
    if (criterion) waivers.push({ criterion, reason: "" });
    else if (reason && waivers.length) waivers[waivers.length - 1]!.reason = reason;
  }
  return waivers;
}

/** Waivers as a markdown list, each with its reason. */
export const waiverList = (waivers: Waiver[]) =>
  waivers.map((w) => `- ${w.criterion}\n  Reason: ${w.reason}`).join("\n");

/** A path the orchestrator added to a task's owned paths after its spec, and why. */
export type AddedPath = { path: string; reason: string };

/** What a reviewer is told about added paths, in the spec and in a re-review. */
export const addedPathsNote =
  "The orchestrator added these to the task's owned paths. Don't count edits there as outside the spec.";

/** The spec with these paths under "Added owned paths", adding the section when it's missing. No paths, no change. */
export function addAddedPaths(spec: string, paths: string[], reason: string): string {
  if (!paths.length) return spec;
  return addToSection(
    spec,
    addedAt,
    ["## Added owned paths", addedPathsNote],
    paths.flatMap((p) => [`- \`${p}\``, `  Reason: ${oneLine(reason)}`]),
  );
}

/** The paths a spec records under "Added owned paths". */
export function parseAddedPaths(spec: string): AddedPath[] {
  const lines = spec.split("\n");
  const start = addedAt(lines);
  if (start < 0) return [];
  const added: AddedPath[] = [];
  for (const line of lines.slice(start + 1, sectionEnd(lines, start))) {
    const path = /^- `(.+)`$/.exec(line)?.[1];
    const reason = /^  Reason: (.+)$/.exec(line)?.[1];
    if (path) added.push({ path, reason: "" });
    else if (reason && added.length) added[added.length - 1]!.reason = reason;
  }
  return added;
}

/** Added paths as a markdown list, each with its reason. */
export const addedPathList = (added: AddedPath[]) =>
  added.map((a) => `- \`${a.path}\`\n  Reason: ${a.reason}`).join("\n");
