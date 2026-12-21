// Throwaway mock for the user to try: pick a question's answer with the arrow keys. Not wired into Orbit. Run: bun scripts/mock-questions.tsx
import { createCliRenderer, TextAttributes } from "@opentui/core";
import { render, useKeyboard } from "@opentui/solid";
import { createMemo, createSignal, For, Show } from "solid-js";
import { colour, stageColour } from "../src/tui/theme.ts";

type Opt = { letter: string; text: string };
type Scene = { name: string; title: string; intro: string; question: string; options: Opt[]; recommended: string; why: string };

const scenes: Scene[] = [
  {
    name: "Plan question in the chat",
    title: "◆ Plan question",
    intro: "ORCHESTRATOR",
    question: "Split the login work into one task or two?",
    options: [
      { letter: "a", text: "One task: form and session together" },
      { letter: "b", text: "Two tasks: form first, then session" },
      { letter: "c", text: "Three tasks: form, session, tests" },
    ],
    recommended: "b",
    why: "the session change touches shared code, so it merges more safely on its own",
  },
  {
    name: "Question in a task's thread",
    title: "◆ T3 asks",
    intro: "T3 · build",
    question: "The old --legacy flag still works. Remove it or keep it?",
    options: [
      { letter: "a", text: "Remove it and note it in the changelog" },
      { letter: "b", text: "Keep it, print a deprecation warning" },
      { letter: "c", text: "Keep it silently" },
    ],
    recommended: "b",
    why: "nothing breaks for users who still pass it",
  },
];

const own = "Write your own…";

function Mock() {
  const [scene, setScene] = createSignal(0);
  const [cursor, setCursor] = createSignal(1);
  const [typing, setTyping] = createSignal<string | undefined>(undefined);
  const [answer, setAnswer] = createSignal<string | undefined>(undefined);
  const s = () => scenes[scene()]!;
  const last = () => s().options.length; // index of "Write your own…"
  const reset = (i: number) => {
    setScene(i);
    setCursor(Math.max(0, scenes[i]!.options.findIndex((o) => o.letter === scenes[i]!.recommended)));
    setTyping(undefined);
    setAnswer(undefined);
  };
  reset(0);
  const pick = (text: string) => setAnswer(text);
  const quit = () => { renderer.destroy(); process.exit(0); };

  useKeyboard((k) => {
    if (k.ctrl && k.name === "c") return quit();
    if (answer() !== undefined) {
      if (k.name === "tab") reset((scene() + 1) % scenes.length);
      else if (k.name === "q") quit();
      else if (!k.ctrl && !k.meta) reset(scene());
      return;
    }
    const t = typing();
    if (t !== undefined) {
      if (k.name === "escape") setTyping(undefined);
      else if (k.name === "return") { const w = t.trim(); if (w) pick(w); }
      else if (k.name === "backspace") setTyping(t.slice(0, -1));
      else if (k.name === "space") setTyping(t + " ");
      else if (k.sequence && !k.ctrl && !k.meta && k.sequence.length === 1 && k.sequence >= " ") setTyping(t + k.sequence);
      return;
    }
    if (k.name === "tab") return reset((scene() + 1) % scenes.length);
    if (k.name === "q") return quit();
    if (k.name === "down" || k.name === "j") return setCursor(Math.min(last(), cursor() + 1));
    if (k.name === "up" || k.name === "k") return setCursor(Math.max(0, cursor() - 1));
    if (k.name === "return") {
      if (cursor() === last()) return setTyping("");
      return pick(s().options[cursor()]!.letter);
    }
    const hit = s().options.find((o) => o.letter === k.name);
    if (hit && !k.ctrl && !k.meta) pick(hit.letter);
  });

  const rows = createMemo(() => [...s().options, { letter: "", text: own }]);
  return (
    <box flexDirection="column" paddingLeft={2} paddingRight={2} paddingTop={1}>
      <text fg={colour.dim} wrapMode="none">{`Mock ${scene() + 1}/${scenes.length}: ${s().name}   (tab switches scene)`}</text>
      <text fg={stageColour.review} attributes={TextAttributes.BOLD} marginTop={1} wrapMode="none">{s().intro}</text>
      <box flexDirection="column" marginTop={1} border={["left"]} borderColor={answer() === undefined ? colour.needsYou : colour.faint} paddingLeft={1}>
        <text fg={answer() === undefined ? colour.needsYou : colour.dim} attributes={TextAttributes.BOLD} wrapMode="none">{s().title}</text>
        <text>{s().question}</text>
        <box flexDirection="column" marginTop={1}>
          <For each={rows()}>
            {(o, i) => {
              const on = () => answer() === undefined && cursor() === i();
              const isOwn = o.letter === "";
              const rec = () => o.letter === s().recommended;
              return (
                <text fg={on() ? colour.needsYou : undefined} attributes={on() ? TextAttributes.BOLD : 0} wrapMode="none">
                  {(on() ? "› " : "  ") + (isOwn ? "  " : o.letter + ") ") + o.text}
                  {rec() ? <span style={{ fg: colour.dim }}>{"  ★ recommended"}</span> : null}
                </text>
              );
            }}
          </For>
        </box>
        <text fg={colour.dim} marginTop={1}>{"Recommended: " + s().recommended + " - " + s().why}</text>
        <Show when={typing() !== undefined && answer() === undefined}>
          <text fg={colour.needsYou} marginTop={1}>{"> " + typing() + "▏"}</text>
        </Show>
      </box>
      <Show when={answer() !== undefined}>
        <text fg={stageColour.merge} marginTop={1} wrapMode="none">{"Answered: " + answer()}</text>
      </Show>
      <text fg={colour.faint} marginTop={1}>
        {answer() !== undefined
          ? "any key: try again   tab: other scene   q: quit"
          : typing() !== undefined
            ? "enter: send   esc: back   (q is text here)"
            : "↑/↓ or j/k: move   enter: pick   a-c: pick now   tab: scene   q: quit"}
      </text>
    </box>
  );
}

const renderer = await createCliRenderer({ exitOnCtrlC: false });
await render(() => <Mock />, renderer);
