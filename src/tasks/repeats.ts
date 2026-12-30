import type { AgentEvent } from "../acp/session";

/** The call count that earns the agent a nudge, and the one that stops the stage. */
export const NUDGE_AT = 4;
export const STOP_AT = 8;

export type Repeat = { act: "nudge" | "stop"; title: string; count: number };

const EDITS = new Set(["edit", "delete", "move"]);

/** JSON with object keys sorted, so the same input always reads the same. */
export function stable(v: unknown): string {
  if (Array.isArray(v)) return `[${v.map(stable).join(",")}]`;
  if (v && typeof v === "object")
    return `{${Object.keys(v)
      .sort()
      .map((k) => `${JSON.stringify(k)}:${stable((v as Record<string, unknown>)[k])}`)
      .join(",")}}`;
  return JSON.stringify(v) ?? "null";
}

/**
 * Counts the identical tool calls one stage session makes (same title, same input). A call ID counts once, when it
 * first completes or fails. A completed edit, delete or move clears every count. In memory, per session.
 * noResult: whether the call that just ended got no result from Orbit, by its title. Such a call isn't counted.
 * changed: whether files changed since the last counted call, by its title. Asked only for a call that counts. That starts this call's own count over, at 1.
 */
export class RepeatWatch {
  private known = new Map<string, { title: string; input?: unknown; toolKind?: string }>();
  private counted = new Set<string>();
  private counts = new Map<string, number>();
  private nudged = new Set<string>();

  constructor(
    private noResult: (title: string) => boolean = () => false,
    private changed: (title: string) => boolean = () => false,
  ) {}

  /** Takes one event. Returns what Orbit should do about it, when a count reaches a threshold. */
  feed(e: AgentEvent): Repeat | undefined {
    if (e.kind !== "tool") return undefined;
    const was = this.known.get(e.id);
    const now = {
      title: e.title || was?.title || "",
      input: e.input !== undefined ? e.input : was?.input,
      toolKind: e.toolKind ?? was?.toolKind,
    };
    this.known.set(e.id, now);
    if ((e.status !== "completed" && e.status !== "failed") || this.counted.has(e.id)) return undefined;
    this.counted.add(e.id);
    if (e.status === "completed" && now.toolKind && EDITS.has(now.toolKind)) {
      this.counts.clear();
      this.nudged.clear();
      return undefined;
    }
    if (!now.title || this.noResult(now.title)) return undefined;
    const key = now.input === undefined ? now.title : `${now.title} ${stable(now.input)}`;
    if (this.changed(now.title)) {
      this.counts.delete(key);
      this.nudged.delete(key);
    }
    const count = (this.counts.get(key) ?? 0) + 1;
    this.counts.set(key, count);
    if (count >= STOP_AT) return { act: "stop", title: now.title, count };
    if (count >= NUDGE_AT && !this.nudged.has(key)) {
      this.nudged.add(key);
      return { act: "nudge", title: now.title, count };
    }
    return undefined;
  }
}
