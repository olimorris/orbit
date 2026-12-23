import { keyOf as actionKey } from "./keys.ts";
import { parseOwnedPaths } from "../tasks/spec.ts";

/** One acceptance criterion: its number or bullet as written, and its text, which may run over lines. */
export type Criterion = { label: string; text: string };

/**
 * A spec as the thread draws it, in order. The acceptance criteria are items so each can carry a mark. "Owned paths" is
 * left out: the thread draws it after the rest, from `paths`.
 */
export type SpecBlock = { kind: "prose"; text: string } | { kind: "criteria"; items: Criterion[] };
export type ParsedSpec = { blocks: SpecBlock[]; criteria: Criterion[]; paths: string[] };

const headingOf = (line: string) => /^#{1,6}\s+(.+?)\s*#*\s*$/.exec(line.trim())?.[1]?.trim().toLowerCase();
const itemOf = (line: string) => /^(\d+[.)]|[-*])\s+(.*)$/.exec(line);

/** Splits a spec into prose and criteria, and reads its owned paths. `owned` is what the engine parsed, when it saved them. */
export function parseSpec(markdown: string, owned?: string[]): ParsedSpec {
  const blocks: SpecBlock[] = [];
  const criteria: Criterion[] = [];
  let section = "";
  let fenced = false;
  let prose: string[] = [];
  let items: Criterion[] | undefined;
  const flushProse = () => { const text = prose.join("\n").trim(); if (text) blocks.push({ kind: "prose", text }); prose = []; };
  const flushItems = () => { if (items?.length) { blocks.push({ kind: "criteria", items }); criteria.push(...items); } items = undefined; };
  for (const line of markdown.split("\n")) {
    if (/^\s*(```|~~~)/.test(line)) fenced = !fenced;
    const heading = fenced ? undefined : headingOf(line);
    if (heading !== undefined) { flushItems(); flushProse(); section = heading; }
    if (section === "owned paths") continue;
    if (section === "acceptance criteria" && heading === undefined && !fenced) {
      const m = itemOf(line);
      if (m) { flushProse(); items = [...(items ?? []), { label: m[1]!.startsWith("*") ? "-" : m[1]!, text: m[2]! }]; continue; }
      // A line indented under an item belongs to it. A blank line between items is dropped.
      if (items?.length && line.trim() && /^\s/.test(line)) { const last = items[items.length - 1]!; last.text += "\n" + line.trim(); continue; }
      if (items?.length && !line.trim()) continue;
      flushItems();
    }
    prose.push(line);
  }
  flushItems();
  flushProse();
  return { blocks, criteria, paths: owned ?? parseOwnedPaths(markdown) ?? [] };
}

/** A criterion's text for comparing: no number, and one space between words. */
const keyOf = (c: Criterion) => c.text.replace(/\s+/g, " ").trim();

export type SpecDiff = {
  /** Indexes into the latest spec's criteria that are new or reworded. */
  added: number[];
  /** Criteria the version before had that this one doesn't. A reworded criterion is one added and one removed. */
  removed: Criterion[];
  addedPaths: string[];
  removedPaths: string[];
};

/** The indexes of `from`'s keys that `against` doesn't have. Each key in `against` matches once. */
function missing(from: string[], against: string[]): number[] {
  const left = new Map<string, number>();
  for (const k of against) left.set(k, (left.get(k) ?? 0) + 1);
  return from.flatMap((k, i) => {
    const n = left.get(k) ?? 0;
    if (n > 0) { left.set(k, n - 1); return []; }
    return [i];
  });
}

/** What changed since the version before: criteria by their text, number and spacing ignored, and paths by exact path. */
export function diffSpec(before: ParsedSpec, now: ParsedSpec): SpecDiff {
  const was = before.criteria.map(keyOf), is = now.criteria.map(keyOf);
  return {
    added: missing(is, was),
    removed: missing(was, is).map((i) => before.criteria[i]!),
    addedPaths: now.paths.filter((p) => !before.paths.includes(p)),
    removedPaths: before.paths.filter((p) => !now.paths.includes(p)),
  };
}

/** How many were added and how many removed, criteria and paths together. */
export const changeCounts = (d: SpecDiff) => ({ added: d.added.length + d.addedPaths.length, removed: d.removed.length + d.removedPaths.length });

/** The label line of the latest version: `Spec v2 · 2 added, 1 removed`. Version 1 has no count. */
export function specLabel(version: number, diff?: SpecDiff): string {
  if (!diff) return `Spec v${version}`;
  const { added, removed } = changeCounts(diff);
  const parts = [added && `${added} added`, removed && `${removed} removed`].filter(Boolean);
  return `Spec v${version} · ${parts.length ? parts.join(", ") : "no changes"}`;
}

/** The current version, folded to one line once it's past approval, in the quiet view: `Spec v1 · 6 criteria · 1 path · 2 checks · v to read`. */
export const specApproved = (version: number, spec: ParsedSpec, checks: number) =>
  `Spec v${version} · ${spec.criteria.length} ${spec.criteria.length === 1 ? "criterion" : "criteria"} · ${spec.paths.length} ${spec.paths.length === 1 ? "path" : "paths"} · ${checks} ${checks === 1 ? "check" : "checks"} · ${actionKey("openSpec")} to read`;

/** An earlier version, folded to one line: `Spec v1 · 12 criteria · 4 paths · replaced`. */
export const specFolded = (version: number, spec: ParsedSpec) =>
  `Spec v${version} · ${spec.criteria.length} ${spec.criteria.length === 1 ? "criterion" : "criteria"} · ${spec.paths.length} ${spec.paths.length === 1 ? "path" : "paths"} · replaced`;
