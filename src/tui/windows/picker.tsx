import { For, Show } from "solid-js";
import { TextAttributes } from "@opentui/core";
import { overlayId } from "./overlays.ts";
import { colour, stageColour } from "../theme.ts";
import { clip } from "../tools.ts";
import {
  cursorOf,
  effortLine,
  footer,
  heading,
  listLines,
  subtitle,
  windowStart,
  type PickerState,
} from "./picker-state.ts";

export const PICKER_WIDTH = 84;
/** The rows the panel needs besides its list: borders 2, heading, subtitle, a gap, the effort line and its gap, the footer and its gap. */
const CHROME = 9;

/** The panel's top row: a little below the header, or at the top on a short screen. */
export const pickerTop = (height: number) => (height < 30 ? 1 : 3);

/** The /model and /agents picker, which a task's workers and reviewers use too: modelled on Claude Code's, in Orbit's colours. It sits over the chat or the thread, and takes over the input while it's open (windows.ts). It's never taller than the screen: the list scrolls inside it. */
export function Picker(props: { picker: PickerState; width: number; height: number }) {
  const width = () => Math.min(PICKER_WIDTH, props.width);
  const inner = () => width() - 2;
  const lines = () => listLines(props.picker, inner());
  const effort = () => effortLine(props.picker);
  // The list's room: what's left of the screen after the panel's own rows. The effort line and its gap are counted only when it shows.
  const room = () => Math.max(1, props.height - pickerTop(props.height) - 1 - CHROME + (effort() ? 0 : 2));
  const start = () => windowStart(lines().length, room(), cursorOf(props.picker));
  const shown = () => lines().slice(start(), start() + room());
  const blank = () => " ".repeat(inner());
  // Every line is padded to the panel's width, so nothing behind it shows through.
  const fill = (s: string) => clip(" " + s, inner()).padEnd(inner());
  return (
    <box
      id={overlayId("model")}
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
        {fill(heading(props.picker))}
      </text>
      <text fg={colour.dim} bg={colour.background} wrapMode="none">
        {fill(subtitle(props.picker))}
      </text>
      <text bg={colour.background} wrapMode="none">
        {blank()}
      </text>
      <For each={shown()}>
        {(l) => (
          <text fg={colour.text} bg={l.at ? (colour.band ?? colour.faint) : colour.background} wrapMode="none">
            {l.lead.slice(0, 1)}
            <span style={{ fg: l.at ? stageColour.plan : colour.text }}>{l.lead.slice(1, 2)}</span>
            {l.lead.slice(2)}
            <span style={{ attributes: l.at ? TextAttributes.BOLD : 0 }}>{l.name}</span>
            <span style={{ fg: stageColour.merge }}>{l.check}</span>
            {l.gap}
            <span style={{ fg: colour.dim }}>{l.desc}</span>
            {l.pad}
          </text>
        )}
      </For>
      <Show when={effort()}>
        {(e) => (
          <>
            <text bg={colour.background} wrapMode="none">
              {blank()}
            </text>
            <text fg={colour.dim} bg={colour.background} wrapMode="none">
              {" "}
              <span style={{ fg: stageColour.plan }}>{e().glyph}</span>
              {" " + clip(e().text, inner() - 4).padEnd(inner() - 3)}
            </text>
          </>
        )}
      </Show>
      <text bg={colour.background} wrapMode="none">
        {blank()}
      </text>
      <text fg={colour.dim} bg={colour.background} wrapMode="none">
        {fill(footer(props.picker))}
      </text>
    </box>
  );
}
