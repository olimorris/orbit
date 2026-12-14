import { For, Show } from "solid-js";
import { TextAttributes } from "@opentui/core";
import { colour, stageColour } from "./theme.ts";
import { clip } from "./tools.ts";
import { effortLine, rowLine, rowsOf, type PickerState } from "./picker.ts";

export const PICKER_WIDTH = 84;
const NAME_MAX = 32;

/** The /model picker: modelled on Claude Code's, in Ratchet's colours. It sits over the chat, and the App handles its keys. */
export function ModelPicker(props: { picker: PickerState; width: number }) {
  const inner = () => Math.min(PICKER_WIDTH, props.width) - 4;
  const rows = () => rowsOf(props.picker);
  const nameWidth = () => Math.min(NAME_MAX, Math.max(4, ...rows().map((r) => Bun.stringWidth(r.model.name))));
  const numberWidth = () => String(rows().length).length;
  const effort = () => effortLine(props.picker);
  return (
    <box position="absolute" top={3} left={Math.max(0, Math.floor((props.width - Math.min(PICKER_WIDTH, props.width)) / 2))} width={Math.min(PICKER_WIDTH, props.width)}
      border borderColor={colour.faint} backgroundColor={colour.background} paddingLeft={1} paddingRight={1} flexDirection="column" zIndex={10}>
      <text fg={stageColour.plan} attributes={TextAttributes.BOLD} wrapMode="none">Select model</text>
      <text fg={colour.dim} wrapMode="none">{clip("Pick the orchestrator's agent and model for this session.", inner())}</text>
      <box flexDirection="column" marginTop={1}>
        <For each={props.picker.groups}>
          {(g) => (
            <>
              <text fg={colour.dim} attributes={TextAttributes.BOLD} wrapMode="none">{clip(g.label, inner())}</text>
              <Show when={g.state === "checking"}><text fg={colour.dim} wrapMode="none">{"  checking…"}</text></Show>
              <Show when={g.state === "unavailable"}><text fg={colour.dim} wrapMode="none">{clip("  " + (g.reason ?? "can't run"), inner())}</text></Show>
              <For each={g.state === "ready" ? g.models : []}>
                {(m) => {
                  const row = () => rows().find((r) => r.agent === g.agent && r.model.value === m.value)!;
                  const line = () => rowLine(props.picker, row(), rows().findIndex((r) => r.agent === g.agent && r.model.value === m.value) + 1, inner(), nameWidth(), numberWidth());
                  return (
                    <text fg={colour.text} bg={line().at ? (colour.band ?? colour.faint) : undefined} wrapMode="none">
                      <span style={{ fg: line().at ? stageColour.plan : colour.text }}>{line().lead.slice(0, 1)}</span>
                      {line().lead.slice(1)}
                      <span style={{ attributes: line().at ? TextAttributes.BOLD : 0 }}>{line().name}</span>
                      <span style={{ fg: stageColour.merge }}>{line().check.slice(0, 2)}</span>
                      {line().check.slice(2)}
                      <span style={{ fg: colour.dim }}>{line().desc}</span>
                    </text>
                  );
                }}
              </For>
            </>
          )}
        </For>
      </box>
      <Show when={effort()}>
        {(e) => (
          <text marginTop={1} fg={colour.dim} wrapMode="none">
            <span style={{ fg: stageColour.plan }}>{e().glyph}</span>
            {" " + clip(e().text, inner() - 2)}
          </text>
        )}
      </Show>
      <text fg={colour.dim} marginTop={1} wrapMode="none">{clip("↑/↓ to navigate · enter to use · esc to cancel", inner())}</text>
    </box>
  );
}
