// The /resume picker's state and the lines it draws. Pure: the runtime fills it in, the App draws it and handles its keys.
import { clip } from "../tools.ts";

/** A past conversation: its agent session ID, when it was last used (ms) and your first message. */
export type ResumeChat = { acp: string; at: number; first: string };
export type ResumeState = { chats: ResumeChat[]; row: number };

export const RESUME_HEADING = "Resume a conversation";
export const RESUME_SUBTITLE = "Past conversations, newest first";
export const RESUME_FOOTER = "↑/↓ move · enter resume · esc cancel";
export const RESUME_EMPTY = "No past conversations to resume.";
export const RESUME_EMPTY_FOOTER = "esc close";

const two = (n: number) => String(n).padStart(2, "0");
/** "2026-12-14 15:04", in local time. */
export const when = (at: number) => {
  const d = new Date(at);
  return `${d.getFullYear()}-${two(d.getMonth() + 1)}-${two(d.getDate())} ${two(d.getHours())}:${two(d.getMinutes())}`;
};

/** One row: the number, when it was last used and the first message, cut with … to the width. The number is padded to the widest in a list of `count`, so the columns line up. */
export function resumeLine(c: ResumeChat, i: number, width: number, count = i + 1) {
  return clip(`${String(i + 1).padStart(String(count).length)}. ${when(c.at)}  ${c.first.replace(/\s+/g, " ")}`, width);
}
