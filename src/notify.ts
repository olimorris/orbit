/** Terminal notifications for what starts waiting on the user. The logic is here so it tests without a renderer. */
import { askText } from "./tui/thread/dock.ts";

const ESC = "\x1b",
  BEL = "\x07";

/** One notification as bytes: OSC 9 (iTerm2, Ghostty, WezTerm), OSC 777 (Ghostty, kitty, VTE) and a bell for terminals with neither. */
export function notifySequence(text: string): string {
  const t = text
    .replace(/[\x00-\x1f\x7f;]+/g, " ")
    .replace(/\s+/g, " ")
    .trim();
  return `${ESC}]9;${t}${BEL}${ESC}]777;notify;Orbit;${t}${BEL}${BEL}`;
}

type Msg = { id: string; taskId: string; title: string };
type Task = { id: string; title: string };
export type NotifyInput = { waiting: Msg[]; tasks: Task[]; plan?: { id: string } | undefined };

/** Makes a function to call on every state change. It writes once for each message or plan question ID it hasn't seen. What's open on the first call is never announced. */
export function createNotifier(write: (bytes: string) => void) {
  let seen: Set<string> | undefined;
  return (s: NotifyInput) => {
    const ids = new Set<string>();
    const texts: string[] = [];
    const fresh = (id: string) => {
      ids.add(id);
      return !!seen && !seen.has(id);
    };
    for (const m of s.waiting) {
      if (!fresh("m:" + m.id)) continue;
      const task = s.tasks.find((t) => t.id === m.taskId) ?? { id: m.taskId, title: "" };
      texts.push(`${task.id} needs you: ${askText(task, m)}`);
    }
    if (s.plan && fresh("p:" + s.plan.id)) texts.push("Orbit needs you: a plan question");
    seen = ids;
    for (const t of texts) write(notifySequence(t));
  };
}
