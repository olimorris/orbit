import { For, Show } from "solid-js";
import { TextAttributes } from "@opentui/core";
import { overlayId } from "./overlays.ts";
import { PICKER_WIDTH, pickerTop } from "./picker.tsx";
import { windowStart } from "./picker-state.ts";
import {
  RESUME_EMPTY,
  RESUME_EMPTY_FOOTER,
  RESUME_FOOTER,
  RESUME_HEADING,
  RESUME_SUBTITLE,
  resumeLine,
  type ResumeState,
} from "./resume-state.ts";
import { colour, stageColour } from "../theme.ts";
import { clip } from "../tools.ts";

/** The rows the window needs besides its list: borders 2, heading, subtitle, a gap, a gap and the footer. */
const CHROME = 7;

/** The /resume picker. It sits over the chat, and takes over the input while it's open (windows.ts). It's never taller than the screen: the rows scroll inside it. */
export function ResumePicker(props: { picker: ResumeState; width: number; height: number }) {
  const width = () => Math.min(PICKER_WIDTH, props.width);
  const inner = () => width() - 2;
  const empty = () => !props.picker.chats.length;
  const room = () => Math.max(1, props.height - pickerTop(props.height) - 1 - CHROME);
  const start = () => windowStart(props.picker.chats.length, room(), props.picker.row);
  const shown = () =>
    props.picker.chats
      .map((c, i) => ({ i, text: resumeLine(c, i, inner() - 2, props.picker.chats.length) }))
      .slice(start(), start() + room());
  const blank = () => " ".repeat(inner());
  const fill = (s: string) => clip(" " + s, inner()).padEnd(inner());
  return (
    <box
      id={overlayId("resume")}
      position="absolute"
      top={pickerTop(props.height)}
      left={Math.max(0, Math.floor((props.width - width()) / 2))}
      width={width()}
      border
      borderColor={colour.faint}
      backgroundColor={colour.background}
      flexDirection="column"
      zIndex={10}
    >
      <text fg={stageColour.plan} bg={colour.background} attributes={TextAttributes.BOLD} wrapMode="none">
        {fill(RESUME_HEADING)}
      </text>
      <text fg={colour.dim} bg={colour.background} wrapMode="none">
        {fill(RESUME_SUBTITLE)}
      </text>
      <text bg={colour.background} wrapMode="none">
        {blank()}
      </text>
      <Show
        when={!empty()}
        fallback={
          <text fg={colour.text} bg={colour.background} wrapMode="none">
            {fill(RESUME_EMPTY)}
          </text>
        }
      >
        <For each={shown()}>
          {(l) => (
            <text
              fg={colour.text}
              bg={l.i === props.picker.row ? (colour.band ?? colour.faint) : colour.background}
              attributes={l.i === props.picker.row ? TextAttributes.BOLD : 0}
              wrapMode="none"
            >
              <span style={{ fg: stageColour.plan }}>{l.i === props.picker.row ? " ❯ " : "   "}</span>
              {clip(l.text, inner() - 3).padEnd(inner() - 3)}
            </text>
          )}
        </For>
      </Show>
      <text bg={colour.background} wrapMode="none">
        {blank()}
      </text>
      <text fg={colour.dim} bg={colour.background} wrapMode="none">
        {fill(empty() ? RESUME_EMPTY_FOOTER : RESUME_FOOTER)}
      </text>
    </box>
  );
}
